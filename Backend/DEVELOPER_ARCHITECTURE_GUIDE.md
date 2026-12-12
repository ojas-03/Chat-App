# ChatApp Backend — Developer Architecture & Implementation Guide

This document provides a developer-level, end-to-end breakdown of the ChatApp .NET 9 Web API backend. It covers the architectural patterns, database relational design, service abstractions, controllers, SignalR real-time messaging pipeline, End-to-End Encryption (E2EE) key relay, and step-by-step simulations of every core execution flow.

---

## Table of Contents
1. [Architectural Overview & Design Philosophy](#1-architectural-overview--design-philosophy)
2. [Database Schema Deep Dive (PostgreSQL)](#2-database-schema-deep-dive-postgresql)
3. [Domain Models & Entities vs DTOs](#3-domain-models--entities-vs-dtos)
4. [Service Layer Architecture & Core Logic](#4-service-layer-architecture--core-logic)
5. [Controllers & API Surface Reference](#5-controllers--api-surface-reference)
6. [Real-Time SignalR Hub Architecture](#6-real-time-signalr-hub-architecture)
7. [End-to-End Execution Trace Simulations](#7-end-to-end-execution-trace-simulations)
   - [Simulation 1: User Registration](#simulation-1-user-registration)
   - [Simulation 2: User Login & Session Validation](#simulation-2-user-login--session-validation)
   - [Simulation 3: Live Online/Offline Presence Tracking](#simulation-3-live-onlineoffline-presence-tracking)
   - [Simulation 4: E2EE Key Exchange (X3DH Protocol)](#simulation-4-e2ee-key-exchange-x3dh-protocol)
   - [Simulation 5: Sending & Delivering an Encrypted Message](#simulation-5-sending--delivering-an-encrypted-message)
   - [Simulation 6: Profile Picture Upload & Cloudinary Pipeline](#simulation-6-profile-picture-upload--cloudinary-pipeline)
8. [Security, Performance & Configuration Details](#8-security-performance--configuration-details)

---

## 1. Architectural Overview & Design Philosophy

The ChatApp backend is built on **ASP.NET Core 9 (C# 13)** and **PostgreSQL (via Npgsql and Entity Framework Core)**. It implements four foundational principles:

```mermaid
flowchart TD
    subgraph ClientLayer["Clients"]
        Web["Vue 3 Web App"]
        Mobile["Mobile Apps (Flutter / React Native)"]
    end

    subgraph Gateway["ASP.NET Core Pipeline"]
        CORS["CORS Middleware"]
        AuthMid["Hybrid JWT Authenticator (Cookie / Header / Query)"]
        Kestrel["Kestrel Web Server (50MB RAM Buffer)"]
    end

    subgraph BusinessLayer["Application & Domain Services"]
        AuthSvc["AuthService"]
        MsgSvc["MessageService"]
        KeySvc["KeyService (E2EE Directory)"]
        PresenceSvc["InMemoryPresenceTracker"]
        CloudSvc["CloudinaryService"]
        Hub["ChatHub (SignalR WebSockets)"]
    end

    subgraph DataLayer["Persistence & External"]
        EF["AppDbContext (chatapp schema)"]
        PG[("PostgreSQL Database")]
        CDN["Cloudinary Media CDN"]
    end

    Web & Mobile --> CORS --> AuthMid --> Kestrel
    Kestrel --> AuthSvc & MsgSvc & KeySvc & Hub & CloudSvc
    Hub --> PresenceSvc
    AuthSvc & MsgSvc & KeySvc --> EF --> PG
    CloudSvc --> CDN
```

### Core Design Decisions:
1. **Zero-Knowledge E2EE Relay**: The server is mathematically blind to message content. It never holds private cryptographic keys, never decrypts ciphertexts, and acts purely as an opaque ciphertext router and public prekey directory (modeled after the Signal Protocol and WhatsApp standard).
2. **Hybrid Authentication Engine**: 
   - Web browsers use secure `httpOnly`, `SameSite=None` cookies to mitigate XSS vulnerabilities.
   - Mobile and cross-origin clients use standard `Authorization: Bearer <token>` headers.
   - Real-time WebSocket clients pass tokens in the query string (`?access_token=...`) during the initial HTTP upgrade handshake.
3. **Decoupled Real-Time Pipeline**: Real-time status changes and message broadcasts run through ASP.NET Core SignalR. Chat and presence work over WebSockets, with automatic fallback to Long Polling if WebSockets are blocked.
4. **Memory-Buffered Multipart File Streaming**: File uploads buffer up to 50MB directly in RAM, avoiding temp file disk-writes that often fail on Windows environments due to local permission locks.

---

## 2. Database Schema Deep Dive (PostgreSQL)

All database entities reside within a dedicated PostgreSQL schema called `chatapp`.

```mermaid
erDiagram
    users ||--o{ messages : "sends (sender_id)"
    users ||--o{ messages : "receives (receiver_id)"
    users ||--o| prekey_bundles : "owns (1-to-1)"
    users ||--o{ device_tokens : "registers"
    users ||--o{ call_sessions : "initiates"
    users ||--o{ call_participants : "participates"
    prekey_bundles ||--o{ one_time_prekeys : "contains"
    call_sessions ||--o{ call_participants : "includes"

    users {
        uuid id PK
        varchar email UK
        varchar full_name
        varchar password_hash
        text profile_pic
        timestamptz created_at
        timestamptz updated_at
    }

    messages {
        uuid id PK
        uuid sender_id FK
        uuid receiver_id FK
        text text
        text image_url
        timestamptz created_at
        timestamptz updated_at
    }

    prekey_bundles {
        uuid id PK
        uuid user_id FK, UK
        text identity_public_key
        text signed_prekey
        text signed_prekey_signature
        int signed_prekey_id
        timestamptz created_at
    }

    one_time_prekeys {
        uuid id PK
        uuid bundle_id FK
        int key_id
        text public_key
        boolean is_consumed
        timestamptz consumed_at
    }

    device_tokens {
        uuid id PK
        uuid user_id FK
        text token
        varchar platform
        timestamptz last_active
    }

    call_sessions {
        uuid id PK
        uuid caller_id FK
        varchar call_type
        varchar status
        timestamptz started_at
        timestamptz ended_at
    }

    call_participants {
        uuid id PK
        uuid call_id FK
        uuid user_id FK
        varchar response_status
        timestamptz joined_at
    }
```

### Table Breakdown & Rationale

#### 1. `chatapp.users`
* **Purpose**: Primary identity record.
* **Fields**:
  * `id` (`UUID`): Primary key, generated via `gen_random_uuid()`. Prevents sequential ID enumeration attacks.
  * `email` (`VARCHAR(255)`): Unique user login identifier. Indexed for $O(1)$ lookups during authentication.
  * `full_name` (`VARCHAR(150)`): Display name across the application.
  * `password_hash` (`VARCHAR(255)`): Stores the salted BCrypt password hash. Raw passwords are never persisted.
  * `profile_pic` (`TEXT`): Direct HTTPS CDN URL pointing to Cloudinary.
  * `created_at` / `updated_at` (`TIMESTAMPTZ`): Auditing timestamps updated via PostgreSQL trigger `trigger_users_updated_at`.

#### 2. `chatapp.messages`
* **Purpose**: Stores the chronological message history between users.
* **Fields**:
  * `sender_id` / `receiver_id` (`UUID`): Foreign keys referencing `users(id)` with `ON DELETE CASCADE`.
  * `text` (`TEXT`): **Stores ciphertext in Base64 encoding.** In plaintext mode, it stores the raw string; in E2EE mode, this is an opaque encrypted envelope.
  * `image_url` (`TEXT`): Cloudinary CDN URL of the media attachment (or encrypted media blob).
* **Indexing Strategy**:
  ```sql
  CREATE INDEX idx_messages_sender_receiver ON chatapp.messages (sender_id, receiver_id, created_at DESC);
  CREATE INDEX idx_messages_receiver_sender ON chatapp.messages (receiver_id, sender_id, created_at DESC);
  ```
  *Why two composite indexes?* Chat conversations require querying `WHERE (sender_id = A AND receiver_id = B) OR (sender_id = B AND receiver_id = A) ORDER BY created_at`. Without bidirectional composite indexes, message history pagination would trigger full table scans.

#### 3. `chatapp.prekey_bundles` & `chatapp.one_time_prekeys` (E2EE Directory)
* **Purpose**: Implements the server-side directory for the Extended Triple Diffie-Hellman (X3DH) key agreement protocol.
* **Fields (`prekey_bundles`)**:
  * `identity_public_key` (`TEXT`): User's long-term Curve25519 identity key.
  * `signed_prekey` (`TEXT`): Semi-static Curve25519 prekey, periodically rotated by the client.
  * `signed_prekey_signature` (`TEXT`): Cryptographic signature proving the signed prekey was signed by the identity private key.
  * `signed_prekey_id` (`INT`): Identifier of the signed prekey.
  * `user_id` has a `UNIQUE` constraint ensuring 1 bundle per user.
* **Fields (`one_time_prekeys`)**:
  * `bundle_id` (`UUID`): References `prekey_bundles(id)`.
  * `public_key` (`TEXT`): A single-use public key from Bob's pre-generated pool.
  * `is_consumed` (`BOOLEAN`): Flag set to `TRUE` once an initiator (Alice) fetches it.
  * `consumed_at` (`TIMESTAMPTZ`): When the key was consumed.
  * **Filtered Index**:
    ```sql
    CREATE INDEX idx_otp_unconsumed ON chatapp.one_time_prekeys (bundle_id, is_consumed) WHERE NOT is_consumed;
    ```
    Allows $O(1)$ retrieval of the next available unconsumed key without scanning already consumed keys.

#### 4. `chatapp.device_tokens` (Phase 2 Push Notification Extensibility)
* **Purpose**: Stores Apple APNs and Google Firebase (FCM) tokens for wake-up notifications when clients have no active WebSocket connections.

#### 5. `chatapp.call_sessions` & `chatapp.call_participants` (Phase 3 WebRTC Extensibility)
* **Purpose**: Persists 1-on-1 and group audio/video call states (ringing, accepted, declined, ended) alongside durations for calling history.

---

## 3. Domain Models & Entities vs DTOs

The architecture strictly separates **Entities** (Database Persistence) from **Data Transfer Objects (DTOs)** (Network Transport Contracts).

```
Models/
├── Entities/
│   ├── User.cs                 # Maps to chatapp.users
│   ├── Message.cs              # Maps to chatapp.messages
│   ├── PrekeyBundle.cs         # Maps to chatapp.prekey_bundles
│   ├── OneTimePrekey.cs        # Maps to chatapp.one_time_prekeys
│   ├── DeviceToken.cs          # Maps to chatapp.device_tokens
│   ├── CallSession.cs          # Maps to chatapp.call_sessions
│   └── CallParticipant.cs      # Maps to chatapp.call_participants
└── DTOs/
    ├── AuthDtos.cs             # RegisterRequest, LoginRequest, AuthResponse...
    ├── MessageDtos.cs          # SendMessageRequest, MessageResponse...
    ├── UserDtos.cs             # UserProfileResponse...
    └── KeyDtos.cs              # UploadPrekeyBundleRequest, PrekeyBundleResponse...
```

### Why this separation matters:
1. **Prevents Over-Posting Vulnerabilities**: Attackers cannot submit JSON fields modifying internal columns like `PasswordHash`, `CreatedAt`, or `IsConsumed`.
2. **Hides Sensitive State**: `PasswordHash` is never exposed over the wire; `AuthResponse` only emits `Id`, `Email`, `FullName`, `ProfilePic`, and `Token`.
3. **Decouples Database Schema from API Consumers**: Database column renames or schema alterations do not break frontend API contracts.

---

## 4. Service Layer Architecture & Core Logic

All business rules live in dedicated services registered with dependency injection in `Program.cs`.

```
Services/
├── Interfaces/
│   ├── IAuthService.cs
│   ├── IMessageService.cs
│   ├── IKeyService.cs
│   ├── IPresenceTracker.cs
│   ├── IJwtTokenService.cs
│   └── ICloudinaryService.cs
├── AuthService.cs
├── MessageService.cs
├── KeyService.cs
├── InMemoryPresenceTracker.cs
├── JwtTokenService.cs
└── CloudinaryService.cs
```

### Detailed Component Logic:

#### 1. `JwtTokenService` (`IJwtTokenService`)
* **Lifespan**: Scoped
* **Logic**: Constructs a JSON Web Token using HMAC-SHA256 (`SecurityAlgorithms.HmacSha256`).
* **Claims**:
  * `ClaimTypes.NameIdentifier`: Contains `User.Id` (string representation of the GUID).
  * `ClaimTypes.Email`: Contains `User.Email`.
  * `ClaimTypes.Name`: Contains `User.FullName`.
* **Expiry**: 7 days from generation (`DateTime.UtcNow.AddDays(7)`).

#### 2. `AuthService` (`IAuthService`)
* **Lifespan**: Scoped (injected with `AppDbContext` and `IJwtTokenService`).
* **Registration**:
  1. Checks if `email` already exists in `_context.Users`. If yes, throws `InvalidOperationException`.
  2. Uses `BCrypt.Net.BCrypt.HashPassword(password)` (salt rounds = 11 default) to create the cryptographic hash.
  3. Persists the entity and returns an `AuthResponse` containing a fresh JWT token.
* **Login**:
  1. Retrieves user by email.
  2. Verifies raw input password against `user.PasswordHash` using `BCrypt.Net.BCrypt.Verify(...)`.
  3. Returns `AuthResponse` with fresh JWT.

#### 3. `MessageService` (`IMessageService`)
* **Lifespan**: Scoped
* **SendMessage**: Writes a new `Message` entity with `senderId`, `receiverId`, `text` (ciphertext), and `imageUrl`.
* **GetMessages**: Fetches all bidirectional messages between two users:
  ```csharp
  _context.Messages
      .Where(m => (m.SenderId == u1 && m.ReceiverId == u2) || 
                  (m.SenderId == u2 && m.ReceiverId == u1))
      .OrderBy(m => m.CreatedAt)
  ```
* **GetUsersForSidebar**: Returns all users except the currently requesting user (`u.Id != currentUserId`).

#### 4. `KeyService` (`IKeyService`)
* **Lifespan**: Scoped
* **UploadBundleAsync**: Upserts a user's prekey bundle. If a bundle already exists for that user ID, it updates the signed prekey and identity key, and appends new one-time prekeys to the pool.
* **FetchBundleAsync (Atomic Key Consumption)**:
  1. Retrieves the target user's `PrekeyBundle`.
  2. Finds the **first unconsumed** `OneTimePrekey` (`!o.IsConsumed`).
  3. Atomically sets `is_consumed = true` and `consumed_at = DateTime.UtcNow`, then calls `SaveChangesAsync()`.
  4. Returns the bundle with that 1 OTP key. If no OTP keys remain in Bob's pool, returns the bundle with `OneTimePrekey = null` (X3DH falls back to 3-way Diffie-Hellman).
* **GetPrekeyCountAsync**: Returns the count of remaining unconsumed OTP keys so clients know when to replenish.

#### 5. `InMemoryPresenceTracker` (`IPresenceTracker`)
* **Lifespan**: **Singleton** (must outlive individual HTTP requests to maintain memory state).
* **Thread-Safety**: Uses `ConcurrentDictionary<Guid, HashSet<string>>` synchronized with a monitor lock object (`object _lock`).
* **Multi-Device Support**: A user can be logged in simultaneously on a desktop browser and a mobile app. The tracker maps:
  $$\text{UserId} \to \{\text{ConnectionId}_1, \text{ConnectionId}_2, \dots\}$$
* **State Transition Logic**:
  * `TrackConnectionAsync(userId, connId)`: If this is the user's **first active connection**, returns `true` (status changed from Offline $\to$ Online).
  * `UntrackConnectionAsync(userId, connId)`: Removes `connId`. If the remaining set of connections is empty, removes the user from the dictionary and returns `true` (status changed from Online $\to$ Offline).

#### 6. `CloudinaryService` (`ICloudinaryService`)
* **Lifespan**: Scoped
* **Implementation**: Wraps `CloudinaryDotNet.Cloudinary`.
* **Logic**: Reads the file stream directly from `IFormFile.OpenReadStream()` and streams it directly to Cloudinary folder `"chatapp"`. Applies automatic format (`f_auto`) and quality (`q_auto`) optimizations. Returns the secure HTTPS URL.

---

## 5. Controllers & API Surface Reference

All controllers reside in the `Controllers/` folder and inherit from `ControllerBase`.

| Controller | Method | Route | Auth | Description |
|---|---|---|---|---|
| **AuthController** | `POST` | `/api/auth/register` | ❌ Public | Creates account, hashes password, returns JWT & sets cookie |
| | `POST` | `/api/auth/login` | ❌ Public | Authenticates credentials, returns JWT & sets cookie |
| | `POST` | `/api/auth/logout` | 🔒 Required | Deletes the `jwt` httpOnly cookie |
| | `GET` | `/api/auth/check` | 🔒 Required | Returns current authenticated user's profile |
| | `GET` | `/api/auth/profile` | 🔒 Required | Same as check; retrieves profile |
| | `PUT` | `/api/auth/update-profile` | 🔒 Required | Updates full name & uploads profile pic to Cloudinary |
| **MessagesController** | `GET` | `/api/messages/users` | 🔒 Required | Returns all registered users for contact sidebar |
| | `GET` | `/api/messages/{userId}` | 🔒 Required | Returns bidirectional chat history with `userId` |
| | `POST` | `/api/messages/send/{receiverId}` | 🔒 Required | Sends message (ciphertext + optional Cloudinary image) |
| **KeysController** | `POST` | `/api/keys/upload-bundle` | 🔒 Required | Uploads identity key, signed prekey, and 100+ OTPs |
| | `GET` | `/api/keys/bundle/{userId}` | 🔒 Required | Fetches bundle & atomically consumes 1 OTP |
| | `GET` | `/api/keys/prekey-count` | 🔒 Required | Returns remaining unconsumed OTP count |

---

## 6. Real-Time SignalR Hub Architecture

The real-time layer is implemented in [`Hubs/ChatHub.cs`](file:///c:/Users/ojasg/Documents/Projects/Chat-App-.Net/Backend/ChatApp/Hubs/ChatHub.cs) typed to the [`Hubs/IChatClient.cs`](file:///c:/Users/ojasg/Documents/Projects/Chat-App-.Net/Backend/ChatApp/Hubs/IChatClient.cs) interface.

### WebSocket Authentication Handshake
Browsers cannot attach custom headers (like `Authorization: Bearer`) to native WebSocket connection requests. SignalR passes the token in the query string:
```text
GET /hubs/chat?access_token=eyJhbGciOi... HTTP/1.1
Upgrade: websocket
Connection: Upgrade
```
In `Program.cs`, the JWT handler intercepts this:
```csharp
options.Events = new JwtBearerEvents
{
    OnMessageReceived = context =>
    {
        var accessToken = context.Request.Query["access_token"];
        if (!string.IsNullOrEmpty(accessToken) && 
            context.HttpContext.Request.Path.StartsWithSegments("/hubs"))
        {
            context.Token = accessToken;
        }
        else if (context.Request.Cookies.TryGetValue("jwt", out var cookieToken))
        {
            context.Token = cookieToken;
        }
        return Task.CompletedTask;
    }
};
```

### Hub Methods & Events:

```mermaid
sequenceDiagram
    autonumber
    actor Alice as Alice
    participant Hub as ChatHub (/hubs/chat)
    participant Tracker as InMemoryPresenceTracker
    participant DB as PostgreSQL
    actor Bob as Bob

    Note over Alice, Hub: 1. Connection & Presence
    Alice->>Hub: WebSocket Connect with access_token
    Hub->>Tracker: TrackConnectionAsync(AliceId, ConnectionId_1)
    Tracker-->>Hub: isNewlyOnline = true
    Hub->>Alice: Send UpdateOnlineUsers([AliceId, BobId])
    Hub->>Bob: Broadcast UpdateOnlineUsers([AliceId, BobId])

    Note over Alice, Bob: 2. Real-Time Message Exchange
    Alice->>Hub: Invoke SendMessage(receiverId: BobId, text: ciphertext, imageUrl: null)
    Hub->>DB: INSERT INTO chatapp.messages (sender_id, receiver_id, text)
    Hub->>Tracker: GetConnectionsForUserAsync(BobId)
    Tracker-->>Hub: returns [Conn_Bob_1, Conn_Bob_2]
    Hub->>Bob: SendAsync("ReceiveMessage", messageDto) to Conn_Bob_1 & Conn_Bob_2
    Hub->>Alice: Echo ReceiveMessage to Alice's other tabs

    Note over Bob, Hub: 3. Disconnection
    Bob->>Hub: Closes tab / WebSocket disconnects
    Hub->>Tracker: UntrackConnectionAsync(BobId, Conn_Bob_1)
    Tracker-->>Hub: isNowOffline = true (no remaining connections)
    Hub->>Alice: Broadcast UpdateOnlineUsers([AliceId])
```

---

## 7. End-to-End Execution Trace Simulations

### Simulation 1: User Registration
**Trigger**: A client issues `POST /api/auth/register` with `{ "email": "alice@example.com", "fullName": "Alice Smith", "password": "Password123!" }`.

1. **Routing**: Kestrel routes the request to `AuthController.Register`.
2. **Controller Action**: `AuthController` invokes `_authService.RegisterAsync(request)`.
3. **Database Query (Duplicate Check)**:
   ```sql
   SELECT u.id, u.email, u.full_name, u.password_hash, u.profile_pic, u.created_at, u.updated_at
   FROM chatapp.users AS u
   WHERE u.email = 'alice@example.com'
   LIMIT 1;
   ```
4. **Password Hashing**: BCrypt generates a unique salt and hashes the plaintext password:
   $$\text{Hash} = \text{BCrypt}("Password123!", \text{salt})$$
5. **Database Insert**:
   ```sql
   INSERT INTO chatapp.users (id, email, full_name, password_hash, profile_pic, created_at, updated_at)
   VALUES (gen_random_uuid(), 'alice@example.com', 'Alice Smith', '$2a$11$...', '', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
   RETURNING id, created_at, updated_at;
   ```
6. **Token Generation**: `JwtTokenService.GenerateToken(user)` mints a signed JWT containing Alice's `NameIdentifier` (GUID).
7. **Response & Cookie**:
   * Appends cookie: `Set-Cookie: jwt=<token>; Path=/; HttpOnly; Secure; SameSite=None; Expires=...`
   * Emits HTTP `201 Created` with JSON:
     ```json
     {
       "id": "3fa85f64-5717-4562-b3fc-2c963f66afa6",
       "email": "alice@example.com",
       "fullName": "Alice Smith",
       "profilePic": "",
       "token": "eyJhbGciOiJIUzI1Ni..."
     }
     ```

---

### Simulation 2: User Login & Session Validation
**Trigger**: Client sends `POST /api/auth/login` with `{ "email": "alice@example.com", "password": "Password123!" }`.

1. **Query**: `AuthService` queries `chatapp.users` by email.
2. **Verification**: `BCrypt.Net.BCrypt.Verify("Password123!", user.PasswordHash)`:
   * Extracts the embedded salt from the stored hash.
   * Computes the hash of the entered password using that salt.
   * Compares the resulting hashes in constant time to prevent timing attacks.
3. **Outcome**: If matching, issues a new JWT and resets the `jwt` cookie. If non-matching or user not found, throws `UnauthorizedAccessException` mapped to `HTTP 401 Unauthorized`.

---

### Simulation 3: Live Online/Offline Presence Tracking
**Trigger**: Bob opens `test-chat.html` in his browser.

1. **Handshake**: Browser establishes WebSocket connection to `ws://localhost:5248/hubs/chat?access_token=<token>`.
2. **Auth Interception**: `JwtBearerEvents.OnMessageReceived` reads the query parameter and sets `context.Token`. The JWT validator unpacks Bob's `ClaimTypes.NameIdentifier` GUID.
3. **Hub Lifecycle (`OnConnectedAsync`)**:
   * `ChatHub` extracts Bob's user ID from `Context.User`.
   * Calls `_presenceTracker.TrackConnectionAsync(bobId, Context.ConnectionId)`.
4. **State Transition**:
   * `InMemoryPresenceTracker` acquires lock on `_lock`.
   * Checks `_onlineUsers.TryGetValue(bobId, out var set)`.
   * Since this is Bob's first connection, sets `isNewlyOnline = true`.
5. **Broadcasting**:
   * To Bob (`Clients.Caller`): Sends the full list of currently online GUIDs (`UpdateOnlineUsers([AliceId, BobId])`).
   * To Others (`Clients.Others`): Emits `UpdateOnlineUsers([AliceId, BobId])`.
   * Alice's browser tab receives this event and changes Bob's badge from `⚪ Offline` to `🟢 Online` instantly.

---

### Simulation 4: E2EE Key Exchange (X3DH Protocol)
**Goal**: Alice wants to establish an encrypted session with Bob. Bob is currently offline.

```mermaid
sequenceDiagram
    autonumber
    actor Bob as Bob (Receiver)
    participant Server as ASP.NET Core KeysController
    participant DB as PostgreSQL
    actor Alice as Alice (Sender)

    Note over Bob, Server: Step 1: Prekey Publication
    Bob->>Bob: Generates Identity Key (IK_B), Signed Prekey (SPK_B), and 100 One-Time Prekeys (OPK_B)
    Bob->>Server: POST /api/keys/upload-bundle { IK_B, SPK_B, OPK_1..100 }
    Server->>DB: UPSERT prekey_bundles & INSERT one_time_prekeys

    Note over Alice, Server: Step 2: Key Agreement Initiation (X3DH)
    Alice->>Server: GET /api/keys/bundle/{BobId}
    Server->>DB: SELECT prekey_bundles WHERE user_id = BobId
    Server->>DB: SELECT 1 unconsumed OPK WHERE bundle_id = BundleId AND NOT is_consumed
    Server->>DB: UPDATE one_time_prekeys SET is_consumed = true WHERE id = OPK_1.id
    Server-->>Alice: Returns { IK_B, SPK_B, OPK_1 }

    Note over Alice: Step 3: Local Cryptographic Derivation
    Alice->>Alice: Generates Ephemeral Key (EK_A)
    Alice->>Alice: Computes 4 Diffie-Hellman Shared Secrets:<br/>DH1 = DH(IK_A, SPK_B)<br/>DH2 = DH(EK_A, IK_B)<br/>DH3 = DH(EK_A, SPK_B)<br/>DH4 = DH(EK_A, OPK_1)
    Alice->>Alice: Derives Master Key: SK = KDF(DH1 || DH2 || DH3 || DH4)
    Alice->>Alice: Initializes Double Ratchet Session
```

**Why the server is zero-knowledge**:
* The server only ever sees the **public** components of $IK_B$, $SPK_B$, and $OPK_1$.
* The private keys never leave Bob's device.
* The ephemeral private key never leaves Alice's device.
* The computed master key $SK$ is derived locally in Alice's browser memory and can never be reconstructed by the server.

---

### Simulation 5: Sending & Delivering an Encrypted Message
**Trigger**: Alice sends an encrypted message to Bob.

1. **Client Encryption**: Alice's client encrypts the message using AES-256-GCM via the Double Ratchet:
   $$\text{Ciphertext} = \text{Encrypt}_{\text{RatchetKey}}(\text{"Hello Bob!"})$$
2. **Transmission**: Alice sends the payload over SignalR (`connection.invoke("SendMessage", bobId, ciphertext, null)`).
3. **Server Persistence (Blind Storage)**:
   ```sql
   INSERT INTO chatapp.messages (id, sender_id, receiver_id, text, image_url, created_at, updated_at)
   VALUES (gen_random_uuid(), 'alice-guid', 'bob-guid', 'dGVzdF9jaXBoZXJ0ZXh0...', NULL, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);
   ```
4. **Target Resolution**: `ChatHub` queries `_presenceTracker.GetConnectionsForUserAsync(bobId)`.
5. **Real-Time Push**:
   * For each active socket connection of Bob:
     `Clients.Client(connId).ReceiveMessage(messageDto)`
   * For Alice's other active devices (multi-device sync):
     `Clients.Client(senderConnId).ReceiveMessage(messageDto)`
6. **Client Decryption**: Bob's browser receives `ReceiveMessage`, steps his local Double Ratchet receiving chain, derives the matching symmetric key, and decrypts the ciphertext to `"Hello Bob!"`.

---

### Simulation 6: Profile Picture Upload & Cloudinary Pipeline
**Trigger**: User uploads a 5MB image via `PUT /api/auth/update-profile`.

1. **Streaming & Buffering**:
   * Because we configured `FormOptions.MemoryBufferThreshold = 50 * 1024 * 1024`, ASP.NET Core buffers the 5MB payload **directly in memory**.
   * It never calls `FileBufferingReadStream.CreateTempFile()`, eliminating the Windows `AppData\Local\Temp` Access Denied failure.
2. **Cloudinary Pipeline**:
   * `AuthController` extracts `IFormFile profilePic`.
   * Calls `_cloudinaryService.UploadImageAsync(profilePic)`.
   * `file.OpenReadStream()` reads from RAM.
   * `CloudinaryDotNet` executes a multipart HTTPS POST to `https://api.cloudinary.com/v1_1/<cloud_name>/image/upload`.
   * Cloudinary generates an optimized WebP/JPG asset and returns a secure HTTPS URL:
     `https://res.cloudinary.com/<cloud_name>/image/upload/v12345/chatapp/abc.jpg`
3. **Database Update**:
   ```sql
   UPDATE chatapp.users
   SET profile_pic = 'https://res.cloudinary.com/...', updated_at = CURRENT_TIMESTAMP
   WHERE id = 'user-guid';
   ```
4. **Response**: Returns the updated `UserProfileResponse`.

---

## 8. Security, Performance & Configuration Details

### 1. Configuration (`appsettings.json` vs `User Secrets`)
Configuration is hierarchical in ASP.NET Core:
1. `appsettings.json` (Base configuration, repository-committed placeholders)
2. `appsettings.Development.json` (Local development overrides)
3. **`secrets.json`** (`dotnet user-secrets`, stored in `%APPDATA%\Microsoft\UserSecrets\<UserSecretsId>`)
   * *Note*: JSON does not support comments (`//`). Comments in `secrets.json` cause `JsonReaderException`.

### 2. CORS Strategy
In `Program.cs`:
```csharp
builder.Services.AddCors(options =>
{
    options.AddDefaultPolicy(policy =>
    {
        policy.SetIsOriginAllowed(_ => true) // Permits Vue, React, Live Server & file://
              .AllowAnyHeader()
              .AllowAnyMethod()
              .AllowCredentials();          // Required for cookies & SignalR WebSockets
    });
});
```

### 3. Horizontal Scaling Readiness (Redis Backplane)
* In V1, presence tracking uses `InMemoryPresenceTracker` (`ConcurrentDictionary`).
* When scaling to multiple backend servers behind a load balancer, `IPresenceTracker` can be replaced with `RedisPresenceTracker` (using Redis Sets) with **zero code modifications to Controllers or Hubs**.
* SignalR can be scaled horizontally across instances by adding a single line in `Program.cs`:
  ```csharp
  builder.Services.AddSignalR().AddStackExchangeRedis("redis-connection-string");
  ```
