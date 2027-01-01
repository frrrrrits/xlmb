import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { buildAxFingerprint, decryptSecret, encryptSecret } from './crypto.ts';
import {
  guessEnvVarByGetter,
  type CardamomExtractionOutput,
  type CardamomKeyResult,
  type CardamomMeta,
} from './cardamom.ts';
import {
  clearRuntimeOverridesMemory,
  getRuntimeConfig,
  getRuntimeOverrideStatus,
  isLiveUpstreamReady,
  replaceRuntimeOverrides,
  setRuntimeUpstreamMode,
  type RuntimeOverrideEntry,
  type RuntimeOverrideStatus,
} from './runtimeConfig.ts';
import type {
  DeviceInfo,
  PurchaseRecord,
  QuotaBenefit,
  SentrySample,
} from './types.ts';

const DB_FILE = path.resolve(process.cwd(), process.env.SQLITE_PATH || 'data/me-web.sqlite');
fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });

export const db = new DatabaseSync(DB_FILE);

db.exec(`PRAGMA journal_mode = WAL;`);
db.exec(`PRAGMA foreign_keys = ON;`);

// Spec §4 SQLite schema + quote table for strict server-side idempotent purchase commits
db.exec(`
  CREATE TABLE IF NOT EXISTS account (
    id TEXT PRIMARY KEY,
    number TEXT NOT NULL,
    subscriber_id TEXT NOT NULL,
    subscription_type TEXT NOT NULL,
    balance INTEGER NOT NULL DEFAULT 0,
    expired_at TEXT NOT NULL,
    points INTEGER NOT NULL DEFAULT 0,
    tier TEXT NOT NULL DEFAULT 'Blue',
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS device (
    id TEXT PRIMARY KEY,
    ax_fp TEXT NOT NULL,
    ax_device_id TEXT NOT NULL,
    user_agent TEXT NOT NULL,
    manufacturer TEXT NOT NULL,
    model TEXT NOT NULL,
    android_release TEXT NOT NULL,
    generated_at TEXT NOT NULL,
    is_active INTEGER NOT NULL DEFAULT 1
  );

  CREATE TABLE IF NOT EXISTS token (
    account_id TEXT PRIMARY KEY,
    access_token_enc TEXT NOT NULL,
    id_token_enc TEXT NOT NULL,
    refresh_token_enc TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (account_id) REFERENCES account(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS decoy (
    name TEXT PRIMARY KEY,
    option_code TEXT NOT NULL,
    price INTEGER NOT NULL,
    variant TEXT NOT NULL,
    token_confirmation TEXT NOT NULL,
    fetched_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS quote (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    target_option TEXT NOT NULL,
    target_name TEXT NOT NULL,
    target_variant TEXT NOT NULL,
    target_price INTEGER NOT NULL,
    decoy_option TEXT,
    decoy_name TEXT,
    decoy_price INTEGER NOT NULL DEFAULT 0,
    decoy_variant TEXT NOT NULL,
    use_decoy INTEGER NOT NULL DEFAULT 1,
    simulate_amount_mismatch INTEGER NOT NULL DEFAULT 0,
    total_amount INTEGER NOT NULL,
    balance_before INTEGER NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS purchase (
    id TEXT PRIMARY KEY,
    quote_id TEXT NOT NULL UNIQUE,
    account_id TEXT NOT NULL,
    target_option TEXT NOT NULL,
    target_name TEXT NOT NULL,
    decoy_option TEXT,
    decoy_name TEXT,
    decoy_variant TEXT,
    amount_sent INTEGER NOT NULL,
    server_amount INTEGER NOT NULL,
    retried_with_server_amount INTEGER NOT NULL DEFAULT 0,
    balance_before INTEGER NOT NULL,
    balance_after INTEGER NOT NULL,
    status TEXT NOT NULL,
    raw_response TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sentry_sample (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    captured_at TEXT NOT NULL,
    quotas_json TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS web_session (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    csrf TEXT NOT NULL,
    bound_ax_fp TEXT NOT NULL,
    bound_ua TEXT NOT NULL,
    created_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS cardamom_extraction (
    id TEXT PRIMARY KEY,
    file_name TEXT NOT NULL,
    abi_requested TEXT NOT NULL,
    source_apk TEXT NOT NULL,
    so_path TEXT NOT NULL,
    so_size INTEGER NOT NULL,
    so_sha256 TEXT NOT NULL,
    cert_source TEXT NOT NULL,
    cert_subject TEXT NOT NULL,
    cert_sha256 TEXT NOT NULL,
    iv_variant TEXT NOT NULL,
    getters_found INTEGER NOT NULL,
    decrypted_count INTEGER NOT NULL,
    env_matched_count INTEGER NOT NULL DEFAULT 0,
    env_compared_count INTEGER NOT NULL DEFAULT 0,
    keys_enc TEXT NOT NULL,
    extracted_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS runtime_override (
    env_key TEXT PRIMARY KEY,
    value_enc TEXT NOT NULL,
    source_extraction_id TEXT NOT NULL,
    source_file TEXT NOT NULL,
    source_getter TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS app_setting (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
`);

