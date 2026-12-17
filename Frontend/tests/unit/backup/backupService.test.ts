import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { createApi } from '@/core/api/endpoints'
import { ApiError, type ApiClient } from '@/core/api/http'
import { BackupService } from '@/core/backup/backupService'
import { decryptRecord } from '@/core/backup/records'
import { deriveBackupKeys, formatRecoveryKey, generateRecoveryKey } from '@/core/backup/recoveryKey'
import { UnsyncedBackupError, type ChatApi, type ChatClient } from '@/core/chat/chatClient'
import { b64u } from '@/core/encoding'
import { userDatabaseExists } from '@/core/storage/db'
import type { StoredMessage } from '@/core/storage/stores'
import { World } from '../fakes/fakeBackend'

let world: World
let alice: ChatClient
let api: ChatApi
let raw: Uint8Array

beforeEach(async () => {
  world = new World()
  api = world.backend.api(world.id('alice'))
  alice = await world.start('alice', { api })
  await world.settle()
  raw = generateRecoveryKey()
})

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  await world.dispose()
})

function message(localId: string): StoredMessage {
  return {
    localId,
    conversationId: 'bob',
    direction: 'in',
    kind: 'text',
    status: 'received',
    body: 'a local message',
    createdAt: new Date(world.clock).toISOString(),
  }
}

async function uploaded(key = raw) {
  const { backupKey } = await deriveBackupKeys(key)
  const { items } = await api.backup.records()
  return Promise.all(
    items.map(({ ciphertext }) => decryptRecord(backupKey, alice.user.id, b64u.decode(ciphertext))),
  )
}

function gate() {
  let release!: () => void
  const wait = new Promise<void>((r) => (release = r))
  return { wait, release }
}

test('stale startup flushes a sealed outbox without a chat client and stops the uploader', async () => {
  await alice.backup.enable(raw)
  await alice.stores.messages.add(message('pending'))
  await world.stop(alice)
  const stop = vi.spyOn(BackupService.prototype, 'stop')
  const { signal } = new AbortController()
  expect(await BackupService.flushLocal(alice.user.id, api.backup, signal)).toBe(true)
  expect(await uploaded()).toMatchObject([{ localId: 'pending' }])
  expect(stop).toHaveBeenCalledOnce()
})

test('tab loss stops a stale flush without acknowledging the pending record', async () => {
  await alice.backup.enable(raw)
  await alice.stores.messages.add(message('pending'))
  await world.stop(alice)
  const controller = new AbortController()
  const blocked = gate()
  const get = vi.spyOn(api.backup, 'get').mockImplementationOnce(async () => {
    await blocked.wait
    return null
  })
  const flushing = BackupService.flushLocal(alice.user.id, api.backup, controller.signal)
  await vi.waitFor(() => expect(get).toHaveBeenCalled())
  controller.abort()
  expect(await flushing).toBe(false)
  blocked.release()
  expect(
    await BackupService.flushLocal(alice.user.id, api.backup, new AbortController().signal),
  ).toBe(true)
  expect(await uploaded()).toMatchObject([{ localId: 'pending' }])
})

test('backup requests use the backend routes, bodies and page cursor', async () => {
  const request = vi.fn<ApiClient['request']>().mockResolvedValue(undefined)
  const { backup } = createApi({ request } as unknown as ApiClient)
  await backup.get()
  await backup.put('check')
  await backup.upload(['ciphertext'])
  await backup.records(51, 100)
  await backup.delete()
  expect(request.mock.calls).toEqual([
    ['GET', '/api/backup'],
    ['PUT', '/api/backup', { keyCheck: 'check' }],
    ['POST', '/api/backup/records', { records: ['ciphertext'] }],
    ['GET', '/api/backup/records?after=51&limit=100'],
    ['DELETE', '/api/backup'],
  ])
  request.mockRejectedValueOnce(new ApiError(404, 'Not Found'))
  expect(await backup.get()).toBeNull()
  request.mockRejectedValueOnce(new ApiError(503, 'Unavailable'))
  await expect(backup.get()).rejects.toMatchObject({ status: 503 })
})

