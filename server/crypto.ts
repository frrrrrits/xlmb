import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getRuntimeConfig } from './runtimeConfig.ts';

// Ephemeral CSPRNG key fallback for sandbox/local dev if neither TOKEN_ENC_KEY nor disk file is accessible.
const EPHEMERAL_TOKEN_KEY = crypto.randomBytes(32);

function deriveKey(raw: string | undefined, length: 16 | 32, fallback: Buffer): Buffer {
  if (!raw || raw.trim().length === 0) {
    return fallback.subarray(0, length);
  }
  return crypto.createHash('sha256').update(raw, 'utf8').digest().subarray(0, length);
}

const EPHEMERAL_AX_FP_KEY = crypto.randomBytes(32);
const EPHEMERAL_AES_KEY = crypto.randomBytes(32);
const EPHEMERAL_SIG_SECRET = crypto.randomBytes(32);
const EPHEMERAL_CIAM_SIG_KEY = crypto.randomBytes(32);
const EPHEMERAL_FIELD_KEY = crypto.randomBytes(16);

let cachedTokenEncKey: Buffer | null = null;

function getPersistentTokenKey(): Buffer {
  if (process.env.TOKEN_ENC_KEY && process.env.TOKEN_ENC_KEY.trim().length > 0) {
    return deriveKey(process.env.TOKEN_ENC_KEY, 32, EPHEMERAL_TOKEN_KEY);
  }

  const keyPath = path.resolve(process.cwd(), 'data', '.token_master.key');
  try {
    if (fs.existsSync(keyPath)) {
      const data = fs.readFileSync(keyPath);
      if (data.length === 32) return data;
      if (data.length === 64) {
        const parsed = Buffer.from(data.toString('ascii').trim(), 'hex');
        if (parsed.length === 32) return parsed;
      }
    }
    const newKey = crypto.randomBytes(32);
    try {
      fs.mkdirSync(path.dirname(keyPath), { recursive: true });
      fs.writeFileSync(keyPath, newKey);
    } catch {
      // ignore disk write error if restricted
    }
    return newKey;
  } catch {
    return EPHEMERAL_TOKEN_KEY;
  }
}

function getTokenEncKey(): Buffer {
  if (!cachedTokenEncKey) {
    cachedTokenEncKey = getPersistentTokenKey();
  }
  return cachedTokenEncKey;
}

function getAxFpKey(): Buffer {
  const envVal = getRuntimeConfig('AX_FP_KEY')?.trim();
  if (envVal && [16, 24, 32].includes(Buffer.byteLength(envVal, 'ascii'))) {
    return Buffer.from(envVal, 'ascii');
  }
  return deriveKey(envVal, 32, EPHEMERAL_AX_FP_KEY);
}

function getXDataKey(): Buffer {
  const envVal = getRuntimeConfig('XDATA_KEY')?.trim();
  if (envVal && [16, 24, 32].includes(Buffer.byteLength(envVal, 'utf8'))) {
    return Buffer.from(envVal, 'utf8');
  }
  return deriveKey(envVal, 32, EPHEMERAL_AES_KEY);
}

function getXApiBaseSecretRaw(): string {
  return (getRuntimeConfig('X_API_BASE_SECRET') || getRuntimeConfig('XDATA_KEY') || '').trim();
}

function getEncryptedFieldKey(): Buffer {
  const envVal = getRuntimeConfig('ENCRYPTED_FIELD_KEY')?.trim();
  if (envVal && [16, 24, 32].includes(Buffer.byteLength(envVal, 'ascii'))) {
    return Buffer.from(envVal, 'ascii');
  }
  return deriveKey(envVal, 16, EPHEMERAL_FIELD_KEY);
}

function aesCbcAlgo(key: Buffer): 'aes-128-cbc' | 'aes-192-cbc' | 'aes-256-cbc' {
  return key.length === 16 ? 'aes-128-cbc' : key.length === 24 ? 'aes-192-cbc' : 'aes-256-cbc';
}

function toUrlSafeBase64(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_');
}

function fromUrlSafeOrStandardBase64(str: string): Buffer {
  let b64 = str.replace(/-/g, '+').replace(/_/g, '/');
  const mod = b64.length % 4;
  if (mod !== 0) {
    b64 += '='.repeat(4 - mod);
  }
  return Buffer.from(b64, 'base64');
}

