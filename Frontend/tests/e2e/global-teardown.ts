import { existsSync } from 'node:fs'
import process from 'node:process'
import { dbQuery } from './helpers'

/** Removes the users the e2e tests registered; messages, tokens and prekeys cascade. */
export default async function globalTeardown() {
  if (existsSync('.env.local')) process.loadEnvFile('.env.local')
  await dbQuery("DELETE FROM chatapp.users WHERE email LIKE 'e2e-%@example.com'")
}
