'use client'

// Incoming orders from linked Dolphy firms (migrations 20261206000002/3).
// A partner's sale arrives here as 'sent'; the buyer corrects quantities,
// maps every line to its own product (remembered for next time), picks the
// warehouse and accepts:
//   kind 'retail' -> one stock_in with the partner as supplier (size-less products)
//   kind 'prod'   -> one raw-material receipt (prod_create_receipt) from the partner

import { useRouter } from 'next/navigation'
import { useFeatures } from '@/lib/features'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { ChevronDown, ChevronRight, Inbox, Loader2 } from 'lucide-react'
import { toast } from '@/lib/toast'
import { createClient } from '@/lib/supabase/client'
import { fetchAllRows } from '@/lib/supabase/helpers'
import { useCurrency } from '@/lib/currency/CurrencyContext'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { useWarehouseScope } from '@/lib/branchStock'
import { confirmAction } from '@/lib/confirm'
import { formatDate } from '@/lib/utils/formatters'
import { cleanQtyInput, formatQty, parseQty } from '@/lib/qty'
import { cn } from '@/lib/utils'
import { SearchSelect } from '@/components/ui/SearchSelect'
import { BackLink } from '@/components/production/ProdKit'
import { useSession } from '@/lib/session/SessionContext'
import { fetchProdItems, fetchProdWarehouses } from '@/lib/production'
import {
  docDiff, docStatusCls, fetchFirmDocs, firmLinkError, firmRpc, useFirmLinkText, type FirmDoc,
} from '@/lib/firmLinks'

const fieldCls = 'h-9 w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 text-sm text-gray-900 dark:text-gray-100 placeholder:text-gray-400 outline-none focus:border-gray-400 dark:focus:border-gray-500'
const btnCls = 'inline-flex h-9 items-center gap-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 dark:bg-gray-100 dark:hover:bg-white dark:text-gray-900 px-4 text-sm font-medium text-white transition-colors disabled:opacity-50'
const outlineCls = 'inline-flex h-9 items-center gap-1.5 rounded-lg border border-gray-200 dark:border-gray-700 px-3 text-sm font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors disabled:opacity-50'
const th = 'px-3 py-2 text-left font-medium whitespace-nowrap'
const thR = 'px-3 py-2 text-right font-medium whitespace-nowrap'

interface ProductOpt { id: string; name: string; unit?: string }
interface Draft { qty: Record<string, string>; product: Record<string, string>; reason: Record<string, string>; warehouseId: string; note: string }

