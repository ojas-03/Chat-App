import { defineStore } from 'pinia'
import { computed, ref, shallowRef, watch } from 'vue'
import { ApiError } from '../../core/api/http'
import type { ConversationDto, UserSummary } from '../../core/api/types'
import type { ConnectionState } from '../../core/chat/chatClient'
import { InvalidImageError } from '../../core/chat/pipeline'
import { MessageTooLongError } from '../../core/crypto/envelope'
import type { StoredMessage } from '../../core/storage/stores'
import { useSessionStore } from './session'

export const PAGE_SIZE = 50
const API_PAGE_SIZE = 100

export type ConversationItem = {
  partnerId: string
  name: string
  profilePic: string | null
  /** ISO time of the latest activity (server or local, whichever is newer). */
  lastAt: string
  preview: string
}

export function previewOf(m: StoredMessage | undefined, partnerName?: string): string {
  if (!m) return ''
  if (m.status === 'waiting' && partnerName) return `🕓 Waiting for ${partnerName} to come online`
  const text = previewOfKind(m)
  return m.status === 'waiting' ? `🕓 ${text}` : text
}

function previewOfKind(m: StoredMessage): string {
  switch (m.kind) {
    case 'text':
    case 'system':
      return m.body ?? ''
    case 'image':
      return m.body ? `📷 Photo ${m.body}` : '📷 Photo'
    case 'undecryptable':
      return 'Message could not be decrypted'
    case 'unavailable':
      return 'Sent from an earlier session'
    case 'pending':
      return 'Waiting for this message…'
    case 'lost':
      return 'This message is no longer available from the sender'
  }
}

const byTime = (a: StoredMessage, b: StoredMessage) =>
  a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0

/** Server and local ISO strings differ in precision, so times are compared as numbers. */
const ms = (iso: string) => Date.parse(iso) || 0

const newestFirst = (a: ConversationItem, b: ConversationItem) =>
  ms(b.lastAt) - ms(a.lastAt) || (a.partnerId < b.partnerId ? -1 : 1)

