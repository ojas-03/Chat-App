import { expect, test, type Browser, type Page } from '@playwright/test'
import { log, send, signIn, startChat, twoUsers } from './helpers'

const SIXTY_DIGITS = /^(\d{5} ){11}\d{5}$/

async function openVerify(page: Page) {
  await page.bringToFront()
  await page.getByRole('button', { name: 'Verify' }).click()
  const dialog = page.getByRole('dialog', { name: 'Verify security code' })
  await expect(dialog).toBeVisible()
  return dialog
}

const securityCode = (dialog: ReturnType<Page['getByRole']>) => dialog.getByTestId('security-code')

/** Alice and Bob with a session in both directions; both have the chat open. */
async function chatting(browser: Browser) {
  const users = await twoUsers(browser)
  const { alice, bob, aliceName, bobName } = users
  await startChat(alice, bobName)
  await send(alice, 'Hello Bob')
  await bob.bringToFront()
  await bob.getByRole('button', { name: aliceName }).click()
  await expect(log(bob).getByText('Hello Bob')).toBeVisible()
  await send(bob, 'Hi Alice')
  await alice.bringToFront()
  await expect(log(alice).getByText('Hi Alice')).toBeVisible()
  return users
}

/** Bob signs in (not registers) on a fresh browser: it has no local data, so a new identity. */
async function bobOnFreshBrowser(browser: Browser, email: string) {
  const context = await browser.newContext({ viewport: null })
  const page = await context.newPage()
  await signIn(page, email)
  return { context, page }
}

test('both users see the same 60-digit security code', async ({ browser }) => {
  const { alice, bob, aliceName, bobName, aliceContext, bobContext } = await chatting(browser)

  const atAlice = await openVerify(alice)
  await expect(atAlice.getByText(aliceName)).toBeVisible()
  await expect(atAlice.getByText(bobName)).toBeVisible()
  await expect(securityCode(atAlice)).toHaveText(SIXTY_DIGITS)
  await expect(atAlice.getByTestId('security-code-group')).toHaveCount(12)
  const code = (await securityCode(atAlice).textContent())!.trim()

  const atBob = await openVerify(bob)
  await expect(securityCode(atBob)).toHaveText(code)

  // Escape closes the dialog and returns focus to the button that opened it.
  await alice.bringToFront()
  await alice.keyboard.press('Escape')
  await expect(atAlice).toBeHidden()
  await expect(alice.getByRole('button', { name: 'Verify' })).toBeFocused()
  await aliceContext.close()
  await bobContext.close()
})

test('bob signing in on a fresh browser shows "Bob\'s security code changed" to alice and clears verified', async ({
  browser,
}) => {
  const { alice, aliceName, bobName, bobUser, aliceContext, bobContext } = await chatting(browser)
  const verifiedBadge = alice.getByText('Verified', { exact: true })

  const dialog = await openVerify(alice)
  const before = (await securityCode(dialog).textContent())!.trim()
  await dialog.getByRole('checkbox', { name: 'Mark as verified' }).check()
  await alice.keyboard.press('Escape')
  await expect(verifiedBadge).toBeVisible()

  const fresh = await bobOnFreshBrowser(browser, bobUser.email)
  await alice.bringToFront()
  await expect(log(alice).getByText(`${bobName}'s security code changed`)).toBeVisible()
  await expect(verifiedBadge).toBeHidden()

  await send(alice, 'Are you on a new browser?')
  await fresh.page.bringToFront()
  await fresh.page.getByRole('button', { name: aliceName }).click()
  await expect(log(fresh.page).getByText('Are you on a new browser?')).toBeVisible()

  const after = await openVerify(alice)
  await expect(securityCode(after)).toHaveText(SIXTY_DIGITS)
  await expect(securityCode(after)).not.toHaveText(before)
  await expect(after.getByRole('checkbox', { name: 'Mark as verified' })).not.toBeChecked()
  await fresh.context.close()
  await aliceContext.close()
  await bobContext.close()
})

test('bob\'s old browser shows "active on another device" once alice messages the new identity', async ({
  browser,
}) => {
  const { alice, bob, aliceName, bobName, bobUser, aliceContext, bobContext } = await twoUsers(browser)
  // Only Bob sends before the switch. Otherwise his new browser immediately requests
  // a resend from Alice, which can mark the old browser stale before the explicit send.
  await startChat(bob, aliceName)
  await send(bob, 'Hi Alice')
  await alice.bringToFront()
  await alice.getByRole('button', { name: bobName }).click()
  await expect(log(alice).getByText('Hi Alice')).toBeVisible()

  const fresh = await bobOnFreshBrowser(browser, bobUser.email)
  await alice.bringToFront()
  await expect(log(alice).getByText(`${bobName}'s security code changed`)).toBeVisible()
  // The new sign-in alone does not tell the old browser anything.
  await bob.bringToFront()
  await expect(bob.getByRole('heading', { name: 'Chats' })).toBeVisible()

  await send(alice, 'Only the new browser can read this')
  await bob.bringToFront()
  await expect(bob.getByText('Orvyx is now active on another device')).toBeVisible()
  await fresh.page.bringToFront()
  await fresh.page.getByRole('button', { name: aliceName }).click()
  await expect(log(fresh.page).getByText('Only the new browser can read this')).toBeVisible()
  await fresh.context.close()
  await aliceContext.close()
  await bobContext.close()
})
