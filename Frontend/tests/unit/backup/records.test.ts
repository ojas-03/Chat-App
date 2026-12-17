import { hkdfSync } from 'node:crypto'
import { beforeAll, describe, expect, test } from 'vitest'
import { deriveBackupKeys } from '@/core/backup/recoveryKey'
import {
  type BackupRecord,
  CorruptRecordError,
  decryptRecord,
  encryptRecord,
  latestPerMessage,
  recordFor,
} from '@/core/backup/records'
import { concatBytes, utf8 } from '@/core/encoding'
import type { StoredMessage } from '@/core/storage/stores'

const sent: BackupRecord = {
  v: 1,
  seq: 2,
  localId: 'local',
  serverId: 'server',
  partnerId: 'bob',
  direction: 'out',
  kind: 'text',
  body: 'hello',
  status: 'sent',
  createdAt: '2026-01-02T03:04:05.123Z',
}
const localOnly = { envelope: 'local', ratchetKey: 'local', session: {}, identity: {} }

describe('recordFor', () => {
  const row: StoredMessage = {
    localId: 'local',
    conversationId: 'bob',
    direction: 'out',
    kind: 'text',
    body: 'hello',
    status: 'sent',
    createdAt: sent.createdAt,
    ...localOnly,
  }

  test('projects only history fields and maps conversationId to partnerId', () => {
    expect(recordFor({ ...row, serverId: 'server' }, 2)).toStrictEqual(sent)
  })

  test('keeps waiting image captions and received images without captions', () => {
    const image = { ...row, kind: 'image' as const, imageUrl: 'https://example.org/photo' }
    expect(recordFor({ ...image, status: 'waiting' }, 1)).toStrictEqual({
      v: 1,
      seq: 1,
      localId: 'local',
      partnerId: 'bob',
      direction: 'out',
      kind: 'image',
      body: 'hello',
      imageUrl: image.imageUrl,
      status: 'waiting',
      createdAt: sent.createdAt,
    })
    const received = { ...image, body: undefined, direction: 'in', status: 'received' } as const
    expect(recordFor(received, 3)).toMatchObject({
      seq: 3,
      direction: 'in',
      kind: 'image',
      imageUrl: image.imageUrl,
      status: 'received',
    })
  })

  test.each([
    ['out', 'sent', 'sent'],
    ['out', 'waiting', 'waiting'],
    ['in', 'received', 'received'],
    ['out', 'sending', null],
    ['out', 'failed', null],
    ['out', 'received', null],
    ['in', 'sent', null],
    ['in', 'waiting', null],
  ] as const)('maps %s + %s to %s for readable messages', (direction, status, expected) => {
    const record = recordFor({ ...row, direction, status }, 1)
    expect(record && record.status).toBe(expected)
  })

  test.each(['system', 'pending', 'lost', 'unavailable', 'undecryptable'] as const)(
    'excludes %s rows in both directions',
    (kind) => {
      expect(recordFor({ ...row, kind }, 1)).toBeNull()
      expect(recordFor({ ...row, kind, direction: 'in', status: 'received' }, 1)).toBeNull()
    },
  )
})

