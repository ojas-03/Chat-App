import { ApiError } from '../api/http'
import type { MessageDto } from '../api/types'
import { assertWithinLimit, resendOf, type Payload } from '../crypto/envelope'
import { DuplicateMessageError } from '../crypto/ratchet'
import { NoBundleError, type SessionManager } from '../crypto/sessionManager'
import type { Emitter } from '../events'
import { withLock } from '../locks'
import type { ChatHub } from '../realtime/chatHub'
import type { PreparedWrite, StoredMessage, Stores } from '../storage/stores'
import type { ResendCoordinator } from './resend'

/** `connecting` until the first connect attempt succeeds or fails. */
export type ConnectionState = 'connecting' | 'connected' | 'reconnecting' | 'disconnected'

export type ChatEvents = {
  messageAdded: [StoredMessage]
  messageUpdated: [StoredMessage]
  /** The server's conversation list may have changed (after a sync). */
  conversationsChanged: []
  presence: [userId: string, online: boolean]
  identityChanged: [partnerId: string]
  staleDevice: []
  connection: [ConnectionState]
}

// Backend ValidationLimits.MaxImageBytes and CloudinaryImageStorage's allowed content types.
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024
export const IMAGE_TYPES: readonly string[] = ['image/jpeg', 'image/png', 'image/gif', 'image/webp']

export class InvalidImageError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'InvalidImageError'
  }
}

/** The chat was stopped in this window (sign-out, expiry, or another tab took over). */
export class ClientStoppedError extends Error {
  constructor(message = 'Orvyx has stopped in this window') {
    super(message)
    this.name = 'ClientStoppedError'
  }
}

/**
 * The server refused a message because it was not encrypted for the recipient's current identity:
 * they retired their keys (signed out) or have new ones. It waits until they publish a bundle.
 */
export class RecipientKeysChangedError extends Error {
  constructor(message = "The recipient's keys have changed") {
    super(message)
    this.name = 'RecipientKeysChangedError'
  }

  /** REST: 409 with problem type `recipient-keys-changed`; hub: a HubException naming it. */
  static from(e: unknown): RecipientKeysChangedError | null {
    if (e instanceof RecipientKeysChangedError) return e
    if (e instanceof ApiError) {
      return e.status === 409 && e.type === 'recipient-keys-changed'
        ? new RecipientKeysChangedError(e.message)
        : null
    }
    if (e instanceof Error && e.message.includes('recipient-keys-changed:')) {
      return new RecipientKeysChangedError(e.message)
    }
    return null
  }
}

export type PipelineDeps = {
  stores: Pick<Stores, 'messages' | 'prepare' | 'commit'>
  sessions: Pick<
    SessionManager,
    'encrypt' | 'decrypt' | 'restartSession' | 'recipientOf' | 'ownFingerprint'
  >
  hub: Pick<ChatHub, 'sendMessage'>
  /** `POST /api/messages/{receiverId}` (multipart). */
  sendRest(receiverId: string, msg: { text?: string; imageUrl?: string }): Promise<MessageDto>
  /** `POST /api/messages/images`. */
  uploadImage(image: Blob): Promise<{ url: string }>
  checkStale(): void
  /** Recheck after async work before a background retry writes or sends. */
  canDeliver(): boolean
  queue: ResendCoordinator['queue']
  me: string
  /** Estimated server time (ms), for local timestamps that sort among the server's. */
  now: () => number
  events: Pick<Emitter<ChatEvents>, 'emit'>
}

/** Serialises every store read-modify-write of one conversation (conversationId = partnerId). */
const convLock = (partnerId: string) => 'conv:' + partnerId

const ignore = () => {}

/**
 * Where a received message sorts: the server's time, or for a resent message (the only kind with
 * `sentAt`) its original time, unless that is not a date or later than the server's time.
 */
function orderTime(sentAt: string | undefined, serverAt: string): string {
  if (sentAt === undefined) return serverAt
  const t = Date.parse(sentAt)
  if (Number.isNaN(t) || t > Date.parse(serverAt)) return serverAt
  return new Date(t).toISOString()
}

/**
 * Send, receive and retry. Store writes for a conversation run under its `conv:` lock; network
 * calls run outside it, except an image send and the resend of a waiting message (their echo must
 * find the stored id). The lock is taken before SessionManager's
 * `session:` lock, never inside it. A decrypted message is stored in the same transaction as the
 * ratchet state it consumed, so a failure loses neither: the next sync fetches it again.
 */
