import { ApiError, type ApiClient } from './http'
import type {
  BackupRecordsPage,
  BackupResponse,
  ConversationDto,
  MessageDto,
  Paged,
  PrekeyBundleDto,
  PrekeyCountDto,
  ResendRequestsResponse,
  UploadBundleRequest,
  UploadImageResponse,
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
  const resends = '/api/messages/resend-requests'
  const backup = '/api/backup'
  return {
    backup: {
      get: async (): Promise<BackupResponse | null> => {
        try {
          return await client.request<BackupResponse>('GET', backup)
        } catch (e) {
          if (e instanceof ApiError && e.status === 404) return null
          throw e
        }
      },
      put: (keyCheck: string) => client.request<void>('PUT', backup, { keyCheck }),
      delete: () => client.request<void>('DELETE', backup),
      upload: (records: string[]) => client.request<void>('POST', `${backup}/records`, { records }),
      records: (after?: number, limit?: number) =>
        client.request<BackupRecordsPage>('GET', `${backup}/records${qs({ after, limit })}`),
    },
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
      /** Text (an envelope) and/or the URL of an image uploaded with `uploadImage`. */
      send: (receiverId: string, msg: { text?: string; imageUrl?: string }) => {
        const form = new FormData()
        if (msg.text !== undefined) form.append('text', msg.text)
        if (msg.imageUrl !== undefined) form.append('imageUrl', msg.imageUrl)
        return client.request<MessageDto>('POST', `/api/messages/${receiverId}`, form)
      },
      uploadImage: (image: Blob) => {
        const form = new FormData()
        form.append('image', image)
        return client.request<UploadImageResponse>('POST', '/api/messages/images', form)
      },
    },
    resendRequests: {
      request: (messageIds: string[]) => client.request<void>('POST', resends, { messageIds }),
      list: () => client.request<ResendRequestsResponse>('GET', resends),
      unavailable: (id: string) => client.request<void>('POST', `${resends}/${id}/unavailable`),
      delete: (id: string) => client.request<void>('DELETE', `${resends}/${id}`),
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