test('enable uploads the existing history in encrypted batches, skipping placeholders', async () => {
  const { stores, backup } = alice
  expect(await backup.status()).toBe('off')
  await stores.commit(
    await Promise.all(
      Array.from({ length: 101 }, (_, i) => stores.prepare.message(message(`${i}`))),
    ),
  )
  await stores.messages.add({ ...message('placeholder'), kind: 'pending' })
  const upload = vi.spyOn(api.backup, 'upload')
  await backup.enable(raw)
  expect(await backup.status()).toBe('on')
  expect(await stores.outbox.count()).toBe(101)
  expect(await backup.flush()).toBe(true)
  expect(upload.mock.calls.map(([rows]) => rows.length)).toEqual([100, 1])
  expect(await stores.outbox.count()).toBe(0)
  expect(await api.backup.get()).toEqual({
    keyCheck: b64u.encode((await deriveBackupKeys(raw)).keyCheck),
    recordCount: 101,
  })
  expect((await uploaded())[0]).toMatchObject({ body: 'a local message', localId: '0' })
  const first = await api.backup.records(0, 100)
  expect(first.nextAfter).toBe(first.items.at(-1)!.id)
  expect((await api.backup.records(first.nextAfter!)).items).toHaveLength(1)
})

test('a waiting message is backed up as waiting, then as sent with a higher seq', async () => {
  await alice.backup.enable(raw)
  const waiting = await alice.pipeline.sendText(world.addUser('bob'), 'hello')
  expect(await alice.backup.flush()).toBe(true)
  await world.start('bob')
  await world.settle()
  await alice.pipeline.retryWaiting(world.id('bob'))
  expect(await alice.backup.flush()).toBe(true)
  const rows = await uploaded()
  expect(rows[0]).toMatchObject({ localId: waiting.localId, status: 'waiting' })
  expect(rows.at(-1)).toMatchObject({ localId: waiting.localId, status: 'sent' })
  expect(rows.at(-1)!.seq).toBeGreaterThan(rows[0]!.seq)
})

test('startup resumes the sealed outbox and recording before a live ratchet commit', async () => {
  await alice.backup.enable(raw)
  await alice.stores.messages.add(message('old'))
  await world.stop(alice)
  alice = await world.start('alice')
  const bob = await world.start('bob')
  await world.settle()
  await bob.pipeline.sendText(alice.user.id, 'live')
  await world.settle()
  expect(await alice.backup.flush()).toBe(true)
  expect((await uploaded()).map((r) => [r.body, r.seq])).toEqual([
    ['a local message', 1],
    ['live', 2],
  ])
})

test('a write during enable and a prepared write committed afterwards are both recorded', async () => {
  const prepared = await alice.stores.prepare.message(message('after'))
  const blocked = gate()
  const entered = gate()
  const put = api.backup.put
  vi.spyOn(api.backup, 'put').mockImplementationOnce(async (check) => {
    entered.release()
    await blocked.wait
    await put(check)
  })
  const enabling = alice.backup.enable(raw)
  await entered.wait
  await alice.stores.messages.add(message('during'))
  blocked.release()
  await enabling
  await alice.stores.commit([prepared])
  expect(await alice.backup.flush()).toBe(true)
  expect((await uploaded()).map((r) => r.localId)).toEqual(['during', 'after'])
})

test('concurrent flushes include writes during upload without deleting or uploading twice', async () => {
  await alice.backup.enable(raw)
  await alice.stores.messages.add(message('one'))
  const entered = gate()
  const blocked = gate()
  const upload = api.backup.upload
  vi.spyOn(api.backup, 'upload').mockImplementationOnce(async (records) => {
    entered.release()
    await blocked.wait
    await upload(records)
  })
  const first = alice.backup.flush()
  await entered.wait
  const second = alice.backup.flush()
  await alice.stores.messages.add(message('two'))
  blocked.release()
  expect(await Promise.all([first, second])).toEqual([true, true])
  expect((await uploaded()).map((r) => r.localId)).toEqual(['one', 'two'])
  expect(await alice.stores.outbox.count()).toBe(0)
})

