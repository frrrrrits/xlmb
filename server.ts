import 'dotenv/config';
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import { createServer as createViteServer } from 'vite';
import {
  buildAxFingerprint,
  buildUpstreamHeaders,
  computeXSignature,
  encryptXData,
  hashSessionToken,
  maskMsisdn,
  redactPii,
} from './server/crypto.ts';
import {
  DEFAULT_USER_AGENT,
  applyCardamomExtractionToRuntime,
  clearActiveWebSessions,
  clearSensitiveSessionData,
  clearSentrySamples,
  createWebSession,
  db,
  deleteCardamomExtraction,
  getAccount,
  getActiveDevice,
  getCardamomExtractionById,
  getDbStats,
  getDecoyByVariant,
  getDecryptedTokens,
  getExpectedUserAgent,
  getPurchaseByQuoteId,
  getStoredTokenRow,
  getWebSessionByTokenHash,
  listCardamomExtractions,
  listPurchaseHistory,
  listSentrySamples,
  regenerateDevice,
  resetRuntimeOverrides,
  saveCardamomExtraction,
  saveTokensAtomic,
  setUpstreamModeSetting,
  syncActiveDevice,
  touchWebSession,
  updateAccountBalance,
  upsertAccount,
} from './server/db.ts';
import { getRuntimeConfig, getRuntimeOverrideStatus } from './server/runtimeConfig.ts';
import {
  evaluateEnvMatches,
  extractCardamomFromFile,
  formatCardamomEnv,
  formatCardamomJson,
  formatCardamomTxt,
  parseCardamomConfigImport,
} from './server/cardamom.ts';
import { queryEndpoints } from './server/endpoints.ts';
import { searchFamilyDirectory } from './server/familyDirectory.ts';
import {
  executeLiveSettlement,
  fetchLiveAccountData,
  fetchLiveBillingHistory,
  fetchLiveFamily,
  fetchLiveFamilyByCode,
  fetchLivePackages,
  fetchLiveStoreFamilies,
  fetchLiveStoreSegments,
  findLiveStoreOption,
  getEnvConfigStatus,
} from './server/liveClient.ts';
import { sentryWorker } from './server/sentry.ts';
import { AppState, DecoyVariant } from './server/types.ts';
import {
  STORE_FAMILIES,
  STORE_SEGMENTS,
  executeSettlement,
  findStoreOption,
  getActivePackages,
  getBillingHistory,
  getFamilyPlan,
  getRefreshMetrics,
  getUpstreamMode,
  hasPendingOtp,
  lookupSandboxFamilyByCode,
  refreshTokenSingleFlight,
  requestOtp,
  verifyOtpAndCreateAccount,
} from './server/upstream.ts';

const PORT = Number(process.env.PORT || 3000);
const isProd = process.env.NODE_ENV === 'production';

// Lightweight in-memory rate limiter for auth routes
const authAttempts = new Map<string, { count: number; resetAt: number }>();
function rateLimitAuth(req: Request, res: Response, next: NextFunction) {
  const key = req.ip || 'local';
  const now = Date.now();
  const entry = authAttempts.get(key);
  if (!entry || now > entry.resetAt) {
    authAttempts.set(key, { count: 1, resetAt: now + 60_000 });
    next();
    return;
  }
  if (entry.count >= 40) {
    res.status(429).json({ error: 'Terlalu banyak permintaan. Coba lagi sebentar.' });
    return;
  }
  entry.count += 1;
  next();
}

interface AuthedRequest extends Request {
  session?: {
    id: string;
    accountId: string;
    csrf: string;
    boundAxFp: string;
    boundUa: string;
  };
}

function extractBearer(req: Request): string | null {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) return null;
  return header.slice(7).trim() || null;
}

function resolveSession(req: Request) {
  const token = extractBearer(req);
  if (!token) return null;
  const row = getWebSessionByTokenHash(hashSessionToken(token));
  if (!row) return null;
  const device = getActiveDevice();
  if (row.bound_ax_fp !== device.ax_fp || row.bound_ua !== device.user_agent) {
    return null;
  }
  touchWebSession(row.id);
  return {
    id: row.id,
    accountId: row.account_id,
    csrf: row.csrf,
    boundAxFp: row.bound_ax_fp,
    boundUa: row.bound_ua,
  };
}

function requireAuth(req: AuthedRequest, res: Response, next: NextFunction) {
  const session = resolveSession(req);
  if (!session) {
    res.status(401).json({ error: 'Sesi tidak aktif. Silakan masuk atau pulihkan sesi.' });
    return;
  }
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
    const csrf = req.headers['x-csrf-token'];
    if (typeof csrf !== 'string' || csrf !== session.csrf) {
      res.status(403).json({ error: 'Token CSRF tidak valid.' });
      return;
    }
  }
  req.session = session;
  next();
}

function buildAuthState(req: Request) {
  const session = resolveSession(req);
  const storedToken = getStoredTokenRow();
  const account = getAccount();
  const device = getActiveDevice();
  const pending = hasPendingOtp();

  // Check if saved device matches active runtime UA & fingerprint
  const expectedUa = getExpectedUserAgent();
  const expectedFp = buildAxFingerprint({
    manufacturer: device.manufacturer,
    model: device.model,
    androidRelease: device.android_release,
    msisdn: account?.number || '6281700008899',
  });
  const fpMatches = device.is_active === 1 && device.ax_fp === expectedFp.axFp;
  const uaMatches = device.is_active === 1 && device.user_agent === expectedUa;

  if (session && account) {
    return {
      state: AppState.Authenticated,
      needs_otp: false,
      has_refresh: Boolean(storedToken),
      fp_matches: session.boundAxFp === device.ax_fp,
      ua_matches: session.boundUa === device.user_agent,
      masked_msisdn: maskMsisdn(account.number),
      otp_hint: null,
      upstream_mode: getUpstreamMode(),
      csrf: session.csrf,
      session_expires_at: storedToken?.expires_at ?? null,
    };
  }

  return {
    state: pending.pending ? AppState.OtpPending : AppState.Unauthenticated,
    needs_otp: !storedToken || !fpMatches || !uaMatches,
    has_refresh: Boolean(storedToken),
    fp_matches: fpMatches,
    ua_matches: uaMatches,
    masked_msisdn: maskMsisdn(pending.msisdn ?? account?.number ?? null),
    otp_hint: pending.hint,
    upstream_mode: getUpstreamMode(),
    csrf: null,
    session_expires_at: storedToken?.expires_at ?? null,
  };
}

