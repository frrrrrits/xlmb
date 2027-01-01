# Riset Family Code myXL 9.6.0 (XAPK APKPure)

Catatan riset statis untuk mencari **package family code** baru dari APK myXL 9.6.0 (versionCode `1249`) dan membandingkannya dengan direktori lama di `public/assets/aistudio/dump_0209030d.txt` (249 family code).

## 1. Artefak yang Diteliti

- XAPK: `myXL - XL, PRIORITAS & HOME_9.6.0_APKPure.xapk`
  - Ukuran: `165.495.427` byte
  - SHA-256: `7bb974089fcbc6b35e94dfb9c9e0795cf5e9d32866982c99bcb30766a1d57da6`
  - Isi: `com.apps.MyXL.apk` (base), `config.arm64_v8a.apk`, `config.xxhdpi.apk`, `manifest.json`
- Base APK diekstrak ke `/tmp/kilo/myxl_apk/`; dex ke `/tmp/kilo/myxl_dex/`; split APK di `/tmp/kilo/myxl_xapk/`.
- Baseline lama: `public/assets/aistudio/dump_0209030d.txt` — 249 family code unik format `"nama","uuid"`.
- Tool: `strings`, `unzip`, Python, `androguard==4.1.4` untuk parsing DEX. REA Android class/string search tidak tersedia karena `REA_JADX_MCP_JAR` belum di-set.

## 2. Ringkasan Temuan

Di APK 9.6.0, sumber family code statis yang ditemukan berada di:

- `assets/checkversion.json` — konfigurasi navigasi/deep link (`navigations[]` dengan `action_param` berisi UUID dan `action_type` `PLP`/`PROMO`).
- `res/xml/remote_config_default.xml` — salinan default remote config dengan UUID yang sama.
- String pool `classes7.dex`, `classes8.dex`, `classes9.dex` — sebagian UUID tersebut juga muncul di dex, termasuk kandidat yang tidak ada di config.

Dari kedua berkas konfigurasi terdapat **13 UUID unik** yang dipakai sebagai `action_param`:

- **6 sudah ada** di dump lama.
- **7 belum ada** di dump lama: **6 PLP family-code kandidat (keyakinan tinggi)** + **1 aksi `PROMO` (bukan family code)**.
- Analisis DEX menemukan **2 kandidat tambahan DEX-only (keyakinan sedang/rendah)**.

### 2.1 Kandidat family code baru — keyakinan tinggi (PLP)

| # | UUID | Konteks di `checkversion.json` | Tipe aksi | Bukti DEX | Keyakinan |
|---|------|-------------------------------|-----------|-----------|-----------|
| 1 | `032f79dc-cd2a-4f91-b83d-33b5896fb7de` | `HOMESATU` / `QUOTA_DETAIL_CHANGE_PLAN` (`is_corporate:false`) | `PLP` | `classes9.dex` — `Lcz0/a;w` | Tinggi |
| 2 | `abf5f0ca-8513-4b47-ab64-81b2c1bc625b` | `PASCABAYAR` / `LOW_QUOTA_DATA`, `LOW_QUOTA_VOICE`, `LOW_QUOTA_TEXT` | `PLP` | `classes9.dex` — `Lcz0/a;s` | Tinggi |
| 3 | `f7ff1d5f-a16a-48ec-b083-306c84491358` | `PRIORITAS` / `LOW_QUOTA_TEXT`, `LOW_QUOTA_VOICE` | `PLP` | `classes9.dex` — `Lcz0/a;s` | Tinggi |
| 4 | `155faee2-ca22-4b24-b10f-4e16104225cb` | `PRIORITAS` / `FAMPLAN_BUY_PACKAGE` | `PLP` | `classes9.dex` — `Lcz0/a;q`; juga dipakai di kode analytics/navigasi family-plan | Tinggi |
| 5 | `3a8b57fc-9eba-4bad-908b-03dd2421da26` | `SATULITE` / `FAMPLAN_ADD_BOOSTER` | `PLP` | Hanya remote config + checkversion; tidak ada di DEX | Tinggi sebagai action param PLP |
| 6 | `c5dbcb2d-31cc-462c-afe8-b3a767c6d404` | `PREPAID` / `AKRAB_ADD_ON` | `PLP` | `classes9.dex` — `Lcz0/a;f` | Tinggi |

