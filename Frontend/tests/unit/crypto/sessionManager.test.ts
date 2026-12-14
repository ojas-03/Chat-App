import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import {
  InvalidEnvelopeError,
  parseEnvelope,
  serializeEnvelope,
  type Envelope,
  type Payload,
} from '@/core/crypto/envelope'
import { KeyManager } from '@/core/crypto/keyManager'
import { DecryptError, randomBytes } from '@/core/crypto/primitives'
import { DuplicateMessageError } from '@/core/crypto/ratchet'
import {
  NoBundleError,
  NoSessionError,
  SessionManager,
  StaleDeviceError,
} from '@/core/crypto/sessionManager'
import { InvalidSignatureError } from '@/core/crypto/x3dh'
import { identityFingerprint } from '@/core/crypto/fingerprint'
import { b64u } from '@/core/encoding'
import { deleteUserDatabase, openUserDatabase } from '@/core/storage/db'
import { Sealer } from '@/core/storage/sealing'
import { createStores, type Stores } from '@/core/storage/stores'
import { FakeKeyServer } from '../fakes/keyServer'

const T0 = 1_800_000_000_000
const DAY = 24 * 60 * 60 * 1000

type Party = {
  id: string
  stores: Stores
  km: KeyManager
  sm: SessionManager
  identity: string
  events: { identityChanged: string[]; staleDevice: number; prekeyUsed: number }
}

let server: FakeKeyServer
let run = 0
let clock = T0
let opened: string[] = []

beforeEach(() => {
  run += 1
  clock = T0
  server = new FakeKeyServer()
  opened = []
})

afterEach(async () => {
  for (const name of opened) await deleteUserDatabase(name)
})

/** A device of `userId` with its own database (`device` lets one account have two devices). */
async function party(userId: string, device = userId): Promise<Party> {
  const dbName = `sm-${run}-${device}`
  opened.push(dbName)
  const db = await openUserDatabase(dbName)
  const stores = createStores(db, await Sealer.forDatabase(db))
  const api = server.api(userId)
  const km = new KeyManager(userId, stores, api, () => clock)
  const { identityPublic } = await km.ensureKeys()
  const sm = new SessionManager(userId, stores, api, km, () => clock)
  const events = { identityChanged: [] as string[], staleDevice: 0, prekeyUsed: 0 }
  sm.on('identityChanged', (p) => events.identityChanged.push(p))
  sm.on('staleDevice', () => (events.staleDevice += 1))
  sm.on('prekeyUsed', () => (events.prekeyUsed += 1))
  return { id: userId, stores, km, sm, identity: b64u.encode(identityPublic), events }
}

const text = (body: string): Payload => ({ type: 'text', body })

function edit(envelope: string, fn: (e: Envelope) => void): string {
  const e = parseEnvelope(envelope)
  fn(e)
  return serializeEnvelope(e)
}

function corrupt(envelope: string): string {
  return edit(envelope, (e) => {
    const c = b64u.decode(e.c)
    c[c.length - 1]! ^= 1
    e.c = b64u.encode(c)
  })
}

async function send(from: Party, to: Party, body: string): Promise<string> {
  const env = await from.sm.encrypt(to.id, text(body))
  expect((await to.sm.decrypt(from.id, env)).payload).toEqual(text(body))
  return env
}

