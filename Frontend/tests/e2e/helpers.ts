import { randomUUID } from 'node:crypto'
import { expect, type Page } from '@playwright/test'
import pg from 'pg'

export const PASSWORD = 'Str0ng-Passw0rd!'

/** Runs one query against the e2e database. The connection string is never logged. */
export async function dbQuery(sql: string, params: unknown[] = []) {
  const connectionString = process.env.E2E_DATABASE_URL
  // Without this pg would silently fall back to PGHOST/PGDATABASE and hit an unintended database.
  if (!connectionString) throw new Error('E2E_DATABASE_URL is not set')
  const client = new pg.Client({ connectionString })
  await client.connect()
  try {
    return await client.query(sql, params)
  } finally {
    await client.end()
  }
}

/** Registers a fresh user through the UI and waits for the main view. */
export async function registerUser(
  page: Page,
  name: string,
): Promise<{ email: string; password: string }> {
  const email = `e2e-${randomUUID()}@example.com`
  await page.goto('/register')
  await page.getByLabel('Full name').fill(name)
  await page.getByLabel('Email').fill(email)
  await page.getByLabel('Password').fill(PASSWORD)
  await page.getByRole('button', { name: 'Create account' }).click()
  await expect(page.getByRole('heading', { name: 'Chats' })).toBeVisible()
  return { email, password: PASSWORD }
}
