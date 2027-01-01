# ME-WEB FEATURE MAP & SYSTEM DOCUMENTATION

Dokumentasi ini menjelaskan fitur, alur kerja (*workflows*), fungsi bisnis, dan spesifikasi arsitektur dari aplikasi **me-web** (porting dari `me-cli-sunset`).

---

## 1. Ringkasan Arsitektur & Teknologi
- **Frontend**: React SPA (Vite 8 + TypeScript + Tailwind CSS v4), Flat Metal Chrome Glass UI (*zero blur, zero gradients, clean machined edges*).
- **Backend**: Node.js + Express (`server.ts`, port default `3000` via `PORT`). Mode development memakai middleware Vite (`npm run dev`); mode production menyajikan `dist/` hasil `npm run build` (`npm start`).
- **Runtime**: Node.js 22+ (proyek memakai `node:sqlite` bawaan, bukan `better-sqlite3`).
- **Database**: SQLite lokal `data/me-web.sqlite` (override via `SQLITE_PATH`), dibuka dengan `DatabaseSync` dari `node:sqlite` dan mode WAL. Tabel: `account`, `device`, `token`, `decoy`, `quote`, `purchase`, `sentry_sample`, `web_session`, `cardamom_extraction`, `runtime_override`, `app_setting`.
- **Enkripsi token**: token (`access_token`, `id_token`, `refresh_token`) dienkripsi AES-256-GCM di kolom `*_enc`. Kunci diambil dari `TOKEN_ENC_KEY` bila di-set, selain itu dari berkas persisten `data/.token_master.key` (32 byte, dibuat otomatis); jika gagal dibaca, dipakai kunci efemeral.
- **Konfigurasi runtime**: nilai dari tabel `runtime_override` (hasil *apply* Cardamom) diprioritaskan di atas `process.env`. Mode upstream `sandbox` (default) atau `live`; `live` aktif hanya jika `BASE_API_URL` dan `BASE_CIAM_URL` terisi serta mode live dipilih lewat env (`ENABLE_LIVE_UPSTREAM=1` + `UPSTREAM_MODE=live`) atau pengaturan aplikasi.

---

## 2. Katalog Fitur & Alur Kerja Utama

### A. Autentikasi & Manajemen Sesi (`LoginView.tsx`, `/server/upstream.ts`, `/server/db.ts`)
1. **Login OTP SMS**:
   - `POST /api/auth/otp/request { msisdn }` mengirim tantangan OTP. Di Sandbox kode selalu `248910` dan ditampilkan sebagai `otp_hint` (berlaku 5 menit); di Live memanggil API CIAM upstream.
   - `POST /api/auth/otp/submit { code }` memverifikasi OTP, membuat akun bila belum ada, menyimpan token terenkripsi ke SQLite, lalu membuat `web_session` (token sesi acak 32 byte + CSRF 24 byte; yang disimpan hanya hash token) yang terikat pada `ax_fp` dan User-Agent perangkat.
   - Klien menyimpan kredensial sesi di `localStorage` dengan key `meweb_session_token` dan `meweb_csrf_token`, lalu mengirim `Authorization: Bearer` dan `X-CSRF-Token`.
2. **Pemulihan Sesi (`POST /api/auth/restore`)**:
   - Mendekripsi refresh token dari SQLite, menyinkronkan perangkat, memanggil `refreshTokenSingleFlight(true)` (satu refresh untuk banyak permintaan paralel), lalu menerbitkan sesi web baru tanpa OTP ulang.
   - `POST /api/auth/logout` menghentikan Sentry worker dan menghapus sesi web; `POST /api/auth/forget-account` menghapus token/akun sensitif.
   - `GET /api/auth/state` mengembalikan status sesi saat ini (termasuk `otp_hint` sandbox bila ada OTP tertunda).
3. **Impor `refresh_token.json` & `env.json`**:
   - `POST /api/auth/import-refresh { refresh_token, subscriber_id, number, subscription_type, user_agent?, ax_fp?, ax_device_id? }` (panel Login) menyimpan token lalu langsung me-refresh; bila refresh gagal, akun/token/perangkat sebelumnya dikembalikan.
   - Impor konfigurasi `env.json` / `cardamom-keys.json` / `.env` melalui `POST /api/cardamom/import-config` di panel Cardamom (halaman Login).
4. **Sinkronisasi Perangkat (`ax.fp` & User-Agent)**:
   - `ax.fp = base64(AES-CBC(key=AX_FP_KEY, IV=16 byte nol, plaintext "manufacturer|model|lang|resolution|tz_short|ip|font_scale|Android <release>|msisdn"))`; `ax_device_id = md5(ax.fp)`. Sesi mengikat `ax_fp` dan User-Agent.
   - `POST /api/auth/sync-device` menyamakan profil perangkat dengan sesi; `POST /api/settings/device/regenerate` membuat perangkat baru (dan menghapus semua `web_session`), sehingga pengguna perlu sinkronisasi/restore ulang.

### B. Katalog Paket, Pencarian Family Code, & Pembelian (`BuyView.tsx`)
1. **Katalog Segmen & Pencarian**:
   - `GET /api/store/segments`, `GET /api/store/families?segment=&q=`, `GET /api/store/options?family=`, dan `GET /api/packages` menyajikan katalog segmen (`ALL`, `XTRA`, `AKRAB`, `EDU`, `ROAM`) dengan pencarian teks; di mode Live data diambil dari upstream.
