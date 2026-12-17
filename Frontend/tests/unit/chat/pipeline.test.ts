import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { ChatClient } from '@/core/chat/chatClient'
import { ApiError } from '@/core/api/http'
import {
  ClientStoppedError,
  InvalidImageError,
  RecipientKeysChangedError,
} from '@/core/chat/pipeline'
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

/** `client`'s browser is wiped without retiring its keys: to partners, a lost device. */
async function loseDevice(client: ChatClient): Promise<void> {
  vi.spyOn(world.backend.keys, 'retire').mockResolvedValueOnce(false)
  await client.signOutAndWipe()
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
  expect(await bob.stores.messages.isKnown(copy.id)).toBe(true)
  expect(await bob.stores.resendQueue.count('requested')).toBe(0)
  expect((await chat(bob, alice.user.id)).map((m) => m.body)).toEqual(['once'])
})

test('incoming v1 history still decrypts without a recipient fingerprint', async () => {
  const [alice, bob] = await pair()
  const text = await alice.sessions.encrypt(bob.user.id, { type: 'text', body: 'legacy' })
  const v1 = { ...parseEnvelope(text), v: 1 as const, to: undefined }
  const dto = world.backend.post(alice.user.id, bob.user.id, serializeEnvelope(v1))
  await world.settle()
  expect(await bob.stores.messages.getByServerId(dto.id)).toMatchObject({
    kind: 'text',
    body: 'legacy',
  })
  expect(await bob.stores.resendQueue.count('requested')).toBe(0)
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

  test('a wrong rik does not mark this device stale while the server has our identity', async () => {
    const [alice, bob] = await pair()
    const sent = await alice.pipeline.sendText(bob.user.id, 'first')
    await world.settle()
    let stale = 0
    bob.on('staleDevice', () => (stale += 1))

    const env = parseEnvelope(sent.envelope!)
    env.x3dh!.rik = b64u.encode(randomBytes(32))
    const forged = serializeEnvelope(env)
    await world.stop(alice)
    const dtos = [1, 2, 3].map(() => world.backend.post(alice.user.id, bob.user.id, forged))
    await world.settle()

    expect(stale).toBe(0)
    // The burst is checked against the server once.
    expect(ownChecks(bob.user.id)).toBe(1)
    for (const dto of dtos) {
      expect(await bob.stores.messages.getByServerId(dto.id)).toMatchObject({ kind: 'pending' })
    }
    expect(await bob.stores.resendQueue.count('requested')).toBe(3)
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
    expect((await chat(bob, alice.user.id)).map((m) => m.kind)).toEqual([
      'text',
      'pending',
      'pending',
    ])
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

test('a decrypt failure becomes pending, is requested and restarts the session', async () => {
  const [alice, bob] = await pair()
  const sent = await alice.pipeline.sendText(bob.user.id, 'real one')
  await world.settle()
  // A fresh ratchet position: a tampered copy of an already-read one is just a duplicate.
  const next = await alice.sessions.encrypt(bob.user.id, { type: 'text', body: 'tampered' })
  const env = parseEnvelope(next)
  const c = b64u.decode(env.c)
  c[0]! ^= 1
  env.c = b64u.encode(c)
  await world.stop(alice)
  const restart = vi.spyOn(bob.sessions, 'restartSession')
  const tampered = world.backend.post(alice.user.id, bob.user.id, serializeEnvelope(env))
  const garbage = world.backend.post(alice.user.id, bob.user.id, 'not an envelope')
  const image = world.backend.post(alice.user.id, bob.user.id, 'bad caption', 'https://img.test/1')
  await world.settle()

  const atBob = await chat(bob, alice.user.id)
  expect(atBob.map((m) => [m.serverId, m.kind, m.body])).toEqual([
    [sent.serverId, 'text', 'real one'],
    [tampered.id, 'pending', undefined],
    [garbage.id, 'pending', undefined],
    [image.id, 'pending', undefined],
  ])
  expect(restart).toHaveBeenCalledTimes(3)
  expect(await bob.stores.sessions.get(alice.user.id)).toBeUndefined()
  expect(await bob.stores.resendQueue.count('requested')).toBe(3)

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
  await loseDevice(bob)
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
  expect((await chat(newBob, alice.user.id)).at(-1)).toMatchObject({ kind: 'text', body: 'after' })
})

test('image with caption: url kept, caption decrypted', async () => {
  const [alice, bob] = await pair()
  const png = new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' })

  const sent = await alice.pipeline.sendImage(bob.user.id, png, 'look at this')
  await world.settle()

  const server = lastServerMessage()
  // Uploaded first, then sent by URL.
  expect(world.backend.imageUploads).toEqual([{ userId: alice.user.id, url: server.imageUrl }])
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
  expect(world.backend.imageUploads).toHaveLength(0)
  expect(world.backend.messages).toHaveLength(0)
  expect(await chat(alice, bob.user.id)).toHaveLength(0)
})

test('a failed image upload throws and stores nothing', async () => {
  const [alice, bob] = await pair()
  const encrypt = vi.spyOn(alice.sessions, 'encrypt')
  const gif = new Blob([new Uint8Array(3)], { type: 'image/gif' })
  world.backend.failImageUploads = 1
  await expect(alice.pipeline.sendImage(bob.user.id, gif, 'caption')).rejects.toMatchObject({
    status: 503,
  })
  expect(encrypt).not.toHaveBeenCalled()
  expect(world.backend.messages).toHaveLength(0)
  expect(await chat(alice, bob.user.id)).toHaveLength(0)
})

test('a failed image send throws and stores nothing', async () => {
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

test("sign-out retires this browser's keys before wiping", async () => {
  const [alice, bob] = await pair()
  expect(world.backend.keys.bundles.has(bob.user.id)).toBe(true)
  await bob.signOutAndWipe()
  expect(world.backend.keys.bundles.has(bob.user.id)).toBe(false)
  expect(world.backend.keys.bundles.has(alice.user.id)).toBe(true)
  expect(await userDatabaseExists(bob.user.id)).toBe(false)
})

test('sign-out still logs out and wipes when retiring fails', async () => {
  const [, bob] = await pair()
  vi.spyOn(world.backend.keys, 'retire').mockRejectedValue(new TypeError('Failed to fetch'))
  await bob.signOutAndWipe()
  expect(world.logouts).toEqual([bob.user.id])
  expect(await userDatabaseExists(bob.user.id)).toBe(false)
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

test('a missing session requests the message instead of asking the user to repair it', async () => {
  const [alice, bob] = await pair()
  const aliceId = alice.user.id
  const bobId = bob.user.id
  await alice.pipeline.sendText(bobId, 'hello')
  await world.settle()
  await bob.pipeline.sendText(aliceId, 'hi')
  await world.settle()

  const text = await alice.sessions.encrypt(bobId, { type: 'text', body: 'lost session' })
  expect(parseEnvelope(text).t).toBe('msg')
  await world.stop(alice)
  await bob.sessions.restartSession(aliceId)
  const restart = vi.spyOn(bob.sessions, 'restartSession')
  world.backend.post(aliceId, bobId, text)
  await world.settle()
  expect((await chat(bob, aliceId)).map((m) => m.kind)).toEqual(['text', 'text', 'pending'])
  expect(restart).toHaveBeenCalledExactlyOnceWith(aliceId)
  expect(await bob.stores.resendQueue.count('requested')).toBe(1)
})

describe('waiting sends', () => {
  /**
   * `client`'s user retires its keys (as on sign-out): the server rejects text for them. The
   * returned function puts the same bundle back without telling anyone (no BundlePublished).
   */
  async function retire(client: ChatClient): Promise<() => void> {
    const id = client.user.id
    const saved = world.backend.keys.bundles.get(id)!
    expect(await world.backend.retireBundle(id, await client.sessions.ownFingerprint())).toBe(true)
    return () => void world.backend.keys.bundles.set(id, saved)
  }

  const statusOf = async (client: ChatClient, rows: StoredMessage[]) =>
    Promise.all(rows.map(async (r) => (await client.stores.messages.get(r.localId))!.status))

  test('recipient-keys-changed is recognised from REST and from the hub', () => {
    const conflict = new ApiError(409, 'Conflict')
    conflict.type = 'recipient-keys-changed'
    const other = new ApiError(409, 'Conflict')
    other.type = 'something-else'
    expect(RecipientKeysChangedError.from(conflict)).toBeInstanceOf(RecipientKeysChangedError)
    expect(
      RecipientKeysChangedError.from(
        new Error(
          "An unexpected error occurred invoking 'SendMessage' on the server. HubException: recipient-keys-changed: x",
        ),
      ),
    ).toBeInstanceOf(RecipientKeysChangedError)
    expect(RecipientKeysChangedError.from(other)).toBeNull()
    expect(RecipientKeysChangedError.from(new Error('Connection lost'))).toBeNull()
    expect(RecipientKeysChangedError.from(new TypeError('Failed to fetch'))).toBeNull()
  })

  test('the hub rejects text that is not a v2 envelope with a plain error', async () => {
    const [alice, bob] = await pair()
    const err = await world.hubs
      .get(alice.user.id)!
      .sendMessage(bob.user.id, 'plain text')
      .catch((e: unknown) => e)
    expect(err).toBeInstanceOf(Error)
    expect(err).not.toBeInstanceOf(ApiError)
    expect((err as Error).message).toBe('Message text must be a version 2 envelope.')
  })

  test('a send to a retired identity becomes waiting', async () => {
    const [alice, bob] = await pair()
    await alice.pipeline.sendText(bob.user.id, 'hello')
    await world.settle()
    await retire(bob)
    const updates: StoredMessage[] = []
    alice.on('messageUpdated', (m) => updates.push(m))
    const onServer = world.backend.messages.length

    world.clock += 1000
    const row = await alice.pipeline.sendText(bob.user.id, 'are you there')
    await world.settle()

    expect(row).toMatchObject({
      kind: 'text',
      direction: 'out',
      body: 'are you there',
      status: 'waiting',
      createdAt: new Date(world.clock).toISOString(),
    })
    expect(row.serverId).toBeUndefined()
    expect(updates.map((m) => [m.localId, m.status])).toEqual([[row.localId, 'waiting']])
    expect(await alice.stores.messages.get(row.localId)).toMatchObject({
      status: 'waiting',
      body: 'are you there',
    })
    expect((await alice.stores.messages.waiting(bob.user.id)).map((m) => m.localId)).toEqual([
      row.localId,
    ])
    expect(world.backend.messages).toHaveLength(onServer)
    expect((await chat(bob, alice.user.id)).map((m) => m.body)).toEqual(['hello'])
  })

  test('waiting text is delivered after the partner publishes a new bundle', async () => {
    const [alice, bob] = await pair()
    const bobId = bob.user.id
    await alice.pipeline.sendText(bobId, 'hello')
    await world.settle()

    // Bob signs out: his keys are retired and his browser wiped.
    await retire(bob)
    await bob.signOutAndWipe()
    world.clock += 1000
    const waiting = await alice.pipeline.sendText(bobId, 'while you were away')
    expect(waiting.status).toBe('waiting')

    // He signs in again later: a new bundle is published to alice, who sends it now.
    world.clock += 10 * 60 * 1000
    const newBob = await world.start('bob')
    await world.settle()

    const row = (await alice.stores.messages.get(waiting.localId))!
    expect(row).toMatchObject({ status: 'sent', createdAt: waiting.createdAt })
    const server = world.backend.messages.find((m) => m.id === row.serverId)!
    expect(server.createdAt).not.toBe(waiting.createdAt)
    expect(parseEnvelope(server.text!).to).toBe(await newBob.sessions.ownFingerprint())
    expect(await chat(newBob, alice.user.id)).toContainEqual(
      expect.objectContaining({
        serverId: server.id,
        kind: 'text',
        body: 'while you were away',
        createdAt: waiting.createdAt,
      }),
    )
    expect(await alice.stores.messages.waiting()).toEqual([])
  })

  test('retryWaiting keeps order and stops at the first rejection', async () => {
    const [alice, bob] = await pair()
    const bobId = bob.user.id
    await alice.pipeline.sendText(bobId, 'hello')
    await world.settle()
    const restore = await retire(bob)
    const rows: StoredMessage[] = []
    for (const body of ['one', 'two', 'three']) {
      world.clock += 1000
      rows.push(await alice.pipeline.sendText(bobId, body))
    }
    expect(rows.map((r) => r.status)).toEqual(['waiting', 'waiting', 'waiting'])
    restore()
    world.clock += 60_000

    const hub = world.hubs.get(alice.user.id)!
    const real = hub.sendMessage.bind(hub)
    const send = vi
      .spyOn(hub, 'sendMessage')
      .mockImplementationOnce(real)
      .mockImplementationOnce(async () => {
        throw new Error('HubException: recipient-keys-changed: not yet')
      })
    await alice.pipeline.retryWaiting(bobId)
    await world.settle()
    expect(send).toHaveBeenCalledTimes(2)
    expect(await statusOf(alice, rows)).toEqual(['sent', 'waiting', 'waiting'])

    await alice.pipeline.retryWaiting(bobId)
    await world.settle()
    expect(await statusOf(alice, rows)).toEqual(['sent', 'sent', 'sent'])

    const atAlice = await Promise.all(rows.map((r) => alice.stores.messages.get(r.localId)))
    // The original times are kept; the server got them oldest first.
    expect(atAlice.map((m) => m!.createdAt)).toEqual(rows.map((r) => r.createdAt))
    expect(world.backend.messages.slice(-3).map((m) => m.id)).toEqual(
      atAlice.map((m) => m!.serverId),
    )
    const atBob = (await chat(bob, alice.user.id)).filter((m) => m.body !== 'hello')
    expect(atBob.map((m) => [m.body, m.createdAt])).toEqual(rows.map((r) => [r.body, r.createdAt]))
  })

  test('retryWaiting runs once at a time per partner', async () => {
    const [alice, bob] = await pair()
    const bobId = bob.user.id
    await alice.pipeline.sendText(bobId, 'hello')
    await world.settle()
    const restore = await retire(bob)
    const rows = [
      await alice.pipeline.sendText(bobId, 'one'),
      await alice.pipeline.sendText(bobId, 'two'),
    ]
    restore()
    const restart = vi.spyOn(alice.sessions, 'restartSession')

    await Promise.all([alice.pipeline.retryWaiting(bobId), alice.pipeline.retryWaiting(bobId)])
    await world.settle()

    expect(await statusOf(alice, rows)).toEqual(['sent', 'sent'])
    expect(world.backend.messages.filter((m) => m.senderId === alice.user.id)).toHaveLength(3)
    // The second call waited for the first and found nothing left to send.
    expect(restart).toHaveBeenCalledOnce()
    expect((await chat(bob, alice.user.id)).map((m) => m.body)).toEqual(['hello', 'one', 'two'])
  })

  test('sync retries waiting messages', async () => {
    const [alice, bob] = await pair()
    const bobId = bob.user.id
    await alice.pipeline.sendText(bobId, 'hello')
    await world.settle()
    const restore = await retire(bob)
    const waiting = await alice.pipeline.sendText(bobId, 'queued')
    expect(waiting.status).toBe('waiting')
    restore()

    await alice.sync()
    await world.settle()

    expect(await statusOf(alice, [waiting])).toEqual(['sent'])
    expect((await chat(bob, alice.user.id)).map((m) => m.body)).toEqual(['hello', 'queued'])
  })

  test('a future sentAt is ignored', async () => {
    const [alice, bob] = await pair()
    const aliceId = alice.user.id
    const bobId = bob.user.id
    const past = new Date(world.clock - 60_000).toISOString()
    const future = new Date(world.clock + 60 * 60 * 1000).toISOString()
    const posted: [string, string][] = []
    for (const [body, sentAt] of [
      ['from the past', past],
      ['from the future', future],
      ['not a date', 'yesterday'],
    ] as const) {
      const envelope = await alice.sessions.encrypt(bobId, { type: 'text', body, sentAt })
      posted.push([body, world.backend.post(aliceId, bobId, envelope).createdAt])
    }
    await world.settle()

    expect((await chat(bob, aliceId)).map((m) => [m.body, m.createdAt])).toEqual([
      ['from the past', past],
      ['from the future', posted[1]![1]],
      ['not a date', posted[2]![1]],
    ])
  })

  test('a send to a partner with no bundle becomes waiting', async () => {
    const [alice, bob] = await pair()
    const bobId = bob.user.id
    // No session yet, and bob has no bundle: encrypting cannot start one.
    const restore = await retire(bob)
    const png = new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' })

    world.clock += 1000
    const text = await alice.pipeline.sendText(bobId, 'are you there')
    const image = await alice.pipeline.sendImage(bobId, png, 'look')
    world.clock += 1000
    const plain = await alice.pipeline.sendImage(bobId, png)

    expect(text).toMatchObject({ kind: 'text', body: 'are you there', status: 'waiting' })
    expect(image).toMatchObject({
      kind: 'image',
      body: 'look',
      imageUrl: world.backend.imageUploads[0]!.url,
      status: 'waiting',
    })
    // An image without a caption needs no keys.
    expect(plain.status).toBe('sent')
    expect((await alice.stores.messages.waiting(bobId)).map((m) => m.localId)).toEqual([
      text.localId,
      image.localId,
    ])
    expect(await alice.stores.sessions.get(bobId)).toBeUndefined()

    restore()
    await alice.pipeline.retryWaiting(bobId)
    await world.settle()
    expect(await statusOf(alice, [text, image])).toEqual(['sent', 'sent'])
    expect((await chat(bob, alice.user.id)).map((m) => [m.kind, m.body])).toEqual([
      ['text', 'are you there'],
      ['image', 'look'],
      ['image', undefined],
    ])
  })

  test('after a retry finds no bundle, a new send waits too', async () => {
    const [alice, bob] = await pair()
    const bobId = bob.user.id
    await alice.pipeline.sendText(bobId, 'hello')
    await world.settle()
    const restore = await retire(bob)
    world.clock += 1000
    const one = await alice.pipeline.sendText(bobId, 'one')
    expect(one.status).toBe('waiting')

    // The retry drops the session and finds no bundle: still waiting.
    await alice.pipeline.retryWaiting(bobId)
    expect(await statusOf(alice, [one])).toEqual(['waiting'])
    expect(await alice.stores.sessions.get(bobId)).toBeUndefined()

    world.clock += 1000
    const two = await alice.pipeline.sendText(bobId, 'two')
    expect(two).toMatchObject({ status: 'waiting', body: 'two' })

    restore()
    await alice.pipeline.retryWaiting(bobId)
    await world.settle()
    expect(await statusOf(alice, [one, two])).toEqual(['sent', 'sent'])
    expect((await chat(bob, alice.user.id)).map((m) => m.body)).toEqual(['hello', 'one', 'two'])
  })

  test('a resend whose result is lost is matched by its echo and not sent twice', async () => {
    const [alice, bob] = await pair()
    const bobId = bob.user.id
    await alice.pipeline.sendText(bobId, 'hello')
    await world.settle()
    const restore = await retire(bob)
    world.clock += 1000
    const waiting = await alice.pipeline.sendText(bobId, 'one')
    restore()
    world.clock += 60_000

    // The server stores it and echoes it, but the result never comes back.
    const hub = world.hubs.get(alice.user.id)!
    const real = hub.sendMessage.bind(hub)
    vi.spyOn(hub, 'sendMessage').mockImplementationOnce(async (...args) => {
      await real(...args)
      throw new Error('Connection lost')
    })
    await alice.pipeline.retryWaiting(bobId)
    await world.settle()

    const server = lastServerMessage()
    expect(await alice.stores.messages.get(waiting.localId)).toMatchObject({
      status: 'sent',
      serverId: server.id,
      createdAt: waiting.createdAt,
      envelope: server.text,
    })
    // Nothing left to send, and no extra row for the echo.
    await alice.pipeline.retryWaiting(bobId)
    await alice.sync()
    await world.settle()
    expect(world.backend.messages.filter((m) => m.senderId === alice.user.id)).toHaveLength(2)
    expect((await chat(alice, bobId)).map((m) => [m.kind, m.body])).toEqual([
      ['text', 'hello'],
      ['text', 'one'],
    ])
    expect((await chat(bob, alice.user.id)).map((m) => m.body)).toEqual(['hello', 'one'])
  })

  test('after an offline failure the retry re-sends the same envelope', async () => {
    const [alice, bob] = await pair()
    const bobId = bob.user.id
    await alice.pipeline.sendText(bobId, 'hello')
    await world.settle()
    const restore = await retire(bob)
    const rows: StoredMessage[] = []
    for (const body of ['one', 'two']) {
      world.clock += 1000
      rows.push(await alice.pipeline.sendText(bobId, body))
    }
    restore()

    world.backend.failHubSends = 1
    await alice.pipeline.retryWaiting(bobId)
    const first = (await alice.stores.messages.get(rows[0]!.localId))!
    expect(first.status).toBe('waiting')
    expect(first.envelope).toBeDefined()
    expect(await statusOf(alice, rows)).toEqual(['waiting', 'waiting'])

    const restart = vi.spyOn(alice.sessions, 'restartSession')
    await alice.pipeline.retryWaiting(bobId)
    await world.settle()

    expect(restart).not.toHaveBeenCalled()
    expect(await statusOf(alice, rows)).toEqual(['sent', 'sent'])
    const sentOne = (await alice.stores.messages.get(rows[0]!.localId))!
    expect(world.backend.messages.find((m) => m.id === sentOne.serverId)!.text).toBe(first.envelope)
    expect((await chat(bob, alice.user.id)).map((m) => [m.body, m.createdAt])).toEqual([
      ['hello', expect.any(String)],
      ['one', rows[0]!.createdAt],
      ['two', rows[1]!.createdAt],
    ])
  })

  test('a captioned image waits with its URL', async () => {
    const [alice, bob] = await pair()
    const bobId = bob.user.id
    await alice.pipeline.sendText(bobId, 'hello')
    await world.settle()
    const restore = await retire(bob)
    const png = new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' })
    const onServer = world.backend.messages.length

    world.clock += 1000
    const waiting = await alice.pipeline.sendImage(bobId, png, 'look at this')

    const [upload] = world.backend.imageUploads
    expect(waiting).toMatchObject({
      kind: 'image',
      direction: 'out',
      status: 'waiting',
      imageUrl: upload!.url,
      body: 'look at this',
      createdAt: new Date(world.clock).toISOString(),
    })
    expect(waiting.serverId).toBeUndefined()
    expect(await alice.stores.messages.get(waiting.localId)).toMatchObject({
      status: 'waiting',
      imageUrl: upload!.url,
      body: 'look at this',
    })
    expect(world.backend.messages).toHaveLength(onServer)

    // An image without a caption carries no ciphertext: it is not held back.
    const plain = await alice.pipeline.sendImage(bobId, png)
    expect(plain.status).toBe('sent')

    restore()
    world.clock += 60_000
    await alice.pipeline.retryWaiting(bobId)
    await world.settle()

    const row = (await alice.stores.messages.get(waiting.localId))!
    expect(row).toMatchObject({ status: 'sent', createdAt: waiting.createdAt })
    const server = world.backend.messages.find((m) => m.id === row.serverId)!
    expect(server.imageUrl).toBe(upload!.url)
    // Uploaded once; the retry sends the same URL.
    expect(world.backend.imageUploads).toHaveLength(2)
    expect(await bob.stores.messages.getByServerId(server.id)).toMatchObject({
      kind: 'image',
      imageUrl: upload!.url,
      body: 'look at this',
      createdAt: waiting.createdAt,
    })
  })

  test('only resent payloads carry sentAt', async () => {
    const [alice, bob] = await pair()
    const bobId = bob.user.id
    const png = new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' })
    const decrypt = vi.spyOn(bob.sessions, 'decrypt')
    await alice.pipeline.sendText(bobId, 'first')
    await alice.pipeline.sendImage(bobId, png, 'caption')
    await world.settle()
    const restore = await retire(bob)
    world.clock += 1000
    const waiting = await alice.pipeline.sendText(bobId, 'resent')
    restore()
    world.clock += 60_000
    await alice.pipeline.retryWaiting(bobId)
    await world.settle()

    const payloads = await Promise.all(
      decrypt.mock.results.map(async (r) => (await r.value).payload),
    )
    expect(payloads).toEqual([
      { type: 'text', body: 'first' },
      { type: 'text', body: 'caption' },
      { type: 'text', body: 'resent', sentAt: waiting.createdAt },
    ])
  })

  test('a fast reply is ordered by server time, not by a lagging sender clock', async () => {
    const alice = await world.start('alice')
    // Bob's estimate of server time runs 2 s behind.
    const bob = await world.start('bob', { serverNow: () => world.clock - 2000 })
    await world.settle()

    await alice.pipeline.sendText(bob.user.id, 'question')
    await world.settle()
    world.clock += 100
    await bob.pipeline.sendText(alice.user.id, 'answer')
    await world.settle()

    for (const [client, partner] of [
      [alice, bob],
      [bob, alice],
    ] as const) {
      const rows = await chat(client, partner.user.id)
      expect(rows.map((m) => m.body)).toEqual(['question', 'answer'])
      expect(rows.map((m) => m.createdAt)).toEqual(world.backend.messages.map((m) => m.createdAt))
    }
  })
})
