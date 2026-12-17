import { hkdfSync } from 'node:crypto'
import { describe, expect, test } from 'vitest'
import {
  deriveBackupKeys,
  formatRecoveryKey,
  generateRecoveryKey,
  InvalidRecoveryKeyError,
  lastGroup,
  parseRecoveryKey,
} from '@/core/backup/recoveryKey'
import { bytesEqual } from '@/core/encoding'

describe('recovery key', () => {
  test('generates 32 fresh bytes and round-trips 13 groups of four Crockford digits', () => {
    const raw = generateRecoveryKey()
    expect(raw).toHaveLength(32)
    expect(bytesEqual(raw, generateRecoveryKey())).toBe(false)
    const formatted = formatRecoveryKey(raw)
    expect(/^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){12}$/.test(formatted)).toBe(true)
    expect(lastGroup(formatted) === formatted.split('-')[12]).toBe(true)
    expect(bytesEqual(parseRecoveryKey(formatted), raw)).toBe(true)
  })

  test('puts the four zero padding bits at the end', () => {
    const raw = new Uint8Array(32).fill(255)
    expect(formatRecoveryKey(raw)).toBe('ZZZZ-'.repeat(12) + 'ZZZG')
    expect(parseRecoveryKey('z'.repeat(51) + 'g')).toEqual(raw)
  })

  test('ignores case, dashes and spaces and maps I/L to 1 and O to 0', () => {
    const canonical = '1100' + 'ABCD'.repeat(11) + 'XYZ0'
    const pasted = ' iL-oO ' + 'aB-cD '.repeat(11) + 'xyzO '
    expect(parseRecoveryKey(pasted)).toEqual(parseRecoveryKey(canonical))
  })

  test.each([
    ['too short', '0'.repeat(51)],
    ['too long', '0'.repeat(53)],
    ['excluded U', 'U' + '0'.repeat(51)],
    ['punctuation', '!' + '0'.repeat(51)],
    ['non-zero padding bits', '0'.repeat(51) + '1'],
  ])('rejects %s', (_, text) => {
    expect(() => parseRecoveryKey(text)).toThrow(InvalidRecoveryKeyError)
  })

  test('does not format or derive keys from a short raw key', async () => {
    const short = new Uint8Array(31)
    expect(() => formatRecoveryKey(short)).toThrow(InvalidRecoveryKeyError)
    await expect(deriveBackupKeys(short)).rejects.toThrow(InvalidRecoveryKeyError)
  })

  test('matches the HKDF-SHA256 check vector and derives a non-extractable AES-256 key', async () => {
    const raw = Uint8Array.from({ length: 32 }, (_, i) => i)
    const expected = hkdfSync('sha256', raw, '', 'Orvyx Backup v1 check', 16)
    const { backupKey, keyCheck } = await deriveBackupKeys(raw)
    expect(Buffer.from(keyCheck).toString('hex')).toBe(Buffer.from(expected).toString('hex'))
    expect(backupKey.algorithm).toMatchObject({ name: 'AES-GCM', length: 256 })
    expect(backupKey.extractable).toBe(false)
    expect(backupKey.usages).toEqual(['encrypt', 'decrypt'])
  })
})
