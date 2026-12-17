<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import type { StoredMessage } from '../../core/storage/stores'
import { dayKey, formatDayHeading } from '../format'
import { useChatStore } from '../stores/chat'
import MessageBubble from './MessageBubble.vue'

defineEmits<{ backup: [] }>()
const NEAR_BOTTOM_PX = 120
const chat = useChatStore()
const scroller = ref<HTMLElement | null>(null)

const groups = computed(() => {
  const out: { key: string; heading: string; items: StoredMessage[] }[] = []
  for (const m of chat.activeMessages) {
    const key = dayKey(m.createdAt)
    const last = out[out.length - 1]
    if (last?.key === key) last.items.push(m)
    else out.push({ key, heading: formatDayHeading(m.createdAt), items: [m] })
  }
  return out
})

function nearBottom(el: HTMLElement) {
  return el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX
}

function toBottom() {
  const el = scroller.value
  if (el) el.scrollTop = el.scrollHeight
}

async function loadOlder() {
  const el = scroller.value
  if (!el) return
  const before = el.scrollHeight
  await chat.loadOlder()
  await nextTick()
  el.scrollTop += el.scrollHeight - before
}

function onScroll() {
  if (scroller.value && scroller.value.scrollTop < 40 && chat.hasOlder) void loadOlder()
}

// Follow new messages (at the end) when already near the bottom, or when it is our own.
watch(
  () => chat.activeMessages[chat.activeMessages.length - 1]?.localId,
  async (id, prev) => {
    const el = scroller.value
    if (!el || !id) return
    const wasNear = prev === undefined || nearBottom(el)
    const last = chat.activeMessages[chat.activeMessages.length - 1]
    await nextTick()
    if (wasNear || last?.direction === 'out') toBottom()
  },
)

onMounted(() => void nextTick(toBottom))
</script>

<template>
  <div
    ref="scroller"
    role="log"
    aria-label="Messages"
    aria-live="polite"
    class="min-h-0 flex-1 overflow-y-auto px-4 py-3"
    @scroll.passive="onScroll"
  >
    <div v-if="chat.hasOlder" class="mb-2 text-center">
      <button
        type="button"
        class="rounded-full bg-white px-3 py-1 text-xs text-gray-700 shadow-sm focus-visible:outline-2 focus-visible:outline-brand-600"
        :disabled="chat.loadingOlder"
        @click="loadOlder"
      >
        Load older messages
      </button>
    </div>
    <section v-for="g in groups" :key="g.key" :aria-label="g.heading">
      <h3 class="my-3 text-center">
        <span class="rounded-md bg-white px-3 py-1 text-xs text-gray-600 shadow-sm">
          {{ g.heading }}
        </span>
      </h3>
      <MessageBubble
        v-for="m in g.items"
        :key="m.localId"
        :message="m"
        :partner-name="chat.activeUser?.fullName"
        @retry="(id) => chat.retry(id)"
        @retry-waiting="chat.retryWaiting()"
        @backup="$emit('backup')"
      />
    </section>
  </div>
</template>
