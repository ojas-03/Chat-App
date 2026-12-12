<script setup lang="ts">
import { reactive, ref } from 'vue'
import { describeAuthError, validateCredentials, type FieldErrors } from '../authForm'
import OrvyxLogo from '../components/OrvyxLogo.vue'
import { useSessionStore } from '../stores/session'

const session = useSessionStore()
const form = reactive({ email: '', password: '' })
const fieldErrors = ref<FieldErrors>({})
const remember = ref(true)
const formError = ref('')
const busy = ref(false)

async function submit() {
  formError.value = ''
  fieldErrors.value = validateCredentials(form.email, form.password)
  if (Object.keys(fieldErrors.value).length) return
  busy.value = true
  try {
    await session.signIn(form.email.trim(), form.password, remember.value)
  } catch (e) {
    const { message, fields } = describeAuthError(e)
    formError.value = message
    fieldErrors.value = fields
  } finally {
    busy.value = false
  }
}

const input =
  'mt-1 block w-full rounded-md border border-gray-300 px-3 py-2 text-sm focus-visible:outline-2 focus-visible:outline-brand-600'
</script>

<template>
  <main class="flex min-h-screen items-center justify-center bg-surface p-6">
    <form
      class="w-full max-w-sm rounded-lg bg-white p-8 shadow-md"
      novalidate
      @submit.prevent="submit"
    >
      <OrvyxLogo :size="40" wordmark class="mb-6" />
      <h1 class="text-2xl font-semibold text-gray-900">Sign in to Orvyx</h1>
      <p v-if="formError" role="alert" class="mt-4 rounded-md bg-red-50 p-3 text-sm text-red-700">
        {{ formError }}
      </p>
      <div class="mt-4">
        <label for="email" class="text-sm font-medium text-gray-700">Email</label>
        <input id="email" v-model="form.email" type="email" autocomplete="email" :class="input" />
        <p v-if="fieldErrors.email" class="mt-1 text-xs text-red-600">{{ fieldErrors.email }}</p>
      </div>
      <div class="mt-4">
        <label for="password" class="text-sm font-medium text-gray-700">Password</label>
        <input
          id="password"
          v-model="form.password"
          type="password"
          autocomplete="current-password"
          :class="input"
        />
        <p v-if="fieldErrors.password" class="mt-1 text-xs text-red-600">
          {{ fieldErrors.password }}
        </p>
      </div>
      <label class="mt-4 flex items-center gap-2 text-sm text-gray-700">
        <input v-model="remember" type="checkbox" class="size-4 accent-brand-600" />
        Keep me signed in
      </label>
      <button
        type="submit"
        :disabled="busy"
        class="mt-6 w-full rounded-md bg-brand-600 py-2 text-sm font-medium text-white hover:bg-brand-700 disabled:opacity-60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-600"
      >
        Sign in
      </button>
      <p class="mt-4 text-center text-sm text-gray-600">
        New here?
        <RouterLink to="/register" class="text-brand-700 underline">Create an account</RouterLink>
      </p>
    </form>
  </main>
</template>
