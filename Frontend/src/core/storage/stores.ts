import Dexie from 'dexie'
import { recordFor, type BackupRecord } from '../backup/records'
import type { KeyPair } from '../crypto/primitives'
import type { X3dhHeader } from '../crypto/envelope'
import type { RatchetState } from '../crypto/ratchet'
import { withLock } from '../locks'
import type {
  IdentityRow,
  KnownIdRow,
  MessageRow,
  OutboxRow,
  ResendQueueRow,
  SessionRow,
  UserDatabase,
} from './db'
import type { Sealer } from './sealing'

export type OwnKeys = {
  identity: KeyPair
  createdAt: number
  nextPrekeyId: number
  signedPrekeyId: number
  signedPrekeyCreatedAt: number
  /** False until the server has accepted the current bundle; the upload is retried while false. */
  bundleUploaded: boolean
  /**
   * False until this identity first reaches the server; later uploads check that the server still
   * holds it. Missing (records from before this field) counts as uploaded, so those are checked.
   */
  identityUploaded?: boolean
}

export type SessionState = RatchetState & { initEk: string }

export type SessionRecord = {
  partnerId: string
  active: SessionState
  previous: SessionState[]
  partnerIdentityKey: string
  pendingPrekey: X3dhHeader | null
}

export type StoredIdentity = { identityKey: string; verified: boolean }

export type StoredMessage = {
  localId: string
  serverId?: string
  conversationId: string
  direction: 'in' | 'out'
  kind: 'text' | 'image' | 'system' | 'undecryptable' | 'unavailable' | 'pending' | 'lost'
  body?: string
  imageUrl?: string
  envelope?: string
  status: 'sending' | 'sent' | 'failed' | 'received' | 'waiting'
  createdAt: string
  /** `${dh}:${n}` */
  ratchetKey?: string
}

type SealedMessageFields = Pick<StoredMessage, 'body' | 'imageUrl' | 'envelope' | 'ratchetKey'>
const SEALED_FIELDS = ['body', 'imageUrl', 'envelope', 'ratchetKey'] as const

export type KeyStore = {
  getOwnKeys(): Promise<OwnKeys | undefined>
  saveOwnKeys(k: OwnKeys): Promise<void>
  putSignedPrekey(id: number, pair: KeyPair, createdAt: number): Promise<void>
  getSignedPrekey(id: number): Promise<KeyPair | undefined>
  retireSignedPrekey(id: number, retiredAt: number): Promise<void>
  /** Deletes keys retired before `ts`; the current (never retired) key is always kept. */
  deleteSignedPrekeysRetiredBefore(ts: number): Promise<void>
  putOneTimePrekeys(list: { id: number; pair: KeyPair }[]): Promise<void>
  /** Reads without deleting: a prekey message naming it may still turn out to be forged. */
  getOneTimePrekey(id: number): Promise<KeyPair | undefined>
  takeOneTimePrekey(id: number): Promise<KeyPair | undefined>
}

export type SessionStore = {
  get(partnerId: string): Promise<SessionRecord | undefined>
  put(record: SessionRecord): Promise<void>
  delete(partnerId: string): Promise<void>
}

export type IdentityStore = {
  get(partnerId: string): Promise<StoredIdentity | undefined>
  put(partnerId: string, value: StoredIdentity): Promise<void>
  delete(partnerId: string): Promise<void>
}

export type MessageStore = {
  add(m: StoredMessage): Promise<void>
  update(localId: string, patch: Partial<Omit<StoredMessage, 'localId'>>): Promise<void>
  get(localId: string): Promise<StoredMessage | undefined>
  getByServerId(id: string): Promise<StoredMessage | undefined>
  findPendingByEnvelope(
    conversationId: string,
    envelope: string,
  ): Promise<StoredMessage | undefined>
  page(conversationId: string, before: string | undefined, limit: number): Promise<StoredMessage[]>
  latest(conversationId: string): Promise<StoredMessage | undefined>
  /** The newest message of every conversation that has one (any order). */
  latestPerConversation(): Promise<StoredMessage[]>
  /** Own messages still marked *sending*, in every conversation. */
  pendingOutgoing(): Promise<StoredMessage[]>
  /** Messages waiting for a resend, oldest first; of one partner when given. */
  waiting(partnerId?: string): Promise<StoredMessage[]>
  partnersWithWaiting(): Promise<string[]>
  /** Records a server id consumed without a row of its own. */
  markKnown(serverId: string): Promise<void>
  /** True when a message row or a marked id has this server id. */
  isKnown(serverId: string): Promise<boolean>
}

