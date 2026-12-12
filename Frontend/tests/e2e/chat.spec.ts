import { randomUUID } from 'node:crypto'
import { expect, test, type Browser, type Page } from '@playwright/test'
import { dbQuery, registerUser } from './helpers'

// 1x1 transparent PNG.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
)

const suffix = () => randomUUID().slice(0, 8)

async function twoUsers(browser: Browser) {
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

async function startChat(page: Page, partnerName: string) {
  await page.getByRole('button', { name: 'New chat' }).click()
  await page.getByRole('searchbox', { name: 'Search users' }).fill(partnerName)
  await page.getByRole('dialog').getByRole('button', { name: partnerName }).click()
  await expect(page.getByRole('heading', { name: partnerName })).toBeVisible()
}

const log = (page: Page) => page.getByRole('log', { name: 'Messages' })

async function send(page: Page, text: string) {
  await page.getByRole('textbox', { name: 'Message' }).fill(text)
  await page.getByRole('button', { name: 'Send', exact: true }).click()
}

test('alice finds bob, messages arrive in real time both ways, history survives reload', async ({
  browser,
}) => {
  const { alice, bob, aliceName, bobName, aliceContext, bobContext } = await twoUsers(browser)
  await startChat(alice, bobName)
  await send(alice, 'Hello Bob')
  await expect(log(alice).getByText('Hello Bob')).toBeVisible()

  await bob.getByRole('button', { name: aliceName }).click()
  await expect(log(bob).getByText('Hello Bob')).toBeVisible()
  await send(bob, 'Hi Alice, Bob here')
  await expect(log(alice).getByText('Hi Alice, Bob here')).toBeVisible()

  await alice.reload()
  await alice.getByRole('button', { name: bobName }).click()
  await expect(log(alice).getByText('Hello Bob')).toBeVisible()
  await expect(log(alice).getByText('Hi Alice, Bob here')).toBeVisible()
  await aliceContext.close()
  await bobContext.close()
})

test('database messages.text holds only envelopes', async ({ browser }) => {
  const { alice, bob, bobName, aliceName, aliceUser, aliceContext, bobContext } =
    await twoUsers(browser)
  await startChat(alice, bobName)
  await send(alice, 'Hello Bob')
  await bob.getByRole('button', { name: aliceName }).click()
  await expect(log(bob).getByText('Hello Bob')).toBeVisible()

  const { rows } = await dbQuery(
    'SELECT text FROM chatapp.messages m JOIN chatapp.users u ON u.id = m.sender_id WHERE u.email = $1',
    [aliceUser.email],
  )
  expect(rows.length).toBeGreaterThan(0)
  for (const r of rows) {
    expect(JSON.parse(r.text).v).toBe(1)
    expect(r.text).not.toContain('Hello Bob')
  }
  await aliceContext.close()
  await bobContext.close()
})

test('online dot appears when the partner connects and clears when they leave', async ({
  browser,
}) => {
  const { alice, bob, bobName, aliceName, bobContext, aliceContext } = await twoUsers(browser)
  await startChat(alice, bobName)
  await send(alice, 'ping')
  await bob.getByRole('button', { name: aliceName }).click()
  await expect(log(bob).getByText('ping')).toBeVisible()

  const status = alice.getByTestId('partner-status')
  await expect(status).toHaveText('online')
  await expect(
    alice.getByRole('button', { name: bobName }).getByRole('img', { name: 'online' }),
  ).toBeVisible()
  await bobContext.close()
  await expect(status).toHaveText('offline')
  await expect(
    alice.getByRole('button', { name: bobName }).getByRole('img', { name: 'online' }),
  ).toHaveCount(0)
  await aliceContext.close()
})

test('sending an image shows the server error inline', async ({ browser }) => {
  const { alice, bobName, aliceContext, bobContext } = await twoUsers(browser)
  // Deterministic whether or not the local backend has image storage configured.
  await alice.route('**/api/messages/*', (route) =>
    route.fulfill({
      status: 503,
      contentType: 'application/problem+json',
      body: JSON.stringify({
        title: 'Service Unavailable',
        status: 503,
        detail: 'Image uploads are not configured on this server.',
      }),
    }),
  )
  await startChat(alice, bobName)
  await alice.locator('input[type=file]').setInputFiles({
    name: 'dot.png',
    mimeType: 'image/png',
    buffer: PNG,
  })
  await alice.getByRole('button', { name: 'Send image' }).click()
  await expect(alice.getByRole('alert')).toHaveText(
    'Image uploads are not configured on this server.',
  )
  await aliceContext.close()
  await bobContext.close()
})

test('image with caption shows the not-encrypted label at both ends', async ({ browser }) => {
  test.skip(
    process.env.E2E_IMAGES !== '1',
    'Needs Cloudinary credentials on the backend (set E2E_IMAGES=1)',
  )
  const { alice, bob, bobName, aliceName, aliceContext, bobContext } = await twoUsers(browser)
  await startChat(alice, bobName)
  await alice.locator('input[type=file]').setInputFiles({
    name: 'dot.png',
    mimeType: 'image/png',
    buffer: PNG,
  })
  await alice.getByRole('textbox', { name: 'Caption' }).fill('A tiny dot')
  await alice.getByRole('button', { name: 'Send image' }).click()
  await expect(log(alice).getByText('Not end-to-end encrypted')).toBeVisible()
  await expect(log(alice).getByText('A tiny dot')).toBeVisible()
  await bob.getByRole('button', { name: aliceName }).click()
  await expect(log(bob).getByText('Not end-to-end encrypted')).toBeVisible()
  await expect(log(bob).getByText('A tiny dot')).toBeVisible()
  await aliceContext.close()
  await bobContext.close()
})

test('emoji near the byte limit: counter counts bytes and send disables past 6000', async ({
  browser,
}) => {
  const { alice, bobName, aliceContext, bobContext } = await twoUsers(browser)
  await startChat(alice, bobName)
  const box = alice.getByRole('textbox', { name: 'Message' })
  const sendButton = alice.getByRole('button', { name: 'Send', exact: true })

  await box.fill('😀'.repeat(100))
  await expect(alice.getByTestId('byte-counter')).toHaveCount(0)
  // 1300 emoji are 1300 UTF-16 pairs but 5200 bytes.
  await box.fill('😀'.repeat(1300))
  await expect(alice.getByTestId('byte-counter')).toHaveText('5200 / 6000 bytes')
  await expect(sendButton).toBeEnabled()
  await box.fill('😀'.repeat(1501))
  await expect(alice.getByTestId('byte-counter')).toHaveText('6004 / 6000 bytes')
  await expect(sendButton).toBeDisabled()
  // Newlines are escaped in the payload, so each counts as 2 bytes.
  await box.fill('\n'.repeat(2600))
  await expect(alice.getByTestId('byte-counter')).toHaveText('5200 / 6000 bytes')
  await aliceContext.close()
  await bobContext.close()
})

test('narrow window shows one pane with a back button', async ({ browser }) => {
  const { alice, bobName, aliceContext, bobContext } = await twoUsers(browser)
  await startChat(alice, bobName)
  await send(alice, 'narrow')
  await expect(log(alice).getByText('narrow')).toBeVisible()
  await expect(alice.getByRole('button', { name: 'Back' })).toBeHidden()

  // Emulate a 390 px page scaled into the real window; never resize the window itself.
  const cdp = await alice.context().newCDPSession(alice)
  const innerHeight = await alice.evaluate(
    () => (globalThis as unknown as { innerHeight: number }).innerHeight,
  )
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 390,
    height: 800,
    deviceScaleFactor: 1,
    mobile: false,
    scale: Math.min(1, innerHeight / 800),
  })
  try {
    await expect(alice.getByRole('button', { name: 'Back' })).toBeVisible()
    await expect(alice.getByRole('heading', { name: 'Chats' })).toBeHidden()
    await alice.getByRole('button', { name: 'Back' }).click()
    await expect(alice.getByRole('heading', { name: 'Chats' })).toBeVisible()
    await expect(alice.getByRole('button', { name: 'Back' })).toBeHidden()
  } finally {
    await cdp.send('Emulation.clearDeviceMetricsOverride')
  }
  await aliceContext.close()
  await bobContext.close()
})
