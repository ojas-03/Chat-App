import { defineStore } from 'pinia'
import { ref, shallowRef } from 'vue'
import { AuthSession } from '../../core/api/auth'
import { createApi } from '../../core/api/endpoints'
import { ApiClient } from '../../core/api/http'
import type { UserProfile } from '../../core/api/types'
import { ChatClient } from '../../core/chat/chatClient'
import { acquireActiveTab } from '../../core/chat/tabLock'
import { createChatHub } from '../../core/realtime/chatHub'

export type SessionStatus =
  'loading' | 'signedOut' | 'settingUpKeys' | 'ready' | 'otherTab' | 'staleDevice'

export type SessionDeps = {
  auth: Pick<AuthSession, 'login' | 'register' | 'restore' | 'logout' | 'onExpired'>
  acquireTab: (onLost: () => void, steal?: boolean) => Promise<'acquired' | 'busy'>
  startClient: (user: UserProfile) => Promise<ChatClient>
}

function defaultDeps(): SessionDeps {
  const baseUrl = import.meta.env.VITE_API_BASE_URL ?? ''
  const auth = new AuthSession(baseUrl)
  const api = createApi(new ApiClient(baseUrl, auth))
  return {
    auth,
    acquireTab: acquireActiveTab,
    startClient: (user) =>
      ChatClient.start({
        user,
        api,
        auth,
        hubFactory: () => createChatHub(baseUrl, () => auth.getAccessToken()),
      }),
  }
}

export function createSessionStore(deps: SessionDeps) {
  return defineStore('session', () => {
    const status = ref<SessionStatus>('loading')
    const user = ref<UserProfile | null>(null)
    const client = shallowRef<ChatClient | null>(null)
    /** Set when startup failed (for example offline key upload); shown with a Retry button. */
    const startError = ref<string | null>(null)

    let holdsLock = false
    // AuthSession emits `expired` when restore() finds no cookie, and logout is not an expiry:
    // only a session that was restored or signed in may expire.
    let acceptExpiry = false

    function dropClient(): Promise<void> {
      const c = client.value
      client.value = null
      return c ? c.stop() : Promise.resolve()
    }

    // Session expiry is not sign-out: stop the client but keep the local database.
    deps.auth.onExpired(() => {
      if (!acceptExpiry) return
      acceptExpiry = false
      user.value = null
      status.value = 'signedOut'
      void dropClient()
    })

    async function onLost() {
      holdsLock = false
      status.value = 'otherTab'
      await dropClient()
    }

    async function startClient(profile: UserProfile) {
      user.value = profile
      startError.value = null
      status.value = 'settingUpKeys'
      try {
        const c = await deps.startClient(profile)
        c.on('staleDevice', () => {
          status.value = 'staleDevice'
        })
        client.value = c
        status.value = 'ready'
      } catch (e) {
        startError.value = e instanceof Error ? e.message : 'Could not start ChatApp'
        status.value = 'loading'
      }
    }

    async function bootstrap() {
      status.value = 'loading'
      startError.value = null
      if (!holdsLock) {
        if ((await deps.acquireTab(() => void onLost())) === 'busy') {
          status.value = 'otherTab'
          return
        }
        holdsLock = true
      }
      let profile: UserProfile | null
      try {
        profile = await deps.auth.restore()
      } catch (e) {
        startError.value = e instanceof Error ? e.message : 'Could not reach the server'
        return
      }
      if (!profile) {
        user.value = null
        status.value = 'signedOut'
        return
      }
      acceptExpiry = true
      await startClient(profile)
    }

    async function signIn(email: string, password: string) {
      const profile = await deps.auth.login(email, password)
      acceptExpiry = true
      await startClient(profile)
    }

    async function register(email: string, fullName: string, password: string) {
      const profile = await deps.auth.register(email, fullName, password)
      acceptExpiry = true
      await startClient(profile)
    }

    async function signOut() {
      acceptExpiry = false
      const c = client.value
      client.value = null
      if (c) await c.signOutAndWipe()
      else await deps.auth.logout()
      user.value = null
      startError.value = null
      status.value = 'signedOut'
    }

    async function useHere() {
      status.value = 'loading'
      await deps.acquireTab(() => void onLost(), true)
      holdsLock = true
      await bootstrap()
    }

    return { status, user, client, startError, bootstrap, signIn, register, signOut, useHere }
  })
}

export const useSessionStore = createSessionStore(defaultDeps())
