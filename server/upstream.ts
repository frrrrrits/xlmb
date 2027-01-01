import crypto from 'node:crypto';
import {
  buildUpstreamHeaders,
  decryptXDataOrRaw,
  encryptXData,
  maskMsisdn,
} from './crypto.ts';
import {
  getAccount,
  getActiveDevice,
  getDecryptedTokens,
  saveTokensAtomic,
  upsertAccount,
} from './db.ts';
import {
  refreshLiveToken,
  requestLiveOtp,
  submitLiveOtp,
} from './liveClient.ts';
import { findFamilyDirectoryEntry } from './familyDirectory.ts';
import { getRuntimeUpstreamMode } from './runtimeConfig.ts';
import type {
  ActivePackage,
  BillingInvoice,
  FamilyLookupOption,
  FamilyLookupResponse,
  FamilyLookupVariant,
  FamilyMember,
  QuotaBenefit,
  StoreFamily,
  StoreOption,
  StoreSegment,
} from './types.ts';

export function getUpstreamMode(): 'sandbox' | 'live' {
  return getRuntimeUpstreamMode();
}

// Single-flight token refresh state (Spec §2 & §7d: 10 parallel requests -> exact 1 refresh)
let inFlightRefresh: Promise<{ ok: boolean; expiresAt: number; refreshCount: number; error?: string }> | null = null;
let totalRefreshCalls = 0;

export function getRefreshMetrics() {
  return { total_refresh_calls: totalRefreshCalls, in_flight: Boolean(inFlightRefresh) };
}

export async function refreshTokenSingleFlight(force = false): Promise<{
  ok: boolean;
  expiresAt: number;
  refreshCount: number;
  error?: string;
}> {
  const existing = getDecryptedTokens();
  if (!existing) {
    return { ok: false, expiresAt: 0, refreshCount: totalRefreshCalls, error: 'Token tidak ditemukan.' };
  }

  // Refresh skew = 300s (Spec §10 Fase 3)
  const skewMs = 300 * 1000;
  if (!force && existing.expiresAt - Date.now() > skewMs) {
    return { ok: true, expiresAt: existing.expiresAt, refreshCount: totalRefreshCalls };
  }

  if (inFlightRefresh) {
    return inFlightRefresh;
  }

  inFlightRefresh = (async () => {
    try {
      if (getUpstreamMode() === 'live') {
        const account = getAccount();
        const refreshed = await refreshLiveToken(
          existing.refreshToken,
          account?.subscriber_id,
          account?.subscription_type
        );
        totalRefreshCalls += 1;
        const nextExpiresAt = Date.now() + refreshed.expiresInSec * 1000;
        saveTokensAtomic({
          accountId: existing.accountId,
          accessToken: refreshed.accessToken,
          idToken: refreshed.idToken,
          refreshToken: refreshed.refreshToken,
          expiresAt: nextExpiresAt,
        });
        return { ok: true, expiresAt: nextExpiresAt, refreshCount: totalRefreshCalls };
      }

      // Sandbox latency to prove concurrent single-flight coalescing
      await new Promise((resolve) => setTimeout(resolve, 180));
      totalRefreshCalls += 1;
      const nextExpiresAt = Date.now() + 3600 * 1000;
      const device = getActiveDevice();

      const _headers = buildUpstreamHeaders({
        idToken: existing.idToken,
        method: 'POST',
        path: '/realms/xl-ciam/protocol/openid-connect/token',
        userAgent: device.user_agent,
      });
      void _headers;

      saveTokensAtomic({
        accountId: existing.accountId,
        accessToken: `acc_${crypto.randomBytes(18).toString('hex')}`,
        idToken: `idt_${crypto.randomBytes(18).toString('hex')}`,
        refreshToken: `ref_${crypto.randomBytes(18).toString('hex')}`,
        expiresAt: nextExpiresAt,
      });

      return { ok: true, expiresAt: nextExpiresAt, refreshCount: totalRefreshCalls };
    } catch (err) {
      return {
        ok: false,
        expiresAt: 0,
        refreshCount: totalRefreshCalls,
        error: err instanceof Error ? err.message : 'Refresh token gagal.',
      };
    } finally {
      inFlightRefresh = null;
    }
  })();

  return inFlightRefresh;
}

