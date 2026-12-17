import { expect, test, type Browser, type BrowserContext } from '@playwright/test'
import { PASSWORD, registerUser, signIn } from './helpers'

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
  await page.bringToFront()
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
  await second.bringToFront()
  await second.goto('/')
  await expect(second.getByText('Orvyx is open in another window')).toBeVisible()

  await second.getByRole('button', { name: 'Use here' }).click()
  await expect(second.getByRole('heading', { name: 'Chats' })).toBeVisible()
  await first.bringToFront()
  await expect(first.getByText('Orvyx is open in another window')).toBeVisible()
})

/** A new browser session from `context`: only cookies with an expiry date survive a restart. */
async function restart(browser: Browser, context: BrowserContext) {
  const state = await context.storageState()
  const restarted = await browser.newContext({
    viewport: null,
    storageState: { ...state, cookies: state.cookies.filter((c) => c.expires > 0) },
  })
  return restarted.newPage()
}

for (const remember of [false, true]) {
  test(`"Keep me signed in" ${remember ? 'ticked keeps' : 'unticked ends'} the session across a browser restart`, async ({
    browser,
  }) => {
    const context = await browser.newContext({ viewport: null })
    const page = await context.newPage()
    const { email } = await registerUser(page, 'Remy')
    await page.getByRole('button', { name: 'Settings' }).click()
    await page.getByRole('button', { name: 'Sign out' }).click()
    await expect(page).toHaveURL(/sign-in/)

    await signIn(page, email, { remember })
    await page.reload()
    await expect(page.getByRole('heading', { name: 'Chats' })).toBeVisible()

    const after = await restart(browser, context)
    await context.close()
    await after.bringToFront()
    await after.goto('/')
    const expected = remember ? 'Chats' : 'Sign in to Orvyx'
    await expect(after.getByRole('heading', { name: expected })).toBeVisible()
    await after.context().close()
  })
}
