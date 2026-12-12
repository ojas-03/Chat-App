import { watch, type WatchStopHandle } from 'vue'
import type { RouteLocationNormalized, Router } from 'vue-router'
import type { SessionStatus } from './stores/session'

/** Where `route` must redirect to for the session status, or null to stay. */
export function redirectFor(route: RouteLocationNormalized, status: SessionStatus): string | null {
  if (route.meta.requiresReady && status === 'signedOut') return '/sign-in'
  if (route.meta.guest && status === 'ready') return '/'
  return null
}

/**
 * Keeps the route in step with the session status. It reacts to route changes as well as status
 * changes: the status can settle while the first navigation is still in flight (a fast "no
 * session" answer at page load), and the check must run again once that navigation lands.
 */
export function keepRouteInStep(router: Router, status: () => SessionStatus): WatchStopHandle {
  return watch([status, () => router.currentRoute.value], ([s, route]) => {
    const target = redirectFor(route, s)
    if (target) void router.replace(target)
  })
}
