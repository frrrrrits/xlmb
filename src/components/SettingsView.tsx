import { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  Check,
  Copy,
  Download,
  FileJson,
  LogOut,
  Play,
  RefreshCw,
  Search,
  Shield,
  Square,
  Trash2,
} from 'lucide-react';
import {
  apiRequest,
  downloadJsonFile,
  downloadSentryJsonl,
  formatDateTime,
  formatMbToGb,
} from '../lib/api';
import type {
  DeviceSettingsResponse,
  EndpointsResponse,
  SentrySample,
  SentryStatus,
  SettingsExportData,
} from '../types';

export type SettingsSubTab = 'device' | 'sentry' | 'endpoints';

interface SettingsViewProps {
  initialTab?: SettingsSubTab;
  onLogout: () => Promise<void>;
  onForgetAccount?: () => Promise<void>;
  onSessionInvalidated: () => Promise<void>;
}

interface CryptoVector {
  ax_fp_plaintext_shape: string;
  ax_fp_base64_preview: string;
  ax_device_id_md5: string;
  xdata_envelope_preview: string;
  xtime: number;
  x_signature_preview: string;
  header_keys: string[];
  x_version_app: string;
}

function SentryChart({ samples }: { samples: SentrySample[] }) {
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);

  if (samples.length === 0) {
    return (
      <div className="h-56 flex items-center justify-center text-sm text-[#6d7785] border border-dashed border-[#d0d8e4]/16 rounded-md bg-[#0e1116]">
        Belum ada sampel. Tekan Mulai untuk merekam kuota ke SQLite.
      </div>
    );
  }

  const width = 760;
  const height = 220;
  const pad = { top: 20, right: 20, bottom: 32, left: 60 };
  const innerW = width - pad.left - pad.right;
  const innerH = height - pad.top - pad.bottom;

  const values = samples.map((s) => s.total_remaining_mb);
  const minVal = Math.min(...values);
  const maxVal = Math.max(...values);
  const span = Math.max(maxVal - minVal, 50);
  const yMin = Math.max(0, minVal - span * 0.15);
  const yMax = maxVal + span * 0.15;

  const xPos = (i: number) =>
    samples.length === 1 ? pad.left + innerW / 2 : pad.left + (i / (samples.length - 1)) * innerW;
  const yPos = (v: number) => pad.top + innerH - ((v - yMin) / (yMax - yMin)) * innerH;

  const linePath = samples
    .map((s, i) => `${i === 0 ? 'M' : 'L'} ${xPos(i).toFixed(1)} ${yPos(s.total_remaining_mb).toFixed(1)}`)
    .join(' ');

  const areaPath =
    samples.length > 1
      ? `${linePath} L ${xPos(samples.length - 1).toFixed(1)} ${(pad.top + innerH).toFixed(1)} L ${xPos(0).toFixed(1)} ${(pad.top + innerH).toFixed(1)} Z`
      : '';

  const yTicks = [yMin, (yMin + yMax) / 2, yMax];
  const hovered = hoveredIdx !== null ? samples[hoveredIdx] : null;

  return (
    <div className="space-y-2">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="w-full h-56 block"
        onMouseLeave={() => setHoveredIdx(null)}
      >
        {yTicks.map((tick, idx) => (
          <g key={idx}>
            <line
              x1={pad.left}
              x2={width - pad.right}
              y1={yPos(tick)}
              y2={yPos(tick)}
              stroke="#242933"
              strokeDasharray={idx === 0 ? undefined : '3 3'}
            />
            <text
              x={pad.left - 8}
              y={yPos(tick) + 4}
              textAnchor="end"
              className="fill-[#7c8796] text-[10px] font-mono"
            >
              {(tick / 1024).toFixed(2)} GB
            </text>
          </g>
        ))}

        {areaPath && <path d={areaPath} fill="#d8dee6" fillOpacity="0.08" />}
        <path d={linePath} fill="none" stroke="#d8dee6" strokeWidth={2} strokeLinejoin="round" />

        {samples.map((s, i) => (
          <g key={s.id}>
            <circle
              cx={xPos(i)}
              cy={yPos(s.total_remaining_mb)}
              r={hoveredIdx === i ? 4.5 : samples.length < 30 ? 2.5 : 0}
              fill="#f1f4f8"
            />
            <rect
              x={xPos(i) - Math.max(innerW / Math.max(samples.length, 1) / 2, 6)}
              y={pad.top}
              width={Math.max(innerW / Math.max(samples.length, 1), 12)}
              height={innerH}
              fill="transparent"
              onMouseEnter={() => setHoveredIdx(i)}
            />
          </g>
        ))}

        <text
          x={pad.left}
          y={height - 10}
          textAnchor="start"
          className="fill-[#7c8796] text-[10px] font-mono"
        >
          {new Date(samples[0].captured_at).toLocaleTimeString('id-ID')}
        </text>
        {samples.length > 1 && (
          <text
            x={width - pad.right}
            y={height - 10}
            textAnchor="end"
            className="fill-[#7c8796] text-[10px] font-mono"
          >
            {new Date(samples[samples.length - 1].captured_at).toLocaleTimeString('id-ID')}
          </text>
        )}
      </svg>

      <div className="h-5 flex items-center justify-between text-xs font-mono text-[#8d97a6] tabular-nums px-1">
        {hovered ? (
          <>
            <span>Sampel #{hovered.id} · {formatDateTime(hovered.captured_at)}</span>
            <span className="text-[#eef1f5]">
              Sisa: {formatMbToGb(hovered.total_remaining_mb)} · Terpakai: {formatMbToGb(hovered.total_used_mb)}
            </span>
          </>
        ) : (
          <>
            <span>Arahkan kursor ke grafik untuk memeriksa titik sampel.</span>
            <span>Total titik tampil: {samples.length}</span>
          </>
        )}
      </div>
    </div>
  );
}