// In-memory OTP challenge tracker
let pendingOtp: { msisdn: string; code: string | null; subscriberId?: string; expiresAt: number } | null = null;

export function hasPendingOtp(): { pending: boolean; msisdn: string | null; hint: string | null } {
  if (!pendingOtp || Date.now() > pendingOtp.expiresAt) {
    pendingOtp = null;
    return { pending: false, msisdn: null, hint: null };
  }
  return {
    pending: true,
    msisdn: pendingOtp.msisdn,
    hint: getUpstreamMode() === 'sandbox' ? pendingOtp.code : null,
  };
}

export async function requestOtp(msisdnRaw: string): Promise<{
  ok: boolean;
  masked_msisdn: string;
  otp_hint: string | null;
}> {
  const digits = msisdnRaw.replace(/\D/g, '');
  const normalized = digits.startsWith('0') ? `62${digits.slice(1)}` : digits;
  if (normalized.length < 9 || normalized.length > 15) {
    throw new Error('Nomor MSISDN harus terdiri dari 9–15 digit.');
  }

  if (getUpstreamMode() === 'live') {
    const live = await requestLiveOtp(normalized);
    pendingOtp = {
      msisdn: normalized,
      code: null,
      subscriberId: live.subscriber_id,
      expiresAt: Date.now() + 5 * 60 * 1000,
    };
    return {
      ok: true,
      masked_msisdn: maskMsisdn(normalized),
      otp_hint: null,
    };
  }

  const code = '248910';
  pendingOtp = {
    msisdn: normalized,
    code,
    expiresAt: Date.now() + 5 * 60 * 1000,
  };
  return {
    ok: true,
    masked_msisdn: maskMsisdn(normalized),
    otp_hint: code,
  };
}

export async function verifyOtpAndCreateAccount(code: string) {
  if (!pendingOtp || Date.now() > pendingOtp.expiresAt) {
    throw new Error('Sesi OTP tidak ditemukan atau sudah kedaluwarsa. Minta OTP baru.');
  }

  const msisdn = pendingOtp.msisdn;
  const subHint = pendingOtp.subscriberId;

  if (getUpstreamMode() === 'live') {
    const liveTokens = await submitLiveOtp(msisdn, code);
    pendingOtp = null;
    const existing = getAccount();
    const account = upsertAccount({
      number: msisdn,
      subscriber_id:
        subHint ??
        existing?.subscriber_id ??
        `sub_${crypto.createHash('sha256').update(msisdn).digest('hex').slice(0, 12)}`,
      subscription_type: existing?.subscription_type ?? 'PREPAID',
      balance: existing?.balance ?? 0,
      expired_at: existing?.expired_at ?? '—',
      points: existing?.points ?? 0,
      tier: existing?.tier ?? '—',
    });
    const expiresAt = Date.now() + liveTokens.expiresInSec * 1000;
    saveTokensAtomic({
      accountId: account.id,
      accessToken: liveTokens.accessToken,
      idToken: liveTokens.idToken,
      refreshToken: liveTokens.refreshToken,
      expiresAt,
    });
    return { account, expiresAt };
  }

  if (code.trim() !== pendingOtp.code) {
    throw new Error('Kode OTP tidak cocok.');
  }

  pendingOtp = null;

  const existing = getAccount();
  const account = upsertAccount({
    number: msisdn,
    subscriber_id:
      existing?.subscriber_id ??
      `sub_${crypto.createHash('sha256').update(msisdn).digest('hex').slice(0, 12)}`,
    subscription_type: 'PREPAID',
    balance: existing?.balance ?? 145000,
    expired_at: '2027-02-18',
    points: existing?.points ?? 2480,
    tier: 'Gold',
  });

  const expiresAt = Date.now() + 3600 * 1000;
  saveTokensAtomic({
    accountId: account.id,
    accessToken: `acc_${crypto.randomBytes(18).toString('hex')}`,
    idToken: `idt_${crypto.randomBytes(18).toString('hex')}`,
    refreshToken: `ref_${crypto.randomBytes(18).toString('hex')}`,
    expiresAt,
  });

  return { account, expiresAt };
}