function IncomingDocsInner({ kind, backHref, backLabel }: { kind: 'retail' | 'prod'; backHref: string; backLabel: string }) {
  const tx = useFirmLinkText()
  const { t } = useLanguage()
  const { formatPrice } = useCurrency()
  const { profile } = useSession()
  const { scope, label } = useWarehouseScope()
  const [docs, setDocs] = useState<FirmDoc[] | null>(null)
  const [onlyOpen, setOnlyOpen] = useState(true)
  const [openId, setOpenId] = useState<string | null>(null)
  const [products, setProducts] = useState<ProductOpt[]>([])
  const [warehouses, setWarehouses] = useState<{ id: string; name: string; branch_id: string | null }[]>([])
  const [drafts, setDrafts] = useState<Record<string, Draft>>({})
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    const all = await fetchFirmDocs(createClient())
    setDocs(all.filter(d => d.buyerCompanyId === profile?.companyId && d.buyerKind === kind))
  }, [profile?.companyId, kind])

  useEffect(() => { void load() }, [load])
  useEffect(() => {
    const sb = createClient()
    ;(async () => {
      if (kind === 'prod') {
        const [items, whs] = await Promise.all([fetchProdItems(sb), fetchProdWarehouses(sb)])
        setProducts(items.filter(i => i.isActive).map(i => ({ id: i.id, name: i.name, unit: i.unit })))
        setWarehouses(whs.filter(w => w.isActive).map(w => ({ id: w.id, name: w.name, branch_id: null })))
        return
      }
      const [prods, sizes, wh] = await Promise.all([
        fetchAllRows<{ id: string; name: string }>((f, t) => sb.from('products').select('id, name').order('name').range(f, t)),
        fetchAllRows<{ product_id: string; size: string }>((f, t) => sb.from('product_sizes').select('product_id, size').range(f, t)),
        sb.from('warehouses').select('id, name, branch_id'),
      ])
      // Only size-less products can receive a partner order.
      const sized = new Set(sizes.data.filter(s => s.size && s.size !== '-').map(s => s.product_id))
      setProducts(prods.data.filter(p => !sized.has(p.id)))
      setWarehouses((wh.data ?? []) as { id: string; name: string; branch_id: string | null }[])
    })()
  }, [kind])

  const scopedWarehouses = useMemo(() => kind === 'prod' ? warehouses : scope(warehouses.map(w => ({ ...w, branch_id: w.branch_id ?? '' }))), [warehouses, scope, kind])
  const whLabel = (w: { id: string; name: string; branch_id: string | null }) => kind === 'prod' ? w.name : label({ ...w, branch_id: w.branch_id ?? '' })
  const shown = useMemo(() => (docs ?? []).filter(d => !onlyOpen || d.status === 'sent'), [docs, onlyOpen])
  const productOptions = useMemo(() => products.map(p => ({ value: p.id, label: p.unit ? `${p.name} (${p.unit})` : p.name })), [products])

  function draftOf(d: FirmDoc): Draft {
    return drafts[d.id] ?? {
      qty: Object.fromEntries(d.lines.map(l => [l.id, String(l.sentQty)])),
      product: Object.fromEntries(d.lines.map(l => [l.id, (kind === 'prod' ? l.buyerItemId : l.buyerProductId) ?? ''])),
      reason: {}, warehouseId: scopedWarehouses[0]?.id ?? '', note: '',
    }
  }
  const setDraft = (d: FirmDoc, patch: (dr: Draft) => Draft) => setDrafts(prev => ({ ...prev, [d.id]: patch(prev[d.id] ?? draftOf(d)) }))

  async function accept(d: FirmDoc, refuseAll = false) {
    const dr = draftOf(d)
    if (refuseAll && !await confirmAction(tx.rejectConfirm)) return
    const lines = d.lines.map(l => ({
      line_id: l.id,
      qty: refuseAll ? 0 : Math.min(l.sentQty, Math.max(0, parseQty(dr.qty[l.id] ?? '0'))),
      [kind === 'prod' ? 'item_id' : 'product_id']: dr.product[l.id] || null,
      reason: dr.reason[l.id] || null,
    }))
    if (!refuseAll && d.lines.some(l => parseQty(dr.qty[l.id] ?? '0') > 0 && !dr.product[l.id])) { toast.error(tx.errors.product_required); return }
    setBusy(true)
    const { error } = await firmRpc('firm_link_accept_doc', {
      p_doc_id: d.id, p_warehouse_id: dr.warehouseId || null, p_lines: lines, p_note: dr.note || null,
    })
    setBusy(false)
    if (error) { toast.error(firmLinkError(tx, error.message ?? '', error.details)); return }
    toast.success(tx.accepted)
    setOpenId(null)
    void load()
  }

  return (
    <div className="space-y-5">
      <BackLink href={backHref} label={backLabel} />
      <div className="flex flex-wrap items-center gap-3">
        <h1 className="sr-only">{tx.incoming}</h1>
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
          <div className="flex h-40 flex-col items-center justify-center gap-2 text-sm text-gray-400"><Inbox className="h-6 w-6" />{tx.empty}<p className="max-w-sm px-4 text-center text-xs">{t('ux.incomingEmpty')}</p></div>
        ) : (
          <ul className="divide-y divide-gray-100 dark:divide-gray-800">
            {shown.map(d => {
              const open = openId === d.id
              const dr = draftOf(d)
              const editable = d.status === 'sent'
              const recvTotal = d.lines.reduce((s, l) => s + (editable ? parseQty(dr.qty[l.id] ?? '0') : l.acceptedQty ?? 0) * l.price, 0)
              return (
                <li key={d.id}>
                  <button type="button" onClick={() => setOpenId(open ? null : d.id)}
                    className="flex w-full flex-wrap items-center gap-x-4 gap-y-1 px-4 py-3 text-left hover:bg-gray-50 dark:hover:bg-gray-800/40 transition-colors">
                    {open ? <ChevronDown className="h-4 w-4 text-gray-400" /> : <ChevronRight className="h-4 w-4 text-gray-400" />}
                    <span className="font-medium text-gray-900 dark:text-gray-100">{d.sellerName}</span>
                    <span className="text-sm text-gray-500 dark:text-gray-400">{tx.sale} #{d.saleNumber} · {formatDate(d.docDate)}</span>
                    <span className={cn('rounded-full px-2 py-0.5 text-xs', docStatusCls[d.status])}>{tx.st[d.status]}</span>
                    {!editable && docDiff(d) > 0 && <span className="text-xs text-red-600 dark:text-red-400">{tx.diff}: {formatQty(docDiff(d))}</span>}
                    <span className="ml-auto font-medium tabular-nums text-gray-900 dark:text-gray-100">{formatPrice(d.total)}</span>
                  </button>
                  {open && (
                    <div className="space-y-3 border-t border-gray-100 dark:border-gray-800 bg-gray-50/50 dark:bg-gray-950/30 px-4 py-4">
                      <div className="overflow-x-auto rounded-lg border border-gray-100 dark:border-gray-800 bg-white dark:bg-gray-900">
                        <table className="w-full text-sm">
                          <thead className="text-gray-500 dark:text-gray-400 border-b border-gray-100 dark:border-gray-800">
                            <tr>
                              <th className={th}>{tx.product}</th>
                              <th className={cn(th, 'min-w-56')}>{tx.yourProduct}</th>
                              <th className={thR}>{tx.sent}</th>
                              <th className={thR}>{tx.received}</th>
                              <th className={thR}>{tx.diff}</th>
                              <th className={thR}>{tx.price}</th>
                              <th className={th}>{tx.reason}</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-gray-50 dark:divide-gray-800/60">
                            {d.lines.map(l => {
                              const recv = editable ? parseQty(dr.qty[l.id] ?? '0') : l.acceptedQty ?? 0
                              const diff = Math.max(0, l.sentQty - recv)
                              const prodName = products.find(p => p.id === (editable ? dr.product[l.id] : (kind === 'prod' ? l.buyerItemId : l.buyerProductId)))?.name
                              return (
                                <tr key={l.id}>
                                  <td className="px-3 py-2 text-gray-900 dark:text-gray-100">{l.itemName} <span className="text-xs text-gray-400">{l.unit}</span></td>
                                  <td className="px-3 py-2">
                                    {editable ? (
                                      <SearchSelect options={productOptions} value={dr.product[l.id] ?? ''} placeholder={tx.pickProduct}
                                        onChange={v => setDraft(d, x => ({ ...x, product: { ...x.product, [l.id]: v } }))} />
                                    ) : <span className="text-gray-700 dark:text-gray-300">{prodName ?? '—'}</span>}
                                  </td>
                                  <td className="px-3 py-2 text-right tabular-nums">{formatQty(l.sentQty)}</td>
                                  <td className="px-3 py-2 text-right">
                                    {editable ? (
                                      <input inputMode="decimal" value={dr.qty[l.id] ?? ''} className={cn(fieldCls, 'w-28 text-right tabular-nums')}
                                        onChange={e => setDraft(d, x => ({ ...x, qty: { ...x.qty, [l.id]: cleanQtyInput(e.target.value) } }))} />
                                    ) : <span className="tabular-nums">{formatQty(recv)}</span>}
                                  </td>
                                  <td className={cn('px-3 py-2 text-right tabular-nums', diff > 0 ? 'text-red-600 dark:text-red-400' : 'text-gray-400')}>{diff > 0 ? formatQty(diff) : '—'}</td>
                                  <td className="px-3 py-2 text-right tabular-nums">{formatPrice(l.price)}</td>
                                  <td className="px-3 py-2">
                                    {editable ? (
                                      diff > 0 ? <input value={dr.reason[l.id] ?? ''} maxLength={200} className={cn(fieldCls, 'min-w-40')}
                                        onChange={e => setDraft(d, x => ({ ...x, reason: { ...x.reason, [l.id]: e.target.value } }))} /> : null
                                    ) : <span className="text-gray-500 dark:text-gray-400">{l.reason ?? ''}</span>}
                                  </td>
                                </tr>
                              )
                            })}
                          </tbody>
                        </table>
                      </div>
                      {editable ? (
                        <div className="flex flex-wrap items-end gap-3">
                          <label className="w-64">
                            <span className="mb-1 block text-[13px] font-medium text-gray-700 dark:text-gray-300">{tx.warehouse}</span>
                            <select value={dr.warehouseId} onChange={e => setDraft(d, x => ({ ...x, warehouseId: e.target.value }))} className={fieldCls}>
                              {scopedWarehouses.map(w => <option key={w.id} value={w.id}>{whLabel(w)}</option>)}
                            </select>
                          </label>
                          <label className="min-w-64 flex-1">
                            <span className="mb-1 block text-[13px] font-medium text-gray-700 dark:text-gray-300">{tx.note}</span>
                            <input value={dr.note} maxLength={500} onChange={e => setDraft(d, x => ({ ...x, note: e.target.value }))} className={fieldCls} />
                          </label>
                          <span className="pb-2 text-sm font-medium tabular-nums text-gray-900 dark:text-gray-100">{tx.total}: {formatPrice(recvTotal)}</span>
                          <button type="button" disabled={busy} onClick={() => { void accept(d, true) }} className={outlineCls}>{tx.rejectAll}</button>
                          <button type="button" disabled={busy} onClick={() => { void accept(d) }} className={btnCls}>
                            {busy && <Loader2 className="h-4 w-4 animate-spin" />}{tx.acceptBtn}
                          </button>
                        </div>
                      ) : (
                        <p className="text-xs text-gray-500 dark:text-gray-400">
                          {d.acceptedAt && `${tx.accepted}: ${formatDate(d.acceptedAt)}${d.acceptedByName ? ` · ${d.acceptedByName}` : ''}`}
                          {d.buyerNote && ` · ${d.buyerNote}`}
                          {d.sellerNote && ` · ${d.sellerName}: ${d.sellerNote}`}
                        </p>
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
export function IncomingDocs(props: Parameters<typeof IncomingDocsInner>[0]) {
  const router = useRouter()
  const { features, loading } = useFeatures()
  const off = !loading && !features.firm_links
  useEffect(() => { if (off) router.replace(props.backHref) }, [off, router, props.backHref])
  return features.firm_links ? <IncomingDocsInner {...props} /> : null
}
