import Dexie, { type EntityTable } from 'dexie'
import type { Sealed } from './sealing'

export type MetaRow = { key: string; value: CryptoKey }
export type OwnKeysRow = { id: 'own'; sealed: Sealed }
export type SignedPrekeyRow = {
  id: number
  createdAt: number
  /** Set when a newer signed prekey replaces this one; the current key has none. */
  retiredAt?: number
  sealed: Sealed
}
export type OneTimePrekeyRow = { id: number; sealed: Sealed }
export type SessionRow = { partnerId: string; sealed: Sealed }
export type IdentityRow = { partnerId: string; sealed: Sealed }
export type MessageRow = {
  localId: string
  serverId?: string
  conversationId: string
  direction: 'in' | 'out'
  kind: string
  status: string
  createdAt: string
  sealed: Sealed
}
export type OutboxRow = { id?: number; sealed: Sealed }
export type ResendQueueRow = {
  serverId: string
  partnerId: string
  state: 'queued' | 'requested'
  /** Original message time in ms. Server ids need not be chronological. */
  createdAt?: number
}
export type BackupStateRow = { id: 'backup'; sealed: Sealed }
/** Server ids consumed without a row of their own, e.g. a resend that filled a placeholder. */
export type KnownIdRow = { serverId: string }
export type SyncRow = { conversationId: string; lastSyncedAt: string }

export type UserDatabase = Dexie & {
  meta: EntityTable<MetaRow, 'key'>
  ownKeys: EntityTable<OwnKeysRow, 'id'>
  signedPrekeys: EntityTable<SignedPrekeyRow, 'id'>
  oneTimePrekeys: EntityTable<OneTimePrekeyRow, 'id'>
  sessions: EntityTable<SessionRow, 'partnerId'>
  identities: EntityTable<IdentityRow, 'partnerId'>
  messages: EntityTable<MessageRow, 'localId'>
  sync: EntityTable<SyncRow, 'conversationId'>
  outbox: EntityTable<OutboxRow, 'id'>
  resendQueue: EntityTable<ResendQueueRow, 'serverId'>
  backupState: EntityTable<BackupStateRow, 'id'>
  knownIds: EntityTable<KnownIdRow, 'serverId'>
}

const dbName = (userId: string) => `orvyx-${userId}`

const open = new Map<string, UserDatabase>()

export async function openUserDatabase(userId: string): Promise<UserDatabase> {
  const db = new Dexie(dbName(userId)) as UserDatabase
  // Version 1 is the first released schema. Never edit it: any change to tables, indexes or the
  // shape of stored records needs db.version(2).stores(...).upgrade(...) migrating existing data.
  db.version(1).stores({
    meta: 'key',
    ownKeys: 'id',
    signedPrekeys: 'id, retiredAt',
    oneTimePrekeys: 'id',
    sessions: 'partnerId',
    identities: 'partnerId',
    messages: 'localId, serverId, [conversationId+createdAt], [conversationId+direction]',
    sync: 'conversationId',
  })
  db.version(2)
    .stores({
      meta: 'key',
      ownKeys: 'id',
      signedPrekeys: 'id, retiredAt',
      oneTimePrekeys: 'id',
      sessions: 'partnerId',
      identities: 'partnerId',
      messages: 'localId, serverId, status, [conversationId+createdAt], [conversationId+direction]',
      sync: 'conversationId',
      outbox: '++id',
      resendQueue: 'serverId, state',
      backupState: 'id',
      knownIds: 'serverId',
    })
    .upgrade(() => {})
  await db.open()
  open.set(userId, db)
  return db
}

export async function deleteUserDatabase(userId: string): Promise<void> {
  open.get(userId)?.close()
  open.delete(userId)
  await Dexie.delete(dbName(userId))
}

export function userDatabaseExists(userId: string): Promise<boolean> {
  return Dexie.exists(dbName(userId))
}
