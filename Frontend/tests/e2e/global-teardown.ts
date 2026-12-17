import process from 'node:process'
import type { FullConfig } from '@playwright/test'
import { dbQuery, emailPrefix } from './helpers'

/** Removes the users the e2e tests registered; messages, tokens and prekeys cascade. */
export default async function globalTeardown(config: FullConfig) {
  if (!process.env.E2E_DATABASE_URL) {
    console.warn('E2E teardown skipped: E2E_DATABASE_URL is not set')
    return
  }
  const pattern = `^${emailPrefix(config)}[0-9a-f]{16}@example[.]com$`
  try {
    await dbQuery('DELETE FROM orvyx.users WHERE email ~ $1', [pattern])
  } catch {
    console.warn('E2E teardown failed for this run')
  }
}
