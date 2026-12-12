import type { MessageDto } from '../api/types'
import { assertWithinLimit } from '../crypto/envelope'
import { DuplicateMessageError } from '../crypto/ratchet'
import { StaleDeviceError, type SessionManager } from '../crypto/sessionManager'
import type { Emitter } from '../events'
import { withLock } from '../locks'
import type { ChatHub } from '../realtime/chatHub'
import type { StoredMessage, Stores } from '../storage/stores'

export type ConnectionState = 'connected' | 'reconnecting' | 'disconnected'

export type ChatEvents = {
  messageAdded: [StoredMessage]
  messageUpdated: [StoredMessage]
  conversationsChanged: []
  presence: [userId: string, online: boolean]
  identityChanged: [partnerId: string]
  staleDevice: []
  connection: [ConnectionState]
}

/** Clock-skew allowance: older messages were encrypted for an earlier identity of this account. */
export const KEY_CREATION_SKEW_MS = 5 * 60 * 1000

// Backend ValidationLimits.MaxImageBytes and CloudinaryImageStorage's allowed content types.
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024
export const IMAGE_TYPES: readonly string[] = ['image/jpeg', 'image/png', 'image/gif', 'image/webp']

export class InvalidImageError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'InvalidImageError'
  }
}

export type PipelineDeps = {
  stores: Pick<Stores, 'messages'>
  sessions: Pick<SessionManager, 'encrypt' | 'decrypt'>
  hub: Pick<ChatHub, 'sendMessage'>
  /** `POST /api/messages/{receiverId}` (multipart). */
  sendImageRest(receiverId: string, msg: { text?: string; image?: Blob }): Promise<MessageDto>
  me: string
  /** When this device's keys were created (ms). */
  keysCreatedAt: number
  now: () => number
  events: Pick<Emitter<ChatEvents>, 'emit'>
}

/** Serialises every store read-modify-write of one conversation (conversationId = partnerId). */
const convLock = (partnerId: string) => 'conv:' + partnerId

/**
 * Send, receive and retry. Store writes for a conversation run under its `conv:` lock; network
 * calls run outside it, except the image upload. The lock is taken before SessionManager's
 * `session:` lock, never inside it.
 */
export class MessagePipeline {
  /** Messages created before this (ms) are skipped. */
  readonly cutoff: number
  /** Own messages whose hub call is in flight in this instance. */
  private readonly inFlight = new Set<string>()

  constructor(private readonly deps: PipelineDeps) {
    this.cutoff = deps.keysCreatedAt - KEY_CREATION_SKEW_MS
  }

  /** Stores the message as *sending*, then sends it; resolves (never throws) on hub failure. */
  async sendText(partnerId: string, body: string): Promise<StoredMessage> {
    assertWithinLimit(body)
    const envelope = await this.deps.sessions.encrypt(partnerId, { type: 'text', body })
    const row: StoredMessage = {
      localId: crypto.randomUUID(),
      conversationId: partnerId,
      direction: 'out',
      kind: 'text',
      body,
      envelope,
      status: 'sending',
      createdAt: this.nowIso(),
    }
    await this.locked(partnerId, async () => {
      await this.add(row)
      this.inFlight.add(row.localId)
    })
    return this.deliver(row)
  }

  /** Re-sends a *failed* message's stored envelope (never re-encrypts); otherwise a no-op. */
  async retry(localId: string): Promise<StoredMessage> {
    const found = await this.deps.stores.messages.get(localId)
    if (!found) throw new Error('Message not found')
    const claimed = await this.locked(found.conversationId, async () => {
      const current = await this.deps.stores.messages.get(localId)
      if (!current || current.status !== 'failed' || current.envelope === undefined) return null
      this.inFlight.add(localId)
      return this.patch(current, { status: 'sending' })
    })
    if (!claimed) return (await this.deps.stores.messages.get(localId)) ?? found
    return this.deliver(claimed)
  }

  /**
   * Uploads an image (and the encrypted caption) and stores it once the server has it. The upload
   * runs inside the conversation lock so the echo finds the stored id. Failures throw; nothing is
   * stored and there is no retry.
   */
  async sendImage(partnerId: string, file: Blob, caption?: string): Promise<StoredMessage> {
    if (!IMAGE_TYPES.includes(file.type)) {
      throw new InvalidImageError('Only JPEG, PNG, GIF and WebP images can be sent')
    }
    if (file.size > MAX_IMAGE_BYTES) throw new InvalidImageError('The image must not exceed 5 MB')
    // The backend drops a blank caption, so a whitespace-only one is not encrypted either.
    const body = caption?.trim() ? caption : undefined
    let envelope: string | undefined
    if (body !== undefined) {
      assertWithinLimit(body)
      envelope = await this.deps.sessions.encrypt(partnerId, { type: 'text', body })
    }
    return this.locked(partnerId, async () => {
      const dto = await this.deps.sendImageRest(partnerId, { text: envelope, image: file })
      return this.add({
        localId: crypto.randomUUID(),
        serverId: dto.id,
        conversationId: partnerId,
        direction: 'out',
        kind: 'image',
        body,
        imageUrl: dto.imageUrl ?? undefined,
        envelope,
        status: 'sent',
        createdAt: dto.createdAt,
      })
    })
  }

