import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { ChatClient } from '@/core/chat/chatClient'
import { ClientStoppedError, InvalidImageError } from '@/core/chat/pipeline'
import { parseEnvelope, serializeEnvelope } from '@/core/crypto/envelope'
import { KeyManager, StaleDeviceError } from '@/core/crypto/keyManager'
import { randomBytes } from '@/core/crypto/primitives'
import { b64u } from '@/core/encoding'
import { deleteUserDatabase, openUserDatabase, userDatabaseExists } from '@/core/storage/db'
import { Sealer } from '@/core/storage/sealing'
import { createStores, type StoredMessage } from '@/core/storage/stores'
import { World } from '../fakes/fakeBackend'

let world: World
/** Databases of the extra browsers a test signed in on. */
const otherBrowsers: string[] = []

beforeEach(() => {
  world = new World()
})

afterEach(async () => {
  await world.dispose()
  for (const name of otherBrowsers.splice(0)) await deleteUserDatabase(name)
  vi.restoreAllMocks()
})

/** The conversation as stored on `client`'s device, oldest first. */
async function chat(client: ChatClient, partnerId: string): Promise<StoredMessage[]> {
  return (await client.stores.messages.page(partnerId, undefined, 1000)).reverse()
}

async function pair(): Promise<[ChatClient, ChatClient]> {
  const alice = await world.start('alice')
  const bob = await world.start('bob')
  await world.settle()
  return [alice, bob]
}

const lastServerMessage = () => world.backend.messages.at(-1)!

test('text sent by alice arrives decrypted at bob and is stored once despite the echo', async () => {
  const [alice, bob] = await pair()
  const bobAdded: StoredMessage[] = []
  bob.on('messageAdded', (m) => bobAdded.push(m))

  const sent = await alice.pipeline.sendText(bob.user.id, 'hello bob')
  await world.settle()

  const server = lastServerMessage()
  expect(sent).toMatchObject({ status: 'sent', serverId: server.id, createdAt: server.createdAt })
  expect(await chat(alice, bob.user.id)).toEqual([
    expect.objectContaining({
      localId: sent.localId,
      direction: 'out',
      kind: 'text',
      body: 'hello bob',
      status: 'sent',
      serverId: server.id,
    }),
  ])
  const atBob = await chat(bob, alice.user.id)
  expect(atBob).toEqual([
    expect.objectContaining({
      serverId: server.id,
      conversationId: alice.user.id,
      direction: 'in',
      kind: 'text',
      body: 'hello bob',
      status: 'received',
      envelope: server.text,
      createdAt: server.createdAt,
    }),
  ])
  expect(atBob[0]!.ratchetKey).toMatch(/^[\w-]+:0$/)
  expect(bobAdded.map((m) => m.body)).toEqual(['hello bob'])

  await bob.pipeline.sendText(alice.user.id, 'hi alice')
  await world.settle()
  expect((await chat(alice, bob.user.id)).map((m) => [m.direction, m.body])).toEqual([
    ['out', 'hello bob'],
    ['in', 'hi alice'],
  ])
})

test('server stores only the envelope, never the plaintext', async () => {
  const [alice, bob] = await pair()
  const sent = await alice.pipeline.sendText(bob.user.id, 'secret words')
  await world.settle()

  const server = lastServerMessage()
  expect(server.text).not.toContain('secret')
  expect(server.text).toBe(sent.envelope)
  expect(parseEnvelope(server.text!).t).toBe('prekey')
})

test('hub failure marks failed; retry re-sends the same envelope and bob stores it once', async () => {
  const [alice, bob] = await pair()
  const updates: StoredMessage[] = []
  alice.on('messageUpdated', (m) => updates.push(m))
  world.backend.failHubSends = 1

  const failed = await alice.pipeline.sendText(bob.user.id, 'are you there')
  expect(failed.status).toBe('failed')
  expect(world.backend.messages).toHaveLength(0)
  expect((await alice.stores.messages.get(failed.localId))!.status).toBe('failed')

  const retried = await alice.pipeline.retry(failed.localId)
  await world.settle()

  expect(world.backend.messages).toHaveLength(1)
  expect(lastServerMessage().text).toBe(failed.envelope)
  expect(retried).toMatchObject({ status: 'sent', serverId: lastServerMessage().id })
  expect(updates.map((m) => m.status)).toEqual(['failed', 'sending', 'sent'])
  expect((await chat(bob, alice.user.id)).map((m) => m.body)).toEqual(['are you there'])

  // A message that is not failed is not sent again.
  expect((await alice.pipeline.retry(failed.localId)).status).toBe('sent')
  expect(world.backend.messages).toHaveLength(1)
})