async function createApp() {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '1mb' }));

  // Redacted API request logger (never logs PII or tokens)
  app.use('/api', (req, _res, next) => {
    const safeUrl = redactPii(req.originalUrl);
    if (process.env.DEBUG_API === '1') {
      console.log(`[api] ${req.method} ${safeUrl}`);
    }
    next();
  });

  const api = express.Router();

  // --- Auth routes (Spec §5) ---
  api.get('/auth/state', (req, res) => {
    res.json(buildAuthState(req));
  });

  api.post('/auth/sync-device', rateLimitAuth, (req, res) => {
    const account = getAccount();
    const userAgent = typeof req.body?.user_agent === 'string' ? req.body.user_agent.trim() : undefined;
    const axFp = typeof req.body?.ax_fp === 'string' ? req.body.ax_fp.trim() : undefined;
    const axDeviceId =
      typeof req.body?.ax_device_id === 'string' ? req.body.ax_device_id.trim() : undefined;
    const rawMsisdn =
      typeof req.body?.msisdn === 'string' ? req.body.msisdn.replace(/\D/g, '') : undefined;
    const normalizedMsisdn = rawMsisdn
      ? rawMsisdn.startsWith('0')
        ? `62${rawMsisdn.slice(1)}`
        : rawMsisdn
      : account?.number;

    const device = syncActiveDevice({
      msisdn: normalizedMsisdn,
      userAgent,
      axFp,
      axDeviceId,
    });

    res.json({
      ok: true,
      device: {
        ax_fp: device.ax_fp,
        ax_device_id: device.ax_device_id,
        user_agent: device.user_agent,
        manufacturer: device.manufacturer,
        model: device.model,
        android_release: device.android_release,
      },
      auth_state: buildAuthState(req),
    });
  });

  api.post('/auth/otp/request', rateLimitAuth, async (req, res) => {
    try {
      const msisdn = typeof req.body?.msisdn === 'string' ? req.body.msisdn : '';
      const digits = msisdn.replace(/\D/g, '');
      const normalized = digits.startsWith('0') ? `62${digits.slice(1)}` : digits;
      if (normalized.length >= 9) {
        syncActiveDevice({ msisdn: normalized });
      }
      const result = await requestOtp(msisdn);
      res.json({
        ...result,
        state: AppState.OtpPending,
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Gagal meminta OTP.' });
    }
  });

  api.post('/auth/otp/submit', rateLimitAuth, async (req, res) => {
    try {
      const code = typeof req.body?.code === 'string' ? req.body.code : '';
      const { account, expiresAt } = await verifyOtpAndCreateAccount(code);
      const device = syncActiveDevice({ msisdn: account.number });
      const sessionToken = crypto.randomBytes(32).toString('base64url');
      const csrf = crypto.randomBytes(24).toString('base64url');

      createWebSession({
        accountId: account.id,
        tokenHash: hashSessionToken(sessionToken),
        csrf,
        boundAxFp: device.ax_fp,
        boundUa: device.user_agent,
      });

      res.json({
        ok: true,
        state: AppState.Authenticated,
        session_token: sessionToken,
        csrf,
        masked_msisdn: maskMsisdn(account.number),
        session_expires_at: expiresAt,
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Verifikasi OTP gagal.' });
    }
  });

  api.post('/auth/restore', rateLimitAuth, async (req, res) => {
    const tokens = getDecryptedTokens();
    const account = getAccount();
    if (!tokens || !account) {
      res.status(400).json({
        error: 'Tidak ada refresh token tersimpan. Silakan login menggunakan OTP atau impor refresh_token.json.',
      });
      return;
    }

    const optUa = typeof req.body?.user_agent === 'string' ? req.body.user_agent.trim() : undefined;
    const optFp = typeof req.body?.ax_fp === 'string' ? req.body.ax_fp.trim() : undefined;
    const optDevId =
      typeof req.body?.ax_device_id === 'string' ? req.body.ax_device_id.trim() : undefined;

    const device = syncActiveDevice({
      msisdn: account.number,
      userAgent: optUa,
      axFp: optFp,
      axDeviceId: optDevId,
    });

    const refreshed = await refreshTokenSingleFlight(true);
    if (!refreshed.ok) {
      res.status(401).json({ error: refreshed.error || 'Gagal memulihkan sesi dari refresh token.' });
      return;
    }

    const sessionToken = crypto.randomBytes(32).toString('base64url');
    const csrf = crypto.randomBytes(24).toString('base64url');

    createWebSession({
      accountId: account.id,
      tokenHash: hashSessionToken(sessionToken),
      csrf,
      boundAxFp: device.ax_fp,
      boundUa: device.user_agent,
    });

    res.json({
      ok: true,
      state: AppState.Authenticated,
      session_token: sessionToken,
      csrf,
      masked_msisdn: maskMsisdn(account.number),
      session_expires_at: refreshed.expiresAt,
      refresh_count: refreshed.refreshCount,
    });
  });

  // Import an existing refresh_token session (e.g. migrated from me-cli-sunset refresh_token.json)
  api.post('/auth/import-refresh', rateLimitAuth, async (req, res) => {
    const refreshToken = typeof req.body?.refresh_token === 'string' ? req.body.refresh_token.trim() : '';
    const subscriberId = typeof req.body?.subscriber_id === 'string' ? req.body.subscriber_id.trim() : '';
    const digitsOnly = typeof req.body?.number === 'string' ? req.body.number.replace(/\D/g, '') : '';
    const rawNumber = digitsOnly.startsWith('0') ? `62${digitsOnly.slice(1)}` : digitsOnly;
    const subType = typeof req.body?.subscription_type === 'string' ? req.body.subscription_type.trim().toUpperCase() : 'PREPAID';
    const optUa = typeof req.body?.user_agent === 'string' ? req.body.user_agent.trim() : undefined;
    const optFp = typeof req.body?.ax_fp === 'string' ? req.body.ax_fp.trim() : undefined;
    const optDevId =
      typeof req.body?.ax_device_id === 'string' ? req.body.ax_device_id.trim() : undefined;

    if (!refreshToken || !rawNumber) {
      res.status(400).json({ error: 'refresh_token dan number wajib diisi.' });
      return;
    }

    const prevAccount = getAccount();
    const prevTokens = getDecryptedTokens();

    const account = upsertAccount({
      number: rawNumber,
      subscriber_id: subscriberId || `sub_${crypto.createHash('sha256').update(rawNumber).digest('hex').slice(0, 12)}`,
      subscription_type: subType === 'PRIORITAS' || subType === 'POSTPAID' ? subType : 'PREPAID',
      balance: 0,
      expired_at: '—',
      points: 0,
      tier: '—',
    });

    const device = syncActiveDevice({
      msisdn: rawNumber,
      userAgent: optUa,
      axFp: optFp,
      axDeviceId: optDevId,
    });

    // Save encrypted refresh token atomically (placeholder access/id expired immediately so refresh runs right away)
    saveTokensAtomic({
      accountId: account.id,
      accessToken: 'pending_refresh',
      idToken: 'pending_refresh',
      refreshToken,
      expiresAt: 0,
    });

    const refreshed = await refreshTokenSingleFlight(true);
    if (!refreshed.ok) {
      if (prevAccount && prevTokens) {
        upsertAccount({
          number: prevAccount.number,
          subscriber_id: prevAccount.subscriber_id,
          subscription_type: prevAccount.subscription_type,
          balance: prevAccount.balance,
          expired_at: prevAccount.expired_at,
          points: prevAccount.points,
          tier: prevAccount.tier,
        });
        saveTokensAtomic({
          accountId: prevAccount.id,
          accessToken: prevTokens.accessToken,
          idToken: prevTokens.idToken,
          refreshToken: prevTokens.refreshToken,
          expiresAt: prevTokens.expiresAt,
        });
        syncActiveDevice({ msisdn: prevAccount.number });
      } else {
        clearSensitiveSessionData();
        syncActiveDevice();
      }
      res.status(401).json({
        error: refreshed.error || 'Refresh token ditolak oleh CIAM.',
        masked_msisdn: maskMsisdn(account.number),
        subscription_type: account.subscription_type,
      });
      return;
    }

    const sessionToken = crypto.randomBytes(32).toString('base64url');
    const csrf = crypto.randomBytes(24).toString('base64url');

    createWebSession({
      accountId: account.id,
      tokenHash: hashSessionToken(sessionToken),
      csrf,
      boundAxFp: device.ax_fp,
      boundUa: device.user_agent,
    });

    res.json({
      ok: true,
      state: AppState.Authenticated,
      session_token: sessionToken,
      csrf,
      masked_msisdn: maskMsisdn(account.number),
      subscription_type: account.subscription_type,
      session_expires_at: refreshed.expiresAt,
      refresh_count: refreshed.refreshCount,
    });
  });

  api.post('/auth/logout', requireAuth, (_req, res) => {
    sentryWorker.stop(false);
    clearActiveWebSessions();
    res.json({ ok: true, state: AppState.Unauthenticated });
  });

  api.post('/auth/forget-account', requireAuth, (_req, res) => {
    sentryWorker.stop(false);
    clearSensitiveSessionData();
    res.json({ ok: true, state: AppState.Unauthenticated });
  });

  // --- Protected account & telecom routes (Spec §5) ---
  async function getFreshIdToken(): Promise<string> {
    if (getUpstreamMode() === 'live') {
      await refreshTokenSingleFlight(false);
    }
    const tokens = getDecryptedTokens();
    if (!tokens) throw new Error('Token sesi tidak tersedia.');
    return tokens.idToken;
  }

  api.get('/me', requireAuth, async (_req, res) => {
    let account = getAccount();
    if (!account) {
      res.status(404).json({ error: 'Akun belum ditemukan.' });
      return;
    }
    if (getUpstreamMode() === 'live') {
      try {
        const idToken = await getFreshIdToken();
        const tokens = getDecryptedTokens();
        const live = await fetchLiveAccountData(idToken, tokens?.accessToken);
        account = upsertAccount({
          number: account.number,
          subscriber_id: live.subscriber_id ?? account.subscriber_id,
          subscription_type: live.subscription_type ?? account.subscription_type,
          balance: live.balance ?? account.balance,
          expired_at: live.expired_at ?? account.expired_at,
          points: live.points ?? account.points,
          tier: live.tier ?? account.tier,
        });
      } catch (err) {
        res.status(502).json({
          error: err instanceof Error ? err.message : 'Gagal mengambil data akun dari upstream.',
        });
        return;
      }
    }
    res.json({
      number: account.number,
      masked_number: maskMsisdn(account.number),
      subscriber_id: account.subscriber_id,
      subscription_type: account.subscription_type,
      balance: account.balance,
      expired_at: account.expired_at,
      points: account.points,
      tier: account.tier,
      upstream_mode: getUpstreamMode(),
    });
  });

  api.get('/packages', requireAuth, async (_req, res) => {
    if (getUpstreamMode() === 'live') {
      try {
        const idToken = await getFreshIdToken();
        const live = await fetchLivePackages(idToken);
        res.json({ packages: live.packages });
      } catch (err) {
        res.status(502).json({
          error: err instanceof Error ? err.message : 'Gagal mengambil paket dari upstream.',
        });
      }
      return;
    }
    res.json({ packages: getActivePackages() });
  });

  api.get('/store/segments', requireAuth, async (_req, res) => {
    if (getUpstreamMode() === 'live') {
      try {
        const idToken = await getFreshIdToken();
        const segments = await fetchLiveStoreSegments(idToken);
        res.json({ segments });
      } catch (err) {
        res.status(502).json({
          error: err instanceof Error ? err.message : 'Gagal mengambil segmen store upstream.',
        });
      }
      return;
    }
    res.json({ segments: STORE_SEGMENTS });
  });

  api.get('/store/families', requireAuth, async (req, res) => {
    const segment = typeof req.query.segment === 'string' ? req.query.segment : 'ALL';
    const q = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '';
    if (getUpstreamMode() === 'live') {
      try {
        const idToken = await getFreshIdToken();
        const families = await fetchLiveStoreFamilies(idToken, segment, q);
        res.json({ families });
      } catch (err) {
        res.status(502).json({
          error: err instanceof Error ? err.message : 'Gagal mengambil katalog paket upstream.',
        });
      }
      return;
    }
    const filtered = STORE_FAMILIES.filter((fam) => {
      if (segment !== 'ALL' && fam.segment_code !== segment) return false;
      if (!q) return true;
      return (
        fam.name.toLowerCase().includes(q) ||
        fam.tagline.toLowerCase().includes(q) ||
        fam.options.some((o) => o.name.toLowerCase().includes(q) || o.option_code.toLowerCase().includes(q))
      );
    });
    res.json({ families: filtered });
  });

  api.get('/store/options', requireAuth, (req, res) => {
    const familyCode = typeof req.query.family === 'string' ? req.query.family : '';
    const fam = STORE_FAMILIES.find((f) => f.family_code === familyCode);
    if (!fam) {
      res.json({ options: STORE_FAMILIES.flatMap((f) => f.options) });
      return;
    }
    res.json({ family: fam, options: fam.options });
  });

  api.get('/store/family-directory', requireAuth, (req, res) => {
    const q = typeof req.query.q === 'string' ? req.query.q : '';
    const entries = searchFamilyDirectory(q);
    res.json({ total: entries.length, entries });
  });

  api.get('/store/family-lookup', requireAuth, async (req, res) => {
    const familyCode = typeof req.query.family_code === 'string' ? req.query.family_code.trim() : '';
    if (!familyCode) {
      res.status(400).json({ error: 'Parameter family_code wajib diisi.' });
      return;
    }
    const rawEnt = typeof req.query.is_enterprise === 'string' ? req.query.is_enterprise.trim().toLowerCase() : 'auto';
    const isEnterprise = rawEnt === 'true' ? true : rawEnt === 'false' ? false : null;
    const rawMt = typeof req.query.migration_type === 'string' ? req.query.migration_type.trim() : 'AUTO';
    const migrationType = rawMt && rawMt !== 'AUTO' ? rawMt : null;

    if (getUpstreamMode() === 'live') {
      try {
        const idToken = await getFreshIdToken();
        const result = await fetchLiveFamilyByCode(idToken, familyCode, {
          isEnterprise,
          migrationType,
        });
        res.json(result);
      } catch (err) {
        res.status(502).json({
          error: err instanceof Error ? err.message : 'Gagal memuat paket berdasarkan family_code dari upstream.',
        });
      }
      return;
    }

    res.json(
      lookupSandboxFamilyByCode(familyCode, {
        isEnterprise,
        migrationType,
      })
    );
  });

  api.get('/billing/history', requireAuth, async (_req, res) => {
    if (getUpstreamMode() === 'live') {
      try {
        const idToken = await getFreshIdToken();
        const invoices = await fetchLiveBillingHistory(idToken);
        res.json({ invoices });
      } catch (err) {
        res.status(502).json({
          error: err instanceof Error ? err.message : 'Gagal mengambil riwayat tagihan upstream.',
        });
      }
      return;
    }
    res.json({ invoices: getBillingHistory() });
  });

  api.get('/billing/invoices', requireAuth, async (_req, res) => {
    if (getUpstreamMode() === 'live') {
      try {
        const idToken = await getFreshIdToken();
        const invoices = await fetchLiveBillingHistory(idToken);
        res.json({ invoices });
      } catch (err) {
        res.status(502).json({
          error: err instanceof Error ? err.message : 'Gagal mengambil invoice upstream.',
        });
      }
      return;
    }
    res.json({ invoices: getBillingHistory() });
  });

  api.get('/family', requireAuth, async (_req, res) => {
    if (getUpstreamMode() === 'live') {
      try {
        const idToken = await getFreshIdToken();
        res.json(await fetchLiveFamily(idToken));
      } catch (err) {
        res.status(502).json({
          error: err instanceof Error ? err.message : 'Gagal mengambil Family Plan upstream.',
        });
      }
      return;
    }
    res.json(getFamilyPlan());
  });

  // --- Purchase Quote & Idempotent Commit (Spec §5 & §7) ---
  api.post('/purchase/quote', requireAuth, (req: AuthedRequest, res) => {
    const optionCode = typeof req.body?.option === 'string' ? req.body.option : '';
    const useDecoy = req.body?.use_decoy !== false; // Decoy enabled by default (Spec §1)
    const decoyVariant = req.body?.decoy_variant === DecoyVariant.V2 ? DecoyVariant.V2 : DecoyVariant.V1;
    const simulateAmountMismatch = Boolean(req.body?.simulate_amount_mismatch);

    const opt =
      getUpstreamMode() === 'live'
        ? findLiveStoreOption(optionCode) ?? findStoreOption(optionCode)
        : findStoreOption(optionCode);
    if (!opt) {
      res.status(404).json({ error: 'Opsi paket tidak ditemukan.' });
      return;
    }

    const account = getAccount();
    if (!account) {
      res.status(404).json({ error: 'Akun tidak tersedia.' });
      return;
    }

    const decoy = useDecoy ? getDecoyByVariant(decoyVariant) : null;
    const decoyPrice = decoy ? decoy.price : 0;
    const total = opt.price + decoyPrice;
    const quoteId = `qt_${crypto.randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();

    db.prepare(
      `INSERT INTO quote (id, account_id, target_option, target_name, target_variant, target_price, decoy_option, decoy_name, decoy_price, decoy_variant, use_decoy, simulate_amount_mismatch, total_amount, balance_before, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      quoteId,
      account.id,
      opt.option_code,
      opt.name,
      opt.variant,
      opt.price,
      decoy?.option_code ?? null,
      decoy?.name ?? null,
      decoyPrice,
      decoyVariant,
      useDecoy ? 1 : 0,
      simulateAmountMismatch ? 1 : 0,
      total,
      account.balance,
      now
    );

    res.json({
      quote_id: quoteId,
      target: {
        option_code: opt.option_code,
        name: opt.name,
        variant: opt.variant,
        price: opt.price,
        token_confirmation_idx: 0,
      },
      decoy: {
        enabled: useDecoy,
        option_code: decoy?.option_code ?? null,
        name: decoy?.name ?? null,
        price: decoyPrice,
        variant: decoyVariant,
        token_confirmation_idx: decoyVariant === DecoyVariant.V2 ? 1 : 0,
      },
      total,
      balance_before: account.balance,
      balance_after_estimate: account.balance - total,
      sufficient_balance: account.balance >= total,
      simulate_amount_mismatch: simulateAmountMismatch,
      created_at: now,
    });
  });

  api.post('/purchase/commit', requireAuth, async (req: AuthedRequest, res) => {
    const quoteId = typeof req.body?.quote_id === 'string' ? req.body.quote_id.trim() : '';
    if (!quoteId) {
      res.status(400).json({ error: 'quote_id wajib diisi.' });
      return;
    }

    // Strict idempotency check: retry returns the exact same recorded purchase (Spec §5)
    const existing = getPurchaseByQuoteId(quoteId);
    if (existing) {
      res.json({ idempotent_replay: true, purchase: existing });
      return;
    }

    const quote = db.prepare('SELECT * FROM quote WHERE id = ? LIMIT 1').get(quoteId) as
      | {
          id: string;
          account_id: string;
          target_option: string;
          target_name: string;
          target_price: number;
          decoy_option: string | null;
          decoy_name: string | null;
          decoy_price: number;
          decoy_variant: string;
          use_decoy: number;
          simulate_amount_mismatch: number;
          total_amount: number;
        }
      | undefined;

    if (!quote) {
      res.status(404).json({ error: 'Quote tidak ditemukan atau sudah tidak berlaku.' });
      return;
    }

    const account = getAccount();
    const tokens = getDecryptedTokens();
    if (!account || !tokens) {
      res.status(401).json({ error: 'Sesi token tidak tersedia.' });
      return;
    }

    const settlement =
      getUpstreamMode() === 'live'
        ? await executeLiveSettlement({
            idToken: tokens.idToken,
            accessToken: tokens.accessToken,
            targetOption: quote.target_option,
            decoyOption: quote.use_decoy ? quote.decoy_option : null,
            overwriteAmount: quote.total_amount,
            tokenConfirmationIdx: quote.decoy_variant === 'v2' ? 1 : 0,
          })
        : executeSettlement({
            idToken: tokens.idToken,
            targetOption: quote.target_option,
            decoyOption: quote.use_decoy ? quote.decoy_option : null,
            overwriteAmount: quote.total_amount,
            tokenConfirmationIdx: quote.decoy_variant === 'v2' ? 1 : 0,
            simulateAmountMismatch: Boolean(quote.simulate_amount_mismatch),
          });

    if (getUpstreamMode() !== 'live' && account.balance < settlement.server_amount) {
      res.status(400).json({
        error: `Saldo tidak mencukupi (dibutuhkan Rp${settlement.server_amount.toLocaleString('id-ID')}, saldo Rp${account.balance.toLocaleString('id-ID')}).`,
      });
      return;
    }

    db.exec('BEGIN IMMEDIATE');
    try {
      const doubleCheck = getPurchaseByQuoteId(quoteId);
      if (doubleCheck) {
        db.exec('COMMIT');
        res.json({ idempotent_replay: true, purchase: doubleCheck });
        return;
      }

      const freshAccount = getAccount()!;
      const balanceBefore = freshAccount.balance;
      const balanceAfter = Math.max(0, balanceBefore - settlement.server_amount);
      updateAccountBalance(freshAccount.id, balanceAfter);

      const purchaseId = `pur_${crypto.randomUUID().slice(0, 12)}`;
      const now = new Date().toISOString();
      const rawSafe = redactPii(JSON.stringify(settlement.raw_response, null, 2));

      db.prepare(
        `INSERT INTO purchase (id, quote_id, account_id, target_option, target_name, decoy_option, decoy_name, decoy_variant, amount_sent, server_amount, retried_with_server_amount, balance_before, balance_after, status, raw_response, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        purchaseId,
        quote.id,
        freshAccount.id,
        quote.target_option,
        quote.target_name,
        quote.use_decoy ? quote.decoy_option : null,
        quote.use_decoy ? quote.decoy_name : null,
        quote.use_decoy ? quote.decoy_variant : null,
        settlement.amount_sent,
        settlement.server_amount,
        settlement.retried_with_server_amount ? 1 : 0,
        balanceBefore,
        balanceAfter,
        settlement.status,
        rawSafe,
        now
      );

      db.exec('COMMIT');
      const created = getPurchaseByQuoteId(quote.id)!;
      res.json({ idempotent_replay: false, purchase: created });
    } catch (err) {
      db.exec('ROLLBACK');
      res.status(500).json({ error: err instanceof Error ? err.message : 'Gagal menyimpan transaksi.' });
    }
  });

  api.get('/purchase/history', requireAuth, (_req, res) => {
    res.json({ purchases: listPurchaseHistory(100) });
  });

  // --- Sentry quota poller (Spec §5 & §8) ---
  api.post('/sentry/start', requireAuth, (req, res) => {
    const intervalSec = Number(req.body?.interval_sec ?? 5);
    const rowCap = Number(req.body?.row_cap ?? 120);
    const result = sentryWorker.start(
      Number.isFinite(intervalSec) ? intervalSec : 5,
      Number.isFinite(rowCap) ? rowCap : 120
    );
    res.json(result);
  });

  api.post('/sentry/stop', requireAuth, (_req, res) => {
    res.json({ status: sentryWorker.stop(false) });
  });

  api.get('/sentry/status', requireAuth, (_req, res) => {
    res.json({
      status: sentryWorker.getStatus(),
      samples: listSentrySamples(60),
    });
  });

  api.delete('/sentry/samples', requireAuth, (_req, res) => {
    clearSentrySamples();
    res.json({ status: sentryWorker.getStatus(), samples: [] });
  });

  api.get('/sentry/export', requireAuth, (_req, res) => {
    const jsonl = sentryWorker.exportJsonl();
    res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="sentry-quotas.jsonl"');
    res.send(jsonl);
  });

  // --- Settings, Device Fingerprint & Crypto Verification (Spec §5 & §10) ---
  api.get('/settings/device', requireAuth, (req: AuthedRequest, res) => {
    const device = getActiveDevice();
    const account = getAccount();
    const tokens = getStoredTokenRow();
    res.json({
      device: {
        id: device.id,
        ax_fp: device.ax_fp,
        ax_device_id: device.ax_device_id,
        user_agent: device.user_agent,
        manufacturer: device.manufacturer,
        model: device.model,
        android_release: device.android_release,
        generated_at: device.generated_at,
        is_active: Boolean(device.is_active),
        fp_matches_session: req.session?.boundAxFp === device.ax_fp,
      },
      token_storage: {
        has_encrypted_tokens: Boolean(tokens),
        cipher: 'AES-256-GCM',
        expires_at: tokens?.expires_at ?? null,
        updated_at: tokens?.updated_at ?? null,
      },
      refresh_metrics: getRefreshMetrics(),
      db_stats: getDbStats(),
      upstream_mode: getUpstreamMode(),
      env_status: getEnvConfigStatus(),
      masked_msisdn: maskMsisdn(account?.number),
    });
  });

  api.get('/settings/upstream-status', (_req, res) => {
    res.json({
      upstream_mode: getUpstreamMode(),
      env_status: getEnvConfigStatus(),
    });
  });

  api.post('/settings/device/regenerate', requireAuth, (_req, res) => {
    sentryWorker.stop(false);
    const next = regenerateDevice();
    res.json({
      ok: true,
      device: next,
      session_invalidated: true,
    });
  });

  // Proof helper for Spec §7(d): 10 parallel requests -> exact 1 single-flight refresh
  api.post('/settings/refresh-test', requireAuth, async (_req, res) => {
    const before = getRefreshMetrics().total_refresh_calls;
    const parallel = await Promise.all(
      Array.from({ length: 10 }, () => refreshTokenSingleFlight(true))
    );
    const after = getRefreshMetrics().total_refresh_calls;
    res.json({
      parallel_requests: parallel.length,
      refreshes_executed: after - before,
      total_refresh_calls: after,
      expires_at: parallel[0]?.expiresAt ?? null,
    });
  });

  // Proof helper for Spec §10 Fase 1: deterministic crypto vector preview (redacted)
  api.get('/settings/crypto-vector', requireAuth, (_req, res) => {
    const device = getActiveDevice();
    const fpDemo = buildAxFingerprint({
      manufacturer: device.manufacturer,
      model: device.model,
      androidRelease: device.android_release,
      msisdn: getAccount()?.number ?? '6281700008899',
    });
    const xtime = 1735567200000;
    const sigTime = Math.floor(xtime / 1000);
    const envelope = encryptXData({ sample: 'quota-details' }, xtime);
    const sig = computeXSignature('id_token_sample', 'POST', '/api/v8/packages/quota-details', sigTime);
    const sampleHeaders = buildUpstreamHeaders({
      idToken: 'id_token_sample',
      method: 'POST',
      path: '/api/v8/packages/quota-details',
      userAgent: device.user_agent,
    });

    res.json({
      ax_fp_plaintext_shape: fpDemo.plaintextShape,
      ax_fp_base64_preview: `${fpDemo.axFp.slice(0, 16)}...`,
      ax_device_id_md5: fpDemo.axDeviceId,
      xdata_envelope_preview: `${envelope.xdata.slice(0, 32)}...`,
      xtime,
      x_signature_preview: `${sig.slice(0, 32)}... (128-hex HMAC-SHA512)`,
      header_keys: Object.keys(sampleHeaders),
      x_version_app: sampleHeaders['x-version-app'] || '8.9.0',
    });
  });

  api.get('/settings/export/data', requireAuth, (_req, res) => {
    const tokens = getDecryptedTokens();
    const account = getAccount();
    const device = getActiveDevice();

    const refreshTokenData =
      tokens && account
        ? {
            refresh_token: tokens.refreshToken,
            access_token: tokens.accessToken,
            id_token: tokens.idToken,
            subscriber_id: account.subscriber_id,
            number: account.number,
            subscription_type: account.subscription_type,
            user_agent: device.user_agent,
            ax_fp: device.ax_fp,
            ax_device_id: device.ax_device_id,
            expires_at: tokens.expiresAt,
            exported_at: new Date().toISOString(),
          }
        : null;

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

    const envObject: Record<string, string> = {};
    for (const key of keys) {
      envObject[key] = getRuntimeConfig(key) || '';
    }

    res.json({
      refresh_token: refreshTokenData,
      env_json: envObject,
      number: account?.number ?? null,
      upstream_mode: getUpstreamMode(),
    });
  });

  api.get('/settings/export/refresh-token', requireAuth, (_req, res) => {
    const tokens = getDecryptedTokens();
    const account = getAccount();
    const device = getActiveDevice();

    if (!tokens || !account) {
      res.status(404).json({ error: 'Tidak ada refresh token tersimpan untuk diekspor.' });
      return;
    }

    const exportData = {
      refresh_token: tokens.refreshToken,
      access_token: tokens.accessToken,
      id_token: tokens.idToken,
      subscriber_id: account.subscriber_id,
      number: account.number,
      subscription_type: account.subscription_type,
      user_agent: device.user_agent,
      ax_fp: device.ax_fp,
      ax_device_id: device.ax_device_id,
      expires_at: tokens.expiresAt,
      exported_at: new Date().toISOString(),
    };

    const filename = `refresh_token_${account.number || 'account'}.json`;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(JSON.stringify(exportData, null, 2));
  });

  api.get('/settings/export/env-json', requireAuth, (_req, res) => {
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

    const envObject: Record<string, string> = {};
    for (const key of keys) {
      envObject[key] = getRuntimeConfig(key) || '';
    }

    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="env.json"');
    res.send(JSON.stringify(envObject, null, 2));
  });

  // Endpoint catalog parsed from real api_endpoints_ebcfd840.csv (523 rows)
  api.get('/endpoints', requireAuth, (req, res) => {
    const q = typeof req.query.q === 'string' ? req.query.q : '';
    const modul = typeof req.query.modul === 'string' ? req.query.modul : 'all';
    const rawFilter = typeof req.query.filter === 'string' ? req.query.filter : 'all';
    const filter = ['all', 'v9_on_v8', 'empty_base', 'wildcard', 'duplicate'].includes(rawFilter)
      ? (rawFilter as 'all' | 'v9_on_v8' | 'empty_base' | 'wildcard' | 'duplicate')
      : 'all';
    const limit = Number(req.query.limit ?? 50);
    const offset = Number(req.query.offset ?? 0);
    res.json(queryEndpoints({ q, modul, filter, limit, offset }));
  });

  // --- Cardamom Key Extractor tool (Login page panel) ---
  const MAX_CARDAMOM_BYTES = 250 * 1024 * 1024;
  const CARDAMOM_TMP_DIR = path.resolve(process.cwd(), 'data', 'tmp');
  fs.mkdirSync(CARDAMOM_TMP_DIR, { recursive: true });

  api.post('/cardamom/extract', rateLimitAuth, async (req, res) => {
    const rawHeaderName =
      typeof req.headers['x-file-name'] === 'string' ? req.headers['x-file-name'] : 'bundle.xapk';
    let decodedName = 'bundle.xapk';
    try {
      decodedName = decodeURIComponent(rawHeaderName);
    } catch {
      decodedName = rawHeaderName;
    }
    const safeFileName = path.basename(decodedName).replace(/[^\w.\-() ]+/g, '_') || 'bundle.xapk';
    if (!/\.(xapk|apk|apks|apkmirror)$/i.test(safeFileName)) {
      res.status(400).json({ error: 'Format berkas harus .xapk, .apk, .apks, atau .apkmirror.' });
      return;
    }

    const rawAbi = typeof req.headers['x-abi'] === 'string' ? req.headers['x-abi'].trim() : 'arm64-v8a';
    const safeAbi = rawAbi === 'armeabi-v7a' ? 'armeabi-v7a' : 'arm64-v8a';

    const contentLen = Number(req.headers['content-length'] ?? 0);
    if (Number.isFinite(contentLen) && contentLen > MAX_CARDAMOM_BYTES) {
      res.status(413).json({ error: 'Ukuran berkas melebihi batas maksimum 250 MB.' });
      return;
    }

    const tempPath = path.resolve(CARDAMOM_TMP_DIR, `${crypto.randomUUID()}.bin`);
    if (!tempPath.startsWith(CARDAMOM_TMP_DIR + path.sep)) {
      res.status(400).json({ error: 'Jalur berkas sementara tidak valid.' });
      return;
    }

    try {
      await new Promise<void>((resolve, reject) => {
        const ws = fs.createWriteStream(tempPath, { flags: 'wx', mode: 0o600 });
        let total = 0;
        let settled = false;

        const fail = (err: Error) => {
          if (settled) return;
          settled = true;
          ws.destroy();
          reject(err);
        };

        req.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total > MAX_CARDAMOM_BYTES) {
            req.destroy();
            fail(new Error('LIMIT_EXCEEDED'));
            return;
          }
          if (!ws.write(chunk)) {
            req.pause();
            ws.once('drain', () => req.resume());
          }
        });

        req.on('end', () => {
          if (settled) return;
          if (total < 32) {
            fail(new Error('Berkas kosong atau terlalu kecil.'));
            return;
          }
          ws.end(() => {
            if (!settled) {
              settled = true;
              resolve();
            }
          });
        });

        req.on('error', (err) => fail(err));
        ws.on('error', (err) => fail(err));
      });

      // Verify ZIP magic header (PK)
      const headFh = await fs.promises.open(tempPath, 'r');
      const headBuf = Buffer.alloc(4);
      try {
        await headFh.read(headBuf, 0, 4, 0);
      } finally {
        await headFh.close();
      }
      if (headBuf[0] !== 0x50 || headBuf[1] !== 0x4b) {
        res.status(400).json({ error: 'Header berkas bukan arsip ZIP/APK/XAPK yang valid.' });
        return;
      }

      const extraction = await extractCardamomFromFile(tempPath, safeFileName, safeAbi);
      const summary = saveCardamomExtraction(extraction);
      res.json({
        id: summary.id,
        meta: extraction.meta,
        keys: extraction.keys,
      });
    } catch (err) {
      if (err instanceof Error && err.message === 'LIMIT_EXCEEDED') {
        res.status(413).json({ error: 'Ukuran berkas melebihi batas maksimum 250 MB.' });
        return;
      }
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Gagal mengekstrak kunci dari berkas.',
      });
    } finally {
      await fs.promises.unlink(tempPath).catch(() => {});
    }
  });

  function isPrivateIpAddress(ip: string): boolean {
    if (net.isIPv4(ip)) {
      const parts = ip.split('.').map(Number);
      if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) return true;
      const [a, b] = parts;
      if (a === 0 || a === 10 || a === 127) return true;
      if (a === 169 && b === 254) return true;
      if (a === 172 && b >= 16 && b <= 31) return true;
      if (a === 192 && b === 168) return true;
      if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
      if (a >= 224) return true;
      return false;
    }
    if (net.isIPv6(ip)) {
      const lower = ip.toLowerCase();
      if (lower === '::' || lower === '::1') return true;
      if (lower.startsWith('::ffff:')) {
        return isPrivateIpAddress(lower.slice(7));
      }
      if (lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('fe80')) {
        return true;
      }
      return false;
    }
    return true;
  }

  async function validateSafeExternalUrl(rawUrl: string): Promise<URL> {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl.trim());
    } catch {
      throw new Error('Format URL tidak valid.');
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new Error('URL harus menggunakan protokol http:// atau https://.');
    }
    const hostname = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (!hostname || hostname === 'localhost' || hostname.endsWith('.local') || hostname.endsWith('.internal')) {
      throw new Error('Alamat tujuan lokal atau privat tidak diizinkan.');
    }
    if (net.isIP(hostname)) {
      if (isPrivateIpAddress(hostname)) {
        throw new Error('Alamat IP privat atau loopback tidak diizinkan.');
      }
    } else {
      const resolved = await dns.lookup(hostname, { all: true }).catch(() => []);
      if (resolved.length === 0 || resolved.some((r) => isPrivateIpAddress(r.address))) {
        throw new Error('Hostname tidak dapat diresolusi ke alamat publik yang aman.');
      }
    }
    return parsed;
  }

  api.post('/cardamom/extract-url', rateLimitAuth, async (req, res) => {
    const rawUrl = typeof req.body?.url === 'string' ? req.body.url.trim() : '';
    if (!rawUrl) {
      res.status(400).json({ error: 'URL berkas .xapk atau .apk wajib diisi.' });
      return;
    }
    const rawAbi = typeof req.body?.abi === 'string' ? req.body.abi.trim() : 'arm64-v8a';
    const safeAbi = rawAbi === 'armeabi-v7a' ? 'armeabi-v7a' : 'arm64-v8a';

    const tempPath = path.resolve(CARDAMOM_TMP_DIR, `${crypto.randomUUID()}.bin`);
    if (!tempPath.startsWith(CARDAMOM_TMP_DIR + path.sep)) {
      res.status(400).json({ error: 'Jalur berkas sementara tidak valid.' });
      return;
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 90_000);

    try {
      let currentUrl = await validateSafeExternalUrl(rawUrl);
      let response: globalThis.Response | null = null;

      for (let hop = 0; hop < 6; hop++) {
        const resp = await fetch(currentUrl.toString(), {
          method: 'GET',
          redirect: 'manual',
          signal: controller.signal,
          headers: {
            'User-Agent': 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36',
            Accept: '*/*',
          },
        });
        if (resp.status >= 300 && resp.status < 400) {
          const location = resp.headers.get('location');
          await resp.body?.cancel().catch(() => {});
          if (!location) {
            throw new Error(`Redirect (${resp.status}) tanpa header lokasi tujuan.`);
          }
          currentUrl = await validateSafeExternalUrl(new URL(location, currentUrl).toString());
          continue;
        }
        response = resp;
        break;
      }

      if (!response) {
        throw new Error('Terlalu banyak pengalihan (redirect) saat mengunduh berkas.');
      }

      if (!response.ok) {
        const ct = response.headers.get('content-type') || '';
        await response.body?.cancel().catch(() => {});
        if (response.status === 403 || ct.includes('text/html')) {
          throw new Error(
            `Server tujuan menolak unduhan otomatis (HTTP ${response.status}). Gunakan tautan biner langsung atau pilih mode Upload Lokal.`
          );
        }
        throw new Error(`Gagal mengunduh berkas dari URL (HTTP ${response.status}).`);
      }

      const contentType = (response.headers.get('content-type') || '').toLowerCase();
      if (contentType.includes('text/html')) {
        await response.body?.cancel().catch(() => {});
        throw new Error(
          'URL mengembalikan halaman HTML, bukan berkas biner .xapk/.apk langsung.'
        );
      }

      const contentLen = Number(response.headers.get('content-length') ?? 0);
      if (Number.isFinite(contentLen) && contentLen > MAX_CARDAMOM_BYTES) {
        await response.body?.cancel().catch(() => {});
        res.status(413).json({ error: 'Ukuran berkas melebihi batas maksimum 250 MB.' });
        return;
      }

      if (!response.body) {
        throw new Error('Respons unduhan tidak memiliki isi.');
      }

      const disp = response.headers.get('content-disposition') || '';
      const dispMatch = disp.match(/filename\*?=(?:UTF-8'')?["']?([^"';\r\n]+)["']?/i);
      const urlBase = path.basename(currentUrl.pathname) || 'remote-bundle.xapk';
      const rawFileName = dispMatch?.[1] ? decodeURIComponent(dispMatch[1]) : urlBase;
      const safeFileName =
        path.basename(rawFileName).replace(/[^\w.\-() ]+/g, '_') || 'remote-bundle.xapk';

      const ws = fs.createWriteStream(tempPath, { flags: 'wx', mode: 0o600 });
      const reader = response.body.getReader();
      let total = 0;

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.length === 0) continue;
          total += value.length;
          if (total > MAX_CARDAMOM_BYTES) {
            await reader.cancel().catch(() => {});
            throw new Error('LIMIT_EXCEEDED');
          }
          if (!ws.write(value)) {
            await new Promise<void>((resolve, reject) => {
              ws.once('drain', resolve);
              ws.once('error', reject);
            });
          }
        }
        await new Promise<void>((resolve, reject) => {
          ws.end((err?: Error | null) => (err ? reject(err) : resolve()));
        });
      } finally {
        if (!ws.closed) ws.destroy();
      }

      if (total < 32) {
        throw new Error('Berkas yang diunduh kosong atau terlalu kecil.');
      }

      const headFh = await fs.promises.open(tempPath, 'r');
      const headBuf = Buffer.alloc(4);
      try {
        await headFh.read(headBuf, 0, 4, 0);
      } finally {
        await headFh.close();
      }
      if (headBuf[0] !== 0x50 || headBuf[1] !== 0x4b) {
        throw new Error('Berkas yang diunduh bukan arsip ZIP/APK/XAPK yang valid.');
      }

      const extraction = await extractCardamomFromFile(tempPath, safeFileName, safeAbi);
      const summary = saveCardamomExtraction(extraction);
      res.json({
        id: summary.id,
        meta: extraction.meta,
        keys: extraction.keys,
      });
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        res.status(504).json({ error: 'Waktu unduhan dari URL habis (timeout).' });
        return;
      }
      if (err instanceof Error && err.message === 'LIMIT_EXCEEDED') {
        res.status(413).json({ error: 'Ukuran berkas melebihi batas maksimum 250 MB.' });
        return;
      }
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Gagal mengunduh dan mengekstrak URL.',
      });
    } finally {
      clearTimeout(timeoutId);
      await fs.promises.unlink(tempPath).catch(() => {});
    }
  });

  api.get('/cardamom/history', (_req, res) => {
    res.json({ items: listCardamomExtractions(20) });
  });

  api.get('/cardamom/history/:id', (req, res) => {
    const id = typeof req.params.id === 'string' ? req.params.id.trim() : '';
    if (!/^cdm_[a-zA-Z0-9-]+$/.test(id)) {
      res.status(400).json({ error: 'ID riwayat tidak valid.' });
      return;
    }
    try {
      const record = getCardamomExtractionById(id);
      if (!record) {
        res.status(404).json({ error: 'Riwayat ekstraksi tidak ditemukan.' });
        return;
      }
      const { keys, envMatched, envCompared } = evaluateEnvMatches(record.keys);
      res.json({
        id: record.id,
        meta: {
          ...record.meta,
          env_matched: envMatched,
          env_compared: envCompared,
        },
        keys,
      });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Gagal memuat riwayat ekstraksi.',
      });
    }
  });

  api.get('/cardamom/history/:id/export', (req, res) => {
    const id = typeof req.params.id === 'string' ? req.params.id.trim() : '';
    if (!/^cdm_[a-zA-Z0-9-]+$/.test(id)) {
      res.status(400).json({ error: 'ID riwayat tidak valid.' });
      return;
    }
    const format = typeof req.query.format === 'string' ? req.query.format.toLowerCase() : 'json';
    if (!['json', 'txt', 'env'].includes(format)) {
      res.status(400).json({ error: 'Format ekspor harus json, txt, atau env.' });
      return;
    }
    try {
      const record = getCardamomExtractionById(id);
      if (!record) {
        res.status(404).json({ error: 'Riwayat ekstraksi tidak ditemukan.' });
        return;
      }
      res.setHeader('X-Content-Type-Options', 'nosniff');
      if (format === 'txt') {
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.setHeader('Content-Disposition', 'attachment; filename="cardamom-keys.txt"');
        res.send(formatCardamomTxt(record.meta, record.keys));
        return;
      }
      if (format === 'env') {
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.setHeader('Content-Disposition', 'attachment; filename="cardamom-keys.env"');
        res.send(formatCardamomEnv(record.meta, record.keys));
        return;
      }
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="cardamom-keys.json"');
      res.send(formatCardamomJson(record.meta, record.keys));
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Gagal mengekspor hasil ekstraksi.',
      });
    }
  });

  api.delete('/cardamom/history/:id', (req, res) => {
    const id = typeof req.params.id === 'string' ? req.params.id.trim() : '';
    if (!/^cdm_[a-zA-Z0-9-]+$/.test(id)) {
      res.status(400).json({ error: 'ID riwayat tidak valid.' });
      return;
    }
    const deleted = deleteCardamomExtraction(id);
    if (!deleted) {
      res.status(404).json({ error: 'Riwayat ekstraksi tidak ditemukan.' });
      return;
    }
    res.json({ ok: true });
  });

  api.get('/cardamom/runtime-status', (_req, res) => {
    res.json({
      ...getRuntimeOverrideStatus(),
      env_status: getEnvConfigStatus(),
    });
  });

  api.post('/cardamom/history/:id/apply', rateLimitAuth, (req, res) => {
    const id = typeof req.params.id === 'string' ? req.params.id.trim() : '';
    if (!/^cdm_[a-zA-Z0-9-]+$/.test(id)) {
      res.status(400).json({ error: 'ID riwayat tidak valid.' });
      return;
    }
    try {
      const applied = applyCardamomExtractionToRuntime(id);
      const record = getCardamomExtractionById(id)!;
      const { keys, envMatched, envCompared } = evaluateEnvMatches(record.keys);
      res.json({
        ok: true,
        applied_keys: applied.applied_keys,
        runtime: {
          ...applied.status,
          env_status: getEnvConfigStatus(),
        },
        env_matched: envMatched,
        env_compared: envCompared,
        keys,
      });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Gagal menerapkan kunci Cardamom ke me-web.',
      });
    }
  });

  api.post('/cardamom/runtime-reset', rateLimitAuth, (_req, res) => {
    const status = resetRuntimeOverrides();
    res.json({
      ok: true,
      runtime: {
        ...status,
        env_status: getEnvConfigStatus(),
      },
    });
  });

  api.post('/cardamom/upstream-mode', rateLimitAuth, (req, res) => {
    const mode = req.body?.mode === 'live' ? 'live' : req.body?.mode === 'sandbox' ? 'sandbox' : null;
    if (!mode) {
      res.status(400).json({ error: 'mode harus bernilai "live" atau "sandbox".' });
      return;
    }
    try {
      const status = setUpstreamModeSetting(mode);
      res.json({
        ok: true,
        runtime: {
          ...status,
          env_status: getEnvConfigStatus(),
        },
      });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Gagal mengubah mode upstream.',
      });
    }
  });

  api.post('/cardamom/import-config', rateLimitAuth, (req, res) => {
    const content = typeof req.body?.content === 'string' ? req.body.content : '';
    const rawFileName =
      typeof req.body?.file_name === 'string' ? req.body.file_name.trim() : 'env.json';
    const safeName = path.basename(rawFileName).replace(/[^\w.\-() ]+/g, '_') || 'env.json';
    const autoApply = req.body?.apply !== false;

    if (!content.trim()) {
      res.status(400).json({ error: 'Isi berkas JSON atau .env tidak boleh kosong.' });
      return;
    }
    if (Buffer.byteLength(content, 'utf8') > 512 * 1024) {
      res.status(413).json({ error: 'Ukuran konfigurasi terlalu besar (maks 512 KB).' });
      return;
    }

    try {
      const parsed = parseCardamomConfigImport(content, safeName);
      const summary = saveCardamomExtraction(parsed);

      let runtime: ReturnType<typeof getRuntimeOverrideStatus> & {
        env_status: Record<string, boolean>;
      } = {
        ...getRuntimeOverrideStatus(),
        env_status: getEnvConfigStatus(),
      };
      let appliedKeys: string[] = [];
      let finalKeys = parsed.keys;
      let finalMeta = parsed.meta;

      if (autoApply) {
        try {
          const applied = applyCardamomExtractionToRuntime(summary.id);
          appliedKeys = applied.applied_keys;
          runtime = {
            ...applied.status,
            env_status: getEnvConfigStatus(),
          };
          const reEvaluated = evaluateEnvMatches(parsed.keys);
          finalKeys = reEvaluated.keys;
          finalMeta = {
            ...parsed.meta,
            env_matched: reEvaluated.envMatched,
            env_compared: reEvaluated.envCompared,
          };
        } catch {
          // If no keys matched me-web runtime names, still return imported extraction cleanly
        }
      }

      res.json({
        id: summary.id,
        meta: finalMeta,
        keys: finalKeys,
        applied_keys: appliedKeys,
        runtime,
      });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Gagal mengimpor konfigurasi JSON / .env.',
      });
    }
  });

  app.use('/api', api);

  if (!isProd) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.use('*', (_req, res) => {
      const indexFile = path.join(distDir, 'index.html');
      if (fs.existsSync(indexFile)) {
        res.sendFile(indexFile);
      } else {
        res.status(404).send('Build output not found. Run npm run build.');
      }
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`me-web server listening on http://localhost:${PORT} (mode=${getUpstreamMode()})`);
  });
}

createApp().catch((err) => {
  console.error('Failed to start me-web server:', err);
  process.exit(1);
});
