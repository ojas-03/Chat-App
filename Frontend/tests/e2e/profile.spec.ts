import { expect, test, type Page } from '@playwright/test'
import { registerUser, send, startChat, suffix, twoUsers } from './helpers'

// 1x1 transparent PNG.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
)

async function openProfile(page: Page) {
  await page.bringToFront()
  await page.getByRole('button', { name: 'Settings' }).click()
  await page.getByRole('button', { name: 'Profile' }).click()
  const dialog = page.getByRole('dialog', { name: 'Profile' })
  await expect(dialog).toBeVisible()
  return dialog
}

test('renaming updates the sidebar for the partner after reload', async ({ browser }) => {
  const { alice, bob, bobName, aliceContext, bobContext } = await twoUsers(browser)
  await startChat(alice, bobName)
  await send(alice, 'Hello Bob')
  await expect(alice.getByRole('button', { name: bobName })).toBeVisible()

  const newName = `Robert${suffix()}`
  const dialog = await openProfile(bob)
  await expect(dialog.getByLabel('Full name')).toHaveValue(bobName)
  await dialog.getByLabel('Full name').fill(newName)
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(dialog).toBeHidden()
  await expect(bob.getByRole('button', { name: 'Settings' })).toBeFocused()

  // The signed-in user was updated in place.
  await expect((await openProfile(bob)).getByLabel('Full name')).toHaveValue(newName)

  await alice.bringToFront()
  await alice.reload()
  await expect(alice.getByRole('button', { name: newName })).toBeVisible()
  await expect(alice.getByRole('button', { name: bobName })).toHaveCount(0)
  await aliceContext.close()
  await bobContext.close()
})

test('profile picture: wrong type is refused locally and a 503 is shown inline', async ({
  page,
}) => {
  await registerUser(page, `Carol${suffix()}`)
  let uploads = 0
  await page.route('**/api/users/me', async (route) => {
    if (route.request().method() !== 'PUT') return route.continue()
    uploads += 1
    await route.fulfill({
      status: 503,
      contentType: 'application/problem+json',
      body: JSON.stringify({
        title: 'Service Unavailable',
        status: 503,
        detail: 'Image uploads are not configured on this server.',
      }),
    })
  })
  const dialog = await openProfile(page)
  const picture = dialog.getByLabel('Profile picture')

  await picture.setInputFiles({
    name: 'notes.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('hi'),
  })
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(dialog.getByText('Choose a JPEG, PNG, WebP or GIF image')).toBeVisible()
  expect(uploads).toBe(0)

  await picture.setInputFiles({ name: 'dot.png', mimeType: 'image/png', buffer: PNG })
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(dialog.getByRole('alert')).toHaveText("Image uploads aren't available right now")
  expect(uploads).toBe(1)

  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  await expect(page.getByRole('button', { name: 'Settings' })).toBeFocused()
})

test('uploading a profile picture shows it as the own avatar', async ({ page }) => {
  test.skip(
    process.env.E2E_IMAGES !== '1',
    'Needs Cloudinary credentials on the backend (set E2E_IMAGES=1)',
  )
  await registerUser(page, `Dana${suffix()}`)
  const dialog = await openProfile(page)
  await dialog
    .getByLabel('Profile picture')
    .setInputFiles({ name: 'dot.png', mimeType: 'image/png', buffer: PNG })
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(dialog).toBeHidden()
  await expect(page.getByTestId('own-avatar').locator('img')).toHaveAttribute('src', /^https:\/\//)
})
