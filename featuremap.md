# ME-WEB FEATURE MAP & SYSTEM DOCUMENTATION

Dokumentasi ini menjelaskan secara mendalam fitur, alur kerja (*workflows*), fungsi bisnis, dan spesifikasi arsitektur dari aplikasi **me-web** (porting dari `me-cli-sunset`).

---

## 1. Ringkasan Arsitektur & Teknologi
- **Frontend**: React SPA (Vite + TypeScript + Tailwind CSS v4), Flat Metal Chrome Glass UI (*zero blur, zero gradients, clean machined edges*).
- **Backend**: Node.js + Express (`server.ts`) terintegrasi dengan middleware Vite dalam mode pengembangan.
- **Database**: SQLite lokal (`data/me-web.sqlite` via `better-sqlite3`) untuk menyimpan akun, token terenkripsi AES-256-GCM, sesi web, riwayat pembelian, quote, sampel Sentry, dan data Cardamom.

---

## 2. Katalog Fitur & Alur Kerja Utama

### A. Autentikasi & Manajemen Sesi (`LoginView.tsx`, `/server/upstream.ts`, `/server/db.ts`)
1. **Login OTP SMS**:
   - Pengguna memasukkan nomor MSISDN. Backend mengirim tantangan OTP (di Sandbox memberikan hint `248910`, di Live memanggil API CIAM upstream).
   - Setelah OTP diverifikasi, backend membuat *web session* dan mengenkripsi token autentikasi (`access_token`, `id_token`, `refresh_token`) ke database SQLite.
   - Master key enkripsi token disimpan secara persisten di `data/.token_master.key` agar token tetap dapat didekripsi setelah server di-*restart*.
2. **Pemulihan Sesi Otomatis (`/api/auth/restore`)**:
   - Jika *refresh token* tersimpan di database, pengguna dapat melakukan pemulihan 1-klik tanpa perlu meminta OTP ulang.
   - Kredensial token (`session_token` & `csrf`) disimpan di memori klien dan disinkronkan ke `localStorage` (`meweb_session_token`) agar peramban tidak kehilangan sesi saat di-*reload*.
3. **Impor `refresh_token.json` & `env.json`**:
   - Pengguna dapat mengunggah atau menempel isi `refresh_token.json` dan `env.json` melalui panel Login atau Pengaturan untuk langsung mengambil alih sesi upstream.
4. **Sinkronisasi Perangkat (`ax.fp` & User-Agent)**:
   - Sesi terikat pada sidik jari perangkat (`ax.fp` yang dihitung via AES-CBC dengan `AX_FP_KEY` dan User-Agent). Jika terdeteksi perbedaan (*mismatch*), tombol "Sinkronkan UA & ax.fp" tersedia untuk menyamakan profil perangkat.

### B. Katalog Paket, Pencarian Family Code, & Pembelian (`BuyView.tsx`)
1. **Katalog Segmen & Pencarian**:
   - Menampilkan daftar paket berdasarkan segmen upstream (`ALL`, `XTRA`, `AKRAB`, `EDU`, `ROAM`) dengan pencarian teks langsung.
2. **Pencarian & Lookup Family Code (249 Entri)**:
   - Mengintegrasikan berkas CSV `public/assets/aistudio/dump_0209030d.txt` (249 family code unik).
   - Pengguna dapat mengetik nama paket atau menempel UUID `family_code` kustom.
   - Endpoint `/api/store/family-lookup` secara otomatis memanggil upstream `api/v8/xl-stores/options/list` (dengan fallback parameter `is_enterprise` dan `migration_type`) untuk memuat daftar varian dan opsi paket secara akurat.
3. **Quote & Pembelian Idempoten (`/api/purchase/quote` & `/api/purchase/commit`)**:
   - Setiap pembelian diawali dengan pembuatan *quote* (`quote_id`) yang menyertakan paket target dan item *decoy* (pilihan V1 atau V2) untuk memastikan transparansi harga.
   - Saat di-*commit*, backend melakukan eksekusi settlement multi-langkah (`intercept-page` -> `payment-methods-option` -> `settlement-multipayment`) lengkap dengan tanda tangan HMAC-SHA512 (`computeXSignaturePayment`).
   - Mendukung penanganan otomatis percobaan ulang tunggal (*single retry*) jika upstream mengembalikan galat `Bizz-err.Amount.Total=<n>` (Spesifikasi §7).
   - Kunci *idempotency* (`quote_id`) mencegah transaksi ganda meskipun pengguna melakukan klik ganda atau *retry*.

### C. Pemantauan Kuota Sentry (`HomeView.tsx`, `/server/sentry.ts`)
- Berjalan di latar belakang untuk melakukan *polling* kuota utama, kuota lokal, kuota aplikasi, dan telepon.
- Menyimpan sampel time-series ke SQLite dan merender grafik pemantauan kuota real-time.

### D. Ekstraktor Cardamom (`CardamomExtractorPanel.tsx`, `/server/cardamom.ts`)
- Menganalisis berkas APK atau `.so` Cardamom (`libcardamom.so`), mengurai tabel string ELF/SO, mendekripsi kunci enkripsi menggunakan RSA/AES, dan memvalidasi kecocokan variabel lingkungan (`env.json`).

### E. Ekspor Sesi & Pengaturan Perangkat (`SettingsView.tsx`)
- **Ekspor Kredensial**: Tombol instan untuk mengunduh atau menyalin `refresh_token.json` dan `env.json` langsung dari SQLite dan konfigurasi runtime aktif.
- **Inspeksi Vektor Kripto**: Menampilkan pratinjau bentuk plaintext `ax.fp`, preview `xdata`, `xtime`, dan HMAC-SHA512 `x-signature` untuk keperluan audit keamanan.
