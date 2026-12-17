import type { AuthSession } from '../api/auth'
import type { Api } from '../api/endpoints'
import type { UserProfile } from '../api/types'
import { BackupService, UnsyncedBackupError } from '../backup/backupService'
import { KeyManager, StaleDeviceError, type KeysApi } from '../crypto/keyManager'
import { computeSafetyNumber } from '../crypto/safetyNumber'
import { SessionManager } from '../crypto/sessionManager'
import { b64u } from '../encoding'
import { Emitter } from '../events'
import { withLock } from '../locks'
import type { ChatHub } from '../realtime/chatHub'
import { deleteUserDatabase, openUserDatabase, type UserDatabase } from '../storage/db'
import { Sealer } from '../storage/sealing'
import { createStores, type StoredMessage, type Stores } from '../storage/stores'
import { MessagePipeline, type ChatEvents, type ConnectionState } from './pipeline'
import { ResendCoordinator } from './resend'
import { syncAll } from './sync'

export type { ChatEvents, ConnectionState } from './pipeline'
export { UnsyncedBackupError }

/** The parts of `Api` the client uses. */
export type ChatApi = {
  backup: Api['backup']
  users: Pick<Api['users'], 'get'>
  conversations: Pick<Api['conversations'], 'list'>
  messages: Pick<Api['messages'], 'list' | 'send' | 'uploadImage'>
  resendRequests: Api['resendRequests']
  keys: KeysApi & Pick<Api['keys'], 'retireBundle'>
}

export type ChatClientOptions = {
  user: UserProfile
  api: ChatApi
  auth: Pick<AuthSession, 'logout'>
  hubFactory: () => ChatHub
  /** On a fresh browser, wait for restore or skip before fetching or answering history. */
  historyGate?: Promise<void>
  now?: () => number
  /** Estimated server time (ms), e.g. `AuthSession.serverNow`; defaults to `now`. */
  serverNow?: () => number
  /** Waits between failed hub start attempts; the last one repeats. */
  retryDelaysMs?: readonly number[]
  /** How long `stop` waits for work in progress before closing the database. */
  stopDrainMs?: number
}

/** As the hub's own reconnect policy: 0, 2 s, 5 s, 10 s, then 30 s forever. */
const RETRY_DELAYS_MS = [0, 2000, 5000, 10000, 30000]
const DELIVERY_RETRY_MS = 5_000
const MAX_DELIVERY_RETRY_MS = 60_000
/** Backend ValidationLimits.MaxPresenceQuerySize. */
const PRESENCE_CHUNK = 200
const UNKNOWN_NAME = 'Your contact'
/** How long a "not replaced" answer from the server is reused for a burst of messages. */
const STALE_CHECK_TTL_MS = 10_000
const STOP_DRAIN_MS = 3_000
const RETIRE_TIMEOUT_MS = 5_000

const ignore = () => {}
/** Key maintenance may fail offline, but a confirmed replacement must surface. */
const ignoreUnlessStale = (e: unknown) => {
  if (e instanceof StaleDeviceError) throw e
}

/**
 * One signed-in user's chat: local stores, keys, sessions, the message pipeline and the hub.
 * Starts offline-capable: a hub that cannot connect is retried in the background, and every
 * (re)connect tops up prekeys, syncs and refreshes partner presence.
 */
export class ChatClient extends Emitter<ChatEvents> {
  readonly onlineUsers = new Set<string>()
  readonly user: UserProfile
  readonly pipeline: MessagePipeline
  readonly backup: BackupService

  private readonly resends: ResendCoordinator
  private readonly hub: ChatHub
  private readonly retryDelays: readonly number[]
  private readonly subscriptions: (() => void)[] = []
  private readonly tasks = new Set<Promise<void>>()
  private readonly names = new Map<string, string>()
  private state: ConnectionState = 'connecting'
  private stopped = false
  private stopping: Promise<void> | null = null
  private cancelWait: (() => void) | null = null
  private deliveryTimer?: ReturnType<typeof setTimeout>
  private historyGate?: Promise<void>
  private syncing: Promise<void> | null = null
  private syncAgain = false
  private synced = false
  private stale = false
  private staleCheck: { at: number; replaced: Promise<boolean> } | null = null
  private readonly now: () => number
  readonly sessions: SessionManager

