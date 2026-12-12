import { existsSync } from 'node:fs'
import process from 'node:process'
import { dbQuery } from './helpers'

/** Removes the users the e2e tests registered; messages, tokens and prekeys cascade. */
export default async function globalTeardown() {
  if (existsSync('.env.local')) process.loadEnvFile('.env.local')
  if (!process.env.E2E_DATABASE_URL) {
    console.warn('E2E teardown skipped: E2E_DATABASE_URL is not set')
    return
  }
  try {
    await dbQuery("DELETE FROM chatapp.users WHERE email LIKE 'e2e-%@example.com'")
  } catch (e) {
    // Never log the connection string; the message alone is safe.
    console.warn('E2E teardown failed:', e instanceof Error ? e.message : 'unknown error')
  }
}
