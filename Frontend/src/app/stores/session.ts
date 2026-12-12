import { defineStore } from 'pinia'
import { ref, shallowRef } from 'vue'
import { AuthSession } from '../../core/api/auth'
import { createApi, type Api } from '../../core/api/endpoints'
import { ApiClient } from '../../core/api/http'
import type { UserProfile } from '../../core/api/types'
import { ChatClient } from '../../core/chat/chatClient'
import { acquireActiveTab } from '../../core/chat/tabLock'
import { StaleDeviceError } from '../../core/crypto/keyManager'
import { createChatHub } from '../../core/realtime/chatHub'
import { deleteUserDatabase } from '../../core/storage/db'

export type SessionStatus =
  'loading' | 'signedOut' | 'settingUpKeys' | 'ready' | 'otherTab' | 'staleDevice'

export type SessionDeps = {
  auth: Pick<AuthSession, 'login' | 'register' | 'restore' | 'logout' | 'onExpired' | 'suspend'>
  acquireTab: (onLost: () => void, steal?: boolean) => Promise<'acquired' | 'busy'>
  startClient: (user: UserProfile) => Promise<ChatClient>
  /** Deletes a user's local database when there is no client to do it. */
  wipeLocal: (userId: string) => Promise<void>
  /** REST calls the UI makes directly (user search, conversation list, profile). */
  api?: Pick<Api, 'users' | 'conversations'>
}

function defaultDeps(): SessionDeps {
  const baseUrl = (import.meta.env.VITE_API_BASE_URL ?? '').replace(/\/+$/, '')
  const auth = new AuthSession(baseUrl)
  const api = createApi(new ApiClient(baseUrl, auth))
  return {
    auth,
    api,
    acquireTab: acquireActiveTab,
    wipeLocal: deleteUserDatabase,
    startClient: (user) =>
      ChatClient.start({
        user,
        api,
        auth,
        hubFactory: () => createChatHub(baseUrl, () => auth.getAccessToken()),
        serverNow: () => auth.serverNow(),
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
    let lockPending: Promise<'acquired' | 'busy'> | null = null
    // AuthSession emits `expired` when restore() finds no cookie, and logout is not an expiry:
    // only a session that was restored or signed in may expire.
    let acceptExpiry = false
    // Bumped whenever a start must be abandoned (newer start, expiry, lock lost, sign-out).
    // Async steps compare it after each await and back out if it moved.
    let epoch = 0
    // Epochs whose in-flight start must wipe the local data once it resolves (sign-out).
    const wipeEpochs = new Set<number>()

    function dropClient(): Promise<void> {
      const c = client.value
      client.value = null
      return c ? c.stop() : Promise.resolve()
    }

    // Session expiry is not sign-out: stop the client but keep the local database.
    deps.auth.onExpired(() => {
      if (!acceptExpiry) return
      acceptExpiry = false
      epoch++
      user.value = null
      status.value = 'signedOut'
      void dropClient()
    })

    // Another tab took over: it now refreshes the shared cookie, so this one must stop doing so.
    async function onLost() {
      holdsLock = false
      acceptExpiry = false
      epoch++
      status.value = 'otherTab'
      deps.auth.suspend()
      await dropClient()
    }

    async function ensureLock(): Promise<boolean> {
      if (holdsLock) return true
      lockPending ??= deps.acquireTab(() => void onLost()).finally(() => (lockPending = null))
      if ((await lockPending) === 'busy') return false
      holdsLock = true
      return true
    }

    async function startClient(profile: UserProfile, gen: number) {
      user.value = profile
      startError.value = null
      status.value = 'settingUpKeys'
      try {
        const c = await deps.startClient(profile)
        if (gen !== epoch) {
          // Abandoned while starting: do not leak the client, and honour a sign-out wipe.
          await (wipeEpochs.delete(gen) ? c.signOutAndWipe() : c.stop()).catch(() => {})
          return
        }
        c.on('staleDevice', () => {
          if (client.value !== c) return
          // Confirmed by the server: stop working with the old identity. Sign-out wipes it.
          status.value = 'staleDevice'
          void dropClient()
        })
        client.value = c
        status.value = 'ready'
      } catch (e) {
        if (gen !== epoch) return
        if (e instanceof StaleDeviceError) {
          // The server holds a newer identity: this browser must not start. Sign-out wipes it.
          status.value = 'staleDevice'
          return
        }
        startError.value = e instanceof Error ? e.message : 'Could not start Orvyx'
        status.value = 'loading'
      }
    }

    async function bootstrap() {
      const gen = ++epoch
      status.value = 'loading'
      startError.value = null
      let profile: UserProfile | null
      try {
        if (!(await ensureLock())) {
          if (gen === epoch) status.value = 'otherTab'
          return
        }
        if (gen !== epoch) return
        profile = await deps.auth.restore()
      } catch (e) {
        if (gen !== epoch) return
        startError.value = e instanceof Error ? e.message : 'Could not reach the server'
        return
      }
      if (gen !== epoch) return
      if (!profile) {
        user.value = null
        status.value = 'signedOut'
        return
      }
      acceptExpiry = true
      await startClient(profile, gen)
    }

    /** False (and the "open in another window" screen) when another tab runs Orvyx. */
    async function lockForSignIn(): Promise<boolean> {
      if (await ensureLock()) return true
      status.value = 'otherTab'
      return false
    }

    async function signIn(email: string, password: string, rememberMe = true) {
      if (!(await lockForSignIn())) return
      const profile = await deps.auth.login(email, password, rememberMe)
      acceptExpiry = true
      await startClient(profile, ++epoch)
    }

    async function register(email: string, fullName: string, password: string, rememberMe = true) {
      if (!(await lockForSignIn())) return
      const profile = await deps.auth.register(email, fullName, password, rememberMe)
      acceptExpiry = true
      await startClient(profile, ++epoch)
    }

    async function signOut() {
      acceptExpiry = false
      wipeEpochs.add(epoch)
      epoch++
      const c = client.value
      // A device found stale has no client, but its local data must still go.
      const staleId = !c && status.value === 'staleDevice' ? user.value?.id : undefined
      client.value = null
      try {
        if (c) {
          await c.signOutAndWipe().catch(async () => {
            // Signing out must not leave history behind: log out and wipe without the client.
            await deps.auth.logout().catch(() => {})
            await deps.wipeLocal(c.user.id)
          })
        } else {
          await deps.auth.logout().catch(() => {})
          if (staleId) await deps.wipeLocal(staleId)
        }
      } finally {
        user.value = null
        startError.value = null
        status.value = 'signedOut'
      }
    }

    /** `PUT /api/users/me`; the signed-in user is replaced by the server's answer. */
    async function updateProfile(form: FormData): Promise<UserProfile> {
      if (!deps.api) throw new Error('No API available')
      const profile = await deps.api.users.updateMe(form)
      if (user.value?.id === profile.id) user.value = profile
      return profile
    }

    async function useHere() {
      status.value = 'loading'
      try {
        await deps.acquireTab(() => void onLost(), true)
      } catch (e) {
        startError.value = e instanceof Error ? e.message : 'Could not take over this window'
        return
      }
      holdsLock = true
      await bootstrap()
    }

    return {
      status,
      user,
      client,
      api: deps.api,
      startError,
      bootstrap,
      signIn,
      register,
      signOut,
      updateProfile,
      useHere,
    }
  })
}

export const useSessionStore = createSessionStore(defaultDeps())