### 2.2 Kandidat DEX-only — keyakinan sedang/rendah

| UUID | Bukti DEX | Catatan |
|------|-----------|---------|
| `c6287636-b511-4292-bd3b-a0b0678db6a8` | `classes9.dex` — `Lcz0/a;o` | Berpasangan dengan old `5452eed8-...`; terlihat seperti varian corporate/non-corporate untuk aksi navigasi kuota/booster. Tidak ada di remote config default; mapping kategori/subtype belum terkonfirmasi. |
| `d018a3ad-172f-433c-b291-f574f4b6fbad` | `classes9.dex` — `Lcz0/a;o` | Sama seperti di atas; kandidat baru, belum high-confidence family code. |

### 2.3 Family code lama yang muncul di sumber yang sama

| UUID | Nama di dump lama | Konteks / bukti |
|------|-------------------|-----------------|
| `6e469cb2-443d-402f-ba77-681b032ead6a` | Akrab | `SHARING_BUY_FAMPLAN`, `FAMPLAN_BUY_PACKAGE`, dll. |
| `3ccc4312-1d70-4fd9-a602-5ad440a6986f` | Hot Items | `PRIORITAS` / `LOW_QUOTA_DATA` |
| `5452eed8-91f3-4e9c-b7bb-0985759d5440` | Booster Akrab | `FAMPLAN_ADD_BOOSTER`; dipakai bersama kandidat DEX-only di `Lcz0/a;o` |
| `91a2bc04-be5c-43a9-854d-fbab1694519b` | myPRIO X Unlimited | `PRIORITAS` / `PAYMENT_METHOD_CHANGE` |
| `ebdb4ebe-cb58-4e55-927b-8f1bba44b5a6` | BIZ Optimus | `PRIORITAS` / `QUOTA_DETAIL_UPGRADE_PLAN` |
| `fb1e4476-c9fe-4012-9907-3ccc65e4ba2b` | BIZ On | `BIZ_ON` / `BIZ_ON_BUY_PACKAGE` |
| `9bab710b-6bcb-486b-980f-46f434c31bc4` | BIZ Prepaid | Ditemukan juga di DEX |
| `e0f9605b-5dad-486e-a378-cf40d5b7f2ba` | — | Fragment QuotaDetail; lama, bukan family code |

### 2.4 UUID baru yang BUKAN family code

- `80650dec-8515-4078-9f2e-487adf6a62fa` — `PREPAID`/`AXISTRIAL` `XCF_PROMO_DETAIL` bertipe `PROMO`; **promo action, bukan PLP/family code**.
- `61e02303-2655-49ed-b01b-11fa5ea517e6`, `f15af3d1-dbfb-4ac1-a9f0-c4ab56bf5b8b` — `PackageFamilyListPage.Jb` membandingkan dengan `MenuStoreItem.getStoreMenuCode()`; **store menu code**.
- `32c60eda-c25b-48df-b398-5450c0be1ba8` — `StoreLandingPage.Jc` membandingkan dengan `getStoreMenuCode()`; juga dipakai di `h71/a.a`; **store menu code**.
- `5938fe13-1518-4c3d-a1b8-7b05cab14a0c` — `ProductBebasPuasPage.Ea()` membaca `packageCategoryCode` dan membandingkannya; **package category code**.
- `0997a8b2-b2a1-433b-8885-cee6980a2344` — `DashboardLandingPage.fr` membandingkan dengan `PackageFamily.getPackageCategoryCode()`; **category code**.
- `d4592cd3-1237-4cc3-9fbc-9b0f8357cd06`, `d4c13bfa-f722-4c0f-a23d-3a1cc050d82f`, `290bb241-2dc3-4e97-8138-f241e39286ca`, `ab107ef1-7fe4-47b7-8be9-0baedbadd953` — `DashboardLandingPage.vs` fragment/route IDs.
- `6085b2e5-d030-4dd5-8abe-75a7d5905457` — `Ltq/i.<init>` analytics event ID.
- `0d5dafd8-d08f-4093-bdbd-4e47f0fe3330` — nilai di `lib/arm64-v8a/libbarhopper_v3.so`; kemungkinan build/native ID.
- Excluded lain: OAuth key `258EAFA5-E914-47DA-95CA-C5AB0DC85B11`, zero UUID, CDN image UUIDs di `classes6.dex`, URL dokumen Yuque, `urn:uuid:`, placeholder test, ID Lottie/menu/mock/loading.

