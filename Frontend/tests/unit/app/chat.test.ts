import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { nextTick } from 'vue'
import { previewOf, useChatStore } from '../../../src/app/stores/chat'
import type { StoredMessage } from '../../../src/core/storage/stores'
import { useSessionStore } from '../../../src/app/stores/session'
import type { ChatClient } from '../../../src/core/chat/chatClient'
import { World } from '../fakes/fakeBackend'

let world: World

beforeEach(() => {
  world = new World()
  setActivePinia(createPinia())
})

afterEach(async () => {
  await world.dispose()
  vi.restoreAllMocks()
})

/** Bob's chat store, with the REST calls the store makes itself served by the fake backend. */
async function bobsStore(bob: ChatClient, online = true) {
  const session = useSessionStore()
  const api = world.backend.api(bob.user.id)
  const list = vi
    .spyOn(session.api!.conversations, 'list')
    .mockImplementation(async (cursor, limit) => {
      if (!online) throw new TypeError('Failed to fetch')
      return api.conversations.list(cursor, limit)
    })
  vi.spyOn(session.api!.users, 'get').mockImplementation(async (id) => {
    if (!online) throw new TypeError('Failed to fetch')
    return api.users.get(id)
  })
  session.client = bob
  const chat = useChatStore()
  await until(() => chat.conversations.length > 0)
  return { chat, list }
}

async function until(ok: () => boolean) {
  for (let i = 0; i < 100 && !ok(); i++) await new Promise((r) => setTimeout(r, 5))
  await nextTick()
}

test.each([
  ['unavailable', 'Sent from an earlier session'],
  ['pending', 'Waiting for this message…'],
  ['lost', 'This message is no longer available from the sender'],
] as const)('previews describe %s messages without exposing the old body', (kind, copy) => {
  expect(previewOf({ kind, body: 'old body' } as StoredMessage)).toBe(copy)
})

test('previews of waiting messages carry a clock', () => {
  const row = (body: string | undefined, kind: 'text' | 'image'): StoredMessage =>
    ({ kind, body, status: 'waiting', direction: 'out' }) as StoredMessage
  expect(previewOf(row('see you', 'text'))).toBe('🕓 see you')
  expect(previewOf(row(undefined, 'image'))).toBe('🕓 📷 Photo')
  expect(previewOf(row('sunset', 'image'))).toBe('🕓 📷 Photo sunset')
  expect(previewOf({ ...row('see you', 'text'), status: 'sent' })).toBe('see you')
  expect(previewOf(row('see you', 'text'), 'Bob')).toBe('🕓 Waiting for Bob to come online')
})

test('retryWaiting asks the pipeline to resend the active partner', async () => {
  const alice = await world.start('alice')
  const bob = await world.start('bob')
  await world.settle()
  const { chat } = await bobsStore(bob)
  const spy = vi.spyOn(bob.pipeline, 'retryWaiting').mockResolvedValue(undefined as never)
  await chat.retryWaiting()
  expect(spy).not.toHaveBeenCalled()
  chat.activePartnerId = alice.user.id
  await chat.retryWaiting()
  expect(spy).toHaveBeenCalledWith(alice.user.id)
})

test('offline, the conversation list comes from local history', async () => {
  const alice = await world.start('alice')
  const bob = await world.start('bob')
  await alice.pipeline.sendText(bob.user.id, 'hello from alice')
  await world.settle()

  const { chat, list } = await bobsStore(bob, false)
  expect(list).toHaveBeenCalled()
  expect(chat.conversations).toEqual([
    expect.objectContaining({ partnerId: alice.user.id, preview: 'hello from alice' }),
  ])
})

test('new messages update their row locally; only a sync reloads the server list', async () => {
  const alice = await world.start('alice')
  const bob = await world.start('bob')
  await alice.pipeline.sendText(bob.user.id, 'one')
  await world.settle()
  const { chat, list } = await bobsStore(bob)
  await until(() => chat.conversations[0]?.name === 'Alice')
  const calls = list.mock.calls.length

  await alice.pipeline.sendText(bob.user.id, 'two')
  await world.settle()
  await until(() => chat.conversations[0]?.preview === 'two')
  expect(chat.conversations).toHaveLength(1)
  expect(list.mock.calls.length).toBe(calls)

  await bob.sync()
  await until(() => list.mock.calls.length > calls)
  expect(list.mock.calls.length).toBeGreaterThan(calls)
})

test('an older placeholder update does not skip the unloaded page of history', async () => {
  const alice = world.addUser('alice')
  const bobId = world.addUser('bob')
  const rows = Array.from({ length: 55 }, () => world.backend.store(alice, bobId, 'bad', null))
  const bob = await world.start('bob')
  await world.settle()
  const { chat } = await bobsStore(bob)
  await chat.openChat(alice)
  expect(chat.activeMessages).toHaveLength(50)

  await world.backend.api(alice).resendRequests.unavailable(rows[0]!.id)
  await bob.sync()
  await world.settle()
  expect(chat.activeMessages).toHaveLength(50)
  await chat.loadOlder()
  expect(chat.activeMessages.map((m) => m.serverId)).toEqual(rows.map((m) => m.id))
  expect(chat.activeMessages[0]!.kind).toBe('lost')
})

test('the banner shows while not connected, and presence is cleared', async () => {
  const alice = await world.start('alice')
  const bob = await world.start('bob')
  await alice.pipeline.sendText(bob.user.id, 'hi')
  await world.settle()
  await bob.sync()
  const { chat } = await bobsStore(bob)
  await until(() => chat.online.has(alice.user.id))
  expect(chat.showReconnecting).toBe(false)

  world.hubs.get(bob.user.id)!.emit('reconnecting')
  await nextTick()
  expect(chat.showReconnecting).toBe(true)
  expect(chat.online.size).toBe(0)

  world.hubs.get(bob.user.id)!.emit('reconnected')
  await world.settle()
  await until(() => !chat.showReconnecting && chat.online.has(alice.user.id))
  expect(chat.showReconnecting).toBe(false)
})

test('a new partner is shown online once their first message is stored', async () => {
  const alice = await world.start('alice')
  const bob = await world.start('bob')
  await world.settle()
  const session = useSessionStore()
  const api = world.backend.api(bob.user.id)
  vi.spyOn(session.api!.conversations, 'list').mockImplementation(api.conversations.list)
  vi.spyOn(session.api!.users, 'get').mockImplementation(api.users.get)
  session.client = bob
  const chat = useChatStore()
  await world.settle()
  expect(chat.online.size).toBe(0)

  await alice.pipeline.sendText(bob.user.id, 'first contact')
  await world.settle()
  await until(() => chat.online.has(alice.user.id))
  expect(chat.online.has(alice.user.id)).toBe(true)
})
