import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { ApiError } from '@/core/api/http'
import { World } from '../fakes/fakeBackend'

let world: World

beforeEach(() => {
  world = new World()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
})

afterEach(async () => {
  vi.useRealTimers()
  await world.dispose()
  vi.restoreAllMocks()
})

test('a first conversation retries without a bundle push, backing off to one minute', async () => {
  const api = world.backend.api(world.addUser('alice'))
  const alice = await world.start('alice', { api })
  const bob = await world.start('bob')
  await alice.idle()
  await bob.idle()
  await bob.signOutAndWipe()
  const get = vi.spyOn(api.resendRequests, 'list')
  const waiting = await alice.pipeline.sendText(bob.user.id, 'first hello')
  expect(waiting.status).toBe('waiting')
  const fetches = () => world.backend.keys.fetches.filter((f) => f.target === bob.user.id)
  for (const [index, ms] of [5000, 10000, 20000, 40000, 60000].entries()) {
    await vi.advanceTimersByTimeAsync(ms - 1)
    await alice.idle()
    expect(fetches()).toHaveLength(index + 1)
    await vi.advanceTimersByTimeAsync(1)
    await alice.idle()
    expect(fetches()).toHaveLength(index + 2)
  }

  const back = await world.start('bob')
  await back.idle()
  await alice.idle()
  expect(world.backend.messages).toHaveLength(0) // no conversation partner for BundlePublished
  await vi.advanceTimersByTimeAsync(60000)
  await alice.idle()
  await back.idle()
  const row = await alice.stores.messages.get(waiting.localId)
  expect(row?.status).toBe('sent')
  expect(await back.stores.messages.getByServerId(row!.serverId!)).toMatchObject({
    body: 'first hello',
    createdAt: waiting.createdAt,
  })
  expect(get).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(0)
})

test('an unavailable reply silently frees a slot for the 501st request', async () => {
  const alice = world.addUser('alice')
  const bob = world.addUser('bob')
  const ids = Array.from(
    { length: 501 },
    (_, i) => world.backend.store(alice, bob, 'bad', null, world.clock + i).id,
  )
  const client = await world.start('bob')
  await client.idle()
  const queue = client.stores.resendQueue
  expect(await queue.count('requested')).toBe(500)
  expect(await queue.count('queued')).toBe(1)
  const sender = world.backend.api(alice).resendRequests
  await sender.unavailable(ids[0]!)
  await vi.advanceTimersByTimeAsync(5000)
  await client.idle()
  expect(await client.stores.messages.getByServerId(ids[0]!)).toMatchObject({ kind: 'lost' })
  expect(await queue.count('requested')).toBe(500)
  expect(await queue.count('queued')).toBe(0)
  expect((await sender.list()).toFulfil.map((r) => r.messageId)).toContain(ids[500])
}, 30_000)

test('retries transient POST and GET failures, then stops polling after expiry', async () => {
  const api = world.backend.api(world.addUser('bob'))
  const bob = await world.start('bob', { api })
  await bob.idle()
  const post = vi
    .spyOn(api.resendRequests, 'request')
    .mockRejectedValueOnce(new ApiError(503, 'busy'))
  const dto = world.backend.post(world.addUser('alice'), bob.user.id, 'bad')
  await bob.idle()
  expect(await bob.stores.resendQueue.count('queued')).toBe(1)
  await vi.advanceTimersByTimeAsync(5000)
  await bob.idle()
  expect(post).toHaveBeenCalledTimes(2)
  expect(await bob.stores.resendQueue.count('requested')).toBe(1)
  world.clock += 31 * 86_400_000
  const get = vi.spyOn(api.resendRequests, 'list').mockRejectedValueOnce(new ApiError(503, 'busy'))
  await vi.advanceTimersByTimeAsync(10000)
  await bob.idle()
  expect(get).toHaveBeenCalledOnce()
  await vi.advanceTimersByTimeAsync(20000)
  await bob.idle()
  expect(await bob.stores.messages.getByServerId(dto.id)).toMatchObject({ kind: 'lost' })
  expect(await bob.stores.resendQueue.count('requested')).toBe(0)
  await vi.advanceTimersByTimeAsync(180000)
  await bob.idle()
  expect(get).toHaveBeenCalledTimes(2)
  expect(vi.getTimerCount()).toBe(0)
})

