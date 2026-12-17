import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { defineConfig, type PageScreenshotOptions } from '@playwright/test'

// .env.local holds E2E_DATABASE_URL (a secret: never log it) and the screen size.
if (existsSync('.env.local')) process.loadEnvFile('.env.local')
// Failure page snapshots could include a recovery key.
process.env.PLAYWRIGHT_NO_COPY_PROMPT = '1'

const screenWidth = Number(process.env.SCREEN_WIDTH ?? 1920)
const screenHeight = Number(process.env.SCREEN_HEIGHT ?? 1080)
// 59 % per dimension is about 35 % of the screen area.
const width = Math.round(screenWidth * 0.59)
const height = Math.round(screenHeight * 0.59)
const left = Math.round((screenWidth - width) / 2)
const top = Math.round((screenHeight - height) / 2)
const port = Number(process.env.E2E_PORT ?? 5173)
const baseURL = `http://localhost:${port}`
const runId = randomBytes(16).toString('hex')
// Keep typed and displayed keys out of failure captures.
const screenshot = {
  mode: 'only-on-failure',
  style: '[data-testid="recovery-key"], input { visibility: hidden !important; }',
} satisfies PageScreenshotOptions & { mode: 'only-on-failure' }

export default defineConfig({
  testDir: './tests/e2e',
  // Playwright passes the runner's config metadata to every worker and global teardown.
  metadata: { runId },
  outputDir: join(process.env.E2E_OUTPUT_DIR ?? tmpdir(), `orvyx-${runId}`),
  globalTeardown: './tests/e2e/global-teardown.ts',
  timeout: 60_000,
  expect: { timeout: 10_000 },
  forbidOnly: !!process.env.CI,
  retries: 0,
  workers: 1,
  reporter: [['list']],
  use: {
    baseURL,
    headless: false,
    channel: 'chrome',
    viewport: null,
    trace: 'off',
    screenshot,
    launchOptions: {
      args: [`--window-size=${width},${height}`, `--window-position=${left},${top}`],
    },
  },
  projects: [{ name: 'chrome' }],
  webServer: [
    {
      command: 'dotnet run --launch-profile http --project ../Backend/Orvyx',
      url: 'http://localhost:5248/health/ready',
      reuseExistingServer: true,
      timeout: 180_000,
      env: { RateLimiting__AuthPermitLimit: '1000' },
    },
    {
      command: `npm run dev -- --port ${port}`,
      url: baseURL,
      reuseExistingServer: true,
    },
  ],
})