describe('establishing sessions', () => {
  test('first message is a prekey envelope and bob decrypts it', async () => {
    const alice = await party('alice')
    const bob = await party('bob')

    const env = await alice.sm.encrypt(bob.id, text('hi'))
    const parsed = parseEnvelope(env)
    expect(parsed.t).toBe('prekey')
    expect(parsed.x3dh).toMatchObject({ ik: alice.identity, rik: bob.identity })
    expect(parsed.x3dh?.opk).toBeTypeOf('number')

    const out = await bob.sm.decrypt(alice.id, env)
    expect(out.payload).toEqual(text('hi'))
    expect(out.ratchetKey).toBe(`${parsed.h.dh}:${parsed.h.n}`)
    expect(bob.events.prekeyUsed).toBe(1)
    expect(await bob.stores.identities.get(alice.id)).toEqual({
      identityKey: alice.identity,
      verified: false,
    })
    expect(await alice.stores.identities.get(bob.id)).toEqual({
      identityKey: bob.identity,
      verified: false,
    })
    expect(alice.events.identityChanged).toEqual([])
    expect(bob.events.identityChanged).toEqual([])
  })

  test('alice keeps sending prekey envelopes until bob replies', async () => {
    const alice = await party('alice')
    const bob = await party('bob')

    const e1 = await send(alice, bob, 'one')
    const e2 = await send(alice, bob, 'two')
    expect(parseEnvelope(e1).t).toBe('prekey')
    expect(parseEnvelope(e2).t).toBe('prekey')
    expect(parseEnvelope(e2).x3dh).toEqual(parseEnvelope(e1).x3dh)

    const reply = await send(bob, alice, 'reply')
    expect(parseEnvelope(reply).t).toBe('msg')

    const e3 = await send(alice, bob, 'three')
    expect(parseEnvelope(e3).t).toBe('msg')
    expect((await alice.stores.sessions.get(bob.id))?.pendingPrekey).toBeNull()
  })

  test('three prekey messages from the same X3DH create only one session at bob', async () => {
    const alice = await party('alice')
    const bob = await party('bob')

    const envs = [
      await alice.sm.encrypt(bob.id, text('1')),
      await alice.sm.encrypt(bob.id, text('2')),
      await alice.sm.encrypt(bob.id, text('3')),
    ]
    const opk = parseEnvelope(envs[0]!).x3dh!.opk!
    const get = vi.spyOn(bob.stores.keys, 'getOneTimePrekey')
    // Out of order, so the session is created from a later message.
    for (const i of [1, 0, 2]) {
      expect((await bob.sm.decrypt(alice.id, envs[i]!)).payload).toEqual(text(String(i + 1)))
    }
    expect(get).toHaveBeenCalledTimes(1)
    expect(await bob.stores.keys.getOneTimePrekey(opk)).toBeUndefined()
    expect(bob.events.prekeyUsed).toBe(1)
    const record = await bob.stores.sessions.get(alice.id)
    expect(record?.previous).toEqual([])
    expect(record?.active.initEk).toBe(parseEnvelope(envs[0]!).x3dh!.ek)
  })

  test('simultaneous initiation: both sides can still read each other', async () => {
    const alice = await party('alice')
    const bob = await party('bob')

    const a1 = await alice.sm.encrypt(bob.id, text('a1'))
    const b1 = await bob.sm.encrypt(alice.id, text('b1'))
    expect((await alice.sm.decrypt(bob.id, b1)).payload).toEqual(text('b1'))
    expect((await bob.sm.decrypt(alice.id, a1)).payload).toEqual(text('a1'))

    for (let round = 0; round < 3; round++) {
      await send(alice, bob, `a${round + 2}`)
      await send(bob, alice, `b${round + 2}`)
    }
  })

  test('session without one-time prekey when the server has none left', async () => {
    const alice = await party('alice')
    const bob = await party('bob')
    server.bundles.get(bob.id)!.oneTimePrekeys.length = 0

    const env = await alice.sm.encrypt(bob.id, text('no opk'))
    expect(parseEnvelope(env).x3dh?.opk).toBeUndefined()
    const get = vi.spyOn(bob.stores.keys, 'getOneTimePrekey')
    expect((await bob.sm.decrypt(alice.id, env)).payload).toEqual(text('no opk'))
    expect(get).not.toHaveBeenCalled()
    await send(bob, alice, 'reply')
  })

  test('a prekey message queued for a device offline 40 days decrypts after it rotates', async () => {
    const alice = await party('alice')
    const bob = await party('bob')
    const queued = await alice.sm.encrypt(bob.id, text('sent while bob was away'))

    clock = T0 + 40 * DAY
    await bob.km.rotateSignedPrekeyIfDue()
    expect(server.bundles.get(bob.id)!.signedPrekeyId).not.toBe(parseEnvelope(queued).x3dh!.spk)

    expect((await bob.sm.decrypt(alice.id, queued)).payload).toEqual(
      text('sent while bob was away'),
    )
    await send(bob, alice, 'back online')
  })

  test('encrypt throws NoBundleError when the partner has no bundle', async () => {
    const alice = await party('alice')
    await expect(alice.sm.encrypt('nobody', text('x'))).rejects.toBeInstanceOf(NoBundleError)
    expect(await alice.stores.sessions.get('nobody')).toBeUndefined()
    expect(await alice.stores.identities.get('nobody')).toBeUndefined()
  })

  test('bundle with bad signature is refused', async () => {
    const alice = await party('alice')
    const bob = await party('bob')
    const bundle = server.bundles.get(bob.id)!
    const sig = b64u.decode(bundle.signedPrekeySignature)
    sig[0]! ^= 1
    bundle.signedPrekeySignature = b64u.encode(sig)

    await expect(alice.sm.encrypt(bob.id, text('x'))).rejects.toBeInstanceOf(InvalidSignatureError)
    expect(await alice.stores.sessions.get(bob.id)).toBeUndefined()
    expect(await alice.stores.identities.get(bob.id)).toBeUndefined()
  })
})

