import { ApiError } from '@/core/api/http'
import type {
  BackupRecordDto,
  ConversationDto,
  MessageDto,
  Paged,
  UserSummary,
} from '@/core/api/types'
import { ChatClient, type ChatApi, type ChatClientOptions } from '@/core/chat/chatClient'
import { parseEnvelope } from '@/core/crypto/envelope'
import { identityFingerprint } from '@/core/crypto/fingerprint'
import { b64u } from '@/core/encoding'
import { Emitter } from '@/core/events'
import type { ChatHub, ChatHubEvents } from '@/core/realtime/chatHub'
import { deleteUserDatabase } from '@/core/storage/db'
import { FakeKeyServer } from './keyServer'

// Backend ValidationLimits / CloudinaryImageStorage.
const MAX_PAGE_SIZE = 100
const MESSAGES_DEFAULT_LIMIT = 50
const CONVERSATIONS_DEFAULT_LIMIT = 20
const MESSAGE_TEXT_MAX_LENGTH = 10_000
const MAX_IMAGE_BYTES = 5 * 1024 * 1024
const MAX_PRESENCE_QUERY = 200
const RESEND_LIFETIME = 30 * 24 * 60 * 60 * 1000
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif'])

type Row = MessageDto & { at: number }
type Resend = {
  messageId: string
  requesterId: string
  senderId: string
  at: number
  unavailable: boolean
}

const isOpen = (r: Resend, now: number) => !r.unavailable && now - r.at < RESEND_LIFETIME

const clampLimit = (limit: number | undefined, fallback: number) =>
  Math.min(Math.max(limit ?? fallback, 1), MAX_PAGE_SIZE)

/** Newest first, ties by id descending (MessageRepository.GetConversationPageAsync). */
const newestFirst = (a: Row, b: Row) => b.at - a.at || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0)

/**
 * In-memory users, messages, keys and hub mirroring the backend: newest-first keyset paging,
 * `ReceiveMessage` to both parties' devices (before the sender's result), presence for partners,
 * `IdentityKeyChanged` to partners when a new identity is uploaded, and `BundlePublished` to
 * partners when a bundle is created or its identity changes.
 */
export class FakeBackend {
  readonly keys = new FakeKeyServer()
  readonly users = new Map<string, UserSummary>()
  readonly messages: Row[] = []
  /** `GET /api/messages/{partnerId}` calls, by caller. */
  readonly messageLists: { userId: string; partnerId: string }[] = []
  /** Upcoming hub `start()` calls that fail. */
  failHubStarts = 0
  /** While set, hub `start()` waits for it. */
  hubStartGate: Promise<void> | null = null
  /** Upcoming hub `SendMessage` calls that fail before reaching the server. */
  failHubSends = 0
  /** Partners whose message list fails for every caller. */
  readonly failMessageLists = new Set<string>()
  /** Hub `SendMessage`: `ReceiveMessage` echo before the result (as the backend) or after it. */
  echo: 'first' | 'last' = 'first'
  /** While set, `GET /api/conversations` waits for it. */
  conversationsGate: Promise<void> | null = null
  /** `POST /api/messages/images` results, in order: who uploaded which URL. */
  readonly imageUploads: { userId: string; url: string }[] = []
  /** Upcoming image uploads that fail with a 503. */
  failImageUploads = 0
  /** Chat work can push more work to a client that was already idle. */
  deliveries = 0

  private readonly requests = new Map<string, Resend>()
  private readonly backups = new Map<string, { keyCheck: string; records: BackupRecordDto[] }>()
  private backupSeq = 0
  private readonly connected = new Set<FakeHub>()
  private readonly pending = new Set<Promise<void>>()
  private seq = 0
  private uploadSeq = 0
  private lastAt = 0

  constructor(readonly now: () => number) {}

  addUser(id: string, fullName: string): void {
    this.users.set(id, { id, fullName, profilePic: null })
  }