2. **Pencarian & Lookup Family Code (249 Entri)**:
   - `GET /api/store/family-directory?q=` mencari direktori 249 family code dari `public/assets/aistudio/dump_0209030d.txt` (dengan nama yang dideduplikasi).
   - `GET /api/store/family-lookup?family_code=<uuid>&is_enterprise=auto|true|false&migration_type=AUTO` memuat varian dan opsi paket. Di Live memanggil upstream `api/v8/xl-stores/options/list` (dengan fallback parameter `is_enterprise` dan `migration_type`); di Sandbox memakai lookup lokal.
3. **Quote & Pembelian Idempoten (`/api/purchase/quote` & `/api/purchase/commit`)**:
   - `POST /api/purchase/quote { option, use_decoy (default true), decoy_variant ("v1"|"v2"), simulate_amount_mismatch }` membuat `quote_id` (`qt_...`) berisi paket target dan item decoy (harga total = target + decoy), lalu menyimpannya di tabel `quote`.
   - `POST /api/purchase/commit { quote_id }` bersifat idempoten: bila `quote_id` sudah punya baris di `purchase`, server mengembalikan `idempotent_replay: true` dengan data pembelian yang sama.
   - Di Live, commit menjalankan settlement 3 langkah: `misc/api/v8/utility/intercept-page` -> `payments/api/v8/payment-methods-option` -> `payments/api/v8/settlement-multipayment` dengan tanda tangan HMAC-SHA512 `computeXSignaturePayment`. Di Sandbox dipakai `executeSettlement` ke `/payments/api/v8/settlement-balance`.
   - Jika upstream mengembalikan `Bizz-err.Amount.Total=<n>`, commit melakukan tepat satu retry dengan nominal `<n>` lalu menyimpan `retried_with_server_amount`.
   - Saldo Sandbox dicek sebelum commit; update saldo dan insert `purchase` dilakukan dalam satu transaksi `BEGIN IMMEDIATE`.
   - Riwayat: `GET /api/purchase/history`, `GET /api/billing/history`, `GET /api/billing/invoices`, `GET /api/family`.

### C. Pemantauan Kuota Sentry (`SettingsView.tsx`, `/server/sentry.ts`)
- Diaktifkan manual dari Pengaturan > Sentry Monitor via `POST /api/sentry/start { interval_sec (default 5, clamp 1–300), row_cap (default 120, clamp 10–2000) }`. Worker berjalan single-instance, mengambil kuota utama/lokal/aplikasi/telepon (Live via `fetchLivePackages`, Sandbox via `pollQuotaDetails`), dan menyimpan sampel ke tabel `sentry_sample`.
- Berhenti otomatis saat jumlah sampel mencapai `row_cap` (`auto_stopped`). Endpoint lain: `POST /api/sentry/stop`, `GET /api/sentry/status`, `DELETE /api/sentry/samples`, `GET /api/sentry/export` (JSONL). UI merender grafik dari sampel tersebut.

### D. Ekstraktor Cardamom (`CardamomExtractorPanel.tsx` di halaman Login, `/server/cardamom.ts`)
- Menerima unggahan APK atau arsip ZIP/XAPK berisi APK (`POST /api/cardamom/extract`, body biner dengan header `X-File-Name` dan `X-Abi`) atau URL (`POST /api/cardamom/extract-url`).
- Alur: ekstrak sertifikat penandatangan APK (v1 PKCS#7 atau APK Signing Block v2/v3) -> temukan `libcardamom.so` (prioritas ABI yang diminta, fallback `arm64-v8a`) -> parse ELF64 -> temukan simbol JNI `Java_com_myxlultimate_core_spice_Cardamom_*` -> decode literal getter AArch64 -> dekripsi AES-256-CBC dengan `key = sha256(base64(DER cert))[:32]` dan tiga varian IV (`sha256(ivStr)[:16]` dengan `encode(key)` awal 10, penuh, atau akhir 10) -> pilih varian dengan hasil terbanyak -> cocokkan dengan env.
- Hasil disimpan ke `cardamom_extraction` (riwayat, ekspor JSON/TXT/ENV, hapus), dapat di-*apply* ke `runtime_override`, diimpor sebagai config (`/api/cardamom/import-config`), atau dipakai untuk mengganti mode upstream (`/api/cardamom/upstream-mode`). Endpoint status: `/api/cardamom/history`, `/api/cardamom/history/:id`, `/api/cardamom/runtime-status`, `/api/cardamom/runtime-reset`.

### E. Pengaturan, Ekspor Sesi, & Katalog Endpoint (`SettingsView.tsx`)
- **Perangkat & Sesi** (`GET /api/settings/device`): info perangkat, status penyimpanan token, metrik refresh, statistik DB, status env/upstream. Aksi: `POST /api/settings/device/regenerate`, `POST /api/settings/refresh-test` (10 request paralel -> uji single-flight refresh), `GET /api/settings/upstream-status`.
- **Ekspor Kredensial**: `GET /api/settings/export/refresh-token` (unduh `refresh_token_*.json`), `GET /api/settings/export/env-json` (unduh `env.json`), `GET /api/settings/export/data` (gabungan data sesi + env).
- **Inspeksi Vektor Kripto** (`GET /api/settings/crypto-vector`): pratinjau bentuk plaintext `ax.fp`, `ax_device_id` MD5, preview `xdata` + `xtime`, preview HMAC-SHA512 `x-signature`, dan daftar header upstream.
- **Katalog Endpoint** (`GET /api/endpoints?q=&modul=&filter=&limit=&offset=`): membaca `public/assets/aistudio/api_endpoints_ebcfd840.csv` (523 baris) dengan filter `all`, `v9_on_v8`, `empty_base`, `wildcard`, `duplicate`.
- Navigasi utama UI: Beranda, Beli, Riwayat, Pengaturan (sub-tab Perangkat & Sesi, Sentry Monitor, Katalog Endpoint); Login memuat panel Cardamom.