## 3. Bukti Alur & Kontrak API

Dari string dex dan `server/liveClient.ts`:

- Family list: `api/v8/xl-stores/families`
  - Request: `{ migration_type, is_enterprise, is_shareable, package_category_code, with_icon_url, is_migration, lang }`
  - Response dipetakan ke `family_code = x.code || x.family_code`; `package_options` dibaca dari `x.package_options`.
- Lookup by code: `api/v8/xl-stores/options/list` / `api/v8/xl-stores/options/search/family-list` dengan parameter `package_family_code`.
- Endpoint lain yang ditemukan di dex: `/api/v9/xl-stores/options/search`, `/api/v9/xl-stores/options/list`, `/api/v8/xl-stores/options/detail`, `/api/v8/xl-stores/options/addons`, `/api/v8/xl-stores/options/recommendation`.
- Model/DB Android: `PackageFamily(packageFamilyCode=...)`, `PackageFamilyDto(packageFamilyCode=...)`, tabel Room `package_family` dengan `PRIMARY KEY(packageFamilyCode)`.
- Autentikasi: request ke gateway live memerlukan `Authorization: Bearer <idToken>`, `x-api-key`, `x-signature` (HMAC-SHA512), `x-signature-time`, `User-Agent`, dan `x-request-id`; tidak bisa dilakukan tanpa sesi login live yang valid.

## 4. Inventory UUID Lain di Assets

Total UUID unik yang terkumpul dari assets/resource config: **53**. Selain 13 UUID family/promo di config, 40 UUID lainnya non-family:

| File | Jumlah UUID | Klasifikasi |
|------|-------------|-------------|
| `assets/prepaid_quick_menu.json` | 16 | ID menu / `menu_group` (action `AP_OPEN_APP`, `PFP`) |
| `assets/splash_logo_animation.json` | 8 | ID internal Lottie/animasi |
| `res/raw/ciam_loading_{home,postpaid,prepaid,satu}.json` | 6 | ID internal Lottie loading |
| `assets/entry_screen.json` | 4 | ID konfigurasi layar onboarding |
| `assets/Griver/appx.json` | 3 | ID mini-program Griver |
| `assets/mock_json/vouchers*.json` | 3 | ID contoh voucher |

Contoh UUID non-family dari assets: `a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d`, `c0ffee00-1234-4abc-9def-0123456789ab`, `2a1f3d47-8c2b-4e5f-9a10-3b4c5d6e7f80`.

## 5. Cakupan & Metodologi

- Old dump: 249 UUID unik.
- Base + split APK: 123 UUID unik; 115 di antaranya tidak ada di old dump.
- DEX-only: 67 UUID unik; 60 tidak ada di old dump. Mayoritas adalah CDN, OAuth, zero UUID, test, menu, category, route, atau analytics ID.
- `remote_config_default.xml` + `checkversion.json`: 13 UUID — 6 old, 7 new (6 PLP family + 1 promo).
- `resources.arsc` base dan `config.xxhdpi`: tidak ada UUID yang cocok (ASCII maupun UTF-16).
- `config.arm64_v8a`: hanya `0d5dafd8-...` (native ID, bukan family code).
- Subagent deep scan tidak mengubah file workspace, server, atau database.

## 6. Verifikasi & Keterbatasan

- Nama paket untuk 6 kandidat baru + 2 kandidat DEX-only **belum terverifikasi**; konteks baru sebatas kategori deep link (`QUOTA_DETAIL_CHANGE_PLAN`, `LOW_QUOTA_*`, `FAMPLAN_*`, `AKRAB_ADD_ON`) dan pemakaian kelas DEX.
- Verifikasi dinamis membutuhkan login live (OTP MSISDN) lalu lookup per kode:
  - lewat server me-web: `GET /api/store/family-lookup?family_code=<uuid>` (mode live memanggil upstream `api/v8/xl-stores/options/list`), atau
  - langsung ke gateway live dengan `idToken` dan signature.
- Kandidat `80650dec-8515-4078-9f2e-487adf6a62fa` sudah dikeluarkan dari daftar family code karena bertipe aksi `PROMO`.
- Semua temuan di atas statis dari APK 9.6.0; belum ada panggilan API live yang mengubah state.