export const STORE_SEGMENTS: StoreSegment[] = [
  { segment_code: 'ALL', name: 'Semua Paket', description: 'Katalog lengkap kuota utama, akrab, dan roaming' },
  { segment_code: 'XTRA', name: 'Xtra Combo', description: 'Kuota utama 24 jam + bonus aplikasi & telepon' },
  { segment_code: 'AKRAB', name: 'Paket Akrab', description: 'Kuota bersama keluarga hingga 4 anggota' },
  { segment_code: 'EDU', name: 'Conference & Edu', description: 'Akses harian & mingguan kerja/belajar jarak jauh' },
  { segment_code: 'ROAM', name: 'Roaming Pass', description: 'Paket data lintas negara Asia Tenggara & global' },
];

export const STORE_FAMILIES: StoreFamily[] = [
  {
    family_code: 'FAM-XTRA-PLUS',
    segment_code: 'XTRA',
    name: 'Xtra Combo Plus',
    tagline: 'Kuota utama + bonus kuota lokal & streaming tanpa batas waktu.',
    options: [
      {
        option_code: 'XCP-10GB-30D',
        name: 'Xtra Combo Plus 10GB',
        variant: 'Regular',
        quota_label: '10 GB + 2 GB Lokal',
        validity_days: 30,
        price: 55000,
        token_confirmation: 'tok_xcp_10gb_30d',
        description: 'Aktif 30 hari, bonus akses WhatsApp & LINE.',
      },
      {
        option_code: 'XCP-20GB-30D',
        name: 'Xtra Combo Plus 20GB',
        variant: 'VIP',
        quota_label: '20 GB + 5 GB Lokal',
        validity_days: 30,
        price: 89000,
        token_confirmation: 'tok_xcp_20gb_30d',
        description: 'Prioritas jaringan 5G, akumulasi sisa kuota.',
      },
      {
        option_code: 'XCP-35GB-30D',
        name: 'Xtra Combo Plus 35GB',
        variant: 'VIP',
        quota_label: '35 GB + 10 GB Lokal',
        validity_days: 30,
        price: 129000,
        token_confirmation: 'tok_xcp_35gb_30d',
        description: 'Termasuk 40 menit telepon ke semua operator.',
      },
    ],
  },
  {
    family_code: 'FAM-AKRAB-SHARE',
    segment_code: 'AKRAB',
    name: 'Paket Akrab Keluarga',
    tagline: 'Satu kuota besar yang dapat dibagikan langsung ke slot keluarga.',
    options: [
      {
        option_code: 'AKR-25GB-30D',
        name: 'Akrab 25GB',
        variant: '2 Slot',
        quota_label: '25 GB Bersama',
        validity_days: 30,
        price: 68000,
        token_confirmation: 'tok_akr_25gb_30d',
        description: 'Cocok untuk 2 anggota dengan kontrol alokasi per nomor.',
      },
      {
        option_code: 'AKR-63GB-30D',
        name: 'Akrab 63GB',
        variant: '3 Slot',
        quota_label: '63 GB Bersama',
        validity_days: 30,
        price: 112000,
        token_confirmation: 'tok_akr_63gb_30d',
        description: 'Kuota bersama 3 anggota + kuota pribadi tiap slot.',
      },
    ],
  },
  {
    family_code: 'FAM-CONF-ADDON',
    segment_code: 'EDU',
    name: 'Add-on Conference',
    tagline: 'Paket kecil khusus rapat daring dan ruang kelas virtual.',
    options: [
      {
        option_code: 'CNF-5GB-7D',
        name: 'Conference 5GB',
        variant: '7 Hari',
        quota_label: '5 GB Meet / Zoom',
        validity_days: 7,
        price: 12000,
        token_confirmation: 'tok_cnf_5gb_7d',
        description: 'Berlaku untuk Zoom, Google Meet, dan Teams.',
      },
      {
        option_code: 'CNF-15GB-30D',
        name: 'Conference 15GB',
        variant: '30 Hari',
        quota_label: '15 GB Meet / Zoom',
        validity_days: 30,
        price: 25000,
        token_confirmation: 'tok_cnf_15gb_30d',
        description: 'Kuota khusus produktivitas satu bulan penuh.',
      },
    ],
  },
  {
    family_code: 'FAM-ROAM-ASEAN',
    segment_code: 'ROAM',
    name: 'XL Pass ASEAN',
    tagline: 'Gunakan kuota utama Anda saat bepergian di Asia Tenggara.',
    options: [
      {
        option_code: 'XLP-3D-SGMY',
        name: 'XL Pass 3 Hari',
        variant: 'SG/MY/TH',
        quota_label: 'Kuota Utama Aktif',
        validity_days: 3,
        price: 75000,
        token_confirmation: 'tok_xlp_3d',
        description: 'Berlaku di Singapura, Malaysia, dan Thailand.',
      },
    ],
  },
];

