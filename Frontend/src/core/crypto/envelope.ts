import { b64u, utf8 } from '../encoding'

/** The JSON string stored in the backend's Message.Text. */

export type X3dhHeader = { ik: string; ek: string; spk: number; opk?: number; rik: string }
export type Envelope = {
  v: 1 | 2
  /** Recipient identity fingerprint; required when `v === 2`. */
  to?: string
  /** Fulfilments only. A hint until checked against the encrypted `resendOf`. */
  ro?: string
  t: 'prekey' | 'msg'
  x3dh?: X3dhHeader
  h: { dh: string; pn: number; n: number }
  c: string
}
export type Payload = {
  type: 'text'
  body: string
  sentAt?: string
  imageUrl?: string
  resendOf?: string
}

export const MAX_PLAINTEXT_BYTES = 6000
const UINT32_MAX = 0xffffffff
const PAD_BLOCK = 256
const FINGERPRINT_BYTES = 16

export class InvalidEnvelopeError extends Error {
  constructor(message = 'Invalid message envelope') {
    super(message)
    this.name = 'InvalidEnvelopeError'
  }
}

export class MessageTooLongError extends Error {
  constructor(message = 'Message is too long') {
    super(message)
    this.name = 'MessageTooLongError'
  }
}

export function serializeEnvelope(e: Envelope): string {
  return JSON.stringify(e)
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function b64uBytes(v: unknown): Uint8Array {
  if (typeof v !== 'string') throw new InvalidEnvelopeError()
  try {
    return b64u.decode(v)
  } catch {
    throw new InvalidEnvelopeError()
  }
}

function key32(v: unknown): string {
  if (b64uBytes(v).length !== 32) throw new InvalidEnvelopeError()
  return v as string
}

function uint32(v: unknown): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > UINT32_MAX) {
    throw new InvalidEnvelopeError()
  }
  return v
}

function prekeyId(v: unknown): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) throw new InvalidEnvelopeError()
  return v
}

function fingerprint(v: unknown): string {
  if (b64uBytes(v).length !== FINGERPRINT_BYTES) throw new InvalidEnvelopeError()
  return v as string
}

function optionalString(v: unknown): string | undefined {
  if (v === undefined) return undefined
  if (typeof v !== 'string') throw new InvalidEnvelopeError()
  return v
}

/** Even a damaged fulfilment must not be requested. Null means a malformed v2 marker. */
export function resendOf(text: string): string | null | undefined {
  try {
    const raw: unknown = JSON.parse(text)
    if (isObject(raw) && raw.v === 2 && 'ro' in raw) {
      return typeof raw.ro === 'string' && raw.ro ? raw.ro : null
    }
  } catch {
    // Non-envelope: handle as an unreadable original.
  }
}

export function parseEnvelope(text: string): Envelope {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    throw new InvalidEnvelopeError()
  }
  if (!isObject(raw) || (raw.v !== 1 && raw.v !== 2) || !isObject(raw.h)) {
    throw new InvalidEnvelopeError()
  }
  const v = raw.v
  const head: Pick<Envelope, 'v' | 'to' | 'ro'> = { v }
  if (v === 2) {
    head.to = fingerprint(raw.to)
    if (raw.ro !== undefined) head.ro = optionalString(raw.ro)
  }
  if (raw.t !== 'prekey' && raw.t !== 'msg') throw new InvalidEnvelopeError()
  const h = { dh: key32(raw.h.dh), pn: uint32(raw.h.pn), n: uint32(raw.h.n) }
  b64uBytes(raw.c)
  const c = raw.c as string
  if (raw.t === 'msg') return { ...head, t: 'msg', h, c }

  const x = raw.x3dh
  if (!isObject(x)) throw new InvalidEnvelopeError()
  const x3dh: X3dhHeader = {
    ik: key32(x.ik),
    ek: key32(x.ek),
    spk: prekeyId(x.spk),
    rik: key32(x.rik),
  }
  if (x.opk !== undefined) x3dh.opk = prekeyId(x.opk)
  return { ...head, t: 'prekey', x3dh, h, c }
}

export function encodePayload(p: Payload): Uint8Array {
  const bytes = utf8.encode(JSON.stringify(p))
  // Trailing spaces are valid JSON whitespace, so decoding needs no change.
  const out = new Uint8Array(Math.max(1, Math.ceil(bytes.length / PAD_BLOCK)) * PAD_BLOCK).fill(
    0x20,
  )
  out.set(bytes)
  return out
}

export function decodePayload(b: Uint8Array): Payload {
  let raw: unknown
  try {
    raw = JSON.parse(utf8.decode(b))
  } catch {
    throw new InvalidEnvelopeError()
  }
  if (!isObject(raw) || raw.type !== 'text' || typeof raw.body !== 'string') {
    throw new InvalidEnvelopeError()
  }
  const out: Payload = { type: 'text', body: raw.body }
  const sentAt = optionalString(raw.sentAt)
  const imageUrl = optionalString(raw.imageUrl)
  const resendOf = optionalString(raw.resendOf)
  if (sentAt !== undefined) out.sentAt = sentAt
  if (imageUrl !== undefined) out.imageUrl = imageUrl
  if (resendOf !== undefined) out.resendOf = resendOf
  return out
}

/** UTF-8 byte length of the body as encoded inside the payload JSON (escapes count). */
export function payloadBodyBytes(body: string): number {
  return utf8.byteLength(JSON.stringify(body)) - 2
}

export function assertWithinLimit(body: string): void {
  if (payloadBodyBytes(body) > MAX_PLAINTEXT_BYTES) throw new MessageTooLongError()
}
