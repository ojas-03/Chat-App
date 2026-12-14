import type { AuthSession } from './auth'
import type { ProblemDetails } from './types'

export class ApiError extends Error {
  status: number
  title: string
  detail?: string
  /** ProblemDetails `type`, e.g. `recipient-keys-changed`. */
  type?: string
  errors?: Record<string, string[]>
  /** Seconds, from the Retry-After header (429). */
  retryAfter?: number

  constructor(status: number, title: string, detail?: string, errors?: Record<string, string[]>) {
    super(detail ?? title)
    this.name = 'ApiError'
    this.status = status
    this.title = title
    this.detail = detail
    this.errors = errors
  }
}

export async function readError(res: Response): Promise<ApiError> {
  let problem: ProblemDetails = {}
  try {
    const text = await res.text()
    if (text) problem = JSON.parse(text) as ProblemDetails
  } catch {
    // Non-JSON body: fall back to the status text.
  }
  const err = new ApiError(
    res.status,
    problem.title ?? res.statusText,
    problem.detail,
    problem.errors,
  )
  if (problem.type) err.type = problem.type
  const retry = Number(res.headers.get('Retry-After'))
  if (res.headers.get('Retry-After') && Number.isFinite(retry)) err.retryAfter = retry
  return err
}

export class ApiClient {
  constructor(
    private baseUrl: string,
    private auth: AuthSession,
    private fetchFn: typeof fetch = (input, init) => fetch(input, init),
  ) {}

  async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const isAuthPath = path.startsWith('/api/auth/')
    let res = await this.send(method, path, body, !isAuthPath)
    if (res.status === 401 && !isAuthPath) {
      await this.auth.refresh()
      res = await this.send(method, path, body, true)
      if (res.status === 401) this.auth.markExpired()
    }
    if (!res.ok) throw await readError(res)
    if (res.status === 204) return undefined as T
    const text = await res.text()
    return (text ? JSON.parse(text) : undefined) as T
  }

  private async send(
    method: string,
    path: string,
    body: unknown,
    withToken: boolean,
  ): Promise<Response> {
    const headers: Record<string, string> = {}
    if (withToken) headers.Authorization = `Bearer ${await this.auth.getAccessToken()}`
    let payload: FormData | string | undefined
    if (body instanceof FormData) payload = body
    else if (body !== undefined) {
      headers['Content-Type'] = 'application/json'
      payload = JSON.stringify(body)
    }
    return this.fetchFn(this.baseUrl + path, {
      method,
      headers,
      body: payload,
      credentials: 'include',
    })
  }
}
