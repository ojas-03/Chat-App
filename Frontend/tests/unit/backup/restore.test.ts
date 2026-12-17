import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { WrongRecoveryKeyError } from '@/core/backup/backupService'
import { encryptRecord, type BackupRecord } from '@/core/backup/records'
import {
  deriveBackupKeys,
  formatRecoveryKey,
  generateRecoveryKey,
  InvalidRecoveryKeyError,
} from '@/core/backup/recoveryKey'
import type { ChatApi } from '@/core/chat/chatClient'
import { b64u } from '@/core/encoding'
import type { StoredMessage } from '@/core/storage/stores'
import { World } from '../fakes/fakeBackend'

let world: World
let api: ChatApi
let key: CryptoKey
let formatted: string
let sent: BackupRecord
let received: BackupRecord
let waiting: BackupRecord

beforeEach(async () => {
  world = new World()
  api = world.backend.api(world.addUser('alice'))
  const raw = generateRecoveryKey()
  formatted = formatRecoveryKey(raw)
  const keys = await deriveBackupKeys(raw)
  key = keys.backupKey
  await api.backup.put(b64u.encode(keys.keyCheck))
  vi.spyOn(api.backup, 'put')
  sent = {
    v: 1,
    localId: 'sent',
    serverId: 's1',
    partnerId: world.addUser('bob'),
    seq: 11,
    direction: 'out',
    status: 'sent',
    kind: 'text',
    body: 'hello',
    createdAt: '2026-01-01T12:00:00.123456Z',
  }
  received = {
    ...sent,
    localId: 'received',
    serverId: 's2',
    seq: 12,
    direction: 'in',
    status: 'received',
    kind: 'image',
    imageUrl: 'https://images.test/photo',
    body: 'caption',
    createdAt: '2026-01-01T12:01:00.000Z',
  }
  waiting = {
    ...sent,
    localId: 'waiting',
    serverId: undefined,
    seq: 13,
    status: 'waiting',
    body: 'later',
    createdAt: '2026-01-01T12:02:00.000Z',
  }
})

afterEach(async () => {
  vi.restoreAllMocks()
  await world.dispose()
})

async function encode(record: BackupRecord, backupKey = key) {
  return b64u.encode(await encryptRecord(backupKey, world.id('alice'), record))
}

async function upload(...records: BackupRecord[]) {
  await api.backup.upload(await Promise.all(records.map((record) => encode(record))))
}

function local(record: BackupRecord): StoredMessage {
  const { v: _v, seq: _seq, partnerId, ...message } = record
  return { ...message, conversationId: partnerId }
}

test('an unanswered decision survives restart until restore succeeds, never replacing a key', async () => {
  const first = await world.start('alice', { api })
  expect(await first.backup.shouldOfferRestore(true)).toBe(true)
  await world.stop(first)
  const again = await world.start('alice', { api })
  expect(await again.backup.shouldOfferRestore(false)).toBe(true)
  await expect(again.backup.restore('wrong')).rejects.toBeInstanceOf(InvalidRecoveryKeyError)
  expect(await again.backup.shouldOfferRestore(false)).toBe(true)
  await again.backup.restore(formatted)
  expect(await again.backup.shouldOfferRestore(true)).toBe(false)
  expect(await again.stores.backupState.get()).toEqual({
    recoveryKey: formatted,
    nextSeq: 1,
    cardDismissed: true,
  })
})

test('a definite no-backup clears a pending decision without nagging existing clients', async () => {
  const { backup } = await world.start('alice', { api })
  const get = vi.spyOn(api.backup, 'get')
  expect(await backup.shouldOfferRestore(false)).toBe(false)
  expect(get).not.toHaveBeenCalled()
  expect(await backup.shouldOfferRestore(true)).toBe(true)
  await api.backup.delete()
  expect(await backup.shouldOfferRestore(false)).toBe(false)
  get.mockClear()
  expect(await backup.shouldOfferRestore(false)).toBe(false)
  expect(get).not.toHaveBeenCalled()
})

