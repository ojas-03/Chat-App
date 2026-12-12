import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { UserProfile } from '../../../src/core/api/types'
import type { ChatClient } from '../../../src/core/chat/chatClient'
import { createSessionStore, type SessionDeps } from '../../../src/app/stores/session'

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
    stop: vi.fn<() => Promise<void>>(async () => {}),
    signOutAndWipe: vi.fn<() => Promise<void>>(async () => {}),
    on: vi.fn<() => () => void>(() => () => {}),
  }
  const auth = {
    login: vi.fn<() => Promise<UserProfile>>(async () => profile),
    register: vi.fn<() => Promise<UserProfile>>(async () => profile),
    // Like AuthSession.restore(): a missing cookie emits `expired` and then yields null.
    restore: vi.fn<() => Promise<UserProfile | null>>(async () => {
      if (!restored) expire()
      return restored
    }),
    logout: vi.fn<() => Promise<void>>(async () => {}),
    onExpired: (fn: () => void) => {
      expire = fn
      return () => {}
    },
  }
  const deps: SessionDeps = {
    auth,
    acquireTab: vi.fn<SessionDeps['acquireTab']>(async () => 'acquired' as const),
    startClient: vi.fn<SessionDeps['startClient']>(async () => client as unknown as ChatClient),
  }
  setActivePinia(createPinia())
  return { store: createSessionStore(deps)(), client, auth, expire: () => expire() }
}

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

  it('signOut wipes through the client and ignores later expiry', async () => {
    const { store, client, expire } = setup(profile)
    await store.bootstrap()
    await store.signOut()
    expect(client.signOutAndWipe).toHaveBeenCalledOnce()
    expect(store.status).toBe('signedOut')
    expire()
    expect(client.stop).not.toHaveBeenCalled()
  })
})
