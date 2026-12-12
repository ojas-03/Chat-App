<script setup lang="ts">
defineOptions({ name: 'ChatAvatar' })

import { computed } from 'vue'

const props = defineProps<{ name: string; src?: string | null; online?: boolean }>()

/** Only http(s) pictures are rendered; anything else falls back to the initial. */
const safeSrc = computed(() => {
  if (!props.src) return null
  try {
    const { protocol } = new URL(props.src)
    return protocol === 'http:' || protocol === 'https:' ? props.src : null
  } catch {
    return null
  }
})
const initial = computed(() => (props.name.trim()[0] ?? '?').toUpperCase())
</script>

<template>
  <span class="relative inline-flex size-10 shrink-0">
    <img
      v-if="safeSrc"
      :src="safeSrc"
      alt=""
      class="size-10 rounded-full object-cover"
      referrerpolicy="no-referrer"
    />
    <span
      v-else
      aria-hidden="true"
      class="flex size-10 items-center justify-center rounded-full bg-emerald-100 text-base font-semibold text-emerald-800"
    >
      {{ initial }}
    </span>
    <span
      v-if="online"
      role="img"
      aria-label="online"
      class="absolute right-0 bottom-0 size-3 rounded-full border-2 border-white bg-emerald-500"
    />
  </span>
</template>