export function SettingsView({
  initialTab = 'device',
  onLogout,
  onForgetAccount,
  onSessionInvalidated,
}: SettingsViewProps) {
  const [subTab, setSubTab] = useState<SettingsSubTab>(initialTab);

  useEffect(() => {
    setSubTab(initialTab);
  }, [initialTab]);

  const [deviceData, setDeviceData] = useState<DeviceSettingsResponse | null>(null);
  const [vector, setVector] = useState<CryptoVector | null>(null);
  const [exportData, setExportData] = useState<SettingsExportData | null>(null);
  const [copiedRefresh, setCopiedRefresh] = useState(false);
  const [copiedEnv, setCopiedEnv] = useState(false);
  const [refreshTestResult, setRefreshTestResult] = useState<{
    parallel_requests: number;
    refreshes_executed: number;
    total_refresh_calls: number;
  } | null>(null);
  const [deviceBusy, setDeviceBusy] = useState(false);

  const [sentryStatus, setSentryStatus] = useState<SentryStatus | null>(null);
  const [samples, setSamples] = useState<SentrySample[]>([]);
  const [intervalSec, setIntervalSec] = useState(5);
  const [rowCap, setRowCap] = useState(120);
  const [sentryBusy, setSentryBusy] = useState(false);
  const [sentryMsg, setSentryMsg] = useState<string | null>(null);

  const [endpoints, setEndpoints] = useState<EndpointsResponse | null>(null);
  const [epQuery, setEpQuery] = useState('');
  const [epFilter, setEpFilter] = useState<'all' | 'v9_on_v8' | 'empty_base' | 'wildcard' | 'duplicate'>('all');
  const [epModule, setEpModule] = useState('all');
  const [epOffset, setEpOffset] = useState(0);

  const loadDevice = useCallback(async () => {
    try {
      const [dev, vec, exp] = await Promise.all([
        apiRequest<DeviceSettingsResponse>('/api/settings/device'),
        apiRequest<CryptoVector>('/api/settings/crypto-vector'),
        apiRequest<SettingsExportData>('/api/settings/export/data'),
      ]);
      setDeviceData(dev);
      setVector(vec);
      setExportData(exp);
    } catch {
      // handled gracefully
    }
  }, []);

  function handleDownloadRefreshToken() {
    if (!exportData?.refresh_token) return;
    const num = exportData.number || 'account';
    downloadJsonFile(`refresh_token_${num}.json`, exportData.refresh_token);
  }

  function handleCopyRefreshToken() {
    if (!exportData?.refresh_token) return;
    navigator.clipboard
      .writeText(JSON.stringify(exportData.refresh_token, null, 2))
      .then(() => {
        setCopiedRefresh(true);
        setTimeout(() => setCopiedRefresh(false), 2000);
      })
      .catch(() => {});
  }

  function handleDownloadEnvJson() {
    if (!exportData?.env_json) return;
    downloadJsonFile('env.json', exportData.env_json);
  }

  function handleCopyEnvJson() {
    if (!exportData?.env_json) return;
    navigator.clipboard
      .writeText(JSON.stringify(exportData.env_json, null, 2))
      .then(() => {
        setCopiedEnv(true);
        setTimeout(() => setCopiedEnv(false), 2000);
      })
      .catch(() => {});
  }

  const loadSentry = useCallback(async () => {
    try {
      const res = await apiRequest<{ status: SentryStatus; samples: SentrySample[] }>(
        '/api/sentry/status'
      );
      setSentryStatus(res.status);
      setSamples(res.samples);
    } catch {
      // ignore
    }
  }, []);

  const loadEndpoints = useCallback(async () => {
    const params = new URLSearchParams();
    if (epQuery.trim()) params.set('q', epQuery.trim());
    params.set('modul', epModule);
    params.set('filter', epFilter);
    params.set('limit', '25');
    params.set('offset', String(epOffset));
    try {
      const res = await apiRequest<EndpointsResponse>(`/api/endpoints?${params.toString()}`);
      setEndpoints(res);
    } catch {
      // ignore
    }
  }, [epQuery, epModule, epFilter, epOffset]);

  useEffect(() => {
    if (subTab === 'device') loadDevice();
    if (subTab === 'sentry') loadSentry();
    if (subTab === 'endpoints') loadEndpoints();
  }, [subTab, loadDevice, loadSentry, loadEndpoints]);

  useEffect(() => {
    if (subTab !== 'sentry' || !sentryStatus?.running) return;
    const id = setInterval(() => {
      loadSentry();
    }, 2000);
    return () => clearInterval(id);
  }, [subTab, sentryStatus?.running, loadSentry]);

  async function handleRegenerateFp() {
    setDeviceBusy(true);
    try {
      await apiRequest('/api/settings/device/regenerate', { method: 'POST' });
      await onSessionInvalidated();
    } finally {
      setDeviceBusy(false);
    }
  }

  async function handleSingleFlightTest() {
    setDeviceBusy(true);
    try {
      const res = await apiRequest<{
        parallel_requests: number;
        refreshes_executed: number;
        total_refresh_calls: number;
      }>('/api/settings/refresh-test', { method: 'POST' });
      setRefreshTestResult(res);
      await loadDevice();
    } finally {
      setDeviceBusy(false);
    }
  }

  async function handleSentryStart() {
    setSentryBusy(true);
    setSentryMsg(null);
    try {
      const res = await apiRequest<{ started: boolean; status: SentryStatus }>(
        '/api/sentry/start',
        {
          method: 'POST',
          body: JSON.stringify({ interval_sec: intervalSec, row_cap: rowCap }),
        }
      );
      setSentryStatus(res.status);
      if (!res.started) {
        setSentryMsg('Polling sudah berjalan (single-instance lock aktif).');
      }
      await loadSentry();
    } finally {
      setSentryBusy(false);
    }
  }

  async function handleSentryStop() {
    setSentryBusy(true);
    setSentryMsg(null);
    try {
      const res = await apiRequest<{ status: SentryStatus }>('/api/sentry/stop', {
        method: 'POST',
      });
      setSentryStatus(res.status);
    } finally {
      setSentryBusy(false);
    }
  }

  async function handleSentryClear() {
    setSentryBusy(true);
    try {
      const res = await apiRequest<{ status: SentryStatus; samples: SentrySample[] }>(
        '/api/sentry/samples',
        { method: 'DELETE' }
      );
      setSentryStatus(res.status);
      setSamples(res.samples);
    } finally {
      setSentryBusy(false);
    }
  }

  async function handleExportJsonl() {
    const content = await downloadSentryJsonl();
    const blob = new Blob([content], { type: 'application/x-ndjson' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'sentry-quotas.jsonl';
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-[#f4f6f9]">Pengaturan</h1>
          <p className="mt-1 text-sm text-[#8d97a6]">
            Sidik jari perangkat, verifikasi sesi, monitor Sentry, dan katalog 523 endpoint CSV.
          </p>
        </div>

        <div className="flex items-center gap-1 p-1 chrome-sub rounded-md self-start sm:self-auto">
          {(
            [
              { id: 'device', label: 'Perangkat & Sesi' },
              { id: 'sentry', label: 'Sentry Monitor' },
              { id: 'endpoints', label: 'Katalog Endpoint' },
            ] as const
          ).map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => setSubTab(item.id)}
              className={`px-3.5 py-1.5 text-xs font-medium rounded-sm transition-colors whitespace-nowrap shrink-0 ${
                subTab === item.id
                  ? 'bg-[#2a303b] text-[#f1f4f8] border border-[#d0d8e4]/20'
                  : 'text-[#8d97a6] border border-transparent hover:text-[#e6eaf0]'
              }`}
            >
              {item.label}
            </button>
          ))}
        </div>
      </div>

      {/* --- SUB-TAB 1: DEVICE, CRYPTO & SESSION --- */}
      {subTab === 'device' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          <div className="lg:col-span-7 space-y-6">
            <section className="chrome-panel rounded-md p-6 space-y-4">
              <div className="flex items-center justify-between gap-4 border-b border-[#d0d8e4]/10 pb-3.5">
                <h2 className="text-base font-semibold text-[#f1f4f8]">Sidik Jari Perangkat (ax.fp)</h2>
                <span
                  className={`text-xs font-medium ${
                    deviceData?.device.fp_matches_session ? 'text-emerald-400' : 'text-amber-400'
                  }`}
                >
                  {deviceData?.device.fp_matches_session ? 'Cocok dengan sesi' : 'Perlu login ulang'}
                </span>
              </div>

              <dl className="space-y-3 text-sm">
                <div>
                  <dt className="text-xs text-[#8d97a6]">ax.fp (disimpan polos untuk perbandingan)</dt>
                  <dd className="mt-1 font-mono text-xs text-[#dce2ea] bg-[#090b0f] border border-[#d0d8e4]/12 rounded-md p-3 break-all">
                    {deviceData?.device.ax_fp ?? '—'}
                  </dd>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <dt className="text-xs text-[#8d97a6]">ax-device-id (MD5)</dt>
                    <dd className="mt-1 font-mono text-xs text-[#d8dee6] break-all">
                      {deviceData?.device.ax_device_id ?? '—'}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-xs text-[#8d97a6]">Profil Perangkat</dt>
                    <dd className="mt-1 text-xs text-[#d8dee6]">
                      {deviceData?.device.manufacturer} {deviceData?.device.model} · Android{' '}
                      {deviceData?.device.android_release}
                    </dd>
                  </div>
                </div>

                <div>
                  <dt className="text-xs text-[#8d97a6]">User-Agent</dt>
                  <dd className="mt-1 font-mono text-xs text-[#8d97a6] break-all">
                    {deviceData?.device.user_agent ?? '—'}
                  </dd>
                </div>
              </dl>

              <div className="pt-3 border-t border-[#d0d8e4]/10 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <p className="text-xs text-[#6d7785]">
                  Regenerasi <span className="font-mono text-[#c5ced9]">ax.fp</span> akan menghentikan sesi aktif dan memaksa login ulang OTP.
                </p>
                <button
                  type="button"
                  disabled={deviceBusy}
                  onClick={handleRegenerateFp}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-md border border-amber-400/35 bg-amber-500/10 text-xs font-medium text-amber-200 hover:bg-amber-500/18 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  Generate Ulang ax.fp
                </button>
              </div>
            </section>

            <section className="chrome-panel rounded-md p-6 space-y-4">
              <div className="flex items-center gap-2 border-b border-[#d0d8e4]/10 pb-3.5">
                <Shield className="w-4 h-4 text-[#d8dee6]" />
                <h2 className="text-base font-semibold text-[#f1f4f8]">Lapisan Kripto Upstream</h2>
              </div>

              {vector && (
                <dl className="space-y-3 text-xs font-mono">
                  <div>
                    <dt className="font-sans text-[#8d97a6]">Bentuk plaintext ax.fp (MSISDN disamarkan)</dt>
                    <dd className="mt-1 text-[#d8dee6] break-all">{vector.ax_fp_plaintext_shape}</dd>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <dt className="font-sans text-[#8d97a6]">Preview xdata</dt>
                      <dd className="mt-1 text-[#eef1f5] break-all">{vector.xdata_envelope_preview}</dd>
                    </div>
                    <div>
                      <dt className="font-sans text-[#8d97a6]">xtime / x-version-app</dt>
                      <dd className="mt-1 text-[#d8dee6] tabular-nums">
                        {vector.xtime} · {vector.x_version_app}
                      </dd>
                    </div>
                  </div>
                  <div>
                    <dt className="font-sans text-[#8d97a6]">x-signature (HMAC-SHA256)</dt>
                    <dd className="mt-1 text-[#cfd6df] break-all">{vector.x_signature_preview}</dd>
                  </div>
                  <div>
                    <dt className="font-sans text-[#8d97a6]">Header wajib terkirim</dt>
                    <dd className="mt-1 text-[#6d7785]">{vector.header_keys.join(', ')}</dd>
                  </div>
                </dl>
              )}
            </section>
          </div>

          <div className="lg:col-span-5 space-y-6">
            <section className="chrome-panel rounded-md p-6 space-y-4">
              <h2 className="text-base font-semibold text-[#f1f4f8] border-b border-[#d0d8e4]/10 pb-3.5">
                Token & Single-Flight Refresh
              </h2>

              <dl className="space-y-2.5 text-sm">
                <div className="flex justify-between gap-2">
                  <dt className="text-[#8d97a6]">Enkripsi SQLite</dt>
                  <dd className="font-mono text-xs text-[#eef1f5]">
                    {deviceData?.token_storage.cipher ?? 'AES-256-GCM'}
                  </dd>
                </div>
                <div className="flex justify-between gap-2">
                  <dt className="text-[#8d97a6]">Status Token</dt>
                  <dd className="text-xs font-medium text-emerald-400">
                    {deviceData?.token_storage.has_encrypted_tokens ? 'Terenkripsi & Tersimpan' : 'Kosong'}
                  </dd>
                </div>
                <div className="flex justify-between gap-2">
                  <dt className="text-[#8d97a6]">Total Refresh Upstream</dt>
                  <dd className="font-mono text-xs text-[#e6eaf0] tabular-nums">
                    {deviceData?.refresh_metrics.total_refresh_calls ?? 0}
                  </dd>
                </div>
                <div className="flex justify-between gap-2">
                  <dt className="text-[#8d97a6]">Kedaluwarsa Token</dt>
                  <dd className="font-mono text-xs text-[#c5ced9] tabular-nums">
                    {deviceData?.token_storage.expires_at
                      ? formatDateTime(new Date(deviceData.token_storage.expires_at).toISOString())
                      : '—'}
                  </dd>
                </div>
              </dl>

              <button
                type="button"
                disabled={deviceBusy}
                onClick={handleSingleFlightTest}
                className="w-full h-10 inline-flex items-center justify-center gap-2 rounded-md chrome-btn-secondary text-xs font-medium disabled:opacity-50 transition-colors"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${deviceBusy ? 'animate-spin' : ''}`} />
                Uji 10 Request Paralel → 1 Refresh
              </button>

              {refreshTestResult && (
                <div className="rounded-md border border-emerald-400/30 bg-emerald-500/10 p-3 text-xs font-mono text-emerald-300 tabular-nums">
                  {refreshTestResult.parallel_requests} request paralel → tepat{' '}
                  {refreshTestResult.refreshes_executed} refresh dijalankan.
                </div>
              )}
            </section>

            {/* Ekspor Kredensial & Konfigurasi */}
            <section className="chrome-panel rounded-md p-6 space-y-4">
              <div className="border-b border-[#d0d8e4]/10 pb-3.5">
                <h2 className="text-base font-semibold text-[#f1f4f8]">
                  Ekspor Sesi & Konfigurasi
                </h2>
                <p className="mt-1 text-xs text-[#8d97a6]">
                  Unduh atau salin berkas JSON kredensial sesi dan variabel lingkungan untuk backup, Cardamom, atau integrasi me-cli.
                </p>
              </div>

              <div className="space-y-3.5">
                {/* refresh_token.json export box */}
                <div className="chrome-sub rounded-md p-4 space-y-3">
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex items-center gap-2">
                      <FileJson className="w-4 h-4 text-[#d8dee6]" />
                      <span className="text-sm font-semibold text-[#eef1f5]">refresh_token.json</span>
                    </div>
                    <span
                      className={`text-xs font-mono tabular-nums ${
                        exportData?.refresh_token ? 'text-emerald-400' : 'text-[#8d97a6]'
                      }`}
                    >
                      {exportData?.refresh_token ? 'Sesi Aktif Tersimpan' : 'Belum Ada Sesi'}
                    </span>
                  </div>

                  <p className="text-xs text-[#8d97a6] leading-relaxed">
                    Berisi <span className="font-mono text-[#d8dee6]">refresh_token</span>, MSISDN, <span className="font-mono text-[#d8dee6]">subscriber_id</span>, User-Agent, dan <span className="font-mono text-[#d8dee6]">ax.fp</span> tersimpan untuk login otomatis.
                  </p>

                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <button
                      type="button"
                      disabled={!exportData?.refresh_token}
                      onClick={handleDownloadRefreshToken}
                      className="h-8 px-3 inline-flex items-center gap-1.5 rounded-sm chrome-btn-secondary text-xs font-medium disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
                    >
                      <Download className="w-3.5 h-3.5 text-[#d8dee6]" />
                      Unduh refresh_token.json
                    </button>
                    <button
                      type="button"
                      disabled={!exportData?.refresh_token}
                      onClick={handleCopyRefreshToken}
                      className="h-8 px-3 inline-flex items-center gap-1.5 rounded-sm chrome-sub text-xs font-medium text-[#c5ced9] hover:text-white border border-[#d0d8e4]/15 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
                    >
                      {copiedRefresh ? (
                        <>
                          <Check className="w-3.5 h-3.5 text-emerald-400" />
                          <span className="text-emerald-300">Tersalin!</span>
                        </>
                      ) : (
                        <>
                          <Copy className="w-3.5 h-3.5" />
                          <span>Salin JSON</span>
                        </>
                      )}
                    </button>
                  </div>
                </div>

                {/* env.json export box */}
                <div className="chrome-sub rounded-md p-4 space-y-3">
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex items-center gap-2">
                      <FileJson className="w-4 h-4 text-[#d8dee6]" />
                      <span className="text-sm font-semibold text-[#eef1f5]">env.json</span>
                    </div>
                    <span className="text-xs font-mono text-[#8d97a6]">
                      {exportData?.env_json
                        ? `${Object.values(exportData.env_json).filter((v) => Boolean(v && v.trim())).length}/11 Kunci Terisi`
                        : '11 Kunci'}
                    </span>
                  </div>

                  <p className="text-xs text-[#8d97a6] leading-relaxed">
                    Berisi konfigurasi <span className="font-mono text-[#d8dee6]">BASE_API_URL</span>, <span className="font-mono text-[#d8dee6]">BASE_CIAM_URL</span>, <span className="font-mono text-[#d8dee6]">AX_FP_KEY</span>, dan kunci upstream yang sedang aktif di runtime.
                  </p>

                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <button
                      type="button"
                      disabled={!exportData?.env_json}
                      onClick={handleDownloadEnvJson}
                      className="h-8 px-3 inline-flex items-center gap-1.5 rounded-sm chrome-btn-secondary text-xs font-medium disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
                    >
                      <Download className="w-3.5 h-3.5 text-[#d8dee6]" />
                      Unduh env.json
                    </button>
                    <button
                      type="button"
                      disabled={!exportData?.env_json}
                      onClick={handleCopyEnvJson}
                      className="h-8 px-3 inline-flex items-center gap-1.5 rounded-sm chrome-sub text-xs font-medium text-[#c5ced9] hover:text-white border border-[#d0d8e4]/15 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
                    >
                      {copiedEnv ? (
                        <>
                          <Check className="w-3.5 h-3.5 text-emerald-400" />
                          <span className="text-emerald-300">Tersalin!</span>
                        </>
                      ) : (
                        <>
                          <Copy className="w-3.5 h-3.5" />
                          <span>Salin env.json</span>
                        </>
                      )}
                    </button>
                  </div>
                </div>
              </div>
            </section>

            <section className="chrome-panel rounded-md p-6 space-y-4">
              <h2 className="text-base font-semibold text-[#f1f4f8] border-b border-[#d0d8e4]/10 pb-3.5">
                Penyimpanan Lokal (SQLite)
              </h2>

              <dl className="grid grid-cols-2 gap-3 text-xs">
                <div className="chrome-sub rounded-md p-3">
                  <dt className="text-[#6d7785]">File DB</dt>
                  <dd className="mt-1 font-mono text-[#d8dee6] truncate">
                    {deviceData?.db_stats.file ?? 'me-web.sqlite'}
                  </dd>
                </div>
                <div className="chrome-sub rounded-md p-3">
                  <dt className="text-[#6d7785]">Transaksi</dt>
                  <dd className="mt-1 font-mono text-[#eef1f5] tabular-nums">
                    {deviceData?.db_stats.purchases ?? 0}
                  </dd>
                </div>
                <div className="chrome-sub rounded-md p-3">
                  <dt className="text-[#6d7785]">Quote Dibuat</dt>
                  <dd className="mt-1 font-mono text-[#eef1f5] tabular-nums">
                    {deviceData?.db_stats.quotes ?? 0}
                  </dd>
                </div>
                <div className="chrome-sub rounded-md p-3">
                  <dt className="text-[#6d7785]">Sampel Sentry</dt>
                  <dd className="mt-1 font-mono text-[#eef1f5] tabular-nums">
                    {deviceData?.db_stats.sentry_samples ?? 0}
                  </dd>
                </div>
              </dl>

              <div className="space-y-2 pt-1">
                <button
                  type="button"
                  onClick={onLogout}
                  className="w-full h-10 inline-flex items-center justify-center gap-2 rounded-md chrome-btn-secondary text-sm font-medium transition-colors"
                >
                  <LogOut className="w-4 h-4 text-[#8d97a6]" />
                  Keluar dari Sesi (Simpan Refresh Token)
                </button>
                <button
                  type="button"
                  onClick={onForgetAccount ?? onLogout}
                  className="w-full h-9 inline-flex items-center justify-center gap-2 rounded-md border border-rose-400/30 bg-rose-500/10 text-xs font-medium text-rose-200 hover:bg-rose-500/20 transition-colors"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  Hapus Akun & Token dari Perangkat
                </button>
              </div>
            </section>
          </div>
        </div>
      )}

      {/* --- SUB-TAB 2: SENTRY MONITOR --- */}
      {subTab === 'sentry' && (
        <div className="space-y-6">
          <section className="chrome-panel rounded-md p-6 space-y-5">
            <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 border-b border-[#d0d8e4]/10 pb-4">
              <div className="flex items-center gap-2.5">
                <Activity className="w-4 h-4 text-[#d8dee6]" />
                <h2 className="text-base font-semibold text-[#f1f4f8]">Poller Kuota Latar Belakang</h2>
                {sentryStatus?.running && (
                  <span className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-400 ml-2">
                    <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse" />
                    Aktif
                  </span>
                )}
                {!sentryStatus?.running && sentryStatus?.auto_stopped && (
                  <span className="text-xs font-medium text-amber-400 ml-2">
                    Berhenti otomatis (cap tercapai)
                  </span>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2.5">
                <label className="flex items-center gap-1.5 text-xs text-[#8d97a6]">
                  <span>Interval (dtk)</span>
                  <input
                    type="number"
                    min={1}
                    max={300}
                    disabled={sentryStatus?.running}
                    value={intervalSec}
                    onChange={(e) => setIntervalSec(Math.max(1, Number(e.target.value) || 5))}
                    className="w-16 h-8 px-2 rounded-sm chrome-input font-mono text-xs tabular-nums disabled:opacity-50"
                  />
                </label>

                <label className="flex items-center gap-1.5 text-xs text-[#8d97a6]">
                  <span>Cap baris</span>
                  <input
                    type="number"
                    min={10}
                    max={2000}
                    disabled={sentryStatus?.running}
                    value={rowCap}
                    onChange={(e) => setRowCap(Math.max(10, Number(e.target.value) || 120))}
                    className="w-20 h-8 px-2 rounded-sm chrome-input font-mono text-xs tabular-nums disabled:opacity-50"
                  />
                </label>

                <button
                  type="button"
                  disabled={sentryBusy || sentryStatus?.running}
                  onClick={handleSentryStart}
                  className="inline-flex items-center gap-1.5 h-8 px-3.5 rounded-md chrome-btn-primary text-xs font-semibold disabled:opacity-40 disabled:cursor-not-allowed transition-colors whitespace-nowrap"
                >
                  <Play className="w-3.5 h-3.5" />
                  Mulai
                </button>

                <button
                  type="button"
                  disabled={sentryBusy || !sentryStatus?.running}
                  onClick={handleSentryStop}
                  className="inline-flex items-center gap-1.5 h-8 px-3.5 rounded-md chrome-btn-secondary text-xs font-medium disabled:opacity-40 disabled:cursor-not-allowed transition-colors whitespace-nowrap"
                >
                  <Square className="w-3.5 h-3.5" />
                  Hentikan
                </button>

                <button
                  type="button"
                  onClick={handleExportJsonl}
                  disabled={!sentryStatus || sentryStatus.sample_count === 0}
                  className="inline-flex items-center gap-1.5 h-8 px-3 rounded-md chrome-btn-secondary text-xs font-medium disabled:opacity-40 transition-colors whitespace-nowrap"
                >
                  <Download className="w-3.5 h-3.5" />
                  Ekspor JSONL
                </button>

                <button
                  type="button"
                  onClick={handleSentryClear}
                  disabled={sentryBusy || !sentryStatus || sentryStatus.sample_count === 0}
                  title="Hapus sampel tersimpan"
                  className="inline-flex items-center justify-center h-8 w-8 rounded-md border border-[#d0d8e4]/14 text-[#8d97a6] hover:text-rose-300 hover:border-rose-400/40 disabled:opacity-40 transition-colors"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>

            {sentryMsg && (
              <div className="rounded-md border border-amber-400/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
                {sentryMsg}
              </div>
            )}

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 text-xs border-b border-[#d0d8e4]/10 pb-4">
              <div>
                <div className="text-[#6d7785]">Sampel Tersimpan</div>
                <div className="mt-0.5 text-lg font-semibold font-mono tabular-nums text-[#eef1f5]">
                  {sentryStatus?.sample_count ?? 0} / {sentryStatus?.row_cap ?? rowCap}
                </div>
              </div>
              <div>
                <div className="text-[#6d7785]">Interval Aktif</div>
                <div className="mt-0.5 text-lg font-semibold font-mono tabular-nums text-[#e6eaf0]">
                  {sentryStatus?.interval_sec ?? intervalSec} dtk
                </div>
              </div>
              <div>
                <div className="text-[#6d7785]">Tangkapan Terakhir</div>
                <div className="mt-1 font-mono tabular-nums text-[#c5ced9]">
                  {sentryStatus?.last_captured_at
                    ? new Date(sentryStatus.last_captured_at).toLocaleTimeString('id-ID')
                    : '—'}
                </div>
              </div>
              <div>
                <div className="text-[#6d7785]">Endpoint Dipolling</div>
                <div className="mt-1 font-mono text-[#cfd6df] truncate">
                  /api/v8/packages/quota-details
                </div>
              </div>
            </div>

            <SentryChart samples={samples} />
          </section>

          {samples.length > 0 && (
            <section className="chrome-panel rounded-md overflow-hidden">
              <div className="px-5 py-3 border-b border-[#d0d8e4]/10 text-xs font-medium text-[#8d97a6]">
                Sampel Terbaru (SQLite: sentry_sample)
              </div>
              <div className="overflow-x-auto max-h-64 overflow-y-auto">
                <table className="w-full text-xs text-left">
                  <thead className="bg-[#11141a] text-[#8d97a6] border-b border-[#d0d8e4]/10 sticky top-0">
                    <tr>
                      <th className="py-2.5 px-5">ID</th>
                      <th className="py-2.5 px-4">Waktu Rekam</th>
                      <th className="py-2.5 px-4 text-right">Total Sisa</th>
                      <th className="py-2.5 px-5 text-right">Total Terpakai</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#d0d8e4]/8 font-mono tabular-nums">
                    {[...samples].reverse().slice(0, 15).map((s) => (
                      <tr key={s.id} className="hover:bg-[#d8dee6]/4">
                        <td className="py-2 px-5 text-[#6d7785]">#{s.id}</td>
                        <td className="py-2 px-4 text-[#c5ced9]">{formatDateTime(s.captured_at)}</td>
                        <td className="py-2 px-4 text-right text-[#eef1f5]">
                          {formatMbToGb(s.total_remaining_mb)}
                        </td>
                        <td className="py-2 px-5 text-right text-[#8d97a6]">
                          {formatMbToGb(s.total_used_mb)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}
        </div>
      )}

      {/* --- SUB-TAB 3: 523-ROW ENDPOINT CATALOG --- */}
      {subTab === 'endpoints' && (
        <div className="space-y-4">
          {endpoints && (
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 chrome-panel rounded-md divide-y sm:divide-y-0 sm:divide-x divide-[#d0d8e4]/10 text-xs">
              <div className="p-4">
                <div className="text-[#6d7785]">Total Baris</div>
                <div className="mt-1 text-lg font-semibold font-mono tabular-nums text-[#f4f6f9]">
                  {endpoints.stats.total_rows}
                </div>
              </div>
              <div className="p-4">
                <div className="text-[#6d7785]">URL Unik</div>
                <div className="mt-1 text-lg font-semibold font-mono tabular-nums text-[#eef1f5]">
                  {endpoints.stats.unique_non_empty_urls}
                </div>
              </div>
              <div className="p-4">
                <div className="text-[#6d7785]">Duplikat</div>
                <div className="mt-1 text-lg font-semibold font-mono tabular-nums text-[#d8dee6]">
                  {endpoints.stats.duplicate_url_count}
                </div>
              </div>
              <div className="p-4">
                <div className="text-[#6d7785]">v9 di atas v8</div>
                <div className="mt-1 text-lg font-semibold font-mono tabular-nums text-amber-400">
                  {endpoints.stats.v9_on_v8_count}
                </div>
              </div>
              <div className="p-4">
                <div className="text-[#6d7785]">Base Kosong</div>
                <div className="mt-1 text-lg font-semibold font-mono tabular-nums text-[#d8dee6]">
                  {endpoints.stats.empty_base_url_count}
                </div>
              </div>
              <div className="p-4">
                <div className="text-[#6d7785]">Wildcard {'/{url}'}</div>
                <div className="mt-1 text-lg font-semibold font-mono tabular-nums text-[#d8dee6]">
                  {endpoints.stats.wildcard_count}
                </div>
              </div>
            </div>
          )}

          <div className="flex flex-col lg:flex-row gap-3 lg:items-center justify-between">
            <div className="flex items-center gap-1 p-1 chrome-sub rounded-md overflow-x-auto">
              {(
                [
                  { id: 'all', label: 'Semua' },
                  { id: 'v9_on_v8', label: 'v9 on v8' },
                  { id: 'empty_base', label: 'Base Kosong' },
                  { id: 'wildcard', label: 'Wildcard' },
                  { id: 'duplicate', label: 'Duplikat' },
                ] as const
              ).map((f) => (
                <button
                  key={f.id}
                  type="button"
                  onClick={() => {
                    setEpFilter(f.id);
                    setEpOffset(0);
                  }}
                  className={`px-3 py-1.5 text-xs font-medium rounded-sm transition-colors whitespace-nowrap shrink-0 ${
                    epFilter === f.id
                      ? 'bg-[#2a303b] text-[#f1f4f8] border border-[#d0d8e4]/20'
                      : 'text-[#8d97a6] border border-transparent hover:text-[#e6eaf0]'
                  }`}
                >
                  {f.label}
                </button>
              ))}
            </div>

            <div className="flex flex-col sm:flex-row gap-2.5">
              <select
                value={epModule}
                onChange={(e) => {
                  setEpModule(e.target.value);
                  setEpOffset(0);
                }}
                className="h-9 px-3 rounded-md chrome-input text-xs max-w-xs"
              >
                <option value="all" className="bg-[#11141a]">Semua modul ({endpoints?.stats.module_count ?? 38})</option>
                {endpoints?.stats.top_modules.map((m) => (
                  <option key={m.name} value={m.name} className="bg-[#11141a]">
                    {m.name} ({m.count})
                  </option>
                ))}
              </select>

              <div className="relative sm:w-64">
                <Search className="w-4 h-4 text-[#6d7785] absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="search"
                  value={epQuery}
                  onChange={(e) => {
                    setEpQuery(e.target.value);
                    setEpOffset(0);
                  }}
                  placeholder="Cari path, dex, interface..."
                  className="w-full h-9 pl-9 pr-3 rounded-md chrome-input text-xs placeholder:text-[#6d7785]"
                />
              </div>
            </div>
          </div>

          <div className="chrome-panel rounded-md overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-xs text-left">
                <thead className="bg-[#11141a] border-b border-[#d0d8e4]/10 text-[#8d97a6]">
                  <tr>
                    <th className="py-3 px-4">#</th>
                    <th className="py-3 px-3">Verb</th>
                    <th className="py-3 px-3">Path</th>
                    <th className="py-3 px-3">Modul</th>
                    <th className="py-3 px-3">Interface / Method</th>
                    <th className="py-3 px-3">DEX</th>
                    <th className="py-3 px-4">Catatan</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#d0d8e4]/8">
                  {endpoints?.rows.map((r) => {
                    const flags: string[] = [];
                    if (r.is_v9_on_v8) flags.push('v9/v8');
                    if (r.is_empty_base) flags.push('base kosong');
                    if (r.is_wildcard) flags.push('wildcard');
                    if (r.is_duplicate) flags.push('duplikat');
                    return (
                      <tr key={`${r.row_number}-${r.iface}-${r.method}`} className="hover:bg-[#d8dee6]/4">
                        <td className="py-2.5 px-4 font-mono text-[#6d7785] tabular-nums">
                          {r.row_number}
                        </td>
                        <td className="py-2.5 px-3 font-mono font-medium text-[#eef1f5] whitespace-nowrap">
                          {r.verb}
                        </td>
                        <td className="py-2.5 px-3 font-mono text-[#dce2ea] max-w-xs truncate" title={r.url || r.path}>
                          {r.path || '—'}
                        </td>
                        <td className="py-2.5 px-3 text-[#8d97a6] max-w-[180px] truncate" title={r.modul}>
                          {r.modul.replace('com/myxlultimate/', '').replace('/data', '')}
                        </td>
                        <td className="py-2.5 px-3 font-mono text-[#b9c3d0] whitespace-nowrap">
                          {r.iface}.{r.method}
                        </td>
                        <td className="py-2.5 px-3 font-mono text-[#6d7785] whitespace-nowrap">
                          {r.dex}
                        </td>
                        <td className="py-2.5 px-4 text-amber-400 whitespace-nowrap">
                          {flags.length > 0 ? flags.join(' · ') : '—'}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {endpoints && (
              <div className="border-t border-[#d0d8e4]/10 px-5 py-3 flex items-center justify-between text-xs text-[#8d97a6]">
                <span className="font-mono tabular-nums">
                  Menampilkan {endpoints.total_matched === 0 ? 0 : endpoints.offset + 1}–
                  {Math.min(endpoints.offset + endpoints.limit, endpoints.total_matched)} dari{' '}
                  {endpoints.total_matched} baris
                </span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={epOffset === 0}
                    onClick={() => setEpOffset((o) => Math.max(0, o - 25))}
                    className="px-3 py-1 rounded-sm chrome-btn-secondary disabled:opacity-40"
                  >
                    Sebelumnya
                  </button>
                  <button
                    type="button"
                    disabled={epOffset + 25 >= endpoints.total_matched}
                    onClick={() => setEpOffset((o) => o + 25)}
                    className="px-3 py-1 rounded-sm chrome-btn-secondary disabled:opacity-40"
                  >
                    Berikutnya
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