describe('envelope v2', () => {
  test('encrypt addresses the partner by identity fingerprint', async () => {
    const alice = await party('alice')
    const bob = await party('bob')
    const expected = await identityFingerprint(b64u.decode(bob.identity))

    const first = await alice.sm.encrypt(bob.id, text('hi'))
    expect(parseEnvelope(first)).toMatchObject({ v: 2, to: expected })
    expect(alice.sm.recipientOf(first)).toBe(expected)
    await bob.sm.decrypt(alice.id, first)
    const reply = await bob.sm.encrypt(alice.id, text('yo'))
    expect(bob.sm.recipientOf(reply)).toBe(await alice.sm.ownFingerprint())
    expect(await alice.sm.ownFingerprint()).toBe(
      await identityFingerprint(b64u.decode(alice.identity)),
    )
    expect(alice.sm.recipientOf('not json')).toBeUndefined()
  })

  test('restartSession keeps the identity, emits nothing, and the next encrypt is a new X3DH', async () => {
    const alice = await party('alice')
    const bob = await party('bob')
    await send(alice, bob, 'one')
    await alice.sm.restartSession(bob.id)
    expect(await alice.stores.sessions.get(bob.id)).toBeUndefined()
    expect(await alice.stores.identities.get(bob.id)).toEqual({
      identityKey: bob.identity,
      verified: false,
    })
    const env = await alice.sm.encrypt(bob.id, text('two'))
    expect(parseEnvelope(env).t).toBe('prekey')
    expect(alice.events.identityChanged).toEqual([])
    expect((await bob.sm.decrypt(alice.id, env)).payload).toEqual(text('two'))
  })
})

