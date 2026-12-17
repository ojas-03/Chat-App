<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useId } from 'vue'
import { formatRecoveryKey, generateRecoveryKey, lastGroup } from '../../core/backup/recoveryKey'
import { useSessionStore } from '../stores/session'

const emit = defineEmits<{ close: []; changed: []; restore: [] }>()
const session = useSessionStore()
const titleId = useId()
const dialog = ref<HTMLDialogElement | null>(null)
const cancel = ref<HTMLButtonElement | null>(null)
const copyButton = ref<HTMLButtonElement | null>(null)
const status = ref<'off' | 'on' | 'available'>()
const loading = ref(false)
const saving = ref(false)
const turningOff = ref(false)
const error = ref('')
const key = ref('')
const confirmation = ref('')
const copied = ref(false)
let raw: Uint8Array | undefined

const confirmed = computed(
  () => !!key.value && confirmation.value.toUpperCase() === lastGroup(key.value),
)

function newKey() {
  raw = generateRecoveryKey()
  key.value = formatRecoveryKey(raw)
  confirmation.value = ''
  copied.value = false
  error.value = ''
  void nextTick(() => copyButton.value?.focus())
}

async function load() {
  if (loading.value) return
  loading.value = true
  error.value = ''
  try {
    status.value = await session.client?.backup.status()
    if (status.value === 'off') newKey()
  } catch {
    error.value = 'Could not check your backup. Check your connection and try again.'
  } finally {
    loading.value = false
  }
}

onMounted(() => {
  dialog.value?.showModal()
  void load()
})
onBeforeUnmount(() => dialog.value?.close())

async function copy() {
  try {
    await navigator.clipboard.writeText(key.value)
    copied.value = true
  } catch {
    error.value = 'Could not copy the key. Select it and copy it manually or download it.'
  }
}

function download() {
  const link = document.createElement('a')
  link.href = URL.createObjectURL(new Blob([key.value], { type: 'text/plain' }))
  link.download = 'orvyx-recovery-key.txt'
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 0)
}

function confirmOff() {
  turningOff.value = true
  error.value = ''
  void nextTick(() => cancel.value?.focus())
}

async function save() {
  const backup = session.client?.backup
  if (!backup || saving.value || !status.value) return
  saving.value = true
  error.value = ''
  try {
    if (turningOff.value) {
      await backup.turnOff()
      // Turning off clears the local backup state. Don't prompt again on reload.
      await backup.dismissCard().catch(() => {})
    } else if (raw && confirmed.value) {
      if (status.value === 'off') {
        // A backup may have appeared while the user was saving the key. A PUT replaces it.
        const current = await backup.status()
        if (current !== 'off') {
          status.value = current
          raw = undefined
          key.value = ''
          error.value = 'A backup already exists. The key you just saved was not used.'
          return
        }
        await backup.enable(raw)
      } else {
        await backup.reset(raw)
      }
    } else return
    emit('changed')
  } catch {
    error.value = 'Could not update your backup. Please try again.'
  } finally {
    saving.value = false
  }
}

const action =
  'rounded-md px-3 py-2 text-sm font-medium focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-600 disabled:opacity-60'
const secondary = `${action} text-brand-700 hover:bg-brand-50`
const primary = `${action} bg-brand-600 text-white hover:bg-brand-700`
const destructive = `${action} bg-red-600 text-white hover:bg-red-700`
</script>

<template>
  <dialog
    ref="dialog"
    :aria-labelledby="titleId"
    class="m-auto w-[min(28rem,calc(100%-2rem))] rounded-lg bg-white p-0 shadow-xl backdrop:bg-black/40"
    @cancel.prevent="!saving && emit('close')"
    @click.self="!saving && emit('close')"
  >
    <form class="p-6 text-sm text-gray-700" @submit.prevent="save">
      <h2 :id="titleId" class="text-lg font-semibold text-gray-900">Backup</h2>
      <p v-if="loading" role="status" class="mt-3">Checking backup…</p>
      <template v-else-if="key">
        <p v-if="status !== 'off'" class="mt-3 rounded-md bg-amber-100 p-3 text-amber-900">
          Resetting will permanently erase your old backup. Only messages still on this browser will
          be backed up with the new key.
        </p>
        <p class="mt-3">
          Save this recovery key somewhere safe. It’s shown only once. Without it, you can’t restore
          your encrypted history.
        </p>
        <code
          data-testid="recovery-key"
          class="mt-4 block rounded-md bg-surface p-3 font-mono text-base break-words text-gray-900 select-all"
        >
          {{ key }}
        </code>
        <div class="mt-2 flex flex-wrap gap-2">
          <button ref="copyButton" type="button" :class="secondary" @click="copy">
            {{ copied ? 'Copied' : 'Copy' }}
          </button>
          <button type="button" :class="secondary" @click="download">Download .txt</button>
        </div>
        <label class="mt-4 block font-medium text-gray-800">
          Type the last group of 4 characters to confirm
          <input
            v-model="confirmation"
            type="text"
            maxlength="4"
            autocomplete="off"
            spellcheck="false"
            :disabled="saving"
            class="mt-1 block w-28 rounded-md border border-gray-300 px-3 py-2 font-mono text-base uppercase focus-visible:outline-2 focus-visible:outline-brand-600"
          />
        </label>
        <p v-if="confirmation.length === 4 && !confirmed" class="mt-1 text-red-600">
          Check the last group and try again.
        </p>
      </template>
      <p v-else-if="turningOff" class="mt-3">
        Turn off backup and permanently delete your backed-up history? Messages on this browser will
        stay here until you sign out.
      </p>
      <template v-else-if="status">
        <p v-if="status === 'on'" class="mt-3">Encrypted backup is on for this browser.</p>
        <p v-else class="mt-3">
          You have a backup. Restore it with your recovery key to back up messages on this browser.
        </p>
        <div class="mt-4 flex flex-col items-start gap-1">
          <button type="button" :class="secondary" @click="emit('restore')">Restore history</button>
          <button type="button" :class="secondary" @click="newKey">Reset backup</button>
          <button
            type="button"
            :class="[action, 'text-red-700 hover:bg-red-50']"
            @click="confirmOff"
          >
            Turn off
          </button>
        </div>
      </template>
      <p v-if="error" role="alert" class="mt-3 text-red-600">{{ error }}</p>
      <div class="mt-6 flex flex-wrap justify-end gap-2">
        <button
          ref="cancel"
          type="button"
          :class="[action, 'hover:bg-gray-100']"
          :disabled="saving"
          @click="emit('close')"
        >
          {{ key || turningOff ? 'Cancel' : 'Close' }}
        </button>
        <button v-if="!loading && !status" type="button" :class="secondary" @click="load">
          Retry
        </button>
        <button
          v-else-if="key"
          type="submit"
          :disabled="!confirmed || saving"
          :class="status === 'off' ? primary : destructive"
        >
          {{ saving ? 'Saving…' : status === 'off' ? 'Turn on backup' : 'Reset backup' }}
        </button>
        <button v-else-if="turningOff" type="submit" :class="destructive" :disabled="saving">
          {{ saving ? 'Turning off…' : 'Turn off' }}
        </button>
      </div>
    </form>
  </dialog>
</template>
