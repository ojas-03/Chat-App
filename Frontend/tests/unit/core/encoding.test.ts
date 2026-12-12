import { describe, expect, test } from 'vitest'
import { b64u, utf8, concatBytes, uint32be, bytesEqual } from '@/core/encoding'

describe('encoding', () => {
  test('base64url round-trips without padding', () => {
    const bytes = new Uint8Array([251, 255, 0, 1])
    expect(b64u.encode(bytes)).toBe('-_8AAQ')
    expect(b64u.decode('-_8AAQ')).toEqual(bytes)
  })
  test('base64url rejects invalid input', () =>
    expect(() => b64u.decode('a b')).toThrow('Invalid base64url'))
  test('utf8.byteLength counts bytes, not characters', () => {
    expect(utf8.byteLength('😀')).toBe(4)
    expect(utf8.byteLength('नमस्ते')).toBe(18)
  })
  test('utf8 round-trips', () => {
    expect(utf8.decode(utf8.encode('héllo 😀'))).toBe('héllo 😀')
  })
  test('concatBytes, uint32be and bytesEqual', () => {
    expect(concatBytes(new Uint8Array([1]), new Uint8Array([2, 3]))).toEqual(
      new Uint8Array([1, 2, 3]),
    )
    expect(uint32be(258)).toEqual(new Uint8Array([0, 0, 1, 2]))
    expect(bytesEqual(new Uint8Array([1, 2]), new Uint8Array([1, 2]))).toBe(true)
    expect(bytesEqual(new Uint8Array([1, 2]), new Uint8Array([1, 3]))).toBe(false)
    expect(bytesEqual(new Uint8Array([1]), new Uint8Array([1, 2]))).toBe(false)
  })
})
