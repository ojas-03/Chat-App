import { sha512 } from '@noble/hashes/sha2.js'
import { concatBytes, utf8 } from '../encoding'

const ITERATIONS = 5200
const VERSION = new Uint8Array([0x00, 0x00])

type Party = { userId: string; identityKey: Uint8Array }

function fingerprint(p: Party): string {
  let h = concatBytes(VERSION, p.identityKey, utf8.encode(p.userId))
  for (let i = 0; i < ITERATIONS; i++) h = sha512(concatBytes(h, p.identityKey))
  let out = ''
  for (let i = 0; i < 30; i += 5) {
    let n = 0
    for (let j = 0; j < 5; j++) n = n * 256 + h[i + j]!
    out += String(n % 100000).padStart(5, '0')
  }
  return out
}

/** 60-digit number, identical for both parties regardless of argument order. */
export function computeSafetyNumber(a: Party, b: Party): string {
  const [first, second] = a.userId < b.userId ? [a, b] : [b, a]
  return fingerprint(first) + fingerprint(second)
}
