<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { useSessionStore } from '../stores/session'

defineEmits<{ open: [] }>()
const session = useSessionStore()
const visible = ref(false)

onMounted(async () => {
  const backup = session.client?.backup
  if (!backup || session.restorePrompt) return
  try {
    visible.value = !(await backup.cardDismissed()) && (await backup.status()) === 'off'
  } catch {
    // Unknown isn't off. Settings can retry when the user is back online.
  }
})

function dismiss() {
  visible.value = false
  // Still hide it for this session if local storage is unavailable.
  void session.client?.backup.dismissCard().catch(() => {})
}
</script>

<template>
  <section v-if="visible" class="m-3 rounded-lg bg-brand-50 p-4 text-sm text-gray-800">
    <h2 class="font-semibold text-gray-900">Keep your chat history</h2>
    <p class="mt-1">
      An encrypted backup lets you restore your messages after signing out or changing browsers.
    </p>
    <div class="mt-3 flex flex-wrap items-center gap-2">
      <button
        type="button"
        class="rounded-md bg-brand-600 px-3 py-2 font-medium text-white hover:bg-brand-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-600"
        @click="$emit('open')"
      >
        Turn on backup
      </button>
      <button
        type="button"
        class="rounded-md px-3 py-2 hover:bg-brand-100 focus-visible:outline-2 focus-visible:outline-brand-600"
        @click="dismiss"
      >
        Not now
      </button>
    </div>
  </section>
</template>
