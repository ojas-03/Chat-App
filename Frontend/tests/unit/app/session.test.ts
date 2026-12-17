import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { UserProfile } from '../../../src/core/api/types'
import { WrongRecoveryKeyError } from '../../../src/core/backup/backupService'
import { UnsyncedBackupError, type ChatClient } from '../../../src/core/chat/chatClient'
import { StaleDeviceError } from '../../../src/core/crypto/keyManager'
import { createSessionStore, type SessionDeps } from '../../../src/app/stores/session'
import { World } from '../fakes/fakeBackend'

const profile: UserProfile = {
  id: 'u1',
  email: 'a@b.c',
  fullName: 'A',
  profilePic: null,
  createdAt: '2030-01-01T00:00:00Z',
}

function setup(restored: UserProfile | null) {
  let expire = () => {}
  const client = {
    freshDatabase: false,
    backup: {
      shouldOfferRestore: vi.fn<ChatClient['backup']['shouldOfferRestore']>(async (fresh) => fresh),
      skipRestore: vi.fn<ChatClient['backup']['skipRestore']>(async () => {}),
      restore: vi
        .fn<ChatClient['backup']['restore']>()
        .mockResolvedValue({ restored: 3, failed: 1 }),
    },
    stop: vi.fn<() => Promise<void>>(async () => {}),
    signOutAndWipe: vi.fn<() => Promise<void>>(async () => {}),
    on: vi.fn<() => () => void>(() => () => {}),
  }
  const auth = {
    login: vi.fn<(...args: unknown[]) => Promise<UserProfile>>(async () => profile),
    register: vi.fn<(...args: unknown[]) => Promise<UserProfile>>(async () => profile),
    // Like AuthSession.restore(): a missing cookie emits `expired` and then yields null.
    restore: vi.fn<() => Promise<UserProfile | null>>(async () => {
      if (!restored) expire()
      return restored
    }),
    logout: vi.fn<() => Promise<void>>(async () => {}),
    suspend: vi.fn<() => void>(),
    onExpired: (fn: () => void) => {
      expire = fn
      return () => {}
    },
  }
  const deps: SessionDeps = {
    auth,
    acquireTab: vi.fn<SessionDeps['acquireTab']>(async () => 'acquired' as const),
    startClient: vi.fn<SessionDeps['startClient']>(async () => client as unknown as ChatClient),
    flushLocal: vi.fn<SessionDeps['flushLocal']>(async () => true),
    wipeLocal: vi.fn<SessionDeps['wipeLocal']>(async () => {}),
  }
  setActivePinia(createPinia())
  return { store: createSessionStore(deps)(), client, auth, deps, expire: () => expire() }
}

