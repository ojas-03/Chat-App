import { b64u } from '../encoding'

/** `b64u(SHA-256(identityPublicKey)[0..16])`: how a v2 envelope names the identity it targets. */
export async function identityFingerprint(identityPublicKey: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new Uint8Array(identityPublicKey))
  return b64u.encode(new Uint8Array(digest).slice(0, 16))
}
