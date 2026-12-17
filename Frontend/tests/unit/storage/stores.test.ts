import Dexie from 'dexie'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import {
  deleteUserDatabase,
  openUserDatabase,
  userDatabaseExists,
  type UserDatabase,
} from '@/core/storage/db'
import { getDeviceKey, Sealer } from '@/core/storage/sealing'
import {
  createStores,
  type SessionRecord,
  type StoredMessage,
  type Stores,
} from '@/core/storage/stores'
import { DecryptError, generateX25519KeyPair } from '@/core/crypto/primitives'
import { formatRecoveryKey, generateRecoveryKey } from '@/core/backup/recoveryKey'

let db: UserDatabase
let sealer: Sealer
let stores: Stores
let userId: string
let counter = 0

beforeEach(async () => {
  userId = `user-${++counter}`
  db = await openUserDatabase(userId)
  sealer = await Sealer.forDatabase(db)
  stores = createStores(db, sealer)
})

afterEach(async () => {
  await deleteUserDatabase(userId)
})

const msg = (over: Partial<StoredMessage> = {}): StoredMessage => ({
  localId: 'l1',
  conversationId: 'c1',
  direction: 'out',
  kind: 'text',
  body: 'hello',
  status: 'sending',
  createdAt: '2026-01-01T00:00:00.000Z',
  ...over,
})

describe('sealing', () => {
  test('device key is non-extractable', async () => {
    expect((await getDeviceKey(db)).extractable).toBe(false)
  })

  test('concurrent first getDeviceKey calls yield one key', async () => {
    const fresh = await openUserDatabase('concurrent')
    try {
      const [a, b] = await Promise.all([getDeviceKey(fresh), getDeviceKey(fresh)])
      expect(await fresh.table('meta').count()).toBe(1)
      const s = await Sealer.forDatabase(fresh)
      const sealed = await s.seal({ x: 1 })
      for (const k of [a, b]) {
        const pt = await crypto.subtle.decrypt(
          { name: 'AES-GCM', iv: sealed.iv as Uint8Array<ArrayBuffer> },
          k,
          sealed.ct as Uint8Array<ArrayBuffer>,
        )
        expect(new TextDecoder().decode(pt)).toContain('"x":1')
      }
    } finally {
      await deleteUserDatabase('concurrent')
    }
  })

  test('KeyPair round-trips as Uint8Arrays', async () => {
    const kp = generateX25519KeyPair()
    const out = await sealer.open<{ kp: typeof kp; n: number }>(await sealer.seal({ kp, n: 3 }))
    expect(out.kp.publicKey).toBeInstanceOf(Uint8Array)
    expect(out.kp.privateKey).toEqual(kp.privateKey)
    expect(out.n).toBe(3)
  })

  test('tampered ciphertext throws DecryptError', async () => {
    const s = await sealer.seal('x')
    s.ct[0]! ^= 1
    await expect(sealer.open(s)).rejects.toBeInstanceOf(DecryptError)
  })

  test('fresh IV per seal', async () => {
    const a = await sealer.seal('x')
    const b = await sealer.seal('x')
    expect(a.iv).not.toEqual(b.iv)
  })
})