export const DEFAULT_USER_AGENT =
  process.env.UA || 'myXL / 8.9.0(1240); com.android.vending; (samsung; SM-S918B; SDK 34; Android 14)';

function hydrateRuntimeOverrides(): void {
  const rows = db.prepare('SELECT * FROM runtime_override').all() as unknown as Array<{
    env_key: string;
    value_enc: string;
    source_extraction_id: string;
    source_file: string;
    source_getter: string;
    updated_at: string;
  }>;
  const loaded: RuntimeOverrideEntry[] = [];
  for (const r of rows) {
    const plain = decryptSecret(r.value_enc);
    if (plain && plain.trim().length > 0) {
      loaded.push({
        envKey: r.env_key,
        value: plain,
        sourceExtractionId: r.source_extraction_id,
        sourceFile: r.source_file,
        sourceGetter: r.source_getter,
        updatedAt: r.updated_at,
      });
    }
  }
  replaceRuntimeOverrides(loaded);

  const modeRow = db
    .prepare("SELECT value FROM app_setting WHERE key = 'upstream_mode' LIMIT 1")
    .get() as { value: string } | undefined;
  if (modeRow?.value === 'live' || modeRow?.value === 'sandbox') {
    setRuntimeUpstreamMode(modeRow.value);
  }
}

hydrateRuntimeOverrides();

