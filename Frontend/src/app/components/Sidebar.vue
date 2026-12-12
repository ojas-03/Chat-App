<script setup lang="ts">
defineOptions({ name: 'ChatSidebar' })

import { ref } from 'vue'
import type { UserSummary } from '../../core/api/types'
import { useChatStore } from '../stores/chat'
import { useSessionStore } from '../stores/session'
import Avatar from './Avatar.vue'
import ConversationList from './ConversationList.vue'
import NewChatDialog from './NewChatDialog.vue'

const session = useSessionStore()
const chat = useChatStore()
const menuOpen = ref(false)
const newChatOpen = ref(false)

function pick(user: UserSummary) {
  newChatOpen.value = false
  void chat.openChat(user.id, user)
}

const iconButton =
  'rounded-md px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-200 focus-visible:outline-2 focus-visible:outline-emerald-600'
</script>

<template>
  <div class="flex h-full flex-col">
    <header class="flex items-center gap-3 bg-[#f0f2f5] px-4 py-3">
      <Avatar :name="session.user?.fullName ?? ''" :src="session.user?.profilePic" />
      <h1 class="flex-1 text-xl font-semibold text-gray-900">Chats</h1>
      <button type="button" :class="iconButton" @click="newChatOpen = true">New chat</button>
      <div class="relative">
        <button
          type="button"
          :class="iconButton"
          :aria-expanded="menuOpen"
          @click="menuOpen = !menuOpen"
        >
          Settings
        </button>
        <div
          v-if="menuOpen"
          class="absolute right-0 z-10 mt-1 w-40 rounded-md bg-white py-1 shadow-lg"
          @keydown.esc="menuOpen = false"
        >
          <button
            type="button"
            class="block w-full px-4 py-2 text-left text-sm text-gray-800 hover:bg-gray-100 focus-visible:outline-2 focus-visible:outline-emerald-600"
            @click="session.signOut()"
          >
            Sign out
          </button>
        </div>
      </div>
    </header>
    <ConversationList
      :conversations="chat.conversations"
      :active-id="chat.activePartnerId"
      :online="chat.online"
      @open="(id) => chat.openChat(id)"
    />
    <NewChatDialog v-if="newChatOpen" @pick="pick" @close="newChatOpen = false" />
  </div>
</template>
