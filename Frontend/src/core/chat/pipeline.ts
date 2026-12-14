import { ApiError } from '../api/http'
import type { MessageDto } from '../api/types'
import { assertWithinLimit, type Payload } from '../crypto/envelope'
import { DuplicateMessageError } from '../crypto/ratchet'
import {
  NoBundleError,
  NoSessionError,
  StaleDeviceError,
  type SessionManager,
} from '../crypto/sessionManager'
import type { Emitter } from '../events'
import { withLock } from '../locks'
import type { ChatHub } from '../realtime/chatHub'
import type { PreparedWrite, StoredMessage, Stores } from '../storage/stores'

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

/** Clock-skew allowance: older messages were encrypted for an earlier identity of this account. */
export const KEY_CREATION_SKEW_MS = 5 * 60 * 1000

// Backend ValidationLimits.MaxImageBytes and CloudinaryImageStorage's allowed content types.
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024
export const IMAGE_TYPES: readonly string[] = ['image/jpeg', 'image/png', 'image/gif', 'image/webp']

const RESTORE_NOTICE = /^Send a message to .* to restore encryption$/
const HISTORY_PAGE = 50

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
  sessions: Pick<SessionManager, 'encrypt' | 'decrypt' | 'restartSession'>
  hub: Pick<ChatHub, 'sendMessage'>
  /** `POST /api/messages/{receiverId}` (multipart). */
  sendRest(receiverId: string, msg: { text?: string; imageUrl?: string }): Promise<MessageDto>
  /** `POST /api/messages/images`. */
  uploadImage(image: Blob): Promise<{ url: string }>
  /** A partner's name for system lines. Never rejects. */
  displayName(userId: string): Promise<string>
  me: string
  /** When this device's keys were created, in server time (ms). */
  keysCreatedAt: number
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
  /** Server-time messages created before this (ms) are skipped. */
  readonly cutoff: number
  /** Own messages whose hub call is in flight in this instance. */
  private readonly inFlight = new Set<string>()
  /** Public calls in progress; `close` waits for them. */
  private readonly work = new Set<Promise<void>>()
  /** `retryWaiting` runs per partner; `again` asks it for one more pass. */
  private readonly retrying = new Map<string, { again: boolean; done: Promise<void> }>()
  private closed = false
  /** The last local timestamp handed out (ms). */
  private lastLocalTime = -Infinity

  constructor(private readonly deps: PipelineDeps) {
    this.cutoff = deps.keysCreatedAt - KEY_CREATION_SKEW_MS
  }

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
    state.done = this.run(async () => {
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
      let noSession = false
      const stored = await this.locked(partnerId, async () => {
        if (await this.deps.stores.messages.isKnown(dto.id)) return null
        if (Date.parse(dto.createdAt) < this.cutoff) return null
        if (outgoing) return this.receiveOwn(partnerId, dto)
        const r = await this.receiveIncoming(partnerId, dto)
        noSession = r.noSession
        return r.stored
      })
      if (noSession) await this.noticeNoSession(partnerId, dto.createdAt)
      return stored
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
    if (rows.length === 0) return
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
      const { envelope } = current
      if (imageUrl !== undefined) {
        dto = await this.transmit(partnerId, { text: envelope, imageUrl })
      } else if (envelope !== undefined) {
        dto = await this.transmit(partnerId, { text: envelope })
      } else {
        return true // nothing to send
      }
    } catch (e) {
      // Refused for the partner's keys: the envelope is for keys they no longer have, so the
      // next run starts a new session. Offline or no bundle yet: the next trigger tries again.
      if (e instanceof RecipientKeysChangedError && current.envelope !== undefined) {
        await this.deps.stores.messages.update(localId, { envelope: undefined })
      }
      return false
    }
    // createdAt stays: the message keeps its place at both ends.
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
      kind: dto.imageUrl !== null ? 'image' : 'unavailable',
      imageUrl: dto.imageUrl ?? undefined,
      status: 'sent',
      createdAt: dto.createdAt,
    })
  }

  /** Call inside the conversation lock. */
  private async receiveIncoming(
    partnerId: string,
    dto: MessageDto,
  ): Promise<{ stored: StoredMessage | null; noSession: boolean }> {
    const isImage = dto.imageUrl !== null
    const row: StoredMessage = {
      localId: crypto.randomUUID(),
      serverId: dto.id,
      conversationId: partnerId,
      direction: 'in',
      kind: isImage ? 'image' : 'undecryptable',
      imageUrl: dto.imageUrl ?? undefined,
      envelope: dto.text ?? undefined,
      status: 'received',
      createdAt: dto.createdAt,
    }
    if (dto.text === null) return { stored: await this.add(row), noSession: false }

    let committing = false
    try {
      await this.deps.sessions.decrypt(partnerId, dto.text, async (writes, d) => {
        committing = true
        if (d.payload) {
          row.body = d.payload.body
          if (!isImage) row.kind = 'text'
          row.createdAt = orderTime(d.payload.sentAt, dto.createdAt)
        }
        row.ratchetKey = d.ratchetKey
        await this.commitWith(writes, row)
      })
    } catch (e) {
      // Nothing was written, the ratchet included: the message must stay fetchable.
      if (committing) throw e
      // A re-sent copy, or a message for this account's newer device: nothing to show.
      if (e instanceof DuplicateMessageError || e instanceof StaleDeviceError) {
        return { stored: null, noSession: false }
      }
      return { stored: await this.add(row), noSession: e instanceof NoSessionError }
    }
    this.deps.events.emit('messageAdded', row)
    return { stored: row, noSession: false }
  }

  /**
   * A partner wrote in a session this device no longer has (for example it missed their
   * IdentityKeyChanged while offline). One line says how to recover, until a session exists again.
   */
  private async noticeNoSession(partnerId: string, at: string): Promise<void> {
    const name = await this.deps.displayName(partnerId)
    await this.locked(partnerId, async () => {
      if (await this.restoreNoticeShown(partnerId)) return
      await this.addSystem(partnerId, `Send a message to ${name} to restore encryption`, at)
    })
  }

  /** True if a restore notice is newer than every message that proves a working session. */
  private async restoreNoticeShown(partnerId: string): Promise<boolean> {
    let before: string | undefined
    for (;;) {
      const page = await this.deps.stores.messages.page(partnerId, before, HISTORY_PAGE)
      for (const m of page) {
        if (m.kind === 'system' && RESTORE_NOTICE.test(m.body ?? '')) return true
        // Text in either direction was encrypted or decrypted in a session.
        if (m.kind === 'text' || (m.kind === 'image' && m.body !== undefined)) return false
      }
      if (page.length < HISTORY_PAGE) return false
      before = page.at(-1)!.createdAt
    }
  }

  /** Seals `row` and commits it with the session writes, in one transaction. */
  private async commitWith(writes: PreparedWrite[], row: StoredMessage): Promise<void> {
    const { stores } = this.deps
    // Sealed before the transaction opens: no WebCrypto await may run inside it.
    const message = await stores.prepare.message(row)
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
