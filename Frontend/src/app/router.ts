import { createRouter, createWebHistory, type RouteLocationNormalized } from 'vue-router'
import { useSessionStore, type SessionStatus } from './stores/session'

const MainView = () => import('./views/MainView.vue')
const SignInView = () => import('./views/SignInView.vue')
const RegisterView = () => import('./views/RegisterView.vue')

const router = createRouter({
  history: createWebHistory(import.meta.env.BASE_URL),
  routes: [
    { path: '/', name: 'main', component: MainView, meta: { requiresReady: true } },
    { path: '/sign-in', name: 'sign-in', component: SignInView, meta: { guest: true } },
    { path: '/register', name: 'register', component: RegisterView, meta: { guest: true } },
    { path: '/:rest(.*)*', redirect: '/' },
  ],
})

/** Where `route` must redirect to for the session status, or null to stay. */
export function redirectFor(route: RouteLocationNormalized, status: SessionStatus): string | null {
  if (route.meta.requiresReady && status === 'signedOut') return '/sign-in'
  if (route.meta.guest && status === 'ready') return '/'
  return null
}

router.beforeEach((to) => redirectFor(to, useSessionStore().status) ?? undefined)

export default router
