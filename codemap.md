# ME-WEB COMPREHENSIVE REPOSITORY CODEMAP & WORKFLOW GRAPHS (`/src/` & `/server/`)

Dokumen ini adalah peta kode (*codemap*) dan diagram alur kerja (*workflow graph*) dari repositori `me-web` (porting `me-cli-sunset`). Backend memakai Node.js 22+, Express, dan `node:sqlite` (`DatabaseSync`).

---

## 1. System Workflow Graphs (Alur Kerja Utama)

### A. Alur Autentikasi, Enkripsi Token, & Pemulihan Sesi
```
[Client LoginView]
       │
       ├─► (1) POST /api/auth/otp/request { msisdn }
       │        └─► [server/upstream.ts: requestOtp] ──► live: requestLiveOtp (CIAM) | sandbox: kode 248910
       │
       ├─► (2) POST /api/auth/otp/submit { code }
       │        └─► [server/upstream.ts: verifyOtpAndCreateAccount] ──► live: submitLiveOtp | sandbox: cocokkan kode
       │                 │
       │                 ▼ (access_token, refresh_token, id_token)
       │            [server/db.ts: saveTokensAtomic] ──► encryptSecret (AES-256-GCM)
       │                 ▼
       │            SQLite: token, account, device + web_session (hash token, csrf, bound ax_fp/UA)
       │
       ├─► (3) POST /api/auth/restore (Session Recovery on Reload)
       │        └─► [server.ts] syncActiveDevice -> refreshTokenSingleFlight(true)
       │                 ├─► Dekripsi refresh token dari SQLite
       │                 ├─► Live: refreshLiveToken (CIAM) | Sandbox: token sintetis
       │                 └─► Terbitkan session_token + csrf baru (localStorage: meweb_session_token, meweb_csrf_token)
       │
       └─► (4) POST /api/auth/import-refresh { refresh_token, number, ... }
                └─► Simpan token sementara -> refresh -> bila gagal rollback akun/token/perangkat
```

### B. Alur Pencarian Paket, Quote, & Pembelian Multistep Settlement
```
[Client BuyView]
       │
       ├─► (1) GET /api/store/family-directory?q=  ──► [server/familyDirectory.ts] dump_0209030d.txt (249 family code)
       ├─► (2) GET /api/store/family-lookup?family_code=&is_enterprise=&migration_type=
       │        ├─► Live: [server/liveClient.ts: fetchLiveFamilyByCode] ──► api/v8/xl-stores/options/list
       │        └─► Sandbox: [server/upstream.ts: lookupSandboxFamilyByCode]
       │
       ├─► (3) POST /api/purchase/quote { option, use_decoy, decoy_variant, simulate_amount_mismatch }
       │        └─► Hitung total target + decoy -> simpan baris `quote` (id `qt_...`) & kembalikan quote_id
       │
       └─► (4) POST /api/purchase/commit { quote_id }
                ├─► Cek idempotensi: bila sudah ada di `purchase`, balas idempotent_replay: true
                ├─► Live: [server/liveClient.ts: executeLiveSettlement]
                │     1. misc/api/v8/utility/intercept-page
                │     2. payments/api/v8/payment-methods-option
                │     3. payments/api/v8/settlement-multipayment (computeXSignaturePayment, HMAC-SHA512)
                ├─► Sandbox: [server/upstream.ts: executeSettlement] /payments/api/v8/settlement-balance
                ├─► Retry tepat sekali bila menerima `Bizz-err.Amount.Total=<n>`
                └─► Transaksi DB: update balance + insert `purchase`
```

