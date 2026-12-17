<script setup lang="ts">
import { nextTick, ref, useId } from 'vue'
import { UnsyncedBackupError } from '../../core/chat/chatClient'
import { useSessionStore } from '../stores/session'

const session = useSessionStore()
const titleId = useId()
const dialog = ref<HTMLDialogElement | null>(null)
const cancel = ref<HTMLButtonElement | null>(null)
const busy = ref(false)
const message = ref('')
const canForce = ref(false)

function close() {
  if (busy.value) return
  dialog.value?.close()
  message.value = ''
  canForce.value = false
}

async function signOut(force: boolean) {
  if (busy.value || (force && (!canForce.value || !dialog.value?.open))) return
  busy.value = true
  try {
    if (force) await session.signOut(true)
    else await session.signOut()
  } catch (e) {
    canForce.value = e instanceof UnsyncedBackupError
    message.value = e instanceof UnsyncedBackupError ? e.message : 'Could not sign out. Try again.'
    busy.value = false
    await nextTick()
    if (!dialog.value?.open) dialog.value?.showModal()
    cancel.value?.focus()
    return
  }
  busy.value = false
  close()
}

// Neither the Settings click nor a stale-device click can pass a force flag.
defineExpose({ request: () => signOut(false) })
</script>

<template>
  <dialog
    v-if="message"
    ref="dialog"
    :aria-labelledby="titleId"
    class="m-auto w-[min(28rem,calc(100%-2rem))] rounded-lg bg-white p-0 text-left shadow-xl backdrop:bg-black/40"
    @cancel.prevent="close"
    @click.self="close"
  >
    <div class="p-6">
      <h2 :id="titleId" class="text-lg font-semibold text-gray-900">{{ message }}</h2>
      <div class="mt-6 flex flex-wrap justify-end gap-2">
        <button
          ref="cancel"
          type="button"
          :disabled="busy"
          class="rounded-md px-4 py-2 text-sm text-gray-700 hover:bg-gray-100 focus-visible:outline-2 focus-visible:outline-brand-600 disabled:opacity-60"
          @click="close"
        >
          Cancel
        </button>
        <button
          v-if="canForce"
          type="button"
          :disabled="busy"
          class="rounded-md bg-red-600 px-4 py-2 text-sm font-medium text-white hover:bg-red-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-600 disabled:opacity-60"
          @click="signOut(true)"
        >
          {{ busy ? 'Signing out…' : 'Sign out' }}
        </button>
      </div>
    </div>
  </dialog>
</template>
