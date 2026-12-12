import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { ChatClient } from '@/core/chat/chatClient'
import { SessionSuspendedError } from '@/core/api/auth'
import type { ConversationDto } from '@/core/api/types'
import { ClientStoppedError, MessagePipeline } from '@/core/chat/pipeline'
import { syncAll } from '@/core/chat/sync'
import { SessionManager } from '@/core/crypto/sessionManager'
import type { StoredMessage } from '@/core/storage/stores'
import { World } from '../fakes/fakeBackend'

const MINUTE = 60 * 1000

let world: World

beforeEach(() => {
  world = new World()
})

afterEach(async () => {
  world.backend.failHubStarts = 0
  await world.dispose()
  vi.restoreAllMocks()
})

async function chat(client: ChatClient, partnerId: string): Promise<StoredMessage[]> {
  return (await client.stores.messages.page(partnerId, undefined, 1000)).reverse()
}

async function send(from: ChatClient, to: string, bodies: string[]): Promise<StoredMessage[]> {
  const out: StoredMessage[] = []
  for (const body of bodies) {
    world.clock += 1000
    out.push(await from.pipeline.sendText(to, body))
  }
  await world.settle()
  return out
}

const range = (n: number, prefix: string) => Array.from({ length: n }, (_, i) => `${prefix}${i}`)

test('sync after 120 offline messages decrypts all, oldest first', async () => {
  const alice = await world.start('alice')
  const bob = await world.start('bob')
  const bobId = bob.user.id
  await world.stop(bob)
  const sent = await send(alice, bobId, range(120, 'm'))

  const decrypt = vi.spyOn(SessionManager.prototype, 'decrypt')
  const back = await world.start('bob')
  await world.settle()

  expect(decrypt.mock.calls.map((c) => c[1])).toEqual(sent.map((m) => m.envelope))
  const atBob = await chat(back, alice.user.id)
  expect(atBob.map((m) => m.body)).toEqual(range(120, 'm'))
  expect(atBob.every((m) => m.kind === 'text' && m.status === 'received')).toBe(true)
  expect(world.backend.messageLists.filter((l) => l.userId === bobId)).toHaveLength(3)
  expect(await back.stores.sync.get(alice.user.id)).toBe(world.backend.messages.at(-1)!.createdAt)
})

const listsBy = (userId: string) =>
  world.backend.messageLists.filter((l) => l.userId === userId).length

/** Resolves when `client` stores a message with this body. */
const stored = (client: ChatClient, body: string) =>
  new Promise<void>((resolve) => {
    const off = client.on('messageAdded', (m) => {
      if (m.body !== body) return
      off()
      resolve()
    })
  })

/** Holds every client's conversation list (so its sync) until the returned function is called. */
function holdSync(): () => void {
  let release!: () => void
  world.backend.conversationsGate = new Promise<void>((r) => (release = r))
  return () => {
    world.backend.conversationsGate = null
    release()
  }
}

test('sync stops at the conversation marker', async () => {
  const alice = await world.start('alice')
  const bob = await world.start('bob')
  const bobId = bob.user.id
  await send(alice, bobId, range(60, 'live'))
  await bob.sync() // sets the marker
  await world.stop(bob)
  await send(alice, bobId, range(3, 'away'))

  const receive = vi.spyOn(MessagePipeline.prototype, 'receive')
  const lists = listsBy(bobId)
  const back = await world.start('bob')
  await world.settle()

  // The newest page reaches past the marker, so the older page is never fetched.
  expect(listsBy(bobId) - lists).toBe(1)
  expect(receive.mock.calls.map((c) => c[0].text)).toEqual(
    world.backend.messages.slice(-3).map((m) => m.text),
  )
  expect((await chat(back, alice.user.id)).map((m) => m.body)).toEqual([
    ...range(60, 'live'),
    ...range(3, 'away'),
  ])
})

