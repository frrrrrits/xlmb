import crypto from 'node:crypto';
import {
  buildEncryptedField,
  computeAxApiSignature,
  computeXSignature,
  computeXSignaturePayment,
  decryptXDataOrRaw,
  encryptXData,
  redactPii,
} from './crypto.ts';
import { getActiveDevice } from './db.ts';
import { getRuntimeConfig } from './runtimeConfig.ts';
import type {
  ActivePackage,
  BillingInvoice,
  FamilyLookupOption,
  FamilyLookupResponse,
  FamilyLookupVariant,
  FamilyPlanData,
  QuotaBenefit,
  StoreFamily,
  StoreSegment,
} from './types.ts';

function isPrivateOrLocalHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  if (h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '0.0.0.0') return true;
  if (h.startsWith('169.254.') || h.startsWith('10.') || h.startsWith('192.168.')) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true;
  return false;
}

function getSafeBaseUrl(envName: 'BASE_API_URL' | 'BASE_CIAM_URL'): string {
  const raw = (getRuntimeConfig(envName) || '').trim().replace(/\/+$/, '');
  if (!raw) {
    throw new Error(`Konfigurasi ${envName} belum diisi.`);
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`Format URL ${envName} tidak valid.`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`${envName} harus menggunakan protokol https:// atau http://.`);
  }
  if (isPrivateOrLocalHost(parsed.hostname)) {
    throw new Error(`${envName} tidak diizinkan mengarah ke alamat lokal atau privat.`);
  }
  return raw;
}

export function getEnvConfigStatus() {
  const keys = [
    'BASE_API_URL',
    'BASE_CIAM_URL',
    'BASIC_AUTH',
    'AX_FP_KEY',
    'UA',
    'API_KEY',
    'ENCRYPTED_FIELD_KEY',
    'XDATA_KEY',
    'AX_API_SIG_KEY',
    'X_API_BASE_SECRET',
    'CIRCLE_MSISDN_KEY',
  ] as const;

  const status: Record<string, boolean> = {};
  for (const k of keys) {
    status[k] = Boolean((getRuntimeConfig(k) || '').trim());
  }
  return status;
}

// ciams/encrypt.py: "%Y-%m-%dT%H:%M:%S.{ms3}+0700" (WIB without colon)
function tsGmt7WithoutColon(date = new Date()): string {
  const pad = (n: number, len = 2) => String(n).padStart(len, '0');
  const tzOffsetMin = 7 * 60;
  const shifted = new Date(date.getTime() + tzOffsetMin * 60 * 1000);
  const y = shifted.getUTCFullYear();
  const m = pad(shifted.getUTCMonth() + 1);
  const d = pad(shifted.getUTCDate());
  const hh = pad(shifted.getUTCHours());
  const mm = pad(shifted.getUTCMinutes());
  const ss = pad(shifted.getUTCSeconds());
  const ms = pad(shifted.getUTCMilliseconds(), 3);
  return `${y}-${m}-${d}T${hh}:${mm}:${ss}.${ms}+0700`;
}

// encrypt.py: java_like_timestamp "%Y-%m-%dT%H:%M:%S.{ms2}+07:00"
function javaLikeTimestamp(date = new Date()): string {
  const pad = (n: number, len = 2) => String(n).padStart(len, '0');
  const tzOffsetMin = 7 * 60;
  const shifted = new Date(date.getTime() + tzOffsetMin * 60 * 1000);
  const y = shifted.getUTCFullYear();
  const m = pad(shifted.getUTCMonth() + 1);
  const d = pad(shifted.getUTCDate());
  const hh = pad(shifted.getUTCHours());
  const mm = pad(shifted.getUTCMinutes());
  const ss = pad(shifted.getUTCSeconds());
  const ms2 = pad(Math.floor(shifted.getUTCMilliseconds() / 10), 2);
  return `${y}-${m}-${d}T${hh}:${mm}:${ss}.${ms2}+07:00`;
}

function ciamBaseHeaders(substype = 'PREPAID', useColonTs = false): Record<string, string> {
  const device = getActiveDevice();
  const basic = (getRuntimeConfig('BASIC_AUTH') || '').trim();
  const headers: Record<string, string> = {
    'Accept-Encoding': 'gzip, deflate, br',
    'Ax-Device-Id': device.ax_device_id,
    'Ax-Fingerprint': device.ax_fp,
    'Ax-Request-At': useColonTs ? javaLikeTimestamp() : tsGmt7WithoutColon(),
    'Ax-Request-Device': device.manufacturer.toLowerCase(),
    'Ax-Request-Device-Model': device.model,
    'Ax-Request-Id': crypto.randomUUID(),
    'Ax-Substype': substype || 'PREPAID',
    'User-Agent': device.user_agent || (getRuntimeConfig('UA') || '').trim(),
  };
  if (basic) {
    headers.Authorization = basic.startsWith('Basic ') ? basic : `Basic ${basic}`;
  }
  return headers;
}

function parseJsonOrText(raw: string): Record<string, unknown> {
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return { raw: redactPii(raw.slice(0, 600)) };
  }
}