export function computeAxApiSignature(timestampIso: string, contact: string, code: string, contactType = 'SMS'): string {
  const raw = getRuntimeConfig('AX_API_SIG_KEY')?.trim();
  const key = raw ? Buffer.from(raw, 'ascii') : EPHEMERAL_CIAM_SIG_KEY;
  const msg = `${timestampIso}password${contactType}${contact}${code}openid`;
  return crypto.createHmac('sha256', key).update(msg, 'utf8').digest('base64');
}

export function getCircleMsisdnKeyConfigured(): boolean {
  const val = getRuntimeConfig('CIRCLE_MSISDN_KEY');
  return Boolean(val && val.trim().length > 0);
}

// AES-256-GCM for SQLite *_enc token columns
export function encryptSecret(plaintext: string): string {
  const key = getTokenEncKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('base64')}.${tag.toString('base64')}.${enc.toString('base64')}`;
}

export function decryptSecret(payload: string): string | null {
  try {
    const parts = payload.split('.');
    if (parts.length !== 3) return null;
    const [ivB64, tagB64, dataB64] = parts;
    const iv = Buffer.from(ivB64, 'base64');
    const tag = Buffer.from(tagB64, 'base64');
    const data = Buffer.from(dataB64, 'base64');
    const decipher = crypto.createDecipheriv('aes-256-gcm', getTokenEncKey(), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

export interface DeviceFingerprintParams {
  manufacturer: string;
  model: string;
  lang?: string;
  resolution?: string;
  tzShort?: string;
  ip?: string;
  fontScale?: string;
  androidRelease: string;
  msisdn: string;
}

// Spec §3: ax.fp = base64(AES-CBC(key = AX_FP_KEY, IV = 16 zero bytes, plaintext))
// plaintext = manufacturer|model|lang|resolution|tz_short|ip|font_scale|Android <release>|msisdn
export function buildAxFingerprint(params: DeviceFingerprintParams): {
  axFp: string;
  axDeviceId: string;
  plaintextShape: string;
} {
  const lang = params.lang ?? 'en';
  const resolution = params.resolution ?? '1080x2400';
  const tzShort = params.tzShort ?? 'GMT07:00';
  const ip = params.ip ?? '10.0.0.1';
  const fontScale = params.fontScale ?? '1.0';
  const plaintext = [
    params.manufacturer,
    params.model,
    lang,
    resolution,
    tzShort,
    ip,
    fontScale,
    `Android ${params.androidRelease}`,
    params.msisdn,
  ].join('|');

  const key = getAxFpKey();
  const iv = Buffer.alloc(16, 0);
  const cipher = crypto.createCipheriv(aesCbcAlgo(key), key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const axFp = encrypted.toString('base64');
  // Spec §3: ax-device-id = md5(ax.fp)
  const axDeviceId = crypto.createHash('md5').update(axFp, 'utf8').digest('hex');

  const redactedShape = [
    params.manufacturer,
    params.model,
    lang,
    resolution,
    tzShort,
    ip,
    fontScale,
    `Android ${params.androidRelease}`,
    maskMsisdn(params.msisdn),
  ].join('|');

  return { axFp, axDeviceId, plaintextShape: redactedShape };
}

// crypto_helper.py: derive_iv = sha256(str(xtime_ms)).hexdigest()[:16].encode('ascii')
function deriveXDataIv(xtimeMs: number): Buffer {
  const shaHex = crypto.createHash('sha256').update(String(xtimeMs), 'utf8').digest('hex');
  return Buffer.from(shaHex.slice(0, 16), 'ascii');
}

// Spec §3 / crypto_helper.py: Body encrypted with AES-CBC + 16-hex-ASCII IV + urlsafe_b64encode
export function encryptXData(body: Record<string, unknown>, xtimeMs = Date.now()): {
  xdata: string;
  xtime: number;
} {
  const key = getXDataKey();
  const iv = deriveXDataIv(xtimeMs);
  const cipher = crypto.createCipheriv(aesCbcAlgo(key), key, iv);
  const json = JSON.stringify(body);
  const enc = Buffer.concat([cipher.update(json, 'utf8'), cipher.final()]);
  return { xdata: toUrlSafeBase64(enc), xtime: xtimeMs };
}

// Spec §3: Decrypt response; if decryption fails, return raw body (legacy behavior)
export function decryptXDataOrRaw(payload: { xdata?: string; xtime?: number } | string): unknown {
  if (typeof payload === 'string') return payload;
  if (!payload.xdata || typeof payload.xtime !== 'number') return payload;
  try {
    const key = getXDataKey();
    const iv = deriveXDataIv(payload.xtime);
    const decipher = crypto.createDecipheriv(aesCbcAlgo(key), key, iv);
    const dec = Buffer.concat([
      decipher.update(fromUrlSafeOrStandardBase64(payload.xdata)),
      decipher.final(),
    ]).toString('utf8');
    return JSON.parse(dec);
  } catch {
    return payload;
  }
}

// crypto_helper.py: make_x_signature (HMAC-SHA512)
// key_str = "{X_API_BASE_SECRET};{id_token};{method};{path};{sig_time_sec}"
// msg = "{id_token};{sig_time_sec};"
export function computeXSignature(
  idToken: string,
  method: string,
  path: string,
  sigTimeSec: number
): string {
  const baseSecret = getXApiBaseSecretRaw() || EPHEMERAL_SIG_SECRET.toString('hex');
  const cleanPath = path.replace(/^\/+/, '');
  const keyStr = `${baseSecret};${idToken};${method.toUpperCase()};${cleanPath};${sigTimeSec}`;
  const msg = `${idToken};${sigTimeSec};`;
  return crypto.createHmac('sha512', Buffer.from(keyStr, 'utf8')).update(msg, 'utf8').digest('hex');
}

// crypto_helper.py: make_x_signature_payment (HMAC-SHA512)
export function computeXSignaturePayment(params: {
  accessToken: string;
  sigTimeSec: number;
  packageCode: string;
  tokenPayment: string;
  paymentMethod: string;
  paymentFor: string;
  path: string;
}): string {
  const baseSecret = getXApiBaseSecretRaw() || EPHEMERAL_SIG_SECRET.toString('hex');
  const cleanPath = params.path.replace(/^\/+/, '');
  const keyStr = `${baseSecret};${params.sigTimeSec}#ae-hei_9Tee6he+Ik3Gais5=;POST;${cleanPath};${params.sigTimeSec}`;
  const msg = `${params.accessToken};${params.tokenPayment};${params.sigTimeSec};${params.paymentFor};${params.paymentMethod};${params.packageCode};`;
  return crypto.createHmac('sha512', Buffer.from(keyStr, 'utf8')).update(msg, 'utf8').digest('hex');
}