export type ResendQueueStore = {
  put(row: ResendQueueRow): Promise<void>
  markRequested(ids: string[]): Promise<void>
  delete(serverId: string): Promise<void>
  byState(state: ResendQueueRow['state'], limit: number): Promise<ResendQueueRow[]>
  count(state: ResendQueueRow['state']): Promise<number>
}

export type SyncStore = {
  get(conversationId: string): Promise<string | undefined>
  set(conversationId: string, iso: string): Promise<void>
}

export type BackupState = {
  /** Formatted key, or empty when only local preferences are stored. */
  recoveryKey: string
  nextSeq: number
  cardDismissed: boolean
  restorePending?: boolean
}

export type RestoredMessage = { message: StoredMessage; updated: boolean }

export type BackupStateStore = {
  get(): Promise<BackupState | undefined>
  /** Install a key and optionally rebuild the queue, or remove both when turning off. */
  replace(state: BackupState | undefined, queueHistory?: boolean): Promise<void>
  restore(recoveryKey: string, records: BackupRecord[]): Promise<RestoredMessage[]>
  setRestorePending(pending: boolean): Promise<void>
  dismissCard(): Promise<void>
}

export type OutboxStore = {
  take(limit: number): Promise<{ id: number; record: BackupRecord }[]>
  remove(ids: number[]): Promise<void>
  count(): Promise<number>
}

/**
 * One write for `Stores.commit`, sealed ahead of time: a WebCrypto await inside an IndexedDB
 * transaction would let the transaction auto-commit half done.
 */
export type PreparedWrite =
  | { table: 'sessions'; put: SessionRow }
  | { table: 'identities'; put: IdentityRow }
  | { table: 'messages'; put: MessageRow }
  | { table: 'knownIds'; put: KnownIdRow }
  | { table: 'resendQueue'; put: ResendQueueRow }
  | { table: 'resendQueue'; delete: string }
  | { table: 'sessions' | 'identities' | 'oneTimePrekeys'; delete: string | number }

/** Seals rows for `Stores.commit`; nothing is written until then. */
export type WritePreparer = {
  session(record: SessionRecord): Promise<PreparedWrite>
  deleteSession(partnerId: string): PreparedWrite
  identity(partnerId: string, value: StoredIdentity): Promise<PreparedWrite>
  deleteIdentity(partnerId: string): PreparedWrite
  deleteOneTimePrekey(id: number): PreparedWrite
  message(m: StoredMessage): Promise<PreparedWrite>
}

export type Stores = {
  keys: KeyStore
  sessions: SessionStore
  identities: IdentityStore
  messages: MessageStore
  sync: SyncStore
  resendQueue: ResendQueueStore
  backupState: BackupStateStore
  outbox: OutboxStore
  setBackupRecording(on: boolean): void
  prepare: WritePreparer
  /** Applies prepared writes in order, in one read-write transaction: all of them or none. */
  commit(writes: readonly PreparedWrite[]): Promise<void>
}

