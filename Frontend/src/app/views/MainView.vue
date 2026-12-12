<script setup lang="ts">
import OrvyxLogo from '../components/OrvyxLogo.vue'
import ChatPane from '../components/ChatPane.vue'
import Sidebar from '../components/Sidebar.vue'
import { useChatStore } from '../stores/chat'

const chat = useChatStore()
</script>

<template>
  <div class="flex h-screen flex-col bg-surface">
    <p
      v-if="chat.showReconnecting"
      role="status"
      class="bg-amber-100 px-4 py-1.5 text-center text-sm text-amber-900"
    >
      Connection lost — reconnecting…
    </p>
    <div class="flex min-h-0 flex-1">
      <aside
        class="w-full flex-col border-r border-gray-200 bg-white md:flex md:w-96 md:shrink-0"
        :class="chat.activePartnerId ? 'hidden' : 'flex'"
      >
        <Sidebar />
      </aside>
      <main
        class="min-w-0 flex-1 flex-col md:flex"
        :class="chat.activePartnerId ? 'flex' : 'hidden'"
      >
        <ChatPane v-if="chat.activePartnerId" :key="chat.activePartnerId" />
        <div v-else class="m-auto text-center text-gray-500">
          <OrvyxLogo :size="64" class="mb-4 opacity-90" />
          <p class="text-lg">Select a conversation or start a new chat</p>
          <p class="mt-1 text-sm">Messages are end-to-end encrypted.</p>
        </div>
      </main>
    </div>
  </div>
</template>
