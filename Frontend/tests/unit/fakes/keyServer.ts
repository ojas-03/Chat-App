import type { Api } from '@/core/api/endpoints'
import { ApiError } from '@/core/api/http'
import type { OneTimePrekeyDto, PrekeyBundleDto, UploadBundleRequest } from '@/core/api/types'
import { identityFingerprint } from '@/core/crypto/fingerprint'
import type { KeysApi } from '@/core/crypto/keyManager'
import { b64u } from '@/core/encoding'

type StoredBundle = Omit<PrekeyBundleDto, 'oneTimePrekey'> & {
  oneTimePrekeys: OneTimePrekeyDto[]
  /** Every id uploaded under the current identity, consumed or not (the backend's unique index). */
  usedIds: Set<number>
}

/** In-memory `/api/keys` mirroring Backend KeyService semantics. */
export class FakeKeyServer {
  readonly bundles = new Map<string, StoredBundle>()
  /** Successful uploads, in order. */
  readonly uploads: { userId: string; req: UploadBundleRequest }[] = []
  /** Bundle fetches, in order: who asked for whose bundle. */
  readonly fetches: { by: string; target: string }[] = []
  /** Number of upcoming uploads that fail with a 503. */
  failUploads = 0
  /** Number of upcoming bundle fetches that fail as if offline. */
  failFetches = 0

  api(userId: string): KeysApi & Pick<Api['keys'], 'retireBundle'> {
    return {
      retireBundle: async (fingerprint) => void (await this.retire(userId, fingerprint)),
      uploadBundle: async (req) => this.upload(userId, req),
      fetchBundle: async (target) => {
        if (this.failFetches > 0) {
          this.failFetches -= 1
          throw new TypeError('Failed to fetch')
        }
        this.fetches.push({ by: userId, target })
        return this.fetch(target)
      },
      prekeyCount: async () => ({ remainingCount: this.remaining(userId) }),
    }
  }

  /**
   * `DELETE /api/keys/bundle?fingerprint=…`: removes the bundle and its one-time prekeys only when
   * the stored identity has this fingerprint (otherwise nothing). True when it removed one.
   */
  async retire(userId: string, fingerprint: string): Promise<boolean> {
    const b = this.bundles.get(userId)
    if (!b) return false
    if ((await identityFingerprint(b64u.decode(b.identityPublicKey))) !== fingerprint) return false
    this.bundles.delete(userId)
    return true
  }

  remaining(userId: string): number {
    return this.bundles.get(userId)?.oneTimePrekeys.length ?? 0
  }

  private upload(userId: string, req: UploadBundleRequest): void {
    if (this.failUploads > 0) {
      this.failUploads -= 1
      throw new ApiError(503, 'Service Unavailable')
    }
    const ids = req.oneTimePrekeys.map((k) => k.keyId)
    if (new Set(ids).size !== ids.length) throw new ApiError(400, 'Bad Request')

    const existing = this.bundles.get(userId)
    const sameIdentity = existing?.identityPublicKey === req.identityPublicKey
    const usedIds = sameIdentity ? existing.usedIds : new Set<number>()
    if (ids.some((id) => usedIds.has(id))) throw new ApiError(409, 'Conflict')

    for (const id of ids) usedIds.add(id)
    this.bundles.set(userId, {
      identityPublicKey: req.identityPublicKey,
      signedPrekey: req.signedPrekey,
      signedPrekeySignature: req.signedPrekeySignature,
      signedPrekeyId: req.signedPrekeyId,
      oneTimePrekeys: [...(sameIdentity ? existing.oneTimePrekeys : []), ...req.oneTimePrekeys],
      usedIds,
    })
    this.uploads.push({ userId, req: structuredClone(req) })
  }

  private fetch(userId: string): PrekeyBundleDto | null {
    const b = this.bundles.get(userId)
    if (!b) return null
    return {
      identityPublicKey: b.identityPublicKey,
      signedPrekey: b.signedPrekey,
      signedPrekeySignature: b.signedPrekeySignature,
      signedPrekeyId: b.signedPrekeyId,
      oneTimePrekey: b.oneTimePrekeys.shift() ?? null,
    }
  }
}
