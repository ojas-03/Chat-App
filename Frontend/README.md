# ChatApp frontend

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
(API on `http://localhost:5248`). The e2e run starts the backend itself.

### Environment variables

Set in `.env.local` (git-ignored). Never commit real passwords.

| Variable | Purpose |
|---|---|
| `VITE_API_BASE_URL` | Production only: base URL of the API (a trailing `/` is ignored). Leave empty in dev; the Vite proxy forwards `/api` and `/hubs` to `http://localhost:5248`. See the note below before pointing it at another site. |
| `E2E_DATABASE_URL` | Postgres URL of the database **owner** role, e.g. `postgres://<owner>:<password>@localhost:5432/chatapp`. The e2e tests read stored messages from it and teardown deletes the `e2e-%@example.com` users. |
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

`test:e2e` starts the backend (`dotnet run`) and the dev server itself, or reuses them if they are
already up. It opens visible Chrome windows by design (about 35% of the screen, centred, slowed
down so you can watch). Never run it headless. Make sure `E2E_DATABASE_URL` is set, otherwise the
database checks fail and teardown is skipped.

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
- `storage/`: Dexie database per user, device-key sealing of stored records.
- `api/`: HTTP client with single-flight token refresh, auth, endpoint wrappers, DTO types.
- `realtime/`: SignalR hub connection (`chatHub`).
- `chat/`: `chatClient` (one signed-in user's chat), send/receive `pipeline`, history `sync`, one-active-tab `tabLock`.
- `encoding.ts`, `events.ts`, `locks.ts`: small shared helpers.

## Encryption in brief

- Signal-style X3DH session setup and Double Ratchet, built on `@noble/curves`, `@noble/hashes` and WebCrypto.
- The server only relays. Each message's `Message.Text` holds a versioned JSON envelope (v1) with the ciphertext and, for the first messages of a session, the X3DH header.
- Trust on first use: a partner's identity key is pinned when first seen. A change is flagged, and the 60-digit security code can be compared out of band and marked verified.
- Local data (keys, sessions, history) lives in IndexedDB, sealed with a non-extractable AES-GCM device key. The browser stores that key in the same profile, so this protects the raw database files only as far as the browser protects its own key material (in Chromium, copying the whole profile copies the key too).
- Full design: `docs/superpowers/specs/2026-12-12-chat-frontend-design.md`.

## Limits users will notice

- One device per account. Signing in on another browser creates a new identity; the old browser becomes stale and must sign out.
- History lives only on this browser. The server stores ciphertext that a new device cannot decrypt.
- Sign-out wipes local data. Session expiry does not: signing in again on the same browser keeps history.
- Images are not end-to-end encrypted and are labelled as such.
- Messages are capped at 6,000 bytes (UTF-8).
- One active tab at a time. A second tab shows "open in another window" until you take over.
- A contact who moves to a new browser while you are offline is not announced until they next write to you. Until then, what you send them can't be read on their new browser: they see "could not be decrypted" and a prompt to send you a message, which restores encryption for both of you.