test('echo before ack and ack before echo both give one row marked sent', async () => {
  const [alice, bob] = await pair()
  const receive = vi.spyOn(alice.pipeline, 'receive')

  for (const echo of ['first', 'last'] as const) {
    world.backend.echo = echo
    receive.mockClear()
    const sent = await alice.pipeline.sendText(bob.user.id, `echo ${echo}`)
    await world.settle()

    const server = lastServerMessage()
    const rows = (await chat(alice, bob.user.id)).filter((m) => m.body === `echo ${echo}`)
    expect(rows).toEqual([
      expect.objectContaining({
        localId: sent.localId,
        status: 'sent',
        serverId: server.id,
        createdAt: server.createdAt,
      }),
    ])
    expect(sent).toMatchObject({ status: 'sent', serverId: server.id })
    // The echo matched the pending row (first) or found the id the ack had stored (last).
    const echoed = (await receive.mock.results[0]!.value) as StoredMessage | null
    expect(echoed?.localId ?? null).toBe(echo === 'first' ? sent.localId : null)
  }
  expect((await chat(bob, alice.user.id)).map((m) => m.body)).toEqual(['echo first', 'echo last'])
})

test('a re-sent duplicate envelope is ignored without a row', async () => {
  const [alice, bob] = await pair()
  const sent = await alice.pipeline.sendText(bob.user.id, 'once')
  await world.settle()

  const copy = world.backend.post(alice.user.id, bob.user.id, sent.envelope!)
  await world.settle()

  expect(await bob.stores.messages.getByServerId(copy.id)).toBeUndefined()
  expect((await chat(bob, alice.user.id)).map((m) => m.body)).toEqual(['once'])
})