test('a blocked sender answers later even without another push or sync', async () => {
  const alice = await world.start('alice')
  const bob = await world.start('bob')
  await alice.idle()
  await bob.idle()
  const sent = await alice.pipeline.sendText(bob.user.id, 'original')
  await bob.idle()
  const hub = world.hubs.get(alice.user.id)!
  vi.spyOn(hub, 'sendMessage').mockRejectedValueOnce(new Error('recipient-keys-changed: retry'))
  await world.backend.api(bob.user.id).resendRequests.request([sent.serverId!])
  await alice.idle()
  const sender = world.backend.api(alice.user.id).resendRequests
  expect((await sender.list()).toFulfil).toHaveLength(1)
  await vi.advanceTimersByTimeAsync(5000)
  await alice.idle()
  await bob.idle()
  expect((await sender.list()).toFulfil).toEqual([])
  expect(world.backend.messages).toHaveLength(2)
  expect(vi.getTimerCount()).toBe(0)
})

test('restore and reconnect gate delivery, and stop cancels the next retry', async () => {
  let release!: () => void
  const historyGate = new Promise<void>((resolve) => (release = resolve))
  const api = world.backend.api(world.addUser('bob'))
  const bob = await world.start('bob', { historyGate, api })
  await bob.idle()
  const get = vi.spyOn(api.resendRequests, 'list')
  const alice = world.addUser('alice')
  world.backend.post(alice, bob.user.id, 'bad')
  await bob.pipeline.sendText(alice, 'waiting')
  await bob.idle()
  const retry = vi.spyOn(bob.pipeline, 'retryWaiting')
  const hub = world.hubs.get(bob.user.id)!
  hub.emit('bundlePublished', alice)
  await vi.advanceTimersByTimeAsync(60000)
  await bob.idle()
  expect(retry).not.toHaveBeenCalled()
  expect(get).not.toHaveBeenCalled()
  release()
  await historyGate
  await bob.idle()
  expect(get).toHaveBeenCalledOnce()
  hub.emit('reconnecting')
  await vi.advanceTimersByTimeAsync(60000)
  await bob.idle()
  expect(get).toHaveBeenCalledOnce()
  expect(retry).toHaveBeenCalledOnce()
  hub.emit('reconnected')
  await bob.idle()
  await vi.advanceTimersByTimeAsync(5000)
  await bob.idle()
  expect(get).toHaveBeenCalledTimes(3)
  expect(retry).toHaveBeenCalledTimes(3)
  await bob.stop()
  expect(vi.getTimerCount()).toBe(0)
})

test('stopping during a retry POST does not mark rows requested or schedule more work', async () => {
  const api = world.backend.api(world.addUser('bob'))
  const bob = await world.start('bob', { api })
  await bob.idle()
  let release!: () => void
  const blocked = new Promise<void>((resolve) => (release = resolve))
  const post = vi
    .spyOn(api.resendRequests, 'request')
    .mockRejectedValueOnce(new ApiError(503, 'busy'))
    .mockReturnValueOnce(blocked)
  const mark = vi.spyOn(bob.stores.resendQueue, 'markRequested')
  world.backend.post(world.addUser('alice'), bob.user.id, 'bad')
  await bob.idle()
  await vi.advanceTimersByTimeAsync(5000)
  try {
    await vi.waitUntil(() => post.mock.calls.length === 2)
    await vi.advanceTimersByTimeAsync(60000)
    expect(post).toHaveBeenCalledTimes(2)
  } finally {
    const stopping = bob.stop()
    release()
    await stopping
  }
  expect(mark).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(0)
})

