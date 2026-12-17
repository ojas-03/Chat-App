import type { Api } from '../api/endpoints'
import { b64u } from '../encoding'
import { openUserDatabase } from '../storage/db'
import { Sealer } from '../storage/sealing'
import { createStores, type RestoredMessage, type Stores } from '../storage/stores'
import { decryptRecord, encryptRecord, latestPerMessage, type BackupRecord } from './records'
import {
  deriveBackupKeys,
  formatRecoveryKey,
  generateRecoveryKey,
  parseRecoveryKey,
} from './recoveryKey'

const BATCH = 100
const INTERVAL_MS = 2_000
const MAX_BACKOFF_MS = 60_000

export class WrongRecoveryKeyError extends Error {
  constructor() {
    super("That key doesn't match this backup.")
    this.name = 'WrongRecoveryKeyError'
  }
}

export class UnsyncedBackupError extends Error {
  constructor() {
    super("Some messages aren't backed up yet. Sign out anyway?")
    this.name = 'UnsyncedBackupError'
  }
}

/** One uploader per signed-in client. Only the device-sealed store persists the recovery key. */
export class BackupService {
  private keys?: Awaited<ReturnType<typeof deriveBackupKeys>>
  private pending = Promise.resolve()
  private needsRebuild = false
  private stopped = false
  private timer?: ReturnType<typeof setTimeout>
  private readonly cancelFlushes = new Set<() => void>()

  constructor(
    private readonly userId: string,
    private readonly stores: Stores,
    private readonly api: Api['backup'],
    private readonly onRestored?: (changes: RestoredMessage[]) => void,
  ) {}

  /** A stale identity cannot start chat, but its sealed outbox still needs a safe sign-out. */
  static async flushLocal(
    userId: string,
    api: Api['backup'],
    signal: AbortSignal,
  ): Promise<boolean> {
    if (signal.aborted) return false
    const db = await openUserDatabase(userId)
    let backup: BackupService | undefined
    const stop = () => backup?.stop()
    try {
      if (signal.aborted) return false
      const stores = createStores(db, await Sealer.forDatabase(db))
      backup = new BackupService(userId, stores, api)
      await backup.loadKey()
      if (signal.aborted) return false
      signal.addEventListener('abort', stop)
      return await backup.flush()
    } finally {
      signal.removeEventListener('abort', stop)
      stop()
      db.close()
    }
  }

  /** Resume recording before the hub can deliver messages. No network required. */
  async start(): Promise<void> {
    await this.loadKey()
    this.schedule()
  }

  private async loadKey(): Promise<void> {
    const state = await this.stores.backupState.get()
    if (!state?.recoveryKey) return
    this.keys = await deriveBackupKeys(parseRecoveryKey(state.recoveryKey))
    this.stores.setBackupRecording(true)
  }

  stop(): void {
    this.stopped = true
    clearTimeout(this.timer)
    for (const cancel of this.cancelFlushes) cancel()
    this.keys = undefined
  }

  get recording(): boolean {
    return !!this.keys
  }

  async status(): Promise<'off' | 'on' | 'available'> {
    if (this.keys) return 'on'
    return (await this.api.get()) ? 'available' : 'off'
  }

  async shouldOfferRestore(fresh: boolean): Promise<boolean> {
    if (this.keys) return false
    const pending = (await this.stores.backupState.get())?.restorePending === true
    if (!fresh && !pending) return false
    // Persist before the network check: a reload during it also consumes freshDatabase.
    if (!pending) await this.stores.backupState.setRestorePending(true)
    if (this.stopped) return false
    const status = await this.status().catch(() => null)
    // Allow first-time offline startup, but a previously unanswered prompt still needs a choice.
    if (status === null) return pending
    if (status === 'off' && !this.stopped) await this.skipRestore()
    return status === 'available' && !this.keys
  }

  skipRestore(): Promise<void> {
    return this.stores.backupState.setRestorePending(false)
  }

  restore(
    keyText: string,
    onProgress?: (done: number) => void,
  ): Promise<{ restored: number; failed: number }> {
    return this.serial(async () => {
      const raw = parseRecoveryKey(keyText)
      const keys = await deriveBackupKeys(raw)
      const server = await this.api.get()
      if (server?.keyCheck !== b64u.encode(keys.keyCheck)) throw new WrongRecoveryKeyError()

      // A page failure aborts before any writes. A bad item (including one uploaded with
      // the old key during a reset) must not cost the rest of its page.
      const records: BackupRecord[] = []
      let failed = 0
      let after: number | undefined
      do {
        if (this.stopped) throw new Error('Backup service stopped')
        const page = await this.api.records(after, 500)
        const results = await Promise.allSettled(
          page.items.map(async (item) =>
            decryptRecord(keys.backupKey, this.userId, b64u.decode(item.ciphertext)),
          ),
        )
        for (const result of results) {
          const r = result.status === 'fulfilled' && result.value
          if (!r || (r.kind === 'text' ? r.body === undefined : !r.imageUrl)) failed++
          else records.push(r)
        }
        onProgress?.(records.length + failed)
        after = page.nextAfter ?? undefined
      } while (after !== undefined)

      if (this.stopped) throw new Error('Backup service stopped')
      const changes = await this.stores.backupState.restore(
        formatRecoveryKey(raw),
        latestPerMessage(records),
      )
      if (!this.stopped) {
        this.keys = keys
        this.needsRebuild = false
        this.schedule()
        this.onRestored?.(changes)
      }
      return { restored: changes.length, failed }
    })
  }