const sandboxFamilyOptionCache = new Map<string, StoreOption & { family_name: string }>();

export function findStoreOption(optionCode: string): (StoreOption & { family_name: string }) | null {
  for (const fam of STORE_FAMILIES) {
    const found = fam.options.find((o) => o.option_code === optionCode);
    if (found) {
      return { ...found, family_name: fam.name };
    }
  }
  return sandboxFamilyOptionCache.get(optionCode) ?? null;
}

export function lookupSandboxFamilyByCode(
  familyCode: string,
  options?: { isEnterprise?: boolean | null; migrationType?: string | null }
): FamilyLookupResponse {
  const cleanCode = familyCode.trim();
  const builtIn = STORE_FAMILIES.find(
    (f) => f.family_code.toLowerCase() === cleanCode.toLowerCase()
  );
  if (builtIn) {
    return {
      source: 'sandbox',
      family_code: builtIn.family_code,
      family_name: builtIn.name,
      family_type: 'PREPAID',
      payment_for: 'BUY_PACKAGE',
      price_currency: 'Rp',
      is_enterprise: Boolean(options?.isEnterprise),
      migration_type:
        options?.migrationType && options.migrationType !== 'AUTO' ? options.migrationType : 'NONE',
      variants: [
        {
          variant_code: `VAR-${builtIn.segment_code}`,
          name: builtIn.name,
          options: builtIn.options.map((opt, idx) => ({
            ...opt,
            variant_code: `VAR-${builtIn.segment_code}`,
            order: idx + 1,
            point: Math.round(opt.price / 1000),
          })),
        },
      ],
    };
  }

  const entry = findFamilyDirectoryEntry(cleanCode);
  const familyName = entry?.name || `Family ${cleanCode.slice(0, 8)}`;
  const seed = crypto.createHash('sha256').update(cleanCode.toLowerCase()).digest();
  const shortTag = cleanCode.replace(/[^a-z0-9]/gi, '').slice(0, 8).toUpperCase() || 'CUSTOM';
  const isEnterprise =
    typeof options?.isEnterprise === 'boolean'
      ? options.isEnterprise
      : /biz|office|infinet/i.test(familyName);
  const migrationType =
    options?.migrationType && options.migrationType !== 'AUTO' ? options.migrationType : 'NONE';

  const basePrices = [
    15000 + (seed[0] % 5) * 5000,
    35000 + (seed[1] % 6) * 5000,
    65000 + (seed[2] % 8) * 5000,
  ];

  const v1Code = `VAR-${shortTag}-REG`;
  const v2Code = `VAR-${shortTag}-PLUS`;

  const makeOpt = (
    idx: number,
    variantName: string,
    variantCode: string,
    label: string,
    days: number,
    price: number
  ): FamilyLookupOption => {
    const optionCode = `FC-${shortTag}-${idx}`;
    const opt: FamilyLookupOption = {
      option_code: optionCode,
      name: `${familyName} ${label}`,
      variant: variantName,
      variant_code: variantCode,
      quota_label: `${days} Hari`,
      validity_days: days,
      price,
      token_confirmation: `tok_${shortTag.toLowerCase()}_${idx}`,
      description: `Simulasi opsi ${familyName} untuk family_code ${cleanCode}.`,
      order: idx,
      point: Math.round(price / 1000),
    };
    sandboxFamilyOptionCache.set(optionCode, {
      ...opt,
      family_name: familyName,
    });
    return opt;
  };

  const variants: FamilyLookupVariant[] = [
    {
      variant_code: v1Code,
      name: `${familyName} · Reguler`,
      options: [
        makeOpt(1, `${familyName} · Reguler`, v1Code, 'Mini 7D', 7, basePrices[0]),
        makeOpt(2, `${familyName} · Reguler`, v1Code, 'Standard 30D', 30, basePrices[1]),
      ],
    },
    {
      variant_code: v2Code,
      name: `${familyName} · Pro`,
      options: [makeOpt(3, `${familyName} · Pro`, v2Code, 'Max 30D', 30, basePrices[2])],
    },
  ];

  return {
    source: 'sandbox',
    family_code: cleanCode,
    family_name: familyName,
    family_type: /prio|postpaid/i.test(familyName) ? 'POSTPAID' : 'PREPAID',
    payment_for: /bonus|reward/i.test(familyName) ? 'REDEEM' : 'BUY_PACKAGE',
    price_currency: /myrewards|poin/i.test(familyName) ? 'Poin' : 'Rp',
    is_enterprise: isEnterprise,
    migration_type: migrationType,
    variants,
  };
}

