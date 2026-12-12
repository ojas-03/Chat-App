import { concatBytes } from '../encoding';
import {
  dh,
  generateX25519KeyPair,
  hkdf,
  identityToX25519Private,
  identityToX25519Public,
  verify,
  type KeyPair,
} from './primitives';

export class InvalidSignatureError extends Error {
  constructor(message = 'Invalid signed prekey signature') {
    super(message);
    this.name = 'InvalidSignatureError';
  }
}

export type PrekeyBundle = {
  identityKey: Uint8Array;
  signedPrekey: Uint8Array;
  signedPrekeyId: number;
  signature: Uint8Array;
  oneTimePrekey?: { id: number; publicKey: Uint8Array };
};

const F = new Uint8Array(32).fill(0xff);
const SALT = new Uint8Array(32);
const INFO = 'ChatApp X3DH v1';

function deriveKey(dhs: Uint8Array[]): Promise<Uint8Array> {
  return hkdf(concatBytes(F, ...dhs), SALT, INFO, 32);
}

export async function initiateX3dh(
  own: KeyPair,
  bundle: PrekeyBundle,
): Promise<{ sharedKey: Uint8Array; ad: Uint8Array; ephemeralPublic: Uint8Array }> {
  if (!verify(bundle.identityKey, bundle.signedPrekey, bundle.signature)) {
    throw new InvalidSignatureError();
  }
  const ek = generateX25519KeyPair();
  const dhs = [
    dh(identityToX25519Private(own.privateKey), bundle.signedPrekey),
    dh(ek.privateKey, identityToX25519Public(bundle.identityKey)),
    dh(ek.privateKey, bundle.signedPrekey),
  ];
  if (bundle.oneTimePrekey) dhs.push(dh(ek.privateKey, bundle.oneTimePrekey.publicKey));
  return {
    sharedKey: await deriveKey(dhs),
    ad: concatBytes(own.publicKey, bundle.identityKey),
    ephemeralPublic: ek.publicKey,
  };
}

export async function respondX3dh(
  own: KeyPair,
  signedPrekey: KeyPair,
  oneTimePrekey: KeyPair | undefined,
  initiatorIdentity: Uint8Array,
  ephemeralPublic: Uint8Array,
): Promise<{ sharedKey: Uint8Array; ad: Uint8Array }> {
  const dhs = [
    dh(signedPrekey.privateKey, identityToX25519Public(initiatorIdentity)),
    dh(identityToX25519Private(own.privateKey), ephemeralPublic),
    dh(signedPrekey.privateKey, ephemeralPublic),
  ];
  if (oneTimePrekey) dhs.push(dh(oneTimePrekey.privateKey, ephemeralPublic));
  return {
    sharedKey: await deriveKey(dhs),
    ad: concatBytes(initiatorIdentity, own.publicKey),
  };
}
