<script setup lang="ts">
import { onMounted, ref, useId } from 'vue'
import { ApiError } from '../../core/api/http'
import { IMAGE_TYPES, MAX_IMAGE_BYTES } from '../../core/chat/pipeline'
import { describeAuthError } from '../authForm'
import { useSessionStore } from '../stores/session'
import Avatar from './Avatar.vue'

/** Backend ValidationLimits.FullNameMaxLength. */
const MAX_NAME = 100

const emit = defineEmits<{ close: [] }>()
const session = useSessionStore()
const titleId = useId()
const nameId = useId()
const pictureId = useId()
const dialog = ref<HTMLDialogElement | null>(null)
const fullName = ref(session.user?.fullName ?? '')
const picture = ref<File | null>(null)
const fieldErrors = ref<{ fullName?: string; profilePic?: string }>({})
const error = ref('')
const saving = ref(false)

onMounted(() => dialog.value?.showModal())

function pick(event: Event) {
  picture.value = (event.target as HTMLInputElement).files?.[0] ?? null
  fieldErrors.value = { ...fieldErrors.value, profilePic: undefined }
}

function validate(name: string): boolean {
  const errors: typeof fieldErrors.value = {}
  if (!name) errors.fullName = 'Enter your name'
  else if (name.length > MAX_NAME) errors.fullName = `Use at most ${MAX_NAME} characters`
  const file = picture.value
  if (file && !IMAGE_TYPES.includes(file.type)) {
    errors.profilePic = 'Choose a JPEG, PNG, WebP or GIF image'
  } else if (file && file.size > MAX_IMAGE_BYTES) {
    errors.profilePic = 'The image must not exceed 5 MB'
  }
  fieldErrors.value = errors
  return !errors.fullName && !errors.profilePic
}

async function save() {
  error.value = ''
  const name = fullName.value.trim()
  if (!validate(name)) return
  const form = new FormData()
  if (name !== session.user?.fullName) form.append('fullName', name)
  if (picture.value) form.append('profilePic', picture.value)
  if (!form.has('fullName') && !form.has('profilePic')) return emit('close')

  saving.value = true
  try {
    await session.updateProfile(form)
    emit('close')
  } catch (e) {
    if (e instanceof ApiError && e.status === 503 && picture.value) {
      error.value = "Image uploads aren't available right now"
      return
    }
    const { message, fields } = describeAuthError(e)
    fieldErrors.value = { fullName: fields.fullName, profilePic: fields.profilePic }
    if (!fields.fullName && !fields.profilePic) error.value = message
  } finally {
    saving.value = false
  }
}

const input =
  'mt-1 block w-full rounded-md border border-gray-300 px-3 py-2 text-sm focus-visible:outline-2 focus-visible:outline-emerald-600'
</script>

<template>
  <dialog
    ref="dialog"
    :aria-labelledby="titleId"
    class="m-auto w-[min(28rem,calc(100%-2rem))] rounded-lg bg-white p-0 shadow-xl backdrop:bg-black/40"
    @cancel.prevent="emit('close')"
    @close="emit('close')"
    @click.self="emit('close')"
  >
    <form class="p-6" novalidate @submit.prevent="save">
      <div class="flex items-center gap-3">
        <Avatar :name="session.user?.fullName ?? ''" :src="session.user?.profilePic" />
        <h2 :id="titleId" class="text-lg font-semibold text-gray-900">Profile</h2>
      </div>

      <label :for="nameId" class="mt-5 block text-sm font-medium text-gray-800">Full name</label>
      <input
        :id="nameId"
        v-model="fullName"
        type="text"
        autocomplete="name"
        :maxlength="MAX_NAME"
        :class="input"
        :aria-invalid="fieldErrors.fullName ? 'true' : undefined"
        :aria-describedby="fieldErrors.fullName ? `${nameId}-error` : undefined"
      />
      <p v-if="fieldErrors.fullName" :id="`${nameId}-error`" class="mt-1 text-sm text-red-600">
        {{ fieldErrors.fullName }}
      </p>

      <label :for="pictureId" class="mt-4 block text-sm font-medium text-gray-800">
        Profile picture
      </label>
      <input
        :id="pictureId"
        type="file"
        :accept="IMAGE_TYPES.join(',')"
        :class="input"
        :aria-invalid="fieldErrors.profilePic ? 'true' : undefined"
        :aria-describedby="fieldErrors.profilePic ? `${pictureId}-error` : `${pictureId}-hint`"
        @change="pick"
      />
      <p v-if="fieldErrors.profilePic" :id="`${pictureId}-error`" class="mt-1 text-sm text-red-600">
        {{ fieldErrors.profilePic }}
      </p>
      <p v-else :id="`${pictureId}-hint`" class="mt-1 text-xs text-gray-500">
        JPEG, PNG, WebP or GIF, up to 5 MB.
      </p>

      <p v-if="error" role="alert" class="mt-4 text-sm text-red-600">{{ error }}</p>

      <div class="mt-6 flex justify-end gap-2">
        <button
          type="button"
          class="rounded-md px-4 py-2 text-sm text-gray-700 hover:bg-gray-100 focus-visible:outline-2 focus-visible:outline-emerald-600"
          @click="emit('close')"
        >
          Cancel
        </button>
        <button
          type="submit"
          :disabled="saving"
          class="rounded-md bg-emerald-600 px-4 py-2 text-sm font-medium text-white hover:bg-emerald-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-600 disabled:opacity-60"
        >
          {{ saving ? 'Saving…' : 'Save' }}
        </button>
      </div>
    </form>
  </dialog>
</template>
