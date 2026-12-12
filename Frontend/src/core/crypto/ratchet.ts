import { b64u, concatBytes, uint32be } from '../encoding'
import {
  aesGcmDecrypt,
  aesGcmEncrypt,
  DecryptError,
  dh,
  generateX25519KeyPair,
  hkdf,
  hmacSha256,
  type KeyPair,
} from './primitives'

/** Signal Double Ratchet without header encryption. All state bytes are base64url strings. */

export const MAX_SKIP = 1000
const SKIPPED_KEY_TTL_MS = 30 * 24 * 60 * 60 * 1000
const RK_INFO = 'ChatApp Ratchet v1'
const MK_INFO = 'ChatApp MessageKeys v1'
const ZERO_SALT = new Uint8Array(32)
const CK_MSG = new Uint8Array([0x01])
const CK_NEXT = new Uint8Array([0x02])

export class DuplicateMessageError extends Error {
  constructor(message = 'Message already decrypted') {
    super(message)
    this.name = 'DuplicateMessageError'
  }
}

export class TooManySkippedError extends Error {
  constructor(message = 'Too many skipped messages') {
    super(message)
    this.name = 'TooManySkippedError'
  }
}

export type Header = { dh: Uint8Array; pn: number; n: number }

export type RatchetState = {
  dhs: { pub: string; priv: string }
  dhr: string | null
  rk: string
  cks: string | null
  ckr: string | null
  ns: number
  nr: number
  pn: number
  ad: string
  /** Keyed by `${dh}:${n}`. */
  skipped: Record<string, { mk: string; storedAt: number }>
}

export function encodeHeader(h: Header): Uint8Array {
  return concatBytes(h.dh, uint32be(h.pn), uint32be(h.n))
}

async function kdfRk(rk: string, dhOut: Uint8Array): Promise<{ rk: string; ck: string }> {
  const out = await hkdf(dhOut, b64u.decode(rk), RK_INFO, 64)
  return { rk: b64u.encode(out.slice(0, 32)), ck: b64u.encode(out.slice(32)) }
}

async function kdfCk(ck: string): Promise<{ ck: string; mk: string }> {
  const key = b64u.decode(ck)
  const [mk, next] = await Promise.all([hmacSha256(key, CK_MSG), hmacSha256(key, CK_NEXT)])
  return { ck: b64u.encode(next), mk: b64u.encode(mk) }
}

async function messageKeys(mk: string): Promise<{ key: Uint8Array; nonce: Uint8Array }> {
  const out = await hkdf(b64u.decode(mk), ZERO_SALT, MK_INFO, 44)
  return { key: out.slice(0, 32), nonce: out.slice(32) }
}

function aeadAd(state: RatchetState, header: Header): Uint8Array {
  return concatBytes(b64u.decode(state.ad), encodeHeader(header))
}

function encodePair(pair: KeyPair): RatchetState['dhs'] {
  return { pub: b64u.encode(pair.publicKey), priv: b64u.encode(pair.privateKey) }
}

export async function initSender(
  sharedKey: Uint8Array,
  ad: Uint8Array,
  remoteRatchetPublic: Uint8Array,
): Promise<RatchetState> {
  const dhs = generateX25519KeyPair()
  const { rk, ck } = await kdfRk(b64u.encode(sharedKey), dh(dhs.privateKey, remoteRatchetPublic))
  return {
    dhs: encodePair(dhs),
    dhr: b64u.encode(remoteRatchetPublic),
    rk,
    cks: ck,
    ckr: null,
    ns: 0,
    nr: 0,
    pn: 0,
    ad: b64u.encode(ad),
    skipped: {},
  }
}

export function initReceiver(
  sharedKey: Uint8Array,
  ad: Uint8Array,
  ownRatchetPair: KeyPair,
): RatchetState {
  return {
    dhs: encodePair(ownRatchetPair),
    dhr: null,
    rk: b64u.encode(sharedKey),
    cks: null,
    ckr: null,
    ns: 0,
    nr: 0,
    pn: 0,
    ad: b64u.encode(ad),
    skipped: {},
  }
}

export async function ratchetEncrypt(
  state: RatchetState,
  plaintext: Uint8Array,
): Promise<{ state: RatchetState; header: Header; ciphertext: Uint8Array }> {
  const s = structuredClone(state)
  if (s.cks === null) throw new Error('Cannot send before receiving the first message')
  const { ck, mk } = await kdfCk(s.cks)
  const header: Header = { dh: b64u.decode(s.dhs.pub), pn: s.pn, n: s.ns }
  s.cks = ck
  s.ns += 1
  const { key, nonce } = await messageKeys(mk)
  const ciphertext = await aesGcmEncrypt(key, nonce, plaintext, aeadAd(s, header))
  return { state: s, header, ciphertext }
}

/** Never mutates `state`: works on a copy that is returned only on success. */
export async function ratchetDecrypt(
  state: RatchetState,
  header: Header,
  ciphertext: Uint8Array,
  now: number,
): Promise<{ state: RatchetState; plaintext: Uint8Array }> {
  const s = structuredClone(state)
  const headerDh = b64u.encode(header.dh)
  const skippedId = `${headerDh}:${header.n}`
  const skipped = s.skipped[skippedId]
  if (skipped) {
    delete s.skipped[skippedId]
    return { state: s, plaintext: await decryptWith(s, skipped.mk, header, ciphertext) }
  }
  if (headerDh === s.dhr && header.n < s.nr) throw new DuplicateMessageError()

  if (headerDh !== s.dhr) {
    await skipMessageKeys(s, header.pn, now)
    await dhRatchet(s, header)
  }
  await skipMessageKeys(s, header.n, now)
  // Only reachable with a forged header naming the peer's initial key, which never sends.
  if (s.ckr === null) throw new DecryptError()
  const { ck, mk } = await kdfCk(s.ckr)
  s.ckr = ck
  s.nr += 1
  return { state: s, plaintext: await decryptWith(s, mk, header, ciphertext) }
}

async function decryptWith(
  s: RatchetState,
  mk: string,
  header: Header,
  ciphertext: Uint8Array,
): Promise<Uint8Array> {
  const { key, nonce } = await messageKeys(mk)
  return aesGcmDecrypt(key, nonce, ciphertext, aeadAd(s, header))
}

async function skipMessageKeys(s: RatchetState, until: number, now: number): Promise<void> {
  if (s.nr + MAX_SKIP < until) throw new TooManySkippedError()
  if (s.ckr === null) return
  while (s.nr < until) {
    const { ck, mk } = await kdfCk(s.ckr)
    s.skipped[`${s.dhr}:${s.nr}`] = { mk, storedAt: now }
    s.ckr = ck
    s.nr += 1
  }
}

async function dhRatchet(s: RatchetState, header: Header): Promise<void> {
  s.pn = s.ns
  s.ns = 0
  s.nr = 0
  s.dhr = b64u.encode(header.dh)
  const recv = await kdfRk(s.rk, dh(b64u.decode(s.dhs.priv), header.dh))
  s.rk = recv.rk
  s.ckr = recv.ck
  const next = generateX25519KeyPair()
  s.dhs = encodePair(next)
  const send = await kdfRk(s.rk, dh(next.privateKey, header.dh))
  s.rk = send.rk
  s.cks = send.ck
}

/** Returns a copy without skipped message keys stored more than 30 days before `now`. */
export function purgeSkipped(state: RatchetState, now: number): RatchetState {
  const s = structuredClone(state)
  for (const [id, entry] of Object.entries(s.skipped)) {
    if (now - entry.storedAt > SKIPPED_KEY_TTL_MS) delete s.skipped[id]
  }
  return s
}
