import { expect, test, type Page } from '@playwright/test'
import { log, send, signIn, startChat, turnOnBackup, twoUsers } from './helpers'

async function requestSignOut(page: Page) {
  await page.bringToFront()
  await page.getByRole('button', { name: 'Settings' }).click()
  await page.getByRole('button', { name: 'Sign out' }).click()
}

async function signOut(page: Page) {
  await requestSignOut(page)
  await expect(page).toHaveURL(/sign-in/)
}

async function openChat(page: Page, partner: string) {
  await page.bringToFront()
  await page.getByRole('button', { name: partner }).click()
  await expect(page.getByRole('heading', { name: partner })).toBeVisible()
}

const restorePrompt = (page: Page) => page.getByRole('dialog', { name: 'Restore your history?' })

async function submitKey(page: Page, key: string) {
  const prompt = restorePrompt(page)
  await prompt.getByLabel('Recovery key').focus()
  await page.keyboard.insertText(key)
  await prompt.getByRole('button', { name: 'Restore' }).click()
}

function wrongKey(key: string) {
  // A different first digit guarantees a mismatch. Zero padding keeps the encoding valid.
  return (key.startsWith('0') ? '1' : '0') + '000' + '-0000'.repeat(12)
}

test('restores history after sign-out', async ({ browser }) => {
  const { alice, bob, aliceName, bobName, aliceUser, aliceContext, bobContext } =
    await twoUsers(browser)
  const key = await turnOnBackup(alice)
  await startChat(alice, bobName)
  await send(alice, 'First note')
  await openChat(bob, aliceName)
  await expect(log(bob).getByText('First note')).toBeVisible()
  await send(bob, 'Second note')
  await alice.bringToFront()
  await expect(log(alice).getByText('Second note')).toBeVisible()
  await bobContext.close() // Bob cannot supply the reply by resend during restore.
  await signOut(alice)

  await signIn(alice, aliceUser.email)
  // Reloading is not a decision to skip the restore.
  await expect(restorePrompt(alice)).toBeVisible()
  await alice.reload()
  await expect(restorePrompt(alice)).toBeVisible()
  await submitKey(alice, key)
  await expect(restorePrompt(alice)).toBeHidden()
  await openChat(alice, bobName)
  await expect(log(alice).getByText(/^(First|Second) note$/)).toHaveText([
    'First note',
    'Second note',
  ])
  await expect(log(alice).getByText('First note')).toBeVisible()
  await expect(log(alice).getByText('Second note')).toBeVisible()
  await aliceContext.close()
})

test('a message sent while the recipient is signed out arrives after sign-in', async ({
  browser,
}) => {
  const { alice, bob, aliceName, bobName, bobUser, aliceContext, bobContext } =
    await twoUsers(browser)
  await turnOnBackup(bob)
  // Establish a conversation so Alice receives BundlePublished for Bob.
  await startChat(bob, aliceName)
  await send(bob, 'Going away')
  await openChat(alice, bobName)
  await expect(log(alice).getByText('Going away')).toBeVisible()
  await signOut(bob)

  await send(alice, 'Welcome back')
  const waiting = log(alice).getByText(`Waiting for ${bobName} to come online`)
  await expect(waiting).toBeVisible()
  await signIn(bob, bobUser.email)
  await restorePrompt(bob).getByRole('button', { name: 'Skip' }).click()
  await openChat(bob, aliceName)
  await expect(log(bob).getByText('Welcome back')).toBeVisible()
  await alice.bringToFront()
  await expect(waiting).toHaveCount(0)
  await expect(log(alice).getByText('Sent', { exact: true })).toBeVisible()
  await aliceContext.close()
  await bobContext.close()
})

test('a first-ever message reaches a returning recipient without a prior conversation', async ({
  browser,
}) => {
  const { alice, bob, aliceName, bobName, bobUser, aliceContext, bobContext } =
    await twoUsers(browser)
  await signOut(bob)
  await startChat(alice, bobName)
  await send(alice, 'First hello')
  await expect(log(alice).getByText(`Waiting for ${bobName} to come online`)).toBeVisible()
  await signIn(bob, bobUser.email)

  // No conversation existed when Bob published his bundle, so Alice receives no push.
  await expect(bob.getByRole('button', { name: aliceName })).toBeVisible({ timeout: 40_000 })
  await openChat(bob, aliceName)
  await expect(log(bob).getByText('First hello')).toBeVisible()
  await alice.bringToFront()
  await expect(log(alice).getByText('Sent', { exact: true })).toBeVisible()
  await aliceContext.close()
  await bobContext.close()
})