export class MessagePipeline {
  /** Own messages whose hub call is in flight in this instance. */
  private readonly inFlight = new Set<string>()
  /** Public calls in progress; `close` waits for them. */
  private readonly work = new Set<Promise<void>>()
  /** `retryWaiting` runs per partner; `again` asks it for one more pass. */
  private readonly retrying = new Map<string, { again: boolean; done: Promise<void> }>()
  private closed = false
  /** One identity per client lifetime. Do not unseal and hash its key for every history row. */
  private fingerprint?: string
  /** The last local timestamp handed out (ms). */
  private lastLocalTime = -Infinity

  constructor(private readonly deps: PipelineDeps) {}

  /**
   * Encrypts and stores the message as *sending* in one transaction, then sends it; resolves
   * (never throws) on hub failure: *failed*, or *waiting* when the recipient's keys changed. A
   * partner with no keys at all (signed out) gets it *waiting*, unencrypted until they return.
   */
  sendText(partnerId: string, body: string): Promise<StoredMessage> {
    return this.run(async () => {
      assertWithinLimit(body)
      const row: StoredMessage = {
        localId: crypto.randomUUID(),
        conversationId: partnerId,
        direction: 'out',
        kind: 'text',
        body,
        status: 'sending',
        createdAt: this.nowIso(),
      }
      // No sentAt on a first send: the receiver orders it by server time.
      const payload: Payload = { type: 'text', body }
      // A new row nobody else can know yet, so no conversation lock; in flight before it is
      // stored, so `failOrphans` leaves it alone.
      this.inFlight.add(row.localId)
      try {
        await this.deps.sessions.encrypt(partnerId, payload, async (writes, e) => {
          row.envelope = e.envelope
          await this.commitWith(writes, row)
        })
      } catch (e) {
        this.inFlight.delete(row.localId)
        // The partner has no keys now (signed out): it waits for their next bundle, unencrypted
        // but sealed locally like every row.
        if (e instanceof NoBundleError) {
          return this.locked(partnerId, () => this.add({ ...row, status: 'waiting' }))
        }
        throw e
      }
      this.deps.events.emit('messageAdded', row)
      return this.deliver(row)
    })
  }

  /** Re-sends a *failed* message's stored envelope (never re-encrypts); otherwise a no-op. */
  retry(localId: string): Promise<StoredMessage> {
    return this.run(async () => {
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
    })
  }

  /**
   * Sends the partner's *waiting* messages, oldest first, in a fresh session (the old one was
   * for keys the partner retired): each is re-encrypted with its original time as `sentAt` and
   * keeps its `createdAt`. Stops at the first one that fails (keys still not there, offline);
   * those stay waiting. One run per partner at a time: a call during a run joins it and makes it
   * look once more. Resolves when done, also when a message could not be sent.
   */
  retryWaiting(partnerId: string): Promise<void> {
    const running = this.retrying.get(partnerId)
    if (running) {
      running.again = true
      return running.done
    }
    if (this.closed) return Promise.reject(new ClientStoppedError())
    const state = { again: false, done: Promise.resolve() }
    state.done = this.runDelivery(partnerId, async () => {
      try {
        do {
          state.again = false
          await this.retryWaitingOnce(partnerId)
        } while (state.again && !this.closed)
      } finally {
        this.retrying.delete(partnerId)
      }
    })
    this.retrying.set(partnerId, state)
    return state.done
  }

