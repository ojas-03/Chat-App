import { ApiError } from '../core/api/http'

export type FieldErrors = Record<string, string>

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

export function validateCredentials(email: string, password: string): FieldErrors {
  const errors: FieldErrors = {}
  if (!EMAIL.test(email.trim())) errors.email = 'Enter a valid email address'
  if (password.length < 8) errors.password = 'Password must be at least 8 characters'
  return errors
}

/** Splits a failed auth call into a form-level message and per-field messages. */
export function describeAuthError(e: unknown): { message: string; fields: FieldErrors } {
  if (!(e instanceof ApiError)) return { message: 'Could not reach the server', fields: {} }
  if (e.status === 429) {
    const wait = e.retryAfter !== undefined ? ` in ${e.retryAfter} s` : ' later'
    return { message: `Too many attempts, try again${wait}`, fields: {} }
  }
  const fields: FieldErrors = {}
  for (const [key, messages] of Object.entries(e.errors ?? {})) {
    const name = key.charAt(0).toLowerCase() + key.slice(1)
    if (messages[0]) fields[name] = messages[0]
  }
  return { message: e.detail ?? e.title, fields }
}