  api(userId: string): ChatApi {
    const keys = this.keys.api(userId)
    return {
      backup: {
        get: async () => {
          const backup = this.backups.get(userId)
          if (!backup) return null
          return { keyCheck: backup.keyCheck, recordCount: backup.records.length }
        },
        put: async (keyCheck) => {
          if (b64u.decode(keyCheck).length !== 16) throw new ApiError(400, 'Bad Request')
          this.backups.set(userId, { keyCheck, records: [] })
        },
        delete: async () => {
          this.backups.delete(userId)
        },
        upload: async (records) => {
          if (records.length < 1 || records.length > 100) throw new ApiError(400, 'Bad Request')
          for (const ciphertext of records) {
            const size = b64u.decode(ciphertext).length
            if (size < 28 || size > 16 * 1024) throw new ApiError(400, 'Bad Request')
          }
          const backup = this.backups.get(userId)
          if (!backup) throw new ApiError(404, 'Not Found')
          for (const ciphertext of records) {
            backup.records.push({ id: ++this.backupSeq, ciphertext })
          }
        },
        records: async (after = 0, limit = 500) => {
          if (after < 0 || limit < 1 || limit > 500) throw new ApiError(400, 'Bad Request')
          const rows = this.backups.get(userId)?.records.filter((r) => r.id > after) ?? []
          const items = rows.slice(0, limit).map((r) => ({ ...r }))
          return { items, nextAfter: rows.length > limit ? items.at(-1)!.id : null }
        },
      },
      users: {
        get: async (id) => {
          const u = this.users.get(id)
          if (!u) throw new ApiError(404, 'Not Found')
          return { ...u }
        },
      },
      conversations: {
        list: async (cursor, limit) => {
          await this.conversationsGate
          return this.conversations(userId, cursor, limit)
        },
      },
      messages: {
        list: async (partnerId, cursor, limit) => this.page(userId, partnerId, cursor, limit),
        send: async (receiverId, msg) => this.sendRest(userId, receiverId, msg),
        uploadImage: async (image) => this.uploadImage(userId, image),
      },
      resendRequests: {
        request: async (ids) => this.requestResends(userId, ids),
        list: async () => {
          const all = [...this.requests.values()].sort(
            (a, b) => a.at - b.at || a.messageId.localeCompare(b.messageId),
          )
          return {
            toFulfil: all
              .filter((r) => r.senderId === userId && isOpen(r, this.now()))
              .slice(0, 500)
              .map(({ messageId, requesterId }) => ({ messageId, requesterId })),
            unavailable: all
              .filter((r) => r.requesterId === userId && !isOpen(r, this.now()))
              .slice(0, 500)
              .map((r) => r.messageId),
          }
        },
        unavailable: async (id) => {
          const r = this.requests.get(id)
          if (!r || r.senderId !== userId) throw new ApiError(404, 'Not Found')
          r.unavailable = true
        },
        delete: async (id) => {
          const r = this.requests.get(id)
          if (!r || (r.senderId !== userId && r.requesterId !== userId)) {
            throw new ApiError(404, 'Not Found')
          }
          this.requests.delete(id)
        },
      },
      keys: {
        ...keys,
        uploadBundle: async (req) => {
          const before = this.keys.bundles.get(userId)?.identityPublicKey
          await keys.uploadBundle(req)
          if (before === req.identityPublicKey) return
          const partners = this.hubsOf(this.partnersOf(userId))
          if (before !== undefined) for (const h of partners) h.emit('identityKeyChanged', userId)
          for (const h of partners) h.emit('bundlePublished', userId)
        },
      },
    }
  }

  private requestResends(requesterId: string, ids: string[]): void {
    if (ids.length < 1 || ids.length > 100) throw new ApiError(400, 'Bad Request')
    const added: Resend[] = []
    const at = this.now()
    for (const messageId of new Set(ids)) {
      const m = this.messages.find((m) => m.id === messageId)
      if (!m || m.receiverId !== requesterId) throw new ApiError(400, 'Bad Request')
      if (this.requests.has(messageId)) continue
      added.push({ messageId, requesterId, senderId: m.senderId, at, unavailable: false })
    }
    const open = [...this.requests.values()].filter(
      (r) => r.requesterId === requesterId && isOpen(r, at),
    )
    if (open.length + added.length > 500) {
      const e = new ApiError(409, 'Conflict')
      e.type = 'too-many-resend-requests'
      throw e
    }
    for (const r of added) this.requests.set(r.messageId, r)
    for (const hub of this.hubsOf(new Set(added.map((r) => r.senderId)))) {
      this.deliveries++
      hub.emit('resendRequested')
    }
  }

  hub(userId: string): FakeHub {
    return new FakeHub(this, userId)
  }

  /** Stores a message as `MessageService.SendAsync` does and pushes it to both parties. */
  post(
    senderId: string,
    receiverId: string,
    text: string | null,
    imageUrl: string | null = null,
    at?: number,
  ): MessageDto {
    const dto = this.store(senderId, receiverId, text, imageUrl, at)
    this.deliver(dto, 'now')
    return dto
  }