export const useChatStore = defineStore('chat', () => {
  const session = useSessionStore()

  const conversations = ref<ConversationItem[]>([])
  const activePartnerId = ref<string | null>(null)
  const activeMessages = ref<StoredMessage[]>([])
  const hasOlder = ref(false)
  const online = ref(new Set<string>())
  const connection = ref<ConnectionState>('connecting')
  const sendError = ref('')
  const loadingOlder = shallowRef(false)

  // Every name seen so far.
  const knownUsers = ref(new Map<string, UserSummary>())

  let generation = 0
  let reloading: Promise<void> | null = null
  let reloadAgain = false
  /** Per-partner chains of local row updates, so their results apply in order. */
  const touching = new Map<string, Promise<void>>()
  /**
   * Partners whose presence was queried since they became partners on the server. The backend
   * reports presence only between partners, so a new chat is queried once its first message is
   * stored there; after that, online/offline events keep it current.
   */
  const presenceQueried = new Set<string>()

  // Shown from the first failed connect on, not only after a connection was lost.
  const showReconnecting = computed(
    () => connection.value === 'reconnecting' || connection.value === 'disconnected',
  )
  const activeUser = computed(() =>
    activePartnerId.value ? (knownUsers.value.get(activePartnerId.value) ?? null) : null,
  )

  function remember(u: UserSummary) {
    knownUsers.value = new Map(knownUsers.value).set(u.id, u)
  }

  async function fetchAllConversations(gen: number) {
    const api = session.api
    if (!api) return []
    const all = []
    let cursor: string | undefined
    do {
      const page = await api.conversations.list(cursor, API_PAGE_SIZE)
      all.push(...page.items)
      cursor = page.nextCursor ?? undefined
      if (gen !== generation) return []
    } while (cursor)
    return all
  }

  /** Looks up names not seen yet; offline they stay unknown. */
  async function learnNames(ids: string[]) {
    const api = session.api
    if (!api) return
    for (const id of ids) {
      if (knownUsers.value.has(id)) continue
      const user = await api.users.get(id).catch(() => undefined)
      if (user) remember(user)
    }
  }

  function item(partnerId: string, lastAt: string, latest: StoredMessage | undefined) {
    const user = knownUsers.value.get(partnerId)
    return {
      partnerId,
      name: user?.fullName ?? 'Unknown user',
      profilePic: user?.profilePic ?? null,
      lastAt,
      preview: previewOf(latest, user?.fullName),
    }
  }

  /**
   * The list from local history merged with the server's: offline it still shows every chat
   * this browser has messages for.
   */
  async function buildConversations(gen: number) {
    const client = session.client
    if (!client) return
    let remote: ConversationDto[] = []
    try {
      remote = await fetchAllConversations(gen)
    } catch {
      // Offline: local history only. The next connect or sync reloads.
    }
    if (gen !== generation) return
    const local = await client.stores.messages.latestPerConversation()
    if (gen !== generation) return
    const rows = new Map<string, { lastAt: string; latest?: StoredMessage }>()
    for (const m of local) rows.set(m.conversationId, { lastAt: m.createdAt, latest: m })
    for (const c of remote) {
      remember(c.user)
      const row = rows.get(c.user.id)
      if (!row) rows.set(c.user.id, { lastAt: c.lastMessageAt })
      else if (ms(c.lastMessageAt) > ms(row.lastAt)) row.lastAt = c.lastMessageAt
    }
    await learnNames([...rows.keys()])
    if (gen !== generation) return
    // A row updated locally while this ran is newer than what was read: keep it.
    const current = new Map(conversations.value.map((c) => [c.partnerId, c]))
    const items = [...rows].map(([partnerId, r]) => {
      const built = item(partnerId, r.lastAt, r.latest)
      const seen = current.get(partnerId)
      return seen && ms(seen.lastAt) > ms(built.lastAt) ? { ...seen, name: built.name } : built
    })
    conversations.value = items.sort(newestFirst)
    for (const c of items) presenceQueried.add(c.partnerId)
    void client.refreshPresence(items.map((c) => c.partnerId))
  }

  /** Updates one row from local history, without asking the server for the whole list. */
  function touchConversation(partnerId: string) {
    const gen = generation
    const prev = touching.get(partnerId) ?? Promise.resolve()
    const next = prev.then(() => applyLatest(partnerId, gen)).catch(() => {})
    touching.set(partnerId, next)
    void next.then(() => {
      if (touching.get(partnerId) === next) touching.delete(partnerId)
    })
  }

  async function applyLatest(partnerId: string, gen: number) {
    const client = session.client
    const latest = await client?.stores.messages.latest(partnerId)
    if (!client || !latest || gen !== generation) return
    if (latest.serverId !== undefined && !presenceQueried.has(partnerId)) {
      presenceQueried.add(partnerId)
      void client.refreshPresence([partnerId])
    }
    await learnNames([partnerId])
    if (gen !== generation) return
    const old = conversations.value.find((c) => c.partnerId === partnerId)
    const lastAt = old && ms(old.lastAt) > ms(latest.createdAt) ? old.lastAt : latest.createdAt
    const others = conversations.value.filter((c) => c.partnerId !== partnerId)
    conversations.value = [...others, item(partnerId, lastAt, latest)].sort(newestFirst)
  }

  /** Reloads the list; overlapping calls collapse into one more run. Never rejects. */
  function reloadConversations(): Promise<void> {
    if (reloading) {
      reloadAgain = true
      return reloading
    }
    const gen = generation
    const run = async () => {
      do {
        reloadAgain = false
        try {
          await buildConversations(gen)
        } catch {
          // Offline: the next conversationsChanged retries.
        }
      } while (reloadAgain && gen === generation)
    }
    const p = run().finally(() => {
      if (reloading === p) reloading = null
    })
    reloading = p
    return p
  }

  function mergeMessage(m: StoredMessage) {
    const list = activeMessages.value
    const i = list.findIndex((x) => x.localId === m.localId)
    if (i >= 0) list[i] = m
    // A resend may update history far above the loaded page. Inserting it here would move
    // loadOlder's cursor past every message in between. The page will read its updated state.
    else if (!hasOlder.value || !list[0] || byTime(m, list[0]) >= 0) {
      activeMessages.value = [...list, m].sort(byTime)
    }
  }

  function onMessage(m: StoredMessage) {
    if (m.conversationId === activePartnerId.value) mergeMessage(m)
    touchConversation(m.conversationId)
  }

  async function openChat(partnerId: string, user?: UserSummary) {
    if (user) remember(user)
    else if (!knownUsers.value.has(partnerId)) {
      void session.api?.users.get(partnerId).then(remember, () => {})
    }
    activePartnerId.value = partnerId
    activeMessages.value = []
    hasOlder.value = false
    sendError.value = ''
    const client = session.client
    if (!client) return
    void client.refreshPresence([partnerId])
    const page = await client.stores.messages.page(partnerId, undefined, PAGE_SIZE)
    if (activePartnerId.value !== partnerId) return
    // Rows that arrived while loading are already in the list.
    const merged = new Map(page.map((m) => [m.localId, m]))
    for (const m of activeMessages.value) merged.set(m.localId, m)
    activeMessages.value = [...merged.values()].sort(byTime)
    hasOlder.value = page.length === PAGE_SIZE
  }

  function closeChat() {
    activePartnerId.value = null
    activeMessages.value = []
    hasOlder.value = false
    sendError.value = ''
  }

  async function loadOlder() {
    const client = session.client
    const partnerId = activePartnerId.value
    const oldest = activeMessages.value[0]
    if (!client || !partnerId || !oldest || !hasOlder.value || loadingOlder.value) return
    loadingOlder.value = true
    try {
      const page = await client.stores.messages.page(partnerId, oldest.createdAt, PAGE_SIZE)
      if (activePartnerId.value !== partnerId) return
      const seen = new Set(activeMessages.value.map((m) => m.localId))
      const fresh = page.filter((m) => !seen.has(m.localId))
      activeMessages.value = [...fresh, ...activeMessages.value].sort(byTime)
      hasOlder.value = page.length === PAGE_SIZE
    } finally {
      loadingOlder.value = false
    }
  }

  function describeSendError(e: unknown): string {
    if (e instanceof ApiError) return e.detail ?? e.title
    if (e instanceof MessageTooLongError || e instanceof InvalidImageError) return e.message
    return 'Could not send the message'
  }

  /** True when the message was stored (a failed delivery shows as *failed* with Retry). */
  async function sendText(body: string): Promise<boolean> {
    const client = session.client
    const partnerId = activePartnerId.value
    if (!client || !partnerId) return false
    sendError.value = ''
    try {
      await client.pipeline.sendText(partnerId, body)
      return true
    } catch (e) {
      sendError.value = describeSendError(e)
      return false
    }
  }

  async function sendImage(file: File, caption?: string): Promise<boolean> {
    const client = session.client
    const partnerId = activePartnerId.value
    if (!client || !partnerId) return false
    sendError.value = ''
    try {
      await client.pipeline.sendImage(partnerId, file, caption)
      return true
    } catch (e) {
      sendError.value = describeSendError(e)
      return false
    }
  }

  async function retry(localId: string) {
    try {
      await session.client?.pipeline.retry(localId)
    } catch (e) {
      sendError.value = describeSendError(e)
    }
  }

  /** Sends the active partner's waiting messages now (they also go when the partner returns). */
  async function retryWaiting() {
    const partnerId = activePartnerId.value
    if (!partnerId) return
    try {
      await session.client?.pipeline.retryWaiting(partnerId)
    } catch {
      // Still waiting; the partner's return or the next tap tries again.
    }
  }

  function reset() {
    generation++
    reloading = null
    reloadAgain = false
    touching.clear()
    presenceQueried.clear()
    conversations.value = []
    online.value = new Set()
    connection.value = 'connecting'
    closeChat()
  }

  // Subscribe while a client is ready; the cleanup runs on a new client, sign-out or expiry.
  watch(
    () => session.client,
    (client, _old, onCleanup) => {
      reset()
      if (!client) return
      connection.value = client.connectionState
      online.value = new Set(client.onlineUsers)
      const offs = [
        client.on('messageAdded', onMessage),
        client.on('messageUpdated', onMessage),
        // The server list is reloaded only after a sync or a (re)connect, not per message.
        client.on('conversationsChanged', () => void reloadConversations()),
        client.on('presence', () => {
          online.value = new Set(client.onlineUsers)
        }),
        client.on('connection', (state) => {
          connection.value = state
          if (state === 'connected') void reloadConversations()
        }),
      ]
      onCleanup(() => {
        for (const off of offs) off()
      })
      void reloadConversations()
    },
    { immediate: true },
  )

  return {
    conversations,
    activePartnerId,
    activeUser,
    activeMessages,
    hasOlder,
    online,
    showReconnecting,
    sendError,
    loadingOlder,
    openChat,
    closeChat,
    loadOlder,
    sendText,
    sendImage,
    retry,
    retryWaiting,
    messages: (partnerId: string) =>
      partnerId === activePartnerId.value ? activeMessages.value : [],
  }
})
