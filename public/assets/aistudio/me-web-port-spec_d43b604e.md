# Spesifikasi Port: `me-cli-sunset` → Rust + React SSR

Sumber: `https://github.com/purplemashu/me-cli-sunset` (archived 28 Nov 2025) dan `api_endpoints.csv` (523 baris endpoint).

---

## 1. Keputusan terkunci

| Keputusan | Isi |
|---|---|
| UI | React + TypeScript, SSR |
| Backend | Rust (`axum`) |
| Database | SQLite (`sqlx`) |
| CLI | tidak diporting |
| Akun | satu akun per instance |
| Sentry | diporting ke web |
| Decoy | aktif secara default |

### Konsekuensi yang mengikuti otomatis

1. **React SSR + Rust = dua runtime.** Default: Rust memegang sesi dan token, React hanya membaca HTML/JSON yang sudah diotorisasi. Alternatif: server SSR memegang cookie dan memanggil Rust lewat jaringan internal dengan shared secret.
2. **CLI tidak diporting → oracle hilang.** Rekaman trafik dari CLI lama harus dibuat **sebelum** port dimulai. Tanpa itu "mirip" hanya diklaim, tidak dibuktikan.
3. **Satu akun + SQLite** cocok: satu proses, satu file, tanpa isolasi antarpengguna. Tetap ada tabel `account` (boleh satu baris) supaya tidak ada state global di variabel.
4. **Decoy aktif default** menaikkan standar bukti: halaman konfirmasi, saldo sebelum/sesudah, kunci anti-dobel, log jumlah terkirim.
5. **Sentry di web** bukan menu, tapi background job: start/stop, interval, cap ukuran, single-instance lock, halaman grafik.

---

## 2. Arsitektur

```
me-web/
  crates/
    core/          domain + state machine + trait (Upstream, TokenStore, Clock, Recorder)
    upstream/      ACL XL: CIAM + gateway + kripto (xdata, x_signature, ax.fp)
    storage/       SQLite (sqlx): akun, token terenkripsi, decoy cache, riwayat, sentry log
    api/           axum: rute, sesi cookie, CSRF, rate limit
    jobs/          sentry poller, token refresher (single-flight)
  web/             React + TS (SSR framework), hanya bicara ke crates/api
  testkit/         vektor kripto, cassette, differensial
```

Alur aplikasi:

```
Env -> SessionRestore (refresh_token.json + ax.fp + UA sama) -> Menu
                    \-> LoginOtp (CIAM otp -> token)         -> Menu
Menu -> Package / Store / Billing / Family / History / Settings
Menu -> Sentry job (poller kuota) -> SQLite -> halaman monitor
Menu -> Purchase (target + decoy) -> konfirmasi -> settlement -> catat
```

State machine eksplisit (`enum AppState`), satu transisi per aksi, tanpa `if` bersarang.

---

## 3. Lapisan upstream (dari kode sumber)

Request (`app/client/engsel.py`):

- Body dienkripsi menjadi `{ "xdata": ..., "xtime": ... }`.
- `x_signature` dihitung dari `(id_token, method, path, sig_time_sec)`.
- Header wajib: `x-api-key`, `authorization: Bearer <id_token>`, `x-hv: v3`, `x-signature-time`, `x-signature`, `x-request-id` (uuid), `x-request-at` (timestamp gaya Java), `x-version-app: 8.9.0`, `user-agent`.
- Respons didekripsi. Gagal dekripsi → kembalikan body mentah (perilaku lama).

CIAM (`app/client/ciam.py`, bergaya Keycloak):

- `GET /realms/xl-ciam/auth/otp?contact=<msisdn>&contactType=SMS`
- `POST /realms/xl-ciam/protocol/openid-connect/token` (`grant_type=password`, `contactType=SMS`)
- Refresh: `grant_type=refresh_token`. Bila `400 Session not active` → `extend-session` → OTP `contactType=DEVICEID` dengan `exchange_code`.
- `GET /realms/xl-ciam/auth/extend-session?contact=<base64 subscriber_id>&contactType=DEVICEID`

Kripto perangkat (`app/client/encrypt.py`):

- `ax.fp` = base64(AES-CBC(key = `AX_FP_KEY`, IV = 16 byte nol, plaintext = `manufacturer|model|lang|resolution|tz_short|ip|font_scale|Android <release>|msisdn`)).
- `ax-device-id` = `md5(ax.fp)`.
- `ax.fp` di-generate otomatis bila belum ada, lalu disimpan ke file.