  /** `DELETE /api/keys/bundle?fingerprint=…` by `userId` (a sign-out retiring its keys). */
  retireBundle(userId: string, fingerprint: string): Promise<boolean> {
    return this.keys.retire(userId, fingerprint)
  }

  /** Resolves once every queued `ReceiveMessage` has been pushed. */
  async settled(): Promise<void> {
    while (this.pending.size > 0) await Promise.all(this.pending)
  }

  pendingCount(): number {
    return this.pending.size
  }

  isOnline(userId: string): boolean {
    return [...this.connected].some((h) => h.userId === userId)
  }

  partnersOf(userId: string): Set<string> {
    const out = new Set<string>()
    for (const m of this.messages) {
      if (m.senderId === userId) out.add(m.receiverId)
      if (m.receiverId === userId) out.add(m.senderId)
    }
    return out
  }

  connect(hub: FakeHub): void {
    const wasOnline = this.isOnline(hub.userId)
    this.connected.add(hub)
    if (!wasOnline) {
      for (const h of this.hubsOf(this.partnersOf(hub.userId))) h.emit('userOnline', hub.userId)
    }
  }

  disconnect(hub: FakeHub): void {
    this.connected.delete(hub)
    if (!this.isOnline(hub.userId)) {
      for (const h of this.hubsOf(this.partnersOf(hub.userId))) h.emit('userOffline', hub.userId)
    }
  }

  store(
    senderId: string,
    receiverId: string,
    text: string | null,
    imageUrl: string | null,
    at?: number,
  ): MessageDto {
    // Server timestamps advance even when the test clock stands still.
    at ??= Math.max(this.now(), this.lastAt + 1)
    this.lastAt = Math.max(this.lastAt, at)
    if (text !== null && text.trim() === '') text = null
    if (senderId === receiverId) throw new ApiError(400, 'You cannot send a message to yourself.')
    if (text === null && imageUrl === null) throw new ApiError(400, 'Text or image required.')
    if (text !== null && text.length > MESSAGE_TEXT_MAX_LENGTH) throw new ApiError(400, 'Too long')
    if (!this.users.has(receiverId)) throw new ApiError(404, 'Recipient not found.')
    this.seq += 1
    const id = `m-${String(this.seq).padStart(6, '0')}`
    const row: Row = {
      id,
      senderId,
      receiverId,
      text,
      imageUrl,
      createdAt: new Date(at).toISOString(),
      at,
    }
    this.messages.push(row)
    return this.toDto(row)
  }

  /** `'now'`: before the caller continues (backend order); `'later'`: on a later macrotask. */
  deliver(dto: MessageDto, when: 'now' | 'later'): void {
    const push = () => {
      this.deliveries++
      for (const h of this.hubsOf(new Set([dto.senderId, dto.receiverId]))) {
        h.emit('message', { ...dto })
      }
    }
    if (when === 'now') return push()
    const p = new Promise<void>((resolve) =>
      setTimeout(() => {
        push()
        resolve()
      }, 0),
    )
    this.pending.add(p)
    void p.then(() => this.pending.delete(p))
  }

  private hubsOf(userIds: Set<string>): FakeHub[] {
    return [...this.connected].filter((h) => userIds.has(h.userId))
  }

  private toDto(r: Row): MessageDto {
    return {
      id: r.id,
      senderId: r.senderId,
      receiverId: r.receiverId,
      text: r.text,
      imageUrl: r.imageUrl,
      createdAt: r.createdAt,
    }
  }

  /** `POST /api/messages/images`: the URL lies in the uploader's own folder. */
  private async uploadImage(userId: string, image: Blob): Promise<{ url: string }> {
    if (this.failImageUploads > 0) {
      this.failImageUploads -= 1
      throw new ApiError(503, 'Service Unavailable')
    }
    if (image.size > MAX_IMAGE_BYTES) throw new ApiError(400, 'Image too large')
    if (!IMAGE_TYPES.has(image.type)) throw new ApiError(400, 'Unsupported image type')
    const url = `https://images.test/${userId}/${++this.uploadSeq}.img`
    this.imageUploads.push({ userId, url })
    return { url }
  }

  /** The backend accepts only image URLs from the sender's own upload folder. */
  checkImageUrl(userId: string, imageUrl: string | null | undefined): string | null {
    if (imageUrl === undefined || imageUrl === null || imageUrl.trim() === '') return null
    if (!imageUrl.startsWith(`https://images.test/${userId}/`)) {
      throw new ApiError(400, 'Bad Request', 'The image URL is not one of your uploads.')
    }
    return imageUrl
  }

