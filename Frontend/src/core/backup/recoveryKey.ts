import { randomBytes } from '../crypto/primitives'

const KEY_BYTES = 32
const DIGITS = 52
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

export class InvalidRecoveryKeyError extends Error {
  constructor() {
    super('Invalid recovery key')
    this.name = 'InvalidRecoveryKeyError'
  }
}

export function generateRecoveryKey(): Uint8Array {
  return randomBytes(KEY_BYTES)
}

export function formatRecoveryKey(raw: Uint8Array): string {
  if (raw.length !== KEY_BYTES) throw new InvalidRecoveryKeyError()
  let digits = ''
  let value = 0
  let bits = 0
  for (const byte of raw) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) {
      bits -= 5
      digits += CROCKFORD[(value >>> bits) & 31]
    }
  }
  // The 256th bit starts the final digit; its remaining four bits are zero.
  digits += CROCKFORD[(value << (5 - bits)) & 31]
  return digits.match(/.{4}/g)!.join('-')
}

export function parseRecoveryKey(text: string): Uint8Array {
  const compact = text.replace(/[ -]/g, '')
  if (compact.length !== DIGITS || /[^a-zA-Z0-9]/.test(compact)) {
    throw new InvalidRecoveryKeyError()
  }
  const digits = compact.toUpperCase().replace(/[IL]/g, '1').replace(/O/g, '0')
  const raw = new Uint8Array(KEY_BYTES)
  let offset = 0
  let value = 0
  let bits = 0
  for (const char of digits) {
    const digit = CROCKFORD.indexOf(char)
    if (digit < 0) throw new InvalidRecoveryKeyError()
    value = (value << 5) | digit
    bits += 5
    if (bits >= 8) {
      bits -= 8
      raw[offset++] = value >>> bits
      value &= (1 << bits) - 1
    }
  }
  if (value !== 0) throw new InvalidRecoveryKeyError()
  return raw
}

export function lastGroup(formatted: string): string {
  return formatted.slice(-4)
}

export async function deriveBackupKeys(
  raw: Uint8Array,
): Promise<{ backupKey: CryptoKey; keyCheck: Uint8Array }> {
  if (raw.length !== KEY_BYTES) throw new InvalidRecoveryKeyError()
  const input = await crypto.subtle.importKey('raw', new Uint8Array(raw), 'HKDF', false, [
    'deriveKey',
    'deriveBits',
  ])
  const hkdf = (info: string) => ({
    name: 'HKDF',
    hash: 'SHA-256',
    salt: new Uint8Array(0),
    info: new TextEncoder().encode(info),
  })
  // Derive directly into a CryptoKey so the AES key is never exposed as raw bytes.
  const backupKey = await crypto.subtle.deriveKey(
    hkdf('Orvyx Backup v1 enc'),
    input,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  )
  const check = await crypto.subtle.deriveBits(hkdf('Orvyx Backup v1 check'), input, 128)
  return { backupKey, keyCheck: new Uint8Array(check) }
}