test('restores sent, received and waiting messages with their times across pages', async () => {
  await upload(sent, received, waiting, { ...waiting, localId: sent.localId, seq: 1 })
  const records = api.backup.records
  vi.spyOn(api.backup, 'records').mockImplementation((after) => records(after, 2))
  const alice = await world.start('alice', { api })
  await world.settle()
  const progress = vi.fn<(done: number) => void>()
  expect(await alice.backup.restore(formatted.toLowerCase(), progress)).toEqual({
    restored: 3,
    failed: 0,
  })
  expect(progress).toHaveBeenLastCalledWith(4)
  expect(await alice.stores.messages.page(sent.partnerId, undefined, 10)).toEqual(
    [waiting, received, sent].map(local),
  )
  expect(await alice.stores.messages.waiting()).toEqual([local(waiting)])
  expect(await alice.stores.outbox.count()).toBe(0)
  expect(await alice.stores.backupState.get()).toEqual({
    recoveryKey: formatted,
    cardDismissed: true,
    nextSeq: 14,
  })
  expect(api.backup.put).not.toHaveBeenCalled()
  await world.stop(alice)
  const again = await world.start('alice')
  expect(again.freshDatabase).toBe(false)
  expect(await again.backup.status()).toBe('on')
})

test('wrong key reports WrongRecoveryKeyError and restores nothing', async () => {
  await upload(sent)
  vi.spyOn(api.backup, 'records')
  const { backup, stores } = await world.start('alice', { api })
  await expect(backup.restore('short')).rejects.toBeInstanceOf(InvalidRecoveryKeyError)
  await expect(backup.restore(formatRecoveryKey(generateRecoveryKey()))).rejects.toBeInstanceOf(
    WrongRecoveryKeyError,
  )
  expect(api.backup.records).not.toHaveBeenCalled()
  expect(await stores.messages.latestPerConversation()).toEqual([])
  expect(await stores.backupState.get()).toBeUndefined()
  expect(await backup.status()).toBe('available')
})

test('corrupt records are skipped and counted individually, including old keys and malformed input', async () => {
  const old = await deriveBackupKeys(generateRecoveryKey())
  const corrupt = b64u.decode(await encode(sent))
  corrupt[12]! ^= 1
  const items = [
    await encode(sent),
    await encode(waiting, old.backupKey),
    'not base64!',
    b64u.encode(corrupt),
    await encode({ ...sent, body: undefined, seq: 15 }),
    await encode(received),
  ].map((ciphertext, id) => ({ ciphertext, id }))
  vi.spyOn(api.backup, 'records').mockResolvedValue({ items, nextAfter: null })
  const { backup, stores } = await world.start('alice', { api })
  const progress = vi.fn<(done: number) => void>()
  expect(await backup.restore(formatted, progress)).toEqual({ restored: 2, failed: 4 })
  expect(progress).toHaveBeenLastCalledWith(6)
  expect(await stores.messages.get(sent.localId)).toEqual(local(sent))
  expect(await stores.messages.get(received.localId)).toEqual(local(received))
})

test('a page failure leaves local history and recording untouched', async () => {
  await upload(sent)
  const first = await api.backup.records()
  vi.spyOn(api.backup, 'records')
    .mockResolvedValueOnce({ ...first, nextAfter: 1 })
    .mockRejectedValueOnce(new Error('offline'))
  const { backup, stores } = await world.start('alice', { api })
  await expect(backup.restore(formatted)).rejects.toThrow('offline')
  expect(await stores.messages.get(sent.localId)).toBeUndefined()
  expect(await stores.backupState.get()).toBeUndefined()
  expect(backup.recording).toBe(false)
})

test('restoring twice adds nothing and cannot rewind a delivered waiting message or its counter', async () => {
  await upload(waiting, sent, { ...sent, localId: 'duplicate', seq: 2 })
  const { backup, stores } = await world.start('alice', { api })
  await world.settle()
  expect(await backup.restore(formatted)).toEqual({ restored: 2, failed: 0 })
  await stores.messages.update(waiting.localId, { serverId: 'sent-later', status: 'sent' })
  expect(await backup.restore(formatted)).toEqual({ restored: 0, failed: 0 })
  expect(await stores.messages.waiting()).toEqual([])
  expect(await stores.messages.page(sent.partnerId, undefined, 10)).toHaveLength(2)
  await stores.messages.add(local(received))
  expect((await stores.outbox.take(10)).map(({ record }) => record.seq)).toEqual([14, 15])
  expect(api.backup.put).not.toHaveBeenCalled()
})