describe('messages', () => {
  test('sealed records do not contain plaintext in IndexedDB', async () => {
    await stores.messages.add(
      msg({
        body: 'top secret body',
        envelope: 'env-secret',
        imageUrl: 'img-secret',
        ratchetKey: 'rk-secret',
      }),
    )
    const raw = JSON.stringify(await db.table('messages').toArray())
    for (const s of ['top secret body', 'env-secret', 'img-secret', 'rk-secret']) {
      expect(raw).not.toContain(s)
    }
    const [m] = await stores.messages.page('c1', undefined, 10)
    expect(m!.body).toBe('top secret body')
    expect(m!.envelope).toBe('env-secret')
  })

  test('page returns newest first and respects before and limit', async () => {
    for (let i = 1; i <= 5; i++) {
      await stores.messages.add(
        msg({ localId: `l${i}`, body: `b${i}`, createdAt: `2026-01-0${i}T00:00:00.000Z` }),
      )
    }
    await stores.messages.add(msg({ localId: 'other', conversationId: 'c2' }))
    expect((await stores.messages.page('c1', undefined, 10)).map((m) => m.localId)).toEqual([
      'l5',
      'l4',
      'l3',
      'l2',
      'l1',
    ])
    expect(
      (await stores.messages.page('c1', '2026-01-04T00:00:00.000Z', 2)).map((m) => m.localId),
    ).toEqual(['l3', 'l2'])
    expect((await stores.messages.latest('c1'))!.localId).toBe('l5')
    expect(await stores.messages.latest('nope')).toBeUndefined()
  })

  test('update re-seals touched sealed fields and keeps the rest', async () => {
    await stores.messages.add(
      msg({ body: 'old', envelope: 'env', ratchetKey: 'rk', serverId: undefined }),
    )
    await stores.messages.update('l1', { body: 'new' })
    let m = (await stores.messages.page('c1', undefined, 1))[0]!
    expect(m.body).toBe('new')
    expect(m.envelope).toBe('env')
    expect(m.ratchetKey).toBe('rk')
    expect(JSON.stringify(await db.table('messages').toArray())).not.toContain('new"')
    await stores.messages.update('l1', { status: 'sent', serverId: 's1' })
    m = (await stores.messages.getByServerId('s1'))!
    expect(m.status).toBe('sent')
    expect(m.body).toBe('new')
    expect(m.envelope).toBe('env')
  })

  test('findPendingByEnvelope matches only own pending/failed/waiting messages in the conversation', async () => {
    await stores.messages.add(msg({ localId: 'p', envelope: 'E', status: 'sending' }))
    await stores.messages.add(msg({ localId: 'f', envelope: 'F', status: 'failed' }))
    await stores.messages.add(msg({ localId: 'w', envelope: 'W', status: 'waiting' }))
    await stores.messages.add(msg({ localId: 's', envelope: 'S', status: 'sent' }))
    await stores.messages.add(
      msg({ localId: 'in', envelope: 'I', direction: 'in', status: 'received' }),
    )
    await stores.messages.add(msg({ localId: 'x', envelope: 'X', conversationId: 'c2' }))
    expect((await stores.messages.findPendingByEnvelope('c1', 'E'))?.localId).toBe('p')
    expect((await stores.messages.findPendingByEnvelope('c1', 'F'))?.localId).toBe('f')
    expect((await stores.messages.findPendingByEnvelope('c1', 'W'))?.localId).toBe('w')
    expect(await stores.messages.findPendingByEnvelope('c1', 'S')).toBeUndefined()
    expect(await stores.messages.findPendingByEnvelope('c1', 'I')).toBeUndefined()
    expect(await stores.messages.findPendingByEnvelope('c1', 'X')).toBeUndefined()
  })

  test('get returns a message by local id', async () => {
    await stores.messages.add(msg({ localId: 'a', body: 'hi', envelope: 'E' }))
    expect(await stores.messages.get('a')).toMatchObject({
      localId: 'a',
      body: 'hi',
      envelope: 'E',
    })
    expect(await stores.messages.get('missing')).toBeUndefined()
  })

  test('pendingOutgoing returns own sending messages across conversations', async () => {
    await stores.messages.add(msg({ localId: 'p1', status: 'sending' }))
    await stores.messages.add(msg({ localId: 'p2', conversationId: 'c2', status: 'sending' }))
    await stores.messages.add(msg({ localId: 'f', status: 'failed' }))
    await stores.messages.add(msg({ localId: 's', status: 'sent' }))
    await stores.messages.add(msg({ localId: 'in', direction: 'in', status: 'received' }))
    const pending = await stores.messages.pendingOutgoing()
    expect(pending.map((m) => m.localId).sort()).toEqual(['p1', 'p2'])
    expect(pending[0]!.body).toBe('hello')
  })
})