// encrypt.py: build_encrypted_field(urlsafe_b64=True)
export function buildEncryptedField(urlsafeB64 = true): string {
  const key = getEncryptedFieldKey();
  const ivHex = crypto.randomBytes(8).toString('hex');
  const iv = Buffer.from(ivHex, 'ascii');
  const cipher = crypto.createCipheriv(aesCbcAlgo(key), key, iv);
  const ct = Buffer.concat([cipher.update(Buffer.alloc(0)), cipher.final()]);
  return (urlsafeB64 ? toUrlSafeBase64(ct) : ct.toString('base64')) + ivHex;
}

export function buildUpstreamHeaders(params: {
  idToken: string;
  method: string;
  path: string;
  userAgent: string;
  apiKey?: string;
}): Record<string, string> {
  const nowMs = Date.now();
  const sigTimeSec = Math.floor(nowMs / 1000);
  const sig = computeXSignature(params.idToken, params.method, params.path, sigTimeSec);
  const javaTimestamp = new Date(nowMs).toISOString().replace('Z', '+00:00');
  return {
    'x-api-key': params.apiKey ?? getRuntimeConfig('API_KEY') ?? 'sandbox-client-id',
    authorization: 'Bearer [REDACTED]',
    'x-hv': 'v3',
    'x-signature-time': String(sigTimeSec),
    'x-signature': sig,
    'x-request-id': crypto.randomUUID(),
    'x-request-at': javaTimestamp,
    'x-version-app': '8.9.0',
    'user-agent': params.userAgent,
  };
}

export function hashSessionToken(token: string): string {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

export function maskMsisdn(msisdn: string | null | undefined): string {
  if (!msisdn) return '—';
  const clean = msisdn.replace(/\D/g, '');
  if (clean.length < 6) return '****';
  return `${clean.slice(0, 4)}****${clean.slice(-3)}`;
}

// Redact MSISDN, NIK (16 digits), KK (16 digits), and bearer/token strings from logs
export function redactPii(input: string): string {
  return input
    .replace(/\b(62|0)8\d{7,11}\b/g, (m) => maskMsisdn(m))
    .replace(/\b\d{16}\b/g, '[REDACTED_ID]')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
    .replace(/"(access_token|id_token|refresh_token|authorization)"\s*:\s*"[^"]+"/gi, '"$1":"[REDACTED]"');
}
