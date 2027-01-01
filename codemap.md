# ME-WEB COMPREHENSIVE REPOSITORY CODEMAP & WORKFLOW GRAPHS (`/src/` & `/server/`)

Dokumen ini adalah peta kode (*codemap*) dan diagram alur kerja (*workflow graph*) terperinci dari seluruh isi repositori `me-web` (porting `me-cli-sunset`). Digunakan oleh agen AI dan pengembang untuk memahami arsitektur, tanda tangan fungsi (*signatures*), dan jalur eksekusi data tanpa harus membaca file satu per satu.

---

## 1. System Workflow Graphs (Alur Kerja Utama)

### A. Alur Autentikasi, Enkripsi Token, & Pemulihan Sesi
```
[Client LoginView]
       │
       ├─► (1) POST /api/auth/otp-request { msisdn }
       │        └─► [server/upstream.ts: requestOtp] ──► Upstream CIAM API (SMS OTP)
       │
       ├─► (2) POST /api/auth/otp-verify { msisdn, otp }
       │        └─► [server/upstream.ts: verifyOtp] ──► Upstream CIAM API
       │                 │
       │                 ▼ (Returns access_token, refresh_token, id_token)
       │            [server/db.ts: encryptTokenData]
       │                 │ (AES-GCM encryption with persistent master key: data/.token_master.key)
       │                 ▼
       │            Saved to SQLite table `tokens` & `sessions`
       │
       └─► (3) POST /api/auth/restore (Session Recovery on Reload)
                └─► [server/upstream.ts: restoreSessionFromDb]
                         │
                         ├─► Decrypts refresh token from SQLite
                         ├─► Calls upstream refresh endpoint
                         └─► Returns active session token & CSRF to client (`localStorage` sync)
```

### B. Alur Pencarian Paket, Quote, & Pembelian Multistep Settlement
```
[Client BuyView]
       │
       ├─► (1) POST /api/store/family-lookup { query / family_code }
       │        ├─► [server/familyDirectory.ts] Searches 249-item dump (public/assets/aistudio/dump_0209030d.txt)
       │        └─► [server/upstream.ts] Queries upstream api/v8/xl-stores/options/list (with is_enterprise & migration_type fallbacks)
       │
       ├─► (2) POST /api/purchase/quote { package_id, decoy_option }
       │        └─► Generates unique `quote_id` (Idempotency key) & records quote state in SQLite
       │
       └─► (3) POST /api/purchase/commit { quote_id, payment_method }
                │
                ├─► [server/crypto.ts: computeXSignaturePayment] Computes HMAC-SHA512 x-signature
                ├─► Multi-step Settlement Flow:
                │     1. intercept-page
                │     2. payment-methods-option
                │     3. settlement-multipayment
                └─► Error Handling: Auto-retry once on `Bizz-err.Amount.Total=<n>` mismatch (§7)
```

### C. Alur Sentry Quota Polling & Cardamom ELF Analyzer
```
[Background Poller / Sentry Panel]
       │
       ├─► [server/sentry.ts: pollSentryQuota]
       │        └─► Fetches main/local/app quota & stores time-series samples to SQLite `sentry_samples`
       │
       └─► [CardamomExtractorPanel.tsx]
                └─► POST /api/cardamom/analyze (multipart file upload of libcardamom.so)
                         └─► [server/cardamom.ts & cardamomZip.ts]
                                  ├─► Parses ELF headers & string tables
                                  ├─► Decrypts keys via RSA/AES
                                  └─► Validates `env.json` variables
```

---

## 2. Exhaustive File & Function Inventory (`/server/`)

### 1. `server.ts` (Backend Root Entry)
- **Imports**: `express`, `vite` middleware, `registerEndpoints` from `./server/endpoints`, `initDb` from `./server/db`.
- **Functions**:
  - `startServer()`: Initializes Express app, configures JSON body parsers, mounts Vite middlewares in dev mode, runs `initDb()`, registers API routes, and listens on port 3000.

### 2. `server/crypto.ts` (Cryptographic Engine)
- **`computeXdataIV(keyStr: string, timestamp: string): string`**:
  - Derives AES initialization vector (IV) from shared key string and timestamp.
- **`encryptXdata(payload: any, keyStr: string): { ciphertext: string, timestamp: string }`**:
  - Encrypts request payload using AES-256-CBC with derived IV.
- **`decryptXdata(ciphertext: string, keyStr: string): any`**:
  - Decrypts AES-256-CBC response payloads back to JSON objects.
- **`computeXSignaturePayment(path: string, method: string, body: string, secret: string): string`**:
  - Computes HMAC-SHA512 payment signature (`x-signature`) for transaction security.
- **`computeAxFp(deviceId: string, userAgent: string): string`**:
  - Generates device fingerprint `ax.fp` using AES encryption over device identifiers and UA.
- **`generateDeviceSignature(): { deviceId: string, mac: string, platform: string }`**:
  - Generates synthetic device hardware signatures for upstream registration.