export async function requestLiveOtp(msisdn: string): Promise<{
  ok: boolean;
  subscriber_id?: string;
  raw_status: number;
}> {
  const baseCiam = getSafeBaseUrl('BASE_CIAM_URL');
  const url = `${baseCiam}/realms/xl-ciam/auth/otp?contact=${encodeURIComponent(msisdn)}&contactType=SMS&alternateContact=false`;

  const res = await fetch(url, {
    method: 'GET',
    headers: {
      ...ciamBaseHeaders('PREPAID', true),
      'Content-Type': 'application/json',
    },
    signal: AbortSignal.timeout(15000),
  });

  const text = await res.text();
  const body = parseJsonOrText(text);

  if (!res.ok || !body.subscriber_id) {
    const errMsg = redactPii(
      String(body.error_description || body.errorMessage || body.message || body.error || `CIAM OTP HTTP ${res.status}`)
    );
    throw new Error(`Permintaan OTP gagal (${res.status}): ${errMsg}`);
  }

  return {
    ok: true,
    subscriber_id: typeof body.subscriber_id === 'string' ? body.subscriber_id : undefined,
    raw_status: res.status,
  };
}

export async function submitLiveOtp(msisdn: string, code: string): Promise<{
  accessToken: string;
  idToken: string;
  refreshToken: string;
  expiresInSec: number;
}> {
  const baseCiam = getSafeBaseUrl('BASE_CIAM_URL');
  const url = `${baseCiam}/realms/xl-ciam/protocol/openid-connect/token`;
  // ciam.py: Ax-Api-Signature uses now (+0700), while Ax-Request-At header uses now - 5 minutes (+0700)
  const nowMs = Date.now();
  const tsForSign = tsGmt7WithoutColon(new Date(nowMs));
  const tsHeader = tsGmt7WithoutColon(new Date(nowMs - 5 * 60 * 1000));
  const headers: Record<string, string> = {
    ...ciamBaseHeaders('PREPAID', false),
    'Ax-Request-At': tsHeader,
    'Ax-Api-Signature': computeAxApiSignature(tsForSign, msisdn, code.trim(), 'SMS'),
    'Content-Type': 'application/x-www-form-urlencoded',
  };

  const form = new URLSearchParams({
    contactType: 'SMS',
    code: code.trim(),
    grant_type: 'password',
    contact: msisdn,
    scope: 'openid',
  });

  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: form.toString(),
    signal: AbortSignal.timeout(15000),
  });

  const text = await res.text();
  const body = parseJsonOrText(text);

  if (!res.ok || body.error || typeof body.id_token !== 'string' || typeof body.refresh_token !== 'string') {
    const errMsg = redactPii(
      String(body.error_description || body.errorMessage || body.error || `CIAM token HTTP ${res.status}`)
    );
    throw new Error(`Verifikasi OTP gagal (${res.status}): ${errMsg}`);
  }

  return {
    accessToken: typeof body.access_token === 'string' ? body.access_token : body.id_token,
    idToken: body.id_token,
    refreshToken: body.refresh_token,
    expiresInSec: typeof body.expires_in === 'number' ? body.expires_in : 3600,
  };
}