describe('stale device', () => {
  /** Signs `userId` in on another browser: it uploads a new identity (partners are told). */
  async function signInElsewhere(userId: string): Promise<string> {
    const name = `${userId}-other-browser`
    otherBrowsers.push(name)
    const db = await openUserDatabase(name)
    const stores = createStores(db, await Sealer.forDatabase(db))
    const km = new KeyManager(userId, stores, world.backend.api(userId).keys, () => world.clock)
    const { identityPublic } = await km.ensureKeys()
    await world.settle()
    return b64u.encode(identityPublic)
  }

  /** Someone else fetches `count` of the user's one-time prekeys. */
  async function drainPrekeys(userId: string, count: number): Promise<void> {
    const api = world.backend.keys.api('someone-else')
    for (let i = 0; i < count; i++) await api.fetchBundle(userId)
  }

  const ownChecks = (userId: string) =>
    world.backend.keys.fetches.filter((f) => f.by === userId && f.target === userId).length

  const serverIdentity = (userId: string) =>
    world.backend.keys.bundles.get(userId)?.identityPublicKey

  test('forged prekey messages with a wrong rik are dropped without staleDevice while the server has our identity', async () => {
    const [alice, bob] = await pair()
    const sent = await alice.pipeline.sendText(bob.user.id, 'first')
    await world.settle()
    let stale = 0
    bob.on('staleDevice', () => (stale += 1))

    const env = parseEnvelope(sent.envelope!)
    env.x3dh!.rik = b64u.encode(randomBytes(32))
    const forged = serializeEnvelope(env)
    const dtos = [1, 2, 3].map(() => world.backend.post(alice.user.id, bob.user.id, forged))
    await world.settle()

    expect(stale).toBe(0)
    // The burst is checked against the server once.
    expect(ownChecks(bob.user.id)).toBe(1)
    for (const dto of dtos) expect(await bob.stores.messages.getByServerId(dto.id)).toBeUndefined()
    expect((await chat(bob, alice.user.id)).map((m) => m.body)).toEqual(['first'])
  })

  test('a sign-in elsewhere and a prekey message for the new identity report staleDevice once', async () => {
    const [alice, bob] = await pair()
    await alice.pipeline.sendText(bob.user.id, 'first')
    await world.settle()
    let stale = 0
    bob.on('staleDevice', () => (stale += 1))

    const current = await signInElsewhere(bob.user.id)
    const sent = await alice.pipeline.sendText(bob.user.id, 'for the new browser')
    await alice.pipeline.sendText(bob.user.id, 'and another')
    await world.settle()

    expect(parseEnvelope(sent.envelope!).x3dh?.rik).toBe(current)
    expect(stale).toBe(1)
    expect((await chat(bob, alice.user.id)).map((m) => m.body)).toEqual(['first'])
  })

  test('a replaced device low on prekeys reports staleDevice instead of re-uploading', async () => {
    const [, bob] = await pair()
    let stale = 0
    bob.on('staleDevice', () => (stale += 1))
    const current = await signInElsewhere(bob.user.id)
    await drainPrekeys(bob.user.id, 81)
    const uploads = world.backend.keys.uploads.length

    world.hubs.get(bob.user.id)!.reconnect()
    await world.settle()

    expect(stale).toBe(1)
    expect(world.backend.keys.uploads).toHaveLength(uploads)
    expect(serverIdentity(bob.user.id)).toBe(current)
  })

  test('a replaced browser that reloads fails to start, even with no upload due', async () => {
    await world.stop(await world.start('bob'))
    const bobId = world.id('bob')
    const current = await signInElsewhere(bobId)
    const uploads = world.backend.keys.uploads.length

    await expect(world.start('bob')).rejects.toBeInstanceOf(StaleDeviceError)
    expect(world.backend.keys.uploads).toHaveLength(uploads)
    expect(serverIdentity(bobId)).toBe(current)
  })

  test('an offline start check does not block the start', async () => {
    await world.stop(await world.start('bob'))
    world.backend.keys.failFetches = 1
    const bob = await world.start('bob')
    expect(world.backend.keys.failFetches).toBe(0)
    expect(bob.connectionState).not.toBe('disconnected')
  })

  test('a replaced device refuses to start a new chat, and stops maintaining keys', async () => {
    const [, bob] = await pair()
    const carol = await world.start('carol')
    await world.settle()
    let stale = 0
    bob.on('staleDevice', () => (stale += 1))
    const current = await signInElsewhere(bob.user.id)
    const carolPrekeys = world.backend.keys.remaining(carol.user.id)

    await expect(bob.pipeline.sendText(carol.user.id, 'hi carol')).rejects.toBeInstanceOf(
      StaleDeviceError,
    )
    expect(stale).toBe(1)
    expect(world.backend.keys.remaining(carol.user.id)).toBe(carolPrekeys)
    expect(world.backend.messages).toHaveLength(0)
    expect(await bob.stores.sessions.get(carol.user.id)).toBeUndefined()

    // Low on prekeys and reconnecting: a stale device neither checks nor uploads again.
    await drainPrekeys(bob.user.id, 81)
    const uploads = world.backend.keys.uploads.length
    const checks = ownChecks(bob.user.id)
    world.hubs.get(bob.user.id)!.reconnect()
    await world.settle()
    expect(world.backend.keys.uploads).toHaveLength(uploads)
    expect(ownChecks(bob.user.id)).toBe(checks)
    expect(serverIdentity(bob.user.id)).toBe(current)
    expect(stale).toBe(1)
  })

  test('starting a replaced device that needs prekeys fails with StaleDeviceError', async () => {
    await world.stop(await world.start('bob'))
    const bobId = world.id('bob')
    const current = await signInElsewhere(bobId)
    await drainPrekeys(bobId, 81)
    const uploads = world.backend.keys.uploads.length

    await expect(world.start('bob')).rejects.toBeInstanceOf(StaleDeviceError)
    expect(world.backend.keys.uploads).toHaveLength(uploads)
    expect(serverIdentity(bobId)).toBe(current)
  })
})

