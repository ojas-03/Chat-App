<script setup lang="ts">
defineOptions({ name: 'MessageComposer' })

import { computed, onBeforeUnmount, ref } from 'vue'
import { IMAGE_TYPES, MAX_IMAGE_BYTES } from '../../core/chat/pipeline'
import { MAX_PLAINTEXT_BYTES, payloadBodyBytes } from '../../core/crypto/envelope'
import { useChatStore } from '../stores/chat'

const COUNTER_FROM_BYTES = 5000
const chat = useChatStore()
const text = ref('')
const bytes = computed(() => payloadBodyBytes(text.value))
const tooLong = computed(() => bytes.value > MAX_PLAINTEXT_BYTES)
const canSend = computed(() => text.value.trim().length > 0 && !tooLong.value)

const fileInput = ref<HTMLInputElement | null>(null)
const image = ref<File | null>(null)
const previewUrl = ref<string | null>(null)
const caption = ref('')
const imageError = ref('')
/** An image upload is in flight: a second submit (button or Enter) would upload it twice. */
const sendingImage = ref(false)
const captionTooLong = computed(() => payloadBodyBytes(caption.value) > MAX_PLAINTEXT_BYTES)
const error = computed(() => imageError.value || chat.sendError)

async function submit() {
  if (!canSend.value) return
  const body = text.value
  text.value = ''
  if (!(await chat.sendText(body)) && text.value === '') text.value = body
}

function onKeydown(e: KeyboardEvent) {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault()
    void submit()
  }
}

function clearImage() {
  if (previewUrl.value) URL.revokeObjectURL(previewUrl.value)
  image.value = null
  previewUrl.value = null
  caption.value = ''
  if (fileInput.value) fileInput.value.value = ''
}

function onFile(e: Event) {
  const file = (e.target as HTMLInputElement).files?.[0]
  clearImage()
  imageError.value = ''
  if (!file) return
  if (!IMAGE_TYPES.includes(file.type)) {
    imageError.value = 'Only JPEG, PNG, GIF and WebP images can be sent'
    return
  }
  if (file.size > MAX_IMAGE_BYTES) {
    imageError.value = 'The image must not exceed 5 MB'
    return
  }
  image.value = file
  previewUrl.value = URL.createObjectURL(file)
}

async function submitImage() {
  if (!image.value || captionTooLong.value || sendingImage.value) return
  imageError.value = ''
  sendingImage.value = true
  try {
    if (await chat.sendImage(image.value, caption.value)) clearImage()
  } finally {
    sendingImage.value = false
  }
}

onBeforeUnmount(clearImage)

const button =
  'rounded-md px-3 py-2 text-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-600'
</script>

<template>
  <div class="bg-[#f0f2f5] px-3 py-2">
    <p v-if="error" role="alert" class="mb-1 text-sm text-red-600">{{ error }}</p>
    <form v-if="image" class="mb-2 flex items-center gap-2" @submit.prevent="submitImage">
      <img
        :src="previewUrl ?? ''"
        alt="Selected image preview"
        class="size-14 rounded object-cover"
      />
      <input
        v-model="caption"
        type="text"
        :readonly="sendingImage"
        aria-label="Caption"
        placeholder="Add a caption (optional)"
        class="min-w-0 flex-1 rounded-md border border-gray-300 px-3 py-2 text-sm focus-visible:outline-2 focus-visible:outline-emerald-600"
      />
      <button
        type="submit"
        :class="[button, 'bg-emerald-600 text-white disabled:opacity-50']"
        :disabled="captionTooLong || sendingImage"
      >
        Send image
      </button>
      <button
        type="button"
        :class="[button, 'text-gray-700 hover:bg-gray-200']"
        :disabled="sendingImage"
        @click="clearImage"
      >
        Cancel
      </button>
    </form>
    <form class="flex items-end gap-2" @submit.prevent="submit">
      <input
        ref="fileInput"
        type="file"
        class="hidden"
        tabindex="-1"
        aria-hidden="true"
        :accept="IMAGE_TYPES.join(',')"
        @change="onFile"
      />
      <button
        type="button"
        :class="[button, 'text-gray-700 hover:bg-gray-200']"
        @click="fileInput?.click()"
      >
        Attach image
      </button>
      <textarea
        v-model="text"
        rows="1"
        aria-label="Message"
        placeholder="Type a message"
        class="max-h-32 min-w-0 flex-1 resize-none rounded-md border border-gray-300 bg-white px-3 py-2 text-sm [field-sizing:content] focus-visible:outline-2 focus-visible:outline-emerald-600"
        @keydown="onKeydown"
      />
      <button
        type="submit"
        :class="[button, 'bg-emerald-600 text-white hover:bg-emerald-700 disabled:opacity-50']"
        :disabled="!canSend"
      >
        Send
      </button>
    </form>
    <p
      v-if="bytes > COUNTER_FROM_BYTES"
      data-testid="byte-counter"
      class="mt-1 text-right text-xs"
      :class="tooLong ? 'text-red-600' : 'text-gray-600'"
    >
      {{ bytes }} / {{ MAX_PLAINTEXT_BYTES }} bytes
    </p>
  </div>
</template>
