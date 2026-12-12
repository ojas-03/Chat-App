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
