import { createApp } from 'vue'
import { createPinia } from 'pinia'

import './style.css'
import App from './App.vue'
import router from './router'
import { keepRouteInStep } from './routeSync'
import { useSessionStore } from './stores/session'

const app = createApp(App)

app.use(createPinia())
app.use(router)

const session = useSessionStore()
// Sign-in, sign-out and expiry change the status; keep the route in step with it.
keepRouteInStep(router, () => session.status)

app.mount('#app')
void session.bootstrap()