  async cardDismissed(): Promise<boolean> {
    return (await this.stores.backupState.get())?.cardDismissed ?? false
  }

  dismissCard(): Promise<void> {
    return this.stores.backupState.dismissCard()
  }

  async enable(raw: Uint8Array): Promise<void> {
    await this.replace(raw)
  }

  /** The dialog passes the fresh key it has already shown and had the user confirm. */
  reset(raw = generateRecoveryKey()): Promise<string> {
    return this.replace(raw)
  }

  private async replace(raw: Uint8Array): Promise<string> {
    const key = raw.slice()
    const recoveryKey = formatRecoveryKey(key)
    return this.serial(async () => {
      const keys = await deriveBackupKeys(key)
      const check = b64u.encode(keys.keyCheck)
      if (this.keys && b64u.encode(this.keys.keyCheck) === check) {
        throw new Error('Reset requires a new recovery key')
      }
      if (this.stopped) throw new Error('Backup service stopped')
      await this.api.put(check)
      // PUT discarded the previous server history. Until the new queue commits, even an empty
      // old outbox cannot certify a safe sign-out (e.g. IndexedDB ran out of space).
      this.needsRebuild = true
      // The store takes its snapshot under the message-write lock, never across a network call.
      await this.stores.backupState.replace({ recoveryKey, nextSeq: 1, cardDismissed: true }, true)
      this.needsRebuild = false
      if (this.stopped) return recoveryKey
      this.keys = keys
      this.schedule()
      return recoveryKey
    })
  }

  turnOff(): Promise<void> {
    return this.serial(async () => {
      await this.api.delete()
      await this.stores.backupState.replace(undefined)
      this.needsRebuild = false
      this.keys = undefined
      clearTimeout(this.timer)
    })
  }

  /** Key changes and uploads never overlap. Message commits remain independent of network I/O. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.pending.then(() => {
      if (this.stopped) throw new Error('Backup service stopped')
      return fn()
    })
    this.pending = result.then(
      () => {},
      () => {},
    )
    return result
  }

  /** The deadline covers queueing as well as I/O. A stuck request cannot hold up a later retry. */
  async flush(timeoutMs = 5_000): Promise<boolean> {
    if (this.stopped) return false
    let cancelled = false
    let cancel!: () => void
    const deadline = new Promise<false>((resolve) => {
      cancel = () => {
        cancelled = true
        resolve(false)
      }
    })
    this.cancelFlushes.add(cancel)
    const timer = setTimeout(cancel, timeoutMs)
    try {
      const run = this.serial(() => Promise.race([this.drain(() => cancelled), deadline]))
      return await Promise.race([run, deadline])
    } catch {
      return false
    } finally {
      clearTimeout(timer)
      this.cancelFlushes.delete(cancel)
    }
  }

  private async drain(cancelled: () => boolean): Promise<boolean> {
    if (this.needsRebuild) return false
    const keys = this.keys
    const { outbox } = this.stores
    while (!cancelled()) {
      const batch = await outbox.take(BATCH)
      if (!batch.length) return true
      if (!keys || cancelled()) return false
      // A stale browser may still have an old key after a reset elsewhere. Do not acknowledge
      // records the current key cannot decrypt. The backend cannot check this on POST.
      const server = await this.api.get()
      if (cancelled() || server?.keyCheck !== b64u.encode(keys.keyCheck)) return false
      const records = await Promise.all(
        batch.map(async ({ record }) =>
          b64u.encode(await encryptRecord(keys.backupKey, this.userId, record)),
        ),
      )
      if (cancelled()) return false
      await this.api.upload(records)
      if (cancelled()) return false
      await outbox.remove(batch.map(({ id }) => id))
      // Always look again, even after a short batch: messages can arrive during upload.
    }
    return false
  }

  private schedule(delay = INTERVAL_MS, backoff = INTERVAL_MS): void {
    clearTimeout(this.timer)
    if (this.stopped || !this.keys) return
    this.timer = setTimeout(async () => {
      if (await this.flush()) this.schedule()
      else this.schedule(backoff, Math.min(backoff * 2, MAX_BACKOFF_MS))
    }, delay)
  }
}