describe('restore decision', () => {
  async function start(fresh = true, available = true) {
    const session = setup(profile)
    session.client.freshDatabase = fresh
    if (!available) session.client.backup.shouldOfferRestore.mockResolvedValue(false)
    await session.store.bootstrap()
    const opened = vi.fn<() => void>()
    void vi.mocked(session.deps.startClient).mock.calls[0]![1].then(opened)
    await Promise.resolve()
    return { ...session, opened }
  }

  it('stays ready with the gate closed through a wrong key, then reports the result and opens', async () => {
    const { store, client, opened } = await start()
    expect(store.status).toBe('ready')
    expect(store.restorePrompt).toBe(true)
    const wrong = new WrongRecoveryKeyError()
    client.backup.restore.mockRejectedValueOnce(wrong)
    await expect(store.restoreHistory('wrong')).rejects.toBe(wrong)
    expect(store.restorePrompt).toBe(true)
    expect(opened).not.toHaveBeenCalled()
    const progress = vi.fn<(done: number) => void>()
    expect(await store.restoreHistory('key', progress)).toEqual({ restored: 3, failed: 1 })
    expect(client.backup.restore).toHaveBeenLastCalledWith('key', progress)
    expect(store.restorePrompt).toBe(false)
    expect(opened).toHaveBeenCalledOnce()
  })

  it('skip opens the gate without restoring', async () => {
    const { store, client, opened } = await start()
    expect(opened).not.toHaveBeenCalled()
    await store.skipRestore()
    await Promise.resolve()
    expect(opened).toHaveBeenCalledOnce()
    expect(store.restorePrompt).toBe(false)
    expect(client.backup.restore).not.toHaveBeenCalled()
    expect(client.backup.skipRestore).toHaveBeenCalledOnce()
  })

  it('a browser with existing data is not prompted', async () => {
    const { store, client, opened } = await start(false)
    expect(store.restorePrompt).toBe(false)
    expect(client.backup.shouldOfferRestore).toHaveBeenCalledWith(false)
    expect(opened).toHaveBeenCalledOnce()
  })

  it('a fresh browser without a backup opens immediately', async () => {
    const { store, opened } = await start(true, false)
    expect(store.restorePrompt).toBe(false)
    expect(opened).toHaveBeenCalledOnce()
  })

  it('reload keeps an unanswered prompt and gate even offline, but Skip persists', async () => {
    const world = new World()
    const api = world.backend.api(world.addUser('alice'))
    await api.backup.put('A'.repeat(22))
    async function reload() {
      const { store, deps } = setup(profile)
      const opened = vi.fn<() => void>()
      vi.mocked(deps.startClient).mockImplementationOnce((_user, historyGate) => {
        void historyGate.then(opened)
        return world.start('alice', { api, historyGate })
      })
      await store.bootstrap()
      return { store, opened }
    }
    try {
      const first = await reload()
      expect(first.store.restorePrompt).toBe(true)
      await world.stopNow(first.store.client!)
      vi.spyOn(api.backup, 'get').mockRejectedValueOnce(new Error('offline'))
      const second = await reload()
      expect(second.store.client?.freshDatabase).toBe(false)
      expect(second.store.restorePrompt).toBe(true)
      expect(second.opened).not.toHaveBeenCalled()
      await second.store.skipRestore()
      expect(second.opened).toHaveBeenCalledOnce()
      await world.stop(second.store.client!)
      const third = await reload()
      expect(third.store.restorePrompt).toBe(false)
      expect(third.opened).toHaveBeenCalledOnce()
    } finally {
      await world.dispose()
    }
  })

  it('a delayed backup check cannot open a prompt after expiry', async () => {
    const { store, client, expire } = setup(profile)
    client.freshDatabase = true
    let finish!: () => void
    client.backup.shouldOfferRestore.mockReturnValue(new Promise((r) => (finish = () => r(true))))
    const starting = store.bootstrap()
    await vi.waitFor(() => expect(client.backup.shouldOfferRestore).toHaveBeenCalled())
    expire()
    finish()
    await starting
    expect(store.status).toBe('signedOut')
    expect(store.restorePrompt).toBe(false)
    expect(client.stop).toHaveBeenCalledOnce()
  })
})

describe('session store', () => {
  beforeEach(() => setActivePinia(createPinia()))

  it('ignores the expired event emitted by a restore with no cookie', async () => {
    const { store, client } = setup(null)
    await store.bootstrap()
    expect(store.status).toBe('signedOut')
    expect(client.stop).not.toHaveBeenCalled()
  })

  it('expiry after ready stops the client without wiping and signs out', async () => {
    const { store, client, auth, expire } = setup(profile)
    await store.bootstrap()
    expect(store.status).toBe('ready')
    expire()
    expect(store.status).toBe('signedOut')
    expect(client.stop).toHaveBeenCalledOnce()
    expect(client.signOutAndWipe).not.toHaveBeenCalled()
    expect(auth.logout).not.toHaveBeenCalled()
  })

  it('a device found stale at start shows staleDevice and sign-out wipes its local data', async () => {
    const { store, auth, deps } = setup(profile)
    vi.mocked(deps.startClient).mockRejectedValueOnce(new StaleDeviceError())
    await store.bootstrap()
    expect(store.status).toBe('staleDevice')
    expect(store.startError).toBeNull()
    expect(deps.flushLocal).toHaveBeenCalledWith(profile.id, expect.any(AbortSignal))

    await store.signOut()
    expect(auth.logout).toHaveBeenCalledOnce()
    expect(deps.wipeLocal).toHaveBeenCalledWith(profile.id)
    expect(store.status).toBe('signedOut')
  })

  it('a startup stale flush failure requires explicit force before logout or wipe', async () => {
    const { store, auth, deps } = setup(profile)
    vi.mocked(deps.startClient).mockRejectedValueOnce(new StaleDeviceError())
    vi.mocked(deps.flushLocal).mockRejectedValueOnce(new Error('cannot open database'))
    await store.bootstrap()
    await expect(store.signOut()).rejects.toBeInstanceOf(UnsyncedBackupError)
    expect(store.status).toBe('staleDevice')
    expect(auth.logout).not.toHaveBeenCalled()
    expect(deps.wipeLocal).not.toHaveBeenCalled()
    await store.signOut(true)
    expect(deps.wipeLocal).toHaveBeenCalledWith(profile.id)
  })

  it('losing the tab cancels a startup stale flush and abandons the waiting wipe', async () => {
    const { store, auth, deps } = setup(profile)
    vi.mocked(deps.startClient).mockRejectedValueOnce(new StaleDeviceError())
    let finish!: () => void
    vi.mocked(deps.flushLocal).mockReturnValueOnce(new Promise((r) => (finish = () => r(true))))
    await store.bootstrap()
    const signingOut = store.signOut()
    vi.mocked(deps.acquireTab).mock.calls[0]![0]()
    finish()
    await signingOut
    expect(vi.mocked(deps.flushLocal).mock.calls[0]![1].aborted).toBe(true)
    expect(store.status).toBe('otherTab')
    expect(auth.logout).not.toHaveBeenCalled()
    expect(deps.wipeLocal).not.toHaveBeenCalled()
  })

  it('does not wipe the new tab’s data if the lock is lost during stale logout', async () => {
    const { store, auth, deps } = setup(profile)
    vi.mocked(deps.startClient).mockRejectedValueOnce(new StaleDeviceError())
    await store.bootstrap()
    auth.logout.mockImplementationOnce(async () => vi.mocked(deps.acquireTab).mock.calls[0]![0]())
    await store.signOut()
    expect(deps.wipeLocal).not.toHaveBeenCalled()
    expect(store.status).toBe('otherTab')
  })

  it('signOut wipes through the client and ignores later expiry', async () => {
    const { store, client, deps, expire } = setup(profile)
    await store.bootstrap()
    await store.signOut()
    expect(client.signOutAndWipe).toHaveBeenCalledOnce()
    expect(deps.wipeLocal).not.toHaveBeenCalled()
    expect(store.status).toBe('signedOut')
    expire()
    expect(client.stop).not.toHaveBeenCalled()
  })
})

