import { expect, test } from 'vitest'
import { identityFingerprint } from '@/core/crypto/fingerprint'

test('fingerprint of 32 zero bytes matches the backend vector', async () => {
  expect(await identityFingerprint(new Uint8Array(32))).toBe('Zmh6rfhivXdsj8GLjp-OIA')
})

test('fingerprint is 22 base64url characters', async () => {
  expect(await identityFingerprint(new Uint8Array(32).fill(7))).toMatch(/^[A-Za-z0-9_-]{22}$/)
})
