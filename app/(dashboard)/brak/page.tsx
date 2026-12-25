'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import {
  Plus, Trash2, Loader2, PackageSearch, Pencil,
} from 'lucide-react'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { toast } from '@/lib/toast'
import { branchAwareErrorKey } from '@/lib/branchStock'
import { useActiveBranchId, useBranchFilter } from '@/lib/session/useBranch'
import { readPageCache, writePageCache } from '@/lib/pageCache'
import { Pagination } from '@/components/ui/Pagination'
import { createClient } from '@/lib/supabase/client'
import { fetchAllRows } from '@/lib/supabase/helpers'
import { formatDate } from '@/lib/utils/formatters'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { useCurrency } from '@/lib/currency/CurrencyContext'
import { useSettings } from '@/lib/useSettings'
import { useColumnProbe } from '@/lib/useColumnProbe'
import { cn } from '@/lib/utils'
import { formatQty, roundQty, parseQty, cleanQtyInput } from '@/lib/qty'
import { sizeLabel as plainSizeLabel } from '@/lib/sizes'
import { sizesEnabled } from '@/lib/retail-profile'
import { useProductUnits } from '@/lib/useProductUnits'
import { DateInput } from '@/components/ui/date-input'

const ITEMS_PER_PAGE = 50

interface BrakRow {
  id: string
  product_id: string
  product_name: string
  category: string | null
  size: string | null
  color: string | null
  quantity: number
  sell_price: number
  total_amount: number
  date: string
  note: string | null
  entry_type: string
  /** Absent until migration 20261114000001; NULL on legacy rows = 'brak'. */
  writeoff_kind?: string | null
}

type WriteoffKind = 'brak' | 'tester'

interface BrakEntry {
  id: string
  productId: string
  productName: string
  category: string
  size: string
  color: string
  quantity: number
  unitPrice: number
  totalAmount: number
  date: string
  reason: string
  kind: WriteoffKind
  /** Row came from a DB that already has writeoff_kind. */
  hasKind: boolean
}

function mapBrak(row: BrakRow): BrakEntry {
  return {
    id: row.id,
    productId: row.product_id,
    productName: row.product_name,
    category: row.category ?? '',
    size: row.size ?? '',
    color: row.color ?? '',
    quantity: row.quantity,
    unitPrice: Number(row.sell_price ?? 0),
    totalAmount: Number(row.total_amount ?? 0),
    date: row.date,
    reason: row.note ?? '',
    kind: row.writeoff_kind === 'tester' ? 'tester' : 'brak',
    hasKind: row.writeoff_kind !== undefined,
  }
}