// Live quota state shifted slightly each Sentry poll to demonstrate time-series monitoring
let quotaSnapshot: QuotaBenefit[] = [
  {
    id: 'q-main',
    name: 'Kuota Utama 24 Jam',
    category: 'Data',
    total_mb: 20480,
    remaining_mb: 14820,
    used_mb: 5660,
    expiry_date: '2027-01-24',
  },
  {
    id: 'q-local',
    name: 'Kuota Area Lokal',
    category: 'Local',
    total_mb: 5120,
    remaining_mb: 3940,
    used_mb: 1180,
    expiry_date: '2027-01-24',
  },
  {
    id: 'q-conf',
    name: 'Add-on Conference',
    category: 'App',
    total_mb: 5120,
    remaining_mb: 4410,
    used_mb: 710,
    expiry_date: '2027-01-05',
  },
  {
    id: 'q-voice',
    name: 'Telepon Semua Operator',
    category: 'Voice',
    total_mb: 60,
    remaining_mb: 42,
    used_mb: 18,
    expiry_date: '2027-01-24',
  },
];

export function getActivePackages(): ActivePackage[] {
  return [
    {
      id: 'pkg-xcp-20',
      name: 'Xtra Combo Plus 20GB',
      group_name: 'Paket Utama',
      expired_at: '2027-01-24',
      auto_renew: true,
      benefits: quotaSnapshot.slice(0, 2),
    },
    {
      id: 'pkg-conf-5',
      name: 'Add-on Conference 5GB',
      group_name: 'Add-on',
      expired_at: '2027-01-05',
      auto_renew: false,
      benefits: [quotaSnapshot[2]],
    },
    {
      id: 'pkg-voice-bundle',
      name: 'Bonus Telepon Operator Lain',
      group_name: 'Bonus',
      expired_at: '2027-01-24',
      auto_renew: false,
      benefits: [quotaSnapshot[3]],
    },
  ];
}

export function pollQuotaDetails(): QuotaBenefit[] {
  // Deterministic subtle consumption delta for sandbox Sentry graphing
  quotaSnapshot = quotaSnapshot.map((q) => {
    if (q.category === 'Voice') return q;
    const step = q.id === 'q-main' ? 12 + Math.floor(Math.random() * 24) : Math.floor(Math.random() * 9);
    const nextRemaining = Math.max(0, q.remaining_mb - step);
    return {
      ...q,
      remaining_mb: nextRemaining,
      used_mb: q.total_mb - nextRemaining,
    };
  });
  return quotaSnapshot.map((q) => ({ ...q }));
}

