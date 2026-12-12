import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { ApiError } from '@/core/api/http'
import { KeyManager, StaleDeviceError } from '@/core/crypto/keyManager'
import { verify } from '@/core/crypto/primitives'
import { b64u, bytesEqual } from '@/core/encoding'
import { deleteUserDatabase, openUserDatabase } from '@/core/storage/db'
import { Sealer } from '@/core/storage/sealing'
import { createStores, type Stores } from '@/core/storage/stores'
import { FakeKeyServer } from '../fakes/keyServer'

const T0 = 1_800_000_000_000
const DAY = 24 * 60 * 60 * 1000

let userId: string
let counter = 0
let clock: number
let server: FakeKeyServer
let stores: Stores
let km: KeyManager

beforeEach(async () => {
  userId = `km-${++counter}`
  clock = T0
  server = new FakeKeyServer()
  const db = await openUserDatabase(userId)
  stores = createStores(db, await Sealer.forDatabase(db))
  km = new KeyManager(userId, stores, server.api(userId), () => clock)
})

afterEach(async () => {
  await deleteUserDatabase(userId)
  await deleteUserDatabase(`${userId}-other`)
})

/** Another browser of the same account: its own database and a new identity, uploaded. */
async function otherDevice(): Promise<string> {
  const db = await openUserDatabase(`${userId}-other`)
  const stores = createStores(db, await Sealer.forDatabase(db))
  const other = new KeyManager(userId, stores, server.api(userId), () => clock)
  return b64u.encode((await other.ensureKeys()).identityPublic)
}

/** Someone else fetches `count` of this user's one-time prekeys. */
async function drain(count: number): Promise<void> {
  const api = server.api('someone-else')
  for (let i = 0; i < count; i++) await api.fetchBundle(userId)
}

const ownChecks = () => server.fetches.filter((f) => f.by === userId && f.target === userId)

function signatureValid(req: (typeof server.uploads)[number]['req']): boolean {
  return verify(
    b64u.decode(req.identityPublicKey),
    b64u.decode(req.signedPrekey),
    b64u.decode(req.signedPrekeySignature),
  )
}

test('ensureKeys creates and uploads 100 one-time prekeys once', async () => {
  const first = await km.ensureKeys()
  expect(first.created).toBe(true)
  expect(first.createdAt).toBe(T0)
  expect(server.uploads).toHaveLength(1)
  const { req } = server.uploads[0]!
  expect(req.identityPublicKey).toBe(b64u.encode(first.identityPublic))
  expect(signatureValid(req)).toBe(true)
  expect(new Set(req.oneTimePrekeys.map((k) => k.keyId)).size).toBe(100)
  expect(server.remaining(userId)).toBe(100)

  // The uploaded public keys match private keys kept locally.
  const otp = req.oneTimePrekeys[0]!
  const local = await stores.keys.takeOneTimePrekey(otp.keyId)
  expect(local && b64u.encode(local.publicKey)).toBe(otp.publicKey)
  const spk = await stores.keys.getSignedPrekey(req.signedPrekeyId)
  expect(spk && b64u.encode(spk.publicKey)).toBe(req.signedPrekey)

  clock += DAY
  const second = await km.ensureKeys()
  expect(second.created).toBe(false)
  expect(bytesEqual(second.identityPublic, first.identityPublic)).toBe(true)
  expect(second.createdAt).toBe(T0)
  expect(server.uploads).toHaveLength(1)
})

test('ensureKeys retries the upload after a failure without creating new keys', async () => {
  server.failUploads = 1
  await expect(km.ensureKeys()).rejects.toBeInstanceOf(ApiError)
  expect(server.uploads).toHaveLength(0)
  const saved = await stores.keys.getOwnKeys()
  expect(saved?.bundleUploaded).toBe(false)

  const retry = await km.ensureKeys()
  expect(retry.created).toBe(false)
  expect(bytesEqual(retry.identityPublic, saved!.identity.publicKey)).toBe(true)
  expect(server.uploads).toHaveLength(1)
  expect(server.uploads[0]!.req.identityPublicKey).toBe(b64u.encode(saved!.identity.publicKey))
  expect(server.remaining(userId)).toBe(100)
  expect((await stores.keys.getOwnKeys())?.bundleUploaded).toBe(true)

  // Every uploaded one-time prekey has its private key stored locally.
  for (const k of server.uploads[0]!.req.oneTimePrekeys) {
    const local = await stores.keys.takeOneTimePrekey(k.keyId)
    expect(local && b64u.encode(local.publicKey)).toBe(k.publicKey)
  }

  await km.ensureKeys()
  expect(server.uploads).toHaveLength(1)
})

