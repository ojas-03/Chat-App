import { describe, expect, it } from 'vitest'
import { ref } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import { keepRouteInStep } from '@/app/routeSync'
import type { SessionStatus } from '@/app/stores/session'

const Empty = { render: () => null }

function setup(initial: SessionStatus) {
  const status = ref<SessionStatus>(initial)
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', component: Empty, meta: { requiresReady: true } },
      { path: '/sign-in', component: Empty, meta: { guest: true } },
    ],
  })
  const stop = keepRouteInStep(router, () => status.value)
  return { status, router, stop }
}

const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0))
}

describe('keepRouteInStep', () => {
  it('redirects to sign-in when the session ends during the first navigation', async () => {
    const { status, router, stop } = setup('loading')
    const first = router.push('/')
    status.value = 'signedOut' // the restore answered before the navigation finished
    await first
    await settle()
    expect(router.currentRoute.value.path).toBe('/sign-in')
    stop()
  })

  it('follows later status changes both ways', async () => {
    const { status, router, stop } = setup('ready')
    await router.push('/')
    status.value = 'signedOut'
    await settle()
    expect(router.currentRoute.value.path).toBe('/sign-in')
    status.value = 'ready'
    await settle()
    expect(router.currentRoute.value.path).toBe('/')
    stop()
  })
})