export function createStores(db: UserDatabase, sealer: Sealer): Stores {
  const keys: KeyStore = {
    async getOwnKeys() {
      const row = await db.ownKeys.get('own')
      return row && sealer.open<OwnKeys>(row.sealed)
    },
    async saveOwnKeys(k) {
      await db.ownKeys.put({ id: 'own', sealed: await sealer.seal(k) })
    },
    async putSignedPrekey(id, pair, createdAt) {
      await db.signedPrekeys.put({ id, createdAt, sealed: await sealer.seal(pair) })
    },
    async getSignedPrekey(id) {
      const row = await db.signedPrekeys.get(id)
      return row && sealer.open<KeyPair>(row.sealed)
    },
    async retireSignedPrekey(id, retiredAt) {
      await db.signedPrekeys.update(id, { retiredAt })
    },
    async deleteSignedPrekeysRetiredBefore(ts) {
      // Rows without retiredAt are absent from the index, so the current key never matches.
      await db.signedPrekeys.where('retiredAt').below(ts).delete()
    },
    async putOneTimePrekeys(list) {
      const rows = await Promise.all(
        list.map(async ({ id, pair }) => ({ id, sealed: await sealer.seal(pair) })),
      )
      await db.oneTimePrekeys.bulkPut(rows)
    },
    async getOneTimePrekey(id) {
      const row = await db.oneTimePrekeys.get(id)
      return row && sealer.open<KeyPair>(row.sealed)
    },
    async takeOneTimePrekey(id) {
      const row = await db.transaction('rw', db.oneTimePrekeys, async () => {
        const r = await db.oneTimePrekeys.get(id)
        if (r) await db.oneTimePrekeys.delete(id)
        return r
      })
      return row && sealer.open<KeyPair>(row.sealed)
    },
  }

  const sessions: SessionStore = {
    async get(partnerId) {
      const row = await db.sessions.get(partnerId)
      return row && sealer.open<SessionRecord>(row.sealed)
    },
    async put(record) {
      await db.sessions.put({ partnerId: record.partnerId, sealed: await sealer.seal(record) })
    },
    async delete(partnerId) {
      await db.sessions.delete(partnerId)
    },
  }

  const identities: IdentityStore = {
    async get(partnerId) {
      const row = await db.identities.get(partnerId)
      return row && sealer.open<StoredIdentity>(row.sealed)
    },
    async put(partnerId, value) {
      await db.identities.put({ partnerId, sealed: await sealer.seal(value) })
    },
    async delete(partnerId) {
      await db.identities.delete(partnerId)
    },
  }

  const pickSealed = (m: Partial<StoredMessage>): SealedMessageFields => {
    const out: SealedMessageFields = {}
    for (const f of SEALED_FIELDS) if (m[f] !== undefined) out[f] = m[f]
    return out
  }

  const toRow = async (m: StoredMessage): Promise<MessageRow> => ({
    localId: m.localId,
    serverId: m.serverId,
    conversationId: m.conversationId,
    direction: m.direction,
    kind: m.kind,
    status: m.status,
    createdAt: m.createdAt,
    sealed: await sealer.seal(pickSealed(m)),
  })

  const fromRow = async (row: MessageRow): Promise<StoredMessage> => {
    const { sealed, ...clear } = row
    const fields = await sealer.open<SealedMessageFields>(sealed)
    if (clear.serverId === undefined) delete clear.serverId
    return { ...clear, ...fields } as StoredMessage
  }

  // This lock spans *preparation* as well as commit. No other conversation can reuse nextSeq,
  // and an enable sees each write either in its snapshot or afterwards with recording on.
  const exclusive = <T>(fn: () => Promise<T>) => withLock(`messages:${db.name}`, fn)
  let recording = false
  function setBackupRecording(on: boolean) {
    recording = on
  }

  // No WebCrypto inside a transaction. Limit concurrent unseals when rebuilding all history.
  async function prepareRecords(state: BackupState, rows: MessageRow[]): Promise<OutboxRow[]> {
    const out: OutboxRow[] = []
    for (let i = 0; i < rows.length; i += 100) {
      const batch = await Promise.all(rows.slice(i, i + 100).map(fromRow))
      const records: BackupRecord[] = []
      for (const m of batch) {
        const record = recordFor(m, state.nextSeq)
        if (!record) continue
        records.push(record)
        state.nextSeq++
      }
      const sealed = await Promise.all(records.map((r) => sealer.seal(r)))
      for (const value of sealed) out.push({ sealed: value })
    }
    return out
  }

  async function mergeHistory(recoveryKey: string, records: BackupRecord[]) {
    const previous = await backupState.get()
    const state = { recoveryKey, nextSeq: previous?.nextSeq ?? 1, cardDismissed: true }
    const local = await db.messages.toArray()
    const byId = new Map(local.map((row) => [row.localId, row]))
    const byServer = new Map(local.filter((row) => row.serverId).map((row) => [row.serverId, row]))
    const covered = new Set<string>()
    const seen = new Set<string>()
    const changes: RestoredMessage[] = []
    // Distinct local ids (e.g. a resend and the original) may name the same server message.
    for (const r of records.sort((a, b) => b.seq - a.seq)) {
      state.nextSeq = Math.max(state.nextSeq, r.seq + 1)
      if (r.serverId) {
        if (seen.has(r.serverId)) continue
        seen.add(r.serverId)
      }
      const row = (r.serverId && byServer.get(r.serverId)) || byId.get(r.localId)
      const localId = row?.localId ?? r.localId
      if (covered.has(localId)) continue
      if (row && (row.kind === 'text' || row.kind === 'image')) {
        // Keep a readable copy (including a waiting retry's in-flight envelope). Allow
        // waiting -> sent, but never undo a delivery that has not reached the backup yet.
        if (row.serverId === r.serverId && row.status === r.status) {
          covered.add(localId)
          continue
        }
        if (row.serverId || r.status === 'waiting') continue
      }
      covered.add(localId)
      changes.push({
        updated: !!row,
        message: {
          localId,
          serverId: r.serverId,
          conversationId: r.partnerId,
          direction: r.direction,
          kind: r.kind,
          body: r.body,
          imageUrl: r.imageUrl,
          status: r.status,
          createdAt: r.createdAt,
        },
      })
    }

    // On first adoption, also record messages received before or during the download.
    // On a repeat, those writes already have their own outbox entries and sequence numbers.
    const adopting = previous?.recoveryKey !== recoveryKey
    const uncovered = adopting ? local.filter((row) => !covered.has(row.localId)) : []
    const pending = await prepareRecords(state, uncovered)
    const rows: MessageRow[] = []
    for (let i = 0; i < changes.length; i += 100) {
      const batch = changes.slice(i, i + 100).map(({ message }) => toRow(message))
      rows.push(...(await Promise.all(batch)))
    }
    const sealed = await sealer.seal(state)
    await db.transaction('rw', db.messages, db.resendQueue, db.outbox, db.backupState, async () => {
      // Write directly, not via apply(): restored rows are already backed up.
      await db.messages.bulkPut(rows)
      await db.resendQueue.bulkDelete([...seen])
      if (adopting) await db.outbox.clear()
      if (pending.length) await db.outbox.bulkAdd(pending)
      await db.backupState.put({ id: 'backup', sealed })
    })
    setBackupRecording(true)
    return changes
  }

  const backupState: BackupStateStore = {
    async get() {
      const row = await db.backupState.get('backup')
      return row && sealer.open<BackupState>(row.sealed)
    },
    replace(value, queueHistory = false) {
      return exclusive(async () => {
        const state = value && { ...value }
        const records =
          state && queueHistory ? await prepareRecords(state, await db.messages.toArray()) : []
        const sealed = state && (await sealer.seal(state))
        await db.transaction('rw', db.backupState, db.outbox, async () => {
          if (!state || queueHistory) await db.outbox.clear()
          if (records.length) await db.outbox.bulkAdd(records)
          if (sealed) await db.backupState.put({ id: 'backup', sealed })
          else await db.backupState.delete('backup')
        })
        setBackupRecording(!!state?.recoveryKey)
      })
    },
    restore(recoveryKey, records) {
      // Match MessagePipeline's lock order: no receive can check isKnown before the merge
      // and commit a duplicate afterwards, nor can an in-flight markLost undo a repair.
      const partners = [...new Set(records.map((r) => r.partnerId))].sort()
      const lock = (i: number): Promise<RestoredMessage[]> =>
        i < partners.length
          ? withLock('conv:' + partners[i], () => lock(i + 1))
          : exclusive(() => mergeHistory(recoveryKey, records))
      return lock(0)
    },
    setRestorePending(pending) {
      return exclusive(async () => {
        const state = await backupState.get()
        // Never replace an installed key or rewind its counter, even if setup just finished.
        if (state?.recoveryKey || !!state?.restorePending === pending) return
        const sealed = await sealer.seal({
          recoveryKey: '',
          nextSeq: 1,
          cardDismissed: false,
          ...state,
          restorePending: pending,
        })
        await db.backupState.put({ id: 'backup', sealed })
      })
    },
    dismissCard() {
      return exclusive(async () => {
        const state = (await backupState.get()) ?? { recoveryKey: '', nextSeq: 1 }
        const sealed = await sealer.seal({ ...state, cardDismissed: true })
        await db.backupState.put({ id: 'backup', sealed })
      })
    },
  }

  const outbox: OutboxStore = {
    async take(limit) {
      // A flush must also see writes currently sealing, not just those already in IndexedDB.
      const rows = await exclusive(() => db.outbox.limit(limit).toArray())
      return Promise.all(
        rows.map(async ({ id, sealed }) => ({
          id: id!,
          record: await sealer.open<BackupRecord>(sealed),
        })),
      )
    },
    remove: (ids) => db.outbox.bulkDelete(ids),
    count: () => exclusive(() => db.outbox.count()),
  }

  const messages: MessageStore = {
    add(m) {
      return exclusive(async () => apply([{ table: 'messages', put: await toRow(m) }]))
    },
    update(localId, patch) {
      return exclusive(async () => {
        const row = await db.messages.get(localId)
        if (!row) return
        const merged = { ...(await fromRow(row)), ...patch, localId }
        const next = await toRow(merged)
        if (!SEALED_FIELDS.some((f) => f in patch)) next.sealed = row.sealed
        await apply([{ table: 'messages', put: next }])
      })
    },
    async get(localId) {
      const row = await db.messages.get(localId)
      return row && fromRow(row)
    },
    async getByServerId(id) {
      const row = await db.messages.where('serverId').equals(id).first()
      return row && fromRow(row)
    },
    async findPendingByEnvelope(conversationId, envelope) {
      const rows = await db.messages
        .where('[conversationId+direction]')
        .equals([conversationId, 'out'])
        // A waiting row carries an envelope while its resend's outcome is unknown.
        .filter((r) => r.status === 'sending' || r.status === 'failed' || r.status === 'waiting')
        .toArray()
      for (const row of rows) {
        const m = await fromRow(row)
        if (m.envelope === envelope) return m
      }
      return undefined
    },
    async page(conversationId, before, limit) {
      const rows = await db.messages
        .where('[conversationId+createdAt]')
        .between(
          [conversationId, Dexie.minKey],
          [conversationId, before ?? Dexie.maxKey],
          true,
          false,
        )
        .reverse()
        .limit(limit)
        .toArray()
      return Promise.all(rows.map(fromRow))
    },
    async latest(conversationId) {
      return (await messages.page(conversationId, undefined, 1))[0]
    },
    async latestPerConversation() {
      // Skip-scan the [conversationId+createdAt] index: one lookup per conversation.
      const index = '[conversationId+createdAt]'
      const out: StoredMessage[] = []
      let next = await db.messages.orderBy(index).first()
      while (next) {
        const id = next.conversationId
        const newest = await db.messages
          .where(index)
          .between([id, Dexie.minKey], [id, Dexie.maxKey])
          .last()
        if (newest) out.push(await fromRow(newest))
        next = await db.messages.where(index).above([id, Dexie.maxKey]).first()
      }
      return out
    },
    async pendingOutgoing() {
      const rows = await db.messages
        .filter((r) => r.direction === 'out' && r.status === 'sending')
        .toArray()
      return Promise.all(rows.map(fromRow))
    },
    async waiting(partnerId) {
      const rows = await db.messages.where('status').equals('waiting').toArray()
      const mine =
        partnerId === undefined ? rows : rows.filter((r) => r.conversationId === partnerId)
      // By instant: server and local ISO strings differ in fraction digits, so strings mis-sort.
      mine.sort(
        (a, b) =>
          Date.parse(a.createdAt) - Date.parse(b.createdAt) ||
          (a.localId < b.localId ? -1 : a.localId > b.localId ? 1 : 0),
      )
      return Promise.all(mine.map(fromRow))
    },
    async partnersWithWaiting() {
      const rows = await db.messages.where('status').equals('waiting').toArray()
      return [...new Set(rows.map((r) => r.conversationId))]
    },
    async markKnown(serverId) {
      await db.knownIds.put({ serverId })
    },
    async isKnown(serverId) {
      if (await db.knownIds.get(serverId)) return true
      return (await db.messages.where('serverId').equals(serverId).count()) > 0
    },
  }

  const resendQueue: ResendQueueStore = {
    async put(row) {
      await db.resendQueue.put(row)
    },
    async markRequested(ids) {
      // A live fulfilment may have removed the entry while POST was in flight. Never recreate it.
      await db.resendQueue.where('serverId').anyOf(ids).modify({ state: 'requested' })
    },
    async delete(serverId) {
      await db.resendQueue.delete(serverId)
    },
    async byState(state, limit) {
      const rows = await db.resendQueue.where('state').equals(state).sortBy('createdAt')
      return rows.slice(0, limit)
    },
    count: (state) => db.resendQueue.where('state').equals(state).count(),
  }

  const sync: SyncStore = {
    async get(conversationId) {
      return (await db.sync.get(conversationId))?.lastSyncedAt
    },
    async set(conversationId, iso) {
      await db.sync.put({ conversationId, lastSyncedAt: iso })
    },
  }

  const prepare: WritePreparer = {
    async session(record) {
      return {
        table: 'sessions',
        put: { partnerId: record.partnerId, sealed: await sealer.seal(record) },
      }
    },
    deleteSession: (partnerId) => ({ table: 'sessions', delete: partnerId }),
    async identity(partnerId, value) {
      return { table: 'identities', put: { partnerId, sealed: await sealer.seal(value) } }
    },
    deleteIdentity: (partnerId) => ({ table: 'identities', delete: partnerId }),
    deleteOneTimePrekey: (id) => ({ table: 'oneTimePrekeys', delete: id }),
    async message(m) {
      return { table: 'messages', put: await toRow(m) }
    },
  }

  async function commit(writes: readonly PreparedWrite[]): Promise<void> {
    if (writes.length === 0) return
    if (writes.some((w) => w.table === 'messages')) return exclusive(() => apply(writes))
    return apply(writes)
  }

  async function apply(writes: readonly PreparedWrite[]): Promise<void> {
    const tables = [...new Set<string>(writes.map((w) => w.table))]
    const rows = writes.flatMap((w) => (w.table === 'messages' ? [w.put] : []))
    if (rows.length) tables.push('outbox', 'backupState')
    const state = recording && rows.length ? await backupState.get() : undefined
    if (recording && rows.length && !state?.recoveryKey) throw new Error('Missing backup state')
    const records = state ? await prepareRecords(state, rows) : []
    const sealed = records.length ? await sealer.seal(state) : undefined
    await db.transaction('rw', tables, async () => {
      for (const w of writes) {
        const table = db.table(w.table)
        if ('put' in w) await table.put(w.put)
        else await table.delete(w.delete)
      }
      if (sealed) {
        await db.outbox.bulkAdd(records)
        await db.backupState.put({ id: 'backup', sealed })
      }
    })
  }

  return {
    keys,
    sessions,
    identities,
    messages,
    sync,
    resendQueue,
    prepare,
    commit,
    backupState,
    outbox,
    setBackupRecording,
  }
}
