import { ApiError, type ApiClient } from './http'
import type {
  ConversationDto,
  MessageDto,
  Paged,
  PrekeyBundleDto,
  PrekeyCountDto,
  UploadBundleRequest,
  UserProfile,
  UserSummary,
} from './types'

function qs(params: Record<string, string | number | undefined>): string {
  const p = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) if (v !== undefined) p.set(k, String(v))
  const s = p.toString()
  return s ? `?${s}` : ''
}

export function createApi(client: ApiClient) {
  return {
    users: {
      me: () => client.request<UserProfile>('GET', '/api/users/me'),
      updateMe: (form: FormData) => client.request<UserProfile>('PUT', '/api/users/me', form),
      search: (q: string, limit?: number) =>
        client.request<UserSummary[]>('GET', `/api/users/search${qs({ q, limit })}`),
      get: (id: string) => client.request<UserSummary>('GET', `/api/users/${id}`),
    },
    conversations: {
      list: (cursor?: string, limit?: number) =>
        client.request<Paged<ConversationDto>>('GET', `/api/conversations${qs({ cursor, limit })}`),
    },
    messages: {
      list: (userId: string, cursor?: string, limit?: number) =>
        client.request<Paged<MessageDto>>('GET', `/api/messages/${userId}${qs({ cursor, limit })}`),
      send: (receiverId: string, msg: { text?: string; image?: Blob }) => {
        const form = new FormData()
        if (msg.text !== undefined) form.append('text', msg.text)
        if (msg.image) form.append('image', msg.image)
        return client.request<MessageDto>('POST', `/api/messages/${receiverId}`, form)
      },
    },
    keys: {
      uploadBundle: (req: UploadBundleRequest) =>
        client.request<void>('POST', '/api/keys/bundle', req),
      fetchBundle: async (userId: string): Promise<PrekeyBundleDto | null> => {
        try {
          return await client.request<PrekeyBundleDto>('GET', `/api/keys/bundle/${userId}`)
        } catch (e) {
          if (e instanceof ApiError && e.status === 404) return null
          throw e
        }
      },
      prekeyCount: () => client.request<PrekeyCountDto>('GET', '/api/keys/prekey-count'),
      /** Removes this account's bundle only if its identity has `fingerprint` (else a no-op). */
      retireBundle: (fingerprint: string) =>
        client.request<void>('DELETE', `/api/keys/bundle${qs({ fingerprint })}`),
    },
  }
}

export type Api = ReturnType<typeof createApi>
