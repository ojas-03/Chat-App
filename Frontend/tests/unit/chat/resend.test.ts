import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { ApiError } from '@/core/api/http'
import type { ChatClient } from '@/core/chat/chatClient'
import { RecipientKeysChangedError } from '@/core/chat/pipeline'
import { parseEnvelope, serializeEnvelope } from '@/core/crypto/envelope'
import { NoBundleError } from '@/core/crypto/sessionManager'
import type { StoredMessage } from '@/core/storage/stores'
import { World } from '../fakes/fakeBackend'

let world: World
const DAY = 24 * 60 * 60 * 1000

beforeEach(() => {
  world = new World()
})

afterEach(async () => {
  await world.dispose()
  vi.restoreAllMocks()
})

async function pair() {
  const alice = await world.start('alice')
  const bob = await world.start('bob')
  await world.settle()
  return { alice, bob }
}

async function chat(client: ChatClient, partner: ChatClient) {
  return (await client.stores.messages.page(partner.user.id, undefined, 1000))
    .reverse()
    .filter((m) => m.kind !== 'system')
}

async function resend(from: ChatClient, to: ChatClient, resendOf: string) {
  return from.sessions.encrypt(to.user.id, { type: 'text', body: 'replacement', resendOf })
}

test('a message for an old identity becomes pending and is requested without decrypting', async () => {
  const { alice, bob } = await pair()
  const sent = await alice.pipeline.sendText(bob.user.id, 'then')
  await world.stop(alice)
  await bob.signOutAndWipe()
  world.clock += 90 * DAY
  const back = await world.start('bob')
  const decrypt = vi.spyOn(back.sessions, 'decrypt')
  const restart = vi.spyOn(back.sessions, 'restartSession')
  await world.settle()

  expect(await chat(back, alice)).toMatchObject([
    { kind: 'pending', serverId: sent.serverId, createdAt: sent.createdAt },
  ])
  expect(decrypt).not.toHaveBeenCalled()
  expect(restart).not.toHaveBeenCalled()
  expect(await world.backend.api(alice.user.id).resendRequests.list()).toMatchObject({
    toFulfil: [{ messageId: sent.serverId, requesterId: bob.user.id }],
  })
})

test('the sender fulfils a request and the receiver fills the row in place', async () => {
  const { alice, bob } = await pair()
  const text = await alice.pipeline.sendText(bob.user.id, 'then')
  const file = new Blob(['png'], { type: 'image/png' })
  const photo = await alice.pipeline.sendImage(bob.user.id, file, 'view')
  await world.settle()
  await bob.signOutAndWipe()
  const restart = vi.spyOn(alice.sessions, 'restartSession')
  const encrypt = vi.spyOn(alice.sessions, 'encrypt')
  world.clock += DAY
  const back = await world.start('bob')
  const added: StoredMessage[] = []
  const updated: StoredMessage[] = []
  back.on('messageAdded', (m) => added.push(m))
  back.on('messageUpdated', (m) => updated.push(m))
  await world.settle()
  expect(added.map((m) => m.kind)).toEqual(['pending', 'pending'])
  expect(updated.map((m) => m.localId)).toEqual(added.map((m) => m.localId))
  expect(await chat(back, alice)).toMatchObject([
    { kind: 'text', serverId: text.serverId, createdAt: text.createdAt, body: 'then' },
    {
      kind: 'image',
      serverId: photo.serverId,
      createdAt: photo.createdAt,
      body: 'view',
      imageUrl: photo.imageUrl,
    },
  ])
  expect(restart).toHaveBeenCalledExactlyOnceWith(bob.user.id)
  expect(encrypt.mock.calls.map(([, p]) => p)).toEqual([
    { type: 'text', body: 'then', sentAt: text.createdAt, resendOf: text.serverId },
    {
      type: 'text',
      body: 'view',
      sentAt: photo.createdAt,
      resendOf: photo.serverId,
      imageUrl: photo.imageUrl,
    },
  ])
  expect(await back.stores.resendQueue.count('requested')).toBe(0)
  expect(await world.backend.api(alice.user.id).resendRequests.list()).toEqual({
    toFulfil: [],
    unavailable: [],
  })
  expect(world.backend.messages).toHaveLength(4)
  const copies = world.backend.messages.slice(2)
  expect(copies.map((m) => parseEnvelope(m.text!).ro)).toEqual([text.serverId, photo.serverId])
  for (const m of copies) {
    expect(await back.stores.messages.isKnown(m.id)).toBe(true)
    expect(await alice.stores.messages.isKnown(m.id)).toBe(true)
    world.backend.deliver(m, 'now')
  }
  await back.sync()
  await world.settle()
  expect(await chat(back, alice)).toHaveLength(2)
  expect(await chat(alice, back)).toHaveLength(2)

  await alice.signOutAndWipe()
  const fresh = await world.start('alice')
  await world.settle()
  expect((await chat(fresh, back)).map((m) => m.serverId)).toEqual([text.serverId, photo.serverId])
  for (const m of copies) expect(await fresh.stores.messages.isKnown(m.id)).toBe(true)
})