### C. Alur Sentry Quota Polling & Cardamom ELF Analyzer
```
[SettingsView > Sentry Monitor]
       │
       └─► POST /api/sentry/start { interval_sec, row_cap }
                └─► [server/sentry.ts: SentryWorker.start] ──► captureTick tiap interval
                         ├─► Live: fetchLivePackages(idToken).quotas | Sandbox: pollQuotaDetails()
                         ├─► insertSentrySample -> SQLite `sentry_sample`
                         └─► stop(true) otomatis saat jumlah sampel >= row_cap

[LoginView > CardamomExtractorPanel]
       │
       ├─► POST /api/cardamom/extract (body biner, header X-File-Name, X-Abi)
       └─► POST /api/cardamom/extract-url { url, abi }
                └─► [server/cardamom.ts: extractCardamomFromFile + server/cardamomZip.ts]
                         ├─► Baca ZIP/XAPK atau APK (streaming via cardamomZip)
                         ├─► Ambil sertifikat penandatangan APK (v1 PKCS#7 / Signing Block v2/v3)
                         ├─► Cari libcardamom.so (prioritas ABI) -> parse ELF64 -> simbol JNI Cardamom
                         ├─► Decode literal getter AArch64 -> AES-256-CBC (3 varian IV) -> pilih hasil terbanyak
                         └─► Simpan `cardamom_extraction`; apply ke `runtime_override` / import config
```

---

## 2. Exhaustive File & Function Inventory (`/server/`)

### 1. `server.ts` (Backend Root Entry)
- **Startup**: `createApp()` membuat Express app, JSON parser 1 MB, logger API teredaksi (`DEBUG_API=1`), router `/api`.
- **Helper**: `rateLimitAuth` (40 req/menit/IP), `extractBearer`, `resolveSession`, `requireAuth`, `buildAuthState`.
- **Mode**: development memakai `createViteServer` middleware; production menyajikan `dist/` dan fallback `index.html`; listen di `PORT` (default 3000) pada `0.0.0.0`.
- **Auth routes**: `GET /api/auth/state`, `POST /api/auth/sync-device`, `POST /api/auth/otp/request`, `POST /api/auth/otp/submit`, `POST /api/auth/restore`, `POST /api/auth/import-refresh`, `POST /api/auth/logout`, `POST /api/auth/forget-account`.
- **Akun & toko**: `GET /api/me`, `GET /api/packages`, `GET /api/store/segments`, `GET /api/store/families`, `GET /api/store/options`, `GET /api/store/family-directory`, `GET /api/store/family-lookup`, `GET /api/billing/history`, `GET /api/billing/invoices`, `GET /api/family`, `POST /api/purchase/quote`, `POST /api/purchase/commit`, `GET /api/purchase/history`.
- **Sentry**: `POST /api/sentry/start`, `POST /api/sentry/stop`, `GET /api/sentry/status`, `DELETE /api/sentry/samples`, `GET /api/sentry/export`.
- **Settings & katalog**: `GET /api/settings/device`, `GET /api/settings/upstream-status`, `POST /api/settings/device/regenerate`, `POST /api/settings/refresh-test`, `GET /api/settings/crypto-vector`, `GET /api/settings/export/data`, `GET /api/settings/export/refresh-token`, `GET /api/settings/export/env-json`, `GET /api/endpoints`.
- **Cardamom**: `POST /api/cardamom/extract`, `POST /api/cardamom/extract-url`, `GET /api/cardamom/history`, `GET /api/cardamom/history/:id`, `GET /api/cardamom/history/:id/export`, `DELETE /api/cardamom/history/:id`, `GET /api/cardamom/runtime-status`, `POST /api/cardamom/history/:id/apply`, `POST /api/cardamom/runtime-reset`, `POST /api/cardamom/upstream-mode`, `POST /api/cardamom/import-config`.
- **Batas upload Cardamom**: 250 MB; direktori sementara `data/tmp`.

