<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { useChatStore } from '../stores/chat'
import { useSessionStore } from '../stores/session'
import Avatar from './Avatar.vue'
import Composer from './Composer.vue'
import MessageList from './MessageList.vue'
import VerifyDialog from './VerifyDialog.vue'

const chat = useChatStore()
const session = useSessionStore()
// The pane is keyed by partner, so the partner never changes while it is mounted.
const partnerId = chat.activePartnerId!
const name = computed(() => chat.activeUser?.fullName ?? '…')
const isOnline = computed(() => chat.online.has(partnerId))
const verified = ref(false)
const verifyOpen = ref(false)
const verifyButton = ref<HTMLButtonElement | null>(null)
let off = () => {}

async function loadVerified() {
  try {
    const identity = await session.client?.stores.identities.get(partnerId)
    verified.value = identity?.verified ?? false
  } catch {
    // The client is stopping (sign-out or expiry): the pane is about to go.
  }
}

function closeVerify() {
  if (!verifyOpen.value) return
  verifyOpen.value = false
  void nextTick(() => verifyButton.value?.focus())
}

onMounted(() => {
  // A changed security code drops the stored identity, and with it the verified flag.
  off =
    session.client?.on('identityChanged', (id) => {
      if (id === partnerId) void loadVerified()
    }) ?? off
  void loadVerified()
})
onBeforeUnmount(() => off())
</script>

<template>
  <section class="flex h-full min-h-0 flex-1 flex-col bg-[#efeae2]">
    <header class="flex items-center gap-3 bg-[#f0f2f5] px-3 py-2">
      <button
        type="button"
        class="rounded-md px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-200 focus-visible:outline-2 focus-visible:outline-emerald-600 md:hidden"
        @click="chat.closeChat()"
      >
        Back
      </button>
      <Avatar :name="name" :src="chat.activeUser?.profilePic" :online="isOnline" />
      <div class="min-w-0 flex-1">
        <div class="flex min-w-0 items-center gap-2">
          <h2 class="truncate font-semibold text-gray-900">{{ name }}</h2>
          <span
            v-if="verified"
            class="shrink-0 rounded-full bg-emerald-100 px-2 py-0.5 text-xs font-medium text-emerald-800"
          >
            Verified
          </span>
        </div>
        <p data-testid="partner-status" class="text-xs text-gray-600">
          {{ isOnline ? 'online' : 'offline' }}
        </p>
      </div>
      <button
        ref="verifyButton"
        type="button"
        class="rounded-md px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-200 focus-visible:outline-2 focus-visible:outline-emerald-600"
        @click="verifyOpen = true"
      >
        Verify
      </button>
    </header>
    <p
      v-if="chat.showReconnecting"
      role="status"
      class="bg-amber-100 px-4 py-1.5 text-center text-sm text-amber-900"
    >
      Connection lost — reconnecting…
    </p>
    <MessageList />
    <Composer />
    <VerifyDialog
      v-if="verifyOpen"
      :partner-id="partnerId"
      :partner-name="name"
      @changed="loadVerified"
      @close="closeVerify"
    />
  </section>
</template>