test('live decrypt failure is repaired without waiting for either client to sync', async () => {
  const { alice, bob } = await pair()
  vi.spyOn(bob.sessions, 'decrypt').mockRejectedValueOnce(new Error('bad MAC'))
  const sent = await alice.pipeline.sendText(bob.user.id, 'repair')
  await world.settle()
  expect(world.backend.messages).toHaveLength(2)
  expect(await chat(bob, alice)).toMatchObject([
    { serverId: sent.serverId, kind: 'text', body: 'repair' },
  ])
  expect(await bob.stores.resendQueue.count('requested')).toBe(0)
})

test('an offline sender fulfils on start and an offline recipient consumes the answer on sync', async () => {
  const { alice, bob } = await pair()
  const sent = await alice.pipeline.sendText(bob.user.id, 'offline')
  await world.stop(alice)
  await bob.signOutAndWipe()
  const back = await world.start('bob')
  await world.stop(back)

  const sender = await world.start('alice')
  await world.settle()
  expect(world.backend.messages).toHaveLength(2)
  const receiver = await world.start('bob')
  await world.settle()
  expect(await chat(receiver, sender)).toMatchObject([
    { body: 'offline', serverId: sent.serverId, createdAt: sent.createdAt },
  ])
  expect(await receiver.stores.resendQueue.count('requested')).toBe(0)
})

test('an answer that beats the request acknowledgement does not resurrect a queue entry', async () => {
  const alice = await world.start('alice')
  const api = world.backend.api(world.addUser('bob'))
  const bob = await world.start('bob', { api })
  await world.settle()
  const post = api.resendRequests.request
  vi.spyOn(api.resendRequests, 'request').mockImplementationOnce(async (ids) => {
    await post(ids)
    await alice.idle()
    // Also wait for the receiver to commit the incoming answer before acknowledging POST.
    await bob.pipeline.receive(world.backend.messages.at(-1)!)
  })
  vi.spyOn(bob.sessions, 'decrypt').mockRejectedValueOnce(new Error('bad MAC'))
  await alice.pipeline.sendText(bob.user.id, 'fast')
  await world.settle()
  expect(await chat(bob, alice)).toMatchObject([{ kind: 'text', body: 'fast' }])
  expect(await bob.stores.resendQueue.count('requested')).toBe(0)
})

test('a second wipe requests only the original, not an old fulfilment', async () => {
  const { alice, bob } = await pair()
  const sent = await alice.pipeline.sendText(bob.user.id, 'twice')
  await world.settle()
  await bob.signOutAndWipe()
  const back = await world.start('bob')
  await world.settle()
  expect(world.backend.messages).toHaveLength(2)
  await world.stop(alice)
  await back.signOutAndWipe()
  const fresh = await world.start('bob')
  await world.settle()
  expect(await chat(fresh, alice)).toMatchObject([{ serverId: sent.serverId, kind: 'pending' }])
  expect(await fresh.stores.messages.isKnown(world.backend.messages[1]!.id)).toBe(true)
  expect(await fresh.stores.resendQueue.count('requested')).toBe(1)
})

test('ignores a resend whose original is already readable', async () => {
  const { alice, bob } = await pair()
  const sent = await alice.pipeline.sendText(bob.user.id, 'untouched')
  await world.settle()
  const copy = world.backend.post(
    alice.user.id,
    bob.user.id,
    await resend(alice, bob, sent.serverId!),
  )
  await world.settle()
  expect(await chat(bob, alice)).toMatchObject([{ body: 'untouched' }])
  expect(await bob.stores.messages.isKnown(copy.id)).toBe(true)
  expect(await chat(alice, bob)).toHaveLength(1)
})

