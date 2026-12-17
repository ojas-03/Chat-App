import { defineStore } from 'pinia'
import { ref, shallowRef } from 'vue'
import { AuthSession } from '../../core/api/auth'
import { createApi, type Api } from '../../core/api/endpoints'
import { ApiClient } from '../../core/api/http'
import type { UserProfile } from '../../core/api/types'
import { BackupService } from '../../core/backup/backupService'
import { ChatClient, UnsyncedBackupError } from '../../core/chat/chatClient'
import { acquireActiveTab } from '../../core/chat/tabLock'
import { StaleDeviceError } from '../../core/crypto/keyManager'
import { createChatHub } from '../../core/realtime/chatHub'
import { deleteUserDatabase } from '../../core/storage/db'

export type SessionStatus =
  'loading' | 'signedOut' | 'settingUpKeys' | 'ready' | 'otherTab' | 'staleDevice'

export type SessionDeps = {
  auth: Pick<AuthSession, 'login' | 'register' | 'restore' | 'logout' | 'onExpired' | 'suspend'>
  acquireTab: (onLost: () => void, steal?: boolean) => Promise<'acquired' | 'busy'>
  startClient: (user: UserProfile, historyGate: Promise<void>) => Promise<ChatClient>
  flushLocal: (userId: string, signal: AbortSignal) => Promise<boolean>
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
    flushLocal: (userId, signal) => BackupService.flushLocal(userId, api.backup, signal),
    wipeLocal: deleteUserDatabase,
    startClient: (user, historyGate) =>
      ChatClient.start({
        user,
        historyGate,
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
    const restorePrompt = ref(false)
    let releaseHistory: (() => void) | undefined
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
    // Sign-outs during start, including whether the user explicitly allowed an unsynced wipe.
    const wipeEpochs = new Map<number, boolean>()
    let staleFlush: Promise<boolean> | null = null
    let localFlush: AbortController | undefined
    let signingOut: Promise<void> | null = null

    function clearPrompt() {
      releaseHistory = undefined
      restorePrompt.value = false
    }

    function finishRestore() {
      releaseHistory?.()
      clearPrompt()
    }

    async function skipRestore() {
      const c = client.value
      if (!c || !restorePrompt.value) return
      // An explicit Skip is valid for this session even if the preference cannot be saved.
      await c.backup.skipRestore().catch(() => {})
      if (client.value === c) finishRestore()
    }

    /** Leave the prompt open on error; the dialog can show the typed key error and retry. */
    async function restoreHistory(key: string, onProgress?: (done: number) => void) {
      const c = client.value
      if (!c) throw new Error('No active client')
      const result = await c.backup.restore(key, onProgress)
      // The successful merge already replaced the pending flag with the installed key.
      if (client.value === c) finishRestore()
      return result
    }

    function dropClient(): Promise<void> {
      localFlush?.abort()
      const c = client.value
      clearPrompt()
      client.value = null
      return c ? c.stop() : Promise.resolve()
    }

    async function stopStale(c: ChatClient): Promise<boolean> {
      let synced = await c.backup.flush().catch(() => false)
      if (synced && c.backup.recording) {
        synced = (await c.stores.outbox.count().catch(() => -1)) === 0 && !c.pipeline.busy
      }
      if (client.value === c) await dropClient()
      return synced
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
      localFlush?.abort()
      staleFlush = null
      user.value = profile
      startError.value = null
      status.value = 'settingUpKeys'
      try {
        let open!: () => void
        const historyGate = new Promise<void>((resolve) => (open = resolve))
        const c = await deps.startClient(profile, historyGate)
        if (gen !== epoch) {
          // Abandoned while starting: do not leak the client, and honour a sign-out wipe.
          const force = wipeEpochs.get(gen)
          wipeEpochs.delete(gen)
          if (force === undefined) await c.stop()
          else await c.signOutAndWipe({ force }).catch(() => c.stop())
          return
        }
        c.on('staleDevice', () => {
          if (client.value !== c) return
          // Confirmed by the server: stop working with the old identity. Sign-out wipes it.
          clearPrompt()
          staleFlush = stopStale(c).catch(() => false)
          status.value = 'staleDevice'
        })
        client.value = c
        status.value = 'ready'
        const offer = await c.backup.shouldOfferRestore(c.freshDatabase)
        if (gen !== epoch || client.value !== c || status.value !== 'ready') return
        if (offer) {
          releaseHistory = open
          restorePrompt.value = true
        } else open()
      } catch (e) {
        if (gen !== epoch || staleFlush) return
        if (e instanceof StaleDeviceError) {
          // No chat connection was started, but a previous session may have left an outbox.
          localFlush = new AbortController()
          staleFlush = deps.flushLocal(profile.id, localFlush.signal).catch(() => false)
          status.value = 'staleDevice'
          return
        }
        startError.value = e instanceof Error ? e.message : 'Could not start Orvyx'
        status.value = 'loading'
        await dropClient()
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

    function signOut(force = false): Promise<void> {
      signingOut ??= finishSignOut(force === true).finally(() => (signingOut = null))
      return signingOut
    }

    async function finishSignOut(force: boolean) {
      const gen = epoch
      if (status.value === 'staleDevice') {
        const synced = await staleFlush
        if (gen !== epoch) return
        if (!synced && !force) throw new UnsyncedBackupError()
      }
      const c = client.value
      let fallback = false
      if (c) {
        // Do not change the epoch, expiry handling, or visible session until a wipe is allowed.
        try {
          await c.signOutAndWipe({ force })
        } catch (e) {
          if (e instanceof UnsyncedBackupError) throw e
          fallback = true
        }
        if (gen !== epoch) return
      }
      acceptExpiry = false
      if (status.value === 'settingUpKeys') wipeEpochs.set(epoch, force)
      const logoutEpoch = ++epoch
      // A device found stale has no client, but its local data must still go.
      const staleId = status.value === 'staleDevice' ? user.value?.id : undefined
      const wipeId = fallback ? c?.user.id : staleId
      clearPrompt()
      client.value = null
      try {
        if (!c || fallback) {
          await deps.auth.logout().catch(() => {})
          if (wipeId && epoch === logoutEpoch) await deps.wipeLocal(wipeId)
        }
      } finally {
        if (epoch === logoutEpoch) {
          user.value = null
          startError.value = null
          status.value = 'signedOut'
        }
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
      restorePrompt,
      restoreHistory,
      skipRestore,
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
