import { b64u, bytesEqual } from '../encoding'
import { Emitter } from '../events'
import { withLock } from '../locks'
import type { SessionRecord, SessionState, Stores } from '../storage/stores'
import {
  decodePayload,
  encodePayload,
  parseEnvelope,
  serializeEnvelope,
  type Envelope,
  type Payload,
  type X3dhHeader,
} from './envelope'
import type { KeyManager, KeysApi } from './keyManager'
import { DecryptError, type KeyPair } from './primitives'
import {
  DuplicateMessageError,
  initReceiver,
  initSender,
  purgeSkipped,
  ratchetDecrypt,
  ratchetEncrypt,
  type Header,
} from './ratchet'
import { initiateX3dh, respondX3dh, type PrekeyBundle } from './x3dh'

export class NoBundleError extends Error {
  constructor(message = 'The partner has no prekey bundle') {
    super(message)
    this.name = 'NoBundleError'
  }
}

export class StaleDeviceError extends Error {
  constructor(message = 'This account is now active on another device') {
    super(message)
    this.name = 'StaleDeviceError'
  }
}

const MAX_PREVIOUS = 5

type Events = { identityChanged: [partnerId: string]; staleDevice: []; prekeyUsed: [] }

const sessionLock = (partnerId: string) => 'session:' + partnerId

/**
 * One active Double Ratchet session per partner plus up to 5 previous ones for in-flight
 * messages. Every read-modify-write of a partner's record runs under that partner's lock, and a
 * record or identity is written only after the message it depends on has decrypted.
 */
export class SessionManager extends Emitter<Events> {
  constructor(
    readonly userId: string,
    private readonly stores: Stores,
    private readonly keysApi: KeysApi,
    private readonly keyManager: KeyManager,
    private readonly now: () => number = Date.now,
  ) {
    super()
  }

  encrypt(partnerId: string, payload: Payload): Promise<string> {
    return withLock(sessionLock(partnerId), async () => {
      const existing = await this.stores.sessions.get(partnerId)
      const record = existing ?? (await this.startSession(partnerId))
      const out = await ratchetEncrypt(record.active, encodePayload(payload))
      const h = { dh: b64u.encode(out.header.dh), pn: out.header.pn, n: out.header.n }
      const c = b64u.encode(out.ciphertext)
      const envelope: Envelope = record.pendingPrekey
        ? { v: 1, t: 'prekey', x3dh: record.pendingPrekey, h, c }
        : { v: 1, t: 'msg', h, c }

      const changed = !existing && (await this.trust(partnerId, record.partnerIdentityKey))
      await this.stores.sessions.put({
        ...record,
        active: { ...out.state, initEk: record.active.initEk },
      })
      if (changed) this.emit('identityChanged', partnerId)
      return serializeEnvelope(envelope)
    })
  }

  decrypt(
    partnerId: string,
    envelopeText: string,
  ): Promise<{ payload: Payload; ratchetKey: string }> {
    return withLock(sessionLock(partnerId), async () => {
      const env = parseEnvelope(envelopeText)
      const header: Header = { dh: b64u.decode(env.h.dh), pn: env.h.pn, n: env.h.n }
      const ciphertext = b64u.decode(env.c)
      const now = this.now()
      const plaintext = env.x3dh
        ? await this.decryptPrekey(partnerId, env.x3dh, header, ciphertext, now)
        : await this.decryptMsg(partnerId, header, ciphertext, now)
      // The ratchet has advanced: a payload this version cannot read is still consumed.
      return { payload: decodePayload(plaintext), ratchetKey: `${env.h.dh}:${env.h.n}` }
    })
  }

  /** Drops the session and the recorded identity, so the next bundle is trusted as first use. */
  async resetSession(partnerId: string): Promise<void> {
    await withLock(sessionLock(partnerId), async () => {
      await this.stores.sessions.delete(partnerId)
      await this.stores.identities.delete(partnerId)
    })
    this.emit('identityChanged', partnerId)
  }