  /**
   * Uploads the image, then sends its URL with the encrypted caption and stores it once the server
   * has it. The send runs inside the conversation lock so the echo finds the stored id. A caption
   * refused for the recipient's keys, or for a partner with none, is stored *waiting* with the
   * uploaded URL. Other failures throw; nothing is stored and there is no retry.
   */
  sendImage(partnerId: string, file: Blob, caption?: string): Promise<StoredMessage> {
    return this.run(async () => {
      if (!IMAGE_TYPES.includes(file.type)) {
        throw new InvalidImageError('Only JPEG, PNG, GIF and WebP images can be sent')
      }
      if (file.size > MAX_IMAGE_BYTES) {
        throw new InvalidImageError('The image must not exceed 5 MB')
      }
      // The backend drops a blank caption, so a whitespace-only one is not encrypted either.
      const body = caption?.trim() ? caption : undefined
      if (body !== undefined) assertWithinLimit(body)
      const { url } = await this.deps.uploadImage(file)
      const createdAt = this.nowIso()
      let envelope: string | undefined
      let noBundle = false
      if (body !== undefined) {
        try {
          envelope = await this.deps.sessions.encrypt(partnerId, { type: 'text', body })
        } catch (e) {
          // The partner has no keys now (signed out): the captioned image waits with its URL.
          if (!(e instanceof NoBundleError)) throw e
          noBundle = true
        }
      }
      return this.locked(partnerId, async () => {
        const row: StoredMessage = {
          localId: crypto.randomUUID(),
          conversationId: partnerId,
          direction: 'out',
          kind: 'image',
          body,
          imageUrl: url,
          status: 'waiting',
          createdAt,
        }
        if (noBundle) return this.add(row)
        let dto: MessageDto
        try {
          dto = await this.transmit(partnerId, { text: envelope, imageUrl: url })
        } catch (e) {
          if (e instanceof RecipientKeysChangedError) return this.add(row)
          throw e
        }
        return this.add({
          ...row,
          serverId: dto.id,
          imageUrl: dto.imageUrl ?? url,
          envelope,
          status: 'sent',
          createdAt: dto.createdAt,
        })
      })
    })
  }

  /**
   * Stores a pushed or synced message; null when it is skipped. Idempotent per server id. Rejects
   * when the message could not be stored: nothing about it was kept, so a later sync retries it.
   */
  receive(dto: MessageDto): Promise<StoredMessage | null> {
    return this.run(async () => {
      const outgoing = dto.senderId === this.deps.me
      const partnerId = outgoing ? dto.receiverId : dto.senderId
      if (!outgoing && dto.receiverId !== this.deps.me) return null
      return this.locked(partnerId, async () => {
        if (await this.deps.stores.messages.isKnown(dto.id)) return null
        const ro = dto.text === null ? undefined : resendOf(dto.text)
        // Ignore malformed markers and our own copies, including echoes and fresh history.
        if (ro === null || (outgoing && ro !== undefined)) {
          await this.deps.stores.messages.markKnown(dto.id)
          return null
        }
        if (outgoing) return this.receiveOwn(partnerId, dto)
        return this.receiveIncoming(partnerId, dto, ro)
      })
    })
  }

  /** A late answer may race the unavailable list. Recheck under the same lock as receive. */
  markLost(serverId: string): Promise<void> {
    return this.run(async () => {
      const { messages } = this.deps.stores
      const row = await messages.getByServerId(serverId)
      if (row?.kind !== 'pending') return
      await this.locked(row.conversationId, async () => {
        const current = await messages.get(row.localId)
        if (current?.kind === 'pending' && this.deps.canDeliver()) {
          await this.patch(current, { kind: 'lost' })
        }
      })
    })
  }

  /**
   * Send an answer without creating a second outgoing row. Never trust a request as proof of
   * authorship or of the intended recipient. False means the original is unavailable here;
   * a failed send throws so the request stays open.
   */
  resendOriginal(serverId: string, requesterId: string, restart: boolean): Promise<boolean> {
    return this.runDelivery(requesterId, async () => {
      const { sessions, stores } = this.deps
      // Wait for an in-flight image/waiting send to store its id before looking it up.
      const row = await this.locked(requesterId, () => stores.messages.getByServerId(serverId))
      if (
        !row ||
        row.direction !== 'out' ||
        row.conversationId !== requesterId ||
        row.status !== 'sent' ||
        (row.envelope !== undefined && resendOf(row.envelope) !== undefined) ||
        !((row.kind === 'text' && row.body !== undefined) || (row.kind === 'image' && row.imageUrl))
      ) {
        return false
      }

      if (!this.deps.canDeliver()) throw new ClientStoppedError()
      if (restart) await sessions.restartSession(requesterId)
      const payload: Payload = {
        type: 'text',
        body: row.body ?? '',
        imageUrl: row.imageUrl,
        resendOf: serverId,
        sentAt: row.createdAt,
      }
      const text = await sessions.encrypt(requesterId, payload, (writes) => {
        if (!this.deps.canDeliver()) throw new ClientStoppedError()
        return stores.commit(writes)
      })
      if (!this.deps.canDeliver()) throw new ClientStoppedError()
      const dto = await this.transmit(requesterId, { text })
      if (!this.deps.canDeliver()) throw new ClientStoppedError()
      await stores.messages.markKnown(dto.id)
      return true
    })
  }

