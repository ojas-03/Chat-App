import { describe, expect, test } from 'vitest'
import { b64u } from '../../../src/core/encoding'
import {
  assertWithinLimit,
  decodePayload,
  encodePayload,
  InvalidEnvelopeError,
  MAX_PLAINTEXT_BYTES,
  MessageTooLongError,
  parseEnvelope,
  payloadBodyBytes,
  serializeEnvelope,
  type Envelope,
} from '../../../src/core/crypto/envelope'

const key = (fill: number) => b64u.encode(new Uint8Array(32).fill(fill))

function prekeyEnvelope(opk?: number): Envelope {
  return {
    v: 1,
    t: 'prekey',
    x3dh: { ik: key(1), ek: key(2), spk: 7, ...(opk === undefined ? {} : { opk }), rik: key(3) },
    h: { dh: key(4), pn: 0, n: 1 },
    c: 'AAEC',
  }
}

function maxEnvelope(): Envelope {
  const ct = new Uint8Array(encodePayload({ type: 'text', body: 'a'.repeat(6000) }).length + 16)
  return {
    v: 1,
    t: 'prekey',
    x3dh: { ik: key(1), ek: key(2), spk: 2147483647, opk: 2147483647, rik: key(3) },
    h: { dh: key(4), pn: 4294967295, n: 4294967295 },
    c: b64u.encode(ct),
  }
}

describe('envelope', () => {
  test('round-trips prekey with and without opk, and msg', () => {
    const msg: Envelope = { v: 1, t: 'msg', h: { dh: key(4), pn: 2, n: 3 }, c: 'AAEC' }
    for (const e of [prekeyEnvelope(), prekeyEnvelope(5), msg]) {
      expect(parseEnvelope(serializeEnvelope(e))).toEqual(e)
    }
  })

  /* eslint-disable @typescript-eslint/no-explicit-any -- test mutates raw JSON */
  const base = () => JSON.parse(serializeEnvelope(prekeyEnvelope(5)))
  const mutate = (f: (e: Record<string, any>) => void) => {
    const e = base()
    f(e)
    return JSON.stringify(e)
  }
  /* eslint-enable @typescript-eslint/no-explicit-any */

  test.each([
    ['non-JSON', 'not json'],
    ['non-object JSON', '42'],
    ['null', 'null'],
    ['v 2', mutate((e) => (e.v = 2))],
    ['unknown t', mutate((e) => (e.t = 'other'))],
    ['prekey without x3dh', mutate((e) => delete e.x3dh)],
    ['missing h', mutate((e) => delete e.h)],
    ['missing c', mutate((e) => delete e.c)],
    ['c not base64url', mutate((e) => (e.c = 'a b!'))],
    ['c not a string', mutate((e) => (e.c = 5))],
    ['h.dh not base64url', mutate((e) => (e.h.dh = '***'))],
    ['h.dh wrong length', mutate((e) => (e.h.dh = b64u.encode(new Uint8Array(31))))],
    ['h.dh not a string', mutate((e) => (e.h.dh = 1))],
    ['h.pn negative', mutate((e) => (e.h.pn = -1))],
    ['h.pn fractional', mutate((e) => (e.h.pn = 1.5))],
    ['h.pn too large', mutate((e) => (e.h.pn = 0x100000000))],
    ['h.n string', mutate((e) => (e.h.n = '1'))],
    ['h.n too large', mutate((e) => (e.h.n = 0x100000000))],
    ['x3dh.ik wrong length', mutate((e) => (e.x3dh.ik = b64u.encode(new Uint8Array(33))))],
    ['x3dh.ek invalid', mutate((e) => (e.x3dh.ek = '!!'))],
    ['x3dh.rik wrong length', mutate((e) => (e.x3dh.rik = b64u.encode(new Uint8Array(1))))],
    ['x3dh.spk negative', mutate((e) => (e.x3dh.spk = -1))],
    ['x3dh.spk fractional', mutate((e) => (e.x3dh.spk = 0.5))],
    ['x3dh.spk unsafe', mutate((e) => (e.x3dh.spk = 2 ** 53))],
    ['x3dh.opk negative', mutate((e) => (e.x3dh.opk = -2))],
    ['x3dh.opk string', mutate((e) => (e.x3dh.opk = '3'))],
  ])('rejects %s', (_name, s) => {
    expect(() => parseEnvelope(s)).toThrow(InvalidEnvelopeError)
  })

  test('msg envelope does not require x3dh', () => {
    const s = mutate((e) => {
      e.t = 'msg'
      delete e.x3dh
    })
    expect(parseEnvelope(s).t).toBe('msg')
  })

  test('a maximal prekey envelope fits the backend 10,000-char limit', () => {
    expect(serializeEnvelope(maxEnvelope()).length).toBeLessThanOrEqual(10_000)
  })
})

describe('payload', () => {
  test('round-trips', () => {
    const p = { type: 'text' as const, body: 'héllo 😀\n' }
    expect(decodePayload(encodePayload(p))).toEqual(p)
  })

  test.each([
    ['invalid UTF-8', new Uint8Array([0xff, 0xfe])],
    ['invalid JSON', new TextEncoder().encode('nope')],
    ['wrong type', new TextEncoder().encode('{"type":"image","body":"x"}')],
    ['non-string body', new TextEncoder().encode('{"type":"text","body":5}')],
    ['null', new TextEncoder().encode('null')],
  ])('decodePayload rejects %s', (_n, bytes) => {
    expect(() => decodePayload(bytes)).toThrow(InvalidEnvelopeError)
  })
})

describe('size limit', () => {
  test('counts UTF-8 bytes', () => {
    expect(MAX_PLAINTEXT_BYTES).toBe(6000)
    expect(() => assertWithinLimit('😀'.repeat(1500))).not.toThrow()
    expect(() => assertWithinLimit('😀'.repeat(1501))).toThrow(MessageTooLongError)
  })

  test('measures the JSON-escaped body, so newlines count 2 bytes', () => {
    expect(payloadBodyBytes('\n'.repeat(3))).toBe(6)
    expect(payloadBodyBytes('abc')).toBe(3)
    expect(() => assertWithinLimit('\n'.repeat(3000))).not.toThrow()
    expect(() => assertWithinLimit('\n'.repeat(3001))).toThrow(MessageTooLongError)
  })

  test('a max-size escaped body still fits the envelope limit', () => {
    const body = '\n'.repeat(3000)
    const e = maxEnvelope()
    e.c = b64u.encode(new Uint8Array(encodePayload({ type: 'text', body }).length + 16))
    expect(serializeEnvelope(e).length).toBeLessThanOrEqual(10_000)
  })
})