Env yang dipakai: `API_KEY`, `AES_KEY_ASCII`, `AX_FP_KEY`, `ENCRYPTED_FIELD_KEY`, `BASE_API_URL`, `BASE_CIAM_URL`, `BASIC_AUTH`, `UA`.

Catatan: `ensure_api_key()` di repo publik mengembalikan konstanta, dan `verify_api_key()` selalu `True`. `API_KEY` adalah identitas klien, bukan autentikasi.

---

## 4. Skema SQLite

```sql
account(id, number, subscriber_id, subscription_type, created_at);
device(id, ax_fp, ax_device_id, user_agent, generated_at, is_active);
token(account_id, access_token_enc, id_token_enc, refresh_token_enc, expires_at, updated_at);
decoy(name, option_code, price, fetched_at);
purchase(id, account_id, target_option, decoy_option, amount_sent, server_amount,
         status, raw_response, created_at);
sentry_sample(id, captured_at, quotas_json);
web_session(id, account_id, csrf, created_at, last_seen_at);
```

- Kolom `*_enc` = AES-GCM, kunci dari env atau OS keyring.
- `ax.fp` disimpan polos (bukan rahasia) supaya bisa dibandingkan di UI.
- Hapus data sensitif saat logout.

---

## 5. Rute Rust (API internal)

```
GET  /auth/state            -> { needs_otp, has_refresh, fp_matches }
POST /auth/otp/request      { msisdn }
POST /auth/otp/submit       { code }
POST /auth/restore          (pakai refresh token tersimpan)
POST /auth/logout

GET  /me                   -> nomor, tipe, saldo, expired, poin, tier
GET  /packages             -> paket aktif + kuota
GET  /store/{segments,families,options}
GET  /billing/{history,invoices}
GET  /family

POST /purchase/quote        { option, use_decoy } -> { target, decoy, total }
POST /purchase/commit       { quote_id }          -> idempoten
GET  /purchase/history

POST /sentry/{start,stop}
GET  /sentry/status
GET  /sentry/export

GET  /settings/device
POST /settings/device/regenerate
```

`/purchase/commit` idempoten lewat `quote_id` unik: retry mengembalikan hasil yang sama, bukan membeli dua kali.

---

## 6. UI React (TypeScript, SSR)

Navigasi maksimal lima tujuan, kedalaman maksimal dua level.

- **Login**: nomor, OTP, atau "pulihkan sesi" (menampilkan apakah `ax.fp` cocok).
- **Beranda**: nomor, tipe langganan, saldo, aktif sampai, poin/tier, tombol aksi utama.
- **Beli**: pencarian → family → varian → opsi → konfirmasi (target, decoy, total).
- **Riwayat**: transaksi, status, detail mentah (collapsible).
- **Pengaturan**: sidik jari perangkat, sesi, sentry monitor, logout.

Prinsip: tampilkan hanya yang menjadi tujuan aplikasi (saldo, paket, harga, status transaksi).

---

## 7. Decoy

```
quote  = harga target + harga decoy
items  = [target(token_confirmation), decoy(token_confirmation)]
commit = settlement(overwrite_amount = quote)
bila "Bizz-err.Amount.Total=<n>" -> kirim ulang dengan n, sekali
catat  = { amount_sent, server_amount, status, raw }
```

- Sumber: `app/service/decoy.py`, `app/menus/purchase.py`.
- `token_confirmation_idx` membedakan varian (v1/v2). Varian wajib diidentifikasi dan didokumentasikan sebelum memilih default.
- Default aktif hanya sah bila tes membuktikan tidak ada pembelian ganda.

---

## 8. Sentry

Dari `app/service/sentry.py`: loop tiap 1 detik memanggil `api/v8/packages/quota-details`, menulis JSONL.

Versi web:

- Background job, interval konfigurabel (default 5 detik, minimal 1).
- Start/stop dengan single-instance lock; tombol tidak bisa dobel-start.
- Simpan ke `sentry_sample`, cap jumlah baris, auto-stop.
- Halaman grafik pemakaian kuota, ekspor JSONL.

---

## 9. Daftar endpoint

Lampiran `api_endpoints.csv`: **523 baris, 484 URL unik, 22 duplikat, 39 modul, 12 baris `v9` di atas `base_url` `v8`, 20 `base_url` kosong, 19 wildcard `/{url}`**.

Kolom: `verb,path,url,url_kind,base_url,modul,repo,interface,method,dex,params,headers`.

Kelompok terbesar:

| Modul | Baris |
|---|---|
| service_auth | 77 |
| service_payment | 74 |
| service_user | 44 |
| service_package | 30 |
| service_family_plan | 28 |
| service_billing | 28 |
| service_voucher | 20 |
| service_family_hub | 19 |
| service_store | 18 |
| service_loyalty_tiering | 17 |
| service_suprise_event | 16 |
| service_resources | 15 |
| service_config | 14 |
| (modul kosong) | 13 |
| service_biz_on | 12 |
| service_modem | 9 |
| service_roaming | 8 |
| service_prio_club | 7 |
| service_inbox | 7 |
| service_biz_optimus | 7 |
| service_axis | 6 |
| (core API: g5) | 6 |
| service_topup | 5 |
| service_homebook | 5 |
| service_spend_limit | 4 |
| service_pay_in_retail_outlet | 4 |
| service_offer | 4 |
| service_loyalty | 4 |
| service_fun | 4 |
| service_upfront | 3 |
| service_referral | 3 |
| service_guest | 3 |
| service_transaction | 2 |
| service_notification | 2 |
| service_lock_unloced | 2 |
| service_pin | 1 |
| service_dashboard | 1 |
| (core API: bx0) | 1 |

Daftar 523 baris lengkap ada di CSV. CSV adalah **indeks**, bukan spesifikasi: setiap `(interface, method, dex)` harus diverifikasi ke APK.

---

## 10. Prompt final

> **Port `me-cli-sunset` ke Rust + React SSR.**
>
> Stack terkunci: Rust (`axum`) sebagai API dan pemilik sesi, React + TypeScript SSR sebagai UI, SQLite (`sqlx`), satu akun per instance, tanpa CLI, sentry diporting, decoy aktif default.
>
> **Fase 0 — oracle (sebelum kode)**: rekam HAR/mitmproxy dari CLI lama untuk flow OTP, restore, profile, saldo, daftar paket, detail paket, pembelian, riwayat. Bekukan sebagai cassette. Verifikasi `interface`/`method`/`dex` dari CSV ke APK dengan `jadx`.
>
> **Fase 1 — kripto**: implementasi `xdata`, `x_signature`, `ax.fp`, `ax-device-id = md5(ax.fp)`. Buktikan dengan vektor hex dari implementasi Python: output byte-identik.
>
> **Fase 2 — upstream ACL**: header lengkap seperti kode lama; respons didekripsi, gagal dekripsi → body mentah. CIAM OTP, token, `extend-session` + `DEVICEID`.
>
> **Fase 3 — sesi**: restore dari refresh token tersimpan bila `ax.fp` dan UA sama; kalau tidak, OTP. Refresh otomatis skew 300 detik, single-flight, rotasi disimpan, persist atomik. Token terenkripsi AES-GCM di SQLite.
>
> **Fase 4 — domain**: state machine `Env -> (Restore | LoginOtp) -> Menu`; menu Beranda, Paket, Beli, Riwayat, Pengaturan. Tidak ada tipe upstream yang bocor ke domain atau template.
>
> **Fase 5 — pembelian**: quote (target + decoy) → konfirmasi → commit idempoten. Retry `Bizz-err.Amount.Total` sekali dengan total dari server. Catat `amount_sent`, `server_amount`, status, respons mentah. Identifikasi varian decoy v1/v2 sebelum memilih default.
>
> **Fase 6 — sentry**: job poller kuota, interval konfigurabel, start/stop, cap baris, grafik, ekspor JSONL.
>
> **Fase 7 — bukti**: (a) vektor kripto lolos; (b) laporan diferensial request per endpoint; (c) seluruh cassette replay pass; (d) 10 request paralel → tepat 1 refresh; (e) `ax.fp` sama → restore masuk, beda → OTP ditawarkan; (f) tes decoy: tidak ada pembelian ganda; (g) matriks 523 endpoint → handler → tes; (h) grep PII di log = nol.
>
> **Aturan**: rahasi dari env/keyring, tidak pernah di-log; redaksi NIK, KK, MSISDN, token; jangan menormalkan ketidakkonsistenan upstream (termasuk `v9` di atas `base_url` `v8`).

---

## 11. Batas dan risiko

- Repo sumber archived; API upstream bisa berubah tanpa kode lama menyesuaikan.
- `ax.fp` adalah identitas perangkat: generate ulang = sesi lama berhenti berlaku.
- Decoy menyentuh uang nyata; default aktif harus disertai bukti anti-dobel.
- NIK, KK, MSISDN, token adalah data pribadi: redaksi di log, enkripsi di storage, hapus saat logout.
- Dokumentasi ini tidak memutuskan framework SSR React (Next.js, TanStack Start, Remix); pilihan itu tidak mengubah arsitektur Rust.
