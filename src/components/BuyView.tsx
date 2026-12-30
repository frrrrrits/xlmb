import { useEffect, useState } from 'react';
import { CheckCircle2, Repeat, Search, ShieldCheck } from 'lucide-react';
import { apiRequest, formatRupiah } from '../lib/api';
import type {
  AccountProfile,
  PurchaseQuote,
  PurchaseRecord,
  StoreFamily,
  StoreOption,
  StoreSegment,
} from '../types';

interface BuyViewProps {
  profile: AccountProfile | null;
  onPurchased: () => Promise<void>;
  onOpenHistory: () => void;
}

export function BuyView({ profile, onPurchased, onOpenHistory }: BuyViewProps) {
  const [segments, setSegments] = useState<StoreSegment[]>([]);
  const [activeSegment, setActiveSegment] = useState('ALL');
  const [query, setQuery] = useState('');
  const [families, setFamilies] = useState<StoreFamily[]>([]);
  const [loadingStore, setLoadingStore] = useState(true);

  const [selectedOption, setSelectedOption] = useState<StoreOption | null>(null);
  const [useDecoy, setUseDecoy] = useState(true);
  const [decoyVariant, setDecoyVariant] = useState<'v1' | 'v2'>('v1');
  const [simulateMismatch, setSimulateMismatch] = useState(false);

  const [quote, setQuote] = useState<PurchaseQuote | null>(null);
  const [quoteLoading, setQuoteLoading] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [commitResult, setCommitResult] = useState<{
    idempotent_replay: boolean;
    purchase: PurchaseRecord;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    apiRequest<{ segments: StoreSegment[] }>('/api/store/segments')
      .then((res) => setSegments(res.segments))
      .catch(() => {});
  }, []);

  useEffect(() => {
    let cancelled = false;
    setLoadingStore(true);
    const params = new URLSearchParams();
    params.set('segment', activeSegment);
    if (query.trim()) params.set('q', query.trim());
    apiRequest<{ families: StoreFamily[] }>(`/api/store/families?${params.toString()}`)
      .then((res) => {
        if (!cancelled) {
          setFamilies(res.families);
          if (!selectedOption && res.families[0]?.options[0]) {
            setSelectedOption(res.families[0].options[0]);
          }
        }
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Gagal memuat katalog.');
      })
      .finally(() => {
        if (!cancelled) setLoadingStore(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeSegment, query]);

  useEffect(() => {
    if (!selectedOption) {
      setQuote(null);
      return;
    }
    let cancelled = false;
    setQuoteLoading(true);
    setCommitResult(null);
    setError(null);

    apiRequest<PurchaseQuote>('/api/purchase/quote', {
      method: 'POST',
      body: JSON.stringify({
        option: selectedOption.option_code,
        use_decoy: useDecoy,
        decoy_variant: decoyVariant,
        simulate_amount_mismatch: simulateMismatch,
      }),
    })
      .then((q) => {
        if (!cancelled) setQuote(q);
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Gagal menghitung quote.');
      })
      .finally(() => {
        if (!cancelled) setQuoteLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [selectedOption, useDecoy, decoyVariant, simulateMismatch]);

  async function handleCommit(isReplayTest = false) {
    if (!quote) return;
    setCommitting(true);
    setError(null);
    try {
      const res = await apiRequest<{
        idempotent_replay: boolean;
        purchase: PurchaseRecord;
      }>('/api/purchase/commit', {
        method: 'POST',
        body: JSON.stringify({ quote_id: quote.quote_id }),
      });
      setCommitResult(res);
      if (!isReplayTest && !res.idempotent_replay) {
        await onPurchased();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Transaksi gagal diproses.');
    } finally {
      setCommitting(false);
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-[#f4f6f9]">Beli Paket</h1>
          <p className="mt-1 text-sm text-[#8d97a6]">
            Pilih paket, verifikasi quote target + decoy, lalu commit dengan kunci idempoten.
          </p>
        </div>
        <div className="text-sm text-[#8d97a6] font-mono tabular-nums">
          Saldo tersedia:{' '}
          <span className="font-semibold text-[#eef1f5]">
            {profile ? formatRupiah(profile.balance) : '—'}
          </span>
        </div>
      </div>

      {/* Filter toolbar */}
      <div className="flex flex-col md:flex-row gap-3 items-stretch md:items-center justify-between">
        <div className="flex items-center gap-1 p-1 chrome-sub rounded-md overflow-x-auto">
          {segments.map((seg) => (
            <button
              key={seg.segment_code}
              type="button"
              onClick={() => setActiveSegment(seg.segment_code)}
              className={`px-3 py-1.5 text-xs font-medium rounded-sm transition-colors whitespace-nowrap shrink-0 ${
                activeSegment === seg.segment_code
                  ? 'bg-[#2a303b] text-[#f1f4f8] border border-[#d0d8e4]/20'
                  : 'text-[#8d97a6] border border-transparent hover:text-[#e6eaf0]'
              }`}
            >
              {seg.name}
            </button>
          ))}
        </div>

        <div className="relative md:w-72">
          <Search className="w-4 h-4 text-[#6d7785] absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Cari family atau kode opsi..."
            className="w-full h-9 pl-9 pr-3 rounded-md chrome-input text-sm placeholder:text-[#6d7785]"
          />
        </div>
      </div>

      {/* Split catalog + quote confirmation */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        <div className="lg:col-span-7 space-y-5">
          {loadingStore ? (
            <div className="space-y-4 animate-pulse">
              <div className="h-36 rounded-md chrome-panel" />
              <div className="h-36 rounded-md chrome-panel" />
            </div>
          ) : families.length === 0 ? (
            <div className="chrome-panel rounded-md p-10 text-center text-sm text-[#6d7785]">
              Tidak ada paket yang cocok dengan pencarian Anda.
            </div>
          ) : (
            families.map((fam) => (
              <section key={fam.family_code} className="chrome-panel rounded-md overflow-hidden">
                <div className="px-5 py-4 border-b border-[#d0d8e4]/10 bg-[#11141a]/80">
                  <div className="flex items-baseline justify-between gap-4">
                    <h2 className="text-base font-semibold text-[#eef1f5]">{fam.name}</h2>
                    <span className="text-xs font-mono text-[#6d7785]">{fam.family_code}</span>
                  </div>
                  <p className="mt-1 text-xs text-[#8d97a6]">{fam.tagline}</p>
                </div>

                <div className="divide-y divide-[#d0d8e4]/8">
                  {fam.options.map((opt) => {
                    const selected = selectedOption?.option_code === opt.option_code;
                    return (
                      <button
                        key={opt.option_code}
                        type="button"
                        onClick={() => setSelectedOption(opt)}
                        className={`w-full px-5 py-4 text-left flex items-center justify-between gap-4 transition-colors ${
                          selected ? 'bg-[#d8dee6]/10' : 'hover:bg-[#d8dee6]/4'
                        }`}
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-2 text-sm font-medium text-[#e6eaf0]">
                            <span>{opt.name}</span>
                            <span aria-hidden="true" className="text-[#525b68]">·</span>
                            <span className="text-xs font-normal text-[#8d97a6]">{opt.variant}</span>
                          </div>
                          <div className="mt-1 text-xs text-[#6d7785] flex flex-wrap items-center gap-x-2">
                            <span>{opt.quota_label}</span>
                            <span aria-hidden="true">·</span>
                            <span>{opt.validity_days} hari</span>
                            <span aria-hidden="true">·</span>
                            <span className="font-mono text-[#98a2b0]">{opt.option_code}</span>
                          </div>
                        </div>
                        <div className="text-right shrink-0">
                          <div className="text-sm font-semibold font-mono tabular-nums text-[#f1f4f8]">
                            {formatRupiah(opt.price)}
                          </div>
                          <div className={`text-xs font-medium mt-0.5 ${selected ? 'text-[#f1f4f8]' : 'text-[#6d7785]'}`}>
                            {selected ? 'Terpilih' : 'Pilih'}
                          </div>
                        </div>
                      </button>
                    );
                  })}
                </div>
              </section>
            ))
          )}
        </div>

        <aside className="lg:col-span-5 chrome-panel rounded-md p-6 space-y-5 lg:sticky lg:top-20">
          <div className="flex items-center justify-between border-b border-[#d0d8e4]/10 pb-3.5">
            <h2 className="text-base font-semibold text-[#f1f4f8]">Konfirmasi Pembelian</h2>
            {quote && (
              <span className="text-xs font-mono text-[#b9c3d0]">{quote.quote_id}</span>
            )}
          </div>

          <div className="space-y-3 text-sm">
            <label className="flex items-center justify-between gap-3 cursor-pointer">
              <div>
                <div className="font-medium text-[#e6eaf0]">Sertakan Decoy (Default Aktif)</div>
                <div className="text-xs text-[#8d97a6]">
                  Mengirim paket target + item decoy dalam satu settlement.
                </div>
              </div>
              <input
                type="checkbox"
                checked={useDecoy}
                onChange={(e) => setUseDecoy(e.target.checked)}
                className="w-4 h-4 accent-[#d8dee6] rounded-sm"
              />
            </label>

            {useDecoy && (
              <div className="flex items-center justify-between gap-2 pt-1">
                <span className="text-xs text-[#8d97a6]">Varian token confirmation</span>
                <div className="flex items-center gap-1 p-0.5 chrome-sub rounded-sm">
                  {(['v1', 'v2'] as const).map((v) => (
                    <button
                      key={v}
                      type="button"
                      onClick={() => setDecoyVariant(v)}
                      className={`px-2.5 py-1 text-xs font-mono rounded-sm transition-colors ${
                        decoyVariant === v
                          ? 'bg-[#2a303b] text-[#f1f4f8] border border-[#d0d8e4]/20 font-medium'
                          : 'text-[#8d97a6] border border-transparent hover:text-[#dce2ea]'
                      }`}
                    >
                      {v} (idx {v === 'v1' ? 0 : 1})
                    </button>
                  ))}
                </div>
              </div>
            )}

            <label className="flex items-center justify-between gap-3 pt-2 cursor-pointer border-t border-[#d0d8e4]/10">
              <div>
                <div className="text-xs font-medium text-[#c5ced9]">
                  Simulasikan retry Bizz-err.Amount.Total
                </div>
                <div className="text-xs text-[#6d7785]">
                  Menguji kirim ulang otomatis sekali dengan nominal dari server.
                </div>
              </div>
              <input
                type="checkbox"
                checked={simulateMismatch}
                onChange={(e) => setSimulateMismatch(e.target.checked)}
                className="w-4 h-4 accent-amber-400 rounded-sm"
              />
            </label>
          </div>

          {quoteLoading ? (
            <div className="py-8 text-center text-sm text-[#6d7785]">Menghitung quote...</div>
          ) : quote ? (
            <div className="border-t border-[#d0d8e4]/10 pt-4 space-y-2.5 text-sm">
              <div className="flex items-center justify-between gap-3">
                <span className="text-[#8d97a6] truncate">Target: {quote.target.name}</span>
                <span className="font-mono tabular-nums text-[#e6eaf0] shrink-0">
                  {formatRupiah(quote.target.price)}
                </span>
              </div>

              <div className="flex items-center justify-between gap-3">
                <span className="text-[#8d97a6] truncate">
                  {quote.decoy.enabled
                    ? `Decoy (${quote.decoy.variant}): ${quote.decoy.name}`
                    : 'Decoy dinonaktifkan'}
                </span>
                <span className="font-mono tabular-nums text-[#e6eaf0] shrink-0">
                  {formatRupiah(quote.decoy.price)}
                </span>
              </div>

              <div className="flex items-center justify-between border-t border-[#d0d8e4]/10 pt-2.5 text-base font-semibold text-[#f4f6f9]">
                <span>Total Quote</span>
                <span className="font-mono tabular-nums text-[#f4f6f9]">
                  {formatRupiah(quote.total)}
                </span>
              </div>

              <div className="flex items-center justify-between text-xs text-[#6d7785] font-mono tabular-nums">
                <span>Saldo sebelum → sesudah</span>
                <span>
                  {formatRupiah(quote.balance_before)} → {formatRupiah(quote.balance_after_estimate)}
                </span>
              </div>

              {!quote.sufficient_balance && (
                <div className="rounded-md border border-amber-400/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
                  Saldo saat ini lebih kecil dari total quote.
                </div>
              )}
            </div>
          ) : (
            <div className="py-6 text-sm text-[#6d7785] text-center">
              Pilih salah satu paket di sebelah kiri untuk membuat quote.
            </div>
          )}

          {error && (
            <div className="rounded-md border border-rose-400/30 bg-rose-500/10 px-3.5 py-2.5 text-sm text-rose-200">
              {error}
            </div>
          )}

          <div className="space-y-2.5 pt-1">
            <button
              type="button"
              disabled={!quote || committing || quoteLoading || (!quote.sufficient_balance && !commitResult)}
              onClick={() => handleCommit(Boolean(commitResult))}
              className="w-full h-11 inline-flex items-center justify-center gap-2 rounded-md chrome-btn-primary text-sm font-semibold disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
            >
              <ShieldCheck className="w-4 h-4" />
              {committing
                ? 'Memproses settlement...'
                : commitResult
                ? 'Uji Retry Idempoten (quote_id sama)'
                : 'Konfirmasi & Beli'}
            </button>

            {commitResult && (
              <div className="rounded-md border border-emerald-400/30 bg-emerald-500/10 p-4 space-y-2 text-xs">
                <div className="flex items-center gap-2 font-semibold text-emerald-300">
                  {commitResult.idempotent_replay ? (
                    <>
                      <Repeat className="w-4 h-4" />
                      <span>Replay Idempoten: Tidak Ada Pembelian Ganda</span>
                    </>
                  ) : (
                    <>
                      <CheckCircle2 className="w-4 h-4" />
                      <span>Transaksi Tercatat</span>
                    </>
                  )}
                </div>
                <div className="font-mono tabular-nums text-emerald-200/90 space-y-1">
                  <div>
                    amount_sent: {formatRupiah(commitResult.purchase.amount_sent)} · server_amount:{' '}
                    {formatRupiah(commitResult.purchase.server_amount)}
                  </div>
                  <div>
                    saldo: {formatRupiah(commitResult.purchase.balance_before)} →{' '}
                    {formatRupiah(commitResult.purchase.balance_after)}
                  </div>
                  {commitResult.purchase.retried_with_server_amount && (
                    <div className="text-amber-300">
                      Retry sekali otomatis dari Bizz-err.Amount.Total.
                    </div>
                  )}
                </div>
                <button
                  type="button"
                  onClick={onOpenHistory}
                  className="text-emerald-300 font-medium underline underline-offset-2"
                >
                  Lihat detail mentah di Riwayat
                </button>
              </div>
            )}
          </div>
        </aside>
      </div>
    </div>
  );
}
