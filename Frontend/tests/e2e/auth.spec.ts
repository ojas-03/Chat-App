import { expect, test } from '@playwright/test'
import { PASSWORD, registerUser } from './helpers'

test('register, reload stays signed in, sign out returns to sign-in', async ({ page }) => {
  await registerUser(page, 'Alice')
  await expect(page.getByRole('heading', { name: 'Chats' })).toBeVisible()
  await page.reload()
  await expect(page.getByRole('heading', { name: 'Chats' })).toBeVisible()
  await page.getByRole('button', { name: 'Settings' }).click()
  await page.getByRole('button', { name: 'Sign out' }).click()
  await expect(page).toHaveURL(/sign-in/)
})

test('wrong password shows the server message', async ({ page }) => {
  const { email } = await registerUser(page, 'Bob')
  await page.getByRole('button', { name: 'Settings' }).click()
  await page.getByRole('button', { name: 'Sign out' }).click()
  await expect(page).toHaveURL(/sign-in/)

  await page.getByLabel('Email').fill(email)
  await page.getByLabel('Password').fill(PASSWORD + 'x')
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.getByRole('alert')).toHaveText('Invalid email or password.')
})

test('client-side validation blocks a short password', async ({ page }) => {
  await page.goto('/register')
  await page.getByLabel('Full name').fill('Carol')
  await page.getByLabel('Email').fill('not-an-email')
  await page.getByLabel('Password').fill('short')
  await page.getByRole('button', { name: 'Create account' }).click()
  await expect(page.getByText('Enter a valid email address')).toBeVisible()
  await expect(page.getByText('Password must be at least 8 characters')).toBeVisible()
})

test('second tab shows "open in another window" and Use here takes over', async ({ context }) => {
  const first = await context.newPage()
  await registerUser(first, 'Dave')

  const second = await context.newPage()
  await second.goto('/')
  await expect(second.getByText('ChatApp is open in another window')).toBeVisible()

  await second.getByRole('button', { name: 'Use here' }).click()
  await expect(second.getByRole('heading', { name: 'Chats' })).toBeVisible()
  await expect(first.getByText('ChatApp is open in another window')).toBeVisible()
})
