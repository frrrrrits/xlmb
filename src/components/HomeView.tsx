import { useState } from 'react';
import { ArrowRight, Eye, EyeOff, RefreshCw } from 'lucide-react';
import { formatMbToGb, formatRupiah } from '../lib/api';
import type { AccountProfile, ActivePackage, NavTab } from '../types';

interface HomeViewProps {
  profile: AccountProfile | null;
  packages: ActivePackage[];
  loading: boolean;
  onRefresh: () => Promise<void>;
  onNavigate: (tab: NavTab) => void;
  onOpenSentry: () => void;
}

export function HomeView({
  profile,
  packages,
  loading,
  onRefresh,
  onNavigate,
  onOpenSentry,
}: HomeViewProps) {
  const [revealNumber, setRevealNumber] = useState(false);

  const allBenefits = packages.flatMap((p) =>
    p.benefits.map((b) => ({
      ...b,
      packageName: p.name,
      autoRenew: p.auto_renew,
    }))
  );

  const dataBenefits = allBenefits.filter((b) => b.category !== 'Voice');
  const totalRemainingMb = dataBenefits.reduce((sum, b) => sum + b.remaining_mb, 0);
  const totalQuotaMb = dataBenefits.reduce((sum, b) => sum + b.total_mb, 0);

  if (loading && !profile) {
    return (
      <div className="space-y-6 animate-pulse">
        <div className="h-28 rounded-md chrome-panel" />
        <div className="h-64 rounded-md chrome-panel" />
      </div>
    );
  }

  return (
    <div className="space-y-8">
      {/* Header row */}
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <div className="flex items-center gap-2 text-xs text-[#8d97a6]">
            <span>{profile?.subscription_type ?? 'PREPAID'}</span>
            <span aria-hidden="true">·</span>
            <span className="text-[#dce2ea]">
              {profile?.upstream_mode === 'sandbox' ? 'Sandbox' : 'Live'}
            </span>
          </div>
          <div className="mt-1 flex items-center gap-2.5">
            <h1 className="text-2xl font-bold tracking-tight text-[#f4f6f9] font-mono tabular-nums">
              {revealNumber ? profile?.number ?? '—' : profile?.masked_number ?? '—'}
            </h1>
            <button
              type="button"
              onClick={() => setRevealNumber((v) => !v)}
              title={revealNumber ? 'Sembunyikan nomor' : 'Tampilkan nomor penuh'}
              className="p-1.5 rounded text-[#8d97a6] hover:text-white hover:bg-[#d8dee6]/10 transition-colors"
            >
              {revealNumber ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
            </button>
          </div>
        </div>

        <div className="flex items-center gap-2.5">
          <button
            type="button"
            onClick={onRefresh}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-md chrome-btn-secondary text-sm font-medium transition-colors whitespace-nowrap shrink-0"
          >
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
            Segarkan
          </button>
          <button
            type="button"
            onClick={() => onNavigate('buy')}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-md chrome-btn-primary text-sm font-semibold transition-colors whitespace-nowrap shrink-0"
          >
            Beli Paket
            <ArrowRight className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Primary KPI strip */}
      <section className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 chrome-panel rounded-md divide-y sm:divide-y-0 sm:divide-x divide-[#d0d8e4]/10">
        <div className="p-5">
          <div className="text-xs text-[#8d97a6]">Saldo Pulsa</div>
          <div className="mt-1.5 text-2xl font-semibold text-[#f4f6f9] font-mono tabular-nums">
            {profile ? formatRupiah(profile.balance) : '—'}
          </div>
          <div className="mt-1 text-xs text-[#6d7785] font-mono tabular-nums">
            Aktif s.d. {profile?.expired_at ?? '—'}
          </div>
        </div>

        <div className="p-5">
          <div className="text-xs text-[#8d97a6]">Sisa Kuota Data</div>
          <div className="mt-1.5 text-2xl font-semibold text-[#dce2ea] font-mono tabular-nums">
            {formatMbToGb(totalRemainingMb)}
          </div>
          <div className="mt-1 text-xs text-[#6d7785] font-mono tabular-nums">
            dari total {formatMbToGb(totalQuotaMb)}
          </div>
        </div>

        <div className="p-5">
          <div className="text-xs text-[#8d97a6]">Poin & Tier</div>
          <div className="mt-1.5 text-2xl font-semibold text-[#e6eaf0] font-mono tabular-nums">
            {profile ? profile.points.toLocaleString('id-ID') : '—'}
          </div>
          <div className="mt-1 text-xs text-[#6d7785]">Tier {profile?.tier ?? '—'}</div>
        </div>

        <div className="p-5 flex flex-col justify-between">
          <div>
            <div className="text-xs text-[#8d97a6]">Paket Aktif</div>
            <div className="mt-1.5 text-2xl font-semibold text-[#f4f6f9] font-mono tabular-nums">
              {packages.length}
            </div>
          </div>
          <button
            type="button"
            onClick={onOpenSentry}
            className="mt-1 text-xs font-medium text-[#cfd6df] hover:text-white text-left"
          >
            Buka monitor Sentry →
          </button>
        </div>
      </section>

      {/* Active packages & quota table */}
      <section className="space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="text-base font-semibold text-[#e6eaf0]">Paket Aktif & Rincian Kuota</h2>
          <span className="text-xs text-[#6d7785] font-mono tabular-nums">
            {allBenefits.length} benefit tercatat
          </span>
        </div>

        <div className="chrome-panel rounded-md overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-sm text-left">
              <thead className="border-b border-[#d0d8e4]/10 bg-[#11141a] text-xs font-medium text-[#8d97a6]">
                <tr>
                  <th className="py-3 px-5">Benefit</th>
                  <th className="py-3 px-4">Paket</th>
                  <th className="py-3 px-4">Kategori</th>
                  <th className="py-3 px-4 text-right">Sisa</th>
                  <th className="py-3 px-4 w-44">Penggunaan</th>
                  <th className="py-3 px-5 text-right">Berlaku</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#d0d8e4]/8">
                {allBenefits.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="py-10 px-5 text-center text-[#6d7785]">
                      Belum ada paket aktif. Pilih paket di menu Beli.
                    </td>
                  </tr>
                ) : (
                  allBenefits.map((b) => {
                    const pct = b.total_mb > 0 ? Math.min(100, (b.remaining_mb / b.total_mb) * 100) : 0;
                    const isVoice = b.category === 'Voice';
                    return (
                      <tr key={b.id} className="hover:bg-[#d8dee6]/4 transition-colors">
                        <td className="py-3.5 px-5 font-medium text-[#e6eaf0]">{b.name}</td>
                        <td className="py-3.5 px-4 text-[#98a2b0]">{b.packageName}</td>
                        <td className="py-3.5 px-4 text-[#6d7785]">{b.category}</td>
                        <td className="py-3.5 px-4 text-right font-mono tabular-nums text-[#e6eaf0]">
                          {isVoice ? `${b.remaining_mb} mnt` : formatMbToGb(b.remaining_mb)}
                        </td>
                        <td className="py-3.5 px-4">
                          <div className="flex items-center gap-2.5">
                            <div className="flex-1 h-1.5 rounded-sm bg-[#272c35] overflow-hidden">
                              <div
                                className={`h-full rounded-sm ${
                                  pct > 30
                                    ? 'bg-[#cfd6df]'
                                    : pct > 10
                                    ? 'bg-amber-400'
                                    : 'bg-rose-400'
                                }`}
                                style={{ width: `${pct}%` }}
                              />
                            </div>
                            <span className="w-9 text-right text-xs font-mono tabular-nums text-[#8d97a6]">
                              {Math.round(pct)}%
                            </span>
                          </div>
                        </td>
                        <td className="py-3.5 px-5 text-right font-mono tabular-nums text-xs text-[#6d7785]">
                          {b.expiry_date}
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </div>
      </section>
    </div>
  );
}
