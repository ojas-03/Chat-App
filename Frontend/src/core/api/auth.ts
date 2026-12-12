import { Emitter } from '../events'
import { ApiError, readError } from './http'
import type { AuthResponse, UserProfile } from './types'

const REFRESH_LEAD_MS = 60_000
const MAX_TIMEOUT_MS = 2 ** 31 - 1

type FetchFn = typeof fetch
type AuthEvents = { expired: [] }

/** In-memory access token with single-flight refresh. The refresh token lives in an httpOnly cookie. */
export class AuthSession {
  private token: string | null = null
  private expiresAt = 0
  private user: UserProfile | null = null
  private timer: ReturnType<typeof setTimeout> | null = null
  private inflight: Promise<void> | null = null
  private events = new Emitter<AuthEvents>()

  constructor(
    private baseUrl: string,
    private fetchFn: FetchFn = (input, init) => fetch(input, init),
    private now: () => number = Date.now,
  ) {}

  login(email: string, password: string): Promise<UserProfile> {
    return this.authenticate('/api/auth/login', { email, password })
  }

  register(email: string, fullName: string, password: string): Promise<UserProfile> {
    return this.authenticate('/api/auth/register', { email, fullName, password })
  }

  /** Page-load session restore: null when there is no valid refresh cookie. */
  async restore(): Promise<UserProfile | null> {
    try {
      await this.refresh()
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) return null
      throw e
    }
    return this.user
  }

  refresh(): Promise<void> {
    if (!this.inflight) {
      this.inflight = this.doRefresh().finally(() => {
        this.inflight = null
      })
    }
    return this.inflight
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

  private async authenticate(path: string, body: unknown): Promise<UserProfile> {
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
    const res = await this.fetchFn(this.baseUrl + '/api/auth/refresh', {
      method: 'POST',
      credentials: 'include',
    })
    if (res.status === 401) {
      const err = await readError(res)
      this.markExpired()
      throw err
    }
    if (!res.ok) throw await readError(res)
    this.accept((await res.json()) as AuthResponse)
  }

  private accept(auth: AuthResponse): UserProfile {
    this.token = auth.accessToken
    this.expiresAt = Date.parse(auth.accessTokenExpiresAt)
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
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.token = null
    this.expiresAt = 0
    this.user = null
  }
}
