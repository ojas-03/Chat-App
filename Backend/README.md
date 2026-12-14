# Orvyx backend

ASP.NET Core 10 Web API + SignalR, PostgreSQL via EF Core, Cloudinary for images.

## Layout

```
Orvyx/
  Controllers/      HTTP endpoints (thin: bind, validate, call a service)
  Hubs/             SignalR hub, real-time notifier, hub error filter
  Services/         Business logic (auth, users, messages, E2EE keys), token/password/image services
  Repositories/     Data access per aggregate + IUnitOfWork (SaveChanges, transactions)
  Data/             AppDbContext, entity configurations, migrations, timestamp interceptor
  Models/           Entities and request/response DTOs
  Common/           Exceptions, global error handler, cursors, validation limits
  Configuration/    Strongly typed, validated options
  Startup/          Service registration (persistence, auth, rate limiting, CORS)
Orvyx.Tests/      Integration tests (real PostgreSQL, in-memory server, SignalR client)
```

Request flow: controller/hub → service → repository → `AppDbContext`. Services never touch
`DbContext` directly; repositories never call `SaveChanges` (except operations documented as
"executes immediately", which are single atomic SQL statements).

## Local setup

Prerequisites: .NET SDK 10 (pinned in `global.json`), PostgreSQL 14+.

### 1. Database

Two roles: an owner that runs migrations, and a runtime role that can only read/write rows.

```sql
-- as postgres
CREATE ROLE orvyx LOGIN CREATEDB PASSWORD '<owner-password>';
CREATE ROLE orvyx_app LOGIN PASSWORD '<app-password>';
CREATE DATABASE orvyx OWNER orvyx;

-- connected to the orvyx database, as postgres
REVOKE ALL ON DATABASE orvyx FROM PUBLIC;
GRANT CONNECT ON DATABASE orvyx TO orvyx_app;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
SET ROLE orvyx;
CREATE SCHEMA orvyx AUTHORIZATION orvyx;
GRANT USAGE ON SCHEMA orvyx TO orvyx_app;
ALTER DEFAULT PRIVILEGES FOR ROLE orvyx IN SCHEMA orvyx GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO orvyx_app;
ALTER DEFAULT PRIVILEGES FOR ROLE orvyx IN SCHEMA orvyx GRANT USAGE, SELECT ON SEQUENCES TO orvyx_app;
```

### 2. Secrets (never in appsettings)

From `Backend/Orvyx`:

```bash
dotnet user-secrets set "ConnectionStrings:DefaultConnection"   "Host=localhost;Port=5432;Database=orvyx;Username=orvyx_app;Password=<app-password>;Search Path=orvyx"
dotnet user-secrets set "ConnectionStrings:MigrationConnection" "Host=localhost;Port=5432;Database=orvyx;Username=orvyx;Password=<owner-password>;Search Path=orvyx"
dotnet user-secrets set "Jwt:SecretKey" "<random string, at least 32 characters>"
# Optional locally (uploads return 503 without them); required outside Development:
dotnet user-secrets set "Cloudinary:CloudName" "..."
dotnet user-secrets set "Cloudinary:ApiKey" "..."
dotnet user-secrets set "Cloudinary:ApiSecret" "..."
```

In other environments use environment variables, e.g. `ConnectionStrings__DefaultConnection`,
`Jwt__SecretKey`, `Cors__AllowedOrigins__0`. The app refuses to start if the connection string or
JWT secret is missing or the secret is shorter than 32 characters.

### 3. Migrate and run

```bash
cd Backend
dotnet tool restore                        # installs dotnet-ef (local tool)
cd Orvyx
dotnet ef database update                  # runs as the owner role (MigrationConnection)
dotnet run --launch-profile https          # https://localhost:7062, http://localhost:5248
```

Add a migration after changing entities: `dotnet ef migrations add <Name> -o Data/Migrations`.

### 4. Tests

```bash
cd Backend
dotnet test --project Orvyx.Tests/Orvyx.Tests.csproj
```

The tests create and migrate a separate `orvyx_test` database using `MigrationConnection` (or
`OrvyxTests:ConnectionString` if set), so they never touch your dev data.

## API

All errors are RFC 7807 ProblemDetails. List endpoints are cursor-paged: pass `nextCursor` back as
`cursor`; `null` means no more pages. A Postman collection is in `Orvyx_v1.postman_collection.json`.