function seedDefaults() {
  const existingDevice = db.prepare('SELECT id FROM device WHERE is_active = 1 LIMIT 1').get() as
    | { id: string }
    | undefined;

  if (!existingDevice) {
    const fp = buildAxFingerprint({
      manufacturer: 'Samsung',
      model: 'SM-S918B',
      androidRelease: '14',
      msisdn: '6281700008899',
    });
    db.prepare(
      `INSERT INTO device (id, ax_fp, ax_device_id, user_agent, manufacturer, model, android_release, generated_at, is_active)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)`
    ).run(
      crypto.randomUUID(),
      fp.axFp,
      fp.axDeviceId,
      DEFAULT_USER_AGENT,
      'Samsung',
      'SM-S918B',
      '14',
      new Date().toISOString()
    );
  }

  const existingDecoy = db.prepare('SELECT name FROM decoy LIMIT 1').get();
  if (!existingDecoy) {
    const now = new Date().toISOString();
    const insertDecoy = db.prepare(
      `INSERT OR REPLACE INTO decoy (name, option_code, price, variant, token_confirmation, fetched_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    );
    insertDecoy.run(
      'Conference Call Pass (Decoy v1)',
      'DCY-CONF-1K',
      1000,
      'v1',
      'tok_conf_decoy_v1_idx0',
      now
    );
    insertDecoy.run(
      'EduLite Mini 500MB (Decoy v2)',
      'DCY-EDU-2K',
      2000,
      'v2',
      'tok_conf_decoy_v2_idx1',
      now
    );
  }
}

seedDefaults();
syncActiveDevice();

export interface DbAccount {
  id: string;
  number: string;
  subscriber_id: string;
  subscription_type: string;
  balance: number;
  expired_at: string;
  points: number;
  tier: string;
  created_at: string;
}

export interface DbDevice {
  id: string;
  ax_fp: string;
  ax_device_id: string;
  user_agent: string;
  manufacturer: string;
  model: string;
  android_release: string;
  generated_at: string;
  is_active: number;
}

export interface DbToken {
  account_id: string;
  access_token_enc: string;
  id_token_enc: string;
  refresh_token_enc: string;
  expires_at: number;
  updated_at: string;
}

export interface DbDecoy {
  name: string;
  option_code: string;
  price: number;
  variant: string;
  token_confirmation: string;
  fetched_at: string;
}

export function getActiveDevice(): DbDevice {
  const row = db
    .prepare('SELECT * FROM device WHERE is_active = 1 ORDER BY generated_at DESC LIMIT 1')
    .get() as unknown as DbDevice | undefined;
  if (!row) {
    seedDefaults();
    return db
      .prepare('SELECT * FROM device WHERE is_active = 1 ORDER BY generated_at DESC LIMIT 1')
      .get() as unknown as DbDevice;
  }
  return row;
}

export function regenerateDevice(msisdn?: string): DeviceInfo {
  const models = [
    { manufacturer: 'Samsung', model: 'SM-S928B', release: '14' },
    { manufacturer: 'Google', model: 'Pixel 8 Pro', release: '14' },
    { manufacturer: 'Xiaomi', model: '23127PN0CG', release: '14' },
    { manufacturer: 'OnePlus', model: 'CPH2581', release: '14' },
  ];
  const current = getActiveDevice();
  const next = models[(models.findIndex((m) => m.model === current.model) + 1) % models.length];
  const targetMsisdn = msisdn || getAccount()?.number || '6281700008899';
  const ua = `myXL / 8.9.0(1240); com.android.vending; (${next.manufacturer.toLowerCase()}; ${next.model}; SDK 34; Android ${next.release})`;
  const fp = buildAxFingerprint({
    manufacturer: next.manufacturer,
    model: next.model,
    androidRelease: next.release,
    msisdn: targetMsisdn,
  });

  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('UPDATE device SET is_active = 0').run();
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO device (id, ax_fp, ax_device_id, user_agent, manufacturer, model, android_release, generated_at, is_active)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)`
    ).run(id, fp.axFp, fp.axDeviceId, ua, next.manufacturer, next.model, next.release, now);
    // Invalidate existing web sessions when device fingerprint changes (spec §11)
    db.exec('DELETE FROM web_session');
    db.exec('COMMIT');
    return {
      id,
      ax_fp: fp.axFp,
      ax_device_id: fp.axDeviceId,
      user_agent: ua,
      manufacturer: next.manufacturer,
      model: next.model,
      android_release: next.release,
      generated_at: now,
      is_active: true,
      fp_matches_session: false,
    };
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function getAccount(): DbAccount | null {
  const row = db.prepare('SELECT * FROM account ORDER BY created_at DESC LIMIT 1').get() as
    | unknown as DbAccount
    | undefined;
  return row ?? null;
}

export function upsertAccount(input: {
  number: string;
  subscriber_id: string;
  subscription_type: string;
  balance: number;
  expired_at: string;
  points: number;
  tier: string;
}): DbAccount {
  const existing = getAccount();
  const id = existing?.id ?? 'acct-primary';
  const createdAt = existing?.created_at ?? new Date().toISOString();

  db.prepare(
    `INSERT INTO account (id, number, subscriber_id, subscription_type, balance, expired_at, points, tier, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       number = excluded.number,
       subscriber_id = excluded.subscriber_id,
       subscription_type = excluded.subscription_type,
       balance = excluded.balance,
       expired_at = excluded.expired_at,
       points = excluded.points,
       tier = excluded.tier`
  ).run(
    id,
    input.number,
    input.subscriber_id,
    input.subscription_type,
    input.balance,
    input.expired_at,
    input.points,
    input.tier,
    createdAt
  );

  return db.prepare('SELECT * FROM account WHERE id = ?').get(id) as unknown as DbAccount;
}

export function updateAccountBalance(accountId: string, newBalance: number): void {
  db.prepare('UPDATE account SET balance = ? WHERE id = ?').run(newBalance, accountId);
}

export function saveTokensAtomic(input: {
  accountId: string;
  accessToken: string;
  idToken: string;
  refreshToken: string;
  expiresAt: number;
}): void {
  const now = new Date().toISOString();
  const accessEnc = encryptSecret(input.accessToken);
  const idEnc = encryptSecret(input.idToken);
  const refreshEnc = encryptSecret(input.refreshToken);

  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(
      `INSERT INTO token (account_id, access_token_enc, id_token_enc, refresh_token_enc, expires_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(account_id) DO UPDATE SET
         access_token_enc = excluded.access_token_enc,
         id_token_enc = excluded.id_token_enc,
         refresh_token_enc = excluded.refresh_token_enc,
         expires_at = excluded.expires_at,
         updated_at = excluded.updated_at`
    ).run(input.accountId, accessEnc, idEnc, refreshEnc, input.expiresAt, now);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function getStoredTokenRow(): DbToken | null {
  const row = db.prepare('SELECT * FROM token LIMIT 1').get() as unknown as DbToken | undefined;
  return row ?? null;
}

export function getDecryptedTokens(): {
  accountId: string;
  accessToken: string;
  idToken: string;
  refreshToken: string;
  expiresAt: number;
  updatedAt: string;
} | null {
  const row = getStoredTokenRow();
  if (!row) return null;
  const accessToken = decryptSecret(row.access_token_enc);
  const idToken = decryptSecret(row.id_token_enc);
  const refreshToken = decryptSecret(row.refresh_token_enc);
  if (!accessToken || !idToken || !refreshToken) return null;
  return {
    accountId: row.account_id,
    accessToken,
    idToken,
    refreshToken,
    expiresAt: row.expires_at,
    updatedAt: row.updated_at,
  };
}

export function clearActiveWebSessions(): void {
  db.prepare('DELETE FROM web_session').run();
}

export function clearSensitiveSessionData(): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec('DELETE FROM web_session');
    db.exec('DELETE FROM token');
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function getDecoyByVariant(variant: string): DbDecoy {
  const row = db.prepare('SELECT * FROM decoy WHERE variant = ? LIMIT 1').get(variant) as
    | unknown as DbDecoy
    | undefined;
  if (row) return row;
  return db.prepare('SELECT * FROM decoy LIMIT 1').get() as unknown as DbDecoy;
}

export function createWebSession(input: {
  accountId: string;
  tokenHash: string;
  csrf: string;
  boundAxFp: string;
  boundUa: string;
}): void {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO web_session (id, account_id, token_hash, csrf, bound_ax_fp, bound_ua, created_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(crypto.randomUUID(), input.accountId, input.tokenHash, input.csrf, input.boundAxFp, input.boundUa, now, now);
}

export interface DbWebSession {
  id: string;
  account_id: string;
  token_hash: string;
  csrf: string;
  bound_ax_fp: string;
  bound_ua: string;
  created_at: string;
  last_seen_at: string;
}

export function getWebSessionByTokenHash(tokenHash: string): DbWebSession | null {
  const row = db.prepare('SELECT * FROM web_session WHERE token_hash = ? LIMIT 1').get(tokenHash) as
    | unknown as DbWebSession
    | undefined;
  return row ?? null;
}

export function touchWebSession(sessionId: string): void {
  db.prepare('UPDATE web_session SET last_seen_at = ? WHERE id = ?').run(
    new Date().toISOString(),
    sessionId
  );
}

export function listPurchaseHistory(limit = 50): PurchaseRecord[] {
  const rows = db
    .prepare('SELECT * FROM purchase ORDER BY created_at DESC LIMIT ?')
    .all(limit) as unknown as Array<Omit<PurchaseRecord, 'retried_with_server_amount'> & {
      retried_with_server_amount: number;
    }>;
  return rows.map((r) => ({
    ...r,
    retried_with_server_amount: Boolean(r.retried_with_server_amount),
  }));
}

export function getPurchaseByQuoteId(quoteId: string): PurchaseRecord | null {
  const r = db.prepare('SELECT * FROM purchase WHERE quote_id = ? LIMIT 1').get(quoteId) as
    | unknown as (Omit<PurchaseRecord, 'retried_with_server_amount'> & {
        retried_with_server_amount: number;
      })
    | undefined;
  if (!r) return null;
  return {
    ...r,
    retried_with_server_amount: Boolean(r.retried_with_server_amount),
  };
}

export function insertSentrySample(quotas: QuotaBenefit[]): SentrySample {
  const capturedAt = new Date().toISOString();
  const res = db
    .prepare('INSERT INTO sentry_sample (captured_at, quotas_json) VALUES (?, ?)')
    .run(capturedAt, JSON.stringify(quotas));
  const totalRemaining = quotas.reduce((sum, q) => sum + q.remaining_mb, 0);
  const totalUsed = quotas.reduce((sum, q) => sum + q.used_mb, 0);
  return {
    id: Number(res.lastInsertRowid),
    captured_at: capturedAt,
    total_remaining_mb: totalRemaining,
    total_used_mb: totalUsed,
    quotas,
  };
}

export function getSentrySampleCount(): number {
  const row = db.prepare('SELECT COUNT(*) as cnt FROM sentry_sample').get() as { cnt: number };
  return row.cnt;
}

export function listSentrySamples(limit = 60): SentrySample[] {
  const rows = db
    .prepare('SELECT id, captured_at, quotas_json FROM sentry_sample ORDER BY id DESC LIMIT ?')
    .all(limit) as unknown as Array<{ id: number; captured_at: string; quotas_json: string }>;
  return rows.reverse().map((r) => {
    const quotas = JSON.parse(r.quotas_json) as QuotaBenefit[];
    return {
      id: r.id,
      captured_at: r.captured_at,
      total_remaining_mb: quotas.reduce((sum, q) => sum + q.remaining_mb, 0),
      total_used_mb: quotas.reduce((sum, q) => sum + q.used_mb, 0),
      quotas,
    };
  });
}

export function clearSentrySamples(): void {
  db.exec('DELETE FROM sentry_sample');
}

export function getDbStats() {
  const purchases = (db.prepare('SELECT COUNT(*) as c FROM purchase').get() as { c: number }).c;
  const quotes = (db.prepare('SELECT COUNT(*) as c FROM quote').get() as { c: number }).c;
  const samples = getSentrySampleCount();
  const decoys = (db.prepare('SELECT COUNT(*) as c FROM decoy').get() as { c: number }).c;
  const sessions = (db.prepare('SELECT COUNT(*) as c FROM web_session').get() as { c: number }).c;
  const cardamomExtractions = (
    db.prepare('SELECT COUNT(*) as c FROM cardamom_extraction').get() as { c: number }
  ).c;
  return {
    file: path.basename(DB_FILE),
    purchases,
    quotes,
    sentry_samples: samples,
    decoys,
    active_sessions: sessions,
    cardamom_extractions: cardamomExtractions,
  };
}

export interface CardamomHistorySummary {
  id: string;
  file_name: string;
  abi_requested: string;
  source_apk: string;
  so_path: string;
  so_size: number;
  so_sha256: string;
  cert_source: string;
  cert_subject: string;
  cert_sha256: string;
  iv_variant: string;
  getters_found: number;
  decrypted_count: number;
  env_matched_count: number;
  env_compared_count: number;
  extracted_at: string;
}

export function saveCardamomExtraction(output: CardamomExtractionOutput): CardamomHistorySummary {
  const id = `cdm_${crypto.randomUUID().slice(0, 12)}`;
  const keysEnc = encryptSecret(JSON.stringify(output.keys));
  const m = output.meta;

  db.prepare(
    `INSERT INTO cardamom_extraction (
      id, file_name, abi_requested, source_apk, so_path, so_size, so_sha256,
      cert_source, cert_subject, cert_sha256, iv_variant, getters_found,
      decrypted_count, env_matched_count, env_compared_count, keys_enc, extracted_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    m.source_file,
    m.abi_requested,
    m.source_apk,
    m.so_path,
    m.so_size,
    m.so_sha256,
    m.cert_source,
    m.cert_subject,
    m.cert_sha256,
    m.iv_variant,
    m.getters_found,
    m.decrypted,
    m.env_matched,
    m.env_compared,
    keysEnc,
    m.extracted_at
  );

  return {
    id,
    file_name: m.source_file,
    abi_requested: m.abi_requested,
    source_apk: m.source_apk,
    so_path: m.so_path,
    so_size: m.so_size,
    so_sha256: m.so_sha256,
    cert_source: m.cert_source,
    cert_subject: m.cert_subject,
    cert_sha256: m.cert_sha256,
    iv_variant: m.iv_variant,
    getters_found: m.getters_found,
    decrypted_count: m.decrypted,
    env_matched_count: m.env_matched,
    env_compared_count: m.env_compared,
    extracted_at: m.extracted_at,
  };
}

export function listCardamomExtractions(limit = 20): CardamomHistorySummary[] {
  return db
    .prepare(
      `SELECT id, file_name, abi_requested, source_apk, so_path, so_size, so_sha256,
              cert_source, cert_subject, cert_sha256, iv_variant, getters_found,
              decrypted_count, env_matched_count, env_compared_count, extracted_at
       FROM cardamom_extraction
       ORDER BY extracted_at DESC
       LIMIT ?`
    )
    .all(limit) as unknown as CardamomHistorySummary[];
}

export function getCardamomExtractionById(id: string): {
  id: string;
  meta: CardamomMeta;
  keys: CardamomKeyResult[];
} | null {
  const row = db
    .prepare('SELECT * FROM cardamom_extraction WHERE id = ? LIMIT 1')
    .get(id) as unknown as (CardamomHistorySummary & { keys_enc: string }) | undefined;
  if (!row) return null;

  const decrypted = decryptSecret(row.keys_enc);
  if (!decrypted) {
    throw new Error('Kunci enkripsi sesi berubah sehingga payload riwayat terenkripsi tidak dapat dibuka.');
  }

  const keys = JSON.parse(decrypted) as CardamomKeyResult[];
  const meta: CardamomMeta = {
    source_file: row.file_name,
    abi_requested: row.abi_requested,
    source_apk: row.source_apk,
    so_path: row.so_path,
    so_sha256: row.so_sha256,
    so_size: row.so_size,
    cert_source: row.cert_source,
    cert_subject: row.cert_subject,
    cert_sha256: row.cert_sha256,
    iv_variant: row.iv_variant,
    getters_found: row.getters_found,
    decrypted: row.decrypted_count,
    env_matched: row.env_matched_count,
    env_compared: row.env_compared_count,
    extracted_at: row.extracted_at,
  };

  return { id: row.id, meta, keys };
}

export function deleteCardamomExtraction(id: string): boolean {
  const res = db.prepare('DELETE FROM cardamom_extraction WHERE id = ?').run(id);
  return Number(res.changes) > 0;
}

const RUNTIME_APPLICABLE_KEYS = new Set([
  'API_KEY',
  'XDATA_KEY',
  'AX_FP_KEY',
  'AX_API_SIG_KEY',
  'X_API_BASE_SECRET',
  'ENCRYPTED_FIELD_KEY',
  'CIRCLE_MSISDN_KEY',
  'BASIC_AUTH',
  'BASE_API_URL',
  'BASE_CIAM_URL',
  'UA',
]);

function parseDeviceFromUserAgent(ua: string): {
  manufacturer: string;
  model: string;
  androidRelease: string;
} | null {
  const m = ua.match(/\(([^();]+);\s*([^();]+);[^()]*?Android\s+([0-9]+(?:\.[0-9]+)*)/i);
  if (!m) return null;
  const rawMfg = m[1].trim();
  const manufacturer =
    rawMfg.toLowerCase() === 'samsung' ? 'Samsung' : rawMfg;
  const model = m[2].trim();
  const androidRelease = m[3].trim();
  if (!manufacturer || !model || !androidRelease) return null;
  return { manufacturer, model, androidRelease };
}

export function getExpectedUserAgent(): string {
  return (getRuntimeConfig('UA') || '').trim() || DEFAULT_USER_AGENT;
}

export function syncActiveDevice(options?: {
  msisdn?: string;
  userAgent?: string;
  axFp?: string;
  axDeviceId?: string;
}): DbDevice {
  const current = getActiveDevice();
  const targetMsisdn =
    (options?.msisdn || '').replace(/\D/g, '') || getAccount()?.number || '6281700008899';
  const nextUa = (options?.userAgent || '').trim() || getExpectedUserAgent();
  const parsed = parseDeviceFromUserAgent(nextUa);
  const manufacturer = parsed?.manufacturer || current.manufacturer || 'Samsung';
  const model = parsed?.model || current.model || 'SM-S918B';
  const androidRelease = parsed?.androidRelease || current.android_release || '14';

  const customFp = (options?.axFp || '').trim();
  let axFp: string;
  let axDeviceId: string;
  if (customFp) {
    axFp = customFp;
    axDeviceId =
      (options?.axDeviceId || '').trim() ||
      crypto.createHash('md5').update(customFp, 'utf8').digest('hex');
  } else {
    const fp = buildAxFingerprint({
      manufacturer,
      model,
      androidRelease,
      msisdn: targetMsisdn,
    });
    axFp = fp.axFp;
    axDeviceId = fp.axDeviceId;
  }

  db.prepare(
    `UPDATE device
     SET ax_fp = ?, ax_device_id = ?, user_agent = ?, manufacturer = ?, model = ?, android_release = ?
     WHERE id = ?`
  ).run(axFp, axDeviceId, nextUa, manufacturer, model, androidRelease, current.id);

  return getActiveDevice();
}

export function applyCardamomExtractionToRuntime(id: string): {
  status: RuntimeOverrideStatus;
  applied_keys: string[];
} {
  const record = getCardamomExtractionById(id);
  if (!record) {
    throw new Error('Riwayat ekstraksi tidak ditemukan.');
  }

  const now = new Date().toISOString();
  const entries: RuntimeOverrideEntry[] = [];
  const seen = new Set<string>();

  for (const item of record.keys) {
    if (!item.value || item.value.trim().length === 0) continue;
    const envKey = item.env_var || guessEnvVarByGetter(item.getter);
    if (!envKey || !RUNTIME_APPLICABLE_KEYS.has(envKey) || seen.has(envKey)) continue;
    seen.add(envKey);
    entries.push({
      envKey,
      value: item.value.trim(),
      sourceExtractionId: record.id,
      sourceFile: record.meta.source_file,
      sourceGetter: item.getter,
      updatedAt: now,
    });
  }

  if (entries.length === 0) {
    throw new Error(
      'Tidak ada getter Cardamom yang terpetakan ke variabel konfigurasi runtime me-web.'
    );
  }

  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec('DELETE FROM runtime_override');
    const insert = db.prepare(
      `INSERT INTO runtime_override (env_key, value_enc, source_extraction_id, source_file, source_getter, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    );
    for (const e of entries) {
      insert.run(
        e.envKey,
        encryptSecret(e.value),
        e.sourceExtractionId,
        e.sourceFile,
        e.sourceGetter,
        e.updatedAt
      );
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  replaceRuntimeOverrides(entries);
  syncActiveDevice();

  // Auto-enable live upstream mode when imported config/env provides both API & CIAM URLs
  if (seen.has('BASE_API_URL') && seen.has('BASE_CIAM_URL') && isLiveUpstreamReady()) {
    try {
      setUpstreamModeSetting('live');
    } catch {
      // keep sandbox if URL validation fails
    }
  }

  return {
    status: getRuntimeOverrideStatus(),
    applied_keys: entries.map((e) => e.envKey).sort(),
  };
}

export function setUpstreamModeSetting(mode: 'sandbox' | 'live'): RuntimeOverrideStatus {
  if (mode === 'live') {
    const baseApi = (getRuntimeConfig('BASE_API_URL') || '').trim();
    const baseCiam = (getRuntimeConfig('BASE_CIAM_URL') || '').trim();
    if (!baseApi || !baseCiam) {
      throw new Error(
        'BASE_API_URL dan BASE_CIAM_URL wajib terisi sebelum mengaktifkan Mode Live.'
      );
    }
    for (const [label, rawUrl] of [
      ['BASE_API_URL', baseApi],
      ['BASE_CIAM_URL', baseCiam],
    ] as const) {
      let parsed: URL;
      try {
        parsed = new URL(rawUrl);
      } catch {
        throw new Error(`Format URL ${label} tidak valid.`);
      }
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        throw new Error(`${label} harus menggunakan https:// atau http://.`);
      }
      const h = parsed.hostname.toLowerCase();
      if (
        h === 'localhost' ||
        h === '127.0.0.1' ||
        h === '::1' ||
        h === '0.0.0.0' ||
        h.startsWith('169.254.') ||
        h.startsWith('10.') ||
        h.startsWith('192.168.') ||
        /^172\.(1[6-9]|2\d|3[01])\./.test(h)
      ) {
        throw new Error(`${label} tidak boleh mengarah ke host lokal atau privat.`);
      }
    }
  }

  db.prepare(
    `INSERT OR REPLACE INTO app_setting (key, value, updated_at)
     VALUES ('upstream_mode', ?, ?)`
  ).run(mode, new Date().toISOString());
  setRuntimeUpstreamMode(mode);
  return getRuntimeOverrideStatus();
}

export function resetRuntimeOverrides(): RuntimeOverrideStatus {
  db.exec('DELETE FROM runtime_override');
  db.exec("DELETE FROM app_setting WHERE key = 'upstream_mode'");
  clearRuntimeOverridesMemory();
  setRuntimeUpstreamMode(null);
  syncActiveDevice();
  return getRuntimeOverrideStatus();
}


