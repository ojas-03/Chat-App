<script setup lang="ts">
defineOptions({ name: 'ChatAvatar' })

import { computed, ref, watch } from 'vue'

const props = defineProps<{ name: string; src?: string | null; online?: boolean }>()

/** The picture failed to load: show the initials instead. */
const broken = ref(false)
watch(
  () => props.src,
  () => (broken.value = false),
)

/** Only http(s) pictures are rendered; anything else falls back to the initials. */
const safeSrc = computed(() => {
  if (!props.src || broken.value) return null
  try {
    const { protocol } = new URL(props.src)
    return protocol === 'http:' || protocol === 'https:' ? props.src : null
  } catch {
    return null
  }
})
const initials = computed(() => {
  const words = props.name.trim().split(/\s+/).filter(Boolean)
  const letters = words.slice(0, 2).map((w) => [...w][0]!)
  return letters.length ? letters.join('').toUpperCase() : '?'
})
</script>

<template>
  <span class="relative inline-flex size-10 shrink-0">
    <img
      v-if="safeSrc"
      :src="safeSrc"
      alt=""
      class="size-10 rounded-full object-cover"
      referrerpolicy="no-referrer"
      @error="broken = true"
    />
    <span
      v-else
      aria-hidden="true"
      class="flex size-10 items-center justify-center rounded-full bg-emerald-100 text-sm font-semibold text-emerald-800"
    >
      {{ initials }}
    </span>
    <span
      v-if="online"
      role="img"
      aria-label="online"
      class="absolute right-0 bottom-0 size-3 rounded-full border-2 border-white bg-emerald-500"
    />
  </span>
</template>
