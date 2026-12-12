import { describe, expect, test } from 'vitest'
import { b64u, utf8 } from '../../../src/core/encoding'
import {
  DecryptError,
  generateX25519KeyPair,
  randomBytes,
} from '../../../src/core/crypto/primitives'
import {
  DuplicateMessageError,
  MAX_SKIP,
  TooManySkippedError,
  encodeHeader,
  initReceiver,
  initSender,
  purgeSkipped,
  ratchetDecrypt,
  ratchetEncrypt,
  type Header,
  type RatchetState,
} from '../../../src/core/crypto/ratchet'

const NOW = 1_800_000_000_000
const DAY = 24 * 60 * 60 * 1000

async function pair(): Promise<{ alice: RatchetState; bob: RatchetState }> {
  const sharedKey = randomBytes(32)
  const ad = randomBytes(64)
  const bobSpk = generateX25519KeyPair()
  const alice = await initSender(sharedKey, ad, bobSpk.publicKey)
  const bob = initReceiver(sharedKey, ad, bobSpk)
  return { alice, bob }
}

type Party = { state: RatchetState }
type Sent = { header: Header; ciphertext: Uint8Array; text: string }

async function send(from: Party, text: string): Promise<Sent> {
  const out = await ratchetEncrypt(from.state, utf8.encode(text))
  from.state = out.state
  return { header: out.header, ciphertext: out.ciphertext, text }
}

async function receive(to: Party, msg: Sent, now = NOW): Promise<string> {
  const out = await ratchetDecrypt(to.state, msg.header, msg.ciphertext, now)
  to.state = out.state
  return utf8.decode(out.plaintext)
}

async function parties(): Promise<{ a: Party; b: Party }> {
  const { alice, bob } = await pair()
  return { a: { state: alice }, b: { state: bob } }
}