export async function refreshLiveToken(
  refreshToken: string,
  subscriberId?: string,
  subscriptionType = 'PREPAID'
): Promise<{
  accessToken: string;
  idToken: string;
  refreshToken: string;
  expiresInSec: number;
}> {
  const baseCiam = getSafeBaseUrl('BASE_CIAM_URL');
  const url = `${baseCiam}/realms/xl-ciam/protocol/openid-connect/token`;
  const headers: Record<string, string> = {
    ...ciamBaseHeaders(subscriptionType),
    'Content-Type': 'application/x-www-form-urlencoded',
  };

  const form = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
  });

  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: form.toString(),
    signal: AbortSignal.timeout(15000),
  });

  const text = await res.text();
  const body = parseJsonOrText(text);

  if (!res.ok) {
    const errCode = String(body.error || '');
    const errDesc = String(body.error_description || '');
    const combined = [errCode, errDesc].filter(Boolean).join(': ');
    // Spec §3: 400 Session not active -> extend-session with subscriber_id -> exchange DEVICEID exchange_code
    if (res.status === 400 && (/session not active/i.test(errDesc) || /invalid_grant/i.test(errCode)) && subscriberId) {
      const contactVal = subscriberId.endsWith('=')
        ? subscriberId
        : Buffer.from(subscriberId, 'utf8').toString('base64');
      const extUrl = `${baseCiam}/realms/xl-ciam/auth/extend-session?contact=${encodeURIComponent(contactVal)}&contactType=DEVICEID`;
      const extRes = await fetch(extUrl, {
        method: 'GET',
        headers: {
          ...ciamBaseHeaders(subscriptionType, true),
          'Content-Type': 'application/json',
        },
        signal: AbortSignal.timeout(15000),
      });
      const extText = await extRes.text();
      const extBody = parseJsonOrText(extText);
      const extData = asRecord(extBody.data);
      const exchangeCode = typeof extData?.exchange_code === 'string' ? extData.exchange_code.trim() : '';

      if (extRes.ok && exchangeCode) {
        const nowMs = Date.now();
        const tsForSign = tsGmt7WithoutColon(new Date(nowMs));
        const tsHeader = tsGmt7WithoutColon(new Date(nowMs - 5 * 60 * 1000));
        const exHeaders: Record<string, string> = {
          ...ciamBaseHeaders(subscriptionType),
          'Ax-Request-At': tsHeader,
          'Ax-Api-Signature': computeAxApiSignature(tsForSign, contactVal, exchangeCode, 'DEVICEID'),
          'Content-Type': 'application/x-www-form-urlencoded',
        };
        const exForm = new URLSearchParams({
          contactType: 'DEVICEID',
          code: exchangeCode,
          grant_type: 'password',
          contact: contactVal,
          scope: 'openid',
        });
        const exTokenRes = await fetch(url, {
          method: 'POST',
          headers: exHeaders,
          body: exForm.toString(),
          signal: AbortSignal.timeout(15000),
        });
        const exTokenText = await exTokenRes.text();
        const exTokenBody = parseJsonOrText(exTokenText);
        if (
          exTokenRes.ok &&
          typeof exTokenBody.id_token === 'string' &&
          typeof exTokenBody.refresh_token === 'string'
        ) {
          return {
            accessToken:
              typeof exTokenBody.access_token === 'string'
                ? exTokenBody.access_token
                : exTokenBody.id_token,
            idToken: exTokenBody.id_token,
            refreshToken: exTokenBody.refresh_token,
            expiresInSec:
              typeof exTokenBody.expires_in === 'number' ? exTokenBody.expires_in : 3600,
          };
        }
        const exErr = redactPii(
          String(
            exTokenBody.error_description ||
              exTokenBody.errorMessage ||
              exTokenBody.message ||
              exTokenBody.error ||
              `HTTP ${exTokenRes.status}`
          )
        );
        throw new Error(
          `Refresh token & extend-session DEVICEID gagal (${exTokenRes.status}): ${exErr}`
        );
      }

      throw new Error(
        `Refresh token gagal (${res.status}) [${redactPii(combined || 'no detail')}]. ` +
          `extend-session HTTP ${extRes.status} (${redactPii(String(extBody.status || extBody.message || extBody.error || 'no detail'))}).`
      );
    }
    throw new Error(`Refresh token gagal (${res.status}): ${redactPii(combined || `HTTP ${res.status}`)}`);
  }

  if (typeof body.id_token !== 'string' || typeof body.refresh_token !== 'string') {
    throw new Error('Respons refresh token dari CIAM tidak berisi token lengkap.');
  }

  return {
    accessToken: typeof body.access_token === 'string' ? body.access_token : body.id_token,
    idToken: body.id_token,
    refreshToken: body.refresh_token,
    expiresInSec: typeof body.expires_in === 'number' ? body.expires_in : 3600,
  };
}

