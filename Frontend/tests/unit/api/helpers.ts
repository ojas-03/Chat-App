import { vi } from 'vitest'

type Handler = (req: { url: string; init: RequestInit }) => Response | Promise<Response>

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  })
}

export function authBody(token = 't1', expiresAt = '2030-01-01T00:15:00Z') {
  return {
    user: {
      id: 'u1',
      email: 'a@b.c',
      fullName: 'A',
      profilePic: null,
      createdAt: '2030-01-01T00:00:00Z',
    },
    accessToken: token,
    accessTokenExpiresAt: expiresAt,
  }
}

/** An unsigned JWT with the given `iat`/`exp` (ms, rounded down to seconds as the server does). */
export function jwt(iatMs: number, expMs: number): string {
  const part = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url')
  const claims = { sub: 'u1', iat: Math.floor(iatMs / 1000), exp: Math.floor(expMs / 1000) }
  return `${part({ alg: 'HS256', typ: 'JWT' })}.${part(claims)}.c2ln`
}

export function fakeFetch(handler: Handler) {
  const calls: { url: string; init: RequestInit }[] = []
  const fn = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>(
    async (input, init = {}) => {
      const url = String(input)
      calls.push({ url, init })
      return handler({ url, init })
    },
  )
  return {
    fn: fn as unknown as typeof fetch,
    calls,
    count: (path: string) => calls.filter((c) => c.url === path).length,
  }
}
