<script setup lang="ts">
import OrvyxLogo from './OrvyxLogo.vue'

defineProps<{ title: string; message?: string; busy?: boolean }>()
</script>

<template>
  <main class="flex min-h-screen items-center justify-center bg-surface p-6">
    <section
      class="w-full max-w-sm rounded-lg bg-white p-8 text-center shadow-md"
      :aria-busy="busy ? 'true' : undefined"
    >
      <OrvyxLogo :size="40" class="mb-4" />
      <div
        v-if="busy"
        class="mx-auto mb-4 h-8 w-8 animate-spin rounded-full border-4 border-brand-600 border-t-transparent"
        aria-hidden="true"
      />
      <h1 class="text-lg font-semibold text-gray-900">{{ title }}</h1>
      <p v-if="message" class="mt-2 text-sm text-gray-600">{{ message }}</p>
      <div class="mt-6 flex justify-center gap-3">
        <slot />
      </div>
    </section>
  </main>
</template>
