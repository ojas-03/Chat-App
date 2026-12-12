import { defineStore } from 'pinia'
import { computed, ref, shallowRef, watch } from 'vue'
import { ApiError } from '../../core/api/http'
import type { UserSummary } from '../../core/api/types'
import type { ConnectionState } from '../../core/chat/chatClient'
import { InvalidImageError } from '../../core/chat/pipeline'
import { MessageTooLongError } from '../../core/crypto/envelope'
import { NoBundleError } from '../../core/crypto/sessionManager'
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

export function previewOf(m: StoredMessage | undefined): string {
  if (!m) return ''
  switch (m.kind) {
    case 'text':
    case 'system':
      return m.body ?? ''
    case 'image':
      return m.body ? `📷 Photo ${m.body}` : '📷 Photo'
    case 'undecryptable':
      return 'Message could not be decrypted'
    case 'unavailable':
      return 'Content unavailable'
  }
}

const byTime = (a: StoredMessage, b: StoredMessage) =>
  a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0

export const useChatStore = defineStore('chat', () => {
  const session = useSessionStore()

  const conversations = ref<ConversationItem[]>([])
  const activePartnerId = ref<string | null>(null)
  const activeMessages = ref<StoredMessage[]>([])
  const hasOlder = ref(false)
  const online = ref(new Set<string>())
  const connection = ref<ConnectionState>('disconnected')
  const wasConnected = ref(false)
  const sendError = ref('')
  const loadingOlder = shallowRef(false)

  // Partners known only through local messages, and every name seen so far.
  const localPartners = new Set<string>()
  const knownUsers = ref(new Map<string, UserSummary>())

  let generation = 0
  let reloading: Promise<void> | null = null
  let reloadAgain = false

  const showReconnecting = computed(() => wasConnected.value && connection.value !== 'connected')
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

  async function buildConversations(gen: number) {
    const client = session.client
    if (!client) return
    const remote = await fetchAllConversations(gen)
    if (gen !== generation) return
    const ids = new Map<string, { user: UserSummary | undefined; lastAt: string }>()
    for (const c of remote) {
      remember(c.user)
      ids.set(c.user.id, { user: c.user, lastAt: c.lastMessageAt })
    }
    for (const id of localPartners) if (!ids.has(id)) ids.set(id, { user: undefined, lastAt: '' })
    const items: ConversationItem[] = []
    for (const [partnerId, info] of ids) {
      const latest = await client.stores.messages.latest(partnerId)
      let user = info.user ?? knownUsers.value.get(partnerId)
      if (!user) {
        user = await session.api?.users.get(partnerId).catch(() => undefined)
        if (user) remember(user)
      }
      if (gen !== generation) return
      const localAt = latest?.createdAt ?? ''
      items.push({
        partnerId,
        name: user?.fullName ?? 'Unknown user',
        profilePic: user?.profilePic ?? null,
        lastAt: localAt > info.lastAt ? localAt : info.lastAt,
        preview: previewOf(latest),
      })
    }
    items.sort((a, b) => (a.lastAt < b.lastAt ? 1 : a.lastAt > b.lastAt ? -1 : 0))
    conversations.value = items
    void client.refreshPresence(items.map((c) => c.partnerId))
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
    else activeMessages.value = [...list, m].sort(byTime)
  }

  function onMessage(m: StoredMessage) {
    localPartners.add(m.conversationId)
    if (m.conversationId === activePartnerId.value) mergeMessage(m)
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
    if (e instanceof NoBundleError) {
      return `${activeUser.value?.fullName ?? 'This contact'} hasn't set up encryption yet`
    }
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

  function reset() {
    generation++
    reloading = null
    reloadAgain = false
    localPartners.clear()
    conversations.value = []
    online.value = new Set()
    wasConnected.value = false
    connection.value = 'disconnected'
    closeChat()
  }

  // Subscribe while a client is ready; the cleanup runs on a new client, sign-out or expiry.
  watch(
    () => session.client,
    (client, _old, onCleanup) => {
      reset()
      if (!client) return
      connection.value = client.connectionState
      wasConnected.value = client.connectionState === 'connected'
      online.value = new Set(client.onlineUsers)
      const offs = [
        client.on('messageAdded', (m) => {
          onMessage(m)
        }),
        client.on('messageUpdated', (m) => {
          if (m.conversationId === activePartnerId.value) mergeMessage(m)
          void reloadConversations()
        }),
        client.on('conversationsChanged', () => void reloadConversations()),
        client.on('presence', () => {
          online.value = new Set(client.onlineUsers)
        }),
        client.on('connection', (state) => {
          connection.value = state
          if (state === 'connected') wasConnected.value = true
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
    messages: (partnerId: string) =>
      partnerId === activePartnerId.value ? activeMessages.value : [],
  }
})