  /** Stores a pushed or synced message; null when it is skipped. Idempotent per server id. */
  async receive(dto: MessageDto): Promise<StoredMessage | null> {
    const outgoing = dto.senderId === this.deps.me
    const partnerId = outgoing ? dto.receiverId : dto.senderId
    return this.locked(partnerId, async () => {
      if (await this.deps.stores.messages.getByServerId(dto.id)) return null
      if (Date.parse(dto.createdAt) < this.cutoff) return null
      return outgoing ? this.receiveOwn(partnerId, dto) : this.receiveIncoming(partnerId, dto)
    })
  }

  /** Adds a local system line (e.g. a security code change) to the conversation. */
  addSystemLine(partnerId: string, body: string): Promise<StoredMessage> {
    return this.locked(partnerId, () =>
      this.add({
        localId: crypto.randomUUID(),
        conversationId: partnerId,
        direction: 'in',
        kind: 'system',
        body,
        status: 'received',
        createdAt: this.nowIso(),
      }),
    )
  }

  /** Marks own messages left *sending* by an earlier run (e.g. a crash) as *failed*. */
  async failOrphans(): Promise<void> {
    for (const m of await this.deps.stores.messages.pendingOutgoing()) {
      if (this.inFlight.has(m.localId)) continue
      await this.locked(m.conversationId, async () => {
        const current = await this.deps.stores.messages.get(m.localId)
        if (current?.status === 'sending' && !this.inFlight.has(m.localId)) {
          await this.patch(current, { status: 'failed' })
        }
      })
    }
  }

  /** Hub send of a stored *sending* row; the caller has added it to `inFlight`. */
  private async deliver(row: StoredMessage): Promise<StoredMessage> {
    const { localId, conversationId: partnerId } = row
    try {
      let dto: MessageDto | null = null
      try {
        dto = await this.deps.hub.sendMessage(partnerId, row.envelope!)
      } catch {
        // Marked failed below; the user can retry.
      }
      return await this.locked(partnerId, async () => {
        const current = await this.deps.stores.messages.get(localId)
        if (!current) return row
        if (dto) {
          // The echo may already have matched the envelope and stored the id.
          if (current.serverId !== undefined) return current
          return this.patch(current, { serverId: dto.id, status: 'sent', createdAt: dto.createdAt })
        }
        if (current.status !== 'sending') return current
        return this.patch(current, { status: 'failed' })
      })
    } finally {
      this.inFlight.delete(localId)
    }
  }

  /** Own message from another device, the echo, or sync: match it to a pending local one. */
  private async receiveOwn(partnerId: string, dto: MessageDto): Promise<StoredMessage> {
    if (dto.text !== null) {
      const pending = await this.deps.stores.messages.findPendingByEnvelope(partnerId, dto.text)
      if (pending) {
        return this.patch(pending, { serverId: dto.id, status: 'sent', createdAt: dto.createdAt })
      }
    }
    // Sent from an earlier session: the ratchet keys are gone, so the text cannot be read.
    return this.add({
      localId: crypto.randomUUID(),
      serverId: dto.id,
      conversationId: partnerId,
      direction: 'out',
      kind: dto.imageUrl !== null ? 'image' : 'unavailable',
      imageUrl: dto.imageUrl ?? undefined,
      status: 'sent',
      createdAt: dto.createdAt,
    })
  }

  private async receiveIncoming(partnerId: string, dto: MessageDto): Promise<StoredMessage | null> {
    let body: string | undefined
    let ratchetKey: string | undefined
    if (dto.text !== null) {
      try {
        const out = await this.deps.sessions.decrypt(partnerId, dto.text)
        body = out.payload.body
        ratchetKey = out.ratchetKey
      } catch (e) {
        // A re-sent copy, or a message for this account's newer device: nothing to show.
        if (e instanceof DuplicateMessageError || e instanceof StaleDeviceError) return null
      }
    }
    const kind = dto.imageUrl !== null ? 'image' : body !== undefined ? 'text' : 'undecryptable'
    return this.add({
      localId: crypto.randomUUID(),
      serverId: dto.id,
      conversationId: partnerId,
      direction: 'in',
      kind,
      body,
      imageUrl: dto.imageUrl ?? undefined,
      envelope: dto.text ?? undefined,
      status: 'received',
      createdAt: dto.createdAt,
      ratchetKey,
    })
  }

  private locked<T>(partnerId: string, fn: () => Promise<T>): Promise<T> {
    return withLock(convLock(partnerId), fn)
  }

  /** Call inside the conversation lock. */
  private async add(m: StoredMessage): Promise<StoredMessage> {
    await this.deps.stores.messages.add(m)
    this.deps.events.emit('messageAdded', m)
    this.deps.events.emit('conversationsChanged')
    return m
  }

  /** Call inside the conversation lock. */
  private async patch(m: StoredMessage, p: Partial<StoredMessage>): Promise<StoredMessage> {
    await this.deps.stores.messages.update(m.localId, p)
    const next = { ...m, ...p }
    this.deps.events.emit('messageUpdated', next)
    return next
  }

  private nowIso(): string {
    return new Date(this.deps.now()).toISOString()
  }
}
