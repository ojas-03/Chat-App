import { b64u, bytesEqual } from '../encoding'
import { Emitter } from '../events'
import { withLock } from '../locks'
import type {
  PreparedWrite,
  SessionRecord,
  SessionState,
  StoredIdentity,
  Stores,
} from '../storage/stores'
import {
  decodePayload,
  encodePayload,
  parseEnvelope,
  serializeEnvelope,
  type Envelope,
  type Payload,
  type X3dhHeader,
} from './envelope'
import { identityFingerprint } from './fingerprint'
import { StaleDeviceError, type KeyManager, type KeysApi } from './keyManager'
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

export { StaleDeviceError }

export class NoBundleError extends Error {
  constructor(message = 'The partner has no prekey bundle') {
    super(message)
    this.name = 'NoBundleError'
  }
}

/** A `msg` envelope from a partner this device has no session with (it lost or never had one). */
export class NoSessionError extends DecryptError {
  constructor() {
    super()
    this.name = 'NoSessionError'
  }
}

const MAX_PREVIOUS = 5

type Events = { identityChanged: [partnerId: string]; staleDevice: []; prekeyUsed: [] }

/** What an encrypt or decrypt changes. Nothing is written until it is committed. */
export type SessionChange = {
  partnerId: string
  /** The partner's session record to save. */
  session: SessionRecord
  /** A first-seen or replaced identity to store. */
  identity?: StoredIdentity
  /** `identity` replaces a different one: "security code changed". */
  identityChanged: boolean
  /** The one-time prekey a new inbound session used; deleted with the commit. */
  usedOneTimePrekey?: number
  /** A prekey message created a new inbound session (prekeys may need topping up). */
  prekeyUsed: boolean
}

/** `payload` is null when the message decrypted but this version cannot read its payload. */
export type Decrypted = SessionChange & { payload: Payload | null; ratchetKey: string }
export type Encrypted = SessionChange & { envelope: string }

/**
 * Persists a change: `writes` (already sealed) plus the caller's own rows, in one transaction.
 * It runs under the partner's session lock; events are emitted only after it resolves.
 */
export type Commit<R> = (writes: PreparedWrite[], result: R) => Promise<void>

const sessionLock = (partnerId: string) => 'session:' + partnerId

/**
 * One active Double Ratchet session per partner plus up to 5 previous ones for in-flight
 * messages. Each encrypt or decrypt reads, computes and commits under that partner's lock; the
 * computation itself writes nothing, so a message that is never stored never advances the
 * ratchet, and a forged prekey message never touches a one-time prekey.
 */
export class SessionManager extends Emitter<Events> {
  constructor(
    readonly userId: string,
    private readonly stores: Stores,
    private readonly keysApi: KeysApi,
    private readonly keyManager: KeyManager,
    private readonly now: () => number = Date.now,
    /** Runs before a new outbound session is built; may throw to refuse it. */
    private readonly beforeNewSession: () => Promise<void> = async () => {},
  ) {
    super()
  }

  /** Encrypts for `partnerId`; `commit` stores the session (and e.g. the outgoing row). */
  encrypt(
    partnerId: string,
    payload: Payload,
    commit: Commit<Encrypted> = (w) => this.stores.commit(w),
  ): Promise<string> {
    return withLock(sessionLock(partnerId), async () => {
      const result = await this.seal(partnerId, payload)
      await commit(await this.writes(result), result)
      this.emitAfterCommit(result)
      return result.envelope
    })
  }

  /** Decrypts an envelope from `partnerId`; `commit` stores the session (and the message row). */
  decrypt(
    partnerId: string,
    envelopeText: string,
    commit: Commit<Decrypted> = (w) => this.stores.commit(w),
  ): Promise<Decrypted> {
    return withLock(sessionLock(partnerId), async () => {
      const result = await this.open(partnerId, envelopeText)
      await commit(await this.writes(result), result)
      this.emitAfterCommit(result)
      return result
    })
  }

  /** Drops the session and the recorded identity, so the next bundle is trusted as first use. */
  async resetSession(partnerId: string): Promise<void> {
    await withLock(sessionLock(partnerId), () =>
      this.stores.commit([
        this.stores.prepare.deleteSession(partnerId),
        this.stores.prepare.deleteIdentity(partnerId),
      ]),
    )
    this.emit('identityChanged', partnerId)
  }

  /** Drops only the session (the stored identity stays); the next encrypt runs a fresh X3DH. */
  async restartSession(partnerId: string): Promise<void> {
    await withLock(sessionLock(partnerId), () =>
      this.stores.commit([this.stores.prepare.deleteSession(partnerId)]),
    )
  }

  /** The recipient fingerprint a v2 envelope was addressed to; undefined for v1 or non-envelopes. */
  recipientOf(envelopeText: string): string | undefined {
    try {
      return parseEnvelope(envelopeText).to
    } catch {
      return undefined
    }
  }

  /** The fingerprint of this device's identity key, as partners address it. */
  async ownFingerprint(): Promise<string> {
    return identityFingerprint((await this.keyManager.identity()).publicKey)
  }