test('a second sync with nothing new does not page past the marker', async () => {
  const alice = await world.start('alice')
  const bob = await world.start('bob')
  const bobId = bob.user.id
  await send(alice, bobId, range(60, 'live'))

  let lists = listsBy(bobId)
  await bob.sync()
  expect(listsBy(bobId) - lists).toBe(2) // no marker yet: down to the cutoff

  lists = listsBy(bobId)
  await bob.sync()
  expect(listsBy(bobId) - lists).toBe(0)

  // One message that was never pushed: a single page reaches the marker.
  world.clock += 1000
  const envelope = await alice.sessions.encrypt(bobId, { type: 'text', body: 'missed' })
  world.backend.store(alice.user.id, bobId, envelope, null)
  lists = listsBy(bobId)
  await bob.sync()
  expect(listsBy(bobId) - lists).toBe(1)
  expect((await chat(bob, alice.user.id)).at(-1)!.body).toBe('missed')
})

test.each(['live message from the partner', 'reply sent by this device'])(
  'offline messages are not lost when a %s is stored before sync reaches the chat',
  async (kind) => {
    const alice = await world.start('alice')
    const bob = await world.start('bob')
    const aliceId = alice.user.id
    const bobId = bob.user.id
    await send(alice, bobId, ['early'])
    await bob.sync() // a marker below the offline messages
    await world.stop(bob)
    await send(alice, bobId, range(3, 'away'))

    const release = holdSync()
    const back = await world.start('bob')
    const reply = kind === 'reply sent by this device'
    const newest = reply ? 'reply' : 'now'
    const arrived = stored(back, newest)
    world.clock += 1000
    if (reply) await back.pipeline.sendText(aliceId, newest)
    else await alice.pipeline.sendText(bobId, newest)
    await arrived
    // Stored with its server id while the sync is still held.
    expect((await chat(back, aliceId)).map((m) => [m.body, m.serverId !== undefined])).toEqual([
      ['early', true],
      [newest, true],
    ])
    release()
    await world.settle()

    const atBob = await chat(back, aliceId)
    expect(atBob.map((m) => m.body)).toEqual(['early', ...range(3, 'away'), newest])
    expect(atBob.every((m) => m.kind === 'text')).toBe(true)
  },
)

test('with no marker, sync pages down to the cutoff past an already known newer message', async () => {
  const alice = await world.start('alice')
  const bob = await world.start('bob')
  const bobId = bob.user.id
  await world.stop(bob)
  await send(alice, bobId, range(60, 'away'))

  const release = holdSync()
  const back = await world.start('bob')
  const arrived = stored(back, 'now')
  world.clock += 1000
  await alice.pipeline.sendText(bobId, 'now')
  await arrived
  const lists = listsBy(bobId)
  release()
  await world.settle()

  expect(listsBy(bobId) - lists).toBe(2)
  expect((await chat(back, alice.user.id)).map((m) => m.body)).toEqual([
    ...range(60, 'away'),
    'now',
  ])
})

test('messages older than key creation minus 5 minutes are skipped', async () => {
  const t0 = world.clock
  const alice = await world.start('alice')
  const bobId = world.addUser('bob')
  const cutoff = t0 + 10 * MINUTE - 5 * MINUTE
  world.backend.post(alice.user.id, bobId, 'ancient', null, t0)
  world.backend.post(alice.user.id, bobId, 'just too old', null, cutoff - 1)
  const kept = world.backend.post(alice.user.id, bobId, 'in the window', null, cutoff)

  world.clock = t0 + 10 * MINUTE
  const bob = await world.start('bob')
  await world.settle()

  expect((await chat(bob, alice.user.id)).map((m) => [m.serverId, m.kind])).toEqual([
    [kept.id, 'undecryptable'],
  ])
  const late = world.backend.post(alice.user.id, bobId, 'old but pushed live', null, cutoff - 1)
  await world.settle()
  expect(await bob.pipeline.receive(late)).toBeNull()
  expect(await chat(bob, alice.user.id)).toHaveLength(1)
})

test('one failing conversation in sync does not block the others', async () => {
  const alice = await world.start('alice')
  const carol = await world.start('carol')
  const bob = await world.start('bob')
  const bobId = bob.user.id
  await world.stop(bob)
  await send(alice, bobId, ['from alice'])
  await send(carol, bobId, ['from carol']) // newest, so synced first
  world.backend.failMessageLists.add(carol.user.id)

  const back = await world.start('bob')
  await world.settle()

  expect((await chat(back, alice.user.id)).map((m) => m.body)).toEqual(['from alice'])
  expect(await chat(back, carol.user.id)).toHaveLength(0)
  expect(await back.stores.sync.get(carol.user.id)).toBeUndefined()
  expect(await back.stores.sync.get(alice.user.id)).toBeDefined()

  world.backend.failMessageLists.clear()
  await back.sync()
  expect((await chat(back, carol.user.id)).map((m) => m.body)).toEqual(['from carol'])
})