describe('keys', () => {
  test('own keys, signed prekeys and one-time prekeys', async () => {
    expect(await stores.keys.getOwnKeys()).toBeUndefined()
    const identity = generateX25519KeyPair()
    const own = {
      identity,
      createdAt: 1,
      nextPrekeyId: 5,
      signedPrekeyId: 1,
      signedPrekeyCreatedAt: 2,
      bundleUploaded: true,
    }
    await stores.keys.saveOwnKeys(own)
    expect(await stores.keys.getOwnKeys()).toEqual(own)
    const raw = JSON.stringify(await db.table('ownKeys').toArray())
    expect(raw).not.toContain('nextPrekeyId')

    const p1 = generateX25519KeyPair()
    const p2 = generateX25519KeyPair()
    await stores.keys.putSignedPrekey(1, p1, 100)
    await stores.keys.putSignedPrekey(2, p2, 200)
    expect(await stores.keys.getSignedPrekey(1)).toEqual(p1)
    const p3 = generateX25519KeyPair()
    await stores.keys.putSignedPrekey(3, p3, 300)
    await stores.keys.retireSignedPrekey(1, 400)
    await stores.keys.retireSignedPrekey(2, 500)

    // Retention counts from retirement, not creation.
    await stores.keys.deleteSignedPrekeysRetiredBefore(400)
    expect(await stores.keys.getSignedPrekey(1)).toEqual(p1)
    await stores.keys.deleteSignedPrekeysRetiredBefore(401)
    expect(await stores.keys.getSignedPrekey(1)).toBeUndefined()
    expect(await stores.keys.getSignedPrekey(2)).toEqual(p2)

    // The current key (never retired) is kept however old it is.
    await stores.keys.deleteSignedPrekeysRetiredBefore(Number.MAX_SAFE_INTEGER)
    expect(await stores.keys.getSignedPrekey(2)).toBeUndefined()
    expect(await stores.keys.getSignedPrekey(3)).toEqual(p3)
  })

  test('takeOneTimePrekey returns the key once', async () => {
    const pair = generateX25519KeyPair()
    await stores.keys.putOneTimePrekeys([{ id: 7, pair }])
    expect(await stores.keys.takeOneTimePrekey(7)).toEqual(pair)
    expect(await stores.keys.takeOneTimePrekey(7)).toBeUndefined()
  })

  test('getOneTimePrekey reads without deleting', async () => {
    const pair = generateX25519KeyPair()
    await stores.keys.putOneTimePrekeys([{ id: 8, pair }])
    expect(await stores.keys.getOneTimePrekey(8)).toEqual(pair)
    expect(await stores.keys.getOneTimePrekey(8)).toEqual(pair)
    expect(await stores.keys.getOneTimePrekey(9)).toBeUndefined()
  })
})

