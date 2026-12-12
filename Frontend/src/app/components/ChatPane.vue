<script setup lang="ts">
import { computed } from 'vue'
import { useChatStore } from '../stores/chat'
import Avatar from './Avatar.vue'
import Composer from './Composer.vue'
import MessageList from './MessageList.vue'

const emit = defineEmits<{ verify: [partnerId: string] }>()
const chat = useChatStore()
const partnerId = computed(() => chat.activePartnerId!)
const name = computed(() => chat.activeUser?.fullName ?? '…')
const isOnline = computed(() => chat.online.has(partnerId.value))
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
        <h2 class="truncate font-semibold text-gray-900">{{ name }}</h2>
        <p data-testid="partner-status" class="text-xs text-gray-600">
          {{ isOnline ? 'online' : 'offline' }}
        </p>
      </div>
      <button
        type="button"
        class="rounded-md px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-200 focus-visible:outline-2 focus-visible:outline-emerald-600"
        @click="emit('verify', partnerId)"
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
  </section>
</template>
