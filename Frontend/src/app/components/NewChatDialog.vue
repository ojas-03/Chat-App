<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { UserSummary } from '../../core/api/types'
import { useSessionStore } from '../stores/session'
import Avatar from './Avatar.vue'

const DEBOUNCE_MS = 300
const MIN_QUERY = 2

const emit = defineEmits<{ pick: [user: UserSummary]; close: [] }>()
const session = useSessionStore()
const query = ref('')
const results = ref<UserSummary[]>([])
const searching = ref(false)
const error = ref('')
const input = ref<HTMLInputElement | null>(null)
let timer: ReturnType<typeof setTimeout> | undefined
let seq = 0

onMounted(() => input.value?.focus())
onBeforeUnmount(() => clearTimeout(timer))

watch(query, (q) => {
  clearTimeout(timer)
  const term = q.trim()
  const mine = ++seq
  if (term.length < MIN_QUERY) {
    results.value = []
    searching.value = false
    error.value = ''
    return
  }
  searching.value = true
  timer = setTimeout(async () => {
    try {
      const found = (await session.api?.users.search(term, 20)) ?? []
      if (mine !== seq) return
      results.value = found.filter((u) => u.id !== session.user?.id)
      error.value = ''
    } catch {
      if (mine !== seq) return
      results.value = []
      error.value = 'Search failed. Try again.'
    } finally {
      if (mine === seq) searching.value = false
    }
  }, DEBOUNCE_MS)
})
</script>

<template>
  <div
    class="fixed inset-0 z-20 flex items-start justify-center bg-black/40 p-4 pt-16"
    @click.self="emit('close')"
  >
    <div
      role="dialog"
      aria-modal="true"
      aria-label="New chat"
      class="w-full max-w-md rounded-lg bg-white p-4 shadow-xl"
      @keydown.esc="emit('close')"
    >
      <div class="flex items-center gap-2">
        <input
          ref="input"
          v-model="query"
          type="search"
          aria-label="Search users"
          placeholder="Search by name or email"
          class="min-w-0 flex-1 rounded-md border border-gray-300 px-3 py-2 text-sm focus-visible:outline-2 focus-visible:outline-emerald-600"
        />
        <button
          type="button"
          class="rounded-md px-3 py-2 text-sm text-gray-700 hover:bg-gray-100 focus-visible:outline-2 focus-visible:outline-emerald-600"
          @click="emit('close')"
        >
          Close
        </button>
      </div>
      <p v-if="error" role="alert" class="mt-2 text-sm text-red-600">{{ error }}</p>
      <p v-else-if="query.trim().length < MIN_QUERY" class="mt-2 text-sm text-gray-500">
        Type at least 2 characters.
      </p>
      <p v-else-if="searching" class="mt-2 text-sm text-gray-500">Searching…</p>
      <p v-else-if="results.length === 0" class="mt-2 text-sm text-gray-500">No users found.</p>
      <ul class="mt-2 max-h-72 overflow-y-auto">
        <li v-for="u in results" :key="u.id">
          <button
            type="button"
            class="flex w-full items-center gap-3 rounded-md px-2 py-2 text-left hover:bg-gray-100 focus-visible:outline-2 focus-visible:outline-emerald-600"
            @click="emit('pick', u)"
          >
            <Avatar :name="u.fullName" :src="u.profilePic" />
            <span class="truncate text-gray-900">{{ u.fullName }}</span>
          </button>
        </li>
      </ul>
    </div>
  </div>
</template>
