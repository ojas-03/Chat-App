<script setup lang="ts">
import { useTemplateRef } from 'vue'
import BlockingScreen from './components/BlockingScreen.vue'
import SignOutConfirm from './components/SignOutConfirm.vue'
import { useSessionStore } from './stores/session'

const session = useSessionStore()
const signOutConfirm = useTemplateRef('signOutConfirm')
const button =
  'rounded-md bg-brand-600 px-4 py-2 text-sm font-medium text-white hover:bg-brand-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-600'
</script>

<template>
  <BlockingScreen
    v-if="session.startError"
    title="Could not start Orvyx"
    :message="session.startError"
  >
    <button type="button" :class="button" @click="session.bootstrap()">Retry</button>
  </BlockingScreen>
  <BlockingScreen v-else-if="session.status === 'loading'" title="Loading…" busy />
  <BlockingScreen
    v-else-if="session.status === 'settingUpKeys'"
    title="Setting up encryption…"
    busy
  />
  <BlockingScreen
    v-else-if="session.status === 'otherTab'"
    title="Orvyx is open in another window"
    message="Use Orvyx here instead and the other window will stop."
  >
    <button type="button" :class="button" @click="session.useHere()">Use here</button>
  </BlockingScreen>
  <BlockingScreen
    v-else-if="session.status === 'staleDevice'"
    title="Orvyx is now active on another device"
    message="You signed in on another browser. Sign out to remove the data on this one."
  >
    <button type="button" :class="button" @click="signOutConfirm?.request()">Sign out</button>
    <SignOutConfirm ref="signOutConfirm" />
  </BlockingScreen>
  <RouterView v-else />
</template>
