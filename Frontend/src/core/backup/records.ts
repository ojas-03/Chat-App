import { concatBytes, utf8 } from '../encoding'
import type { StoredMessage } from '../storage/stores'

const PAD_BLOCK = 256
const IV_BYTES = 12
const OVERHEAD = IV_BYTES + 16 // AES-GCM authentication tag
const MAX_RECORD_BYTES = 16 * 1024

export type BackupRecord = {
  v: 1
  seq: number
  localId: string
  serverId?: string
  partnerId: string
  direction: 'in' | 'out'
  kind: 'text' | 'image'
  body?: string
  imageUrl?: string
  status: 'sent' | 'received' | 'waiting'
  createdAt: string
}

export class CorruptRecordError extends Error {
  constructor() {
    super('Corrupt backup record')
    this.name = 'CorruptRecordError'
  }
}

function isId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

/** Project onto the same history-only fields for local rows, encryption and restore. */
function historyRecord(
  row: Record<string, unknown>,
  seq: unknown,
  partnerId: unknown,
): BackupRecord | null {
  const { localId, serverId, direction, kind, body, imageUrl, status, createdAt } = row
  if (kind !== 'text' && kind !== 'image') return null
  const outgoing = direction === 'out' && (status === 'sent' || status === 'waiting')
  const incoming = direction === 'in' && status === 'received'
  if (!outgoing && !incoming) return null
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) return null
  if (!isId(localId) || !isId(partnerId)) return null
  if (serverId !== undefined && !isId(serverId)) return null
  if (typeof createdAt !== 'string' || !Number.isFinite(Date.parse(createdAt))) return null
  if (body !== undefined && typeof body !== 'string') return null
  if (imageUrl !== undefined && typeof imageUrl !== 'string') return null

  const record: BackupRecord = { v: 1, seq, localId, partnerId, direction, kind, status, createdAt }
  if (serverId !== undefined) record.serverId = serverId
  if (body !== undefined) record.body = body
  if (imageUrl !== undefined) record.imageUrl = imageUrl
  return record
}

export function recordFor(m: StoredMessage, seq: number): BackupRecord | null {
  return historyRecord(m, seq, m.conversationId)
}

function checkedRecord(value: unknown): BackupRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new CorruptRecordError()
  const raw = value as Record<string, unknown>
  const record = raw.v === 1 && historyRecord(raw, raw.seq, raw.partnerId)
  if (!record) throw new CorruptRecordError()
  return record
}

function parameters(userId: string, iv: Uint8Array<ArrayBuffer>) {
  const additionalData = new TextEncoder().encode('orvyx-backup-v1:' + userId)
  return { name: 'AES-GCM', iv, additionalData }
}

export async function encryptRecord(
  key: CryptoKey,
  userId: string,
  r: BackupRecord,
): Promise<Uint8Array> {
  const json = utf8.encode(JSON.stringify(checkedRecord(r)))
  const length = Math.ceil(json.length / PAD_BLOCK) * PAD_BLOCK
  if (length + OVERHEAD > MAX_RECORD_BYTES) throw new RangeError('Backup record too large')
  const padded = new Uint8Array(length).fill(0x20)
  padded.set(json)
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES))
  const ciphertext = await crypto.subtle.encrypt(parameters(userId, iv), key, padded)
  return concatBytes(iv, new Uint8Array(ciphertext))
}

export async function decryptRecord(
  key: CryptoKey,
  userId: string,
  bytes: Uint8Array,
): Promise<BackupRecord> {
  const length = bytes.length - OVERHEAD
  if (length <= 0 || length % PAD_BLOCK !== 0 || bytes.length > MAX_RECORD_BYTES) {
    throw new CorruptRecordError()
  }
  try {
    const iv = bytes.slice(0, IV_BYTES)
    const plain = await crypto.subtle.decrypt(parameters(userId, iv), key, bytes.slice(IV_BYTES))
    return checkedRecord(JSON.parse(utf8.decode(new Uint8Array(plain))))
  } catch {
    throw new CorruptRecordError()
  }
}

export function latestPerMessage(records: BackupRecord[]): BackupRecord[] {
  const latest = new Map<string, BackupRecord>()
  for (const record of records) {
    const previous = latest.get(record.localId)
    if (!previous || record.seq > previous.seq) latest.set(record.localId, record)
  }
  return [...latest.values()]
}
