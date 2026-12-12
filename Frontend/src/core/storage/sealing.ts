import { b64u, utf8 } from '../encoding'
import { DecryptError, randomBytes } from '../crypto/primitives'
import type { UserDatabase } from './db'

export type Sealed = { iv: Uint8Array; ct: Uint8Array }

const DEVICE_KEY = 'deviceKey'
const inFlight = new WeakMap<UserDatabase, Promise<CryptoKey>>()

/** Non-extractable AES-256-GCM key, generated once and stored (as a CryptoKey) in `meta`. */
export function getDeviceKey(db: UserDatabase): Promise<CryptoKey> {
  let p = inFlight.get(db)
  if (!p) {
    p = loadOrCreate(db)
    inFlight.set(db, p)
    p.catch(() => inFlight.delete(db))
  }
  return p
}

async function loadOrCreate(db: UserDatabase): Promise<CryptoKey> {
  const existing = await db.meta.get(DEVICE_KEY)
  if (existing) return existing.value
  const fresh = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, [
    'encrypt',
    'decrypt',
  ])
  // Re-check inside one transaction so a racing instance cannot overwrite the stored key.
  return db.transaction('rw', db.meta, async () => {
    const raced = await db.meta.get(DEVICE_KEY)
    if (raced) return raced.value
    await db.meta.put({ key: DEVICE_KEY, value: fresh })
    return fresh
  })
}

function replacer(_key: string, value: unknown): unknown {
  return value instanceof Uint8Array ? { $b: b64u.encode(value) } : value
}

function reviver(_key: string, value: unknown): unknown {
  if (value && typeof value === 'object' && '$b' in value && typeof value.$b === 'string') {
    return b64u.decode(value.$b)
  }
  return value
}

export class Sealer {
  private constructor(private readonly key: CryptoKey) {}

  static async forDatabase(db: UserDatabase): Promise<Sealer> {
    return new Sealer(await getDeviceKey(db))
  }

  async seal(value: unknown): Promise<Sealed> {
    const iv = randomBytes(12)
    const data = utf8.encode(JSON.stringify(value, replacer))
    const ct = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: iv as Uint8Array<ArrayBuffer> },
      this.key,
      data as Uint8Array<ArrayBuffer>,
    )
    return { iv, ct: new Uint8Array(ct) }
  }

  async open<T>(s: Sealed): Promise<T> {
    let pt: ArrayBuffer
    try {
      pt = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: s.iv as Uint8Array<ArrayBuffer> },
        this.key,
        s.ct as Uint8Array<ArrayBuffer>,
      )
    } catch {
      throw new DecryptError()
    }
    return JSON.parse(utf8.decode(new Uint8Array(pt)), reviver) as T
  }
}