describe('identity changes', () => {
  test('identity change from a new bundle emits identityChanged and resets verified', async () => {
    const alice = await party('alice')
    const bob = await party('bob')
    await send(alice, bob, 'hello')
    await alice.stores.identities.put(bob.id, { identityKey: bob.identity, verified: true })
    await alice.stores.sessions.delete(bob.id)

    const bob2 = await party('bob', 'bob-new-device')
    expect(bob2.identity).not.toBe(bob.identity)

    await send(alice, bob2, 'to the new device')
    expect(alice.events.identityChanged).toEqual([bob.id])
    expect(await alice.stores.identities.get(bob.id)).toEqual({
      identityKey: bob2.identity,
      verified: false,
    })
  })

  test('identity change from a prekey message emits identityChanged and replaces the session', async () => {
    const alice = await party('alice')
    const bob = await party('bob')
    await send(alice, bob, 'hello')
    await send(bob, alice, 'hi')
    await alice.stores.identities.put(bob.id, { identityKey: bob.identity, verified: true })

    const bob2 = await party('bob', 'bob-new-device')
    await send(bob2, alice, 'from the new device')
    expect(alice.events.identityChanged).toEqual([bob.id])
    expect(await alice.stores.identities.get(bob.id)).toEqual({
      identityKey: bob2.identity,
      verified: false,
    })
    const record = await alice.stores.sessions.get(bob.id)
    expect(record?.partnerIdentityKey).toBe(bob2.identity)
    expect(record?.previous).toHaveLength(1)
    await send(alice, bob2, 'reply')
  })

  test('resetSession drops the session and identity, and the next bundle is first use', async () => {
    const alice = await party('alice')
    const bob = await party('bob')
    await send(alice, bob, 'hello')
    await alice.stores.identities.put(bob.id, { identityKey: bob.identity, verified: true })

    await alice.sm.resetSession(bob.id)
    expect(alice.events.identityChanged).toEqual([bob.id])
    expect(await alice.stores.sessions.get(bob.id)).toBeUndefined()
    expect(await alice.stores.identities.get(bob.id)).toBeUndefined()

    const env = await alice.sm.encrypt(bob.id, text('again'))
    expect(parseEnvelope(env).t).toBe('prekey')
    expect(alice.events.identityChanged).toEqual([bob.id])
    expect(await alice.stores.identities.get(bob.id)).toEqual({
      identityKey: bob.identity,
      verified: false,
    })
    expect((await bob.sm.decrypt(alice.id, env)).payload).toEqual(text('again'))
  })

  test('prekey message for another identity of this account throws StaleDeviceError', async () => {
    const oldAlice = await party('alice', 'alice-old')
    await party('alice', 'alice-new')
    const bob = await party('bob')

    const env = await bob.sm.encrypt('alice', text('for the new device'))
    const take = vi.spyOn(oldAlice.stores.keys, 'getOneTimePrekey')
    const getSpk = vi.spyOn(oldAlice.stores.keys, 'getSignedPrekey')
    await expect(oldAlice.sm.decrypt(bob.id, env)).rejects.toBeInstanceOf(StaleDeviceError)
    expect(oldAlice.events.staleDevice).toBe(1)
    expect(take).not.toHaveBeenCalled()
    expect(getSpk).not.toHaveBeenCalled()
    expect(await oldAlice.stores.sessions.get(bob.id)).toBeUndefined()
  })
})