test('a REST image acknowledgement still settles a waiting send during hub reconnect', async () => {
  const api = world.backend.api(world.addUser('alice'))
  const alice = await world.start('alice', { api })
  await alice.idle()
  const id = world.addUser('bob')
  const image = new Blob(['image'], { type: 'image/png' })
  const waiting = await alice.pipeline.sendImage(id, image, 'caption')
  expect(waiting.status).toBe('waiting')
  const bob = await world.start('bob')
  await bob.idle()
  // REST still succeeds while SignalR is down, so there is no echo to settle the row.
  vi.spyOn(api.messages, 'send').mockImplementationOnce(async (receiver, message) => {
    world.hubs.get(alice.user.id)!.emit('reconnecting')
    return world.backend.store(alice.user.id, receiver, message.text!, message.imageUrl!, world.clock)
  })
  await alice.pipeline.retryWaiting(id)
  expect(await alice.stores.messages.get(waiting.localId)).toMatchObject({
    status: 'sent',
    serverId: world.backend.messages[0]!.id,
  })
})

test('a waiting retry fetching a bundle when stopped cannot commit or send', async () => {
  const api = world.backend.api(world.addUser('alice'))
  const alice = await world.start('alice', { api })
  await alice.idle()
  const id = world.addUser('bob')
  await alice.pipeline.sendText(id, 'waiting')
  const bob = await world.start('bob')
  await bob.idle()
  let release!: () => void
  const blocked = new Promise<void>((resolve) => (release = resolve))
  const fetch = api.keys.fetchBundle
  let fetching = false
  vi.spyOn(api.keys, 'fetchBundle').mockImplementation(async (target) => {
    if (target === id) {
      fetching = true
      await blocked
    }
    return fetch(target)
  })
  await vi.advanceTimersByTimeAsync(5000)
  await vi.waitUntil(() => fetching)
  const commit = vi.spyOn(alice.stores, 'commit')
  const stop = alice.stop()
  release()
  await stop
  expect(commit).not.toHaveBeenCalled()
  expect(world.backend.messages).toHaveLength(0)
  expect(vi.getTimerCount()).toBe(0)
})

test('a timed waiting retry cannot reset the session under a live resend answer', async () => {
  const alice = await world.start('alice')
  const bob = await world.start('bob')
  await alice.idle()
  await bob.idle()
  const original = await alice.pipeline.sendText(bob.user.id, 'original')
  await bob.idle()
  const hub = world.hubs.get(alice.user.id)!
  const send = hub.sendMessage.bind(hub)
  const transmit = vi
    .spyOn(hub, 'sendMessage')
    .mockRejectedValueOnce(new Error('recipient-keys-changed: retry'))
  const waiting = await alice.pipeline.sendText(bob.user.id, 'waiting')
  expect(waiting.status).toBe('waiting')

  let release!: () => void
  const blocked = new Promise<void>((resolve) => (release = resolve))
  transmit.mockImplementationOnce(async (...args) => {
    await blocked
    return send(...args)
  })
  const restart = vi.spyOn(alice.sessions, 'restartSession')
  const retry = vi.spyOn(alice.pipeline, 'retryWaiting')
  await world.backend.api(bob.user.id).resendRequests.request([original.serverId!])
  try {
    await vi.waitUntil(() => transmit.mock.calls.length === 2)
    await vi.advanceTimersByTimeAsync(5000)
    await vi.waitUntil(() => retry.mock.calls.length === 1)
    await alice.stores.messages.waiting(bob.user.id)
    expect(restart).toHaveBeenCalledOnce()
  } finally {
    release()
  }
  await alice.idle()
  await bob.idle()
  expect(await alice.stores.messages.waiting()).toEqual([])
  expect(world.backend.messages).toHaveLength(3)
})