  /** Adds a local system line (e.g. a security code change) to the conversation. */
  addSystemLine(partnerId: string, body: string): Promise<StoredMessage> {
    return this.run(() => this.locked(partnerId, () => this.addSystem(partnerId, body)))
  }

  /** Marks own messages left *sending* by an earlier run (e.g. a crash) as *failed*. */
  failOrphans(): Promise<void> {
    return this.run(async () => {
      for (const m of await this.deps.stores.messages.pendingOutgoing()) {
        if (this.inFlight.has(m.localId)) continue
        await this.locked(m.conversationId, async () => {
          const current = await this.deps.stores.messages.get(m.localId)
          if (current?.status === 'sending' && !this.inFlight.has(m.localId)) {
            await this.patch(current, { status: 'failed' })
          }
        })
      }
    })
  }

  /** Work that could still commit a message after a sign-out flush. */
  get busy(): boolean {
    return this.work.size > 0
  }

  /** Refuses new calls (they reject with `ClientStoppedError`); resolves when running ones end. */
  async close(): Promise<void> {
    this.closed = true
    while (this.work.size > 0) await Promise.all(this.work)
  }

  /** Hub send of a stored *sending* row; the caller has added it to `inFlight`. */
  private async deliver(row: StoredMessage): Promise<StoredMessage> {
    const { localId, conversationId: partnerId } = row
    try {
      let dto: MessageDto | null = null
      let keysChanged = false
      try {
        dto = await this.transmit(partnerId, { text: row.envelope! })
      } catch (e) {
        // Marked failed below (the user can retry), or waiting for the partner's new keys.
        keysChanged = e instanceof RecipientKeysChangedError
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
        // A waiting message is encrypted afresh when it is sent: the envelope is of no use.
        if (keysChanged) return this.patch(current, { status: 'waiting', envelope: undefined })
        return this.patch(current, { status: 'failed' })
      })
    } finally {
      this.inFlight.delete(localId)
    }
  }

  /**
   * Text goes over the hub, images over REST. A rejection for the recipient's keys becomes
   * `RecipientKeysChangedError`.
   */
  private async transmit(
    partnerId: string,
    msg: { text: string } | { text?: string; imageUrl: string },
  ): Promise<MessageDto> {
    try {
      if ('imageUrl' in msg) return await this.deps.sendRest(partnerId, msg)
      return await this.deps.hub.sendMessage(partnerId, msg.text)
    } catch (e) {
      throw RecipientKeysChangedError.from(e) ?? e
    }
  }

  private async retryWaitingOnce(partnerId: string): Promise<void> {
    const rows = await this.deps.stores.messages.waiting(partnerId)
    if (rows.length === 0 || !this.deps.canDeliver()) return
    // A stored envelope is a resend whose outcome is unknown (offline, lost result): it is sent
    // again as it is, in the session that made it. Otherwise the current session (if any) is for
    // the identity that rejected them.
    if (rows[0]!.envelope === undefined) await this.deps.sessions.restartSession(partnerId)
    for (const row of rows) {
      const sent = await this.locked(partnerId, () => this.sendWaiting(row.localId))
      if (!sent) return
    }
  }

  /**
   * Call inside the conversation lock (the echo then finds the stored envelope or id). The new
   * envelope is stored with the session before it is sent, so an echo or sync can match it if the
   * result is lost. False when the message could not be sent and still waits.
   */
  private async sendWaiting(localId: string): Promise<boolean> {
    const found = await this.deps.stores.messages.get(localId)
    if (!this.deps.canDeliver()) return false
    if (found?.status !== 'waiting') return true
    let current: StoredMessage = found
    const { conversationId: partnerId, body, imageUrl, createdAt } = current
    let dto: MessageDto
    try {
      if (current.envelope === undefined && body !== undefined) {
        const payload: Payload = { type: 'text', body, sentAt: createdAt }
        await this.deps.sessions.encrypt(partnerId, payload, async (writes, e) => {
          const next = { ...current, envelope: e.envelope }
          await this.commitWith(writes, next)
          current = next
        })
      }
      if (!this.deps.canDeliver()) return false
      const { envelope } = current
      if (imageUrl !== undefined) {
        dto = await this.transmit(partnerId, { text: envelope, imageUrl })
      } else if (envelope !== undefined) {
        dto = await this.transmit(partnerId, { text: envelope })
      } else {
        return true // nothing to send
      }
    } catch (e) {
      if (!this.deps.canDeliver()) return false
      // Refused for the partner's keys: the envelope is for keys they no longer have, so the
      // next run starts a new session. Offline or no bundle yet: the next trigger tries again.
      if (e instanceof RecipientKeysChangedError && current.envelope !== undefined) {
        await this.deps.stores.messages.update(localId, { envelope: undefined })
      }
      return false
    }
    // A successful REST send still counts if the hub disconnected and missed the echo.
    // Keep createdAt so the message retains its place at both ends.
    if (this.closed) return false
    await this.patch(current, { serverId: dto.id, status: 'sent' })
    return true
  }

  /** Own message from another device, the echo, or sync: match it to a pending local one. */
  private async receiveOwn(partnerId: string, dto: MessageDto): Promise<StoredMessage> {
    if (dto.text !== null) {
      const pending = await this.deps.stores.messages.findPendingByEnvelope(partnerId, dto.text)
      if (pending) {
        // A resent waiting message keeps its original time, as when its result arrives.
        if (pending.status === 'waiting') {
          return this.patch(pending, { serverId: dto.id, status: 'sent' })
        }
        return this.patch(pending, { serverId: dto.id, status: 'sent', createdAt: dto.createdAt })
      }
    }
    // Sent from an earlier session: the ratchet keys are gone, so the text cannot be read.
    return this.add({
      localId: crypto.randomUUID(),
      serverId: dto.id,
      conversationId: partnerId,
      direction: 'out',
      kind: dto.text === null ? 'image' : 'unavailable',
      imageUrl: dto.imageUrl ?? undefined,
      status: 'sent',
      createdAt: dto.createdAt,
    })
  }

  /** Call inside the conversation lock. */
  private async receiveIncoming(
    partnerId: string,
    dto: MessageDto,
    ro: string | undefined,
  ): Promise<StoredMessage | null> {
    const { sessions, stores, events } = this.deps
    const isImage = dto.imageUrl !== null
    const row: StoredMessage = {
      localId: crypto.randomUUID(),
      serverId: dto.id,
      conversationId: partnerId,
      direction: 'in',
      kind: isImage ? 'image' : 'text',
      imageUrl: dto.imageUrl ?? undefined,
      envelope: dto.text ?? undefined,
      status: 'received',
      createdAt: dto.createdAt,
    }
    if (dto.text === null) return this.add(row)

    // v1 has no `to`: still try it. A different v2 identity must not disturb a live session.
    const to = sessions.recipientOf(dto.text)
    if (to !== undefined) this.fingerprint ??= await sessions.ownFingerprint()
    if (to !== undefined && to !== this.fingerprint) {
      this.deps.checkStale()
      return this.unreadable(row, ro)
    }

    let filled: StoredMessage | null = null
    let committing = false
    try {
      const result = await sessions.decrypt(partnerId, dto.text, async (writes, d) => {
        committing = true
        if (ro !== undefined || d.payload?.resendOf !== undefined) {
          filled = await this.fill(dto, ro, d.payload, writes)
          return
        }
        if (!d.payload) {
          await this.unreadable(row, undefined, writes)
          return
        }
        row.body = d.payload.body
        row.createdAt = orderTime(d.payload.sentAt, dto.createdAt)
        row.ratchetKey = d.ratchetKey
        await this.commitWith(writes, row)
      })
      if (ro !== undefined || result.payload?.resendOf !== undefined) {
        if (filled) events.emit('messageUpdated', filled)
        return filled
      }
      if (!result.payload) {
        await sessions.restartSession(partnerId)
        return row
      }
    } catch (e) {
      // Nothing was written, the ratchet included: the message must stay fetchable.
      if (committing) throw e
      if (e instanceof DuplicateMessageError) {
        await stores.messages.markKnown(dto.id)
        return null
      }
      await sessions.restartSession(partnerId)
      return this.unreadable(row, ro)
    }
    events.emit('messageAdded', row)
    return row
  }

  /** A failed fulfilment is not a new message. Only its original can ever be requested. */
  private async unreadable(
    row: StoredMessage,
    ro: string | undefined,
    writes: PreparedWrite[] = [],
  ): Promise<StoredMessage | null> {
    const { stores, queue } = this.deps
    const serverId = row.serverId!
    if (ro !== undefined) {
      const original = await stores.messages.getByServerId(ro)
      const known: PreparedWrite = { table: 'knownIds', put: { serverId } }
      if (
        original?.kind === 'pending' &&
        original.direction === 'in' &&
        original.conversationId === row.conversationId
      ) {
        await queue(ro, row.conversationId, original.createdAt, [known])
        return original
      }
      await stores.commit([known])
      return null
    }
    row.kind = 'pending'
    await queue(serverId, row.conversationId, row.createdAt, [
      ...writes,
      await stores.prepare.message(row),
    ])
    this.deps.events.emit('messageAdded', row)
    return row
  }

  /** Consume the ratchet position and the copy's id even when the answer is unusable. */
  private async fill(
    dto: MessageDto,
    ro: string | undefined,
    payload: Payload | null,
    writes: PreparedWrite[],
  ): Promise<StoredMessage | null> {
    const { stores } = this.deps
    writes.push({ table: 'knownIds', put: { serverId: dto.id } })
    const original = ro && payload?.resendOf === ro && (await stores.messages.getByServerId(ro))
    if (!original || original.direction !== 'in' || original.conversationId !== dto.senderId) {
      await stores.commit(writes)
      return null
    }
    // Even if restore beat this answer, its request is finished and no longer takes a slot.
    writes.push({ table: 'resendQueue', delete: ro })
    if (original.kind !== 'pending' && original.kind !== 'lost') {
      await stores.commit(writes)
      return null
    }
    const filled: StoredMessage = {
      ...original,
      kind: payload.imageUrl === undefined ? 'text' : 'image',
      body: payload.body,
      imageUrl: payload.imageUrl,
    }
    await this.commitWith(writes, filled)
    return filled
  }

  /** Seals `row` and commits it with the session writes, in one transaction. */
  private async commitWith(writes: PreparedWrite[], row: StoredMessage): Promise<void> {
    const { stores } = this.deps
    // Sealed before the transaction opens: no WebCrypto await may run inside it.
    const message = await stores.prepare.message(row)
    if (row.status === 'waiting' && !this.deps.canDeliver()) throw new ClientStoppedError()
    await stores.commit([...writes, message])
  }

  /** Tracks a public call so `close` can wait for it; refused once closed. */
  private run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.closed) return Promise.reject(new ClientStoppedError())
    const p = fn()
    const t = p.then(ignore, ignore)
    this.work.add(t)
    void t.then(() => this.work.delete(t))
    return p
  }

  private locked<T>(partnerId: string, fn: () => Promise<T>): Promise<T> {
    return withLock(convLock(partnerId), fn)
  }

  /** Neither retry source may restart the other's session between encryption and send. */
  private runDelivery<T>(partnerId: string, fn: () => Promise<T>): Promise<T> {
    return this.run(() => withLock('delivery:' + partnerId, fn))
  }

  /** Call inside the conversation lock. */
  private addSystem(partnerId: string, body: string, createdAt = this.nowIso()) {
    return this.add({
      localId: crypto.randomUUID(),
      conversationId: partnerId,
      direction: 'in',
      kind: 'system',
      body,
      status: 'received',
      createdAt,
    })
  }

  /** Call inside the conversation lock. */
  private async add(m: StoredMessage): Promise<StoredMessage> {
    await this.deps.stores.messages.add(m)
    this.deps.events.emit('messageAdded', m)
    return m
  }

  /** Call inside the conversation lock. */
  private async patch(m: StoredMessage, p: Partial<StoredMessage>): Promise<StoredMessage> {
    await this.deps.stores.messages.update(m.localId, p)
    const next = { ...m, ...p }
    this.deps.events.emit('messageUpdated', next)
    return next
  }

  /**
   * Strictly increasing: a waiting message is resent with this time as `sentAt`, which the
   * receiver orders by, so two of them must never tie.
   */
  private nowIso(): string {
    this.lastLocalTime = Math.max(this.deps.now(), this.lastLocalTime + 1)
    return new Date(this.lastLocalTime).toISOString()
  }
}
