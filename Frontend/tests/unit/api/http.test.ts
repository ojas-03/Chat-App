import { afterEach, describe, expect, test, vi } from 'vitest'
import { AuthSession } from '../../../src/core/api/auth'
import { ApiClient, ApiError } from '../../../src/core/api/http'
import { createApi } from '../../../src/core/api/endpoints'
import { authBody, fakeFetch, json } from './helpers'

const NOW = Date.parse('2030-01-01T00:00:00Z')
const sessions: AuthSession[] = []

function setup(handler: Parameters<typeof fakeFetch>[0]) {
  const f = fakeFetch(handler)
  const auth = new AuthSession('', f.fn, () => NOW)
  sessions.push(auth)
  const client = new ApiClient('', auth, f.fn)
  return { f, auth, client }
}

afterEach(() => {
  sessions.splice(0).forEach((s) => s.dispose())
})

describe('ApiClient', () => {
  test('sends bearer token, credentials and JSON body', async () => {
    const { f, client } = setup(({ url }) =>
      url === '/api/auth/refresh' ? json(authBody('tok')) : json({ ok: 1 }),
    )
    const res = await client.request<{ ok: number }>('POST', '/api/x', { a: 1 })
    expect(res).toEqual({ ok: 1 })
    const call = f.calls.find((c) => c.url === '/api/x')!
    expect(call.init.credentials).toBe('include')
    expect((call.init.headers as Record<string, string>).Authorization).toBe('Bearer tok')
    expect((call.init.headers as Record<string, string>)['Content-Type']).toBe('application/json')
    expect(call.init.body).toBe('{"a":1}')
  })

  test('FormData is sent without a Content-Type header', async () => {
    const { f, client } = setup(({ url }) =>
      url === '/api/auth/refresh' ? json(authBody()) : json({}),
    )
    const form = new FormData()
    form.append('text', 'hi')
    await client.request('POST', '/api/x', form)
    const call = f.calls.find((c) => c.url === '/api/x')!
    expect(call.init.body).toBe(form)
    expect(Object.keys(call.init.headers as object)).not.toContain('Content-Type')
  })

  test('a 401 triggers one refresh and one retry', async () => {
    let tokens = 0
    let hits = 0
    const { f, client } = setup(({ url, init }) => {
      if (url === '/api/auth/refresh') return json(authBody(`t${++tokens}`))
      hits++
      const auth = (init.headers as Record<string, string>).Authorization
      return auth === 'Bearer t2' ? json({ ok: true }) : json({ title: 'Unauthorized' }, 401)
    })
    expect(await client.request('GET', '/api/x')).toEqual({ ok: true })
    expect(hits).toBe(2)
    expect(f.count('/api/auth/refresh')).toBe(2) // initial token fetch + the 401 refresh
  })

  test('a second 401 after refresh is surfaced as ApiError(401) and emits expired', async () => {
    const { auth, client } = setup(({ url }) =>
      url === '/api/auth/refresh' ? json(authBody()) : json({ title: 'Unauthorized' }, 401),
    )
    const expired = vi.fn<() => void>()
    auth.onExpired(expired)
    await expect(client.request('GET', '/api/x')).rejects.toMatchObject({ status: 401 })
    expect(expired).toHaveBeenCalledTimes(1)
  })

  test('401 on an auth path is not retried', async () => {
    const { f, client } = setup(() => json({ title: 'Unauthorized' }, 401))
    await expect(client.request('POST', '/api/auth/logout')).rejects.toBeInstanceOf(ApiError)
    expect(f.count('/api/auth/logout')).toBe(1)
  })

  test('ProblemDetails become ApiError with detail and field errors', async () => {
    const { client } = setup(({ url }) =>
      url === '/api/auth/refresh'
        ? json(authBody())
        : json({ title: 'Validation', detail: 'bad', errors: { Email: ['invalid'] } }, 400),
    )
    const err = await client.request('POST', '/api/x', {}).catch((e) => e)
    expect(err).toBeInstanceOf(ApiError)
    expect(err).toMatchObject({
      status: 400,
      title: 'Validation',
      detail: 'bad',
      errors: { Email: ['invalid'] },
    })
  })

  test('non-JSON error body uses the status text; 429 exposes retryAfter', async () => {
    const { client } = setup(({ url }) =>
      url === '/api/auth/refresh'
        ? json(authBody())
        : new Response('<html>', {
            status: 429,
            statusText: 'Too Many Requests',
            headers: { 'Retry-After': '7' },
          }),
    )
    const err = await client.request('GET', '/api/x').catch((e) => e)
    expect(err).toMatchObject({ status: 429, title: 'Too Many Requests', retryAfter: 7 })
  })

  test('204 resolves to undefined', async () => {
    const { client } = setup(({ url }) =>
      url === '/api/auth/refresh' ? json(authBody()) : new Response(null, { status: 204 }),
    )
    expect(await client.request('POST', '/api/x', {})).toBeUndefined()
  })
})

describe('createApi', () => {
  test('fetchBundle returns null on 404 and rethrows other errors', async () => {
    let status = 404
    const { client } = setup(({ url }) =>
      url === '/api/auth/refresh' ? json(authBody()) : json({ title: 'Not found' }, status),
    )
    const api = createApi(client)
    expect(await api.keys.fetchBundle('u2')).toBeNull()
    status = 500
    await expect(api.keys.fetchBundle('u2')).rejects.toMatchObject({ status: 500 })
  })

  test('builds query strings and multipart fields', async () => {
    const { f, client } = setup(({ url }) =>
      url === '/api/auth/refresh' ? json(authBody()) : json([]),
    )
    const api = createApi(client)
    await api.users.search('ann', 5)
    await api.conversations.list()
    await api.messages.list('u2', 'c1', 10)
    await api.messages.send('u2', { text: 'hi', imageUrl: 'https://img.test/u1/a.png' })
    await api.messages.uploadImage(new Blob(['x'], { type: 'image/png' }))
    const urls = f.calls.map((c) => c.url)
    expect(urls).toContain('/api/users/search?q=ann&limit=5')
    expect(urls).toContain('/api/conversations')
    expect(urls).toContain('/api/messages/u2?cursor=c1&limit=10')
    const send = f.calls.find((c) => c.init.method === 'POST' && c.url === '/api/messages/u2')!
    const form = send.init.body as FormData
    expect(form.get('text')).toBe('hi')
    expect(form.get('imageUrl')).toBe('https://img.test/u1/a.png')
    expect(form.has('image')).toBe(false)
    const upload = f.calls.find((c) => c.url === '/api/messages/images')!
    expect(upload.init.method).toBe('POST')
    expect((upload.init.body as FormData).get('image')).toBeInstanceOf(Blob)
  })

  test('retireBundle deletes the bundle for one fingerprint', async () => {
    const { f, client } = setup(({ url }) =>
      url === '/api/auth/refresh' ? json(authBody()) : new Response(null, { status: 204 }),
    )
    await createApi(client).keys.retireBundle('ab-c_d')
    const call = f.calls.find((c) => c.init.method === 'DELETE')!
    expect(call.url).toBe('/api/keys/bundle?fingerprint=ab-c_d')
  })
})