describe('backup record codec', () => {
  const raw = new Uint8Array(32).fill(7)
  const additionalData = new TextEncoder().encode('orvyx-backup-v1:alice')
  let key: CryptoKey

  beforeAll(async () => {
    key = (await deriveBackupKeys(raw)).backupKey
  })

  // Produce authenticated test inputs independently of the codec's field projection.
  async function sealJson(json: string) {
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const bytes = utf8.encode(json)
    const padded = new Uint8Array(Math.ceil(bytes.length / 256) * 256).fill(0x20)
    padded.set(bytes)
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData }, key, padded)
    return concatBytes(iv, new Uint8Array(ct))
  }

  test('round-trips UTF-8 in 256-byte buckets with a fresh IV', async () => {
    const record = { ...sent, body: '😀'.repeat(100) + '  ' }
    const a = await encryptRecord(key, 'alice', record)
    const b = await encryptRecord(key, 'alice', record)
    expect((a.length - 28) % 256).toBe(0)
    expect(a.slice(0, 12)).not.toEqual(b.slice(0, 12))
    expect(await decryptRecord(key, 'alice', a)).toStrictEqual(record)
  })

  test('encrypts only the allowed JSON fields with space padding, v1 HKDF and AAD', async () => {
    const wider = { ...sent, ...localOnly, toJSON: () => localOnly }
    const bytes = await encryptRecord(key, 'alice', wider)
    const expected = hkdfSync('sha256', raw, '', 'Orvyx Backup v1 enc', 32)
    const reference = await crypto.subtle.importKey('raw', expected, 'AES-GCM', false, ['decrypt'])
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: bytes.slice(0, 12), additionalData },
      reference,
      bytes.slice(12),
    )
    const json = new TextDecoder().decode(plain)
    expect(plain.byteLength).toBe(256)
    expect(json).toMatch(/} +$/)
    expect(JSON.parse(json)).toStrictEqual(sent)
  })

  test('does not restore unknown fields even from authenticated JSON', async () => {
    const bytes = await sealJson(JSON.stringify({ ...sent, ...localOnly, conversationId: 'eve' }))
    expect(await decryptRecord(key, 'alice', bytes)).toStrictEqual(sent)
  })

  test('rejects another user, a different key, tampering and truncation', async () => {
    const bytes = await encryptRecord(key, 'alice', sent)
    const other = (await deriveBackupKeys(new Uint8Array(32))).backupKey
    await expect(decryptRecord(key, 'bob', bytes)).rejects.toThrow(CorruptRecordError)
    await expect(decryptRecord(other, 'alice', bytes)).rejects.toThrow(CorruptRecordError)
    await expect(decryptRecord(key, 'alice', bytes.slice(0, 27))).rejects.toThrow(
      CorruptRecordError,
    )
    bytes[12]! ^= 1
    await expect(decryptRecord(key, 'alice', bytes)).rejects.toThrow(CorruptRecordError)
  })

  test.each([
    ['invalid JSON', 'not json'],
    ['null', 'null'],
    ['unknown version', JSON.stringify({ ...sent, v: 2 })],
    ['unsafe sequence', JSON.stringify({ ...sent, seq: 2 ** 53 })],
    ['negative sequence', JSON.stringify({ ...sent, seq: -1 })],
    ['missing partner', JSON.stringify({ ...sent, partnerId: undefined })],
    ['non-string server id', JSON.stringify({ ...sent, serverId: 1 })],
    ['unreadable kind', JSON.stringify({ ...sent, kind: 'pending' })],
    ['invalid direction/status pair', JSON.stringify({ ...sent, direction: 'in' })],
    ['nested body', JSON.stringify({ ...sent, body: localOnly })],
    ['non-string image URL', JSON.stringify({ ...sent, imageUrl: [] })],
    ['non-string timestamp', JSON.stringify({ ...sent, createdAt: null })],
  ])('rejects authenticated %s', async (_, json) => {
    const bytes = await sealJson(json)
    await expect(decryptRecord(key, 'alice', bytes)).rejects.toThrow(CorruptRecordError)
  })

  test('refuses ciphertext over the 16 KiB record limit', async () => {
    const large = { ...sent, body: 'x'.repeat(16_000) }
    await expect(encryptRecord(key, 'alice', large)).rejects.toThrow(RangeError)
    const bytes = await sealJson(JSON.stringify(large))
    expect(bytes.length).toBe(16 * 1024 + 28)
    await expect(decryptRecord(key, 'alice', bytes)).rejects.toThrow(CorruptRecordError)
  })
})

test('highest seq wins regardless of order', () => {
  const waiting: BackupRecord = { ...sent, seq: 1, status: 'waiting', serverId: undefined }
  const other = { ...waiting, localId: 'other', seq: 3 }
  expect(latestPerMessage([waiting, other, sent])).toEqual([sent, other])
  expect(latestPerMessage([sent, waiting, other, sent, waiting])).toEqual([sent, other])
})
