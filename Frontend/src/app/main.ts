import { createApp, watch } from 'vue'
import { createPinia } from 'pinia'

import './style.css'
import App from './App.vue'
import router, { redirectFor } from './router'
import { useSessionStore } from './stores/session'

const app = createApp(App)

app.use(createPinia())
app.use(router)

const session = useSessionStore()
// Sign-in, sign-out and expiry change the status; keep the route in step with it.
watch(
  () => session.status,
  (status) => {
    const target = redirectFor(router.currentRoute.value, status)
    if (target) void router.replace(target)
  },
)

app.mount('#app')
void session.bootstrap()