test('topUpPrekeys uploads up to 100 when server count < 20', async () => {
  await km.ensureKeys()
  const api = server.api('someone-else')
  for (let i = 0; i < 80; i++) await api.fetchBundle(userId)
  expect(server.remaining(userId)).toBe(20)

  await km.topUpPrekeys()
  expect(server.uploads).toHaveLength(1)
  // No upload, so no check against the server either.
  expect(ownChecks()).toHaveLength(0)

  await api.fetchBundle(userId)
  await km.topUpPrekeys()
  expect(server.uploads).toHaveLength(2)
  const { req } = server.uploads[1]!
  expect(req.oneTimePrekeys).toHaveLength(81)
  const firstIds = new Set(server.uploads[0]!.req.oneTimePrekeys.map((k) => k.keyId))
  expect(req.oneTimePrekeys.some((k) => firstIds.has(k.keyId))).toBe(false)
  expect(signatureValid(req)).toBe(true)
  // The identity check before the upload consumed one of our own.
  expect(ownChecks()).toHaveLength(1)
  expect(server.remaining(userId)).toBe(99)

  const last = req.oneTimePrekeys.at(-1)!
  const local = await stores.keys.takeOneTimePrekey(last.keyId)
  expect(local && b64u.encode(local.publicKey)).toBe(last.publicKey)
})

test('concurrent top-ups never reuse prekey ids', async () => {
  await km.ensureKeys()
  const api = server.api('someone-else')
  for (let i = 0; i < 95; i++) await api.fetchBundle(userId)

  // The fake server rejects a reused id with 409, so both must succeed with distinct ids.
  await Promise.all([km.topUpPrekeys(), km.topUpPrekeys()])
  expect(server.uploads).toHaveLength(2)
  // 100 minus the one-time prekey the identity check consumed.
  expect(server.remaining(userId)).toBe(99)
})

test('rotateSignedPrekeyIfDue rotates after 7 days and keeps the old key 30 days', async () => {
  await km.ensureKeys()
  const firstId = server.uploads[0]!.req.signedPrekeyId

  clock = T0 + 7 * DAY - 1
  await km.rotateSignedPrekeyIfDue()
  expect(server.uploads).toHaveLength(1)

  clock = T0 + 7 * DAY
  await km.rotateSignedPrekeyIfDue()
  expect(server.uploads).toHaveLength(2)
  const rotated = server.uploads[1]!.req
  expect(rotated.signedPrekeyId).not.toBe(firstId)
  expect(rotated.identityPublicKey).toBe(server.uploads[0]!.req.identityPublicKey)
  expect(rotated.oneTimePrekeys).toEqual([])
  expect(signatureValid(rotated)).toBe(true)
  // The identity check before the upload consumed one of our own one-time prekeys.
  expect(ownChecks()).toHaveLength(1)
  expect(server.remaining(userId)).toBe(99)
  const current = await stores.keys.getSignedPrekey(rotated.signedPrekeyId)
  expect(current && b64u.encode(current.publicKey)).toBe(rotated.signedPrekey)
  expect(await stores.keys.getSignedPrekey(firstId)).toBeDefined()

  // The first key was retired at day 7, so it is kept until day 37 (created + 30 is not the rule).
  clock = T0 + 20 * DAY
  await km.rotateSignedPrekeyIfDue()
  expect(server.uploads).toHaveLength(3)
  expect(await stores.keys.getSignedPrekey(firstId)).toBeDefined()

  clock = T0 + 37 * DAY
  await km.rotateSignedPrekeyIfDue()
  expect(server.uploads).toHaveLength(4)
  expect(await stores.keys.getSignedPrekey(firstId)).toBeDefined()

  clock = T0 + 37 * DAY + 1
  await km.rotateSignedPrekeyIfDue()
  expect(server.uploads).toHaveLength(4)
  expect(await stores.keys.getSignedPrekey(firstId)).toBeUndefined()
  expect(await stores.keys.getSignedPrekey(rotated.signedPrekeyId)).toBeDefined()
  const own = await stores.keys.getOwnKeys()
  expect(await stores.keys.getSignedPrekey(own!.signedPrekeyId)).toBeDefined()
})

