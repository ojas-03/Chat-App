import { afterEach, describe, expect, test, vi } from 'vitest'
import { AuthSession, SessionSuspendedError } from '../../../src/core/api/auth'
import { ApiError } from '../../../src/core/api/http'
import { authBody, fakeFetch, json, jwt } from './helpers'

afterEach(() => vi.useRealTimers())

describe('AuthSession', () => {
  test('concurrent refresh calls hit the server once', async () => {
    const f = fakeFetch(() => json(authBody()))
    const auth = new AuthSession('', f.fn)
    await Promise.all([auth.refresh(), auth.refresh(), auth.refresh()])
    expect(f.count('/api/auth/refresh')).toBe(1)
    await auth.refresh()
    expect(f.count('/api/auth/refresh')).toBe(2)
    auth.dispose()
  })

  test('single-flight promise is cleared after failure', async () => {
    let n = 0
    const f = fakeFetch(() => (n++ === 0 ? json({ title: 'x' }, 500) : json(authBody())))
    const auth = new AuthSession('', f.fn)
    await expect(auth.refresh()).rejects.toMatchObject({ status: 500 })
    await auth.refresh()
    expect(f.count('/api/auth/refresh')).toBe(2)
    auth.dispose()
  })

  test('restore returns the user, or null when refresh is 401', async () => {
    const ok = new AuthSession('', fakeFetch(() => json(authBody())).fn)
    expect((await ok.restore())?.id).toBe('u1')
    ok.dispose()
    const none = new AuthSession('', fakeFetch(() => json({ title: 'Unauthorized' }, 401)).fn)
    expect(await none.restore()).toBeNull()
  })

  test('401 on refresh emits expired; network error and 5xx do not', async () => {
    const expired = vi.fn<() => void>()
    const a = new AuthSession('', fakeFetch(() => json({ title: 'no' }, 401)).fn)
    a.onExpired(expired)
    await expect(a.refresh()).rejects.toBeInstanceOf(ApiError)
    expect(expired).toHaveBeenCalledTimes(1)

    const b = new AuthSession(
      '',
      fakeFetch(() => {
        throw new TypeError('network')
      }).fn,
    )
    b.onExpired(expired)
    await expect(b.refresh()).rejects.toThrow('network')
    const c = new AuthSession('', fakeFetch(() => json({ title: 'boom' }, 503)).fn)
    c.onExpired(expired)
    await expect(c.refresh()).rejects.toMatchObject({ status: 503 })
    expect(expired).toHaveBeenCalledTimes(1)
  })

  test('onExpired returns an unsubscribe function', async () => {
    const fn = vi.fn<() => void>()
    const auth = new AuthSession('', fakeFetch(() => json({}, 401)).fn)
    const off = auth.onExpired(fn)
    off()
    await auth.refresh().catch(() => {})
    expect(fn).not.toHaveBeenCalled()
  })

  test('login sets the token; getAccessToken returns the cached token while valid', async () => {
    const f = fakeFetch(() => json(authBody('tok')))
    const auth = new AuthSession('', f.fn, () => Date.parse('2030-01-01T00:00:00Z'))
    const user = await auth.login('a@b.c', 'pw')
    expect(user.id).toBe('u1')
    expect(await auth.getAccessToken()).toBe('tok')
    expect(f.count('/api/auth/refresh')).toBe(0)
    expect(f.calls[0]!.init.credentials).toBe('include')
    auth.dispose()
  })

  test('getAccessToken refreshes when there is no token or it has expired', async () => {
    let now = Date.parse('2030-01-01T00:00:00Z')
    let n = 0
    const f = fakeFetch(() => json(authBody(`t${++n}`)))
    const auth = new AuthSession('', f.fn, () => now)
    expect(await auth.getAccessToken()).toBe('t1')
    now = Date.parse('2030-01-01T00:15:00Z')
    expect(await auth.getAccessToken()).toBe('t2')
    auth.dispose()
  })

  test('refresh is scheduled 60 s before expiry', async () => {
    vi.useFakeTimers()
    const t0 = Date.parse('2030-01-01T00:00:00Z')
    vi.setSystemTime(t0)
    let n = 0
    const f = fakeFetch(() =>
      json(authBody('t', n++ === 0 ? '2030-01-01T00:15:00Z' : '2030-01-01T01:00:00Z')),
    )
    const auth = new AuthSession('', f.fn, Date.now)
    await auth.login('a@b.c', 'pw')
    await vi.advanceTimersByTimeAsync(14 * 60_000 - 1)
    expect(f.count('/api/auth/refresh')).toBe(0)
    await vi.advanceTimersByTimeAsync(2)
    expect(f.count('/api/auth/refresh')).toBe(1)
    auth.dispose()
  })

  test('a scheduled refresh that fails is swallowed', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(Date.parse('2030-01-01T00:00:00Z'))
    let n = 0
    const f = fakeFetch(() => {
      if (n++ === 0) return json(authBody())
      throw new TypeError('offline')
    })
    const auth = new AuthSession('', f.fn, Date.now)
    const expired = vi.fn<() => void>()
    auth.onExpired(expired)
    await auth.login('a@b.c', 'pw')
    await vi.advanceTimersByTimeAsync(15 * 60_000)
    expect(f.count('/api/auth/refresh')).toBe(1)
    expect(expired).not.toHaveBeenCalled()
    auth.dispose()
  })

  test('dispose cancels the scheduled refresh', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(Date.parse('2030-01-01T00:00:00Z'))
    const f = fakeFetch(() => json(authBody()))
    const auth = new AuthSession('', f.fn, Date.now)
    await auth.login('a@b.c', 'pw')
    auth.dispose()
    await vi.advanceTimersByTimeAsync(20 * 60_000)
    expect(f.count('/api/auth/refresh')).toBe(0)
  })

  test('logout clears the token even when the request fails', async () => {
    let fail = false
    const f = fakeFetch(({ url }) => {
      if (url === '/api/auth/logout' && fail) throw new TypeError('offline')
      return json(authBody())
    })
    const auth = new AuthSession('', f.fn, () => Date.parse('2030-01-01T00:00:00Z'))
    await auth.login('a@b.c', 'pw')
    fail = true
    await auth.logout()
    expect(f.count('/api/auth/logout')).toBe(1)
    await auth.getAccessToken() // token was cleared, so this refreshes
    expect(f.count('/api/auth/refresh')).toBe(1)
    auth.dispose()
  })

  test('logout swallows a 401', async () => {
    const f = fakeFetch(({ url }) =>
      url === '/api/auth/logout' ? json({}, 401) : json(authBody()),
    )
    const auth = new AuthSession('', f.fn)
    await auth.login('a@b.c', 'pw')
    await expect(auth.logout()).resolves.toBeUndefined()
    auth.dispose()
  })

  describe('stale in-flight refresh', () => {
    function deferredSession() {
      let release!: () => void
      const gate = new Promise<void>((r) => (release = r))
      let n = 0
      const f = fakeFetch(async ({ url }) => {
        if (url === '/api/auth/refresh') {
          n++
          if (n === 2) await gate
          return json(authBody(`t${n}`))
        }
        return new Response(null, { status: 204 })
      })
      const auth = new AuthSession('', f.fn, Date.now)
      return { f, auth, release }
    }

    for (const [name, end] of [
      ['logout', (a: AuthSession) => a.logout()],
      ['dispose', (a: AuthSession) => a.dispose()],
      ['markExpired', (a: AuthSession) => a.markExpired()],
    ] as const) {
      test(`${name} while a refresh is in flight does not resurrect the session`, async () => {
        vi.useFakeTimers()
        vi.setSystemTime(Date.parse('2030-01-01T00:00:00Z'))
        const { f, auth, release } = deferredSession()
        await auth.refresh() // n=1
        const pending = auth.refresh() // n=2, blocked
        const rejected = pending.catch((e: unknown) => e)
        await end(auth)
        release()
        expect(await rejected).toMatchObject({ status: 401 })
        const before = f.count('/api/auth/refresh')
        await vi.advanceTimersByTimeAsync(2 * 60 * 60_000)
        expect(f.count('/api/auth/refresh')).toBe(before)
        await expect(auth.getAccessToken()).resolves.toBe(`t${before + 1}`)
        expect(f.count('/api/auth/refresh')).toBe(before + 1)
        auth.dispose()
      })
    }
  })

  describe.each([
    ['10 minutes fast', 10 * 60_000],
    ['10 minutes slow', -10 * 60_000],
  ])('with a local clock %s', (_name, skew) => {
    const server = Date.parse('2030-01-01T00:00:00Z')
    const LIFETIME = 15 * 60_000

    /** Tokens issued at the server's current time, which runs `skew` behind the local clock. */
    function session() {
      let n = 0
      const f = fakeFetch(() => {
        const iat = Date.now() - skew
        const body = authBody(jwt(iat, iat + LIFETIME), new Date(iat + LIFETIME).toISOString())
        n++
        return json(body)
      })
      return { f, auth: new AuthSession('', f.fn, Date.now), count: () => n }
    }

    test('refresh runs 60 s before the token lifetime ends, by the local clock', async () => {
      vi.useFakeTimers()
      vi.setSystemTime(server + skew)
      const { f, auth } = session()
      await auth.login('a@b.c', 'pw')
      await auth.getAccessToken()
      expect(f.count('/api/auth/refresh')).toBe(0)
      await vi.advanceTimersByTimeAsync(14 * 60_000 - 1)
      expect(f.count('/api/auth/refresh')).toBe(0)
      await vi.advanceTimersByTimeAsync(2)
      expect(f.count('/api/auth/refresh')).toBe(1)
      // The next one is again one lifetime minus a minute later, not a storm.
      await vi.advanceTimersByTimeAsync(60_000)
      expect(f.count('/api/auth/refresh')).toBe(1)
      auth.dispose()
    })

    test('serverNow follows the server clock', async () => {
      vi.useFakeTimers()
      vi.setSystemTime(server + skew)
      const { auth } = session()
      expect(auth.serverNow()).toBe(Date.now()) // no token yet: no estimate
      await auth.login('a@b.c', 'pw')
      expect(Math.abs(auth.serverNow() - server)).toBeLessThan(1000)
      auth.dispose()
    })
  })

  test('suspend stops refreshing without logging out, and restore resumes', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(Date.parse('2030-01-01T00:00:00Z'))
    const expired = vi.fn<() => void>()
    const f = fakeFetch(() => json(authBody()))
    const auth = new AuthSession('', f.fn, Date.now)
    auth.onExpired(expired)
    await auth.login('a@b.c', 'pw')
    auth.suspend()
    await vi.advanceTimersByTimeAsync(60 * 60_000)
    expect(f.count('/api/auth/refresh')).toBe(0)
    expect(f.count('/api/auth/logout')).toBe(0)
    expect(expired).not.toHaveBeenCalled()

    expect((await auth.restore())?.id).toBe('u1')
    expect(f.count('/api/auth/refresh')).toBe(1)
    auth.dispose()
  })

  test('suspend discards a refresh in flight', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const f = fakeFetch(async () => {
      await gate
      return json(authBody('late'))
    })
    const auth = new AuthSession('', f.fn)
    const pending = auth.refresh().catch((e: unknown) => e)
    auth.suspend()
    release()
    expect(await pending).toMatchObject({ status: 401 })
    auth.dispose()
  })

  test('login and register send rememberMe, true unless turned off', async () => {
    const f = fakeFetch(() => json(authBody()))
    const auth = new AuthSession('', f.fn)
    const body = (path: string) =>
      JSON.parse(String(f.calls.filter((c) => c.url === path).at(-1)!.init.body)) as Record<
        string,
        unknown
      >
    await auth.login('a@b.c', 'pw', false)
    expect(body('/api/auth/login')).toMatchObject({ email: 'a@b.c', rememberMe: false })
    await auth.login('a@b.c', 'pw')
    expect(body('/api/auth/login').rememberMe).toBe(true)
    await auth.register('a@b.c', 'A', 'pw', false)
    expect(body('/api/auth/register')).toMatchObject({ fullName: 'A', rememberMe: false })
    auth.dispose()
  })

  test('while suspended, token requests reject without refreshing or re-arming the timer', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(Date.parse('2030-01-01T00:00:00Z'))
    const expired = vi.fn<() => void>()
    const f = fakeFetch(() => json(authBody()))
    const auth = new AuthSession('', f.fn, Date.now)
    auth.onExpired(expired)
    await auth.login('a@b.c', 'pw')
    auth.suspend()
    // A sync still draining in the suspended tab asks for a token.
    await expect(auth.getAccessToken()).rejects.toBeInstanceOf(SessionSuspendedError)
    await expect(auth.refresh()).rejects.toBeInstanceOf(SessionSuspendedError)
    await vi.advanceTimersByTimeAsync(60 * 60_000)
    expect(f.count('/api/auth/refresh')).toBe(0)
    expect(expired).not.toHaveBeenCalled()

    expect((await auth.restore())?.id).toBe('u1')
    expect(f.count('/api/auth/refresh')).toBe(1)
    await expect(auth.getAccessToken()).resolves.toBe('t1')
    auth.dispose()
  })

  test('signing in again lifts the suspension', async () => {
    const f = fakeFetch(() => json(authBody()))
    const auth = new AuthSession('', f.fn)
    await auth.login('a@b.c', 'pw')
    auth.suspend()
    await auth.login('a@b.c', 'pw')
    await auth.refresh()
    expect(f.count('/api/auth/refresh')).toBe(1)
    auth.dispose()
  })
})
