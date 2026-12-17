<script setup lang="ts">
import { ref, useTemplateRef, watch } from 'vue'
import BackupCard from '../components/BackupCard.vue'
import BackupDialog from '../components/BackupDialog.vue'
import OrvyxLogo from '../components/OrvyxLogo.vue'
import ChatPane from '../components/ChatPane.vue'
import RestoreDialog from '../components/RestoreDialog.vue'
import Sidebar from '../components/Sidebar.vue'
import SignOutConfirm from '../components/SignOutConfirm.vue'
import { useChatStore } from '../stores/chat'
import { useSessionStore } from '../stores/session'

const chat = useChatStore()
const session = useSessionStore()
const signOutConfirm = useTemplateRef('signOutConfirm')
const backupOpen = ref(false)
const restoreOpen = ref(false)
const backupChanged = ref(false)
const failed = ref(0)

function openRestore() {
  backupOpen.value = false
  restoreOpen.value = true
}

// restoreHistory releases the gate before its caller receives the failed count. Keep the
// dialog mounted until it has handed that result to the view.
watch(
  () => session.restorePrompt,
  (prompt) => {
    if (prompt) restoreOpen.value = true
  },
  { immediate: true },
)

function finishBackup(failures = 0) {
  failed.value = failures
  backupChanged.value = true
  backupOpen.value = false
  restoreOpen.value = false
  if (session.restorePrompt) session.skipRestore()
}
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
    <div
      v-if="failed"
      role="status"
      class="flex items-center justify-center gap-3 bg-amber-100 px-4 py-2 text-sm text-amber-900"
    >
      <span>{{ failed }} messages couldn't be restored</span>
      <button
        type="button"
        class="rounded px-1 font-medium underline focus-visible:outline-2 focus-visible:outline-brand-600"
        @click="failed = 0"
      >
        Dismiss
      </button>
    </div>
    <div class="flex min-h-0 flex-1">
      <aside
        class="w-full flex-col border-r border-gray-200 bg-white md:flex md:w-96 md:shrink-0"
        :class="chat.activePartnerId ? 'hidden' : 'flex'"
      >
        <Sidebar @backup="backupOpen = true" @sign-out="signOutConfirm?.request()">
          <BackupCard v-if="!backupChanged" @open="backupOpen = true" />
        </Sidebar>
      </aside>
      <main
        class="min-w-0 flex-1 flex-col md:flex"
        :class="chat.activePartnerId ? 'flex' : 'hidden'"
      >
        <ChatPane
          v-if="chat.activePartnerId"
          :key="chat.activePartnerId"
          @backup="backupOpen = true"
        />
        <div v-else class="m-auto text-center text-gray-500">
          <OrvyxLogo :size="64" class="mb-4 opacity-90" />
          <p class="text-lg">Select a conversation or start a new chat</p>
          <p class="mt-1 text-sm">Messages are end-to-end encrypted.</p>
        </div>
      </main>
    </div>
    <BackupDialog
      v-if="backupOpen"
      @close="backupOpen = false"
      @changed="finishBackup()"
      @restore="openRestore"
    />
    <RestoreDialog v-else-if="restoreOpen" @close="restoreOpen = false" @restored="finishBackup" />
    <SignOutConfirm ref="signOutConfirm" />
  </div>
</template>