test('undecryptable message is stored as a visible placeholder', async () => {
  const [alice, bob] = await pair()
  const garbage = world.backend.post(alice.user.id, bob.user.id, 'not an envelope')
  const sent = await alice.pipeline.sendText(bob.user.id, 'real one')
  await world.settle()
  // A fresh ratchet position: a tampered copy of an already-read one is just a duplicate.
  const next = await alice.sessions.encrypt(bob.user.id, { type: 'text', body: 'tampered' })
  const env = parseEnvelope(next)
  const c = b64u.decode(env.c)
  c[0]! ^= 1
  env.c = b64u.encode(c)
  const tampered = world.backend.post(alice.user.id, bob.user.id, serializeEnvelope(env))
  const image = world.backend.post(alice.user.id, bob.user.id, 'bad caption', 'https://img.test/1')
  await world.settle()

  const atBob = await chat(bob, alice.user.id)
  expect(atBob.map((m) => [m.serverId, m.kind, m.body])).toEqual([
    [garbage.id, 'undecryptable', undefined],
    [sent.serverId, 'text', 'real one'],
    [tampered.id, 'undecryptable', undefined],
    [image.id, 'image', undefined],
  ])
  expect(atBob[3]!.imageUrl).toBe('https://img.test/1')

  // The same server id is not stored twice.
  expect(await bob.pipeline.receive(garbage)).toBeNull()
  expect(await chat(bob, alice.user.id)).toHaveLength(4)
})

test('IdentityKeyChanged adds a system line and the next send uses the new bundle', async () => {
  const [alice, bob] = await pair()
  const bobId = bob.user.id
  await alice.pipeline.sendText(bobId, 'before')
  await world.settle()
  const changed: string[] = []
  alice.on('identityChanged', (id) => changed.push(id))

  // Bob signs in on a new browser: a new identity is uploaded and alice's hub is told.
  world.clock += 10 * 60 * 1000
  await bob.signOutAndWipe()
  const newBob = await world.start('bob')
  await world.settle()

  expect(changed).toEqual([bobId])
  const atAlice = await chat(alice, bobId)
  expect(atAlice.at(-1)).toMatchObject({
    kind: 'system',
    direction: 'in',
    status: 'received',
    body: "Bob's security code changed",
    createdAt: new Date(world.clock).toISOString(),
  })
  expect(atAlice.filter((m) => m.kind === 'system')).toHaveLength(1)

  const after = await alice.pipeline.sendText(bobId, 'after')
  await world.settle()
  expect(parseEnvelope(after.envelope!).x3dh!.rik).toBe(
    world.backend.keys.bundles.get(bobId)!.identityPublicKey,
  )
  expect((await chat(newBob, alice.user.id)).map((m) => [m.kind, m.body])).toEqual([
    ['text', 'after'],
  ])
})

test('image with caption: url kept, caption decrypted', async () => {
  const [alice, bob] = await pair()
  const png = new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' })

  const sent = await alice.pipeline.sendImage(bob.user.id, png, 'look at this')
  await world.settle()

  const server = lastServerMessage()
  expect(server.imageUrl).toBeTruthy()
  expect(server.text).not.toContain('look')
  expect(sent).toMatchObject({
    kind: 'image',
    status: 'sent',
    serverId: server.id,
    imageUrl: server.imageUrl,
    body: 'look at this',
  })
  expect(await chat(alice, bob.user.id)).toHaveLength(1)
  expect(await chat(bob, alice.user.id)).toEqual([
    expect.objectContaining({
      kind: 'image',
      imageUrl: server.imageUrl,
      body: 'look at this',
      status: 'received',
    }),
  ])

  const plain = await alice.pipeline.sendImage(bob.user.id, png)
  await world.settle()
  expect(lastServerMessage().text).toBeNull()
  expect((await bob.stores.messages.getByServerId(plain.serverId!))!).toMatchObject({
    kind: 'image',
    imageUrl: lastServerMessage().imageUrl,
  })
})