test('a restore while an answer is in flight keeps the restored body and frees the slot', async () => {
  const { alice, bob } = await pair()
  const old = world.backend.store(alice.user.id, bob.user.id, 'unreadable', null)
  const answer = await resend(alice, bob, old.id)
  await world.stop(alice)
  await bob.sync()
  await world.settle()
  const original = (await bob.stores.messages.getByServerId(old.id))!
  await bob.stores.messages.update(original.localId, { kind: 'text', body: 'restored' })
  world.backend.post(alice.user.id, bob.user.id, answer)
  await world.settle()
  expect(await chat(bob, alice)).toMatchObject([{ body: 'restored' }])
  expect(await bob.stores.resendQueue.count('requested')).toBe(0)
})

test('ignores a resend from someone other than the original sender', async () => {
  const { alice, bob } = await pair()
  const carol = world.addUser('carol')
  const old = world.backend.post(carol, bob.user.id, 'unreadable')
  await world.settle()
  const copy = world.backend.post(alice.user.id, bob.user.id, await resend(alice, bob, old.id))
  await world.settle()
  expect(await bob.stores.messages.getByServerId(old.id)).toMatchObject({ kind: 'pending' })
  expect(await chat(bob, alice)).toEqual([])
  expect(await bob.stores.messages.isKnown(copy.id)).toBe(true)
  expect(await bob.stores.resendQueue.count('requested')).toBe(1)
})

test('rejects mismatched, missing or corrupt resend metadata without creating a new request', async () => {
  const { alice, bob } = await pair()
  const old = world.backend.store(alice.user.id, bob.user.id, 'unreadable', null)
  await bob.pipeline.receive(old)
  for (const ro of ['another-id', undefined, 7]) {
    const env = parseEnvelope(await resend(alice, bob, old.id))
    const copy = world.backend.store(
      alice.user.id,
      bob.user.id,
      JSON.stringify({ ...env, ro }),
      null,
    )
    await bob.pipeline.receive(copy)
    expect(await bob.stores.messages.isKnown(copy.id)).toBe(true)
  }
  const text = await alice.sessions.encrypt(bob.user.id, { type: 'text', body: 'not a resend' })
  const forged = serializeEnvelope({ ...parseEnvelope(text), ro: old.id })
  const damaged = serializeEnvelope({ ...parseEnvelope(await resend(alice, bob, old.id)), c: '!' })
  for (const envelope of [forged, damaged]) {
    const copy = world.backend.store(alice.user.id, bob.user.id, envelope, null)
    await bob.pipeline.receive(copy)
    expect(await bob.stores.messages.isKnown(copy.id)).toBe(true)
  }
  expect(await chat(bob, alice)).toMatchObject([{ serverId: old.id, kind: 'pending' }])
  expect(await bob.stores.resendQueue.count('queued')).toBe(1)
})

test('the fill, queue removal, known id and ratchet commit together or sync retries', async () => {
  const { alice, bob } = await pair()
  const old = world.backend.store(alice.user.id, bob.user.id, 'unreadable', null)
  await bob.pipeline.receive(old)
  const envelope = await resend(alice, bob, old.id)
  const copy = world.backend.store(alice.user.id, bob.user.id, envelope, null)
  const commit = vi.spyOn(bob.stores, 'commit').mockRejectedValueOnce(new Error('disk full'))
  await expect(bob.pipeline.receive(copy)).rejects.toThrow('disk full')
  expect(await bob.stores.messages.isKnown(copy.id)).toBe(false)
  expect(await bob.stores.resendQueue.count('queued')).toBe(1)
  expect(await chat(bob, alice)).toMatchObject([{ kind: 'pending' }])
  await bob.sync()
  await world.settle()
  expect(await chat(bob, alice)).toMatchObject([{ serverId: old.id, body: 'replacement' }])
  expect(await bob.stores.messages.isKnown(copy.id)).toBe(true)
  expect(await bob.stores.resendQueue.count('queued')).toBe(0)
  expect(commit.mock.calls[1]![0].map((w) => w.table)).toEqual(
    expect.arrayContaining(['sessions', 'messages', 'knownIds', 'resendQueue']),
  )
})

test('a request the sender cannot fulfil ends as lost', async () => {
  const { alice, bob } = await pair()
  const sent = await alice.pipeline.sendText(bob.user.id, 'no copies left')
  await world.settle()
  await alice.signOutAndWipe()
  await bob.signOutAndWipe()
  const back = await world.start('bob')
  await world.settle()
  const fresh = await world.start('alice')
  await world.settle()
  await back.sync()
  await world.settle()
  expect(await chat(back, fresh)).toMatchObject([{ kind: 'lost', serverId: sent.serverId }])
  expect(await back.stores.resendQueue.count('requested')).toBe(0)
  expect((await world.backend.api(back.user.id).resendRequests.list()).unavailable).toEqual([])
})

