import { describe, expect, test } from 'vitest'
import { concatBytes } from '../../../src/core/encoding'
import {
  DecryptError,
  aesGcmDecrypt,
  aesGcmEncrypt,
  generateIdentityKeyPair,
  generateX25519KeyPair,
  randomBytes,
  sign,
} from '../../../src/core/crypto/primitives'
import {
  InvalidSignatureError,
  initiateX3dh,
  respondX3dh,
  type PrekeyBundle,
} from '../../../src/core/crypto/x3dh'

function makeParties({ withOneTimePrekey }: { withOneTimePrekey: boolean }) {
  const alice = generateIdentityKeyPair()
  const bob = generateIdentityKeyPair()
  const spk = generateX25519KeyPair()
  const opk = generateX25519KeyPair()
  const bundle: PrekeyBundle = {
    identityKey: bob.publicKey,
    signedPrekey: spk.publicKey,
    signedPrekeyId: 1,
    signature: sign(bob.privateKey, spk.publicKey),
    oneTimePrekey: withOneTimePrekey ? { id: 7, publicKey: opk.publicKey } : undefined,
  }
  return { alice, bob, bundle, spk, opk }
}

describe('x3dh', () => {
  test('initiator and responder derive the same key and AD, with one-time prekey', async () => {
    const { alice, bob, bundle, spk, opk } = makeParties({ withOneTimePrekey: true })
    const a = await initiateX3dh(alice, bundle)
    const b = await respondX3dh(bob, spk, opk, alice.publicKey, a.ephemeralPublic)
    expect(b.sharedKey).toEqual(a.sharedKey)
    expect(a.sharedKey.length).toBe(32)
    expect(b.ad).toEqual(concatBytes(alice.publicKey, bob.publicKey))
    expect(a.ad).toEqual(b.ad)
  })

  test('works without a one-time prekey', async () => {
    const { alice, bob, bundle, spk } = makeParties({ withOneTimePrekey: false })
    const a = await initiateX3dh(alice, bundle)
    const b = await respondX3dh(bob, spk, undefined, alice.publicKey, a.ephemeralPublic)
    expect(b.sharedKey).toEqual(a.sharedKey)
    expect(b.ad).toEqual(a.ad)
  })

  test('key differs when the responder uses the wrong one-time prekey', async () => {
    const { alice, bob, bundle, spk } = makeParties({ withOneTimePrekey: true })
    const a = await initiateX3dh(alice, bundle)
    const b = await respondX3dh(
      bob,
      spk,
      generateX25519KeyPair(),
      alice.publicKey,
      a.ephemeralPublic,
    )
    expect(b.sharedKey).not.toEqual(a.sharedKey)
  })

  test('rejects a bundle whose signed prekey signature is invalid', async () => {
    const { alice, bundle } = makeParties({ withOneTimePrekey: false })
    bundle.signature[0]! ^= 1
    await expect(initiateX3dh(alice, bundle)).rejects.toBeInstanceOf(InvalidSignatureError)
  })
})

describe('aes-gcm', () => {
  test('round-trips and fails with DecryptError when AD differs', async () => {
    const key = randomBytes(32)
    const nonce = randomBytes(12)
    const pt = new Uint8Array([1, 2, 3, 4])
    const ct = await aesGcmEncrypt(key, nonce, pt, new Uint8Array([9]))
    expect(await aesGcmDecrypt(key, nonce, ct, new Uint8Array([9]))).toEqual(pt)
    await expect(aesGcmDecrypt(key, nonce, ct, new Uint8Array([8]))).rejects.toBeInstanceOf(
      DecryptError,
    )
  })
})