test('invalid images are rejected before encrypting or uploading', async () => {
  const [alice, bob] = await pair()
  const encrypt = vi.spyOn(alice.sessions, 'encrypt')
  const text = new Blob(['hi'], { type: 'text/plain' })
  const huge = new Blob([new Uint8Array(5 * 1024 * 1024 + 1)], { type: 'image/jpeg' })

  await expect(alice.pipeline.sendImage(bob.user.id, text, 'c')).rejects.toBeInstanceOf(
    InvalidImageError,
  )
  await expect(alice.pipeline.sendImage(bob.user.id, huge, 'c')).rejects.toBeInstanceOf(
    InvalidImageError,
  )
  expect(encrypt).not.toHaveBeenCalled()
  expect(world.backend.messages).toHaveLength(0)
  expect(await chat(alice, bob.user.id)).toHaveLength(0)
})

test('a failed image upload throws and stores nothing', async () => {
  const [alice] = await pair()
  const ghost = world.id('ghost')
  const gif = new Blob([new Uint8Array(3)], { type: 'image/gif' })
  await expect(alice.pipeline.sendImage(ghost, gif)).rejects.toThrow('Recipient not found')
  expect(await chat(alice, ghost)).toHaveLength(0)
})

test('safety numbers match on both sides and verification is stored', async () => {
  const [alice, bob] = await pair()
  await expect(alice.safetyNumber(bob.user.id)).rejects.toThrow('No security code yet')
  await alice.pipeline.sendText(bob.user.id, 'hi')
  await world.settle()

  const a = await alice.safetyNumber(bob.user.id)
  expect(a).toMatch(/^\d{60}$/)
  expect(await bob.safetyNumber(alice.user.id)).toBe(a)

  await alice.setVerified(bob.user.id, true)
  expect((await alice.stores.identities.get(bob.user.id))!.verified).toBe(true)
  await alice.setVerified(bob.user.id, false)
  expect((await alice.stores.identities.get(bob.user.id))!.verified).toBe(false)
})

test('signOutAndWipe deletes the local database; stop keeps it', async () => {
  const [alice, bob] = await pair()
  await world.stop(bob)
  expect(await userDatabaseExists(bob.user.id)).toBe(true)

  await alice.signOutAndWipe()
  expect(world.logouts).toEqual([alice.user.id])
  expect(await userDatabaseExists(alice.user.id)).toBe(false)
  expect(world.backend.isOnline(alice.user.id)).toBe(false)
})