export async function callLiveGateway(
  apiPath: string,
  payload: Record<string, unknown>,
  idToken: string,
  method: 'POST' | 'GET' = 'POST',
  signatureOverride?: { xSignature: string; sigTimeSec: number; xtimeMs: number }
): Promise<{ ok: boolean; status: number; data: unknown }> {
  const baseApi = getSafeBaseUrl('BASE_API_URL');
  const cleanPath = apiPath.replace(/^\/+/, '');
  const fullUrl = `${baseApi}/${cleanPath}`;
  const device = getActiveDevice();

  const nowMs = signatureOverride?.xtimeMs ?? Date.now();
  const sigTimeSec = signatureOverride?.sigTimeSec ?? Math.floor(nowMs / 1000);
  const envelope = encryptXData(payload, nowMs);

  const effectiveUa = device.user_agent || (getRuntimeConfig('UA') || '').trim();
  const verMatch = effectiveUa.match(/myXL\s*\/\s*([0-9]+(?:\.[0-9]+)+)/i);
  const headers: Record<string, string> = {
    'content-type': 'application/json; charset=utf-8',
    'x-api-key': (getRuntimeConfig('API_KEY') || '').trim(),
    authorization: `Bearer ${idToken}`,
    'x-hv': 'v3',
    'x-signature-time': String(sigTimeSec),
    'x-signature':
      signatureOverride?.xSignature ??
      computeXSignature(idToken, method, cleanPath, sigTimeSec),
    'x-request-id': crypto.randomUUID(),
    'x-request-at': javaLikeTimestamp(new Date(sigTimeSec * 1000)),
    'x-version-app': verMatch?.[1] || '8.9.0',
    'user-agent': effectiveUa,
  };

  const res = await fetch(fullUrl, {
    method,
    headers,
    body: method === 'POST' ? JSON.stringify(envelope) : undefined,
    signal: AbortSignal.timeout(20000),
  });

  const text = await res.text();
  let parsed: unknown = text;
  try {
    const json = JSON.parse(text) as { xdata?: string; xtime?: number };
    parsed = decryptXDataOrRaw(json);
  } catch {
    // Spec §3: if decryption/JSON parse fails, return raw body
    parsed = text;
  }

  return { ok: res.ok, status: res.status, data: parsed };
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

export async function fetchLiveAccountData(
  idToken: string,
  accessToken?: string
): Promise<{
  subscriber_id?: string;
  subscription_type?: string;
  balance?: number;
  expired_at?: string;
  points?: number;
  tier?: string;
}> {
  const effectiveUa = getActiveDevice().user_agent || '';
  const appVer = effectiveUa.match(/myXL\s*\/\s*([0-9]+(?:\.[0-9]+)+)/i)?.[1] || '8.9.0';
  const [profRes, balRes] = await Promise.all([
    callLiveGateway(
      'api/v8/profile',
      {
        access_token: accessToken || idToken,
        app_version: appVer,
        is_enterprise: false,
        lang: 'en',
      },
      idToken
    ),
    callLiveGateway('api/v8/packages/balance-and-credit', { is_enterprise: false, lang: 'en' }, idToken),
  ]);

  const profRoot = asRecord(profRes.data);
  const profData = asRecord(profRoot?.data);
  const profileObj = asRecord(profData?.profile);

  const balRoot = asRecord(balRes.data);
  const balData = asRecord(balRoot?.data);
  const balanceObj = asRecord(balData?.balance);

  if (!profRes.ok && !balRes.ok) {
    throw new Error(`Gateway mengembalikan HTTP ${profRes.status}/${balRes.status} saat memuat profil & saldo.`);
  }

  const remaining = typeof balanceObj?.remaining === 'number' ? balanceObj.remaining : undefined;
  const expUnix = typeof balanceObj?.expired_at === 'number' ? balanceObj.expired_at : undefined;

  return {
    subscriber_id: typeof profileObj?.subscriber_id === 'string' ? profileObj.subscriber_id : undefined,
    subscription_type:
      typeof profileObj?.subscription_type === 'string' ? profileObj.subscription_type : undefined,
    balance: remaining,
    expired_at: expUnix ? new Date(expUnix * 1000).toISOString().slice(0, 10) : undefined,
    points: typeof profileObj?.point === 'number' ? profileObj.point : undefined,
    tier: typeof profileObj?.tier === 'string' ? profileObj.tier : undefined,
  };
}

export async function fetchLivePackages(idToken: string): Promise<{
  packages: ActivePackage[];
  quotas: QuotaBenefit[];
}> {
  const res = await callLiveGateway(
    'api/v8/packages/quota-details',
    { is_enterprise: false, lang: 'en', family_member_id: '' },
    idToken
  );
  if (!res.ok) {
    throw new Error(`Gagal memuat paket aktif dari upstream (HTTP ${res.status}).`);
  }

  const root = asRecord(res.data);
  const data = asRecord(root?.data);
  const rawQuotas = Array.isArray(data?.quotas) ? data.quotas : [];

  const packages: ActivePackage[] = [];
  const flatQuotas: QuotaBenefit[] = [];

  for (const item of rawQuotas) {
    const q = asRecord(item);
    if (!q) continue;
    const pkgId = String(q.quota_code || q.name || crypto.randomUUID().slice(0, 8));
    const pkgName = String(q.name || 'Paket Aktif');
    const expSec = typeof q.expired_at === 'number' ? q.expired_at : 0;
    const expiredAt = expSec ? new Date(expSec * 1000).toISOString().slice(0, 10) : '—';
    const rawBenefits = Array.isArray(q.benefits) ? q.benefits : [];

    const benefits: QuotaBenefit[] = rawBenefits.map((bItem, i) => {
      const b = asRecord(bItem) ?? {};
      const dataType = String(b.data_type || 'DATA');
      const totalBytes = typeof b.total === 'number' ? b.total : 0;
      const remBytes = typeof b.remaining === 'number' ? b.remaining : 0;
      const div = dataType === 'DATA' ? 1024 * 1024 : 1;
      const totalMb = Math.round(totalBytes / div);
      const remMb = Math.round(remBytes / div);
      const benefit: QuotaBenefit = {
        id: `${pkgId}-${i}`,
        name: String(b.name || 'Benefit'),
        category: dataType === 'VOICE' ? 'Voice' : dataType === 'TEXT' ? 'SMS' : 'Data',
        total_mb: totalMb,
        remaining_mb: remMb,
        used_mb: Math.max(0, totalMb - remMb),
        expiry_date: expiredAt,
      };
      flatQuotas.push(benefit);
      return benefit;
    });

    packages.push({
      id: pkgId,
      name: pkgName,
      group_name: String(q.group_name || 'Paket Aktif'),
      expired_at: expiredAt,
      auto_renew: Boolean(q.is_recurring),
      benefits,
    });
  }

  return { packages, quotas: flatQuotas };
}

export async function fetchLiveStoreSegments(idToken: string): Promise<StoreSegment[]> {
  const res = await callLiveGateway(
    'api/v8/configs/store/segments',
    { is_enterprise: false, lang: 'en' },
    idToken
  );
  if (!res.ok) {
    throw new Error(`Gagal memuat segmen store (HTTP ${res.status}).`);
  }
  const root = asRecord(res.data);
  const data = asRecord(root?.data);
  const list = Array.isArray(data?.store_segments) ? data.store_segments : [];
  const mapped: StoreSegment[] = list
    .map((item) => asRecord(item))
    .filter((x): x is Record<string, unknown> => Boolean(x))
    .map((x) => ({
      segment_code: String(x.segment_code || x.code || 'ALL'),
      name: String(x.title || x.name || 'Segmen'),
      description: String(x.description || ''),
    }));
  return mapped.length > 0
    ? [{ segment_code: 'ALL', name: 'Semua Paket', description: 'Seluruh segmen dari upstream' }, ...mapped]
    : [{ segment_code: 'ALL', name: 'Semua Paket', description: 'Segmen store upstream' }];
}

export async function fetchLiveBillingHistory(idToken: string): Promise<BillingInvoice[]> {
  const res = await callLiveGateway(
    'payments/api/v8/transaction-history',
    { is_enterprise: false, lang: 'en' },
    idToken
  );
  if (!res.ok) {
    throw new Error(`Gagal memuat riwayat transaksi upstream (HTTP ${res.status}).`);
  }
  const root = asRecord(res.data);
  const data = asRecord(root?.data);
  const list = Array.isArray(data?.list) ? data.list : [];
  return list
    .map((item) => asRecord(item))
    .filter((x): x is Record<string, unknown> => Boolean(x))
    .map((x) => ({
      invoice_id: String(x.trx_code || x.code || x.transaction_code || 'TX'),
      period: String(x.title || 'Transaksi'),
      issued_at: String(x.formated_date || x.formatted_date || '—'),
      due_date: '—',
      amount:
        typeof x.raw_price === 'number'
          ? x.raw_price
          : typeof x.price === 'number'
            ? x.price
            : 0,
      status: String(x.status || '').toUpperCase().includes('PEND') ? 'Pending' : 'Paid',
      channel: String(x.payment_method_label || x.payment_method || 'Upstream'),
    }));
}

export async function fetchLiveFamily(idToken: string): Promise<FamilyPlanData> {
  const res = await callLiveGateway(
    'sharings/api/v8/family-plan/member-info',
    { group_id: 0, is_enterprise: false, lang: 'en' },
    idToken
  );
  if (!res.ok) {
    throw new Error(`Gagal memuat info Family Plan (HTTP ${res.status}).`);
  }
  const root = asRecord(res.data);
  const data = asRecord(root?.data);
  const membersRaw = Array.isArray(data?.members) ? data.members : [];
  const members = membersRaw
    .map((item, idx) => {
      const m = asRecord(item);
      if (!m) return null;
      return {
        slot: idx + 1,
        role: (String(m.role || '').toUpperCase() === 'PARENT' ? 'Owner' : 'Member') as 'Owner' | 'Member',
        masked_number: redactPii(String(m.msisdn || '—')),
        name: String(m.alias || `Anggota ${idx + 1}`),
        allocated_gb: typeof m.allocation === 'number' ? Number((m.allocation / 1024 ** 3).toFixed(1)) : 0,
        used_gb: typeof m.usage === 'number' ? Number((m.usage / 1024 ** 3).toFixed(1)) : 0,
        status: (String(m.msisdn || '').length > 0 ? 'Active' : 'Invited') as 'Active' | 'Invited',
      };
    })
    .filter((x): x is NonNullable<typeof x> => Boolean(x));

  const totalAllocated = members.reduce((s, m) => s + m.allocated_gb, 0);
  const totalUsed = members.reduce((s, m) => s + m.used_gb, 0);

  return {
    group_name: String(data?.name || 'Family Plan'),
    plan_name: String(data?.parent_alias || 'Paket Akrab'),
    total_shared_gb: totalAllocated,
    used_shared_gb: totalUsed,
    members,
  };
}

const liveOptionCache = new Map<string, {
  option_code: string;
  name: string;
  variant: string;
  price: number;
  family_name: string;
  family_code?: string;
  variant_code?: string;
  is_enterprise?: boolean;
  migration_type?: string;
  token_confirmation: string;
  payment_for: string;
}>();

export function findLiveStoreOption(optionCode: string) {
  return liveOptionCache.get(optionCode) ?? null;
}

export async function fetchLiveStoreFamilies(
  idToken: string,
  segment: string,
  query: string
): Promise<StoreFamily[]> {
  const res = await callLiveGateway(
    'api/v8/xl-stores/families',
    {
      migration_type: '',
      is_enterprise: false,
      is_shareable: false,
      package_category_code: segment === 'ALL' ? '' : segment,
      with_icon_url: true,
      is_migration: false,
      lang: 'en',
    },
    idToken
  );
  if (!res.ok) {
    throw new Error(`Gagal memuat katalog paket upstream (HTTP ${res.status}).`);
  }
  const root = asRecord(res.data);
  const data = asRecord(root?.data);
  const raw = Array.isArray(data?.families) ? data.families : [];
  const q = query.trim().toLowerCase();

  const families = raw
    .map((item) => asRecord(item))
    .filter((x): x is Record<string, unknown> => Boolean(x))
    .map((x) => {
      const famName = String(x.name || 'Family');
      const paymentFor = String(x.payment_for || 'BUY_PACKAGE');
      const options = Array.isArray(x.package_options)
        ? x.package_options
            .map((o) => asRecord(o))
            .filter((o): o is Record<string, unknown> => Boolean(o))
            .map((o) => {
              const mapped = {
                option_code: String(o.package_option_code || o.code || ''),
                name: String(o.name || 'Opsi'),
                variant: String(o.package_variant_name || 'Standard'),
                quota_label: String(o.validity || ''),
                validity_days: typeof o.validity_days === 'number' ? o.validity_days : 30,
                price: typeof o.price === 'number' ? o.price : 0,
                token_confirmation: String(o.token_confirmation || ''),
                description: String(o.tnc || ''),
              };
              if (mapped.option_code) {
                liveOptionCache.set(mapped.option_code, {
                  option_code: mapped.option_code,
                  name: mapped.name,
                  variant: mapped.variant,
                  price: mapped.price,
                  family_name: famName,
                  token_confirmation: mapped.token_confirmation,
                  payment_for: paymentFor,
                });
              }
              return mapped;
            })
        : [];
      return {
        family_code: String(x.code || x.family_code || 'FAM'),
        segment_code: String(x.segment_code || segment || 'ALL'),
        name: famName,
        tagline: String(x.description || ''),
        options,
      };
    });

  return families.filter((fam) => {
    if (!q) return true;
    return (
      fam.name.toLowerCase().includes(q) ||
      fam.family_code.toLowerCase().includes(q) ||
      fam.options.some((o) => o.name.toLowerCase().includes(q) || o.option_code.toLowerCase().includes(q))
    );
  });
}

export async function fetchLiveFamilyByCode(
  idToken: string,
  familyCode: string,
  options?: { isEnterprise?: boolean | null; migrationType?: string | null }
): Promise<FamilyLookupResponse> {
  const cleanCode = familyCode.trim();
  if (!cleanCode) {
    throw new Error('Family code wajib diisi.');
  }

  const isEnterpriseList =
    typeof options?.isEnterprise === 'boolean' ? [options.isEnterprise] : [false, true];
  const migrationTypeList =
    options?.migrationType && options.migrationType !== 'AUTO'
      ? [options.migrationType]
      : ['NONE', 'PRE_TO_PRIOH', 'PRIOH_TO_PRIO', 'PRIO_TO_PRIOH'];

  let resolvedData: Record<string, unknown> | null = null;
  let resolvedIe = false;
  let resolvedMt = 'NONE';
  let lastStatus = 0;

  for (const mt of migrationTypeList) {
    if (resolvedData) break;
    for (const ie of isEnterpriseList) {
      if (resolvedData) break;
      const res = await callLiveGateway(
        'api/v8/xl-stores/options/list',
        {
          is_show_tagging_tab: true,
          is_dedicated_event: true,
          is_transaction_routine: false,
          migration_type: mt,
          package_family_code: cleanCode,
          is_autobuy: false,
          is_enterprise: ie,
          is_pdlp: true,
          referral_code: '',
          is_migration: false,
          lang: 'en',
        },
        idToken
      );
      lastStatus = res.status;
      const root = asRecord(res.data);
      if (!res.ok || root?.status !== 'SUCCESS') {
        continue;
      }
      const data = asRecord(root.data);
      const pkgFamily = asRecord(data?.package_family);
      const famName = String(pkgFamily?.name || '').trim();
      if (data && famName) {
        resolvedData = data;
        resolvedIe = ie;
        resolvedMt = mt;
      }
    }
  }

  if (!resolvedData) {
    throw new Error(
      `Gagal memuat paket untuk family_code ${cleanCode} dari upstream (HTTP ${lastStatus || 404}).`
    );
  }

  const pkgFamily = asRecord(resolvedData.package_family);
  const familyName = String(pkgFamily?.name || cleanCode);
  const familyType = String(pkgFamily?.package_family_type || 'PREPAID');
  const paymentFor = String(pkgFamily?.payment_for || 'BUY_PACKAGE');
  const rcBonusType = String(pkgFamily?.rc_bonus_type || '');
  const priceCurrency: 'Rp' | 'Poin' = rcBonusType === 'MYREWARDS' ? 'Poin' : 'Rp';

  const rawVariants = Array.isArray(resolvedData.package_variants)
    ? resolvedData.package_variants
    : [];

  const variants: FamilyLookupVariant[] = rawVariants
    .map((item) => asRecord(item))
    .filter((v): v is Record<string, unknown> => Boolean(v))
    .map((v) => {
      const variantCode = String(v.package_variant_code || '');
      const variantName = String(v.name || 'Standard');
      const rawOpts = Array.isArray(v.package_options) ? v.package_options : [];
      const mappedOpts: FamilyLookupOption[] = rawOpts
        .map((o) => asRecord(o))
        .filter((o): o is Record<string, unknown> => Boolean(o))
        .map((o, idx) => {
          const optionCode = String(o.package_option_code || '');
          const name = String(o.name || 'Opsi');
          const price = typeof o.price === 'number' ? o.price : 0;
          const validity = String(o.validity || '30 Hari');
          const validityDays = typeof o.validity_days === 'number' ? o.validity_days : 30;
          const tokenConfirmation = String(o.token_confirmation || '');
          const order = typeof o.order === 'number' ? o.order : idx + 1;
          const point = typeof o.point === 'number' ? o.point : 0;

          if (optionCode) {
            liveOptionCache.set(optionCode, {
              option_code: optionCode,
              name,
              variant: variantName,
              price,
              family_name: familyName,
              family_code: cleanCode,
              variant_code: variantCode,
              is_enterprise: resolvedIe,
              migration_type: resolvedMt,
              token_confirmation: tokenConfirmation,
              payment_for: paymentFor,
            });
          }

          return {
            option_code: optionCode,
            name,
            variant: variantName,
            variant_code: variantCode,
            quota_label: validity,
            validity_days: validityDays,
            price,
            token_confirmation: tokenConfirmation,
            description: String(o.tnc || ''),
            order,
            point,
          };
        });

      return {
        variant_code: variantCode,
        name: variantName,
        options: mappedOpts,
      };
    });

  return {
    source: 'live',
    family_code: cleanCode,
    family_name: familyName,
    family_type: familyType,
    payment_for: paymentFor,
    price_currency: priceCurrency,
    is_enterprise: resolvedIe,
    migration_type: resolvedMt,
    variants,
  };
}

async function fetchOptionDetailForPayment(
  optionCode: string,
  idToken: string
): Promise<{
  itemCode: string;
  itemName: string;
  itemPrice: number;
  tokenConfirmation: string;
  paymentFor: string;
} | null> {
  const cached = liveOptionCache.get(optionCode);
  const res = await callLiveGateway(
    'api/v8/xl-stores/options/detail',
    {
      is_transaction_routine: false,
      migration_type: cached?.migration_type || 'NONE',
      package_family_code: cached?.family_code || '',
      family_role_hub: '',
      is_autobuy: false,
      is_enterprise: cached?.is_enterprise ?? false,
      is_shareable: false,
      is_migration: false,
      lang: 'en',
      package_option_code: optionCode,
      is_upsell_pdp: false,
      package_variant_code: cached?.variant_code || '',
    },
    idToken
  );
  if (!res.ok) {
    return cached
      ? {
          itemCode: cached.option_code,
          itemName: cached.name,
          itemPrice: cached.price,
          tokenConfirmation: cached.token_confirmation,
          paymentFor: cached.payment_for || 'BUY_PACKAGE',
        }
      : null;
  }
  const root = asRecord(res.data);
  const data = asRecord(root?.data);
  const pkgOpt = asRecord(data?.package_option);
  const pkgFam = asRecord(data?.package_family);
  return {
    itemCode: String(pkgOpt?.package_option_code || optionCode),
    itemName: String(pkgOpt?.name || cached?.name || optionCode),
    itemPrice: typeof pkgOpt?.price === 'number' ? pkgOpt.price : cached?.price ?? 0,
    tokenConfirmation: String(data?.token_confirmation || cached?.token_confirmation || ''),
    paymentFor: String(pkgFam?.payment_for || cached?.payment_for || 'BUY_PACKAGE'),
  };
}

export async function executeLiveSettlement(params: {
  idToken: string;
  accessToken: string;
  targetOption: string;
  decoyOption: string | null;
  overwriteAmount: number;
  tokenConfirmationIdx: number;
}): Promise<{
  status: string;
  amount_sent: number;
  server_amount: number;
  retried_with_server_amount: boolean;
  raw_response: Record<string, unknown>;
}> {
  const targetDetail = await fetchOptionDetailForPayment(params.targetOption, params.idToken);
  const decoyDetail = params.decoyOption
    ? await fetchOptionDetailForPayment(params.decoyOption, params.idToken)
    : null;

  const items = [
    {
      item_code: targetDetail?.itemCode || params.targetOption,
      product_type: '',
      item_price: targetDetail?.itemPrice ?? params.overwriteAmount,
      item_name: targetDetail?.itemName || params.targetOption,
      tax: 0,
      token_confirmation: targetDetail?.tokenConfirmation || '',
    },
    ...(params.decoyOption
      ? [
          {
            item_code: decoyDetail?.itemCode || params.decoyOption,
            product_type: '',
            item_price: decoyDetail?.itemPrice ?? 0,
            item_name: decoyDetail?.itemName || params.decoyOption,
            tax: 0,
            token_confirmation: decoyDetail?.tokenConfirmation || '',
          },
        ]
      : []),
  ];

  const idx = params.tokenConfirmationIdx < items.length ? params.tokenConfirmationIdx : 0;
  const paymentTarget = items[idx].item_code;
  const tokenConfirmation = items[idx].token_confirmation;
  const paymentFor = targetDetail?.paymentFor || 'BUY_PACKAGE';
  const paymentTargets = items.map((i) => i.item_code).join(';');

  // balance.py Step 1: intercept-page
  await callLiveGateway(
    'misc/api/v8/utility/intercept-page',
    {
      is_enterprise: false,
      lang: 'en',
      package_option_code: items[0].item_code,
    },
    params.idToken
  ).catch(() => {});

  // balance.py Step 2: payment-methods-option
  const pmRes = await callLiveGateway(
    'payments/api/v8/payment-methods-option',
    {
      payment_type: 'PURCHASE',
      is_enterprise: false,
      payment_target: paymentTarget,
      lang: 'en',
      is_referral: false,
      token_confirmation: tokenConfirmation,
    },
    params.idToken
  );

  const pmRoot = asRecord(pmRes.data);
  const pmData = asRecord(pmRoot?.data);
  const tokenPayment = String(pmData?.token_payment || '');
  const tsToSign =
    typeof pmData?.timestamp === 'number' ? pmData.timestamp : Math.floor(Date.now() / 1000);

  if (!pmRes.ok || pmRoot?.status !== 'SUCCESS' || !tokenPayment) {
    return {
      status: `PAYMENT_OPTIONS_HTTP_${pmRes.status}`,
      amount_sent: params.overwriteAmount,
      server_amount: params.overwriteAmount,
      retried_with_server_amount: false,
      raw_response: {
        step: 'payment-methods-option',
        http_status: pmRes.status,
        mode: 'live',
        body: JSON.parse(redactPii(JSON.stringify(pmRes.data))),
      },
    };
  }

  // balance.py Step 3: settlement-multipayment with make_x_signature_payment
  const settlementPath = 'payments/api/v8/settlement-multipayment';
  const sendOnce = async (amount: number) => {
    const xtimeMs = Date.now();
    const sigTimeSec = Math.floor(xtimeMs / 1000);
    const payload = {
      total_discount: 0,
      is_enterprise: false,
      payment_token: '',
      token_payment: tokenPayment,
      activated_autobuy_code: '',
      cc_payment_type: '',
      is_myxl_wallet: false,
      pin: '',
      ewallet_promo_id: '',
      members: [],
      total_fee: 0,
      fingerprint: '',
      autobuy_threshold_setting: { label: '', type: '', value: 0 },
      is_use_point: false,
      lang: 'en',
      payment_method: 'BALANCE',
      timestamp: sigTimeSec,
      points_gained: 0,
      can_trigger_rating: false,
      akrab_members: [],
      akrab_parent_alias: '',
      referral_unique_code: '',
      coupon: '',
      payment_for: paymentFor,
      with_upsell: false,
      topup_number: '',
      stage_token: '',
      authentication_id: '',
      encrypted_payment_token: buildEncryptedField(true),
      token: '',
      token_confirmation: '',
      access_token: params.accessToken,
      wallet_number: '',
      encrypted_authentication_id: buildEncryptedField(true),
      additional_data: {
        original_price: items[items.length - 1].item_price,
        is_spend_limit_temporary: false,
        migration_type: '',
        akrab_m2m_group_id: 'false',
        spend_limit_amount: 0,
        is_spend_limit: false,
        mission_id: '',
        tax: 0,
        quota_bonus: 0,
        cashtag: '',
        is_family_plan: false,
        combo_details: [],
        is_switch_plan: false,
        discount_recurring: 0,
        is_akrab_m2m: false,
        balance_type: 'PREPAID_BALANCE',
        has_bonus: false,
        discount_promo: 0,
      },
      total_amount: amount,
      is_using_autobuy: false,
      items,
    };

    const xSignature = computeXSignaturePayment({
      accessToken: params.accessToken,
      sigTimeSec: tsToSign,
      packageCode: paymentTargets,
      tokenPayment,
      paymentMethod: 'BALANCE',
      paymentFor,
      path: settlementPath,
    });

    return callLiveGateway(settlementPath, payload, params.idToken, 'POST', {
      xSignature,
      sigTimeSec: tsToSign,
      xtimeMs,
    });
  };

  let retried = false;
  let serverAmount = params.overwriteAmount;
  let resp = await sendOnce(params.overwriteAmount);
  const rawText = JSON.stringify(resp.data);

  // Spec §7: retry once if upstream returns "Bizz-err.Amount.Total=<n>"
  const match = rawText.match(/Bizz-err\.Amount\.Total=(\d+)/i);
  if (match && match[1]) {
    serverAmount = Number(match[1]);
    retried = true;
    resp = await sendOnce(serverAmount);
  }

  const respObj = asRecord(resp.data);
  const succeeded = resp.ok && respObj?.status === 'SUCCESS';

  return {
    status: succeeded ? 'SUCCESS' : String(respObj?.status || `HTTP_${resp.status}`),
    amount_sent: params.overwriteAmount,
    server_amount: serverAmount,
    retried_with_server_amount: retried,
    raw_response: {
      http_status: resp.status,
      mode: 'live',
      retried_with_server_amount: retried,
      body: JSON.parse(redactPii(JSON.stringify(resp.data))),
    },
  };
}