| Method | Path | Auth | Notes |
|---|---|---|---|
| POST | `/api/auth/register` | – | JSON `{email, fullName, password}` → 201 `AuthResponse` |
| POST | `/api/auth/login` | – | JSON `{email, password}` → `AuthResponse` |
| POST | `/api/auth/refresh` | refresh cookie | Rotates the refresh token, returns a new access token |
| POST | `/api/auth/logout` | refresh cookie | Revokes the refresh token, clears cookies → 204 |
| GET | `/api/users/me` | ✓ | Own profile (includes email) |
| PUT | `/api/users/me` | ✓ | multipart `fullName` and/or `profilePic` |
| GET | `/api/users/search?q=&limit=` | ✓ | Name contains / exact email; min 2 chars |
| GET | `/api/users/{id}` | ✓ | Public summary (no email) |
| GET | `/api/conversations?cursor=&limit=` | ✓ | Chat partners, most recent first (sidebar) |
| GET | `/api/messages/{userId}?cursor=&limit=` | ✓ | Conversation history, newest first |
| POST | `/api/messages/images` | ✓ | multipart `image` → 201 `{url}`; stored in `messages/{callerId}`, 503 if Cloudinary is not configured |
| POST | `/api/messages/{receiverId}` | ✓ | multipart `text` and/or `imageUrl` (a URL from the upload endpoint) → 201. `text` must be a v2 envelope addressed to the recipient's current identity: 400 if not an envelope, 409 `recipient-keys-changed` if stale or no bundle. An image-only message is not gated |
| POST | `/api/keys/bundle` | ✓ | Upload identity key, signed prekey, ≤100 one-time prekeys → 204 |
| GET | `/api/keys/bundle/{userId}` | ✓ | Fetch bundle; atomically consumes one one-time prekey |
| GET | `/api/keys/prekey-count` | ✓ | Remaining one-time prekeys for the caller |
| DELETE | `/api/keys/bundle?fingerprint={fp}` | ✓ | Retire the caller's bundle and one-time prekeys if its identity fingerprint matches → 204 always (400 without `fingerprint`) |
| POST | `/api/messages/resend-requests` | ✓ | `{messageIds}` (1-100, all received by the caller, else 400) → 204; ids already requested are ignored. 409 `too-many-resend-requests` above 500 open requests. Pushes `ResendRequested()` to the senders
| GET | `/api/messages/resend-requests` | ✓ | `{toFulfil: [{messageId, requesterId}], unavailable: [messageId]}`: requests to answer as sender, and the caller's requests marked unavailable or older than 30 days
| POST | `/api/messages/resend-requests/{messageId}/unavailable` | ✓ | Sender cannot resend it → 204 (404 unless the caller is the sender)
| DELETE | `/api/messages/resend-requests/{messageId}` | ✓ | Sender (fulfilled) or requester (no longer needed) → 204; 404 for anyone else
| GET | `/api/backup` | ✓ | `{keyCheck, recordCount}` of the caller's encrypted history backup, or 404 |
| PUT | `/api/backup` | ✓ | `{keyCheck}` (16 bytes, base64url) → 204; creates the backup, or replaces its key check and deletes every record in one transaction |
| DELETE | `/api/backup` | ✓ | Deletes the backup and its records → 204 |
| POST | `/api/backup/records` | ✓ | `{records: [base64url]}` (1-100, each 28 B-16 KiB decoded: IV + AES-GCM ciphertext) → 204; 404 without a backup; 400 for invalid base64url or sizes |
| GET | `/api/backup/records?after={id}&limit={1-500}` | ✓ | `{items: [{id, ciphertext}], nextAfter}` ascending by id; pass `nextAfter` as `after` until it is null (limit defaults to 500) |
| GET | `/health/live`, `/health/ready` | – | Liveness / database readiness |

### Authentication

- **Access token**: JWT (HS256, 15 min). Sent as `Authorization: Bearer …` by native clients, or
  read from the httpOnly `orvyx_access_token` cookie by browsers. The header wins if both are sent.
- **Refresh token**: random 512-bit value, stored hashed, 14 days, httpOnly cookie
  `orvyx_refresh_token` scoped to `/api/auth`. Rotated on every refresh; reusing a rotated token
  revokes the whole session (theft detection).
- **Keep me signed in**: register and login take an optional `rememberMe` (default `true`). When
  `false`, both cookies are browser-session cookies (no `Expires`) and the refresh token lives 12 hours
  (`Jwt:SessionRefreshTokenLifetime`) instead of 14 days. The choice is kept across refreshes.
- Cookies are `Secure` and `SameSite=Strict` (configurable via `AuthCookies:SameSite`), and CORS only
  allows `Cors:AllowedOrigins` (Development: `http://localhost:5173`, `http://localhost:3000`).

### Real time: `/hubs/chat` (SignalR)

Connect with the access token (`accessTokenFactory`; it is sent as `access_token` in the query
string for WebSockets).

| Direction | Name | Payload |
|---|---|---|
| client → server | `SendMessage(receiverId, text, imageUrl)` | Returns the stored `MessageResponse`. `text` follows the same v2 rules as REST; upload images first via `POST /api/messages/images`. |
| client → server | `GetOnlineUsers(userIds[])` | Returns which of them are online (chat partners only, ≤ 200) |
| server → client | `ReceiveMessage(message)` | To receiver and all of the sender's devices |
| server → client | `UserOnline(userId)` / `UserOffline(userId)` | To chat partners only |
| server → client | `IdentityKeyChanged(userId)` | A partner published a new identity key |
| server → client | `BundlePublished(userId)` | A partner published a key bundle (new, or after retiring the old one) |
| server → client | `ResendRequested()` | A partner asked you to resend messages; fetch `GET /api/messages/resend-requests`

### Rate limits (per window, default 1 minute)

Auth endpoints: 10 per IP. Prekey fetch: 30 per user. Resend requests: 600 per user, backup: 600 per user (separate budgets, exempt from the global limit). Everything else: 300 per user (or IP).
Exceeding returns 429 with `Retry-After`. Configure under `RateLimiting`.

## Known limits before multi-instance deployment

- Presence is in memory, and SignalR has no backplane: run a single instance until both move to Redis.
- Rate limiting keys on the client IP, so behind a reverse proxy configure forwarded headers first.
- Chat images are public Cloudinary URLs; switch to authenticated delivery if images must be private.
- Messages are stored as sent. End-to-end encryption needs to happen in the clients (the server only
  distributes public keys).