  private constructor(
    private readonly opts: ChatClientOptions,
    private readonly db: UserDatabase,
    readonly stores: Stores,
    private readonly keyManager: KeyManager,
    readonly freshDatabase: boolean,
  ) {
    super()
    this.user = opts.user
    this.historyGate = opts.historyGate
    void this.historyGate?.then(() => (this.historyGate = undefined))
    this.backup = new BackupService(opts.user.id, stores, opts.api.backup, (changes) => {
      const waiting = new Set<string>()
      for (const { message, updated } of changes) {
        this.emit(updated ? 'messageUpdated' : 'messageAdded', message)
        if (message.status === 'waiting') waiting.add(message.conversationId)
      }
      this.emit('conversationsChanged')
      // Initial restore is followed by sync. A Settings merge needs its own retry trigger.
      if (this.canDeliver()) {
        for (const id of waiting) this.track(this.pipeline.retryWaiting(id))
      }
    })
    this.retryDelays = opts.retryDelaysMs ?? RETRY_DELAYS_MS
    this.now = opts.now ?? Date.now
    this.hub = opts.hubFactory()
    this.sessions = new SessionManager(
      opts.user.id,
      stores,
      opts.api.keys,
      keyManager,
      this.now,
      () => this.assertCurrent(),
    )
    const canDeliver = () => this.canDeliver()
    this.pipeline = new MessagePipeline({
      stores,
      sessions: this.sessions,
      hub: this.hub,
      sendRest: (receiverId, msg) => opts.api.messages.send(receiverId, msg),
      uploadImage: (image) => opts.api.messages.uploadImage(image),
      checkStale: () => this.track(this.confirmStale()),
      canDeliver,
      queue: (...args) => this.resends.queue(...args),
      me: opts.user.id,
      now: opts.serverNow ?? this.now,
      events: this,
    })
    this.resends = new ResendCoordinator(opts.api.resendRequests, stores, this.pipeline, canDeliver)
    this.subscribe()
  }

  get connectionState(): ConnectionState {
    return this.state
  }

  /**
   * Opens the local database and ensures keys; the hub connects in the background. Rejects with
   * `StaleDeviceError` when the server holds a newer identity of this account.
   */
  static async start(opts: ChatClientOptions): Promise<ChatClient> {
    const serverNow = opts.serverNow ?? opts.now ?? Date.now
    const db = await openUserDatabase(opts.user.id)
    try {
      const stores = createStores(db, await Sealer.forDatabase(db))
      const keyManager = new KeyManager(opts.user.id, stores, opts.api.keys, serverNow)
      const { created } = await keyManager.ensureKeys()
      // A browser replaced elsewhere must not run (its first new chat would re-assert the old
      // identity to partners), even with no upload due. Offline, it starts: the check repeats
      // before every new outbound session and every upload.
      if (!created && (await keyManager.replacedOnServer().catch(() => false))) {
        throw new StaleDeviceError()
      }
      // Offline, local history still opens: top-up runs again on every connect.
      await keyManager.topUpPrekeys().catch(ignoreUnlessStale)
      await keyManager.rotateSignedPrekeyIfDue().catch(ignoreUnlessStale)
      const client = new ChatClient(opts, db, stores, keyManager, created)
      await client.backup.start()
      client.track(client.connect())
      return client
    } catch (e) {
      db.close()
      throw e
    }
  }

  /**
   * Tops up prekeys, syncs, queries partner presence and retries waiting sends. Single-flight: a
   * call while one runs makes it run once more and shares its promise. Never rejects.
   */
  sync(): Promise<void> {
    if (this.historyGate) return this.historyGate.then(() => this.sync())
    if (this.stopped || this.stale) return Promise.resolve()
    if (this.syncing) {
      this.syncAgain = true
      return this.syncing
    }
    const run = async () => {
      do {
        this.syncAgain = false
        await this.syncOnce()
      } while (this.syncAgain && !this.stopped)
    }
    const p = run().finally(() => {
      this.syncing = null
    })
    this.syncing = p
    this.track(p)
    return p
  }

