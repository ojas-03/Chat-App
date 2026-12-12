<script setup lang="ts">
import { formatListTime } from '../format'
import type { ConversationItem } from '../stores/chat'
import Avatar from './Avatar.vue'

defineProps<{
  conversations: ConversationItem[]
  activeId: string | null
  online: Set<string>
}>()
defineEmits<{ open: [partnerId: string] }>()
</script>

<template>
  <ul class="flex-1 overflow-y-auto" aria-label="Conversations">
    <li v-if="conversations.length === 0" class="px-4 py-6 text-sm text-gray-500">
      No conversations yet. Start one with New chat.
    </li>
    <li v-for="c in conversations" :key="c.partnerId">
      <button
        type="button"
        class="flex w-full items-center gap-3 px-4 py-3 text-left hover:bg-gray-100 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-emerald-600"
        :class="{ 'bg-gray-100': c.partnerId === activeId }"
        :aria-current="c.partnerId === activeId ? 'true' : undefined"
        @click="$emit('open', c.partnerId)"
      >
        <Avatar :name="c.name" :src="c.profilePic" :online="online.has(c.partnerId)" />
        <span class="min-w-0 flex-1">
          <span class="flex items-baseline justify-between gap-2">
            <span class="truncate font-medium text-gray-900">{{ c.name }}</span>
            <span class="shrink-0 text-xs text-gray-500">{{ formatListTime(c.lastAt) }}</span>
          </span>
          <span class="block truncate text-sm text-gray-600">{{ c.preview }}</span>
        </span>
      </button>
    </li>
  </ul>
</template>
