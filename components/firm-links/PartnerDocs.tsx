'use client'

// Seller side of firm links (migrations 20261206000002/3): every sale sent to a
// linked Dolphy firm with its status. When the buyer accepted less, the seller
// settles the difference: write-off (sale return + write-off), return to stock
// only, or dispute (stays open). kind = the seller's module (prod_sales / retail).

import { useRouter } from 'next/navigation'
import { useFeatures } from '@/lib/features'
import { useCallback, useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import { ChevronDown, ChevronRight, Inbox, Loader2 } from 'lucide-react'
import { toast } from '@/lib/toast'
import { createClient } from '@/lib/supabase/client'
import { useCurrency } from '@/lib/currency/CurrencyContext'
import { useSession } from '@/lib/session/SessionContext'
import { formatDate } from '@/lib/utils/formatters'
import { formatQty } from '@/lib/qty'
import { cn } from '@/lib/utils'
import { BackLink } from '@/components/production/ProdKit'
import { docDiff, docStatusCls, fetchFirmDocs, firmLinkError, firmRpc, useFirmLinkText, type FirmDoc, type FirmKind } from '@/lib/firmLinks'

const fieldCls = 'h-9 w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 text-sm text-gray-900 dark:text-gray-100 placeholder:text-gray-400 outline-none focus:border-gray-400 dark:focus:border-gray-500'
const btnCls = 'inline-flex h-9 items-center gap-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 dark:bg-gray-100 dark:hover:bg-white dark:text-gray-900 px-4 text-sm font-medium text-white transition-colors disabled:opacity-50'
const outlineCls = 'inline-flex h-9 items-center gap-1.5 rounded-lg border border-gray-200 dark:border-gray-700 px-3 text-sm font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors disabled:opacity-50'
const th = 'px-3 py-2 text-left font-medium whitespace-nowrap'
const thR = 'px-3 py-2 text-right font-medium whitespace-nowrap'

type Mode = 'writeoff' | 'restock' | 'dispute'

function PartnerDocsInner({ kind, backHref, backLabel }: { kind: FirmKind; backHref: string; backLabel: string }) {
  const tx = useFirmLinkText()
  const { formatPrice } = useCurrency()
  const { profile } = useSession()
  const [docs, setDocs] = useState<FirmDoc[] | null>(null)
  const [onlyOpen, setOnlyOpen] = useState(true)
  const [openId, setOpenId] = useState<string | null>(null)
  const [mode, setMode] = useState<Mode>('writeoff')
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    const all = await fetchFirmDocs(createClient())
    setDocs(all.filter(d => d.sellerCompanyId === profile?.companyId && d.sellerKind === kind))
  }, [profile?.companyId, kind])
  useEffect(() => { void load() }, [load])

  const shown = useMemo(() => (docs ?? []).filter(d => !onlyOpen || ['sent', 'diff', 'disputed'].includes(d.status)), [docs, onlyOpen])

  async function settle(d: FirmDoc) {
    setBusy(true)
    const { error } = await firmRpc('firm_link_settle', { p_doc_id: d.id, p_mode: mode, p_note: note.trim() || null })
    setBusy(false)
    if (error) { toast.error(firmLinkError(tx, error.message ?? '', error.details)); return }
    toast.success(tx.saved)
    setOpenId(null)
    setNote('')
    void load()
  }

  const hint = mode === 'writeoff' ? tx.writeoffHint : mode === 'restock' ? tx.restockHint : tx.disputeHint

  return (
    <div className="space-y-5">
      <BackLink href={backHref} label={backLabel} />
      <div className="flex flex-wrap items-center gap-3">
        <h1 className="sr-only">{tx.partnerDocs}</h1>
        <div className="ml-auto inline-flex rounded-lg bg-gray-100 dark:bg-gray-800 p-0.5">
          {[true, false].map(v => (
            <button key={String(v)} type="button" onClick={() => setOnlyOpen(v)}
              className={cn('rounded-md px-3 py-1.5 text-xs font-medium transition-colors',
                onlyOpen === v ? 'bg-white dark:bg-gray-900 shadow-sm text-gray-900 dark:text-gray-100' : 'text-gray-500 dark:text-gray-400')}>
              {v ? tx.filterOpen : tx.filterAll}
            </button>
          ))}
        </div>
      </div>

      <div className="rounded-xl bg-white dark:bg-gray-900 border border-gray-100 dark:border-gray-800 shadow-sm overflow-hidden">
        {docs === null ? (
          <div className="flex h-40 items-center justify-center"><Loader2 className="h-5 w-5 animate-spin text-gray-400" /></div>
        ) : shown.length === 0 ? (
          <div className="flex h-40 flex-col items-center justify-center gap-2 text-sm text-gray-400"><Inbox className="h-6 w-6" />{tx.empty}</div>
        ) : (
          <ul className="divide-y divide-gray-100 dark:divide-gray-800">
            {shown.map(d => {
              const open = openId === d.id
              const diff = docDiff(d)
              const canSettle = d.status === 'diff' || d.status === 'disputed'
              return (
                <li key={d.id}>
                  <button type="button" onClick={() => { setOpenId(open ? null : d.id); setMode('writeoff'); setNote('') }}
                    className="flex w-full flex-wrap items-center gap-x-4 gap-y-1 px-4 py-3 text-left hover:bg-gray-50 dark:hover:bg-gray-800/40 transition-colors">
                    {open ? <ChevronDown className="h-4 w-4 text-gray-400" /> : <ChevronRight className="h-4 w-4 text-gray-400" />}
                    <span className="font-medium text-gray-900 dark:text-gray-100">{d.buyerName}</span>
                    <span className="text-sm text-gray-500 dark:text-gray-400">{tx.sale} #{d.saleNumber} · {formatDate(d.docDate)}</span>
                    <span className={cn('rounded-full px-2 py-0.5 text-xs', docStatusCls[d.status])}>{tx.st[d.status]}</span>
                    {diff > 0 && <span className="text-xs text-red-600 dark:text-red-400">{tx.diff}: {formatQty(diff)}</span>}
                    <span className="ml-auto font-medium tabular-nums text-gray-900 dark:text-gray-100">{formatPrice(d.total)}</span>
                  </button>
                  {open && (
                    <div className="space-y-3 border-t border-gray-100 dark:border-gray-800 bg-gray-50/50 dark:bg-gray-950/30 px-4 py-4">
                      <div className="overflow-x-auto rounded-lg border border-gray-100 dark:border-gray-800 bg-white dark:bg-gray-900">
                        <table className="w-full text-sm">
                          <thead className="text-gray-500 dark:text-gray-400 border-b border-gray-100 dark:border-gray-800">
                            <tr>
                              <th className={th}>{tx.product}</th>
                              <th className={thR}>{tx.sent}</th>
                              <th className={thR}>{tx.received}</th>
                              <th className={thR}>{tx.diff}</th>
                              <th className={thR}>{tx.price}</th>
                              <th className={th}>{tx.reason}</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-gray-50 dark:divide-gray-800/60">
                            {d.lines.map(l => {
                              const ld = l.acceptedQty == null ? 0 : l.sentQty - l.acceptedQty
                              return (
                                <tr key={l.id}>
                                  <td className="px-3 py-2 text-gray-900 dark:text-gray-100">{l.itemName} <span className="text-xs text-gray-400">{l.unit}</span></td>
                                  <td className="px-3 py-2 text-right tabular-nums">{formatQty(l.sentQty)}</td>
                                  <td className="px-3 py-2 text-right tabular-nums">{l.acceptedQty == null ? '—' : formatQty(l.acceptedQty)}</td>
                                  <td className={cn('px-3 py-2 text-right tabular-nums', ld > 0 ? 'text-red-600 dark:text-red-400' : 'text-gray-400')}>{ld > 0 ? formatQty(ld) : '—'}</td>
                                  <td className="px-3 py-2 text-right tabular-nums">{formatPrice(l.price)}</td>
                                  <td className="px-3 py-2 text-gray-500 dark:text-gray-400">{l.reason ?? ''}</td>
                                </tr>
                              )
                            })}
                          </tbody>
                        </table>
                      </div>
                      <p className="text-xs text-gray-500 dark:text-gray-400">
                        {kind === 'prod'
                          ? <Link href={`/zavod-sotuv/${d.saleId}`} className="underline hover:text-gray-900 dark:hover:text-gray-100">{tx.sale} #{d.saleNumber}</Link>
                          : <span>{tx.sale} #{d.saleNumber}</span>}
                        {d.acceptedAt && ` · ${tx.accepted}: ${formatDate(d.acceptedAt)}${d.acceptedByName ? ` (${d.acceptedByName})` : ''}`}
                        {d.buyerNote && ` · ${d.buyerName}: ${d.buyerNote}`}
                        {d.sellerNote && ` · ${d.sellerNote}`}
                        {d.status === 'settled' && d.settleMode && ` · ${d.settleMode === 'writeoff' ? tx.writeoff : tx.restock}`}
                      </p>
                      {canSettle && (
                        <div className="space-y-3 rounded-lg border border-gray-100 dark:border-gray-800 bg-white dark:bg-gray-900 p-3">
                          <span className="text-sm font-medium text-gray-900 dark:text-gray-100">{tx.settle}</span>
                          <div className="inline-flex flex-wrap rounded-lg bg-gray-100 dark:bg-gray-800 p-0.5">
                            {(['writeoff', 'restock', 'dispute'] as Mode[]).filter(m => !(m === 'dispute' && d.status === 'disputed')).map(m => (
                              <button key={m} type="button" onClick={() => setMode(m)}
                                className={cn('rounded-md px-3 py-1.5 text-xs font-medium transition-colors',
                                  mode === m ? 'bg-blue-600 dark:bg-blue-500 text-white shadow-sm' : 'text-gray-500 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100')}>
                                {m === 'writeoff' ? tx.writeoff : m === 'restock' ? tx.restock : tx.dispute}
                              </button>
                            ))}
                          </div>
                          <p className="text-xs text-gray-500 dark:text-gray-400">{hint}</p>
                          <div className="flex flex-wrap items-center gap-2">
                            <input value={note} onChange={e => setNote(e.target.value)} maxLength={500}
                              placeholder={mode === 'dispute' ? tx.disputeNote : tx.note} className={cn(fieldCls, 'max-w-md')} />
                            <button type="button" disabled={busy || (mode === 'dispute' && !note.trim())} onClick={() => { void settle(d) }} className={mode === 'dispute' ? outlineCls : btnCls}>
                              {busy && <Loader2 className="h-4 w-4 animate-spin" />}
                              {mode === 'writeoff' ? tx.writeoff : mode === 'restock' ? tx.restock : tx.dispute}
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </li>
              )
            })}
          </ul>
        )}
      </div>
    </div>
  )
}

/** Module "firm_links": off -> back to the section the page belongs to. */
export function PartnerDocs(props: Parameters<typeof PartnerDocsInner>[0]) {
  const router = useRouter()
  const { features, loading } = useFeatures()
  const off = !loading && !features.firm_links
  useEffect(() => { if (off) router.replace(props.backHref) }, [off, router, props.backHref])
  return features.firm_links ? <PartnerDocsInner {...props} /> : null
}