test('uploader retries after a failure with exponential backoff and stops with the client', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const upload = vi
    .spyOn(api.backup, 'upload')
    .mockRejectedValueOnce(new Error('offline'))
    .mockRejectedValueOnce(new Error('offline'))
  await alice.backup.enable(raw)
  await alice.stores.messages.add(message('queued'))
  for (const [index, ms] of [2000, 2000, 4000].entries()) {
    await vi.advanceTimersByTimeAsync(ms - 1)
    expect(upload).toHaveBeenCalledTimes(index)
    await vi.advanceTimersByTimeAsync(1)
    await vi.waitUntil(() => upload.mock.calls.length > index)
  }
  await vi.waitUntil(async () => (await alice.stores.outbox.count()) === 0)
  await alice.stop()
  expect(vi.getTimerCount()).toBe(0)
})

test('flush times out without losing a batch, even if the request never returns', async () => {
  await alice.backup.enable(raw)
  await alice.stores.messages.add(message('queued'))
  vi.spyOn(api.backup, 'upload').mockReturnValueOnce(new Promise(() => {}))
  expect(await alice.backup.flush(100)).toBe(false)
  expect(await alice.stores.outbox.count()).toBe(1)
  expect(await alice.backup.flush()).toBe(true)
  expect(await alice.stores.outbox.count()).toBe(0)
})

test('stop cancels a pending flush and its deadline without removing the batch', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  await alice.backup.enable(raw)
  await alice.stores.messages.add(message('queued'))
  const started = gate()
  const blocked = gate()
  vi.spyOn(api.backup, 'upload').mockImplementationOnce(() => {
    started.release()
    return blocked.wait
  })
  const flushing = alice.backup.flush()
  await started.wait
  await alice.stop()
  expect(await flushing).toBe(false)
  expect(vi.getTimerCount()).toBe(0)
  blocked.release()
  vi.useRealTimers()
  alice = await world.start('alice')
  expect(await alice.stores.outbox.count()).toBe(1)
})

test('turnOff deletes the server backup and clears the outbox and local state', async () => {
  await alice.backup.enable(raw)
  await alice.stores.messages.add(message('before'))
  await alice.backup.turnOff()
  await alice.stores.messages.add(message('after'))
  expect(await alice.stores.backupState.get()).toBeUndefined()
  expect(await alice.stores.outbox.count()).toBe(0)
  expect(await alice.backup.status()).toBe('off')
  expect(await api.backup.get()).toBeNull()
})

test('reset uses the confirmed new key and replaces both uploaded and queued history', async () => {
  await alice.backup.enable(raw)
  await alice.stores.messages.add(message('uploaded'))
  await alice.backup.flush()
  await alice.stores.messages.add(message('pending'))
  const fresh = generateRecoveryKey()
  expect(await alice.backup.reset(fresh)).toBe(formatRecoveryKey(fresh))
  expect((await api.backup.get())?.recordCount).toBe(0)
  expect(await alice.backup.flush()).toBe(true)
  expect((await uploaded(fresh)).map((r) => r.localId).sort()).toEqual(['pending', 'uploaded'])
})

test('a failed reset leaves local recording and the old queue intact', async () => {
  await alice.backup.enable(raw)
  await alice.stores.messages.add(message('before'))
  vi.spyOn(api.backup, 'put').mockRejectedValueOnce(new Error('offline'))
  await expect(alice.backup.reset()).rejects.toThrow('offline')
  await alice.stores.messages.add(message('after'))
  expect(await alice.backup.flush()).toBe(true)
  expect((await uploaded()).map((r) => r.localId)).toEqual(['before', 'after'])
})

test('a failed local rebuild after a successful PUT must not authorize a wipe', async () => {
  await alice.backup.enable(raw)
  await alice.stores.messages.add(message('uploaded'))
  expect(await alice.backup.flush()).toBe(true)
  vi.spyOn(alice.stores.backupState, 'replace').mockRejectedValueOnce(new Error('disk full'))
  const fresh = generateRecoveryKey()
  await expect(alice.backup.reset(fresh)).rejects.toThrow('disk full')
  await expect(alice.signOutAndWipe()).rejects.toBeInstanceOf(UnsyncedBackupError)
  await alice.backup.reset(fresh)
  expect(await alice.backup.flush()).toBe(true)
  expect((await uploaded(fresh))[0]).toMatchObject({ localId: 'uploaded' })
})