  private async sendRest(
    userId: string,
    receiverId: string,
    msg: { text?: string; imageUrl?: string },
  ): Promise<MessageDto> {
    const imageUrl = this.checkImageUrl(userId, msg.imageUrl)
    try {
      await this.gate(receiverId, msg.text ?? null)
    } catch (e) {
      if (e instanceof RecipientKeysChanged) {
        const err = new ApiError(409, 'Conflict', e.message)
        err.type = 'recipient-keys-changed'
        throw err
      }
      if (e instanceof NotVersion2) throw new ApiError(400, 'Bad Request', e.message)
      throw e
    }
    return this.post(userId, receiverId, msg.text ?? null, imageUrl)
  }

  /**
   * MessageService's delivery gate: text must be an envelope v2 addressed to the fingerprint of
   * the receiver's current identity key. Image-only sends are not gated.
   */
  async gate(receiverId: string, text: string | null): Promise<void> {
    if (text === null || text.trim() === '') return
    let to: string | undefined
    try {
      const env = parseEnvelope(text)
      if (env.v === 2) to = env.to
    } catch {
      // Not an envelope.
    }
    if (to === undefined) throw new NotVersion2()
    const bundle = this.keys.bundles.get(receiverId)
    const current = bundle && (await identityFingerprint(b64u.decode(bundle.identityPublicKey)))
    if (to !== current) throw new RecipientKeysChanged()
  }

  private page(
    userId: string,
    partnerId: string,
    cursor: string | undefined,
    limit: number | undefined,
  ): Paged<MessageDto> {
    this.messageLists.push({ userId, partnerId })
    if (this.failMessageLists.has(partnerId)) throw new ApiError(503, 'Service Unavailable')
    const take = clampLimit(limit, MESSAGES_DEFAULT_LIMIT)
    let rows = this.messages
      .filter(
        (m) =>
          (m.senderId === userId && m.receiverId === partnerId) ||
          (m.senderId === partnerId && m.receiverId === userId),
      )
      .sort(newestFirst)
    if (cursor) {
      const [at, id] = JSON.parse(cursor) as [number, string]
      rows = rows.filter((m) => m.at < at || (m.at === at && m.id < id))
    }
    const page = rows.slice(0, take)
    const last = page.at(-1)
    return {
      items: page.map((r) => this.toDto(r)),
      nextCursor: rows.length > take && last ? JSON.stringify([last.at, last.id]) : null,
    }
  }

  /** Newest activity first, ties by partner id; the cursor is the last item's timestamp. */
  private conversations(
    userId: string,
    cursor: string | undefined,
    limit: number | undefined,
  ): Paged<ConversationDto> {
    const take = clampLimit(limit, CONVERSATIONS_DEFAULT_LIMIT)
    const last = new Map<string, number>()
    for (const m of this.messages) {
      const partner =
        m.senderId === userId ? m.receiverId : m.receiverId === userId ? m.senderId : null
      if (partner !== null) last.set(partner, Math.max(last.get(partner) ?? 0, m.at))
    }
    let rows = [...last].sort(([pa, a], [pb, b]) => b - a || (pa < pb ? -1 : pa > pb ? 1 : 0))
    if (cursor) rows = rows.filter(([, at]) => at < Number(cursor))
    const page = rows.slice(0, take)
    const tail = page.at(-1)
    return {
      items: page
        .filter(([id]) => this.users.has(id))
        .map(([id, at]) => ({ user: { ...this.users.get(id)! }, lastMessageAt: iso(at) })),
      nextCursor: rows.length > take && tail ? String(tail[1]) : null,
    }
  }
}

class RecipientKeysChanged extends Error {
  constructor() {
    super("The recipient's keys have changed. Fetch their new keys and try again.")
  }
}

class NotVersion2 extends Error {
  constructor() {
    super('Message text must be a version 2 envelope.')
  }
}

const iso = (ms: number) => new Date(ms).toISOString()

export class FakeHub implements ChatHub {
  private readonly events = new Emitter<ChatHubEvents>()
  private connected = false
  startCalls = 0

  constructor(
    private readonly backend: FakeBackend,
    readonly userId: string,
  ) {}

  async start(): Promise<void> {
    this.startCalls += 1
    await this.backend.hubStartGate
    if (this.backend.failHubStarts > 0) {
      this.backend.failHubStarts -= 1
      throw new Error('Failed to connect')
    }
    if (this.connected) return
    this.connected = true
    this.backend.connect(this)
  }

  async stop(): Promise<void> {
    if (!this.connected) return
    this.connected = false
    this.backend.disconnect(this)
    this.events.emit('closed')
  }

