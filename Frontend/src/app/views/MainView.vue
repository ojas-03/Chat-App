<script setup lang="ts">
import { ref } from 'vue'
import { useSessionStore } from '../stores/session'

const session = useSessionStore()
const menuOpen = ref(false)
</script>

<template>
  <div class="flex h-screen bg-[#f0f2f5]">
    <aside class="flex w-full flex-col border-r border-gray-200 bg-white md:w-96">
      <header class="flex items-center justify-between bg-[#f0f2f5] px-4 py-3">
        <h1 class="text-xl font-semibold text-gray-900">Chats</h1>
        <div class="relative">
          <button
            type="button"
            class="rounded-md px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-200 focus-visible:outline-2 focus-visible:outline-emerald-600"
            :aria-expanded="menuOpen"
            @click="menuOpen = !menuOpen"
          >
            Settings
          </button>
          <div
            v-if="menuOpen"
            class="absolute right-0 z-10 mt-1 w-40 rounded-md bg-white py-1 shadow-lg"
          >
            <button
              type="button"
              class="block w-full px-4 py-2 text-left text-sm text-gray-800 hover:bg-gray-100"
              @click="session.signOut()"
            >
              Sign out
            </button>
          </div>
        </div>
      </header>
    </aside>
  </div>
</template>