### 2. `server/crypto.ts` (Cryptographic Engine)
- **`computeAxApiSignature(timestampIso, contact, code, contactType)`**: HMAC-SHA256 atas `timestampIso + "password" + contactType + contact + code + "openid"` dengan key `AX_API_SIG_KEY`.
- **`encryptSecret` / `decryptSecret`**: AES-256-GCM untuk kolom token/override di SQLite. Key dari `TOKEN_ENC_KEY` atau `data/.token_master.key` (32 byte), fallback efemeral.
- **`buildAxFingerprint(params)`**: `ax.fp = base64(AES-CBC(AX_FP_KEY, IV 16 byte nol, plaintext "manufacturer|model|lang|resolution|tz_short|ip|font_scale|Android <release>|msisdn"))`; `ax_device_id = md5(ax.fp)`; mengembalikan juga `plaintextShape` teredaksi.
- **`encryptXData(body, xtimeMs)` / `decryptXDataOrRaw(payload)`**: AES-CBC dengan key `XDATA_KEY` (fallback `AES_KEY_ASCII`), IV = 16 karakter hex pertama `sha256(xtime_ms)` sebagai ASCII, output base64 URL-safe; envelope `{ xdata, xtime }`.
- **`computeXSignature(idToken, method, path, sigTimeSec)`**: HMAC-SHA512 (`x-signature`) dengan key string `{X_API_BASE_SECRET};{idToken};{METHOD};{path};{sigTimeSec}` dan pesan `{idToken};{sigTimeSec};`.
- **`computeXSignaturePayment(params)`**: HMAC-SHA512 `x-signature` khusus settlement/payment.
- **`buildEncryptedField(urlsafeB64)`**: field terenkripsi berbasis `ENCRYPTED_FIELD_KEY`.
- **`buildUpstreamHeaders(params)`**: merakit header upstream (`x-signature`, `x-signature-time`, `ax.fp`, `User-Agent`, `x-version-app`, dll).
- **`hashSessionToken`**: hash token sesi web; **`maskMsisdn`**, **`redactPii`**: masking/redaksi.

### 3. `server/db.ts` (Database & Persistence)
- **`db`**: `DatabaseSync` dari `node:sqlite` ke `data/me-web.sqlite` (override `SQLITE_PATH`), WAL + foreign keys.
- **Tabel**: `account`, `device`, `token`, `decoy`, `quote`, `purchase`, `sentry_sample`, `web_session`, `cardamom_extraction`, `runtime_override`, `app_setting`.
- **Seed & hidrasi**: `seedDefaults()` membuat perangkat default + 2 decoy (`v1`, `v2`); `hydrateRuntimeOverrides()` memuat override terenkripsi dan mode upstream tersimpan.
- **Akun/perangkat**: `getAccount`, `upsertAccount`, `updateAccountBalance`, `getActiveDevice`, `regenerateDevice`, `syncActiveDevice`, `getExpectedUserAgent`.
- **Token & sesi**: `saveTokensAtomic` (transaksi + AES-GCM), `getStoredTokenRow`, `getDecryptedTokens`, `clearSensitiveSessionData`, `createWebSession`, `getWebSessionByTokenHash`, `touchWebSession`, `clearActiveWebSessions`.
- **Pembelian & Sentry**: `getDecoyByVariant`, `listPurchaseHistory`, `getPurchaseByQuoteId`, `insertSentrySample`, `getSentrySampleCount`, `listSentrySamples`, `clearSentrySamples`.
- **Cardamom & runtime**: `saveCardamomExtraction`, `listCardamomExtractions`, `getCardamomExtractionById`, `deleteCardamomExtraction`, `applyCardamomExtractionToRuntime`, `setUpstreamModeSetting`, `resetRuntimeOverrides`, `getDbStats`.
- **`DEFAULT_USER_AGENT`**: dari env `UA` atau default `myXL / 8.9.0(1240)`.

### 4. `server/upstream.ts` (Sandbox/Live Abstraction & CIAM)
- **Mode**: `getUpstreamMode()` (`sandbox` | `live`), `getRefreshMetrics()`.
- **Refresh**: `refreshTokenSingleFlight(force)` — single-flight promise, mencegah refresh ganda; Live memanggil `refreshLiveToken`.
- **OTP**: `requestOtp(msisdn)` (Sandbox kode `248910`, Live CIAM), `verifyOtpAndCreateAccount(code)`, `hasPendingOtp()`.
- **Katalog Sandbox**: `STORE_SEGMENTS`, `STORE_FAMILIES`, `findStoreOption`, `lookupSandboxFamilyByCode`, `getActivePackages`, `pollQuotaDetails`, `getBillingHistory`, `getFamilyPlan`.
- **Settlement Sandbox**: `executeSettlement({ idToken, targetOption, decoyOption, overwriteAmount, tokenConfirmationIdx, simulateAmountMismatch })` — mengenkripsi payload `xdata`, simulasi retry `Bizz-err.Amount.Total=<n>`, mengembalikan status, nominal, dan raw response teredaksi.