test('an expired request ends as lost and a late valid answer still fills it', async () => {
  const { alice, bob } = await pair()
  const old = world.backend.store(alice.user.id, bob.user.id, 'unreadable', null)
  const answer = await resend(alice, bob, old.id)
  await world.stop(alice)
  await bob.sync()
  await world.settle()
  world.clock += 31 * DAY
  await bob.sync()
  await world.settle()
  expect(await chat(bob, alice)).toMatchObject([{ kind: 'lost' }])
  expect(await bob.stores.resendQueue.count('requested')).toBe(0)
  world.backend.post(alice.user.id, bob.user.id, answer)
  await world.settle()
  expect(await chat(bob, alice)).toMatchObject([{ serverId: old.id, body: 'replacement' }])
})

test('keeps at most 500 open requests and pumps oldest first as answers free slots', async () => {
  const alice = world.addUser('alice')
  const bob = world.addUser('bob')
  // Control the answers by hand so we can count exactly how many requests are open.
  const senderApi = world.backend.api(alice)
  vi.spyOn(senderApi.resendRequests, 'list').mockResolvedValue({ toFulfil: [], unavailable: [] })
  const client = await world.start('alice', { api: senderApi })
  await world.settle()
  // IDs are deliberately in the opposite order to creation time.
  const ids = Array.from(
    { length: 600 },
    (_, i) => world.backend.store(alice, bob, 'bad', null, world.clock - i).id,
  ).reverse()
  const api = world.backend.api(bob)
  const back = await world.start('bob', { api })
  const post = vi.spyOn(api.resendRequests, 'request')
  await world.settle()
  const queue = back.stores.resendQueue
  expect(await queue.count('requested')).toBe(500)
  expect(await queue.count('queued')).toBe(100)
  expect(post.mock.calls.map(([batch]) => batch.length)).toEqual([100, 100, 100, 100, 100])
  expect(post.mock.calls.flatMap(([batch]) => batch)).toEqual(ids.slice(0, 500))

  const sender = world.backend.api(alice).resendRequests
  for (const id of ids.slice(0, 100)) await sender.unavailable(id)
  await back.sync()
  await world.settle()
  expect(post.mock.calls[5]![0]).toEqual(ids.slice(500))
  expect(await queue.count('requested')).toBe(500)
  expect(await queue.count('queued')).toBe(0)

  const latest = world.backend.post(alice, bob, 'also bad')
  await world.settle()
  expect(await queue.count('queued')).toBe(1)
  const answer = await resend(client, back, ids[100]!)
  await sender.delete(ids[100]!)
  world.backend.post(alice, bob, answer)
  await world.settle()
  expect(post.mock.calls[6]![0]).toEqual([latest.id])
  expect(await queue.count('queued')).toBe(0)
  expect(await queue.count('requested')).toBe(500)
}, 30_000)

test.each(['too-many-resend-requests', undefined])(
  'a POST conflict (%s) leaves the batch queued for the next trigger',
  async (type) => {
    const alice = world.addUser('alice')
    const api = world.backend.api(world.addUser('bob'))
    const bob = await world.start('bob', { api })
    await world.settle()
    const conflict = new ApiError(409, 'Conflict')
    conflict.type = type
    const post = vi.spyOn(api.resendRequests, 'request').mockRejectedValueOnce(conflict)
    world.backend.post(alice, bob.user.id, 'bad')
    await world.settle()
    expect(post).toHaveBeenCalledOnce()
    expect(await bob.stores.resendQueue.count('queued')).toBe(1)
    await bob.sync()
    await world.settle()
    expect(post).toHaveBeenCalledTimes(2)
    expect(await bob.stores.resendQueue.count('requested')).toBe(1)
  },
)

test('only resends own sent originals to their actual recipient', async () => {
  const api = world.backend.api(world.addUser('alice'))
  const alice = await world.start('alice', { api })
  const bob = await world.start('bob')
  const carol = await world.start('carol')
  const incoming = await bob.pipeline.sendText(alice.user.id, 'received')
  const outgoing = await alice.pipeline.sendText(bob.user.id, 'private')
  await world.settle()
  vi.spyOn(api.resendRequests, 'list').mockResolvedValueOnce({
    toFulfil: [
      { messageId: incoming.serverId!, requesterId: bob.user.id },
      { messageId: outgoing.serverId!, requesterId: carol.user.id },
    ],
    unavailable: [],
  })
  const encrypt = vi.spyOn(alice.sessions, 'encrypt')
  world.hubs.get(alice.user.id)!.emit('resendRequested')
  await world.settle()
  expect(encrypt).not.toHaveBeenCalled()
  expect(world.backend.messages).toHaveLength(2)
  expect(await chat(carol, alice)).toEqual([])
})