export function getBillingHistory(): BillingInvoice[] {
  return [
    {
      invoice_id: 'INV-202612-0041',
      period: 'Desember 2026',
      issued_at: '2026-12-04',
      due_date: '2026-12-18',
      amount: 89000,
      status: 'Paid',
      channel: 'Pulsa Balance',
    },
    {
      invoice_id: 'INV-202611-0038',
      period: 'November 2026',
      issued_at: '2026-11-04',
      due_date: '2026-11-18',
      amount: 90000,
      status: 'Paid',
      channel: 'Pulsa Balance (Decoy v1)',
    },
    {
      invoice_id: 'INV-202610-0029',
      period: 'Oktober 2026',
      issued_at: '2026-10-04',
      due_date: '2026-10-18',
      amount: 55000,
      status: 'Paid',
      channel: 'QRIS Settlement',
    },
  ];
}

export function getFamilyPlan(): {
  group_name: string;
  plan_name: string;
  total_shared_gb: number;
  used_shared_gb: number;
  members: FamilyMember[];
} {
  return {
    group_name: 'Keluarga Utama',
    plan_name: 'Akrab 63GB (3 Slot)',
    total_shared_gb: 63,
    used_shared_gb: 29.4,
    members: [
      {
        slot: 1,
        role: 'Owner',
        masked_number: maskMsisdn(getAccount()?.number ?? '6281700008899'),
        name: 'Pengelola',
        allocated_gb: 30,
        used_gb: 14.8,
        status: 'Active',
      },
      {
        slot: 2,
        role: 'Member',
        masked_number: '62878****214',
        name: 'Anggota 2',
        allocated_gb: 20,
        used_gb: 11.2,
        status: 'Active',
      },
      {
        slot: 3,
        role: 'Member',
        masked_number: '62819****507',
        name: 'Anggota 3',
        allocated_gb: 13,
        used_gb: 3.4,
        status: 'Active',
      },
    ],
  };
}

// Simulate settlement call with xdata envelope & optional Bizz-err.Amount.Total retry (Spec §7)
export function executeSettlement(params: {
  idToken: string;
  targetOption: string;
  decoyOption: string | null;
  overwriteAmount: number;
  tokenConfirmationIdx: number;
  simulateAmountMismatch: boolean;
}) {
  const device = getActiveDevice();
  const path = '/payments/api/v8/settlement-balance';
  const headers = buildUpstreamHeaders({
    idToken: params.idToken,
    method: 'POST',
    path,
    userAgent: device.user_agent,
  });

  const payload = {
    item_payment_type: 'BALANCE',
    items: params.decoyOption
      ? [
          { item_code: params.targetOption, token_confirmation_idx: params.tokenConfirmationIdx },
          { item_code: params.decoyOption, token_confirmation_idx: params.tokenConfirmationIdx + 1 },
        ]
      : [{ item_code: params.targetOption, token_confirmation_idx: params.tokenConfirmationIdx }],
    overwrite_amount: params.overwriteAmount,
  };

  const envelope = encryptXData(payload);

  // Demonstrate spec §7 single retry on "Bizz-err.Amount.Total=<n>"
  let retried = false;
  let serverAmount = params.overwriteAmount;
  const trace: Array<{ attempt: number; amount_sent: number; result: string }> = [];

  if (params.simulateAmountMismatch) {
    const adjusted = params.overwriteAmount + 1000;
    trace.push({
      attempt: 1,
      amount_sent: params.overwriteAmount,
      result: `Bizz-err.Amount.Total=${adjusted}`,
    });
    retried = true;
    serverAmount = adjusted;
    trace.push({
      attempt: 2,
      amount_sent: serverAmount,
      result: 'SUCCESS',
    });
  } else {
    trace.push({
      attempt: 1,
      amount_sent: params.overwriteAmount,
      result: 'SUCCESS',
    });
  }

  const decryptedPreview = decryptXDataOrRaw(envelope);

  return {
    status: 'SUCCESS',
    amount_sent: params.overwriteAmount,
    server_amount: serverAmount,
    retried_with_server_amount: retried,
    raw_response: {
      code: '000',
      status: 'SUCCESS',
      mode: getUpstreamMode(),
      path,
      request_id: headers['x-request-id'],
      signature_time: headers['x-signature-time'],
      decoy_attached: Boolean(params.decoyOption),
      attempts: trace,
      envelope_xtime: envelope.xtime,
      payload_summary: decryptedPreview,
    },
  };
}
