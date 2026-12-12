import { b64u, utf8 } from '../encoding'
import { Emitter } from '../events'
import { ApiError, readError } from './http'
import type { AuthResponse, UserProfile } from './types'

const REFRESH_LEAD_MS = 60_000
const MAX_TIMEOUT_MS = 2 ** 31 - 1

type FetchFn = typeof fetch
type AuthEvents = { expired: [] }

/** The `iat` and `exp` claims (seconds) of a JWT, read without verifying it; null if unreadable. */
function tokenTimes(token: string): { iat: number; exp: number } | null {
  try {
    const claims = JSON.parse(utf8.decode(b64u.decode(token.split('.')[1] ?? ''))) as unknown
    if (typeof claims !== 'object' || claims === null) return null
    const { iat, exp } = claims as Record<string, unknown>
    if (typeof iat !== 'number' || typeof exp !== 'number' || exp <= iat) return null
    return { iat, exp }
  } catch {
    return null
  }
}

/**
 * Thrown instead of refreshing while another tab runs the app: that tab owns the refresh cookie,
 * and a second refresh from here would rotate it under that tab (or revoke the whole family).
 */
export class SessionSuspendedError extends Error {
  constructor() {
    super('Session is active in another tab')
    this.name = 'SessionSuspendedError'
  }
}

/**
 * In-memory access token with single-flight refresh. The refresh token lives in an httpOnly cookie.
 * Times the server sets are never compared with the local clock directly: the token's `iat`
 * gives the server clock offset, and its lifetime runs from the moment it was received.
 */
export class AuthSession {
  private token: string | null = null
  /** Local time (ms) at which the access token expires. */
  private expiresAt = 0
  /** Server clock minus local clock (ms), estimated from the last token received. */
  private offset = 0
  private user: UserProfile | null = null
  private timer: ReturnType<typeof setTimeout> | null = null
  private inflight: Promise<void> | null = null
  private generation = 0
  private suspended = false
  private events = new Emitter<AuthEvents>()

  constructor(
    private baseUrl: string,
    private fetchFn: FetchFn = (input, init) => fetch(input, init),
    private now: () => number = Date.now,
  ) {}

  /** `rememberMe` false: the session ends with the browser ("Keep me signed in" unticked). */
  login(email: string, password: string, rememberMe = true): Promise<UserProfile> {
    return this.authenticate('/api/auth/login', { email, password, rememberMe })
  }

  register(
    email: string,
    fullName: string,
    password: string,
    rememberMe = true,
  ): Promise<UserProfile> {
    return this.authenticate('/api/auth/register', { email, fullName, password, rememberMe })
  }

  /** Page-load session restore: null when there is no valid refresh cookie. */
  async restore(): Promise<UserProfile | null> {
    this.suspended = false
    try {
      await this.refresh()
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) return null
      throw e
    }
    return this.user
  }

  refresh(): Promise<void> {
    if (this.suspended) return Promise.reject(new SessionSuspendedError())
    if (!this.inflight) {
      const p: Promise<void> = this.doRefresh().finally(() => {
        if (this.inflight === p) this.inflight = null
      })
      this.inflight = p
    }
    return this.inflight
  }

  /** Estimated server time (ms). */
  serverNow(): number {
    return this.now() + this.offset
  }

  async getAccessToken(): Promise<string> {
    if (!this.token || this.now() >= this.expiresAt) await this.refresh()
    return this.token as string
  }

  async logout(): Promise<void> {
    try {
      await this.fetchFn(this.baseUrl + '/api/auth/logout', {
        method: 'POST',
        credentials: 'include',
        headers: this.token ? { Authorization: `Bearer ${this.token}` } : {},
      })
    } catch {
      // Network failure: local state is cleared regardless.
    }
    this.clear()
  }

  /** Drops the session and tells the UI to go to sign-in. */
  markExpired(): void {
    this.clear()
    this.events.emit('expired')
  }

  onExpired(fn: () => void): () => void {
    return this.events.on('expired', fn)
  }

  dispose(): void {
    this.clear()
    this.events = new Emitter<AuthEvents>()
  }

  /**
   * Stops refreshing without logging out (another tab now runs the app and owns the refresh
   * cookie); a refresh in flight is discarded, and until `restore()` or a sign-in every token
   * request rejects with `SessionSuspendedError` without contacting the server.
   */
  suspend(): void {
    this.clear()
    this.suspended = true
  }

  private async authenticate(path: string, body: unknown): Promise<UserProfile> {
    this.suspended = false
    const res = await this.fetchFn(this.baseUrl + path, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    if (!res.ok) throw await readError(res)
    return this.accept((await res.json()) as AuthResponse)
  }

  private async doRefresh(): Promise<void> {
    const gen = this.generation
    const stale = () => new ApiError(401, 'Session ended')
    const res = await this.fetchFn(this.baseUrl + '/api/auth/refresh', {
      method: 'POST',
      credentials: 'include',
    })
    if (gen !== this.generation) throw stale()
    if (res.status === 401) {
      const err = await readError(res)
      if (gen !== this.generation) throw stale()
      this.markExpired()
      throw err
    }
    if (!res.ok) throw await readError(res)
    const body = (await res.json()) as AuthResponse
    // The session was cleared (logout/dispose/expired) while the response was in flight.
    if (gen !== this.generation) throw stale()
    this.accept(body)
  }

  private accept(auth: AuthResponse): UserProfile {
    const receivedAt = this.now()
    const times = tokenTimes(auth.accessToken)
    let lifetime: number
    if (times) {
      this.offset = times.iat * 1000 - receivedAt
      lifetime = (times.exp - times.iat) * 1000
    } else {
      // Not a readable JWT: fall back to the server's expiry, in the best server time we have.
      lifetime = Date.parse(auth.accessTokenExpiresAt) - (receivedAt + this.offset)
    }
    this.token = auth.accessToken
    this.expiresAt = receivedAt + lifetime
    this.user = auth.user
    this.schedule()
    return auth.user
  }

  private schedule(): void {
    if (this.timer) clearTimeout(this.timer)
    const delay = Math.min(
      MAX_TIMEOUT_MS,
      Math.max(0, this.expiresAt - REFRESH_LEAD_MS - this.now()),
    )
    this.timer = setTimeout(() => {
      this.timer = null
      // Failures other than 401 are recovered by the next request's 401 path.
      this.refresh().catch(() => {})
    }, delay)
  }

  private clear(): void {
    this.generation++
    this.inflight = null
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.token = null
    this.expiresAt = 0
    this.user = null
  }
}