export default function BrakPage() {
  const { t } = useLanguage()
  const { formatPrice } = useCurrency()
  const [entries, setEntries] = useState<BrakEntry[]>([])
  // Tester module (Sozlamalar -> Do'kon turi) + writeoff_kind column (migration 20261114000001).
  const { settings: companySettings } = useSettings()
  const kindColumn = useColumnProbe('stock_out_entries', 'writeoff_kind', entries.some(e => e.hasKind))
  const testersOn = companySettings.retail.testers && kindColumn
  // Size / color columns only while the shop uses them (or old rows carry them).
  const { fmt: fmtUnitQty } = useProductUnits()
  const showSize = sizesEnabled(companySettings.retail) || entries.some(e => !!plainSizeLabel(e.size))
  const showColor = companySettings.retail.colors || entries.some(e => !!e.color)
  const [kindFilter, setKindFilter] = useState<'all' | WriteoffKind>('all')
  const [loading, setLoading] = useState(true)
  const [page, setPage] = useState(1)
  const applyBranch = useBranchFilter()

  const activeBranchKey = useActiveBranchId() ?? ''
  const fetchEntries = useCallback(async () => {
    // Rows per branch: shown at once on return, refreshed in the background.
    const cacheKey = `brak|${activeBranchKey}`
    const cached = readPageCache<BrakEntry[]>(cacheKey)
    if (cached) { setEntries(cached); setLoading(false) } else setLoading(true)
    const supabase = createClient()
    const { data, error } = await fetchAllRows((from, to) => applyBranch(supabase
      .from('stock_out_entries')
      .select('*')
      .eq('entry_type', 'brak'))
      .order('date', { ascending: false }).order('id').range(from, to))
    if (error) {
      toast.error(t('common.error'))
    } else {
      const list = (data as BrakRow[]).map(mapBrak)
      setEntries(list)
      writePageCache(cacheKey, list)
    }
    setLoading(false)
  }, [t, applyBranch, activeBranchKey])

  useEffect(() => {
    fetchEntries()
  }, [fetchEntries])

  // ─── Edit (update_stock_out_entry, migration 20261126000007) ───
  const [edit, setEdit] = useState<{ id: string; name: string; qty: string; date: string; note: string; kind: WriteoffKind; price: string } | null>(null)
  const [editSaving, setEditSaving] = useState(false)
  function openEdit(e: BrakEntry) {
    setEdit({ id: e.id, name: e.productName, qty: String(e.quantity), date: e.date.slice(0, 10), note: e.reason, kind: e.kind, price: String(e.unitPrice) })
  }
  async function saveEdit() {
    if (!edit) return
    const qty = roundQty(parseQty(edit.qty) || 0)
    const price = Number(edit.price.replace(/\s/g, '').replace(',', '.'))
    if (!(qty > 0) || !edit.date || !(price >= 0) || edit.price.trim() === '') { toast.error(t('brak.toasts.requiredError')); return }
    setEditSaving(true)
    const { error } = await createClient().rpc('update_stock_out_entry' as never, {
      p_id: edit.id, p_quantity: qty, p_date: edit.date, p_note: edit.note, p_writeoff_kind: testersOn ? edit.kind : null, p_price: price,
    } as never)
    setEditSaving(false)
    if (error) {
      const m = (error as { message: string }).message
      if (m.includes('Insufficient stock')) toast.error(`${t('common.error')} — ${t('sales.manual.need.overStock')}`)
      else if (m.includes('stockout_legacy_locked')) toast.error(t('stockOutDelete.legacyLocked'))
      else toast.error(t(branchAwareErrorKey(m)))
      return
    }
    toast.success(t('brak.toasts.editSuccess'))
    setEdit(null)
    fetchEntries()
  }

  async function deleteEntry(id: string) {
    const supabase = createClient()
    const { error } = await supabase.rpc('delete_stock_out_entry', { p_id: id })
    if (error) {
      const m = error.message
      if (m.includes('stockout_sale_locked')) toast.error(t('stockOutDelete.saleLocked'))
      else if (m.includes('stockout_legacy_locked')) toast.error(t('stockOutDelete.legacyLocked'))
      else toast.error(t(branchAwareErrorKey(m)))
      return
    }
    toast.success(t('brak.toasts.deleteSuccess'))
    fetchEntries()
  }

  const shown = useMemo(
    () => (testersOn && kindFilter !== 'all' ? entries.filter(e => e.kind === kindFilter) : entries),
    [entries, testersOn, kindFilter],
  )
  const totalPages = Math.ceil(shown.length / ITEMS_PER_PAGE)
  const paginated = shown.slice((page - 1) * ITEMS_PER_PAGE, page * ITEMS_PER_PAGE)
  const totalQty = roundQty(shown.reduce((sum, e) => sum + e.quantity, 0))
  const totalSum = shown.reduce((sum, e) => sum + e.totalAmount, 0)

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="sr-only">{t('brak.title')}</h1>
        </div>
        <Link
          href="/brak/yangi"
          className="flex items-center gap-2 rounded-lg bg-slate-900 hover:bg-slate-800 px-3.5 py-2 text-[13px] font-medium text-white transition-colors"
        >
          <Plus className="h-3.5 w-3.5" />
          {t('brak.addEntry')}
        </Link>
      </div>

      {testersOn && (
        <div className="flex w-fit items-center gap-0.5 rounded-lg bg-gray-100 dark:bg-gray-800 p-1">
          {(['all', 'brak', 'tester'] as const).map(k => (
            <button
              key={k}
              type="button"
              onClick={() => { setKindFilter(k); setPage(1) }}
              className={cn(
                'h-8 rounded-md border px-3 text-[12.5px] font-medium transition-colors',
                kindFilter === k
                  ? 'bg-blue-600 dark:bg-blue-500 shadow-sm border-blue-600 dark:border-blue-500 text-white dark:text-white'
                  : 'border-transparent text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-200',
              )}
            >
              {t(k === 'all' ? 'perfume.allKinds' : k === 'brak' ? 'perfume.kindBrak' : 'perfume.kindTester')}
            </button>
          ))}
        </div>
      )}

      <div className="rounded-xl bg-white dark:bg-gray-900 border border-gray-100 dark:border-gray-800 shadow-sm overflow-hidden transition-colors duration-200">
        {loading ? (
          <div className="flex items-center justify-center gap-2 px-4 py-16 text-sm text-gray-400 dark:text-gray-500">
            <Loader2 className="h-4 w-4 animate-spin" />
            {t('common.loading')}
          </div>
        ) : shown.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-3 px-4 py-16 text-center">
            <div className="flex h-14 w-14 items-center justify-center rounded-full bg-red-50 dark:bg-red-950/40 border border-red-100 dark:border-red-900">
              <PackageSearch className="h-6 w-6 text-red-300 dark:text-red-600" />
            </div>
            <div>
              <p className="text-sm font-medium text-gray-700 dark:text-gray-300">{t('brak.empty')}</p>
              <p className="text-[12px] text-gray-400 dark:text-gray-500 mt-0.5">{t('brak.emptySubtitle')}</p>
            </div>
          </div>
        ) : (
          <>
            <div className="overflow-x-auto">
              <table className="w-full">
                <thead className="bg-table-header-bg dark:bg-gray-800/50">
                  <tr className="border-b border-gray-100 dark:border-gray-800">
                    <th className="px-4 py-3 text-left text-sm font-medium text-gray-500 dark:text-gray-400">№</th>
                    <th className="px-4 py-3 text-left text-sm font-medium text-gray-500 dark:text-gray-400">{t('brak.table.date')}</th>
                    <th className="px-4 py-3 text-left text-sm font-medium text-gray-500 dark:text-gray-400">{t('brak.table.productName')}</th>
                    <th className="px-4 py-3 text-left text-sm font-medium text-gray-500 dark:text-gray-400">{t('brak.table.category')}</th>
                    {showSize && <th className="px-4 py-3 text-left text-sm font-medium text-gray-500 dark:text-gray-400">{t('brak.table.size')}</th>}
                    {showColor && <th className="px-4 py-3 text-left text-sm font-medium text-gray-500 dark:text-gray-400">{t('brak.table.color')}</th>}
                    <th className="px-4 py-3 text-right text-sm font-medium text-gray-500 dark:text-gray-400">{t('brak.table.quantity')}</th>
                    <th className="px-4 py-3 text-right text-sm font-medium text-gray-500 dark:text-gray-400">{t('brak.table.total')}</th>
                    <th className="px-4 py-3 text-left text-sm font-medium text-gray-500 dark:text-gray-400">{t('brak.table.reason')}</th>
                    <th className="px-4 py-3 text-center text-sm font-medium text-gray-500 dark:text-gray-400">{t('brak.table.actions')}</th>
                  </tr>
                </thead>
                <tbody>
                  {paginated.map((e, i) => (
                    <tr key={e.id} className={`border-b border-gray-100 dark:border-gray-800 hover:bg-gray-50 dark:hover:bg-gray-800/60 transition-colors ${i % 2 !== 0 ? 'bg-gray-50/50 dark:bg-gray-800/30' : ''}`}>
                      <td className="px-4 py-3 text-[12px] text-gray-400 dark:text-gray-500">{(page - 1) * ITEMS_PER_PAGE + i + 1}</td>
                      <td className="px-4 py-3 text-sm text-gray-500 dark:text-gray-400 whitespace-nowrap">{formatDate(e.date)}</td>
                      <td className="px-4 py-3 text-sm font-medium text-gray-900 dark:text-gray-100">
                        <span className="flex items-center gap-2">
                          {e.productName}
                          {testersOn && e.kind === 'tester' && (
                            <span className="rounded-full bg-amber-100 dark:bg-amber-950/50 px-2 py-0.5 text-xs font-medium text-amber-700 dark:text-amber-400">{t('perfume.testerBadge')}</span>
                          )}
                        </span>
                      </td>
                      <td className="px-4 py-3 text-sm text-gray-500 dark:text-gray-400">{e.category}</td>
                      {showSize && <td className="px-4 py-3 text-sm text-gray-500 dark:text-gray-400">{plainSizeLabel(e.size) || '—'}</td>}
                      {showColor && <td className="px-4 py-3 text-sm text-gray-500 dark:text-gray-400">{e.color}</td>}
                      <td className="px-4 py-3 text-right">
                        <span className="inline-flex items-center rounded-md bg-red-50 dark:bg-red-950/40 px-2 py-1 text-[12px] font-semibold text-red-600 dark:text-red-400">
                          {fmtUnitQty(e.quantity, e.productId)}
                        </span>
                      </td>
                      <td className="px-4 py-3 text-sm text-right font-semibold text-red-600 dark:text-red-400 tabular-nums whitespace-nowrap">{formatPrice(e.totalAmount)}</td>
                      <td className="px-4 py-3 text-sm text-gray-400 dark:text-gray-500">{e.reason || '—'}</td>
                      <td className="px-4 py-3">
                        <div className="flex items-center justify-center gap-1">
                          <button onClick={() => openEdit(e)} title={t('brak.editTitle')} className="flex h-7 w-7 items-center justify-center rounded-md text-gray-400 dark:text-gray-500 hover:bg-gray-100 dark:hover:bg-gray-800 hover:text-gray-700 dark:hover:text-gray-200 transition-colors">
                            <Pencil className="h-3.5 w-3.5" />
                          </button>
                          <button onClick={() => deleteEntry(e.id)} title={t('docEdit.delete')} aria-label={t('docEdit.delete')} className="flex h-7 w-7 items-center justify-center rounded-md text-gray-400 dark:text-gray-500 hover:bg-red-50 dark:hover:bg-red-950/40 hover:text-red-500 dark:hover:text-red-400 transition-colors">
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  <tr className="border-t-2 border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-800/50 text-sm font-semibold">
                    <td className="px-4 py-3 text-gray-900 dark:text-gray-100" colSpan={4 + (showSize ? 1 : 0) + (showColor ? 1 : 0)}>
                      {t('stockCount.detail.totals')} <span className="ml-1 text-xs font-normal text-gray-500 dark:text-gray-400">({shown.length})</span>
                    </td>
                    <td className="px-4 py-3 text-right tabular-nums whitespace-nowrap text-red-600 dark:text-red-400">{formatQty(totalQty)}</td>
                    <td className="px-4 py-3 text-right tabular-nums whitespace-nowrap text-red-600 dark:text-red-400">{formatPrice(totalSum)}</td>
                    <td colSpan={2} />
                  </tr>
                </tfoot>
              </table>
            </div>
            <Pagination currentPage={page} totalPages={totalPages} totalItems={entries.length} itemsPerPage={ITEMS_PER_PAGE} onPageChange={setPage} />
          </>
        )}
      </div>

      <Dialog open={!!edit} onOpenChange={o => { if (!o) setEdit(null) }}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader><DialogTitle>{t('brak.editTitle')}</DialogTitle></DialogHeader>
          {edit && (
            <div className="space-y-3">
              <p className="text-sm font-medium text-gray-900 dark:text-gray-100">{edit.name}</p>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="mb-1 block text-[13px] font-medium text-gray-700 dark:text-gray-300">{t('brak.table.quantity')}</label>
                  <input value={edit.qty} inputMode="decimal" onChange={ev => setEdit(f => f && ({ ...f, qty: cleanQtyInput(ev.target.value) }))} className="h-9 w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 text-sm text-gray-900 dark:text-gray-100 outline-none focus:border-gray-400 dark:focus:border-gray-500 tabular-nums" />
                </div>
                <div>
                  <label className="mb-1 block text-[13px] font-medium text-gray-700 dark:text-gray-300">{t('brak.table.date')}</label>
                  <DateInput value={edit.date} onChange={ev => setEdit(f => f && ({ ...f, date: ev.target.value }))} className="h-9 w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 text-sm text-gray-900 dark:text-gray-100 outline-none focus:border-gray-400 dark:focus:border-gray-500" />
                </div>
              </div>
              {testersOn && (
                <div className="flex w-fit items-center gap-0.5 rounded-lg bg-gray-100 dark:bg-gray-800 p-1">
                  {(['brak', 'tester'] as const).map(k => (
                    <button key={k} type="button" onClick={() => setEdit(f => f && ({ ...f, kind: k }))}
                      className={cn('h-8 rounded-md border px-3 text-[12.5px] font-medium transition-colors',
                        edit.kind === k ? 'bg-white dark:bg-gray-900 shadow-sm border-gray-100 dark:border-gray-700 text-gray-900 dark:text-gray-100' : 'border-transparent text-gray-500 dark:text-gray-400')}>
                      {t(k === 'brak' ? 'perfume.kindBrak' : 'perfume.kindTester')}
                    </button>
                  ))}
                </div>
              )}
              <div>
                <label className="mb-1 block text-[13px] font-medium text-gray-700 dark:text-gray-300">{t('brak.table.reason')}</label>
                <input value={edit.note} onChange={ev => setEdit(f => f && ({ ...f, note: ev.target.value }))} className="h-9 w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 text-sm text-gray-900 dark:text-gray-100 outline-none focus:border-gray-400 dark:focus:border-gray-500" />
              </div>
              <div>
                <label className="mb-1 block text-[13px] font-medium text-gray-700 dark:text-gray-300">{t('brak.costNote')}</label>
                <input value={edit.price} inputMode="decimal" onChange={ev => setEdit(f => f && ({ ...f, price: ev.target.value.replace(/[^0-9.,\s]/g, '') }))} className="h-9 w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 text-sm text-gray-900 dark:text-gray-100 outline-none focus:border-gray-400 dark:focus:border-gray-500 tabular-nums" />
              </div>
              <p className="rounded-lg bg-gray-50 dark:bg-gray-800/60 px-3 py-2 text-[12.5px] text-gray-600 dark:text-gray-300">
                {t('brak.table.total')}: <span className="font-semibold tabular-nums text-red-600 dark:text-red-400">{formatPrice(Math.round((parseQty(edit.qty) || 0) * (Number(edit.price.replace(/\s/g, '').replace(',', '.')) || 0) * 100) / 100)}</span>
              </p>
            </div>
          )}
          <DialogFooter>
            <button type="button" onClick={() => setEdit(null)} className="rounded-lg border border-gray-200 dark:border-gray-700 px-4 py-2 text-sm font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors">{t('common.cancel')}</button>
            <button type="button" disabled={editSaving} onClick={saveEdit} className="flex items-center gap-2 rounded-lg bg-slate-900 hover:bg-slate-800 px-4 py-2 text-sm font-medium text-white transition-colors disabled:opacity-50">
              {editSaving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}{t('common.save')}
            </button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