test('a wiped browser recovers messages by resend', async ({ browser }) => {
  const { alice, aliceName, bobName, bobUser, aliceContext, bobContext } = await twoUsers(browser)
  // Discard Bob's entire profile without signing out: the old bundle remains published.
  await bobContext.close()
  await startChat(alice, bobName)
  await send(alice, 'Recover this note')
  await expect(log(alice).getByText('Sent', { exact: true })).toBeVisible()
  const fresh = await browser.newContext({ viewport: null })
  const bob = await fresh.newPage()
  await alice.close() // Keep Alice's profile but prevent an immediate live resend.
  const [requested] = await Promise.all([
    bob.waitForResponse(
      (res) =>
        res.url().endsWith('/api/messages/resend-requests') && res.request().method() === 'POST',
    ),
    signIn(bob, bobUser.email),
  ])
  expect(requested.ok()).toBe(true)
  await openChat(bob, aliceName)
  const pending = log(bob).getByText('Waiting for this message…')
  await expect(pending).toBeVisible()

  const returningAlice = await aliceContext.newPage()
  await returningAlice.bringToFront()
  await returningAlice.goto('/')
  await expect(returningAlice.getByRole('heading', { name: 'Chats' })).toBeVisible()
  await bob.bringToFront()
  await expect(log(bob).getByText('Recover this note')).toBeVisible()
  await expect(pending).toHaveCount(0)
  await fresh.close()
  await aliceContext.close()
})

test('wrong recovery key', async ({ browser }) => {
  const { alice, aliceUser, bobName, aliceContext, bobContext } = await twoUsers(browser)
  const key = await turnOnBackup(alice)
  await startChat(alice, bobName)
  await send(alice, 'Only in my backup')
  await expect(log(alice).getByText('Sent', { exact: true })).toBeVisible()
  await signOut(alice)

  await signIn(alice, aliceUser.email)
  const prompt = restorePrompt(alice)
  await submitKey(alice, wrongKey(key))
  await expect(prompt.getByRole('alert')).toHaveText("That key doesn't match this backup.")
  await prompt.getByRole('button', { name: 'Skip' }).click()
  await openChat(alice, bobName)
  await expect(log(alice).getByText(/Sent from an earlier session/)).toBeVisible()
  await expect(log(alice).getByText('Only in my backup')).toHaveCount(0)
  await aliceContext.close()
  await bobContext.close()
})

test('sign-out while offline asks first', async ({ browser }) => {
  const { alice, bobName, aliceContext, bobContext } = await twoUsers(browser)
  await turnOnBackup(alice)
  await startChat(alice, bobName)
  // A failed offline send is not backed up. Let delivery succeed but strand its outbox row.
  let blocked = false
  await alice.route('**/api/backup/records', (route) => {
    if (route.request().method() !== 'POST') return route.continue()
    blocked = true
    return route.abort()
  })
  await send(alice, 'Keep this note')
  await expect(log(alice).getByText('Sent', { exact: true })).toBeVisible()
  await expect.poll(() => blocked).toBe(true)
  await aliceContext.setOffline(true)
  await requestSignOut(alice)
  const confirm = alice.getByRole('dialog', {
    name: "Some messages aren't backed up yet. Sign out anyway?",
    exact: true,
  })
  await expect(confirm).toBeVisible()
  const cancel = confirm.getByRole('button', { name: 'Cancel' })
  await expect(cancel).toBeFocused()
  await cancel.click()
  await expect(confirm).toBeHidden()
  await expect(alice.getByRole('heading', { name: 'Chats' })).toBeVisible()
  await expect(log(alice).getByText('Keep this note')).toBeVisible()
  await aliceContext.close()
  await bobContext.close()
})
