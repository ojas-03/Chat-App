<script setup lang="ts">
import { computed, useId } from 'vue'

defineOptions({ name: 'OrvyxLogo' })

const props = withDefaults(
  defineProps<{
    /** Mark size in px. */
    size?: number
    /** brand: blue bubble and orange orbit; white or ink: single colour. */
    tone?: 'brand' | 'white' | 'ink'
    /** Brand tone on a dark background (lighter orbit). */
    dark?: boolean
    /** Show the "Orvyx" wordmark beside the mark. */
    wordmark?: boolean
  }>(),
  { size: 40, tone: 'brand', dark: false, wordmark: false },
)

// Mask ids must be unique per instance: several logos can be on one page.
const id = useId()
const bubbleMask = `orvyx-bubble-${id}`
const orbitMask = `orvyx-orbit-${id}`

const colours = computed(() => {
  if (props.tone === 'white') return { bubble: '#ffffff', orbit: '#ffffff', text: 'text-white' }
  if (props.tone === 'ink') return { bubble: '#0f172a', orbit: '#0f172a', text: 'text-ink' }
  return {
    bubble: '#2563eb',
    orbit: props.dark ? '#fb923c' : '#f97316',
    text: props.dark ? 'text-white' : 'text-ink',
  }
})

// Thicker strokes keep the mark legible when it is drawn small.
const stroke = computed(() => (props.size <= 20 ? 5.5 : props.size <= 32 ? 5 : 4.5))
</script>

<template>
  <span class="inline-flex items-center" :class="wordmark ? 'gap-3' : ''">
    <svg
      :width="size"
      :height="size"
      viewBox="0 0 48 48"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      role="img"
      :aria-label="wordmark ? undefined : 'Orvyx'"
      :aria-hidden="wordmark ? 'true' : undefined"
    >
      <defs>
        <!-- The bubble passes under the orbit at the top left, the orbit under the bubble at the bottom right. -->
        <mask :id="bubbleMask" maskUnits="userSpaceOnUse" x="0" y="0" width="48" height="48">
          <rect width="48" height="48" fill="white" />
          <circle cx="16.8" cy="14.4" r="4.3" fill="black" />
        </mask>
        <mask :id="orbitMask" maskUnits="userSpaceOnUse" x="0" y="0" width="48" height="48">
          <rect width="48" height="48" fill="white" />
          <circle cx="31.2" cy="33.6" r="4.3" fill="black" />
        </mask>
      </defs>
      <path
        d="M 7 27 L 7 38.5 Q 7 40 8.5 40 L 20 40 A 13 13 0 1 0 7 27 Z"
        :stroke="colours.bubble"
        :stroke-width="stroke"
        stroke-linecap="round"
        stroke-linejoin="round"
        :mask="`url(#${bubbleMask})`"
      />
      <circle
        cx="28"
        cy="21"
        r="13"
        :stroke="colours.orbit"
        :stroke-width="stroke"
        :mask="`url(#${orbitMask})`"
      />
    </svg>
    <span
      v-if="wordmark"
      class="leading-none font-semibold tracking-tight"
      :class="colours.text"
      :style="{ fontSize: `${Math.round(size * 0.75)}px` }"
      >Orvyx</span
    >
  </span>
</template>