describe('session store races', () => {
  function raceSetup() {
    const client = {
      backup: { shouldOfferRestore: async () => false },
      stop: vi.fn<() => Promise<void>>(async () => {}),
      signOutAndWipe: vi.fn<() => Promise<void>>(async () => {}),
      on: vi.fn<() => () => void>(() => () => {}),
    }
    let expire = () => {}
    let lost = () => {}
    const starts: ((c: ChatClient) => void)[] = []
    const acquireTab = vi.fn<SessionDeps['acquireTab']>(async (onLost) => {
      lost = onLost
      return 'acquired'
    })
    const deps: SessionDeps = {
      auth: {
        login: vi.fn<(...args: unknown[]) => Promise<UserProfile>>(async () => profile),
        register: vi.fn<(...args: unknown[]) => Promise<UserProfile>>(async () => profile),
        restore: vi.fn<() => Promise<UserProfile | null>>(async () => profile),
        logout: vi.fn<() => Promise<void>>(async () => {}),
        suspend: vi.fn<() => void>(),
        onExpired: (fn) => {
          expire = fn
          return () => {}
        },
      },
      acquireTab,
      startClient: () => new Promise<ChatClient>((resolve) => starts.push(resolve)),
      flushLocal: vi.fn<SessionDeps['flushLocal']>(async () => true),
      wipeLocal: vi.fn<SessionDeps['wipeLocal']>(async () => {}),
    }
    setActivePinia(createPinia())
    const store = createSessionStore(deps)()
    const finish = (i = starts.length - 1) => starts[i]!(client as unknown as ChatClient)
    return {
      store,
      client,
      deps,
      acquireTab,
      finish,
      starts,
      expire: () => expire(),
      lost: () => lost(),
    }
  }
  const settle = () => new Promise((r) => setTimeout(r, 0))

  it('expiry during start leaves signedOut and stops the started client', async () => {
    const t = raceSetup()
    const p = t.store.bootstrap()
    await settle()
    expect(t.store.status).toBe('settingUpKeys')
    t.expire()
    t.finish()
    await p
    expect(t.store.status).toBe('signedOut')
    expect(t.client.stop).toHaveBeenCalledOnce()
    expect(t.store.client).toBeNull()
  })

  it('losing the tab lock during start leaves otherTab and stops the client', async () => {
    const t = raceSetup()
    const p = t.store.bootstrap()
    await settle()
    t.lost()
    t.finish()
    await p
    expect(t.store.status).toBe('otherTab')
    expect(t.client.stop).toHaveBeenCalledOnce()
  })

  it('sign-out during start wipes the client once it resolves', async () => {
    const t = raceSetup()
    const p = t.store.bootstrap()
    await settle()
    await t.store.signOut()
    t.finish()
    await p
    expect(t.store.status).toBe('signedOut')
    expect(t.client.signOutAndWipe).toHaveBeenCalledOnce()
    expect(t.client.stop).not.toHaveBeenCalled()
  })

  it('overlapping bootstraps keep only one client running', async () => {
    const t = raceSetup()
    const first = t.store.bootstrap()
    const second = t.store.bootstrap()
    await settle()
    expect(t.starts).toHaveLength(1)
    t.finish(0)
    await Promise.all([first, second])
    expect(t.store.status).toBe('ready')
    expect(t.client.stop).not.toHaveBeenCalled()
    expect(t.acquireTab).toHaveBeenCalledOnce()
  })

  it('a failing useHere takeover shows an error instead of staying in loading', async () => {
    const t = raceSetup()
    t.acquireTab.mockRejectedValueOnce(new Error('locks unavailable'))
    await t.store.useHere()
    expect(t.store.startError).toBe('locks unavailable')
  })
})

