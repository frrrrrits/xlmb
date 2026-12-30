import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type FormEvent,
} from 'react';
import {
  Check,
  Copy,
  Download,
  Eye,
  EyeOff,
  FileArchive,
  FileText,
  Globe,
  History,
  Key,
  RotateCcw,
  Search,
  Trash2,
  Upload,
  Zap,
} from 'lucide-react';
import {
  apiRequest,
  formatBytes,
  formatDateTime,
  uploadCardamomArchive,
} from '../lib/api';
import type {
  CardamomExtractionResult,
  CardamomHistorySummary,
  CardamomKeyResult,
  CardamomRuntimeStatus,
} from '../types';

interface CardamomExtractorPanelProps {
  onRuntimeChanged?: () => Promise<void>;
}

const ACCEPTED_EXT_RE = /\.(xapk|apk|apks|apkmirror)$/i;
const MAX_CLIENT_BYTES = 250 * 1024 * 1024;

function maskValue(value: string | null): string {
  if (!value) return '—';
  if (value.length <= 8) return '••••••••';
  return `${value.slice(0, 4)}••••••••${value.slice(-4)}`;
}

export function CardamomExtractorPanel({ onRuntimeChanged }: CardamomExtractorPanelProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const configFileInputRef = useRef<HTMLInputElement | null>(null);
  const [inputMode, setInputMode] = useState<'upload' | 'url' | 'import'>('upload');
  const [remoteUrl, setRemoteUrl] = useState('');
  const [importContent, setImportContent] = useState('');
  const [importFileName, setImportFileName] = useState('env.json');
  const [importAutoApply, setImportAutoApply] = useState(true);
  const [importingConfig, setImportingConfig] = useState(false);
  const [abi, setAbi] = useState<'arm64-v8a' | 'armeabi-v7a'>('arm64-v8a');
  const [dragging, setDragging] = useState(false);
  const [uploadState, setUploadState] = useState<'idle' | 'uploading' | 'downloading' | 'extracting' | 'error'>('idle');
  const [uploadProgress, setUploadProgress] = useState(0);
  const [selectedFileMeta, setSelectedFileMeta] = useState<{ name: string; size: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [runtimeNotice, setRuntimeNotice] = useState<string | null>(null);
  const [applyingRuntime, setApplyingRuntime] = useState(false);

  const [result, setResult] = useState<CardamomExtractionResult | null>(null);
  const [history, setHistory] = useState<CardamomHistorySummary[]>([]);
  const [runtimeStatus, setRuntimeStatus] = useState<CardamomRuntimeStatus | null>(null);
  const [historyLoading, setHistoryLoading] = useState(true);
  const [loadingRecordId, setLoadingRecordId] = useState<string | null>(null);

  const [searchQuery, setSearchQuery] = useState('');
  const [revealAll, setRevealAll] = useState(false);
  const [revealedRows, setRevealedRows] = useState<Record<string, boolean>>({});
  const [copiedGetter, setCopiedGetter] = useState<string | null>(null);

  async function refreshHistory() {
    try {
      const [histData, rtData] = await Promise.all([
        apiRequest<{ items: CardamomHistorySummary[] }>('/api/cardamom/history'),
        apiRequest<CardamomRuntimeStatus>('/api/cardamom/runtime-status'),
      ]);
      setHistory(histData.items);
      setRuntimeStatus(rtData);
    } catch {
      // ignore initial history load error if transient
    } finally {
      setHistoryLoading(false);
    }
  }

  useEffect(() => {
    void refreshHistory();
  }, []);

  async function processFile(file: File) {
    setError(null);
    if (!ACCEPTED_EXT_RE.test(file.name)) {
      setError('Format berkas tidak didukung. Gunakan .xapk, .apk, .apks, atau .apkmirror.');
      return;
    }
    if (file.size > MAX_CLIENT_BYTES) {
      setError('Ukuran berkas melebihi batas maksimum 250 MB.');
      return;
    }

    setSelectedFileMeta({ name: file.name, size: file.size });
    setUploadState('uploading');
    setUploadProgress(0);
    setRevealedRows({});
    setRevealAll(false);

    try {
      const extracted = await uploadCardamomArchive<CardamomExtractionResult>(file, abi, (pct) => {
        setUploadProgress(pct);
        if (pct >= 100) {
          setUploadState('extracting');
        }
      });
      setResult(extracted);
      setUploadState('idle');
      await refreshHistory();
    } catch (err) {
      setUploadState('error');
      setError(err instanceof Error ? err.message : 'Gagal mengekstrak kunci dari berkas.');
    }
  }

  async function handleExtractUrl(e: FormEvent) {
    e.preventDefault();
    const cleaned = remoteUrl.trim();
    if (!cleaned) {
      setError('Masukkan URL unduhan langsung (.xapk atau .apk).');
      return;
    }
    setError(null);
    setSelectedFileMeta(null);
    setUploadState('downloading');
    setUploadProgress(0);
    setRevealedRows({});
    setRevealAll(false);

    try {
      const extracted = await apiRequest<CardamomExtractionResult>('/api/cardamom/extract-url', {
        method: 'POST',
        body: JSON.stringify({ url: cleaned, abi }),
      });
      setResult(extracted);
      setUploadState('idle');
      await refreshHistory();
    } catch (err) {
      setUploadState('error');
      setError(err instanceof Error ? err.message : 'Gagal mengunduh dan mengekstrak URL.');
    }
  }

  async function handleImportConfig(e: FormEvent) {
    e.preventDefault();
    if (!importContent.trim()) {
      setError('Tempel atau muat berkas env.json, cardamom-keys.json, atau .env terlebih dahulu.');
      return;
    }
    setError(null);
    setRuntimeNotice(null);
    setImportingConfig(true);
    setRevealedRows({});
    setRevealAll(false);

    try {
      const res = await apiRequest<
        CardamomExtractionResult & {
          applied_keys: string[];
          runtime: CardamomRuntimeStatus;
        }
      >('/api/cardamom/import-config', {
        method: 'POST',
        body: JSON.stringify({
          content: importContent,
          file_name: importFileName.trim() || 'env.json',
          apply: importAutoApply,
        }),
      });
      setResult({ id: res.id, meta: res.meta, keys: res.keys });
      setRuntimeStatus(res.runtime);
      if (res.applied_keys.length > 0) {
        const modeInfo =
          res.runtime.upstream_mode === 'live'
            ? ' Mode Live Upstream aktif.'
            : !res.runtime.live_ready
              ? ' (Isi BASE_API_URL & BASE_CIAM_URL untuk mengaktifkan Mode Live).'
              : '';
        setRuntimeNotice(
          `${res.applied_keys.length} kunci (${res.applied_keys.join(', ')}) diimpor dan langsung aktif digunakan oleh me-web.${modeInfo}`
        );
        await onRuntimeChanged?.();
      } else {
        setRuntimeNotice(
          'Konfigurasi berhasil diimpor ke riwayat. Klik "Terapkan ke me-web" jika ingin mengaktifkan kunci yang cocok.'
        );
      }
      await refreshHistory();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal mengimpor env.json / .env.');
    } finally {
      setImportingConfig(false);
    }
  }

  function handleDrop(e: DragEvent<HTMLDivElement>) {
    e.preventDefault();
    e.stopPropagation();
    setDragging(false);
    if (
      uploadState === 'uploading' ||
      uploadState === 'downloading' ||
      uploadState === 'extracting'
    ) {
      return;
    }
    const file = e.dataTransfer.files?.[0];
    if (file) {
      void processFile(file);
    }
  }

  async function handleSelectHistory(id: string) {
    setError(null);
    setLoadingRecordId(id);
    setRevealedRows({});
    setRevealAll(false);
    try {
      const record = await apiRequest<CardamomExtractionResult>(`/api/cardamom/history/${encodeURIComponent(id)}`);
      setResult(record);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal memuat entri riwayat.');
    } finally {
      setLoadingRecordId(null);
    }
  }

  async function handleDeleteHistory(id: string) {
    setError(null);
    try {
      await apiRequest<{ ok: boolean }>(`/api/cardamom/history/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      });
      setHistory((prev) => prev.filter((item) => item.id !== id));
      if (result?.id === id) {
        setResult(null);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal menghapus riwayat.');
    }
  }

  async function handleDownloadExport(format: 'json' | 'txt' | 'env') {
    if (!result) return;
    setError(null);
    try {
      const res = await fetch(
        `/api/cardamom/history/${encodeURIComponent(result.id)}/export?format=${format}`
      );
      if (!res.ok) {
        let msg = 'Gagal mengunduh hasil ekstraksi.';
        try {
          const data = (await res.json()) as { error?: string };
          if (data?.error) msg = data.error;
        } catch {
          // ignore
        }
        throw new Error(msg);
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `cardamom-keys.${format}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal mengunduh berkas ekspor.');
    }
  }

  async function handleCopyValue(getter: string, value: string | null) {
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      setCopiedGetter(getter);
      setTimeout(() => {
        setCopiedGetter((cur) => (cur === getter ? null : cur));
      }, 1500);
    } catch {
      setError('Clipboard tidak tersedia pada konteks browser saat ini.');
    }
  }

  async function handleApplyToRuntime() {
    if (!result) return;
    setError(null);
    setRuntimeNotice(null);
    setApplyingRuntime(true);
    try {
      const res = await apiRequest<{
        ok: boolean;
        applied_keys: string[];
        runtime: CardamomRuntimeStatus;
        env_matched: number;
        env_compared: number;
        keys: CardamomKeyResult[];
      }>(`/api/cardamom/history/${encodeURIComponent(result.id)}/apply`, {
        method: 'POST',
      });
      setRuntimeStatus(res.runtime);
      setResult((prev) =>
        prev
          ? {
              ...prev,
              meta: {
                ...prev.meta,
                env_matched: res.env_matched,
                env_compared: res.env_compared,
              },
              keys: res.keys,
            }
          : prev
      );
      setRuntimeNotice(
        `${res.applied_keys.length} kunci (${res.applied_keys.join(', ')}) langsung aktif digunakan oleh me-web dan disimpan terenkripsi.`
      );
      await onRuntimeChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal menerapkan kunci ke me-web.');
    } finally {
      setApplyingRuntime(false);
    }
  }

  async function handleResetRuntime() {
    setError(null);
    setRuntimeNotice(null);
    setApplyingRuntime(true);
    try {
      const res = await apiRequest<{ ok: boolean; runtime: CardamomRuntimeStatus }>(
        '/api/cardamom/runtime-reset',
        { method: 'POST' }
      );
      setRuntimeStatus(res.runtime);
      if (result) {
        const refreshed = await apiRequest<CardamomExtractionResult>(
          `/api/cardamom/history/${encodeURIComponent(result.id)}`
        );
        setResult(refreshed);
      }
      setRuntimeNotice('Konfigurasi runtime me-web dikembalikan ke default process.env.');
      await onRuntimeChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal mereset konfigurasi runtime.');
    } finally {
      setApplyingRuntime(false);
    }
  }

  async function handleToggleUpstreamMode(targetMode: 'sandbox' | 'live') {
    setError(null);
    setRuntimeNotice(null);
    setApplyingRuntime(true);
    try {
      const res = await apiRequest<{ ok: boolean; runtime: CardamomRuntimeStatus }>(
        '/api/cardamom/upstream-mode',
        {
          method: 'POST',
          body: JSON.stringify({ mode: targetMode }),
        }
      );
      setRuntimeStatus(res.runtime);
      setRuntimeNotice(
        res.runtime.upstream_mode === 'live'
          ? 'Mode Live Upstream diaktifkan. Permintaan OTP, refresh token, dan API akan diarahkan ke server upstream.'
          : 'Mode Sandbox Upstream diaktifkan.'
      );
      await onRuntimeChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal mengubah mode upstream.');
    } finally {
      setApplyingRuntime(false);
    }
  }

  const filteredKeys = useMemo(() => {
    if (!result) return [];
    const q = searchQuery.trim().toLowerCase();
    if (!q) return result.keys;
    return result.keys.filter(
      (k) =>
        k.getter.toLowerCase().includes(q) ||
        (k.env_var && k.env_var.toLowerCase().includes(q))
    );
  }, [result, searchQuery]);

  const isBusy =
    uploadState === 'uploading' ||
    uploadState === 'downloading' ||
    uploadState === 'extracting' ||
    importingConfig;

  return (
    <section
      aria-label="Alat Ekstraktor Kunci Cardamom"
      className="chrome-panel rounded-md p-6 lg:p-8 space-y-6"
    >
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 border-b border-[#d0d8e4]/10 pb-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2 text-base font-semibold text-[#f1f4f8]">
            <Key className="w-4 h-4 text-[#d8dee6] shrink-0" />
            <span>Alat Ekstraktor Cardamom</span>
          </div>
          <p className="text-xs text-[#8d97a6] leading-relaxed">
            Ekstraksi offline <span className="font-mono text-[#cfd6df]">libcardamom.so</span> (ELF64 AArch64 + AES-256-CBC) untuk memeriksa kecocokan kunci terhadap environment server aktif dan menyimpan riwayat terenkripsi.
          </p>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <label htmlFor="cardamom-abi" className="text-xs text-[#8d97a6] whitespace-nowrap">
            Target ABI
          </label>
          <select
            id="cardamom-abi"
            value={abi}
            onChange={(e) => setAbi(e.target.value as 'arm64-v8a' | 'armeabi-v7a')}
            disabled={isBusy}
            className="h-9 px-2.5 rounded-sm chrome-input text-xs font-mono"
          >
            <option value="arm64-v8a">arm64-v8a (ELF64)</option>
            <option value="armeabi-v7a">armeabi-v7a (fallback)</option>
          </select>
        </div>
      </div>

      {/* Active me-web Runtime Integration Bar */}
      <div className="chrome-sub rounded-sm px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs">
        <div className="space-y-0.5 min-w-0">
          <div className="flex items-center gap-2 font-medium text-[#e6eaf0]">
            <Zap
              className={`w-3.5 h-3.5 shrink-0 ${
                runtimeStatus?.upstream_mode === 'live'
                  ? 'text-emerald-400'
                  : runtimeStatus?.active
                    ? 'text-[#cfd6df]'
                    : 'text-[#8d97a6]'
              }`}
            />
            <span>
              {runtimeStatus?.upstream_mode === 'live'
                ? `Mode Live Upstream Aktif${runtimeStatus.source_file ? ` (${runtimeStatus.source_file})` : ''}`
                : runtimeStatus?.active
                  ? `Mode Sandbox · Kunci dari ${runtimeStatus.source_file}`
                  : 'Mode Sandbox · Kunci Default Server (.env)'}
            </span>
          </div>
          <div className="font-mono text-[11px] text-[#8d97a6] truncate">
            {runtimeStatus?.active
              ? `Terpasang: ${runtimeStatus.applied_keys.join(', ')}`
              : 'Impor env.json atau ekstrak .xapk lalu aktifkan Mode Live jika BASE_API_URL & BASE_CIAM_URL sudah terisi.'}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {runtimeStatus?.upstream_mode === 'live' ? (
            <button
              type="button"
              disabled={applyingRuntime}
              onClick={() => void handleToggleUpstreamMode('sandbox')}
              className="h-8 px-3 inline-flex items-center gap-1.5 rounded-sm chrome-btn-secondary text-xs font-medium whitespace-nowrap disabled:opacity-50"
            >
              Kembali ke Sandbox
            </button>
          ) : (
            <button
              type="button"
              disabled={applyingRuntime || !runtimeStatus?.live_ready}
              onClick={() => void handleToggleUpstreamMode('live')}
              title={
                runtimeStatus?.live_ready
                  ? 'Aktifkan Mode Live Upstream'
                  : 'Isi BASE_API_URL & BASE_CIAM_URL terlebih dahulu (via env.json atau .env)'
              }
              className="h-8 px-3 inline-flex items-center gap-1.5 rounded-sm chrome-btn-primary text-xs font-semibold whitespace-nowrap disabled:opacity-45"
            >
              <Zap className="w-3.5 h-3.5" />
              Aktifkan Mode Live
            </button>
          )}

          {runtimeStatus?.active && (
            <button
              type="button"
              disabled={applyingRuntime}
              onClick={() => void handleResetRuntime()}
              className="h-8 px-3 inline-flex items-center gap-1.5 rounded-sm chrome-btn-secondary text-xs font-medium whitespace-nowrap disabled:opacity-50"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              Reset ke .env
            </button>
          )}
        </div>
      </div>

      {runtimeNotice && (
        <div className="rounded-sm border border-emerald-400/30 bg-emerald-500/10 px-3.5 py-2.5 text-xs text-emerald-200 leading-relaxed">
          {runtimeNotice}
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Input Mode Switch + Drop Zone / Direct URL + History List */}
        <div className="lg:col-span-5 space-y-4">
          <div className="grid grid-cols-3 gap-1 chrome-sub rounded-sm p-1">
            <button
              type="button"
              disabled={isBusy}
              onClick={() => {
                setInputMode('upload');
                setError(null);
              }}
              className={`h-8 rounded-sm text-xs font-medium inline-flex items-center justify-center gap-1.5 transition-colors whitespace-nowrap px-2 ${
                inputMode === 'upload'
                  ? 'chrome-btn-primary font-semibold'
                  : 'text-[#8d97a6] hover:text-[#e6eaf0]'
              }`}
            >
              <Upload className="w-3.5 h-3.5 shrink-0" />
              <span>Upload</span>
            </button>
            <button
              type="button"
              disabled={isBusy}
              onClick={() => {
                setInputMode('url');
                setError(null);
              }}
              className={`h-8 rounded-sm text-xs font-medium inline-flex items-center justify-center gap-1.5 transition-colors whitespace-nowrap px-2 ${
                inputMode === 'url'
                  ? 'chrome-btn-primary font-semibold'
                  : 'text-[#8d97a6] hover:text-[#e6eaf0]'
              }`}
            >
              <Globe className="w-3.5 h-3.5 shrink-0" />
              <span>URL</span>
            </button>
            <button
              type="button"
              disabled={isBusy}
              onClick={() => {
                setInputMode('import');
                setError(null);
              }}
              className={`h-8 rounded-sm text-xs font-medium inline-flex items-center justify-center gap-1.5 transition-colors whitespace-nowrap px-2 ${
                inputMode === 'import'
                  ? 'chrome-btn-primary font-semibold'
                  : 'text-[#8d97a6] hover:text-[#e6eaf0]'
              }`}
            >
              <FileText className="w-3.5 h-3.5 shrink-0" />
              <span>env.json / .env</span>
            </button>
          </div>

          {inputMode === 'upload' ? (
            <div
              onDragOver={(e) => {
                e.preventDefault();
                e.stopPropagation();
                if (!isBusy) setDragging(true);
              }}
              onDragLeave={(e) => {
                e.preventDefault();
                e.stopPropagation();
                setDragging(false);
              }}
              onDrop={handleDrop}
              onClick={() => {
                if (!isBusy) fileInputRef.current?.click();
              }}
              role="button"
              tabIndex={0}
              onKeyDown={(e) => {
                if ((e.key === 'Enter' || e.key === ' ') && !isBusy) {
                  e.preventDefault();
                  fileInputRef.current?.click();
                }
              }}
              className={`chrome-sub rounded-md p-5 text-center cursor-pointer transition-colors border ${
                dragging
                  ? 'border-[#d8dee6] bg-[#d8dee6]/10'
                  : 'border-dashed border-[#d0d8e4]/25 hover:border-[#d0d8e4]/45'
              } ${isBusy ? 'opacity-65 cursor-wait' : ''}`}
            >
              <input
                ref={fileInputRef}
                type="file"
                accept=".xapk,.apk,.apks,.apkmirror"
                className="hidden"
                disabled={isBusy}
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) void processFile(f);
                  e.target.value = '';
                }}
              />

              <div className="mx-auto w-9 h-9 rounded-sm border border-[#d0d8e4]/15 bg-[#151920] flex items-center justify-center mb-3">
                <Upload className="w-4 h-4 text-[#d8dee6]" />
              </div>

              <div className="text-sm font-medium text-[#eef1f5]">
                {dragging
                  ? 'Lepaskan berkas untuk mulai ekstraksi'
                  : 'Tarik & lepas berkas di sini, atau klik untuk memilih'}
              </div>
              <p className="mt-1 text-xs text-[#8d97a6] font-mono">
                .xapk · .apk · .apks · .apkmirror (maks 250 MB)
              </p>

              {selectedFileMeta && (
                <div className="mt-3 pt-3 border-t border-[#d0d8e4]/10 flex items-center justify-between text-xs font-mono text-[#cfd6df] gap-2">
                  <span className="truncate">{selectedFileMeta.name}</span>
                  <span className="tabular-nums text-[#8d97a6] shrink-0">
                    {formatBytes(selectedFileMeta.size)}
                  </span>
                </div>
              )}

              {isBusy && (
                <div className="mt-3 space-y-1.5 text-left">
                  <div className="flex items-center justify-between text-xs font-mono text-[#cfd6df]">
                    <span>
                      {uploadState === 'uploading'
                        ? 'Mengunggah ke server...'
                        : 'Mendekode ELF64 & dekripsi AES-256-CBC...'}
                    </span>
                    <span className="tabular-nums">{uploadProgress}%</span>
                  </div>
                  <div className="h-1.5 w-full rounded-sm bg-[#0a0c10] overflow-hidden border border-[#d0d8e4]/12">
                    <div
                      className="h-full bg-[#d8dee6] transition-all duration-150"
                      style={{ width: `${uploadState === 'extracting' ? 100 : uploadProgress}%` }}
                    />
                  </div>
                </div>
              )}
            </div>
          ) : inputMode === 'url' ? (
            <form onSubmit={handleExtractUrl} className="chrome-sub rounded-md p-5 space-y-3.5">
              <div>
                <label htmlFor="cardamom-url" className="block text-xs font-medium text-[#c5ced9] mb-1.5">
                  Tautan Langsung (.xapk / .apk)
                </label>
                <div className="relative">
                  <Globe className="w-4 h-4 text-[#6d7785] absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    id="cardamom-url"
                    type="url"
                    required
                    disabled={isBusy}
                    value={remoteUrl}
                    onChange={(e) => setRemoteUrl(e.target.value)}
                    placeholder="https://cdn.contoh.com/myXL_9.6.0.xapk"
                    className="w-full h-10 pl-9 pr-3 rounded-sm chrome-input text-xs font-mono placeholder:text-[#525b68]"
                  />
                </div>
                <p className="mt-1.5 text-[11px] text-[#8d97a6] leading-relaxed">
                  Server mengunduh langsung paket dari URL tanpa perlu upload dari perangkat Anda (maks 250 MB).
                </p>
              </div>

              <button
                type="submit"
                disabled={isBusy || !remoteUrl.trim()}
                className="w-full h-10 inline-flex items-center justify-center gap-2 px-4 rounded-sm chrome-btn-primary text-xs font-semibold disabled:opacity-50 transition-colors"
              >
                <Download className="w-3.5 h-3.5" />
                {uploadState === 'downloading'
                  ? 'Mengunduh & Mengekstrak...'
                  : 'Unduh & Ekstrak Langsung'}
              </button>
            </form>
          ) : (
            <form onSubmit={handleImportConfig} className="chrome-sub rounded-md p-5 space-y-3">
              <input
                ref={configFileInputRef}
                type="file"
                accept=".json,.env,.txt,application/json,text/plain"
                className="hidden"
                disabled={isBusy}
                onChange={async (e) => {
                  const file = e.target.files?.[0];
                  if (file) {
                    const text = await file.text();
                    setImportFileName(file.name);
                    setImportContent(text);
                    setError(null);
                  }
                  e.target.value = '';
                }}
              />

              <div className="flex items-center justify-between gap-2">
                <label htmlFor="cardamom-import-text" className="text-xs font-medium text-[#c5ced9]">
                  Isi <span className="font-mono">env.json</span>, <span className="font-mono">cardamom-keys.json</span>, atau <span className="font-mono">.env</span>
                </label>
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => configFileInputRef.current?.click()}
                  className="h-7 px-2.5 inline-flex items-center gap-1.5 rounded-sm chrome-btn-secondary text-[11px] font-medium whitespace-nowrap disabled:opacity-50"
                >
                  <Upload className="w-3 h-3" />
                  Pilih File
                </button>
              </div>

              <textarea
                id="cardamom-import-text"
                rows={6}
                disabled={isBusy}
                value={importContent}
                onChange={(e) => setImportContent(e.target.value)}
                placeholder={'{\n  "API_KEY": "...",\n  "BASE_API_URL": "https://...",\n  "BASE_CIAM_URL": "https://...",\n  "BASIC_AUTH": "...",\n  "AX_FP_KEY": "..."\n}'}
                className="w-full p-2.5 rounded-sm chrome-input text-xs font-mono leading-relaxed placeholder:text-[#525b68]"
              />

              <label className="flex items-center gap-2 text-xs text-[#cfd6df] cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={importAutoApply}
                  onChange={(e) => setImportAutoApply(e.target.checked)}
                  disabled={isBusy}
                  className="rounded-sm border-[#d0d8e4]/30 bg-[#0d1015] accent-[#d8dee6]"
                />
                <span>Langsung terapkan ke me-web setelah impor</span>
              </label>

              <button
                type="submit"
                disabled={isBusy || !importContent.trim()}
                className="w-full h-10 inline-flex items-center justify-center gap-2 px-4 rounded-sm chrome-btn-primary text-xs font-semibold disabled:opacity-50 transition-colors"
              >
                <Zap className="w-3.5 h-3.5" />
                {importingConfig ? 'Mengimpor Konfigurasi...' : 'Impor Konfigurasi'}
              </button>
            </form>
          )}

          {error && (
            <div className="rounded-md border border-rose-400/30 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-200 leading-relaxed">
              {error}
            </div>
          )}

          {/* Encrypted SQLite History */}
          <div className="chrome-sub rounded-md p-4 space-y-3">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 text-xs font-semibold text-[#e6eaf0] uppercase tracking-wider">
                <History className="w-3.5 h-3.5 text-[#98a2b0]" />
                <span>Riwayat Tersimpan (AES-256-GCM)</span>
              </div>
              <span className="text-xs font-mono text-[#8d97a6] tabular-nums">
                {history.length} entri
              </span>
            </div>

            {historyLoading ? (
              <div className="space-y-2">
                <div className="h-10 rounded-sm bg-[#151920]/70 animate-pulse" />
                <div className="h-10 rounded-sm bg-[#151920]/70 animate-pulse" />
              </div>
            ) : history.length === 0 ? (
              <div className="py-4 text-center text-xs text-[#8d97a6]">
                Belum ada ekstraksi tersimpan. Unggah berkas untuk menyimpan riwayat terenkripsi otomatis.
              </div>
            ) : (
              <div className="divide-y divide-[#d0d8e4]/10 max-h-64 overflow-y-auto pr-1">
                {history.map((item) => {
                  const isActive = result?.id === item.id;
                  return (
                    <div
                      key={item.id}
                      className={`py-2.5 flex items-center justify-between gap-2 text-xs ${
                        isActive ? 'text-[#f4f6f9]' : 'text-[#c5ced9]'
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => void handleSelectHistory(item.id)}
                        disabled={loadingRecordId === item.id}
                        className="flex-1 text-left min-w-0 hover:text-white transition-colors"
                      >
                        <div className="flex items-center gap-1.5 font-medium truncate">
                          <FileArchive className="w-3.5 h-3.5 text-[#8d97a6] shrink-0" />
                          <span className="truncate">{item.file_name}</span>
                        </div>
                        <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[11px] font-mono text-[#8d97a6] tabular-nums">
                          <span>
                            {item.decrypted_count}/{item.getters_found} kunci
                          </span>
                          <span aria-hidden="true">·</span>
                          <span className={item.env_matched_count > 0 ? 'text-emerald-400' : 'text-[#8d97a6]'}>
                            {item.env_matched_count}/{item.env_compared_count} env cocok
                          </span>
                          <span aria-hidden="true">·</span>
                          <span>{formatDateTime(item.extracted_at)}</span>
                        </div>
                      </button>

                      <button
                        type="button"
                        onClick={() => void handleDeleteHistory(item.id)}
                        title="Hapus riwayat"
                        aria-label={`Hapus riwayat ${item.file_name}`}
                        className="p-1.5 rounded-sm text-[#8d97a6] hover:text-rose-300 hover:bg-rose-500/10 transition-colors shrink-0"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        {/* Result Table & Export Panel */}
        <div className="lg:col-span-7 space-y-4">
          {!result ? (
            <div className="chrome-sub rounded-md p-8 text-center space-y-2 border border-[#d0d8e4]/10">
              <div className="text-sm font-medium text-[#e6eaf0]">
                Hasil Ekstraksi & Validasi Environment
              </div>
              <p className="text-xs text-[#8d97a6] max-w-md mx-auto leading-relaxed">
                Unggah paket <span className="font-mono text-[#cfd6df]">.xapk</span> atau <span className="font-mono text-[#cfd6df]">.apk</span> di sebelah kiri, atau pilih entri dari riwayat SQLite untuk meninjau daftar kunci, status kecocokan <span className="font-mono text-[#cfd6df]">process.env</span>, dan mengunduh format JSON / TXT / .ENV.
              </p>
            </div>
          ) : (
            <div className="space-y-4">
              {/* Summary Strip */}
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                <div className="chrome-sub rounded-sm p-3">
                  <div className="text-[11px] text-[#8d97a6]">Getter Terbuka</div>
                  <div className="mt-1 text-sm font-mono font-semibold text-[#f1f4f8] tabular-nums">
                    {result.meta.decrypted} / {result.meta.getters_found}
                  </div>
                </div>
                <div className="chrome-sub rounded-sm p-3">
                  <div className="text-[11px] text-[#8d97a6]">Kecocokan Env</div>
                  <div
                    className={`mt-1 text-sm font-mono font-semibold tabular-nums ${
                      result.meta.env_matched > 0 ? 'text-emerald-400' : 'text-amber-400'
                    }`}
                  >
                    {result.meta.env_matched} / {result.meta.env_compared} cocok
                  </div>
                </div>
                <div className="chrome-sub rounded-sm p-3">
                  <div className="text-[11px] text-[#8d97a6]">Varian IV</div>
                  <div className="mt-1 text-xs font-mono text-[#e6eaf0] truncate" title={result.meta.iv_variant}>
                    {result.meta.iv_variant}
                  </div>
                </div>
                <div className="chrome-sub rounded-sm p-3">
                  <div className="text-[11px] text-[#8d97a6]">Ukuran .so</div>
                  <div className="mt-1 text-sm font-mono text-[#e6eaf0] tabular-nums">
                    {formatBytes(result.meta.so_size)}
                  </div>
                </div>
              </div>

              {/* Technical Metadata */}
              <div className="chrome-sub rounded-sm p-3 text-xs font-mono text-[#8d97a6] space-y-1">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="truncate">
                    .so: <span className="text-[#cfd6df]">{result.meta.so_path}</span> ({result.meta.source_apk})
                  </span>
                  <span className="tabular-nums">sha256: {result.meta.so_sha256.slice(0, 16)}…</span>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="truncate" title={result.meta.cert_subject}>
                    cert: <span className="text-[#cfd6df]">{result.meta.cert_subject}</span>
                  </span>
                  <span className="tabular-nums">sha256: {result.meta.cert_sha256.slice(0, 16)}…</span>
                </div>
              </div>

              {/* Filter + Reveal + Export Actions */}
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="relative flex-1 min-w-0">
                  <Search className="w-3.5 h-3.5 text-[#6d7785] absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="Filter getter atau nama variabel env..."
                    className="w-full h-9 pl-8 pr-3 rounded-sm chrome-input text-xs font-mono placeholder:text-[#525b68]"
                  />
                </div>

                <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    disabled={applyingRuntime}
                    onClick={() => void handleApplyToRuntime()}
                    className="h-9 px-3 inline-flex items-center gap-1.5 rounded-sm chrome-btn-primary text-xs font-semibold whitespace-nowrap disabled:opacity-50"
                  >
                    <Zap className="w-3.5 h-3.5" />
                    {applyingRuntime
                      ? 'Menerapkan...'
                      : runtimeStatus?.source_extraction_id === result.id
                        ? 'Aktif di me-web'
                        : 'Terapkan ke me-web'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setRevealAll((v) => !v)}
                    className="h-9 px-2.5 inline-flex items-center gap-1.5 rounded-sm chrome-btn-secondary text-xs font-medium whitespace-nowrap"
                  >
                    {revealAll ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                    {revealAll ? 'Samarkan' : 'Tampilkan'}
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleDownloadExport('json')}
                    className="h-9 px-2.5 inline-flex items-center gap-1 rounded-sm chrome-btn-secondary text-xs font-mono whitespace-nowrap"
                  >
                    <Download className="w-3 h-3" />
                    JSON
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleDownloadExport('txt')}
                    className="h-9 px-2.5 inline-flex items-center gap-1 rounded-sm chrome-btn-secondary text-xs font-mono whitespace-nowrap"
                  >
                    <Download className="w-3 h-3" />
                    TXT
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleDownloadExport('env')}
                    className="h-9 px-2.5 inline-flex items-center gap-1 rounded-sm chrome-btn-secondary text-xs font-mono whitespace-nowrap"
                  >
                    <Download className="w-3 h-3" />
                    .ENV
                  </button>
                </div>
              </div>

              {/* High-Density Key Table */}
              <div className="chrome-sub rounded-sm overflow-hidden">
                <div className="max-h-96 overflow-auto">
                  <table className="w-full text-left border-collapse text-xs">
                    <thead className="sticky top-0 bg-[#11141a] border-b border-[#d0d8e4]/12 text-[#8d97a6]">
                      <tr>
                        <th className="py-2.5 px-3 font-medium">Getter JNI</th>
                        <th className="py-2.5 px-3 font-medium">Nilai</th>
                        <th className="py-2.5 px-3 font-medium">Status Env</th>
                        <th className="py-2.5 px-3 font-medium text-right">Aksi</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#d0d8e4]/8 font-mono">
                      {filteredKeys.length === 0 ? (
                        <tr>
                          <td colSpan={4} className="py-6 px-3 text-center font-sans text-[#8d97a6]">
                            Tidak ada getter yang cocok dengan filter pencarian.
                          </td>
                        </tr>
                      ) : (
                        filteredKeys.map((item) => {
                          const isShown = revealAll || Boolean(revealedRows[item.getter]);
                          return (
                            <tr key={item.getter} className="h-10 hover:bg-[#d8dee6]/[0.03]">
                              <td className="py-2 px-3 text-[#e6eaf0] whitespace-nowrap">
                                {item.getter}
                              </td>
                              <td className="py-2 px-3 text-[#cfd6df] max-w-[220px] truncate tabular-nums">
                                {item.value
                                  ? isShown
                                    ? item.value
                                    : maskValue(item.value)
                                  : '(gagal)'}
                              </td>
                              <td className="py-2 px-3 whitespace-nowrap">
                                {item.env_match === true ? (
                                  <span className="text-emerald-400">
                                    Cocok · {item.env_var}
                                  </span>
                                ) : item.env_match === false ? (
                                  <span className="text-amber-400">
                                    Berbeda{item.env_var ? ` · ${item.env_var}` : ''}
                                  </span>
                                ) : item.env_var ? (
                                  <span className="text-[#8d97a6]">
                                    Env kosong · {item.env_var}
                                  </span>
                                ) : (
                                  <span className="text-[#6d7785]">—</span>
                                )}
                              </td>
                              <td className="py-2 px-3 text-right whitespace-nowrap">
                                <div className="inline-flex items-center gap-1">
                                  {item.value && (
                                    <>
                                      <button
                                        type="button"
                                        onClick={() =>
                                          setRevealedRows((prev) => ({
                                            ...prev,
                                            [item.getter]: !prev[item.getter],
                                          }))
                                        }
                                        title={isShown ? 'Samarkan nilai' : 'Lihat nilai'}
                                        className="p-1 rounded-sm text-[#8d97a6] hover:text-white hover:bg-[#d8dee6]/10"
                                      >
                                        {isShown ? (
                                          <EyeOff className="w-3.5 h-3.5" />
                                        ) : (
                                          <Eye className="w-3.5 h-3.5" />
                                        )}
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => void handleCopyValue(item.getter, item.value)}
                                        title="Salin nilai"
                                        className="p-1 rounded-sm text-[#8d97a6] hover:text-white hover:bg-[#d8dee6]/10"
                                      >
                                        {copiedGetter === item.getter ? (
                                          <Check className="w-3.5 h-3.5 text-emerald-400" />
                                        ) : (
                                          <Copy className="w-3.5 h-3.5" />
                                        )}
                                      </button>
                                    </>
                                  )}
                                </div>
                              </td>
                            </tr>
                          );
                        })
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