test.each([
  ['the client is stopping', () => new ClientStoppedError()],
  ['auth is suspended (another tab took over)', () => new SessionSuspendedError()],
])('sync gives up on the remaining conversations when %s', async (_name, error) => {
  const conversation = (id: string) =>
    ({ user: { id }, lastMessageAt: '2030-01-01T00:00:00Z' }) as ConversationDto
  const list = vi.fn<() => Promise<never>>(() => Promise.reject(error()))
  const run = syncAll({
    api: {
      conversations: {
        list: () =>
          Promise.resolve({ items: [conversation('a'), conversation('b')], nextCursor: null }),
      },
      messages: { list },
    },
    stores: {
      sync: { get: () => Promise.resolve(undefined), set: vi.fn<() => Promise<void>>() },
      messages: { getByServerId: () => Promise.resolve(undefined) },
    } as never,
    pipeline: { cutoff: 0, receive: vi.fn<() => Promise<null>>() } as never,
  })
  await expect(run).rejects.toBeInstanceOf(error().constructor)
  expect(list).toHaveBeenCalledOnce()
})

test('hub start failure does not reject start; it retries, then syncs', async () => {
  const alice = await world.start('alice')
  const bob = await world.start('bob')
  const bobId = bob.user.id
  await world.stop(bob)
  await send(alice, bobId, ['while you were away'])

  world.backend.failHubStarts = 2
  const back = await world.start('bob', { retryDelaysMs: [5] })
  expect(back.connectionState).toBe('disconnected')
  const states: string[] = []
  back.on('connection', (s) => states.push(s))
  await world.settle()

  expect(world.hubs.get(bobId)!.startCalls).toBe(3)
  expect(states).toEqual(['connected'])
  expect(back.connectionState).toBe('connected')
  expect((await chat(back, alice.user.id)).map((m) => m.body)).toEqual(['while you were away'])
})

test('stop cancels the background hub retry', async () => {
  world.backend.failHubStarts = Number.POSITIVE_INFINITY
  const alice = await world.start('alice', { retryDelaysMs: [5] })
  await alice.stop()
  const calls = world.hubs.get(alice.user.id)!.startCalls
  await new Promise((r) => setTimeout(r, 30))
  expect(world.hubs.get(alice.user.id)!.startCalls).toBe(calls)
  await alice.idle()
})

test('after the first sync, own messages left sending by a crash become failed and retryable', async () => {
  const alice = await world.start('alice')
  const bob = await world.start('bob')
  const bobId = bob.user.id
  await world.settle()
  const envelope = await alice.sessions.encrypt(bobId, { type: 'text', body: 'orphan' })
  await alice.stores.messages.add({
    localId: 'orphan-1',
    conversationId: bobId,
    direction: 'out',
    kind: 'text',
    body: 'orphan',
    envelope,
    status: 'sending',
    createdAt: new Date(world.clock).toISOString(),
  })
  await world.stop(alice)

  const back = await world.start('alice')
  await world.settle()
  expect((await back.stores.messages.get('orphan-1'))!.status).toBe('failed')

  await back.pipeline.retry('orphan-1')
  await world.settle()
  expect((await back.stores.messages.get('orphan-1'))!.status).toBe('sent')
  expect((await chat(bob, back.user.id)).map((m) => m.body)).toEqual(['orphan'])
})

test('hub reconnect reports the connection state and syncs missed messages', async () => {
  const alice = await world.start('alice')
  const bob = await world.start('bob')
  const bobId = bob.user.id
  await send(alice, bobId, ['live'])
  const states: string[] = []
  bob.on('connection', (s) => states.push(s))

  // Pushed while bob's connection was down: stored on the server, never delivered.
  const envelope = await alice.sessions.encrypt(bobId, { type: 'text', body: 'missed' })
  world.clock += 1000
  world.backend.store(alice.user.id, bobId, envelope, null)
  world.hubs.get(bobId)!.reconnect()
  await world.settle()

  expect(states).toEqual(['reconnecting', 'connected'])
  expect((await chat(bob, alice.user.id)).map((m) => m.body)).toEqual(['live', 'missed'])
})