  /** Side-effect free (apart from fetching a bundle): the envelope and the session to save. */
  private async seal(partnerId: string, payload: Payload): Promise<Encrypted> {
    const existing = await this.stores.sessions.get(partnerId)
    const record = existing ?? (await this.startSession(partnerId))
    const out = await ratchetEncrypt(record.active, encodePayload(payload))
    const h = { dh: b64u.encode(out.header.dh), pn: out.header.pn, n: out.header.n }
    const c = b64u.encode(out.ciphertext)
    const to = await identityFingerprint(b64u.decode(record.partnerIdentityKey))
    const envelope: Envelope = record.pendingPrekey
      ? { v: 2, to, t: 'prekey', x3dh: record.pendingPrekey, h, c }
      : { v: 2, to, t: 'msg', h, c }
    if (payload.resendOf !== undefined) envelope.ro = payload.resendOf
    const trust = existing ? { identityChanged: false } : await this.trust(partnerId, record)
    return {
      partnerId,
      session: { ...record, active: { ...out.state, initEk: record.active.initEk } },
      ...trust,
      prekeyUsed: false,
      envelope: serializeEnvelope(envelope),
    }
  }

  /** Side-effect free: the payload and everything a successful decrypt must store. */
  private async open(partnerId: string, envelopeText: string): Promise<Decrypted> {
    const env = parseEnvelope(envelopeText)
    const header: Header = { dh: b64u.decode(env.h.dh), pn: env.h.pn, n: env.h.n }
    const ciphertext = b64u.decode(env.c)
    const now = this.now()
    const opened = env.x3dh
      ? await this.openPrekey(partnerId, env.x3dh, header, ciphertext, now)
      : await this.openMsg(partnerId, header, ciphertext, now)
    const { plaintext, ...change } = opened
    let payload: Payload | null = null
    try {
      payload = decodePayload(plaintext)
    } catch {
      // Still committed: the ratchet position is consumed even if this version cannot read it.
    }
    return { ...change, payload, ratchetKey: `${env.h.dh}:${env.h.n}` }
  }

  /** Seals the rows a change writes; the caller adds its own and commits them together. */
  private async writes(change: SessionChange): Promise<PreparedWrite[]> {
    const { prepare } = this.stores
    const out = [await prepare.session(change.session)]
    if (change.identity) out.push(await prepare.identity(change.partnerId, change.identity))
    if (change.usedOneTimePrekey !== undefined) {
      out.push(prepare.deleteOneTimePrekey(change.usedOneTimePrekey))
    }
    return out
  }

  private emitAfterCommit(change: SessionChange): void {
    if (change.identityChanged) this.emit('identityChanged', change.partnerId)
    if (change.prekeyUsed) this.emit('prekeyUsed')
  }

  /** Builds (without saving) an initiator session from a freshly fetched, verified bundle. */
  private async startSession(partnerId: string): Promise<SessionRecord> {
    await this.beforeNewSession()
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

  private async openMsg(
    partnerId: string,
    header: Header,
    ciphertext: Uint8Array,
    now: number,
  ): Promise<Opened> {
    const record = await this.stores.sessions.get(partnerId)
    if (!record) throw new NoSessionError()
    const all = [record.active, ...record.previous]
    return this.openExisting(record, all.keys(), header, ciphertext, now)
  }

  private async openPrekey(
    partnerId: string,
    x: X3dhHeader,
    header: Header,
    ciphertext: Uint8Array,
    now: number,
  ): Promise<Opened> {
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
      if (i >= 0) return this.openExisting(record, [i], header, ciphertext, now)
    }

    const spk = await this.stores.keys.getSignedPrekey(x.spk)
    if (!spk) throw new DecryptError()
    let opk: KeyPair | undefined
    if (x.opk !== undefined) {
      // Read only: it is deleted with the commit, once the message has proved genuine.
      opk = await this.stores.keys.getOneTimePrekey(x.opk)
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
    const session: SessionRecord = {
      partnerId,
      active: { ...purgeSkipped(opened.state, now), initEk: b64u.encode(ek) },
      previous: record ? [record.active, ...record.previous].slice(0, MAX_PREVIOUS) : [],
      partnerIdentityKey: identityKey,
      pendingPrekey: null,
    }
    return {
      partnerId,
      session,
      ...(await this.trust(partnerId, session)),
      usedOneTimePrekey: x.opk,
      prekeyUsed: true,
      plaintext: opened.plaintext,
    }
  }

  /**
   * Tries the sessions at `indexes` (0 = active, then previous); the one that opens the message
   * is updated in place. Decrypting in the active session ends the prekey phase.
   */
  private async openExisting(
    record: SessionRecord,
    indexes: Iterable<number>,
    header: Header,
    ciphertext: Uint8Array,
    now: number,
  ): Promise<Opened> {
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
      return {
        partnerId: record.partnerId,
        session:
          i === 0
            ? { ...record, active: saved, pendingPrekey: null }
            : { ...record, previous: record.previous.map((p, j) => (j === i - 1 ? saved : p)) },
        identityChanged: false,
        prekeyUsed: false,
        plaintext: opened.plaintext,
      }
    }
    throw duplicate ? new DuplicateMessageError() : new DecryptError()
  }

  /** TOFU: a first-seen identity is recorded; a different one replaces it, unverified. */
  private async trust(
    partnerId: string,
    session: SessionRecord,
  ): Promise<Pick<SessionChange, 'identity' | 'identityChanged'>> {
    const identityKey = session.partnerIdentityKey
    const stored = await this.stores.identities.get(partnerId)
    if (stored?.identityKey === identityKey) return { identityChanged: false }
    return { identity: { identityKey, verified: false }, identityChanged: stored !== undefined }
  }
}

type Opened = SessionChange & { plaintext: Uint8Array }