describe('a received message and its ratchet state are stored together', () => {
  test('a failing commit stores neither; a later sync stores the message', async () => {
    const [alice, bob] = await pair()
    const aliceId = alice.user.id
    const commit = vi.spyOn(bob.stores, 'commit').mockRejectedValueOnce(new Error('disk full'))

    await alice.pipeline.sendText(bob.user.id, 'first')
    await world.settle()
    expect(commit).toHaveBeenCalledOnce()
    expect(await chat(bob, aliceId)).toEqual([])
    expect(await bob.stores.sessions.get(aliceId)).toBeUndefined()

    await alice.pipeline.sendText(bob.user.id, 'second')
    await alice.pipeline.sendText(bob.user.id, 'third')
    await world.settle()
    await bob.sync()

    expect((await chat(bob, aliceId)).map((m) => `${m.kind}:${m.body}`)).toEqual([
      'text:first',
      'text:second',
      'text:third',
    ])
  })

  /** Holds `client`'s next commit until the returned release is called. */
  function holdCommit(client: ChatClient): { entered: Promise<void>; release: () => void } {
    const real = client.stores.commit.bind(client.stores)
    let enter!: () => void
    let release!: () => void
    const entered = new Promise<void>((r) => (enter = r))
    const gate = new Promise<void>((r) => (release = r))
    vi.spyOn(client.stores, 'commit').mockImplementationOnce(async (writes) => {
      enter()
      await gate
      return real(writes)
    })
    return { entered, release }
  }

  test('stop during a receive waits for it, so the message is kept', async () => {
    const [alice, bob] = await pair()
    const bobId = bob.user.id
    const held = holdCommit(bob)
    await alice.pipeline.sendText(bobId, 'in flight')
    await held.entered

    const stopped = world.stopNow(bob)
    held.release()
    await stopped
    await expect(bob.pipeline.receive(lastServerMessage())).rejects.toThrow('stopped')

    // On disk before the database closed, not refetched later.
    const db = await openUserDatabase(bobId)
    const onDisk = createStores(db, await Sealer.forDatabase(db))
    expect((await onDisk.messages.getByServerId(lastServerMessage().id))?.body).toBe('in flight')
    db.close()

    const back = await world.start('bob')
    await world.settle()
    expect((await chat(back, alice.user.id)).map((m) => m.body)).toEqual(['in flight'])
  })

  test('a stop that gives up waiting closes the db without losing the message', async () => {
    const alice = await world.start('alice')
    const bob = await world.start('bob', { stopDrainMs: 10 })
    await world.settle()
    const bobId = bob.user.id
    const held = holdCommit(bob)
    await alice.pipeline.sendText(bobId, 'cut off')
    await held.entered

    await world.stopNow(bob)
    held.release() // the commit now meets a closed database

    const back = await world.start('bob')
    await world.settle()
    expect((await chat(back, alice.user.id)).map((m) => [m.kind, m.body])).toEqual([
      ['text', 'cut off'],
    ])
  })

  test('a failing commit of an outgoing message stores no row and no session', async () => {
    const [alice, bob] = await pair()
    vi.spyOn(alice.stores, 'commit').mockRejectedValueOnce(new Error('disk full'))
    await expect(alice.pipeline.sendText(bob.user.id, 'lost?')).rejects.toThrow('disk full')
    expect(await chat(alice, bob.user.id)).toEqual([])
    expect(await alice.stores.sessions.get(bob.user.id)).toBeUndefined()
    expect(world.backend.messages).toHaveLength(0)

    await alice.pipeline.sendText(bob.user.id, 'again')
    await world.settle()
    expect((await chat(bob, alice.user.id)).map((m) => m.body)).toEqual(['again'])
  })

  test('calls after stop are refused', async () => {
    const [alice, bob] = await pair()
    await world.stopNow(alice)
    await expect(alice.pipeline.sendText(bob.user.id, 'x')).rejects.toBeInstanceOf(
      ClientStoppedError,
    )
  })
})

test('a message from a partner with no session here asks once to restore encryption', async () => {
  const [alice, bob] = await pair()
  const aliceId = alice.user.id
  const bobId = bob.user.id
  await alice.pipeline.sendText(bobId, 'hello')
  await world.settle()
  await bob.pipeline.sendText(aliceId, 'hi')
  await world.settle()

  // Bob wipes his browser; alice writes before he registers new keys (the server still holds
  // his old key, so the delivery gate accepts), then he comes back as a new device.
  await world.stop(alice)
  await bob.signOutAndWipe()
  world.clock += 1000
  const aliceBack = await world.start('alice')
  for (const body of ['one', 'two', 'three']) await aliceBack.pipeline.sendText(bobId, body)
  await world.settle()
  const newBob = await world.start('bob')
  await world.settle()

  const notice = 'Send a message to Alice to restore encryption'
  let atBob = await chat(newBob, aliceId)
  expect(atBob.filter((m) => m.kind === 'undecryptable')).toHaveLength(3)
  expect(atBob.filter((m) => m.kind === 'system').map((m) => m.body)).toEqual([notice])

  // Bob writes: a new session, and alice's replies decrypt again.
  world.clock += 1000
  await newBob.pipeline.sendText(aliceId, 'new browser here')
  await world.settle()
  world.clock += 1000
  await aliceBack.pipeline.sendText(bobId, 'welcome back')
  await world.settle()
  atBob = await chat(newBob, aliceId)
  expect(atBob.at(-1)).toMatchObject({ kind: 'text', body: 'welcome back' })
  expect(atBob.filter((m) => m.body === notice)).toHaveLength(1)
})