describe('double ratchet', () => {
  test('in-order exchange in both directions with several ratchet steps', async () => {
    const { a, b } = await parties()

    const a1 = [await send(a, 'a1'), await send(a, 'a2'), await send(a, 'a3')]
    for (const m of a1) expect(await receive(b, m)).toBe(m.text)
    expect(a1.map((m) => m.header.n)).toEqual([0, 1, 2])

    const b1 = [await send(b, 'b1'), await send(b, 'b2')]
    for (const m of b1) expect(await receive(a, m)).toBe(m.text)
    expect(b1.map((m) => [m.header.pn, m.header.n])).toEqual([
      [0, 0],
      [0, 1],
    ])

    const a2 = await send(a, 'a4')
    expect(await receive(b, a2)).toBe('a4')
    expect([a2.header.pn, a2.header.n]).toEqual([3, 0])

    // Each turn uses a fresh ratchet key.
    expect(a2.header.dh).not.toEqual(a1[0]!.header.dh)
    expect(b1[0]!.header.dh).not.toEqual(a1[0]!.header.dh)
    expect(b1[0]!.header.dh).not.toEqual(a2.header.dh)
    expect(Object.keys(a.state.skipped)).toHaveLength(0)
    expect(Object.keys(b.state.skipped)).toHaveLength(0)
  })

  test('out-of-order messages decrypt via skipped keys', async () => {
    const { a, b } = await parties()
    const [m1, m2, m3] = [await send(a, 'm1'), await send(a, 'm2'), await send(a, 'm3')]

    expect(await receive(b, m3)).toBe('m3')
    expect(Object.keys(b.state.skipped)).toHaveLength(2)
    expect(await receive(b, m1)).toBe('m1')
    expect(await receive(b, m2)).toBe('m2')
    expect(Object.keys(b.state.skipped)).toHaveLength(0)
  })

  test('out-of-order messages from a previous chain decrypt after a ratchet step', async () => {
    const { a, b } = await parties()
    const m1 = await send(a, 'm1')
    const m2 = await send(a, 'm2')
    expect(await receive(b, m1)).toBe('m1')
    expect(await receive(a, await send(b, 'reply'))).toBe('reply')
    const m3 = await send(a, 'm3') // new chain, pn = 2

    expect(await receive(b, m3)).toBe('m3')
    expect(await receive(b, m2)).toBe('m2')
  })

  test('replaying a decrypted message throws DuplicateMessageError', async () => {
    const { a, b } = await parties()
    const m1 = await send(a, 'm1')
    expect(await receive(b, m1)).toBe('m1')
    const before = structuredClone(b.state)

    await expect(ratchetDecrypt(b.state, m1.header, m1.ciphertext, NOW)).rejects.toBeInstanceOf(
      DuplicateMessageError,
    )
    expect(b.state).toEqual(before)
  })

  test('replaying a message that was decrypted via a skipped key throws DuplicateMessageError', async () => {
    const { a, b } = await parties()
    const m1 = await send(a, 'm1')
    const m2 = await send(a, 'm2')
    expect(await receive(b, m2)).toBe('m2')
    expect(await receive(b, m1)).toBe('m1')

    await expect(ratchetDecrypt(b.state, m1.header, m1.ciphertext, NOW)).rejects.toBeInstanceOf(
      DuplicateMessageError,
    )
  })

  test('tampered ciphertext throws DecryptError and leaves state usable', async () => {
    const { a, b } = await parties()
    const m1 = await send(a, 'm1')
    const before = structuredClone(b.state)

    const tampered = m1.ciphertext.slice()
    tampered[0]! ^= 0x01
    await expect(ratchetDecrypt(b.state, m1.header, tampered, NOW)).rejects.toBeInstanceOf(
      DecryptError,
    )
    expect(b.state).toEqual(before)
    expect(await receive(b, m1)).toBe('m1')
  })

  test('tampered header is rejected by the AEAD and leaves state usable', async () => {
    const { a, b } = await parties()
    const m1 = await send(a, 'm1')
    await receive(b, m1)
    const m2 = await send(a, 'm2')
    const before = structuredClone(b.state)

    const badPn = { ...m2.header, pn: m2.header.pn + 1 }
    await expect(ratchetDecrypt(b.state, badPn, m2.ciphertext, NOW)).rejects.toBeInstanceOf(
      DecryptError,
    )
    expect(b.state).toEqual(before)
    expect(await receive(b, m2)).toBe('m2')
  })

  test('a header with an unknown DH key fails without changing state', async () => {
    const { a, b } = await parties()
    await receive(b, await send(a, 'm1'))
    const m2 = await send(a, 'm2')
    const before = structuredClone(b.state)

    const forged = { ...m2.header, dh: generateX25519KeyPair().publicKey }
    await expect(ratchetDecrypt(b.state, forged, m2.ciphertext, NOW)).rejects.toBeInstanceOf(
      DecryptError,
    )
    expect(b.state).toEqual(before)
    expect(await receive(b, m2)).toBe('m2')
  })

  test('more than 1000 skipped messages throws TooManySkippedError', async () => {
    expect(MAX_SKIP).toBe(1000)
    const { a, b } = await parties()
    const sent: Sent[] = []
    for (let i = 0; i < MAX_SKIP + 2; i++) sent.push(await send(a, `m${i}`))
    const before = structuredClone(b.state)

    const last = sent[MAX_SKIP + 1]!
    await expect(ratchetDecrypt(b.state, last.header, last.ciphertext, NOW)).rejects.toBeInstanceOf(
      TooManySkippedError,
    )
    expect(b.state).toEqual(before)

    // Exactly MAX_SKIP skipped keys is still allowed.
    const atLimit = sent[MAX_SKIP]!
    expect(await receive(b, atLimit)).toBe(atLimit.text)
    expect(Object.keys(b.state.skipped)).toHaveLength(MAX_SKIP)
  })

  test('more than 1000 messages skipped from the previous chain throws TooManySkippedError', async () => {
    const { a, b } = await parties()
    await receive(b, await send(a, 'first'))
    for (let i = 0; i < MAX_SKIP + 1; i++) await send(a, `lost${i}`)
    await receive(a, await send(b, 'reply'))
    const next = await send(a, 'next')
    expect(next.header.pn).toBe(MAX_SKIP + 2)

    await expect(ratchetDecrypt(b.state, next.header, next.ciphertext, NOW)).rejects.toBeInstanceOf(
      TooManySkippedError,
    )
  })

  test('state survives JSON round-trip', async () => {
    const { a, b } = await parties()
    await receive(b, await send(a, 'hello'))
    const pending = await send(a, 'pending') // leaves a skipped key once m3 arrives first
    await receive(b, await send(a, 'm3'))
    await receive(a, await send(b, 'hi'))

    for (const p of [a, b]) {
      const json = JSON.stringify(p.state)
      expect(JSON.parse(json)).toEqual(p.state) // no Uint8Arrays or other non-JSON values
      p.state = JSON.parse(json) as RatchetState
    }

    expect(await receive(b, pending)).toBe('pending')
    expect(await receive(b, await send(a, 'after'))).toBe('after')
    expect(await receive(a, await send(b, 'back'))).toBe('back')
  })

  test('purgeSkipped drops keys older than 30 days', async () => {
    const { a, b } = await parties()
    const old = await send(a, 'old')
    const recent = await send(a, 'recent')
    await receive(b, await send(a, 'skip-old'), NOW - 31 * DAY) // skips `old` and `recent`
    const [oldKey, recentKey] = Object.keys(b.state.skipped)
    b.state.skipped[recentKey!]!.storedAt = NOW - 29 * DAY
    const before = structuredClone(b.state)

    const purged = purgeSkipped(b.state, NOW)
    expect(Object.keys(purged.skipped)).toEqual([recentKey])
    expect(oldKey).toMatch(/:0$/)
    expect(b.state).toEqual(before)

    b.state = purged
    expect(await receive(b, recent)).toBe('recent')
    await expect(ratchetDecrypt(b.state, old.header, old.ciphertext, NOW)).rejects.toBeInstanceOf(
      DuplicateMessageError,
    )
  })

  test('encodeHeader is dh || uint32be(pn) || uint32be(n)', () => {
    const dh = new Uint8Array(32).fill(7)
    const encoded = encodeHeader({ dh, pn: 0x01020304, n: 258 })
    expect(encoded).toEqual(new Uint8Array([...dh, 0x01, 0x02, 0x03, 0x04, 0x00, 0x00, 0x01, 0x02]))
  })

  test("a header naming the peer's initial ratchet key fails without changing state", async () => {
    const { a, b } = await parties()
    const m1 = await send(a, 'm1')
    const forged = { dh: b64u.decode(b.state.dhs.pub), pn: 0, n: 0 }
    const before = structuredClone(a.state)

    await expect(ratchetDecrypt(a.state, forged, m1.ciphertext, NOW)).rejects.toBeInstanceOf(
      DecryptError,
    )
    expect(a.state).toEqual(before)
  })

  test('the receiver cannot encrypt before its first ratchet step', async () => {
    const { bob } = await pair()
    await expect(ratchetEncrypt(bob, utf8.encode('x'))).rejects.toThrow(
      'Cannot send before receiving',
    )
  })
})