### 5. `server/liveClient.ts` (Upstream HTTP Client)
- **Config**: `getEnvConfigStatus()` memeriksa kunci env yang dibutuhkan.
- **Auth**: `requestLiveOtp`, `submitLiveOtp`, `refreshLiveToken`.
- **HTTP**: `callLiveGateway(path, payload, idToken, method?, overrides?)` — request terenkripsi/bertanda tangan ke upstream.
- **Data**: `fetchLiveAccountData`, `fetchLivePackages`, `fetchLiveStoreSegments`, `fetchLiveBillingHistory`, `fetchLiveFamily`, `findLiveStoreOption`, `fetchLiveStoreFamilies`, `fetchLiveFamilyByCode`.
- **Settlement**: `executeLiveSettlement(...)` — 3 langkah (`misc/api/v8/utility/intercept-page`, `payments/api/v8/payment-methods-option`, `payments/api/v8/settlement-multipayment`), `computeXSignaturePayment`, retry sekali pada `Bizz-err.Amount.Total=<n>`.

### 6. `server/endpoints.ts` (Katalog Endpoint CSV)
- **`queryEndpoints({ q, modul, filter, limit, offset })`**: membaca `public/assets/aistudio/api_endpoints_ebcfd840.csv` (cache di memori), mengembalikan `stats`, `total_matched`, `rows` dengan filter `all` / `v9_on_v8` / `empty_base` / `wildcard` / `duplicate`. `limit` dibatasi 1–200.

### 7. `server/familyDirectory.ts` (Family Code Directory)
- **`getFamilyDirectory(forceReload)`**: parse `public/assets/aistudio/dump_0209030d.txt` (249 family code unik; fallback `assets/aistudio/...`).
- **`searchFamilyDirectory(query)`**: filter berdasarkan nama/kode.
- **`findFamilyDirectoryEntry(familyCode)`**: cari entri berdasarkan UUID family code.