describe('prepared writes', () => {
  const rec = {
    partnerId: 'p1',
    active: { rk: 'ROOTSECRET', initEk: 'e' },
    previous: [],
    partnerIdentityKey: 'ik',
    pendingPrekey: null,
  } as unknown as SessionRecord

  test('commit applies session, identity, prekey deletion and message together or not at all', async () => {
    await stores.keys.putOneTimePrekeys([{ id: 7, pair: generateX25519KeyPair() }])
    const writes = [
      await stores.prepare.session(rec),
      await stores.prepare.identity('p1', { identityKey: 'ik', verified: false }),
      stores.prepare.deleteOneTimePrekey(7),
      await stores.prepare.message(msg()),
    ]
    // A row without a key fails inside the transaction, after the others were written.
    const broken = await stores.prepare.message(msg({ localId: undefined as unknown as string }))
    await expect(stores.commit([...writes, broken])).rejects.toBeInstanceOf(Error)
    expect(await stores.sessions.get('p1')).toBeUndefined()
    expect(await stores.identities.get('p1')).toBeUndefined()
    expect(await stores.keys.getOneTimePrekey(7)).toBeDefined()
    expect(await stores.messages.get('l1')).toBeUndefined()

    await stores.commit(writes)
    expect(await stores.sessions.get('p1')).toEqual(rec)
    expect(await stores.identities.get('p1')).toEqual({ identityKey: 'ik', verified: false })
    expect(await stores.keys.getOneTimePrekey(7)).toBeUndefined()
    expect(await stores.messages.get('l1')).toEqual(msg())
    expect(JSON.stringify(await db.table('sessions').toArray())).not.toContain('ROOTSECRET')
  })

  test('commit deletes sessions and identities', async () => {
    await stores.sessions.put(rec)
    await stores.identities.put('p1', { identityKey: 'ik', verified: true })
    await stores.commit([stores.prepare.deleteSession('p1'), stores.prepare.deleteIdentity('p1')])
    expect(await stores.sessions.get('p1')).toBeUndefined()
    expect(await stores.identities.get('p1')).toBeUndefined()
    await stores.commit([])
  })

  test('latestPerConversation returns the newest message of each conversation', async () => {
    expect(await stores.messages.latestPerConversation()).toEqual([])
    const at = (s: number) => `2026-01-01T00:00:0${s}.000Z`
    await stores.messages.add(msg({ localId: 'a1', conversationId: 'a', createdAt: at(1) }))
    await stores.messages.add(msg({ localId: 'a2', conversationId: 'a', createdAt: at(3) }))
    await stores.messages.add(msg({ localId: 'b1', conversationId: 'b', createdAt: at(2) }))
    await stores.messages.add(msg({ localId: 'c1', conversationId: 'c', createdAt: at(0) }))
    const latest = await stores.messages.latestPerConversation()
    expect(latest.map((m) => m.localId).sort()).toEqual(['a2', 'b1', 'c1'])
  })
})

describe('backup recording', () => {
  const state = {
    recoveryKey: formatRecoveryKey(generateRecoveryKey()),
    nextSeq: 7,
    cardDismissed: true,
  }

  test('records are not written while backup is off', async () => {
    await stores.messages.add(msg({ status: 'waiting' }))
    await stores.messages.update('l1', { status: 'sent' })
    await stores.commit([await stores.prepare.message(msg({ status: 'sent' }))])
    expect(await stores.outbox.count()).toBe(0)
    expect(await stores.backupState.get()).toBeUndefined()
  })

  test('a stored message and its outbox record commit together', async () => {
    await stores.backupState.replace(state)
    db.outbox.hook('creating', () => {
      throw new Error('outbox full')
    })
    await expect(stores.messages.add(msg({ status: 'waiting' }))).rejects.toThrow('outbox full')
    expect(await stores.messages.get('l1')).toBeUndefined()
    await stores.messages.add(msg())
    await expect(stores.messages.update('l1', { status: 'sent' })).rejects.toThrow('outbox full')
    expect(await stores.messages.get('l1')).toEqual(msg())
    expect(await stores.backupState.get()).toEqual(state)
  })

  test('ratchet, message, outbox and counter roll back together', async () => {
    await stores.backupState.replace(state)
    const writes = [
      await stores.prepare.session({ partnerId: 'p' } as SessionRecord),
      await stores.prepare.message(msg({ direction: 'in', status: 'received' })),
    ]
    db.backupState.hook('updating', () => {
      throw new Error('counter failed')
    })
    await expect(stores.commit(writes)).rejects.toThrow('counter failed')
    expect(await stores.sessions.get('p')).toBeUndefined()
    expect(await stores.messages.get('l1')).toBeUndefined()
    expect(await stores.outbox.count()).toBe(0)
    expect(await stores.backupState.get()).toEqual(state)
  })

  test('an update racing the initial snapshot wins over its waiting record', async () => {
    await stores.messages.add(msg({ status: 'waiting' }))
    await Promise.all([
      stores.backupState.replace(state, true),
      stores.messages.update('l1', { status: 'sent', serverId: 's1' }),
    ])
    expect((await stores.outbox.take(10)).map(({ record }) => record)).toMatchObject([
      { localId: 'l1', status: 'waiting', seq: 7 },
      { localId: 'l1', status: 'sent', serverId: 's1', seq: 8 },
    ])
  })

  test('only sealed history and state reach IndexedDB; concurrent writes share one sequence', async () => {
    await stores.backupState.replace(state)
    const writes = [
      await stores.prepare.message(msg({ localId: 'pending', kind: 'pending' })),
      await stores.prepare.message(msg({ localId: 'in', direction: 'in', status: 'received' })),
      await stores.prepare.message(msg({ localId: 'out', status: 'sent' })),
    ]
    await Promise.all([
      stores.messages.add(msg({ status: 'waiting' })),
      stores.messages.add(msg({ localId: 'other', status: 'sent' })),
      stores.commit(writes),
    ])
    const rows = await stores.outbox.take(10)
    expect(rows.map((r) => r.record.seq)).toEqual([7, 8, 9, 10])
    expect(await stores.backupState.get()).toEqual({ ...state, nextSeq: 11 })
    expect(Object.keys((await db.backupState.get('backup'))!).sort()).toEqual(['id', 'sealed'])
    expect(Object.keys((await db.outbox.toArray())[0]!).sort()).toEqual(['id', 'sealed'])
    await stores.outbox.remove([rows[0]!.id])
    expect(await stores.outbox.take(2)).toEqual(rows.slice(1, 3))
    stores.setBackupRecording(false)
    await stores.messages.update('l1', { status: 'sent' })
    expect(await stores.outbox.count()).toBe(3)
  })
})