test('overlapping sync and hub triggers coalesce; a gate rejection waits for another run', async () => {
  const api = world.backend.api(world.addUser('alice'))
  const alice = await world.start('alice', { api })
  const bob = await world.start('bob')
  const sent = await alice.pipeline.sendText(bob.user.id, 'original')
  await world.settle()
  const hub = world.hubs.get(alice.user.id)!
  vi.spyOn(hub, 'sendMessage').mockRejectedValueOnce(new Error('recipient-keys-changed: retry'))
  await world.backend.api(bob.user.id).resendRequests.request([sent.serverId!])
  await world.settle()
  expect((await api.resendRequests.list()).toFulfil).toHaveLength(1)
  expect(await alice.stores.messages.waiting()).toEqual([])

  const real = api.resendRequests.list
  let release!: () => void
  const gate = new Promise<void>((r) => (release = r))
  const get = vi.spyOn(api.resendRequests, 'list').mockImplementationOnce(async () => {
    const result = await real()
    await gate
    return result
  })
  hub.emit('resendRequested')
  await alice.sync() // sync must not block on the held GET
  for (let i = 0; i < 5; i++) hub.emit('resendRequested')
  const beforeRelease = get.mock.calls.length
  release()
  await world.settle()
  expect(beforeRelease).toBe(1)
  expect(get).toHaveBeenCalledTimes(2)
  expect(world.backend.messages).toHaveLength(2)
  expect(await chat(bob, alice)).toHaveLength(1)
})

test('a full page with one blocked requester still drains later requests', async () => {
  const api = world.backend.api(world.addUser('alice'))
  const alice = await world.start('alice', { api })
  await world.settle()
  const blocked = { messageId: 'blocked', requesterId: 'offline' }
  const ready = Array.from({ length: 500 }, (_, i) => ({
    messageId: `ready-${i}`,
    requesterId: 'online',
  }))
  const pending = new Map([blocked, ...ready].map((r) => [r.messageId, r]))
  const get = vi.spyOn(api.resendRequests, 'list').mockImplementation(async () => ({
    toFulfil: [...pending.values()].slice(0, 500),
    unavailable: [],
  }))
  vi.spyOn(api.resendRequests, 'delete').mockImplementation(async (id) => {
    pending.delete(id)
  })
  const send = vi.spyOn(alice.pipeline, 'resendOriginal').mockImplementation(async (id) => {
    if (id === blocked.messageId) throw new NoBundleError()
    return true
  })

  world.hubs.get(alice.user.id)!.emit('resendRequested')
  await world.settle()
  expect([...pending.values()]).toEqual([blocked])
  expect(get).toHaveBeenCalledTimes(2)
  expect(send).toHaveBeenCalledTimes(501)
  expect(send).toHaveBeenLastCalledWith('ready-499', 'online', false)
})

test('a full unavailable page drains despite blocked answers, then stops without progress', async () => {
  const api = world.backend.api(world.addUser('alice'))
  const alice = await world.start('alice', { api })
  await world.settle()
  const pending = world.backend.store(world.addUser('bob'), alice.user.id, 'bad', null)
  await alice.pipeline.receive(pending)
  const post = vi
    .spyOn(api.resendRequests, 'request')
    .mockRejectedValue(new ApiError(409, 'Conflict'))
  const toFulfil = Array.from({ length: 500 }, (_, i) => ({
    messageId: `blocked-${i}`,
    requesterId: 'offline',
  }))
  const unavailable = Array.from({ length: 501 }, (_, i) => `lost-${i}`)
  const get = vi
    .spyOn(api.resendRequests, 'list')
    .mockResolvedValueOnce({ toFulfil, unavailable: unavailable.slice(0, 500) })
    .mockResolvedValueOnce({ toFulfil, unavailable: unavailable.slice(500) })
  vi.spyOn(api.resendRequests, 'delete').mockResolvedValue(undefined)
  const lost = vi.spyOn(alice.pipeline, 'markLost').mockResolvedValue(undefined)
  vi.spyOn(alice.stores.resendQueue, 'delete').mockResolvedValue(undefined)
  vi.spyOn(alice.pipeline, 'resendOriginal').mockRejectedValue(new RecipientKeysChangedError())

  world.hubs.get(alice.user.id)!.emit('resendRequested')
  await world.settle()
  expect(lost).toHaveBeenCalledTimes(501)
  expect(get).toHaveBeenCalledTimes(2)
  expect(post).toHaveBeenCalledOnce() // fetching another page isn't a new pump trigger
})

