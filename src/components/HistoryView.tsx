import { Fragment, useEffect, useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { apiRequest, formatDateTime, formatRupiah } from '../lib/api';
import type { BillingInvoice, FamilyPlanData, PurchaseRecord } from '../types';

interface HistoryViewProps {
  purchases: PurchaseRecord[];
  onRefresh: () => Promise<void>;
}

type HistoryTab = 'purchases' | 'billing' | 'family';

export function HistoryView({ purchases, onRefresh }: HistoryViewProps) {
  const [tab, setTab] = useState<HistoryTab>('purchases');
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [invoices, setInvoices] = useState<BillingInvoice[]>([]);
  const [family, setFamily] = useState<FamilyPlanData | null>(null);

  useEffect(() => {
    if (tab === 'billing' && invoices.length === 0) {
      apiRequest<{ invoices: BillingInvoice[] }>('/api/billing/invoices')
        .then((res) => setInvoices(res.invoices))
        .catch(() => {});
    }
    if (tab === 'family' && !family) {
      apiRequest<FamilyPlanData>('/api/family')
        .then((res) => setFamily(res))
        .catch(() => {});
    }
  }, [tab, invoices.length, family]);

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-[#f4f6f9]">Riwayat</h1>
          <p className="mt-1 text-sm text-[#8d97a6]">
            Catatan transaksi decoy, respons mentah server, tagihan, dan grup keluarga.
          </p>
        </div>

        <div className="flex items-center gap-1 p-1 chrome-sub rounded-md self-start sm:self-auto">
          {(
            [
              { id: 'purchases', label: 'Transaksi' },
              { id: 'billing', label: 'Tagihan' },
              { id: 'family', label: 'Keluarga' },
            ] as const
          ).map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => setTab(item.id)}
              className={`px-3.5 py-1.5 text-xs font-medium rounded-sm transition-colors whitespace-nowrap shrink-0 ${
                tab === item.id
                  ? 'bg-[#2a303b] text-[#f1f4f8] border border-[#d0d8e4]/20'
                  : 'text-[#8d97a6] border border-transparent hover:text-[#e6eaf0]'
              }`}
            >
              {item.label}
            </button>
          ))}
        </div>
      </div>

      {tab === 'purchases' && (
        <div className="chrome-panel rounded-md overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-sm text-left">
              <thead className="border-b border-[#d0d8e4]/10 bg-[#11141a] text-xs font-medium text-[#8d97a6]">
                <tr>
                  <th className="py-3 px-4 w-10" aria-label="Detail" />
                  <th className="py-3 px-4">Waktu</th>
                  <th className="py-3 px-4">Target & Decoy</th>
                  <th className="py-3 px-4 text-right">Terkirim</th>
                  <th className="py-3 px-4 text-right">Server</th>
                  <th className="py-3 px-4 text-right">Saldo Akhir</th>
                  <th className="py-3 px-5">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#d0d8e4]/8">
                {purchases.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="py-12 px-5 text-center text-[#6d7785]">
                      Belum ada transaksi tercatat di SQLite. Selesaikan pembelian pertama dari menu Beli.
                    </td>
                  </tr>
                ) : (
                  purchases.map((p) => {
                    const isOpen = expandedId === p.id;
                    return (
                      <Fragment key={p.id}>
                        <tr
                          onClick={() => setExpandedId(isOpen ? null : p.id)}
                          className="hover:bg-[#d8dee6]/4 cursor-pointer transition-colors"
                        >
                          <td className="py-3.5 px-4 text-[#6d7785]">
                            {isOpen ? (
                              <ChevronDown className="w-4 h-4 text-[#d8dee6]" />
                            ) : (
                              <ChevronRight className="w-4 h-4" />
                            )}
                          </td>
                          <td className="py-3.5 px-4 font-mono text-xs text-[#8d97a6] tabular-nums whitespace-nowrap">
                            {formatDateTime(p.created_at)}
                          </td>
                          <td className="py-3.5 px-4">
                            <div className="font-medium text-[#e6eaf0]">{p.target_name}</div>
                            <div className="text-xs text-[#6d7785] font-mono">
                              {p.decoy_option
                                ? `decoy ${p.decoy_variant ?? ''}: ${p.decoy_option}`
                                : 'tanpa decoy'}
                              {' · '}
                              <span className="text-[#b9c3d0]">{p.quote_id}</span>
                            </div>
                          </td>
                          <td className="py-3.5 px-4 text-right font-mono tabular-nums text-[#c5ced9]">
                            {formatRupiah(p.amount_sent)}
                          </td>
                          <td className="py-3.5 px-4 text-right font-mono tabular-nums text-[#f4f6f9] font-medium">
                            {formatRupiah(p.server_amount)}
                          </td>
                          <td className="py-3.5 px-4 text-right font-mono tabular-nums text-[#8d97a6]">
                            {formatRupiah(p.balance_after)}
                          </td>
                          <td className="py-3.5 px-5 text-xs">
                            <span className="font-medium text-emerald-400">{p.status}</span>
                            {p.retried_with_server_amount && (
                              <span className="text-amber-400 ml-1.5">· retried</span>
                            )}
                          </td>
                        </tr>
                        {isOpen && (
                          <tr className="bg-[#0e1116]">
                            <td colSpan={7} className="px-6 py-4">
                              <div className="flex items-center justify-between mb-2">
                                <span className="text-xs font-medium text-[#c5ced9]">
                                  Respons Mentah Upstream (PII disamarkan)
                                </span>
                                <span className="text-xs font-mono text-[#6d7785]">
                                  Saldo sebelum: {formatRupiah(p.balance_before)} → sesudah:{' '}
                                  {formatRupiah(p.balance_after)}
                                </span>
                              </div>
                              <pre className="p-3.5 rounded-md bg-[#090b0f] border border-[#d0d8e4]/12 text-[#d8dee6] text-xs font-mono overflow-x-auto leading-relaxed">
                                {p.raw_response}
                              </pre>
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
          {purchases.length > 0 && (
            <div className="border-t border-[#d0d8e4]/10 px-5 py-3 flex justify-end">
              <button
                type="button"
                onClick={onRefresh}
                className="text-xs font-medium text-[#cfd6df] hover:text-white"
              >
                Muat ulang riwayat
              </button>
            </div>
          )}
        </div>
      )}

      {tab === 'billing' && (
        <div className="chrome-panel rounded-md overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-sm text-left">
              <thead className="border-b border-[#d0d8e4]/10 bg-[#11141a] text-xs font-medium text-[#8d97a6]">
                <tr>
                  <th className="py-3 px-5">Nomor Invoice</th>
                  <th className="py-3 px-4">Periode</th>
                  <th className="py-3 px-4">Metode</th>
                  <th className="py-3 px-4">Jatuh Tempo</th>
                  <th className="py-3 px-4 text-right">Jumlah</th>
                  <th className="py-3 px-5">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#d0d8e4]/8">
                {invoices.map((inv) => (
                  <tr key={inv.invoice_id} className="hover:bg-[#d8dee6]/4">
                    <td className="py-3.5 px-5 font-mono text-xs text-[#e6eaf0]">{inv.invoice_id}</td>
                    <td className="py-3.5 px-4 text-[#c5ced9]">{inv.period}</td>
                    <td className="py-3.5 px-4 text-[#8d97a6]">{inv.channel}</td>
                    <td className="py-3.5 px-4 font-mono text-xs text-[#6d7785] tabular-nums">
                      {inv.due_date}
                    </td>
                    <td className="py-3.5 px-4 text-right font-mono tabular-nums text-[#e6eaf0]">
                      {formatRupiah(inv.amount)}
                    </td>
                    <td className="py-3.5 px-5 text-xs font-medium text-emerald-400">
                      {inv.status}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === 'family' && family && (
        <div className="space-y-4">
          <div className="chrome-panel rounded-md p-5 flex flex-wrap items-center justify-between gap-4">
            <div>
              <div className="text-xs text-[#8d97a6]">{family.group_name}</div>
              <div className="text-base font-semibold text-[#f4f6f9] mt-0.5">{family.plan_name}</div>
            </div>
            <div className="text-right font-mono tabular-nums">
              <div className="text-lg font-semibold text-[#eef1f5]">
                {(family.total_shared_gb - family.used_shared_gb).toFixed(1)} GB tersisa
              </div>
              <div className="text-xs text-[#6d7785]">
                {family.used_shared_gb.toFixed(1)} GB terpakai dari {family.total_shared_gb} GB
              </div>
            </div>
          </div>

          <div className="chrome-panel rounded-md overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-sm text-left">
                <thead className="border-b border-[#d0d8e4]/10 bg-[#11141a] text-xs font-medium text-[#8d97a6]">
                  <tr>
                    <th className="py-3 px-5">Slot</th>
                    <th className="py-3 px-4">Anggota</th>
                    <th className="py-3 px-4">Nomor</th>
                    <th className="py-3 px-4 text-right">Alokasi</th>
                    <th className="py-3 px-4 text-right">Terpakai</th>
                    <th className="py-3 px-5">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#d0d8e4]/8">
                  {family.members.map((m) => (
                    <tr key={m.slot} className="hover:bg-[#d8dee6]/4">
                      <td className="py-3.5 px-5 font-mono text-xs text-[#6d7785]">#{m.slot}</td>
                      <td className="py-3.5 px-4 font-medium text-[#e6eaf0]">
                        {m.name} <span className="text-xs font-normal text-[#6d7785]">· {m.role}</span>
                      </td>
                      <td className="py-3.5 px-4 font-mono text-xs text-[#8d97a6]">{m.masked_number}</td>
                      <td className="py-3.5 px-4 text-right font-mono tabular-nums text-[#e6eaf0]">
                        {m.allocated_gb} GB
                      </td>
                      <td className="py-3.5 px-4 text-right font-mono tabular-nums text-[#8d97a6]">
                        {m.used_gb} GB
                      </td>
                      <td className="py-3.5 px-5 text-xs font-medium text-emerald-400">
                        {m.status}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