test('reset refuses to reuse the current key before making a destructive PUT', async () => {
  await alice.backup.enable(raw)
  const put = vi.spyOn(api.backup, 'put')
  await expect(alice.backup.reset(raw)).rejects.toThrow('new recovery key')
  expect(put).not.toHaveBeenCalled()
})

test('an old browser cannot report success uploading under a replaced server key', async () => {
  await alice.backup.enable(raw)
  await alice.stores.messages.add(message('queued'))
  const { keyCheck } = await deriveBackupKeys(generateRecoveryKey())
  await api.backup.put(b64u.encode(keyCheck))
  expect(await alice.backup.flush()).toBe(false)
  expect(await alice.stores.outbox.count()).toBe(1)
  expect((await api.backup.get())?.recordCount).toBe(0)
})

test('dismissing the card persists while off without hiding an available server backup', async () => {
  expect(await alice.backup.cardDismissed()).toBe(false)
  await alice.backup.dismissCard()
  await world.stop(alice)
  alice = await world.start('alice')
  expect(await alice.backup.cardDismissed()).toBe(true)
  expect(await alice.backup.status()).toBe('off')
  await api.backup.put(b64u.encode((await deriveBackupKeys(raw)).keyCheck))
  expect(await alice.backup.status()).toBe('available')
  await alice.stores.messages.add(message('off'))
  expect(await alice.stores.outbox.count()).toBe(0)
})

test('sign-out refuses when the outbox cannot be flushed and leaves the client usable', async () => {
  await alice.backup.enable(raw)
  await alice.stores.messages.add(message('before'))
  vi.spyOn(api.backup, 'upload').mockRejectedValueOnce(new Error('offline'))
  await expect(alice.signOutAndWipe()).rejects.toBeInstanceOf(UnsyncedBackupError)
  expect(world.logouts).toEqual([])
  expect(world.backend.isOnline(alice.user.id)).toBe(true)
  expect(world.backend.keys.bundles.has(alice.user.id)).toBe(true)
  await alice.pipeline.sendText(world.addUser('bob'), 'after')
  expect(await alice.stores.outbox.count()).toBe(2)
  await alice.signOutAndWipe()
  expect((await uploaded()).map((r) => r.body)).toEqual(['a local message', 'after'])
})

test('forced sign-out wipes anyway', async () => {
  await alice.backup.enable(raw)
  await alice.stores.messages.add(message('one'))
  vi.spyOn(api.backup, 'upload').mockRejectedValue(new Error('offline'))
  await alice.signOutAndWipe({ force: true })
  expect(world.logouts).toEqual([alice.user.id])
  expect(await userDatabaseExists(alice.user.id)).toBe(false)
})

test('a send still awaiting its acknowledgement cannot write into an already flushed shutdown', async () => {
  await alice.backup.enable(raw)
  const bob = await world.start('bob')
  await world.settle()
  const started = gate()
  const blocked = gate()
  const hub = world.hubs.get(alice.user.id)!
  const send = hub.sendMessage.bind(hub)
  vi.spyOn(hub, 'sendMessage').mockImplementationOnce(async (...args) => {
    started.release()
    await blocked.wait
    return send(...args)
  })
  const sending = alice.pipeline.sendText(bob.user.id, 'in flight')
  await started.wait
  try {
    await expect(alice.signOutAndWipe()).rejects.toBeInstanceOf(UnsyncedBackupError)
  } finally {
    blocked.release()
    await sending.catch(() => {})
  }
  await world.settle()
  await alice.signOutAndWipe()
  expect((await uploaded()).map((r) => r.body)).toEqual(['in flight'])
})

test('a hung retireBundle cannot block logout or wipe', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const retire = vi.spyOn(api.keys, 'retireBundle').mockReturnValue(new Promise(() => {}))
  const done = alice.signOutAndWipe()
  await vi.waitUntil(() => retire.mock.calls.length > 0)
  await vi.advanceTimersByTimeAsync(5000)
  await done
  expect(world.logouts).toEqual([alice.user.id])
  expect(await userDatabaseExists(alice.user.id)).toBe(false)
  expect(vi.getTimerCount()).toBe(0)
})
