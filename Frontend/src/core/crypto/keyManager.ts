import type { Api } from '../api/endpoints'
import { b64u } from '../encoding'
import { withLock } from '../locks'
import type { OwnKeys, Stores } from '../storage/stores'
import { generateIdentityKeyPair, generateX25519KeyPair, sign, type KeyPair } from './primitives'

export type KeysApi = Pick<Api['keys'], 'uploadBundle' | 'fetchBundle' | 'prekeyCount'>

const DAY_MS = 24 * 60 * 60 * 1000
const PREKEY_BATCH = 100
const PREKEY_LOW_WATER = 20
const SIGNED_PREKEY_ROTATE_MS = 7 * DAY_MS
const SIGNED_PREKEY_KEEP_MS = 30 * DAY_MS
const LOCK = 'keys'

type OneTimePrekey = { id: number; pair: KeyPair }

/** The server holds another identity for this account: it was signed in on another browser. */
export class StaleDeviceError extends Error {
  constructor(message = 'This account is now active on another device') {
    super(message)
    this.name = 'StaleDeviceError'
  }
}

/**
 * Own identity, signed prekey and one-time prekeys. Private keys are always stored before the
 * matching public keys are uploaded, so the server never holds a key this device has lost.
 */
export class KeyManager {
  constructor(
    /** This account's user id: its bundle on the server is checked before re-uploading. */
    readonly userId: string,
    private readonly stores: Stores,
    private readonly api: KeysApi,
    /** Estimated server time (ms): `createdAt` is compared with server message timestamps. */
    private readonly now: () => number = Date.now,
  ) {}

  async ensureKeys(): Promise<{ created: boolean; identityPublic: Uint8Array; createdAt: number }> {
    return withLock(LOCK, async () => {
      let own = await this.stores.keys.getOwnKeys()
      const created = !own
      if (!own) {
        const now = this.now()
        own = {
          identity: generateIdentityKeyPair(),
          createdAt: now,
          nextPrekeyId: 1,
          signedPrekeyId: 1,
          signedPrekeyCreatedAt: now,
          bundleUploaded: false,
          identityUploaded: false,
        }
        await this.stores.keys.putSignedPrekey(1, generateX25519KeyPair(), now)
      }
      if (!own.bundleUploaded) {
        // A fresh batch on retry: ids from an earlier attempt may already be on the server.
        const added = await this.addPrekeys(own, PREKEY_BATCH)
        await this.upload(added.own, added.prekeys)
      }
      return { created, identityPublic: own.identity.publicKey, createdAt: own.createdAt }
    })
  }

  /**
   * True if the server holds another identity for this account: it signed in on another browser
   * and this device is stale. Fetching our own bundle consumes one of our one-time prekeys. An
   * identity that never reached the server is not checked (false): what the server holds is
   * older, and the pending upload will replace it.
   */
  async replacedOnServer(): Promise<boolean> {
    return withLock(LOCK, async () => {
      const own = await this.requireOwnKeys()
      return own.identityUploaded !== false && this.replaced(own)
    })
  }

  /** Own identity key pair; `ensureKeys` must have run. */
  async identity(): Promise<KeyPair> {
    return (await this.requireOwnKeys()).identity
  }

  async topUpPrekeys(): Promise<void> {
    await withLock(LOCK, async () => {
      const own = await this.requireOwnKeys()
      const { remainingCount } = await this.api.prekeyCount()
      if (remainingCount >= PREKEY_LOW_WATER) return
      const added = await this.addPrekeys(own, PREKEY_BATCH - remainingCount)
      await this.upload(added.own, added.prekeys)
    })
  }

  async rotateSignedPrekeyIfDue(): Promise<void> {
    await withLock(LOCK, async () => {
      let own = await this.requireOwnKeys()
      const now = this.now()
      if (now - own.signedPrekeyCreatedAt >= SIGNED_PREKEY_ROTATE_MS) {
        const id = own.signedPrekeyId + 1
        await this.stores.keys.putSignedPrekey(id, generateX25519KeyPair(), now)
        await this.stores.keys.retireSignedPrekey(own.signedPrekeyId, now)
        own = { ...own, signedPrekeyId: id, signedPrekeyCreatedAt: now, bundleUploaded: false }
        await this.stores.keys.saveOwnKeys(own)
      }
      if (!own.bundleUploaded) await this.upload(own, [])
      await this.stores.keys.deleteSignedPrekeysRetiredBefore(now - SIGNED_PREKEY_KEEP_MS)
    })
  }

  private async requireOwnKeys(): Promise<OwnKeys> {
    const own = await this.stores.keys.getOwnKeys()
    if (!own) throw new Error('Own keys have not been created')
    return own
  }

  /** Generates and stores `count` one-time prekeys with fresh ids, and saves the advanced id. */
  private async addPrekeys(
    own: OwnKeys,
    count: number,
  ): Promise<{ own: OwnKeys; prekeys: OneTimePrekey[] }> {
    const prekeys = Array.from({ length: count }, (_, i) => ({
      id: own.nextPrekeyId + i,
      pair: generateX25519KeyPair(),
    }))
    await this.stores.keys.putOneTimePrekeys(prekeys)
    const next = { ...own, nextPrekeyId: own.nextPrekeyId + count }
    await this.stores.keys.saveOwnKeys(next)
    return { own: next, prekeys }
  }

  private async replaced(own: OwnKeys): Promise<boolean> {
    const dto = await this.api.fetchBundle(this.userId)
    if (!dto) return false
    if (dto.identityPublicKey !== b64u.encode(own.identity.publicKey)) return true
    // The server handed that one-time prekey to us: nobody will ever use it, so drop it.
    if (dto.oneTimePrekey) await this.stores.keys.takeOneTimePrekey(dto.oneTimePrekey.keyId)
    return false
  }

  /**
   * Uploads the current bundle (same identity, so the server appends the one-time prekeys).
   * Once this identity has been on the server, the upload first checks that the server still
   * holds it: re-uploading over a newer sign-in elsewhere would take the account back.
   */
  private async upload(own: OwnKeys, prekeys: OneTimePrekey[]): Promise<void> {
    const spk = await this.stores.keys.getSignedPrekey(own.signedPrekeyId)
    if (!spk) throw new Error('Current signed prekey is missing')
    if (own.identityUploaded !== false && (await this.replaced(own))) throw new StaleDeviceError()
    await this.api.uploadBundle({
      identityPublicKey: b64u.encode(own.identity.publicKey),
      signedPrekey: b64u.encode(spk.publicKey),
      signedPrekeySignature: b64u.encode(sign(own.identity.privateKey, spk.publicKey)),
      signedPrekeyId: own.signedPrekeyId,
      oneTimePrekeys: prekeys.map((k) => ({
        keyId: k.id,
        publicKey: b64u.encode(k.pair.publicKey),
      })),
    })
    if (!own.bundleUploaded || !own.identityUploaded) {
      await this.stores.keys.saveOwnKeys({ ...own, bundleUploaded: true, identityUploaded: true })
    }
  }
}
