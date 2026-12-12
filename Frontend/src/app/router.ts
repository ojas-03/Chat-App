import { createRouter, createWebHistory } from 'vue-router'
import { redirectFor } from './routeSync'
import { useSessionStore } from './stores/session'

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

router.beforeEach((to) => redirectFor(to, useSessionStore().status) ?? undefined)

export default router