describe('sessions, identities, sync', () => {
  test('session round trip and delete, sealed at rest', async () => {
    const rec = {
      partnerId: 'p1',
      active: { rk: 'ROOTSECRET', initEk: 'e' },
      previous: [],
      partnerIdentityKey: 'ik',
      pendingPrekey: null,
    } as unknown as SessionRecord
    await stores.sessions.put(rec)
    expect(await stores.sessions.get('p1')).toEqual(rec)
    expect(JSON.stringify(await db.table('sessions').toArray())).not.toContain('ROOTSECRET')
    await stores.sessions.delete('p1')
    expect(await stores.sessions.get('p1')).toBeUndefined()
  })

  test('identity store and sync store', async () => {
    await stores.identities.put('p1', { identityKey: 'KEY', verified: true })
    expect(await stores.identities.get('p1')).toEqual({ identityKey: 'KEY', verified: true })
    expect(await stores.identities.get('p2')).toBeUndefined()
    await stores.identities.delete('p1')
    expect(await stores.identities.get('p1')).toBeUndefined()
    await stores.sync.set('c1', '2026-01-01T00:00:00.000Z')
    expect(await stores.sync.get('c1')).toBe('2026-01-01T00:00:00.000Z')
    expect(await stores.sync.get('c2')).toBeUndefined()
  })
})

describe('database lifecycle', () => {
  test('deleteUserDatabase removes everything and userDatabaseExists reports false', async () => {
    const id = 'lifecycle'
    const d = await openUserDatabase(id)
    expect(await userDatabaseExists(id)).toBe(true)
    await createStores(d, await Sealer.forDatabase(d)).sync.set('c', 'x')
    await deleteUserDatabase(id)
    expect(await userDatabaseExists(id)).toBe(false)
    const again = await openUserDatabase(id)
    expect(await again.table('sync').count()).toBe(0)
    await deleteUserDatabase(id)
  })
})