describe('decrypting', () => {
  test('in-flight message from a previous session still decrypts', async () => {
    const alice = await party('alice')
    const bob = await party('bob')
    await send(alice, bob, 'hello')
    await send(bob, alice, 'hi')

    const inFlight = await bob.sm.encrypt(alice.id, text('sent before the reset'))
    await bob.sm.resetSession(alice.id)
    const fresh = await send(bob, alice, 'new session')
    const before = await alice.stores.sessions.get(bob.id)
    expect(before?.previous).toHaveLength(1)
    expect(before?.active.initEk).toBe(parseEnvelope(fresh).x3dh!.ek)

    const out = await alice.sm.decrypt(bob.id, inFlight)
    expect(out.payload).toEqual(text('sent before the reset'))
    const after = await alice.stores.sessions.get(bob.id)
    expect(after?.active.initEk).toBe(before?.active.initEk)
    expect(after?.previous).toHaveLength(1)

    await expect(alice.sm.decrypt(bob.id, inFlight)).rejects.toBeInstanceOf(DuplicateMessageError)
  })

  test('previous keeps at most 5 sessions', async () => {
    const alice = await party('alice')
    const bob = await party('bob')
    for (let i = 0; i < 7; i++) {
      await bob.sm.resetSession(alice.id)
      await send(bob, alice, `session ${i}`)
    }
    const record = await alice.stores.sessions.get(bob.id)
    expect(record?.previous).toHaveLength(5)
  })

  test('duplicate envelope throws DuplicateMessageError', async () => {
    const alice = await party('alice')
    const bob = await party('bob')
    const prekey = await send(alice, bob, 'first')
    await expect(bob.sm.decrypt(alice.id, prekey)).rejects.toBeInstanceOf(DuplicateMessageError)

    await send(bob, alice, 'reply')
    const msg = await send(alice, bob, 'second')
    expect(parseEnvelope(msg).t).toBe('msg')
    await expect(bob.sm.decrypt(alice.id, msg)).rejects.toBeInstanceOf(DuplicateMessageError)
  })

  test('msg envelope with no session or that no session can open throws DecryptError', async () => {
    const alice = await party('alice')
    const bob = await party('bob')
    await send(alice, bob, 'hello')
    await send(bob, alice, 'hi')
    const msg = await alice.sm.encrypt(bob.id, text('x'))

    const carol = await party('carol')
    await expect(carol.sm.decrypt(alice.id, msg)).rejects.toBeInstanceOf(DecryptError)

    const before = await bob.stores.sessions.get(alice.id)
    await expect(bob.sm.decrypt(alice.id, corrupt(msg))).rejects.toBeInstanceOf(DecryptError)
    const tooFar = edit(msg, (e) => (e.h.n = 5000))
    await expect(bob.sm.decrypt(alice.id, tooFar)).rejects.toBeInstanceOf(DecryptError)
    expect(await bob.stores.sessions.get(alice.id)).toEqual(before)
    expect((await bob.sm.decrypt(alice.id, msg)).payload).toEqual(text('x'))
  })

  test('invalid envelope text throws InvalidEnvelopeError', async () => {
    const bob = await party('bob')
    await expect(bob.sm.decrypt('alice', '{"v":2}')).rejects.toBeInstanceOf(InvalidEnvelopeError)
  })

  test('a forged or corrupted prekey message leaves the existing session working', async () => {
    const alice = await party('alice')
    const bob = await party('bob')
    const mallory = await party('mallory')
    await send(alice, bob, 'hello')
    await send(bob, alice, 'hi')
    const sessionBefore = await bob.stores.sessions.get(alice.id)
    const identityBefore = await bob.stores.identities.get(alice.id)

    // Mallory's own identity in a prekey message relayed as if from alice, with a broken ciphertext.
    const forged = corrupt(await mallory.sm.encrypt(bob.id, text('trust me')))
    await expect(bob.sm.decrypt(alice.id, forged)).rejects.toBeInstanceOf(DecryptError)
    expect(await bob.stores.identities.get(alice.id)).toEqual(identityBefore)

    // A genuine new prekey message from alice whose ciphertext was damaged in transit.
    const aliceRecord = await alice.stores.sessions.get(bob.id)
    await alice.stores.sessions.delete(bob.id)
    const damaged = corrupt(await alice.sm.encrypt(bob.id, text('damaged')))
    await alice.stores.sessions.put(aliceRecord!)
    await expect(bob.sm.decrypt(alice.id, damaged)).rejects.toBeInstanceOf(DecryptError)

    // Malformed keys and missing prekeys (mallory's one-time prekey was consumed above).
    const valid = await mallory.sm.encrypt(bob.id, text('again'))
    const zeroEk = edit(valid, (e) => {
      e.x3dh!.ek = b64u.encode(new Uint8Array(32))
      delete e.x3dh!.opk
    })
    const noSpk = edit(valid, (e) => (e.x3dh!.spk = 999_999))
    const noOpk = edit(valid, (e) => (e.x3dh!.opk = 999_999))
    for (const env of [zeroEk, noSpk, noOpk]) {
      await expect(bob.sm.decrypt(alice.id, env)).rejects.toBeInstanceOf(DecryptError)
    }

    expect(await bob.stores.sessions.get(alice.id)).toEqual(sessionBefore)
    expect(await bob.stores.identities.get(alice.id)).toEqual(identityBefore)
    expect(bob.events.identityChanged).toEqual([])
    expect(bob.events.prekeyUsed).toBe(1)

    // Bob still talks to alice in the old session.
    const reply = await bob.sm.encrypt(alice.id, text('still here'))
    expect(parseEnvelope(reply).t).toBe('msg')
    expect((await alice.sm.decrypt(bob.id, reply)).payload).toEqual(text('still here'))
  })
})