  async safetyNumber(partnerId: string): Promise<string> {
    const partner = await this.stores.identities.get(partnerId)
    if (!partner) throw new Error('No security code yet: no messages have been exchanged')
    const own = await this.keyManager.identity()
    return computeSafetyNumber(
      { userId: this.user.id, identityKey: own.publicKey },
      { userId: partnerId, identityKey: b64u.decode(partner.identityKey) },
    )
  }

  async setVerified(partnerId: string, verified: boolean): Promise<void> {
    // The session lock: SessionManager replaces identities under it.
    await withLock('session:' + partnerId, async () => {
      const current = await this.stores.identities.get(partnerId)
      if (!current) throw new Error('No identity recorded for this contact')
      await this.stores.identities.put(partnerId, { ...current, verified })
    })
  }

  /** Resolves once background work (connecting, syncs, receives, system lines) has settled. */
  async idle(): Promise<void> {
    while (this.tasks.size > 0) await Promise.all(this.tasks)
  }

  /**
   * Refuses new work, lets work in progress finish (for a few seconds at most), disconnects and
   * closes the database, keeping it on disk.
   */
  stop(): Promise<void> {
    this.stopping ??= this.shutdown()
    return this.stopping
  }

  private async shutdown(): Promise<void> {
    this.stopped = true
    this.cancelDeliveryRetry()
    this.backup.stop()
    for (const off of this.subscriptions.splice(0)) off()
    this.cancelWait?.()
    let timer: ReturnType<typeof setTimeout> | undefined
    const deadline = new Promise<void>((r) => {
      timer = setTimeout(r, this.opts.stopDrainMs ?? STOP_DRAIN_MS)
    })
    // A receive or send in progress commits (or fails without writing) before the db closes.
    await Promise.race([this.pipeline.close(), deadline])
    await this.hub.stop().catch(ignore)
    await Promise.race([this.idle(), deadline])
    clearTimeout(timer)
    this.db.close()
  }

