import { describe, expect, test } from 'vitest'
import { computeSafetyNumber } from '../../../src/core/crypto/safetyNumber'

const alice = {
  userId: '11111111-1111-1111-1111-111111111111',
  identityKey: new Uint8Array(32).fill(1),
}
const bob = {
  userId: '22222222-2222-2222-2222-222222222222',
  identityKey: new Uint8Array(32).fill(2),
}

describe('safety number', () => {
  test('is 60 digits and identical for both parties', () => {
    const ab = computeSafetyNumber(alice, bob)
    expect(ab).toMatch(/^\d{60}$/)
    expect(computeSafetyNumber(bob, alice)).toBe(ab)
  })

  test('is deterministic', () => {
    expect(computeSafetyNumber(alice, bob)).toBe(computeSafetyNumber(alice, bob))
  })

  test('changes when either identity key changes', () => {
    const base = computeSafetyNumber(alice, bob)
    const k = new Uint8Array(32).fill(9)
    expect(computeSafetyNumber({ ...alice, identityKey: k }, bob)).not.toBe(base)
    expect(computeSafetyNumber(alice, { ...bob, identityKey: k })).not.toBe(base)
  })

  test('changes when a userId changes', () => {
    expect(
      computeSafetyNumber(alice, { ...bob, userId: '33333333-3333-3333-3333-333333333333' }),
    ).not.toBe(computeSafetyNumber(alice, bob))
  })

  test('each half is the per-party fingerprint, ordered by userId', () => {
    const ab = computeSafetyNumber(alice, bob)
    const aa = computeSafetyNumber(alice, alice)
    expect(ab.slice(0, 30)).toBe(aa.slice(0, 30))
    const bb = computeSafetyNumber(bob, bob)
    expect(ab.slice(30)).toBe(bb.slice(30))
  })
})
