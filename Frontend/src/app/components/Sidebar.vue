<script setup lang="ts">
defineOptions({ name: 'ChatSidebar' })

import { nextTick, ref } from 'vue'
import type { UserSummary } from '../../core/api/types'
import { useChatStore } from '../stores/chat'
import { useSessionStore } from '../stores/session'
import Avatar from './Avatar.vue'
import ConversationList from './ConversationList.vue'
import NewChatDialog from './NewChatDialog.vue'
import ProfileDialog from './ProfileDialog.vue'

const emit = defineEmits<{ backup: []; signOut: [] }>()
const session = useSessionStore()
const chat = useChatStore()
const menuOpen = ref(false)
const newChatOpen = ref(false)
const profileOpen = ref(false)
const settingsButton = ref<HTMLButtonElement | null>(null)

function closeMenu() {
  menuOpen.value = false
  settingsButton.value?.focus()
}

function openBackup() {
  closeMenu()
  emit('backup')
}

function signOut() {
  closeMenu()
  emit('signOut')
}

function openProfile() {
  menuOpen.value = false
  profileOpen.value = true
}

function closeProfile() {
  if (!profileOpen.value) return
  profileOpen.value = false
  // The menu item that opened it is gone: focus returns to Settings.
  void nextTick(() => settingsButton.value?.focus())
}

function pick(user: UserSummary) {
  newChatOpen.value = false
  void chat.openChat(user.id, user)
}

const iconButton =
  'rounded-md px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-200 focus-visible:outline-2 focus-visible:outline-brand-600'
</script>

<template>
  <div class="flex h-full flex-col">
    <header class="flex items-center gap-3 bg-surface px-4 py-3">
      <Avatar
        data-testid="own-avatar"
        :name="session.user?.fullName ?? ''"
        :src="session.user?.profilePic"
      />
      <h1 class="flex-1 text-xl font-semibold text-gray-900">Chats</h1>
      <button type="button" :class="iconButton" @click="newChatOpen = true">New chat</button>
      <div class="relative">
        <button
          ref="settingsButton"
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
          @keydown.esc="closeMenu"
        >
          <button
            type="button"
            class="block w-full px-4 py-2 text-left text-sm text-gray-800 hover:bg-gray-100 focus-visible:outline-2 focus-visible:outline-brand-600"
            @click="openProfile"
          >
            Profile
          </button>
          <button
            type="button"
            class="block w-full px-4 py-2 text-left text-sm text-gray-800 hover:bg-gray-100 focus-visible:outline-2 focus-visible:outline-brand-600"
            @click="openBackup"
          >
            Backup
          </button>
          <button
            type="button"
            class="block w-full px-4 py-2 text-left text-sm text-gray-800 hover:bg-gray-100 focus-visible:outline-2 focus-visible:outline-brand-600"
            @click="signOut"
          >
            Sign out
          </button>
        </div>
      </div>
    </header>
    <slot />
    <ConversationList
      :conversations="chat.conversations"
      :active-id="chat.activePartnerId"
      :online="chat.online"
      @open="(id) => chat.openChat(id)"
    />
    <NewChatDialog v-if="newChatOpen" @pick="pick" @close="newChatOpen = false" />
    <ProfileDialog v-if="profileOpen" @close="closeProfile" />
  </div>
</template>
