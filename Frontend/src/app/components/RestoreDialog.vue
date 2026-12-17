<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, useId } from 'vue'
import { WrongRecoveryKeyError } from '../../core/backup/backupService'
import { InvalidRecoveryKeyError } from '../../core/backup/recoveryKey'
import { useSessionStore } from '../stores/session'

const emit = defineEmits<{ close: []; restored: [failed: number] }>()
const session = useSessionStore()
const titleId = useId()
const dialog = ref<HTMLDialogElement | null>(null)
const key = ref('')
const busy = ref(false)
const done = ref(0)
const error = ref('')

onMounted(() => dialog.value?.showModal())
onBeforeUnmount(() => dialog.value?.close())

function skip() {
  if (busy.value) return
  if (session.restorePrompt) session.skipRestore()
  emit('close')
}

async function restore() {
  if (busy.value || !key.value.trim()) return
  busy.value = true
  done.value = 0
  error.value = ''
  try {
    // This also releases the first-sync gate if the prompt is still open.
    const result = await session.restoreHistory(key.value.trim(), (n) => (done.value = n))
    emit('restored', result.failed)
  } catch (e) {
    if (e instanceof WrongRecoveryKeyError) error.value = e.message
    else if (e instanceof InvalidRecoveryKeyError) {
      error.value = 'Invalid recovery key. Enter all 13 groups of 4 characters.'
    } else error.value = 'Could not restore your history. Check your connection and try again.'
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <dialog
    ref="dialog"
    :aria-labelledby="titleId"
    class="m-auto w-[min(28rem,calc(100%-2rem))] rounded-lg bg-white p-0 shadow-xl backdrop:bg-black/40"
    @cancel.prevent="skip"
    @click.self="skip"
  >
    <form class="p-6 text-sm text-gray-700" @submit.prevent="restore">
      <h2 :id="titleId" class="text-lg font-semibold text-gray-900">Restore your history?</h2>
      <p v-if="session.restorePrompt" class="mt-3">
        Enter your recovery key to restore your encrypted backup. You can also do this later in
        Settings → Backup.
      </p>
      <p v-else class="mt-3">
        Your backed-up history will be merged with the messages on this browser.
      </p>
      <label class="mt-5 block font-medium text-gray-800">
        Recovery key
        <input
          v-model="key"
          type="text"
          autocomplete="off"
          spellcheck="false"
          autocorrect="off"
          :readonly="busy"
          class="mt-1 block w-full rounded-md border border-gray-300 px-3 py-2 font-mono text-base focus-visible:outline-2 focus-visible:outline-brand-600"
        />
      </label>
      <p v-if="busy" role="status" class="mt-3">Restoring… {{ done }} records checked</p>
      <p v-if="error" role="alert" class="mt-3 text-red-600">{{ error }}</p>
      <div class="mt-6 flex flex-wrap justify-end gap-2">
        <button
          type="button"
          :disabled="busy"
          class="rounded-md px-4 py-2 hover:bg-gray-100 focus-visible:outline-2 focus-visible:outline-brand-600 disabled:opacity-60"
          @click="skip"
        >
          {{ session.restorePrompt ? 'Skip' : 'Cancel' }}
        </button>
        <button
          type="submit"
          :disabled="busy || !key.trim()"
          class="rounded-md bg-brand-600 px-4 py-2 font-medium text-white hover:bg-brand-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-600 disabled:opacity-60"
        >
          Restore
        </button>
      </div>
    </form>
  </dialog>
</template>
