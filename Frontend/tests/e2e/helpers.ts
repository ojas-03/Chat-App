import { randomUUID } from 'node:crypto'
import { expect, type Browser, type Page } from '@playwright/test'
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

/** Signs an existing user in through the UI and waits for the main view. */
export async function signIn(
  page: Page,
  email: string,
  { remember = true }: { remember?: boolean } = {},
): Promise<void> {
  await page.goto('/sign-in')
  await page.getByLabel('Email').fill(email)
  await page.getByLabel('Password').fill(PASSWORD)
  await page.getByLabel('Keep me signed in').setChecked(remember)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.getByRole('heading', { name: 'Chats' })).toBeVisible()
}

export const suffix = () => randomUUID().slice(0, 8)

/** Alice and Bob (unique names), registered in separate browser contexts. */
export async function twoUsers(browser: Browser) {
  const id = suffix()
  const aliceName = `Alice${id}`
  const bobName = `Bob${id}`
  const aliceContext = await browser.newContext()
  const bobContext = await browser.newContext()
  const alice = await aliceContext.newPage()
  const bob = await bobContext.newPage()
  const aliceUser = await registerUser(alice, aliceName)
  const bobUser = await registerUser(bob, bobName)
  return { alice, bob, aliceName, bobName, aliceUser, bobUser, aliceContext, bobContext }
}

export async function startChat(page: Page, partnerName: string) {
  await page.getByRole('button', { name: 'New chat' }).click()
  await page.getByRole('searchbox', { name: 'Search users' }).fill(partnerName)
  await page.getByRole('dialog').getByRole('button', { name: partnerName }).click()
  await expect(page.getByRole('heading', { name: partnerName })).toBeVisible()
}

export const log = (page: Page) => page.getByRole('log', { name: 'Messages' })

export async function send(page: Page, text: string) {
  await page.getByRole('textbox', { name: 'Message' }).fill(text)
  await page.getByRole('button', { name: 'Send', exact: true }).click()
}
