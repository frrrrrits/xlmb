import { useRef, useState, type FormEvent } from 'react';
import { ArrowRight, KeyRound, RefreshCw, ShieldCheck, Smartphone, Upload } from 'lucide-react';
import { apiRequest, formatDateTime, setSessionCredentials } from '../lib/api';
import type { AuthState } from '../types';
import { CardamomExtractorPanel } from './CardamomExtractorPanel';

interface LoginViewProps {
  authState: AuthState;
  onAuthenticated: () => void;
  onRefreshState: () => Promise<void>;
}

export function LoginView({ authState, onAuthenticated, onRefreshState }: LoginViewProps) {
  const refreshFileInputRef = useRef<HTMLInputElement | null>(null);
  const [msisdn, setMsisdn] = useState('081700008899');
  const [otpCode, setOtpCode] = useState(authState.otp_hint ?? '');
  const [step, setStep] = useState<'msisdn' | 'otp'>(
    authState.state === 'OtpPending' ? 'otp' : 'msisdn'
  );
  const [hint, setHint] = useState<string | null>(authState.otp_hint ?? null);
  const [masked, setMasked] = useState<string | null>(authState.masked_msisdn);
  const [showImportRefresh, setShowImportRefresh] = useState(false);
  const [refreshJsonText, setRefreshJsonText] = useState('');
  const [customUa, setCustomUa] = useState('');
  const [customAxFp, setCustomAxFp] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  async function handleRequestOtp(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      const res = await apiRequest<{
        ok: boolean;
        masked_msisdn: string;
        otp_hint: string | null;
      }>('/api/auth/otp/request', {
        method: 'POST',
        body: JSON.stringify({ msisdn }),
      });
      setMasked(res.masked_msisdn);
      setHint(res.otp_hint);
      if (res.otp_hint) {
        setOtpCode(res.otp_hint);
      }
      setStep('otp');
      setNotice(`Kode OTP dikirim ke ${res.masked_msisdn}.`);
      await onRefreshState();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal meminta kode OTP.');
    } finally {
      setBusy(false);
    }
  }

  async function handleSubmitOtp(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      const res = await apiRequest<{
        ok: boolean;
        session_token: string;
        csrf: string;
      }>('/api/auth/otp/submit', {
        method: 'POST',
        body: JSON.stringify({ code: otpCode }),
      });
      setSessionCredentials(res.session_token, res.csrf);
      onAuthenticated();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Kode OTP tidak valid.');
    } finally {
      setBusy(false);
    }
  }

  async function handleRestore() {
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      const res = await apiRequest<{
        ok: boolean;
        session_token: string;
        csrf: string;
      }>('/api/auth/restore', {
        method: 'POST',
      });
      setSessionCredentials(res.session_token, res.csrf);
      onAuthenticated();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal memulihkan sesi.');
    } finally {
      setBusy(false);
    }
  }

  async function handleSyncDevice() {
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      await apiRequest('/api/auth/sync-device', {
        method: 'POST',
        body: JSON.stringify({}),
      });
      await onRefreshState();
      setNotice('User-Agent dan ax.fp perangkat aktif berhasil disinkronkan.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal menyinkronkan perangkat.');
    } finally {
      setBusy(false);
    }
  }

  async function handleImportRefresh(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setNotice(null);

    let parsed: Record<string, unknown>;
    try {
      const raw = JSON.parse(refreshJsonText.trim()) as unknown;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new Error('Isi berkas harus berupa objek JSON.');
      }
      parsed = raw as Record<string, unknown>;
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Format JSON refresh_token tidak valid.');
      return;
    }

    const refreshToken =
      typeof parsed.refresh_token === 'string'
        ? parsed.refresh_token.trim()
        : typeof parsed.refreshToken === 'string'
          ? parsed.refreshToken.trim()
          : '';
    const number =
      typeof parsed.number === 'string'
        ? parsed.number.trim()
        : typeof parsed.msisdn === 'string'
          ? parsed.msisdn.trim()
          : '';
    const subscriberId =
      typeof parsed.subscriber_id === 'string'
        ? parsed.subscriber_id.trim()
        : typeof parsed.subscriberId === 'string'
          ? parsed.subscriberId.trim()
          : '';
    const subscriptionType =
      typeof parsed.subscription_type === 'string'
        ? parsed.subscription_type.trim()
        : typeof parsed.subscriptionType === 'string'
          ? parsed.subscriptionType.trim()
          : 'PREPAID';
    const jsonUa =
      typeof parsed.user_agent === 'string'
        ? parsed.user_agent.trim()
        : typeof parsed.ua === 'string'
          ? parsed.ua.trim()
          : '';
    const jsonFp =
      typeof parsed.ax_fp === 'string'
        ? parsed.ax_fp.trim()
        : typeof parsed['ax.fp'] === 'string'
          ? String(parsed['ax.fp']).trim()
          : typeof parsed.axFp === 'string'
            ? parsed.axFp.trim()
            : '';
    const jsonDevId =
      typeof parsed.ax_device_id === 'string'
        ? parsed.ax_device_id.trim()
        : typeof parsed.device_id === 'string'
          ? parsed.device_id.trim()
          : '';

    if (!refreshToken || !number) {
      setError('JSON wajib memuat field "refresh_token" dan "number".');
      return;
    }

    setBusy(true);
    try {
      const res = await apiRequest<{
        ok: boolean;
        session_token: string;
        csrf: string;
      }>('/api/auth/import-refresh', {
        method: 'POST',
        body: JSON.stringify({
          refresh_token: refreshToken,
          subscriber_id: subscriberId,
          number,
          subscription_type: subscriptionType,
          user_agent: customUa.trim() || jsonUa || undefined,
          ax_fp: customAxFp.trim() || jsonFp || undefined,
          ax_device_id: jsonDevId || undefined,
        }),
      });
      setSessionCredentials(res.session_token, res.csrf);
      onAuthenticated();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal mengimpor refresh_token.json.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="min-h-screen chrome-canvas flex flex-col text-[#e6eaf0]">
      <header className="h-16 chrome-header px-6 lg:px-10 flex items-center justify-between">
        <span className="text-lg font-bold tracking-tight text-[#f1f4f8] whitespace-nowrap shrink-0">
          me-web
        </span>
        <span className="text-xs font-mono text-[#8d97a6]">
          {authState.upstream_mode === 'sandbox' ? 'Mode Sandbox Upstream' : 'Mode Live Upstream'}
        </span>
      </header>

      <main className="flex-1 w-full max-w-5xl mx-auto px-6 lg:px-10 py-10 lg:py-14 space-y-10">
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-12 items-start">
          <section className="lg:col-span-6 space-y-8">
          <div className="space-y-4">
            <h1 className="text-3xl lg:text-4xl font-bold tracking-tight text-[#f4f6f9] text-balance leading-tight">
              Konsol akun, kuota, dan pembelian terproteksi.
            </h1>
            <p className="text-base text-[#98a2b0] leading-relaxed max-w-xl">
              Port web satu akun dari spesifikasi <span className="font-mono text-sm text-[#d8dee6]">me-cli-sunset</span> dengan penyimpanan SQLite lokal, enkripsi token AES-256-GCM, commit decoy idempoten, dan monitor kuota Sentry.
            </p>
          </div>

          <div className="border-t border-[#d0d8e4]/12 pt-6 grid grid-cols-1 sm:grid-cols-2 gap-6 text-sm">
            <div>
              <div className="font-semibold text-[#e6eaf0]">Sidik Jari Perangkat</div>
              <p className="mt-1 text-[#8d97a6] leading-relaxed">
                Sesi hanya dapat dipulihkan bila <span className="font-mono text-xs text-[#cfd6df]">ax.fp</span> dan User-Agent cocok dengan perangkat aktif.
              </p>
            </div>
            <div>
              <div className="font-semibold text-[#e6eaf0]">Decoy Aktif Default</div>
              <p className="mt-1 text-[#8d97a6] leading-relaxed">
                Setiap transaksi melalui quote konfirmasi dan kunci <span className="font-mono text-xs text-[#cfd6df]">quote_id</span> unik agar bebas pembelian ganda.
              </p>
            </div>
          </div>

          {authState.upstream_mode === 'sandbox' && (
            <div className="chrome-panel rounded-md p-4 text-sm text-[#98a2b0]">
              <div className="flex items-center gap-2 font-semibold text-[#eef1f5] mb-1">
                <ShieldCheck className="w-4 h-4 text-[#d8dee6] shrink-0" />
                <span>Lingkungan Uji Mandiri</span>
              </div>
              <p className="leading-relaxed">
                Tidak ada kredensial operator yang diperlukan. Gunakan nomor contoh apa saja (mis. <span className="font-mono text-[#eef1f5]">081700008899</span>) dan kode OTP sandbox yang muncul otomatis untuk mencoba alur SQLite, decoy, dan Sentry secara penuh.
              </p>
            </div>
          )}
        </section>

        <section className="lg:col-span-6 chrome-panel rounded-md p-6 lg:p-8 space-y-6">
          <div className="flex items-center justify-between border-b border-[#d0d8e4]/10 pb-4">
            <h2 className="text-lg font-semibold text-[#f1f4f8]">
              {step === 'otp' ? 'Verifikasi OTP' : 'Masuk ke Sesi'}
            </h2>
            {step === 'otp' && (
              <button
                type="button"
                onClick={() => {
                  setStep('msisdn');
                  setError(null);
                  setNotice(null);
                }}
                className="text-xs font-medium text-[#cfd6df] hover:text-white whitespace-nowrap"
              >
                Ganti nomor
              </button>
            )}
          </div>

          <div className="chrome-sub rounded-md p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <div className="text-sm font-medium text-[#e6eaf0]">Pulihkan Sesi Tersimpan</div>
                <div className="mt-1 text-xs text-[#8d97a6] flex flex-wrap items-center gap-x-2 gap-y-1 font-mono">
                  <span>{authState.has_refresh ? 'refresh_token tersedia' : 'belum ada refresh_token'}</span>
                  <span aria-hidden="true">·</span>
                  <span className={authState.fp_matches ? 'text-emerald-400' : 'text-amber-400'}>
                    {authState.fp_matches ? 'ax.fp cocok' : 'ax.fp berbeda'}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span className={authState.ua_matches ? 'text-emerald-400' : 'text-amber-400'}>
                    {authState.ua_matches ? 'UA cocok' : 'UA berbeda'}
                  </span>
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                {(!authState.fp_matches || !authState.ua_matches) && (
                  <button
                    type="button"
                    onClick={() => void handleSyncDevice()}
                    disabled={busy}
                    className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-md chrome-btn-secondary disabled:opacity-40 transition-colors whitespace-nowrap"
                  >
                    Sinkronkan UA & ax.fp
                  </button>
                )}
                <button
                  type="button"
                  onClick={handleRestore}
                  disabled={busy || !authState.has_refresh}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-md chrome-btn-secondary disabled:opacity-40 disabled:cursor-not-allowed transition-colors whitespace-nowrap shrink-0"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${busy ? 'animate-spin' : ''}`} />
                  Pulihkan
                </button>
              </div>
            </div>
            {authState.session_expires_at ? (
              <div className="text-xs text-[#6d7785] font-mono tabular-nums">
                Berlaku hingga {formatDateTime(new Date(authState.session_expires_at).toISOString())}
              </div>
            ) : null}

            <div className="pt-2 border-t border-[#d0d8e4]/10 flex flex-wrap items-center justify-between gap-2">
              <span className="text-[11px] text-[#8d97a6]">
                {authState.has_refresh
                  ? 'Atau timpa sesi dengan refresh_token.json baru.'
                  : 'Belum ada sesi tersimpan — login OTP atau impor refresh_token.json.'}
              </span>
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  setShowImportRefresh((v) => !v);
                  setError(null);
                }}
                className="text-xs font-medium text-[#d8dee6] hover:text-white underline underline-offset-4 whitespace-nowrap disabled:opacity-50"
              >
                {showImportRefresh ? 'Tutup impor sesi' : 'Impor refresh_token.json'}
              </button>
            </div>

            {showImportRefresh && (
              <form onSubmit={handleImportRefresh} className="pt-2 space-y-2.5">
                <input
                  ref={refreshFileInputRef}
                  type="file"
                  accept=".json,application/json"
                  className="hidden"
                  onChange={async (e) => {
                    const file = e.target.files?.[0];
                    if (file) {
                      const text = await file.text();
                      setRefreshJsonText(text);
                      setError(null);
                    }
                    e.target.value = '';
                  }}
                />
                <div className="flex items-center justify-between gap-2">
                  <label htmlFor="refresh-json-input" className="text-xs text-[#c5ced9]">
                    Tempel atau muat isi <span className="font-mono">refresh_token.json</span>
                  </label>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => refreshFileInputRef.current?.click()}
                    className="h-7 px-2.5 inline-flex items-center gap-1.5 rounded-sm chrome-btn-secondary text-[11px] font-medium whitespace-nowrap disabled:opacity-50"
                  >
                    <Upload className="w-3 h-3" />
                    Pilih File .json
                  </button>
                </div>
                <textarea
                  id="refresh-json-input"
                  rows={4}
                  disabled={busy}
                  value={refreshJsonText}
                  onChange={(e) => setRefreshJsonText(e.target.value)}
                  placeholder='{"refresh_token":"...","subscriber_id":"...","number":"62817...","subscription_type":"PREPAID"}'
                  className="w-full p-2.5 rounded-sm chrome-input text-xs font-mono leading-relaxed placeholder:text-[#525b68]"
                />
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <input
                    type="text"
                    disabled={busy}
                    value={customUa}
                    onChange={(e) => setCustomUa(e.target.value)}
                    placeholder="User-Agent asal (opsional, default ikut env)"
                    className="w-full h-8 px-2.5 rounded-sm chrome-input text-[11px] font-mono placeholder:text-[#525b68]"
                  />
                  <input
                    type="text"
                    disabled={busy}
                    value={customAxFp}
                    onChange={(e) => setCustomAxFp(e.target.value)}
                    placeholder="ax.fp asal (opsional, otomatis dihitung)"
                    className="w-full h-8 px-2.5 rounded-sm chrome-input text-[11px] font-mono placeholder:text-[#525b68]"
                  />
                </div>
                <button
                  type="submit"
                  disabled={busy || !refreshJsonText.trim()}
                  className="w-full h-9 inline-flex items-center justify-center gap-1.5 px-3 rounded-sm chrome-btn-primary text-xs font-semibold disabled:opacity-50 transition-colors"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${busy ? 'animate-spin' : ''}`} />
                  {busy ? 'Memulihkan Sesi...' : 'Impor & Pulihkan Sesi'}
                </button>
              </form>
            )}
          </div>

          {error && (
            <div className="rounded-md border border-rose-400/30 bg-rose-500/10 px-3.5 py-2.5 text-sm text-rose-200">
              {error}
            </div>
          )}

          {notice && (
            <div className="rounded-md border border-[#d0d8e4]/25 bg-[#d8dee6]/8 px-3.5 py-2.5 text-sm text-[#e6eaf0]">
              {notice}
            </div>
          )}

          {step === 'msisdn' ? (
            <form onSubmit={handleRequestOtp} className="space-y-4">
              <div>
                <label htmlFor="msisdn" className="block text-sm font-medium text-[#c5ced9] mb-1.5">
                  Nomor Telepon (MSISDN)
                </label>
                <div className="relative">
                  <Smartphone className="w-4 h-4 text-[#6d7785] absolute left-3.5 top-1/2 -translate-y-1/2" />
                  <input
                    id="msisdn"
                    type="tel"
                    inputMode="numeric"
                    value={msisdn}
                    onChange={(e) => setMsisdn(e.target.value)}
                    placeholder="0817xxxxxxxx"
                    required
                    className="w-full h-11 pl-10 pr-4 rounded-md chrome-input text-sm font-mono tabular-nums placeholder:text-[#525b68]"
                  />
                </div>
                <p className="mt-1.5 text-xs text-[#6d7785]">
                  Nomor akan disamarkan otomatis pada log server.
                </p>
              </div>

              <button
                type="submit"
                disabled={busy}
                className="w-full h-11 inline-flex items-center justify-center gap-2 px-4 rounded-md chrome-btn-primary text-sm font-semibold disabled:opacity-50 transition-colors"
              >
                {busy ? 'Meminta OTP...' : 'Minta Kode OTP'}
                <ArrowRight className="w-4 h-4" />
              </button>
            </form>
          ) : (
            <form onSubmit={handleSubmitOtp} className="space-y-4">
              <div>
                <label htmlFor="otp" className="block text-sm font-medium text-[#c5ced9] mb-1.5">
                  Kode OTP 6 Digit
                </label>
                <div className="relative">
                  <KeyRound className="w-4 h-4 text-[#6d7785] absolute left-3.5 top-1/2 -translate-y-1/2" />
                  <input
                    id="otp"
                    type="text"
                    inputMode="numeric"
                    maxLength={6}
                    value={otpCode}
                    onChange={(e) => setOtpCode(e.target.value.replace(/\D/g, ''))}
                    placeholder="248910"
                    required
                    className="w-full h-11 pl-10 pr-4 rounded-md chrome-input text-base font-mono tracking-[0.2em] tabular-nums placeholder:text-[#525b68]"
                  />
                </div>
                <div className="mt-1.5 flex items-center justify-between text-xs text-[#8d97a6]">
                  <span>Tujuan: {masked ?? '—'}</span>
                  {hint && (
                    <span className="font-mono text-[#e6eaf0]">Kode sandbox: {hint}</span>
                  )}
                </div>
              </div>

              <button
                type="submit"
                disabled={busy || otpCode.length < 4}
                className="w-full h-11 inline-flex items-center justify-center gap-2 px-4 rounded-md chrome-btn-primary text-sm font-semibold disabled:opacity-50 transition-colors"
              >
                {busy ? 'Memverifikasi...' : 'Verifikasi & Masuk'}
                <ArrowRight className="w-4 h-4" />
              </button>
            </form>
          )}
          </section>
        </div>

        <CardamomExtractorPanel onRuntimeChanged={onRefreshState} />
      </main>
    </div>
  );
}