test('a failed GET waits for the next pump, including a live receive', async () => {
  const api = world.backend.api(world.addUser('alice'))
  const alice = await world.start('alice', { api })
  await world.settle()
  const get = vi
    .spyOn(api.resendRequests, 'list')
    .mockRejectedValueOnce(new ApiError(503, 'Offline'))
  world.hubs.get(alice.user.id)!.emit('resendRequested')
  await world.settle()
  expect(get).toHaveBeenCalledOnce()

  world.backend.post(world.addUser('bob'), alice.user.id, 'unreadable')
  await world.settle()
  expect(get).toHaveBeenCalledTimes(2)
  expect(await alice.stores.resendQueue.count('requested')).toBe(1)
})

test('deleted messages in the oldest batch become lost without blocking later batches', async () => {
  const alice = world.addUser('alice')
  const api = world.backend.api(world.addUser('bob'))
  const bob = await world.start('bob', { api })
  await world.settle()
  const rows = Array.from({ length: 102 }, () =>
    world.backend.store(alice, bob.user.id, 'unreadable', null),
  )
  // Pushes that are no longer on the server by the time the queue is pumped.
  const deleted = ['deleted-1', 'deleted-2']
  for (const [i, id] of deleted.entries()) {
    await bob.pipeline.receive({ ...rows[i * 50]!, id })
  }
  const post = vi.spyOn(api.resendRequests, 'request')
  await bob.sync()
  await world.settle()
  expect(post.mock.calls[0]![0]).toHaveLength(100)
  for (const id of deleted) {
    expect(post).toHaveBeenCalledWith([id])
    expect(await bob.stores.messages.getByServerId(id)).toMatchObject({ kind: 'lost' })
  }
  const requests = await world.backend.api(alice).resendRequests.list()
  expect(requests.toFulfil.map((r) => r.messageId)).toEqual(rows.map((m) => m.id))
  expect(await bob.stores.resendQueue.count('queued')).toBe(0)
  expect(await bob.stores.resendQueue.count('requested')).toBe(102)
})

test.each([409, 503])('a %i during isolation leaves unposted ids queued', async (status) => {
  const alice = world.addUser('alice')
  const api = world.backend.api(world.addUser('bob'))
  const bob = await world.start('bob', { api })
  await world.settle()
  const dto = world.backend.store(alice, bob.user.id, 'unreadable', null)
  await bob.pipeline.receive({ ...dto, id: 'deleted', createdAt: new Date(0).toISOString() })
  const request = api.resendRequests.request
  const post = vi
    .spyOn(api.resendRequests, 'request')
    .mockImplementationOnce(request)
    .mockRejectedValueOnce(new ApiError(status, 'Try again'))
  await bob.sync()
  await world.settle()
  expect(post).toHaveBeenCalledTimes(2)
  expect(await bob.stores.resendQueue.count('queued')).toBe(2)
  expect(await bob.stores.messages.getByServerId('deleted')).toMatchObject({ kind: 'pending' })

  await bob.sync()
  await world.settle()
  expect(await bob.stores.messages.getByServerId('deleted')).toMatchObject({ kind: 'lost' })
  expect(await bob.stores.resendQueue.count('queued')).toBe(0)
  expect(await bob.stores.resendQueue.count('requested')).toBe(1)
})

test('a damaged fulfilment requeues the original after the sender deleted the request', async () => {
  const { alice, bob } = await pair()
  const original = world.backend.store(alice.user.id, bob.user.id, 'unreadable', null)
  const answer = parseEnvelope(await resend(alice, bob, original.id))
  await world.stop(alice)
  await bob.sync()
  await world.settle()
  const api = world.backend.api(alice.user.id).resendRequests
  await api.delete(original.id)
  world.backend.post(alice.user.id, bob.user.id, serializeEnvelope({ ...answer, c: '!' }))
  await world.settle()
  expect((await api.list()).toFulfil).toEqual([
    { messageId: original.id, requesterId: bob.user.id },
  ])
  expect(await chat(bob, alice)).toMatchObject([{ serverId: original.id, kind: 'pending' }])
})