### 3. `server/db.ts` (Database & Master Key Persistence)
- **`db`**: Instance of `better-sqlite3` pointing to `data/me-web.sqlite`.
- **`getMasterKey(): Buffer`**:
  - Reads or generates AES master encryption key stored persistently at `data/.token_master.key`.
- **`initDb(): void`**:
  - Creates tables: `users`, `sessions`, `tokens`, `sentry_samples`, `purchase_quotes`, `audit_logs`.
- **`encryptTokenData(plainText: string): string`** & **`decryptTokenData(cipherText: string): string`**:
  - Encrypts and decrypts sensitive OAuth tokens at rest using AES-GCM.

### 4. `server/upstream.ts` (Upstream Sunset API Client & CIAM)
- **`callUpstream(endpoint: string, method: string, payload: any, authContext?: any): Promise<any>`**:
  - Executes HTTP requests to upstream sunset APIs, injects headers (`x-signature`, `ax.fp`, timestamp), and handles 5-minute CIAM timestamp offset correction.
- **`requestOtp(msisdn: string): Promise<any>`**:
  - Initiates SMS OTP challenge.
- **`verifyOtp(msisdn: string, otp: string): Promise<any>`**:
  - Verifies OTP, receives token bundle, and persists tokens via `db.ts`.
- **`restoreSessionFromDb(): Promise<boolean>`**:
  - Restores active sessions using stored refresh tokens.

### 5. `server/endpoints.ts` (API Routes Router)
- **`registerEndpoints(app: Express): void`**:
  - Registers all Express endpoints:
    - `POST /api/auth/otp-request`
    - `POST /api/auth/otp-verify`
    - `POST /api/auth/restore`
    - `POST /api/auth/logout`
    - `GET /api/user/profile`
    - `GET /api/quota/status`
    - `GET /api/store/segments`
    - `POST /api/store/family-lookup`
    - `POST /api/purchase/quote`
    - `POST /api/purchase/commit`
    - `GET /api/settings/crypto-vector`
    - `POST /api/settings/export-token`
    - `GET /api/cardamom/status`
    - `POST /api/cardamom/analyze`

### 6. `server/familyDirectory.ts` (Family Code CSV & JSON Parser)
- **`loadFamilyDirectory(): Array<FamilyCodeEntry>`**:
  - Loads and parses `public/assets/aistudio/dump_0209030d.txt` (249 unique family codes).
- **`searchFamilyDirectory(query: string): Array<FamilyCodeEntry>`**:
  - Filters family codes by keyword, category, or UUID.

### 7. `server/cardamom.ts` & `server/cardamomZip.ts` (ELF/SO Binary Extractor)
- **`extractCardamomMetadata(buffer: Buffer): CardamomAnalysis`**:
  - Parses ELF / shared object (`libcardamom.so`) binary headers, extracts string tables, and verifies decryption keys.

### 8. `server/sentry.ts` (Quota Polling Service)
- **`pollSentryQuota(userId: string): Promise<void>`**:
  - Periodically polls quota metrics and records time-series samples into SQLite.

### 9. `server/liveClient.ts` & `server/runtimeConfig.ts` (Runtime Configuration)
- Manages dynamic environment variables (`env.json`) and API endpoints configuration.

---

## 3. Exhaustive File & Function Inventory (`/src/`)

### 1. `src/App.tsx` (Frontend Root Component)
- **`App`**:
  - Manages view state (`home`, `buy`, `history`, `cardamom`, `settings`), authentication status, session token synchronization with `localStorage`, and the Flat Metal Chrome Glass top navigation bar.

### 2. `src/types.ts` (TypeScript Interfaces)
- Defines types for `UserProfile`, `QuotaStatus`, `StorePackage`, `FamilyLookupResult`, `PurchaseQuote`, `CryptoVector`.

### 3. `src/lib/api.ts` (Client HTTP Helpers)
- **`apiGet(url: string)`**: Performs authenticated GET requests.
- **`apiPost(url: string, data: any)`**: Performs authenticated POST requests with CSRF/Bearer tokens.

### 4. Component Views (`/src/components/`)
- **`LoginView.tsx`**: MSISDN input, OTP verification, direct `refresh_token.json` & `env.json` file uploader, JSON paste import, and session restoration.
- **`HomeView.tsx`**: Quota dashboard, main gauge, remaining local/app quota, quick balance check, and activity logs.
- **`BuyView.tsx`**: Package catalog browser, segment filters, 249-item family code lookup, quote calculation, and 1-click purchase settlement modal.
- **`HistoryView.tsx`**: Transaction ledger, purchase status logs, idempotency key tracking, and settlement audit logs.
- **`SettingsView.tsx`**: Credentials export (`refresh_token.json` and `env.json` download/copy), cryptographic vector inspector (`ax.fp`, header keys), and UA / session synchronization.
- **`CardamomExtractorPanel.tsx`**: ELF binary inspector tool interface for analyzing Cardamom `.so` files and validating runtime environment keys.