  /** Sign-out: local history and keys on this browser are deleted. */
  async signOutAndWipe({ force = false } = {}): Promise<void> {
    const synced = await this.backup.flush().catch(() => false)
    if (!synced && !force) throw new UnsyncedBackupError()
    // Read before `stop` closes the database.
    const fingerprint = await this.sessions.ownFingerprint().catch(() => undefined)
    if (!force && this.backup.recording) {
      // Nothing may land in the outbox during shutdown, e.g. a send awaiting its ack. Check
      // immediately before stop() synchronously closes the pipeline to new work.
      const remaining = await this.stores.outbox.count().catch(() => -1)
      if (remaining !== 0 || this.pipeline.busy) throw new UnsyncedBackupError()
    }
    await this.stop()
    // An identity left on the server behaves as a lost device for partners, so a failure here
    // must not keep the user signed in.
    if (fingerprint) {
      let timer: ReturnType<typeof setTimeout> | undefined
      const deadline = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, RETIRE_TIMEOUT_MS)
      })
      try {
        await Promise.race([this.opts.api.keys.retireBundle(fingerprint), deadline]).catch(ignore)
      } finally {
        clearTimeout(timer)
      }
    }
    await this.opts.auth.logout()
    await deleteUserDatabase(this.user.id)
  }

  private subscribe(): void {
    const { hub, sessions } = this
    const onWaiting = (row: StoredMessage) => {
      if (row.status === 'waiting') this.scheduleDeliveryRetry()
    }
    this.subscriptions.push(
      this.on('messageAdded', onWaiting),
      this.on('messageUpdated', onWaiting),
      hub.on('message', (m) => {
        this.track(
          this.pipeline.receive(m).then((row) => {
            // A placeholder needs a request; an answer (even after restore) can free a slot.
            if (
              this.canDeliver() &&
              m.receiverId === this.user.id &&
              (row?.kind === 'pending' || row?.serverId !== m.id)
            ) {
              return this.resends.pump().then(() => this.watchDelivery())
            }
          }),
        )
      }),
      hub.on('userOnline', (id) => this.setPresence(id, true)),
      hub.on('userOffline', (id) => this.setPresence(id, false)),
      hub.on('identityKeyChanged', (id) => this.track(sessions.resetSession(id))),
      hub.on('bundlePublished', (id) => {
        if (this.canDeliver()) this.track(this.pipeline.retryWaiting(id))
      }),
      hub.on('resendRequested', () => {
        // Missing originals are not evidence of loss until the user has decided.
        const answer = () => {
          if (this.canDeliver()) this.track(this.resends.fulfil().then(() => this.watchDelivery()))
        }
        if (this.historyGate) void this.historyGate.then(answer)
        else answer()
      }),
      hub.on('reconnecting', () => this.setConnection('reconnecting')),
      hub.on('reconnected', () => {
        this.setConnection('connected')
        void this.sync()
      }),
      hub.on('closed', () => {
        this.setConnection('disconnected')
        if (!this.stopped) this.track(this.connect())
      }),
      sessions.on('identityChanged', (id) => this.track(this.onIdentityChanged(id))),
      // A prekey message for another identity of this account: anyone can forge one, so it only
      // counts once the server confirms that it holds another identity.
      sessions.on('staleDevice', () => this.track(this.confirmStale())),
      sessions.on('prekeyUsed', () =>
        this.track(this.maintainKeys(() => this.keyManager.topUpPrekeys())),
      ),
    )
  }

  /** Starts the hub, retrying with back-off until it connects or the client stops. */
  private async connect(): Promise<void> {
    for (let failures = 0; !this.stopped; failures++) {
      try {
        await this.hub.start()
      } catch {
        if (this.stopped) return
        this.setConnection('disconnected')
        await this.wait(this.retryDelays[Math.min(failures, this.retryDelays.length - 1)]!)
        continue
      }
      if (this.stopped) return
      this.setConnection('connected')
      // sync tracks its own work. A pending user decision must not hold up idle or stop.
      void this.sync()
      return
    }
  }

  private wait(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer)
        this.cancelWait = null
        resolve()
      }
      const timer = setTimeout(done, ms)
      this.cancelWait = done
    })
  }

  private async syncOnce(): Promise<void> {
    try {
      await this.maintainKeys(() => this.keyManager.topUpPrekeys())
      // Long-open tabs rotate too, not only at start.
      await this.maintainKeys(() => this.keyManager.rotateSignedPrekeyIfDue())
      const conversations = await syncAll({
        api: this.opts.api,
        stores: this.stores,
        pipeline: this.pipeline,
      })
      this.emit('conversationsChanged')
      this.track(this.resends.fulfil().then(() => this.watchDelivery()))
      if (!this.synced) {
        this.synced = true
        await this.pipeline.failOrphans()
      }
      await this.queryPresence(conversations.map((c) => c.user.id))
      // A partner may have published new keys while this device was away.
      await this.retryWaiting()
    } catch {
      // Offline or stopped: the next (re)connect syncs again.
    } finally {
      // Include persisted work even if loading the conversation list failed.
      this.track(this.watchDelivery())
    }
  }

  private canDeliver(): boolean {
    return !this.stopped && !this.stale && !this.historyGate && this.state === 'connected'
  }

  private async retryWaiting(): Promise<void> {
    for (const id of await this.stores.messages.partnersWithWaiting()) {
      if (!this.canDeliver()) return
      await this.pipeline.retryWaiting(id)
    }
  }

  private async watchDelivery(delay = DELIVERY_RETRY_MS): Promise<void> {
    if (!this.canDeliver() || this.deliveryTimer !== undefined) return
    if (
      (await this.resends.pending()) ||
      (await this.stores.messages.partnersWithWaiting()).length
    ) {
      this.scheduleDeliveryRetry(delay)
    }
  }

  /**
   * A first conversation gets no BundlePublished, and unavailable/expired requests have no push.
   * Keep one timer through the whole pass, without polling unrelated endpoints or holding idle().
   */
  private scheduleDeliveryRetry(delay = DELIVERY_RETRY_MS): void {
    if (!this.canDeliver() || this.deliveryTimer !== undefined) return
    const timer = setTimeout(() => {
      this.track(
        this.retryDelivery().finally(() => {
          if (this.deliveryTimer !== timer) return
          this.deliveryTimer = undefined
          return this.watchDelivery(Math.min(delay * 2, MAX_DELIVERY_RETRY_MS))
        }),
      )
    }, delay)
    this.deliveryTimer = timer
  }

  private async retryDelivery(): Promise<void> {
    await this.retryWaiting()
    if (this.canDeliver() && (await this.resends.pending())) await this.resends.fulfil()
  }

  private cancelDeliveryRetry(): void {
    clearTimeout(this.deliveryTimer)
    this.deliveryTimer = undefined
  }

  /** Re-queries the presence of `ids` (for example a chat just started). Never rejects. */
  async refreshPresence(ids: string[]): Promise<void> {
    if (this.state !== 'connected' || this.stopped) return
    await this.queryPresence(ids).catch(ignore)
  }

  /** Replaces the known presence of `ids` (in chunks the backend accepts). */
  private async queryPresence(ids: string[]): Promise<void> {
    for (let i = 0; i < ids.length; i += PRESENCE_CHUNK) {
      const chunk = ids.slice(i, i + PRESENCE_CHUNK)
      const online = new Set(await this.hub.getOnlineUsers(chunk))
      for (const id of chunk) this.setPresence(id, online.has(id))
    }
  }

  private setPresence(userId: string, online: boolean): void {
    if (this.onlineUsers.has(userId) === online) return
    if (online) this.onlineUsers.add(userId)
    else this.onlineUsers.delete(userId)
    this.emit('presence', userId, online)
  }

  private setConnection(state: ConnectionState): void {
    if (this.state === state) return
    this.state = state
    // Presence is only known while connected; the next connect queries it again.
    if (state !== 'connected') {
      this.cancelDeliveryRetry()
      for (const id of this.onlineUsers) this.setPresence(id, false)
    }
    this.emit('connection', state)
  }

  /**
   * Runs key maintenance unless this device is stale: a confirmed replacement marks it stale,
   * other failures are ignored.
   */
  private async maintainKeys(task: () => Promise<void>): Promise<void> {
    if (this.stale || this.stopped) return
    try {
      await task()
    } catch (e) {
      if (e instanceof StaleDeviceError) this.markStale()
    }
  }

  /**
   * Before a new outbound session: a replaced device must not start one under its old identity
   * (the partner would trust it again). Offline, the bundle fetch that follows decides.
   */
  private async assertCurrent(): Promise<void> {
    if (this.stale) throw new StaleDeviceError()
    let replaced: boolean
    try {
      replaced = await this.keyManager.replacedOnServer()
    } catch {
      return
    }
    if (!replaced) return
    this.markStale()
    throw new StaleDeviceError()
  }

  /** Asks the server whether this device was replaced; one request serves a burst of messages. */
  private async confirmStale(): Promise<void> {
    if (this.stale) return
    const now = this.now()
    if (!this.staleCheck || now - this.staleCheck.at >= STALE_CHECK_TTL_MS) {
      const replaced = this.keyManager.replacedOnServer()
      const check = { at: now, replaced }
      this.staleCheck = check
      // Offline: forget the failure so the next message asks again.
      replaced.catch(() => {
        if (this.staleCheck === check) this.staleCheck = null
      })
    }
    if (await this.staleCheck.replaced) this.markStale()
  }

  private markStale(): void {
    if (this.stale || this.stopped) return
    this.stale = true
    this.cancelDeliveryRetry()
    this.emit('staleDevice')
  }

  private async onIdentityChanged(partnerId: string): Promise<void> {
    const name = await this.displayName(partnerId)
    await this.pipeline.addSystemLine(partnerId, `${name}'s security code changed`)
    this.emit('identityChanged', partnerId)
  }

  private async displayName(userId: string): Promise<string> {
    let name = this.names.get(userId)
    if (name === undefined) {
      try {
        name = (await this.opts.api.users.get(userId)).fullName
      } catch {
        return UNKNOWN_NAME
      }
      this.names.set(userId, name)
    }
    return name
  }

  /** Keeps background work visible to `idle()`; its failures are swallowed. */
  private track(p: Promise<unknown>): void {
    const t = p.then(ignore, ignore)
    this.tasks.add(t)
    void t.then(() => this.tasks.delete(t))
  }
}