test('restore after live messages arrived merges without duplicates and backs up only new local rows', async () => {
  await upload(sent, received, { ...waiting, status: 'sent', serverId: 'delivered', seq: 14 })
  const { stores, backup } = await world.start('alice', { api })
  await world.settle()
  const live = { ...local(received), localId: 'live', body: 'already readable' }
  await stores.messages.add(live)
  await stores.messages.add(local(waiting))
  const records = api.backup.records
  vi.spyOn(api.backup, 'records').mockImplementationOnce(async () => {
    await stores.messages.add({ ...local(sent), localId: 'during', serverId: 'another' })
    return records()
  })
  expect(await backup.restore(formatted)).toEqual({ restored: 2, failed: 0 })
  expect(await stores.messages.get('live')).toEqual(live)
  expect(await stores.messages.get('received')).toBeUndefined()
  expect(await stores.messages.get('waiting')).toMatchObject({
    serverId: 'delivered',
    status: 'sent',
  })
  expect(await stores.messages.page(sent.partnerId, undefined, 10)).toHaveLength(4)
  expect(await stores.outbox.take(10)).toMatchObject([{ record: { localId: 'during', seq: 15 } }])
  expect(await backup.flush()).toBe(true)
  expect((await api.backup.get())?.recordCount).toBe(4)
})

test('a later restore repairs placeholders in place, frees resend slots and refreshes open chats', async () => {
  const alice = await world.start('alice', { api })
  await world.settle()
  const { messages, resendQueue, outbox } = alice.stores
  const updated = vi.fn<(message: StoredMessage) => void>()
  const changed = vi.fn<() => void>()
  alice.on('messageUpdated', updated)
  alice.on('conversationsChanged', changed)
  for (const kind of ['pending', 'lost', 'undecryptable', 'unavailable'] as const) {
    const record = { ...(kind === 'unavailable' ? sent : received), localId: kind, serverId: kind }
    await upload(record)
    await messages.add({
      ...local(record),
      localId: `existing-${kind}`,
      kind,
      body: undefined,
      imageUrl: undefined,
    })
    await resendQueue.put({ serverId: kind, partnerId: record.partnerId, state: 'requested' })
  }
  expect(await alice.backup.restore(formatted)).toEqual({ restored: 4, failed: 0 })
  const rows = await messages.page(sent.partnerId, undefined, 10)
  expect(rows).toHaveLength(4)
  for (const row of rows) {
    expect(row.localId).toBe(`existing-${row.serverId}`)
    expect(row.body).toBe(row.direction === 'out' ? sent.body : received.body)
    expect(updated).toHaveBeenCalledWith(row)
  }
  expect(changed).toHaveBeenCalled()
  expect(await resendQueue.count('requested')).toBe(0)
  expect(await outbox.count()).toBe(0)
})

test('restoring after the initial sync retries waiting messages without another reconnect', async () => {
  const alice = await world.start('alice', { api })
  const bob = await world.start('bob')
  await world.settle()
  await upload(waiting)
  await alice.backup.restore(formatted)
  await world.settle()
  expect(await alice.stores.messages.get(waiting.localId)).toMatchObject({ status: 'sent' })
  expect(await bob.stores.messages.latest(alice.user.id)).toMatchObject({ body: waiting.body })
})

test('first sync waits for the restore decision, as does early fulfilment, but live messages arrive', async () => {
  const bob = await world.start('bob')
  await world.stop(bob)
  const original = world.backend.store(world.id('alice'), bob.user.id, 'old', null)
  await upload({ ...sent, serverId: original.id })
  const list = vi.spyOn(api.conversations, 'list')
  const unavailable = vi.spyOn(api.resendRequests, 'unavailable')
  const answered = vi.spyOn(api.resendRequests, 'delete')
  let release!: () => void
  const historyGate = new Promise<void>((r) => (release = r))
  const alice = await world.start('alice', { api, historyGate })
  try {
    expect(alice.freshDatabase).toBe(true)
    await vi.waitFor(() => expect(alice.connectionState).toBe('connected'))
    world.hubs.get(alice.user.id)!.reconnect()
    await world.backend.api(bob.user.id).resendRequests.request([original.id])
    const live = world.backend.post(bob.user.id, alice.user.id, null, 'https://images.test/live')
    await world.settle()
    expect(await alice.stores.messages.getByServerId(live.id)).toMatchObject({ kind: 'image' })
    expect(list).not.toHaveBeenCalled()
    expect(unavailable).not.toHaveBeenCalled()
    await alice.backup.restore(formatted)
    expect(list).not.toHaveBeenCalled()
    expect(await alice.stores.outbox.take(10)).toMatchObject([{ record: { serverId: live.id } }])
  } finally {
    release()
  }
  await world.settle()
  expect(list).toHaveBeenCalled()
  expect(unavailable).not.toHaveBeenCalled()
  expect(answered).toHaveBeenCalledWith(original.id)
})