### 8. `server/cardamom.ts` & `server/cardamomZip.ts` (Cardamom Extractor)
- **`cardamomZip.ts`**: `createBufferZipSource`, `createFileZipSource`, `listZipEntries`, `readZipEntry` — pembaca ZIP streaming (mendukung APK di dalam XAPK/ZIP).
- **`extractCardamomFromFile(filePath, originalFileName, abiPref)`**: cari sertifikat APK (v1 PKCS#7 / Signing Block v2/v3), pilih `libcardamom.so`, parse ELF64, baca simbol JNI `Java_com_myxlultimate_core_spice_Cardamom_*`, decode getter AArch64, dekripsi AES-256-CBC dengan key `sha256(base64(DER cert))[:32]` dan 3 varian IV, cocokkan env.
- **`guessEnvVarByGetter`**, **`evaluateEnvMatches`**, **`parseCardamomConfigImport`**.
- **Formatter**: `formatCardamomJson`, `formatCardamomTxt`, `formatCardamomEnv`.

### 9. `server/sentry.ts` (Quota Polling Worker)
- **`SentryWorker`** (`sentryWorker`): `start(intervalSec, rowCap)` (single-instance, interval clamp 1–300 dtk, cap 10–2000), `stop(auto)`, `captureTick()` (Live via `fetchLivePackages`, Sandbox via `pollQuotaDetails`, simpan ke `sentry_sample`), `getStatus()`, `exportJsonl()`. Berhenti otomatis di cap.

### 10. `server/runtimeConfig.ts` (Runtime Config Overlay)
- Overlay in-memory dari `runtime_override`: `getRuntimeConfig` (override > `process.env`, fallback `AES_KEY_ASCII` untuk `XDATA_KEY`), `isLiveUpstreamReady`, `setRuntimeUpstreamMode`, `getRuntimeUpstreamMode`, `replaceRuntimeOverrides`, `clearRuntimeOverridesMemory`, `getRuntimeOverrideStatus`.

### 11. `server/types.ts`
- Interface bersama: `AuthStateResponse`, `AccountProfile`, `QuotaBenefit`, `ActivePackage`, `StoreOption`, `StoreFamily`, `StoreSegment`, `FamilyCodeEntry`, `FamilyLookupOption/Variant/Response`, `BillingInvoice`, `FamilyMember`, `FamilyPlanData`, `PurchaseQuote`, `PurchaseRecord`, `SentryStatus`, `SentrySample`, `DeviceInfo`, `EndpointRow`.

---

## 3. Exhaustive File & Function Inventory (`/src/`)

### 1. `src/main.tsx`
- Entry React: `createRoot(...).render(<App />)`, impor `src/index.css`.

### 2. `src/App.tsx`
- **`App`**: state `authState`, tab aktif (`home` | `buy` | `history` | `settings`), data profil/paket/riwayat. Memanggil `/api/auth/state`, `/api/me`, `/api/packages`, `/api/purchase/history`; menangani login/logout/forget/session-invalidated. Menampilkan `LoginView` bila belum terautentikasi atau navigasi Beranda/Beli/Riwayat/Pengaturan.

### 3. `src/types.ts`
- Tipe frontend: `AuthState`, `AccountProfile`, `ActivePackage`, `StoreSegment`, `StoreFamily`, `FamilyCodeEntry`, `FamilyLookupResponse`, `PurchaseQuote`, `PurchaseRecord`, `BillingInvoice`, `FamilyPlanData`, `SentryStatus`, `SentrySample`, `DeviceInfo`, `EndpointRow`, `CryptoVector`, `SettingsExportData`, dll.

### 4. `src/lib/api.ts`
- **`apiRequest<T>(path, init)`**: fetch dengan header JSON + `Authorization: Bearer` + `X-CSRF-Token`, melempar `ApiError` dengan pesan dari server.
- **`setSessionCredentials` / `clearSessionCredentials` / `getAuthHeaders`**: sinkronisasi token ke `localStorage` (`meweb_session_token`, `meweb_csrf_token`).
- **`downloadSentryJsonl`**, **`downloadJsonFile`**, **`uploadCardamomArchive`** (XHR ke `/api/cardamom/extract` dengan progress), formatter (`formatRupiah`, `formatMbToGb`, `formatDateTime`, `formatBytes`).

### 5. Component Views (`/src/components/`)
- **`LoginView.tsx`**: input MSISDN, minta/kirim OTP (`/api/auth/otp/request`, `/api/auth/otp/submit`), restore sesi (`/api/auth/restore`), impor `refresh_token.json` (`/api/auth/import-refresh`), sinkron perangkat (`/api/auth/sync-device`), dan menyematkan `CardamomExtractorPanel`.
- **`HomeView.tsx`**: ringkasan akun/kuota dari props, tombol buka Sentry Monitor; tidak memanggil API langsung.
- **`BuyView.tsx`**: katalog segmen/keluarga (`/api/store/segments`, `/api/store/families`), direktori family code (`/api/store/family-directory`), lookup (`/api/store/family-lookup`), quote (`/api/purchase/quote`), dan commit pembelian (`/api/purchase/commit`).
- **`HistoryView.tsx`**: riwayat pembelian dari props, invoice (`/api/billing/invoices`), family plan (`/api/family`).
- **`SettingsView.tsx`**: sub-tab `device` (info perangkat, regenerate, refresh-test, ekspor kredensial/env, vektor kripto, logout/forget), `sentry` (mulai/hentikan monitor, grafik sampel, ekspor JSONL, hapus sampel), `endpoints` (katalog endpoint dengan filter).
- **`CardamomExtractorPanel.tsx`**: unggah berkas/URL APK atau XAPK, ekstraksi kunci Cardamom, riwayat (`/api/cardamom/history`), ekspor JSON/TXT/ENV, apply ke runtime, reset runtime, impor `env.json`/`.env`, dan ganti mode upstream.