describe('schema version 2', () => {
  test('opens a version 1 database and keeps its messages', async () => {
    const id = 'upgrade-v1'
    const old = new Dexie(`orvyx-${id}`)
    old.version(1).stores({
      meta: 'key',
      ownKeys: 'id',
      signedPrekeys: 'id, retiredAt',
      oneTimePrekeys: 'id',
      sessions: 'partnerId',
      identities: 'partnerId',
      messages: 'localId, serverId, [conversationId+createdAt], [conversationId+direction]',
      sync: 'conversationId',
    })
    await old.open()
    await old.table('messages').put({
      localId: 'old',
      serverId: 's-old',
      conversationId: 'c1',
      direction: 'in',
      kind: 'text',
      status: 'received',
      createdAt: '2026-01-01T00:00:00.000Z',
      sealed: { iv: new Uint8Array(12), ct: new Uint8Array(16) },
    })
    old.close()
    const upgraded = await openUserDatabase(id)
    try {
      const row = await upgraded.messages.get('old')
      expect(row).toMatchObject({ localId: 'old', serverId: 's-old', status: 'received' })
      expect(await upgraded.messages.where('status').equals('received').count()).toBe(1)
    } finally {
      await deleteUserDatabase(id)
    }
  })

  test('waiting returns only waiting rows, oldest first, optionally per partner', async () => {
    await stores.messages.add(
      msg({
        localId: 'a',
        conversationId: 'p1',
        status: 'waiting',
        createdAt: '2026-01-03T00:00:00.000Z',
      }),
    )
    await stores.messages.add(
      msg({
        localId: 'b',
        conversationId: 'p2',
        status: 'waiting',
        createdAt: '2026-01-01T00:00:00.000Z',
      }),
    )
    await stores.messages.add(
      msg({
        localId: 'c',
        conversationId: 'p1',
        status: 'waiting',
        createdAt: '2026-01-02T00:00:00.000Z',
      }),
    )
    await stores.messages.add(msg({ localId: 'd', conversationId: 'p1', status: 'received' }))
    expect((await stores.messages.waiting()).map((m) => m.localId)).toEqual(['b', 'c', 'a'])
    expect((await stores.messages.waiting('p1')).map((m) => m.localId)).toEqual(['c', 'a'])
  })

  test('waiting sorts by instant, not by string, when ISO precision differs', async () => {
    // Server times have up to 7 fraction digits (or none); local ones have 3.
    const times: [string, string][] = [
      ['w4', '2026-01-01T00:00:00.500Z'],
      ['w1', '2026-01-01T00:00:00Z'],
      ['w3', '2026-01-01T00:00:00.5000000Z'],
      ['w2', '2026-01-01T00:00:00.4999999Z'],
    ]
    for (const [localId, createdAt] of times) {
      await stores.messages.add(
        msg({ localId, conversationId: 'p1', status: 'waiting', createdAt }),
      )
    }
    // w3 and w4 are the same instant: ties go by localId.
    expect((await stores.messages.waiting('p1')).map((m) => m.localId)).toEqual([
      'w1',
      'w2',
      'w3',
      'w4',
    ])
  })

  test('partnersWithWaiting lists distinct conversation ids', async () => {
    await stores.messages.add(msg({ localId: 'a', conversationId: 'p1', status: 'waiting' }))
    await stores.messages.add(msg({ localId: 'b', conversationId: 'p1', status: 'waiting' }))
    await stores.messages.add(msg({ localId: 'c', conversationId: 'p2', status: 'waiting' }))
    await stores.messages.add(msg({ localId: 'd', conversationId: 'p3', status: 'sent' }))
    expect((await stores.messages.partnersWithWaiting()).sort()).toEqual(['p1', 'p2'])
  })

  test('resend queue put, byState, count and delete', async () => {
    const q = stores.resendQueue
    await q.put({ serverId: 'a', partnerId: 'p1', state: 'queued' })
    await q.put({ serverId: 'b', partnerId: 'p1', state: 'queued' })
    await q.put({ serverId: 'c', partnerId: 'p2', state: 'requested' })
    expect(await q.count('queued')).toBe(2)
    expect(await q.byState('queued', 1)).toHaveLength(1)
    expect((await q.byState('requested', 10)).map((r) => r.serverId)).toEqual(['c'])
    await q.put({ serverId: 'a', partnerId: 'p1', state: 'requested' })
    expect(await q.count('queued')).toBe(1)
    await q.delete('a')
    expect(await q.count('requested')).toBe(1)
  })

  test('isKnown is true for a message serverId and a marked id only', async () => {
    await stores.messages.add(msg({ serverId: 's1' }))
    await stores.messages.markKnown('s2')
    expect(await stores.messages.isKnown('s1')).toBe(true)
    expect(await stores.messages.isKnown('s2')).toBe(true)
    expect(await stores.messages.isKnown('s3')).toBe(false)
  })
})
