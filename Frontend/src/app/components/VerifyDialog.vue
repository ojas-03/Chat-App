<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, useId } from 'vue'
import { useSessionStore } from '../stores/session'

const props = defineProps<{ partnerId: string; partnerName: string }>()
const emit = defineEmits<{ close: []; changed: [] }>()
const session = useSessionStore()
const titleId = useId()
const dialog = ref<HTMLDialogElement | null>(null)
const state = ref<'loading' | 'ready' | 'noIdentity'>('loading')
const code = ref('')
const verified = ref(false)
/** 60 digits as 12 groups of 5. */
const groups = computed(() => code.value.match(/\d{5}/g) ?? [])
let seq = 0
let off = () => {}

async function load() {
  const client = session.client
  if (!client) return
  const mine = ++seq
  try {
    const number = await client.safetyNumber(props.partnerId)
    const identity = await client.stores.identities.get(props.partnerId)
    if (mine !== seq) return
    code.value = number
    verified.value = identity?.verified ?? false
    state.value = 'ready'
  } catch {
    // No partner identity stored yet: no session has been set up.
    if (mine !== seq) return
    state.value = 'noIdentity'
  }
}

async function toggle(event: Event) {
  const checked = (event.target as HTMLInputElement).checked
  try {
    await session.client?.setVerified(props.partnerId, checked)
    verified.value = checked
    emit('changed')
  } catch {
    // The identity changed meanwhile: show what is stored now.
    await load()
  }
}

onMounted(() => {
  dialog.value?.showModal()
  off =
    session.client?.on('identityChanged', (id) => {
      if (id === props.partnerId) void load()
    }) ?? off
  void load()
})
onBeforeUnmount(() => off())
</script>

<template>
  <dialog
    ref="dialog"
    :aria-labelledby="titleId"
    class="m-auto w-[min(28rem,calc(100%-2rem))] rounded-lg bg-white p-0 shadow-xl backdrop:bg-black/40"
    @cancel.prevent="emit('close')"
    @close="emit('close')"
    @click.self="emit('close')"
  >
    <div class="p-6">
      <h2 :id="titleId" class="text-lg font-semibold text-gray-900">Verify security code</h2>
      <ul class="mt-3 flex flex-wrap gap-x-6 gap-y-1 text-sm text-gray-800">
        <li>{{ session.user?.fullName }} (you)</li>
        <li>{{ partnerName }}</li>
      </ul>
      <p v-if="state === 'loading'" class="mt-4 text-sm text-gray-500">Loading…</p>
      <p v-else-if="state === 'noIdentity'" role="status" class="mt-4 text-sm text-gray-700">
        Send a message to set up encryption first
      </p>
      <template v-else>
        <p class="mt-3 text-sm text-gray-600">
          Compare this number with the one on your contact's screen. If they match, your messages
          are end-to-end encrypted between the two of you.
        </p>
        <p data-testid="security-code" class="sr-only">{{ groups.join(' ') }}</p>
        <div
          aria-hidden="true"
          class="mx-auto mt-4 grid w-fit grid-cols-4 gap-x-5 gap-y-2 rounded-md bg-gray-50 px-5 py-4 font-mono text-lg tracking-wider text-gray-900"
        >
          <span v-for="(group, i) in groups" :key="i" data-testid="security-code-group">
            {{ group }}
          </span>
        </div>
        <label class="mt-5 flex items-center gap-3 text-sm text-gray-900">
          <input
            type="checkbox"
            class="size-4 accent-emerald-600 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-600"
            :checked="verified"
            @change="toggle"
          />
          Mark as verified
        </label>
      </template>
      <div class="mt-6 flex justify-end">
        <button
          type="button"
          class="rounded-md px-4 py-2 text-sm text-gray-700 hover:bg-gray-100 focus-visible:outline-2 focus-visible:outline-emerald-600"
          @click="emit('close')"
        >
          Close
        </button>
      </div>
    </div>
  </dialog>
</template>