test('a device offline for 40 days keeps its old signed prekey for 30 days after rotating', async () => {
  await km.ensureKeys()
  const oldId = server.uploads[0]!.req.signedPrekeyId

  clock = T0 + 40 * DAY
  await km.rotateSignedPrekeyIfDue()
  expect(server.uploads).toHaveLength(2)
  expect(server.uploads[1]!.req.signedPrekeyId).not.toBe(oldId)
  expect(await stores.keys.getSignedPrekey(oldId)).toBeDefined()

  clock = T0 + 70 * DAY
  await km.rotateSignedPrekeyIfDue()
  expect(await stores.keys.getSignedPrekey(oldId)).toBeDefined()

  clock = T0 + 70 * DAY + 1
  await km.rotateSignedPrekeyIfDue()
  expect(await stores.keys.getSignedPrekey(oldId)).toBeUndefined()
})

test('a failed rotation upload is retried on the next check', async () => {
  await km.ensureKeys()
  clock = T0 + 7 * DAY
  server.failUploads = 1
  await expect(km.rotateSignedPrekeyIfDue()).rejects.toBeInstanceOf(ApiError)

  clock += 1000
  await km.rotateSignedPrekeyIfDue()
  expect(server.uploads).toHaveLength(2)
  const own = await stores.keys.getOwnKeys()
  expect(server.uploads[1]!.req.signedPrekeyId).toBe(own!.signedPrekeyId)
  expect(own!.bundleUploaded).toBe(true)
})

describe('a device replaced by a newer sign-in', () => {
  test('topUpPrekeys does not re-upload the old identity and reports StaleDeviceError', async () => {
    await km.ensureKeys()
    const current = await otherDevice()
    await drain(81)
    const uploads = server.uploads.length

    await expect(km.topUpPrekeys()).rejects.toBeInstanceOf(StaleDeviceError)
    expect(server.uploads).toHaveLength(uploads)
    expect(server.bundles.get(userId)?.identityPublicKey).toBe(current)
  })

  test('rotateSignedPrekeyIfDue does not re-upload the old identity', async () => {
    await km.ensureKeys()
    const current = await otherDevice()
    clock = T0 + 7 * DAY
    const uploads = server.uploads.length

    await expect(km.rotateSignedPrekeyIfDue()).rejects.toBeInstanceOf(StaleDeviceError)
    expect(server.uploads).toHaveLength(uploads)
    expect(server.bundles.get(userId)?.identityPublicKey).toBe(current)
  })

  test('ensureKeys does not retry a failed rotation upload over the new identity', async () => {
    await km.ensureKeys()
    clock = T0 + 7 * DAY
    server.failUploads = 1
    await expect(km.rotateSignedPrekeyIfDue()).rejects.toBeInstanceOf(ApiError)
    const current = await otherDevice()
    const uploads = server.uploads.length

    await expect(km.ensureKeys()).rejects.toBeInstanceOf(StaleDeviceError)
    expect(server.uploads).toHaveLength(uploads)
    expect(server.bundles.get(userId)?.identityPublicKey).toBe(current)
  })
})

test('a new identity whose first upload failed still replaces the older one on retry', async () => {
  await otherDevice()
  server.failUploads = 1
  await expect(km.ensureKeys()).rejects.toBeInstanceOf(ApiError)

  const { identityPublic } = await km.ensureKeys()
  expect(server.bundles.get(userId)?.identityPublicKey).toBe(b64u.encode(identityPublic))
})

test('with no bundle on the server, a top-up still uploads', async () => {
  await km.ensureKeys()
  server.bundles.delete(userId)

  await km.topUpPrekeys()
  expect(ownChecks()).toHaveLength(1)
  expect(server.uploads).toHaveLength(2)
  expect(server.remaining(userId)).toBe(100)
})

test('the own one-time prekey consumed by the check is dropped locally', async () => {
  await km.ensureKeys()
  await drain(81)
  const next = server.bundles.get(userId)!.oneTimePrekeys[0]!.keyId

  await km.topUpPrekeys()
  expect(await stores.keys.takeOneTimePrekey(next)).toBeUndefined()
})

test('replacedOnServer compares identities, but not while this identity never reached the server', async () => {
  await otherDevice()
  server.failUploads = 1
  await expect(km.ensureKeys()).rejects.toBeInstanceOf(ApiError)
  expect(await km.replacedOnServer()).toBe(false)
  expect(ownChecks()).toHaveLength(0)

  await km.ensureKeys()
  expect(await km.replacedOnServer()).toBe(false)
  await deleteUserDatabase(`${userId}-other`) // a fresh browser: another new identity
  await otherDevice()
  expect(await km.replacedOnServer()).toBe(true)
  expect(ownChecks()).toHaveLength(2)
})