  async sendMessage(receiverId: string, text: string, imageUrl?: string): Promise<MessageDto> {
    if (!this.connected) throw new Error('Not connected')
    if (this.backend.failHubSends > 0) {
      this.backend.failHubSends -= 1
      throw new Error('Connection lost')
    }
    let image: string | null
    try {
      image = this.backend.checkImageUrl(this.userId, imageUrl)
    } catch (e) {
      throw new Error((e as ApiError).detail)
    }
    try {
      await this.backend.gate(receiverId, text)
    } catch (e) {
      // The hub reports both as plain HubExceptions.
      if (e instanceof RecipientKeysChanged) throw new Error(`recipient-keys-changed: ${e.message}`)
      if (e instanceof NotVersion2) throw new Error(e.message)
      throw e
    }
    const dto = this.backend.store(this.userId, receiverId, text, image)
    this.backend.deliver(dto, this.backend.echo === 'first' ? 'now' : 'later')
    return dto
  }

  async getOnlineUsers(ids: string[]): Promise<string[]> {
    if (ids.length > MAX_PRESENCE_QUERY) throw new Error('Too many ids')
    const partners = this.backend.partnersOf(this.userId)
    return ids.filter((id) => partners.has(id) && this.backend.isOnline(id))
  }

  on<K extends keyof ChatHubEvents>(event: K, fn: (...args: ChatHubEvents[K]) => void) {
    return this.events.on(event, fn)
  }

  emit<K extends keyof ChatHubEvents>(event: K, ...args: ChatHubEvents[K]): void {
    this.events.emit(event, ...args)
  }

  /** The connection dropped and came back (SignalR automatic reconnect). */
  reconnect(): void {
    this.events.emit('reconnecting')
    this.events.emit('reconnected')
  }
}

let worlds = 0

/** Users on one FakeBackend with their ChatClients; `dispose` stops them and deletes their dbs. */
export class World {
  /** Server time. */
  clock = 1_800_000_000_000
  /** How far the clients' local clocks are ahead of the server (ms; negative: behind). */
  skewMs = 0
  readonly backend = new FakeBackend(() => this.clock)
  readonly hubs = new Map<string, FakeHub>()
  readonly logouts: string[] = []
  private readonly clients = new Set<ChatClient>()
  private readonly prefix = `w${++worlds}`

  /** Registers the user (`alice` → id `w1-alice`, name `Alice`) if needed and starts a client. */
  async start(name: string, opts: Partial<ChatClientOptions> = {}): Promise<ChatClient> {
    const id = this.id(name)
    if (!this.backend.users.has(id)) {
      this.backend.addUser(id, name[0]!.toUpperCase() + name.slice(1))
    }
    const client = await ChatClient.start({
      user: {
        id,
        email: `${name}@example.test`,
        fullName: this.backend.users.get(id)!.fullName,
        profilePic: null,
        createdAt: new Date(this.clock).toISOString(),
      },
      api: this.backend.api(id),
      auth: { logout: async () => void this.logouts.push(id) },
      hubFactory: () => {
        const hub = this.backend.hub(id)
        this.hubs.set(id, hub)
        return hub
      },
      now: () => this.clock + this.skewMs,
      serverNow: () => this.clock,
      retryDelaysMs: [1],
      ...opts,
    })
    this.clients.add(client)
    return client
  }

  id(name: string): string {
    return `${this.prefix}-${name}`
  }

  addUser(name: string): string {
    const id = this.id(name)
    this.backend.addUser(id, name[0]!.toUpperCase() + name.slice(1))
    return id
  }

  /** Waits until every queued delivery and every client's background work has finished. */
  async settle(): Promise<void> {
    let seen: number
    do {
      seen = this.backend.deliveries
      await this.backend.settled()
      for (const c of this.clients) await c.idle()
    } while ((await this.busy()) || this.backend.deliveries !== seen)
  }

  async stop(client: ChatClient): Promise<void> {
    await this.settle()
    await this.stopNow(client)
  }

  /** Stops without waiting for deliveries or background work first (as a tab takeover does). */
  async stopNow(client: ChatClient): Promise<void> {
    this.clients.delete(client)
    await client.stop()
  }

  async dispose(): Promise<void> {
    await this.settle()
    for (const c of this.clients) await c.stop()
    this.clients.clear()
    for (const id of this.backend.users.keys()) await deleteUserDatabase(id)
  }

  private async busy(): Promise<boolean> {
    await new Promise((r) => setTimeout(r, 0))
    return this.backend.pendingCount() > 0
  }
}