test('presence: partners queried on connect, then live online/offline events', async () => {
  const alice = await world.start('alice')
  const bob = await world.start('bob')
  const aliceId = alice.user.id
  await send(alice, bob.user.id, ['hi'])
  const events: [string, boolean][] = []
  bob.on('presence', (id, online) => events.push([id, online]))
  await bob.sync()
  expect(bob.onlineUsers.has(aliceId)).toBe(true)

  await world.stop(alice)
  expect(bob.onlineUsers.has(aliceId)).toBe(false)
  const back = await world.start('alice')
  await world.settle()
  expect(bob.onlineUsers.has(aliceId)).toBe(true)
  expect(events).toEqual([
    [aliceId, true],
    [aliceId, false],
    [aliceId, true],
  ])
  expect(back.onlineUsers.has(bob.user.id)).toBe(true)
})

test('the first failed connect is reported as disconnected', async () => {
  let open!: () => void
  world.backend.hubStartGate = new Promise<void>((r) => (open = r))
  world.backend.failHubStarts = 1
  const alice = await world.start('alice', { retryDelaysMs: [5] })
  expect(alice.connectionState).toBe('connecting')
  const states: string[] = []
  alice.on('connection', (s) => states.push(s))
  world.backend.hubStartGate = null
  open()
  await world.settle()
  expect(states).toEqual(['disconnected', 'connected'])
})

test('presence is cleared while reconnecting and queried again after', async () => {
  const alice = await world.start('alice')
  const bob = await world.start('bob')
  await send(alice, bob.user.id, ['hi'])
  await bob.sync()
  expect(bob.onlineUsers.has(alice.user.id)).toBe(true)
  const events: [string, boolean][] = []
  bob.on('presence', (id, online) => events.push([id, online]))

  world.hubs.get(bob.user.id)!.emit('reconnecting')
  expect(bob.onlineUsers.size).toBe(0)
  world.hubs.get(bob.user.id)!.emit('reconnected')
  await world.settle()
  expect(bob.onlineUsers.has(alice.user.id)).toBe(true)
  expect(events).toEqual([
    [alice.user.id, false],
    [alice.user.id, true],
  ])
})

test('conversationsChanged comes from sync, not from every stored message', async () => {
  const alice = await world.start('alice')
  const bob = await world.start('bob')
  await world.settle()
  let changed = 0
  bob.on('conversationsChanged', () => (changed += 1))
  await send(alice, bob.user.id, ['one', 'two'])
  expect(changed).toBe(0)
  await bob.sync()
  expect(changed).toBe(1)
})

test('a long-open client rotates its signed prekey on sync', async () => {
  const alice = await world.start('alice')
  await world.settle()
  const id = world.backend.keys.bundles.get(alice.user.id)!.signedPrekeyId
  world.clock += 8 * 24 * 60 * MINUTE
  await alice.sync()
  expect(world.backend.keys.bundles.get(alice.user.id)!.signedPrekeyId).toBe(id + 1)
})

describe.each([
  ['10 minutes fast', 10 * MINUTE],
  ['10 minutes slow', -10 * MINUTE],
])('with a local clock %s', (_name, skew) => {
  test('the key cutoff uses server time', async () => {
    world.skewMs = skew
    const alice = await world.start('alice')
    const bobId = world.addUser('bob')
    const t0 = world.clock
    // Seven minutes before bob's keys exist: encrypted for an identity bob never had.
    const stale = world.backend.post(alice.user.id, bobId, 'too old', null, t0 - 7 * MINUTE)
    const bob = await world.start('bob')
    await world.settle()
    world.clock += 1000
    await alice.pipeline.sendText(bobId, 'fresh')
    await world.settle()

    const atBob = await chat(bob, alice.user.id)
    expect(atBob.map((m) => [m.kind, m.body])).toEqual([['text', 'fresh']])
    expect(await bob.stores.messages.getByServerId(stale.id)).toBeUndefined()
  })
})