describe('takeover, staleness and sign-out', () => {
  function fullSetup() {
    const handlers = new Map<string, () => void>()
    const client = {
      user: profile,
      backup: {
        shouldOfferRestore: async () => false,
        flush: vi.fn<ChatClient['backup']['flush']>(async () => true),
      },
      stop: vi.fn<() => Promise<void>>(async () => {}),
      signOutAndWipe: vi.fn<ChatClient['signOutAndWipe']>(async () => {}),
      on: vi.fn<(event: string, fn: () => void) => () => void>((event, fn) => {
        handlers.set(event, fn)
        return () => {}
      }),
    }
    let expire = () => {}
    let lost = () => {}
    const auth = {
      login: vi.fn<(...args: unknown[]) => Promise<UserProfile>>(async () => profile),
      register: vi.fn<(...args: unknown[]) => Promise<UserProfile>>(async () => profile),
      restore: vi.fn<() => Promise<UserProfile | null>>(async () => profile),
      logout: vi.fn<() => Promise<void>>(async () => {}),
      suspend: vi.fn<() => void>(),
      onExpired: (fn: () => void) => {
        expire = fn
        return () => {}
      },
    }
    const acquireTab = vi.fn<SessionDeps['acquireTab']>(async (onLost) => {
      lost = onLost
      return 'acquired'
    })
    const deps: SessionDeps = {
      auth,
      acquireTab,
      startClient: vi.fn<SessionDeps['startClient']>(async () => client as unknown as ChatClient),
      flushLocal: vi.fn<SessionDeps['flushLocal']>(async () => true),
      wipeLocal: vi.fn<SessionDeps['wipeLocal']>(async () => {}),
    }
    setActivePinia(createPinia())
    const store = createSessionStore(deps)()
    return {
      store,
      client,
      auth,
      deps,
      acquireTab,
      emit: (event: string) => handlers.get(event)?.(),
      expire: () => expire(),
      lost: () => lost(),
    }
  }
  const settle = () => new Promise((r) => setTimeout(r, 0))

  it('losing the tab suspends auth refresh, stops the client and ignores later expiry', async () => {
    const t = fullSetup()
    await t.store.bootstrap()
    t.lost()
    await settle()
    expect(t.store.status).toBe('otherTab')
    expect(t.auth.suspend).toHaveBeenCalledOnce()
    expect(t.auth.logout).not.toHaveBeenCalled()
    expect(t.client.stop).toHaveBeenCalledOnce()
    t.expire()
    expect(t.store.status).toBe('otherTab')
  })

  it('useHere takes the lock and restores the session again', async () => {
    const t = fullSetup()
    await t.store.bootstrap()
    t.lost()
    await settle()
    await t.store.useHere()
    expect(t.acquireTab).toHaveBeenLastCalledWith(expect.any(Function), true)
    expect(t.auth.restore).toHaveBeenCalledTimes(2)
    expect(t.store.status).toBe('ready')
  })

  it.each(['signIn', 'register'] as const)(
    '%s takes the tab lock first and shows otherTab when another tab has it',
    async (action) => {
      const t = fullSetup()
      t.acquireTab.mockResolvedValueOnce('busy')
      if (action === 'signIn') await t.store.signIn('a@b.c', 'password')
      else await t.store.register('a@b.c', 'A', 'password')
      expect(t.store.status).toBe('otherTab')
      expect(t.auth.login).not.toHaveBeenCalled()
      expect(t.auth.register).not.toHaveBeenCalled()
      expect(t.deps.startClient).not.toHaveBeenCalled()

      const ok = fullSetup()
      if (action === 'signIn') await ok.store.signIn('a@b.c', 'password')
      else await ok.store.register('a@b.c', 'A', 'password')
      expect(ok.acquireTab).toHaveBeenCalledOnce()
      expect(ok.store.status).toBe('ready')
    },
  )

  it('signIn and register pass "Keep me signed in" to auth, remembered by default', async () => {
    const t = fullSetup()
    await t.store.signIn('a@b.c', 'password', false)
    expect(t.auth.login).toHaveBeenLastCalledWith('a@b.c', 'password', false)
    await t.store.register('a@b.c', 'A', 'password')
    expect(t.auth.register).toHaveBeenLastCalledWith('a@b.c', 'A', 'password', true)
  })

  it('a confirmed stale device flushes before stopping; sign-out then wipes its data', async () => {
    const t = fullSetup()
    await t.store.bootstrap()
    let resume!: () => void
    t.client.backup.flush.mockReturnValueOnce(new Promise((r) => (resume = () => r(true))))
    t.emit('staleDevice')
    expect(t.store.status).toBe('staleDevice')
    expect(t.client.backup.flush).toHaveBeenCalledOnce()
    expect(t.client.stop).not.toHaveBeenCalled()
    resume()
    await settle()
    expect(t.client.stop).toHaveBeenCalledOnce()
    expect(t.store.client).toBeNull()
    expect(t.client.signOutAndWipe).not.toHaveBeenCalled()

    await t.store.signOut()
    expect(t.deps.wipeLocal).toHaveBeenCalledWith(profile.id)
    expect(t.store.status).toBe('signedOut')
  })

  it('a failed stale flush still stops the client but needs explicit force before wiping', async () => {
    const t = fullSetup()
    await t.store.bootstrap()
    t.client.backup.flush.mockRejectedValueOnce(new Error('offline'))
    t.emit('staleDevice')
    await expect(t.store.signOut()).rejects.toBeInstanceOf(UnsyncedBackupError)
    expect(t.client.stop).toHaveBeenCalledOnce()
    expect(t.store.status).toBe('staleDevice')
    expect(t.auth.logout).not.toHaveBeenCalled()
    expect(t.deps.wipeLocal).not.toHaveBeenCalled()
    await t.store.signOut(true)
    expect(t.deps.wipeLocal).toHaveBeenCalledWith(profile.id)
  })

  it('sign-out refuses when the outbox cannot be flushed until forced', async () => {
    const t = fullSetup()
    await t.store.bootstrap()
    const error = new UnsyncedBackupError()
    t.client.signOutAndWipe.mockRejectedValueOnce(error)
    await expect(t.store.signOut()).rejects.toBe(error)
    expect(t.store.status).toBe('ready')
    expect(t.store.client).toBe(t.client)
    expect(t.store.user).toEqual(profile)
    expect(t.auth.logout).not.toHaveBeenCalled()
    expect(t.client.stop).not.toHaveBeenCalled()
    expect(t.deps.wipeLocal).not.toHaveBeenCalled()
    await t.store.signOut(true)
    expect(t.client.signOutAndWipe).toHaveBeenLastCalledWith({ force: true })
    expect(t.store.status).toBe('signedOut')
  })

  it('cancelled sign-out leaves normal expiry handling in place', async () => {
    const t = fullSetup()
    await t.store.bootstrap()
    t.client.signOutAndWipe.mockRejectedValueOnce(new UnsyncedBackupError())
    await expect(t.store.signOut()).rejects.toBeInstanceOf(UnsyncedBackupError)
    t.expire()
    expect(t.store.status).toBe('signedOut')
    expect(t.client.stop).toHaveBeenCalledOnce()
    expect(t.deps.wipeLocal).not.toHaveBeenCalled()
  })

  it('sign-out still wipes local data and signs out when the client fails to', async () => {
    const t = fullSetup()
    await t.store.bootstrap()
    t.client.signOutAndWipe.mockRejectedValueOnce(new Error('blocked'))
    await t.store.signOut()
    expect(t.auth.logout).toHaveBeenCalledOnce()
    expect(t.deps.wipeLocal).toHaveBeenCalledWith(profile.id)
    expect(t.store.status).toBe('signedOut')
    expect(t.store.user).toBeNull()
  })
})