  /** Builds (without saving) an initiator session from a freshly fetched, verified bundle. */
  private async startSession(partnerId: string): Promise<SessionRecord> {
    const dto = await this.keysApi.fetchBundle(partnerId)
    if (!dto) throw new NoBundleError()
    const bundle: PrekeyBundle = {
      identityKey: b64u.decode(dto.identityPublicKey),
      signedPrekey: b64u.decode(dto.signedPrekey),
      signedPrekeyId: dto.signedPrekeyId,
      signature: b64u.decode(dto.signedPrekeySignature),
    }
    if (dto.oneTimePrekey) {
      bundle.oneTimePrekey = {
        id: dto.oneTimePrekey.keyId,
        publicKey: b64u.decode(dto.oneTimePrekey.publicKey),
      }
    }
    const own = await this.keyManager.identity()
    const { sharedKey, ad, ephemeralPublic } = await initiateX3dh(own, bundle)
    const ratchet = await initSender(sharedKey, ad, bundle.signedPrekey)
    const ek = b64u.encode(ephemeralPublic)
    const rik = b64u.encode(bundle.identityKey)
    const pendingPrekey: X3dhHeader = {
      ik: b64u.encode(own.publicKey),
      ek,
      spk: bundle.signedPrekeyId,
      rik,
    }
    if (bundle.oneTimePrekey) pendingPrekey.opk = bundle.oneTimePrekey.id
    return {
      partnerId,
      active: { ...ratchet, initEk: ek },
      previous: [],
      partnerIdentityKey: rik,
      pendingPrekey,
    }
  }

  private async decryptMsg(
    partnerId: string,
    header: Header,
    ciphertext: Uint8Array,
    now: number,
  ): Promise<Uint8Array> {
    const record = await this.stores.sessions.get(partnerId)
    if (!record) throw new DecryptError()
    const all = [record.active, ...record.previous]
    return this.decryptExisting(record, all.keys(), header, ciphertext, now)
  }

  private async decryptPrekey(
    partnerId: string,
    x: X3dhHeader,
    header: Header,
    ciphertext: Uint8Array,
    now: number,
  ): Promise<Uint8Array> {
    const own = await this.keyManager.identity()
    if (!bytesEqual(b64u.decode(x.rik), own.publicKey)) {
      this.emit('staleDevice')
      throw new StaleDeviceError()
    }
    const ek = b64u.decode(x.ek)
    const record = await this.stores.sessions.get(partnerId)
    if (record) {
      const all = [record.active, ...record.previous]
      const i = all.findIndex((s) => bytesEqual(b64u.decode(s.initEk), ek))
      if (i >= 0) return this.decryptExisting(record, [i], header, ciphertext, now)
    }

    const spk = await this.stores.keys.getSignedPrekey(x.spk)
    if (!spk) throw new DecryptError()
    let opk: KeyPair | undefined
    if (x.opk !== undefined) {
      opk = await this.stores.keys.takeOneTimePrekey(x.opk)
      if (!opk) throw new DecryptError()
    }
    const ik = b64u.decode(x.ik)
    // Malformed or low-order keys make the DH functions throw raw errors.
    const opened = await respondX3dh(own, spk, opk, ik, ek)
      .then(({ sharedKey, ad }) =>
        ratchetDecrypt(initReceiver(sharedKey, ad, spk), header, ciphertext, now),
      )
      .catch(() => {
        throw new DecryptError()
      })

    const identityKey = b64u.encode(ik)
    const changed = await this.trust(partnerId, identityKey)
    await this.stores.sessions.put({
      partnerId,
      active: { ...purgeSkipped(opened.state, now), initEk: b64u.encode(ek) },
      previous: record ? [record.active, ...record.previous].slice(0, MAX_PREVIOUS) : [],
      partnerIdentityKey: identityKey,
      pendingPrekey: null,
    })
    if (changed) this.emit('identityChanged', partnerId)
    this.emit('prekeyUsed')
    return opened.plaintext
  }

  /**
   * Tries the sessions at `indexes` (0 = active, then previous) and saves only the one that
   * opens the message, in place. Decrypting in the active session ends the prekey phase.
   */
  private async decryptExisting(
    record: SessionRecord,
    indexes: Iterable<number>,
    header: Header,
    ciphertext: Uint8Array,
    now: number,
  ): Promise<Uint8Array> {
    const all = [record.active, ...record.previous]
    let duplicate = false
    for (const i of indexes) {
      const session = all[i]!
      let opened
      try {
        opened = await ratchetDecrypt(session, header, ciphertext, now)
      } catch (e) {
        if (e instanceof DuplicateMessageError) duplicate = true
        continue
      }
      const saved: SessionState = { ...purgeSkipped(opened.state, now), initEk: session.initEk }
      await this.stores.sessions.put(
        i === 0
          ? { ...record, active: saved, pendingPrekey: null }
          : { ...record, previous: record.previous.map((p, j) => (j === i - 1 ? saved : p)) },
      )
      return opened.plaintext
    }
    throw duplicate ? new DuplicateMessageError() : new DecryptError()
  }

  /** TOFU: records a first-seen identity; a different one replaces it unverified. True if replaced. */
  private async trust(partnerId: string, identityKey: string): Promise<boolean> {
    const stored = await this.stores.identities.get(partnerId)
    if (stored?.identityKey === identityKey) return false
    await this.stores.identities.put(partnerId, { identityKey, verified: false })
    return stored !== undefined
  }
}