describe('committing', () => {
  const failingCommit = (message: string) => async () => {
    throw new Error(message)
  }

  test('a failed commit leaves session, identity and one-time prekey as they were', async () => {
    const alice = await party('alice')
    const bob = await party('bob')
    const env = await alice.sm.encrypt(bob.id, text('first'))
    const opk = parseEnvelope(env).x3dh!.opk!

    await expect(bob.sm.decrypt(alice.id, env, failingCommit('disk full'))).rejects.toThrow(
      'disk full',
    )
    expect(await bob.stores.sessions.get(alice.id)).toBeUndefined()
    expect(await bob.stores.identities.get(alice.id)).toBeUndefined()
    expect(await bob.stores.keys.getOneTimePrekey(opk)).toBeDefined()
    expect(bob.events.prekeyUsed).toBe(0)

    // The same envelope decrypts once a commit succeeds.
    expect((await bob.sm.decrypt(alice.id, env)).payload).toEqual(text('first'))
    expect(bob.events.prekeyUsed).toBe(1)
    expect(await bob.stores.keys.getOneTimePrekey(opk)).toBeUndefined()

    // In an established session a failed commit does not advance the ratchet either.
    await send(bob, alice, 'reply')
    const msg = await alice.sm.encrypt(bob.id, text('second'))
    const before = await bob.stores.sessions.get(alice.id)
    await expect(bob.sm.decrypt(alice.id, msg, failingCommit('closed'))).rejects.toThrow('closed')
    expect(await bob.stores.sessions.get(alice.id)).toEqual(before)
    expect((await bob.sm.decrypt(alice.id, msg)).payload).toEqual(text('second'))
  })

  test('a failed encrypt commit stores no session and emits nothing', async () => {
    const alice = await party('alice')
    const bob = await party('bob')
    await alice.stores.identities.put(bob.id, { identityKey: 'an older key', verified: true })
    await expect(alice.sm.encrypt(bob.id, text('x'), failingCommit('closed'))).rejects.toThrow(
      'closed',
    )
    expect(await alice.stores.sessions.get(bob.id)).toBeUndefined()
    expect((await alice.stores.identities.get(bob.id))?.identityKey).toBe('an older key')
    expect(alice.events.identityChanged).toEqual([])
  })

  test('a forged prekey message naming the next one-time prekey does not burn it', async () => {
    const alice = await party('alice')
    const bob = await party('bob')
    const mallory = await party('mallory')
    const carol = await party('carol')
    const bundle = server.bundles.get(bob.id)!
    const nextOpk = bundle.oneTimePrekeys[0]!.keyId

    // Mallory needs nothing from the server: a random ephemeral key and the id she expects next.
    const template = await mallory.sm.encrypt(carol.id, text('let me in'))
    const forged = edit(template, (e) => {
      e.x3dh = {
        ...e.x3dh!,
        rik: bob.identity,
        spk: bundle.signedPrekeyId,
        opk: nextOpk,
        ek: b64u.encode(randomBytes(32)),
      }
    })
    await expect(bob.sm.decrypt(mallory.id, forged)).rejects.toBeInstanceOf(DecryptError)
    expect(await bob.stores.keys.getOneTimePrekey(nextOpk)).toBeDefined()

    // Alice is handed that one-time prekey next, and her session works.
    const env = await alice.sm.encrypt(bob.id, text('hello bob'))
    expect(parseEnvelope(env).x3dh!.opk).toBe(nextOpk)
    expect((await bob.sm.decrypt(alice.id, env)).payload).toEqual(text('hello bob'))
    await send(bob, alice, 'hi alice')
  })

  test('a msg envelope with no session throws NoSessionError', async () => {
    const alice = await party('alice')
    const bob = await party('bob')
    await send(alice, bob, 'hello')
    await send(bob, alice, 'hi')
    const msg = await alice.sm.encrypt(bob.id, text('x'))
    await bob.sm.resetSession(alice.id)
    await expect(bob.sm.decrypt(alice.id, msg)).rejects.toBeInstanceOf(NoSessionError)
  })

  test('a new outbound session runs the beforeNewSession check, and it can refuse', async () => {
    const bob = await party('bob')
    const db = await openUserDatabase(`sm-${run}-gated`)
    opened.push(`sm-${run}-gated`)
    const stores = createStores(db, await Sealer.forDatabase(db))
    const api = server.api('gated')
    const km = new KeyManager('gated', stores, api, () => clock)
    await km.ensureKeys()
    let refuse = false
    const checks: number[] = []
    const sm = new SessionManager(
      'gated',
      stores,
      api,
      km,
      () => clock,
      async () => {
        checks.push(clock)
        if (refuse) throw new StaleDeviceError()
      },
    )

    refuse = true
    await expect(sm.encrypt(bob.id, text('x'))).rejects.toBeInstanceOf(StaleDeviceError)
    expect(server.fetches.filter((f) => f.target === bob.id)).toHaveLength(0)
    refuse = false
    await sm.encrypt(bob.id, text('y'))
    await sm.encrypt(bob.id, text('z')) // existing session: no check
    expect(checks).toHaveLength(2)
  })
})
