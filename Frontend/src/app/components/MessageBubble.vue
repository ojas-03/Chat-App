<script setup lang="ts">
import { computed } from 'vue'
import type { StoredMessage } from '../../core/storage/stores'
import { formatTime } from '../format'

const props = defineProps<{ message: StoredMessage; partnerName?: string }>()
defineEmits<{ retry: [localId: string]; retryWaiting: []; backup: [] }>()

const m = computed(() => props.message)
const mine = computed(() => m.value.direction === 'out')
const waiting = computed(() => mine.value && m.value.status === 'waiting')
const link =
  'rounded font-medium text-brand-700 underline focus-visible:outline-2 focus-visible:outline-brand-600'
/** Only http(s) images are rendered. */
const imageSrc = computed(() => {
  if (!m.value.imageUrl) return null
  try {
    const { protocol } = new URL(m.value.imageUrl)
    return protocol === 'http:' || protocol === 'https:' ? m.value.imageUrl : null
  } catch {
    return null
  }
})
const statusText = computed(
  () =>
    ({ sending: 'Sending…', sent: 'Sent', failed: 'Failed', received: '', waiting: '' })[
      m.value.status
    ],
)
</script>

<template>
  <p
    v-if="m.kind === 'system'"
    class="mx-auto my-2 max-w-[80%] rounded-md bg-amber-100 px-3 py-1 text-center text-xs text-amber-900"
  >
    {{ m.body }}
  </p>
  <div v-else class="my-0.5 flex" :class="mine ? 'justify-end' : 'justify-start'">
    <component
      :is="waiting ? 'button' : 'div'"
      :type="waiting ? 'button' : undefined"
      class="max-w-[75%] rounded-lg px-3 py-1.5 shadow-sm"
      :class="[
        mine ? 'bg-brand-100' : 'bg-white',
        waiting && 'cursor-pointer text-left focus-visible:outline-2 focus-visible:outline-brand-600',
      ]"
      @click="waiting && $emit('retryWaiting')"
    >
      <template v-if="m.kind === 'image'">
        <img
          v-if="imageSrc"
          :src="imageSrc"
          alt="Sent image"
          loading="lazy"
          referrerpolicy="no-referrer"
          class="max-h-72 rounded-md"
        />
        <span v-else class="block text-sm text-gray-500 italic">Image unavailable</span>
        <span
          v-if="m.body"
          class="mt-1 block text-sm break-words whitespace-pre-wrap text-gray-900"
          v-text="m.body"
        />
        <span class="block text-xs text-gray-600">Not end-to-end encrypted</span>
      </template>
      <span v-else-if="m.kind === 'pending'" class="block text-sm text-gray-600 italic">
        Waiting for this message…
      </span>
      <span v-else-if="m.kind === 'lost'" class="block text-sm text-gray-600 italic">
        This message is no longer available from the sender
      </span>
      <span v-else-if="m.kind === 'undecryptable'" class="block text-sm text-gray-500 italic">
        This message could not be decrypted
      </span>
      <span v-else-if="m.kind === 'unavailable'" class="block text-sm text-gray-600 italic">
        Sent from an earlier session —
        <button type="button" :class="link" @click="$emit('backup')">turn on backup</button>
        to keep your history
      </span>
      <span v-else class="block text-sm break-words whitespace-pre-wrap text-gray-900" v-text="m.body" />
      <span v-if="waiting" class="mt-0.5 flex items-center gap-1 text-xs text-gray-600">
        <svg
          class="size-3.5 shrink-0"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          aria-hidden="true"
        >
          <circle cx="12" cy="12" r="9" />
          <path d="M12 7v5l3 2" />
        </svg>
        Waiting for {{ partnerName ?? 'them' }} to come online
      </span>
      <span class="mt-0.5 flex items-center justify-end gap-2 text-[11px] text-gray-500">
        <span>{{ formatTime(m.createdAt) }}</span>
        <span v-if="mine" :class="{ 'text-red-600': m.status === 'failed' }">{{ statusText }}</span>
        <button
          v-if="m.status === 'failed'"
          type="button"
          :class="[link, 'px-1']"
          @click="$emit('retry', m.localId)"
        >
          Retry
        </button>
      </span>
    </component>
  </div>
</template>
