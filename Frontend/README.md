# Orvyx frontend

WhatsApp-style end-to-end encrypted web chat client. Vue 3.5, TypeScript, Pinia, Tailwind 4, Vite.
Unit tests with Vitest, end-to-end tests with Playwright.

## Setup

Prerequisites: Node 22 (`^22.18.0 || >=24.12.0`) and a running backend.

```bash
cd Frontend
npm ci
cp .env.example .env.local   # then edit it, see below
```

The backend must be running for `npm run dev`: see [`../Backend/README.md`](../Backend/README.md)
(API on `http://localhost:5248`). Playwright reuses an existing backend or starts one if needed.

### Environment variables

Set in `.env.local` (git-ignored). Never commit real passwords.

| Variable | Purpose |
|---|---|
| `VITE_API_BASE_URL` | Production only: base URL of the API (a trailing `/` is ignored). Leave empty in dev; the Vite proxy forwards `/api` and `/hubs` to `http://localhost:5248`. See the note below before pointing it at another site. |
| `E2E_DATABASE_URL` | PostgreSQL connection URL for the same isolated local database the e2e backend uses. Tests read stored envelopes; teardown deletes only synthetic users whose addresses match this run's random ID and test email format. |
| `SCREEN_WIDTH`, `SCREEN_HEIGHT` | Your screen size in pixels (default 1920x1080). Playwright sizes and centres the browser window from it. |
| `E2E_IMAGES=1` | Enables the image-upload e2e tests. They need Cloudinary credentials configured in the backend; without them uploads return 503 and the tests are skipped. |

An API on another origin must still be **same-site** with the app (for example `app.example.com`
and `api.example.com`). The refresh cookie is `SameSite=Strict`, so a cross-site API never
receives it and every reload signs the user out. The backend must also allow the app's origin in
CORS with credentials, for both `/api` and the SignalR hub at `/hubs`. The simplest setup serves
the app and the API from one origin behind a reverse proxy, as the dev server does.

## Scripts

Run from `Frontend/`.

| Command | What it does |
|---|---|
| `npm run dev` | Dev server at `http://localhost:5173`, proxying `/api` and `/hubs` to the backend. |
| `npm run build` | Type-check, then production build into `dist/`. |
| `npm run type-check` | `vue-tsc --build`. |
| `npm run lint` | oxlint and ESLint, both with `--fix`. |
| `npm run test:unit` | Vitest (watch mode in a terminal; add `-- --run` for a single run). |
| `npm run test:e2e` | Playwright against the real backend and database. |

`test:e2e` starts or reuses the backend and dev server. If starting the backend yourself, apply
the database migrations first and raise the auth rate limit for the test process only. Playwright
cannot apply its test override to an already running server. Set `E2E_DATABASE_URL` or database
checks fail and teardown is skipped. Interrupted runs can leave users behind; later runs never
delete them.

Use `npx playwright test tests/e2e/history.spec.ts` for just the history and delivery cases.
Set `E2E_PORT` to a free local port if another app is using 5173. `E2E_OUTPUT_DIR` selects a
parent directory for temporary test output (defaults to the system temp folder). Tests use installed Chrome,
visible and centred at about 35% of the screen. Never run headless or enable tracing: the backup
and restore dialogs display recovery keys.

## History and delivery

- **Encrypted backup:** choose **Turn on backup** after signing in or go to **Settings → Backup**.
  Save the recovery key and confirm its last group. The browser encrypts existing history and
  new sent, received and waiting messages, including captions and image links. The server never
  receives the key. Identity keys and ratchet sessions are not backed up.
- **Restore:** after signing in on a fresh browser, enter the recovery key or skip and merge
  history later from **Settings → Backup → Restore history**. Reloading the prompt does not
  skip it. Lost keys cannot be recovered.
  **Reset backup** replaces the server copy with history still on this browser under a new key.
  **Turn off** deletes the server backup.
- **Waiting delivery:** signing out retires the browser's keys when online. Text and captions
  addressed to missing or replaced keys wait on the sender's browser. It retries when the
  recipient publishes keys, on sync, or when the sender taps the waiting bubble. While connected,
  the sender also retries with backoff, including for a first chat with no previous messages.
- **Resend recovery:** after restore or skip, a fresh browser syncs full history. For unreadable
  incoming messages it asks the original sender to resend, then fills the placeholder in place.
  If the sender no longer has a copy or the request expires after 30 days, the message may be
  lost. Without a backup, your own earlier-session text cannot be recovered from a contact.

See the [backend API](../Backend/README.md#api) for `/api/backup` and `/api/backup/records`,
`/api/messages/resend-requests`, key retirement (`DELETE /api/keys/bundle`) and separate image
uploads (`POST /api/messages/images`). The [chat hub](../Backend/README.md#real-time-hubschat-signalr)
announces new bundles and resend requests.

## Architecture

```
src/
  core/   Framework-free TypeScript: protocol, storage, network
  app/    Vue: Pinia stores, views, components, router
tests/e2e/  Playwright specs and helpers
```

Rule: **`core` must not import Vue, Pinia or the router.** `app` calls into `core`, never the other
way round. This keeps the crypto and chat logic unit-testable and reusable outside the web UI.

Core modules:

- `crypto/`: primitives, X3DH, Double Ratchet, envelope format, session manager, key manager, security code.
- `backup/`: recovery key generation and derivation, padded AES-GCM records, outbox uploads and restore.
- `storage/`: Dexie database per user, device-key sealing, backup outbox and resend queue.
- `api/`: HTTP client with single-flight token refresh, auth, endpoint wrappers, DTO types.
- `realtime/`: SignalR hub connection (`chatHub`).
- `chat/`: `chatClient` (one signed-in user's chat), send/receive `pipeline`, history `sync`, resend coordinator, one-active-tab `tabLock`.
- `encoding.ts`, `events.ts`, `locks.ts`: small shared helpers.

## Encryption in brief

- Signal-style X3DH session setup and Double Ratchet, built on `@noble/curves`, `@noble/hashes` and WebCrypto.
- Text and captions use v2 JSON envelopes. The browser pads the payload in 256-byte blocks before encryption. The server checks the clear recipient fingerprint against the current key bundle before storing the envelope. Older v1 envelopes remain readable with the original session keys.
- Trust on first use: a partner's identity key is pinned when first seen. A change is flagged, and the 60-digit security code can be compared out of band and marked verified.
- Local data (keys, sessions, history) lives in IndexedDB, sealed with a non-extractable AES-GCM device key. The browser stores that key in the same profile, so this protects the raw database files only as far as the browser protects its own key material (in Chromium, copying the whole profile copies the key too).

## Limits users will notice

- One device per account. Signing in on another browser creates a new identity; the old browser becomes stale and must sign out.
- Sign-out wipes local data. With backup enabled, the browser tries to finish uploads first. If it cannot, **Cancel** keeps the session and pending history; forcing sign-out can lose unsynced messages. Session expiry alone does not wipe local data.
- Images are not end-to-end encrypted and are labelled as such. Backups include links, not image files.
- Messages are capped at 6,000 bytes (UTF-8).
- One active tab at a time. A second tab shows "open in another window" until you take over.
