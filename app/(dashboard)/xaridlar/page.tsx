'use client'

import { useEffect, useMemo, useState } from 'react'
import { Download, PackagePlus } from 'lucide-react'
import { createClient } from '@/lib/supabase/client'
import { fetchAllRows } from '@/lib/supabase/helpers'
import { readPageCache, writePageCache } from '@/lib/pageCache'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { useCurrency } from '@/lib/currency/CurrencyContext'
import { formatDate } from '@/lib/utils/formatters'
import { tashkentTime } from '@/lib/utils/date'
import { DateRangeFilter, type DateRangeValue } from '@/components/ui/date-range-filter'
import { SearchSelect } from '@/components/ui/SearchSelect'
import { DataTable, FilterSearchInput, RowActionButton, toolbarExportCls, type DataTableColumn, type DataTableFilter } from '@/components/ui/data-table'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { downloadCsv, monthToDate } from '@/components/reports/ReportKit'
import { entryAmount, fetchSuppliers, type Supplier } from '@/lib/suppliers'
import { eqBranch, useWarehouseScope } from '@/lib/branchStock'

interface EntryRow {
  id: string
  product_name: string | null
  size: string | null
  color: string | null
  quantity: number
  purchase_price: number | null
  selling_price: number | null
  total_amount: number | null
  supplier: string | null
  supplier_id: string | null
  date: string
  created_at: string
  note: string | null
  product_size_id: string | null
}

/** One kirim save = one purchase document (rows share supplier + timestamp). */
interface Doc {
  key: string
  at: string
  supplierId: string | null
  supplierName: string
  warehouses: string
  note: string
  rows: EntryRow[]
  qty: number
  sum: number
}

const NO_SUPPLIER = '__none__'
const PAGE_SIZE = 50
const variantOf = (e: EntryRow) => [e.color, e.size].filter(Boolean).join(' / ')
const fmtQty = (n: number) => new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 3 }).format(n)

export default function PurchasesPage() {
  const { t } = useLanguage()
  const { formatPrice } = useCurrency()

  const [range, setRange] = useState<DateRangeValue | null>(monthToDate)
  const [supplierFilter, setSupplierFilter] = useState('')
  const [loading, setLoading] = useState(true)
  const [entries, setEntries] = useState<EntryRow[]>([])
  const [suppliers, setSuppliers] = useState<Supplier[]>([])
  const [warehouseOf, setWarehouseOf] = useState<Map<string, string>>(new Map())
  // Clicked purchase document → its lines open in a dialog.
  const [selected, setSelected] = useState<Doc | null>(null)
  const [search, setSearch] = useState('')
  const { label: warehouseLabel, activeBranchId } = useWarehouseScope()

  useEffect(() => {
    let cancelled = false
    ;(async () => {
      const cacheKey = `xaridlar|lookups|${activeBranchId ?? ''}`
      const cached = readPageCache<{ suppliers: Supplier[]; warehouseOf: [string, string][] }>(cacheKey)
      if (cached) { setSuppliers(cached.suppliers); setWarehouseOf(new Map(cached.warehouseOf)) }
      const supabase = createClient()
      const [list, sizesRes, whRes] = await Promise.all([
        fetchSuppliers(supabase),
        fetchAllRows<{ id: string; warehouse_id: string | null }>((from, to) => supabase.from('product_sizes').select('id, warehouse_id').order('id').range(from, to)),
        supabase.from('warehouses').select('id, name, branch_id'),
      ])
      if (cancelled) return
      setSuppliers(list)
      const whName = new Map(((whRes.data ?? []) as { id: string; name: string; branch_id: string | null }[]).map(w => [w.id, warehouseLabel(w)]))
      const whEntries = sizesRes.data.map(s => [s.id, (s.warehouse_id && whName.get(s.warehouse_id)) || '—'] as [string, string])
      setWarehouseOf(new Map(whEntries))
      if (!sizesRes.error && !whRes.error) writePageCache(cacheKey, { suppliers: list, warehouseOf: whEntries })
    })()
    return () => { cancelled = true }
  }, [warehouseLabel, activeBranchId])

  useEffect(() => {
    let cancelled = false
    ;(async () => {
      // Rows per period + supplier + branch: shown at once on return, refreshed in the background.
      const cacheKey = `xaridlar|${range?.from ?? ''}|${range?.to ?? ''}|${supplierFilter}|${activeBranchId ?? ''}`
      const cached = readPageCache<EntryRow[]>(cacheKey)
      setSelected(null)
      if (cached) { setEntries(cached); setLoading(false) } else setLoading(true)
      const supabase = createClient()
      const { data, error } = await fetchAllRows<EntryRow>((from, to) => {
        let q = eqBranch(supabase.from('stock_in_entries')
          .select('id, product_name, size, color, quantity, purchase_price, selling_price, total_amount, supplier, supplier_id, date, created_at, note, product_size_id')
          .eq('entry_type', 'purchase'), activeBranchId)
        if (range) q = q.gte('date', range.from).lte('date', `${range.to}T23:59:59`)
        if (supplierFilter === NO_SUPPLIER) q = q.is('supplier_id', null)
        else if (supplierFilter) q = q.eq('supplier_id', supplierFilter)
        return q.order('id').range(from, to) as unknown as PromiseLike<{ data: EntryRow[] | null; error: unknown }>
      })
      if (cancelled) return
      setEntries(data)
      if (!error) writePageCache(cacheKey, data)
      setLoading(false)
    })()
    return () => { cancelled = true }
  }, [range, supplierFilter, activeBranchId])

  const supplierName = useMemo(() => new Map(suppliers.map(s => [s.id, s.name])), [suppliers])

  const docs = useMemo<Doc[]>(() => {
    const map = new Map<string, EntryRow[]>()
    for (const e of entries) {
      const k = `${e.supplier_id ?? e.supplier ?? ''}|${e.date}|${e.created_at.slice(0, 19)}`
      const arr = map.get(k)
      if (arr) arr.push(e)
      else map.set(k, [e])
    }
    return Array.from(map.entries()).map(([key, rows]) => {
      const first = rows[0]
      return {
        key,
        at: first.date.length > 10 ? first.date : `${first.date}T${tashkentTime(first.created_at)}`,
        supplierId: first.supplier_id,
        supplierName: (first.supplier_id && supplierName.get(first.supplier_id)) || first.supplier?.trim() || t('suppliersPage.withoutSupplier'),
        warehouses: Array.from(new Set(rows.map(r => (r.product_size_id && warehouseOf.get(r.product_size_id)) || '—'))).join(', '),
        note: first.note ?? '',
        rows,
        qty: rows.reduce((s, r) => s + Number(r.quantity), 0),
        sum: rows.reduce((s, r) => s + entryAmount(r), 0),
      }
    }).sort((a, b) => b.at.localeCompare(a.at))
  }, [entries, supplierName, warehouseOf, t])

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    if (!q) return docs
    return docs.filter(d => d.supplierName.toLowerCase().includes(q) || d.note.toLowerCase().includes(q) || d.rows.some(r => (r.product_name ?? '').toLowerCase().includes(q)))
  }, [docs, search])

  function exportCsv() {
    downloadCsv('xaridlar', [t('suppliersPage.date'), t('suppliersPage.supplier'), t('suppliersPage.product'), t('kirimReport.variant'), t('suppliersPage.warehouse'), t('suppliersPage.qty'), t('suppliersPage.price'), t('kirimReport.sellingPrice'), t('suppliersPage.sum')],
      filtered.flatMap(d => d.rows.map(e => [
        `${d.at.slice(0, 10)} ${d.at.slice(11, 16)}`, d.supplierName, e.product_name ?? '', variantOf(e),
        (e.product_size_id && warehouseOf.get(e.product_size_id)) || '', e.quantity, Number(e.purchase_price ?? 0), Number(e.selling_price ?? 0), Math.round(entryAmount(e)),
      ])))
  }

  const options = [
    { value: '', label: t('suppliersPage.allSuppliers') },
    ...suppliers.map(s => ({ value: s.id, label: s.name, sublabel: s.phone || undefined })),
    { value: NO_SUPPLIER, label: t('suppliersPage.withoutSupplier') },
  ]

  const columns: DataTableColumn<Doc>[] = [
    {
      id: 'date', label: t('aktSverka.dateTime'), sortValue: d => d.at, className: 'tabular-nums whitespace-nowrap',
      render: d => <>{formatDate(d.at.slice(0, 10))} <span className="text-gray-400">{d.at.slice(11, 16)}</span></>,
      title: d => `${formatDate(d.at.slice(0, 10))} ${d.at.slice(11, 16)}`,
    },
    {
      id: 'supplier', label: t('suppliersPage.supplier'), sortValue: d => d.supplierName, maxWidth: 220, hideable: false, title: d => d.supplierName,
      render: d => <span className={d.supplierId ? 'text-gray-900 dark:text-gray-100' : 'text-gray-400 dark:text-gray-500'}>{d.supplierName}</span>,
    },
    { id: 'warehouse', label: t('suppliersPage.warehouse'), render: d => d.warehouses, sortValue: d => d.warehouses, maxWidth: 200, className: 'text-gray-500 dark:text-gray-400' },
    { id: 'qty', label: t('suppliersPage.qty'), align: 'right', render: d => fmtQty(d.qty), sortValue: d => d.qty, className: 'tabular-nums', defaultVisible: false, sum: list => fmtQty(list.reduce((s, d) => s + d.qty, 0)) },
    { id: 'sum', label: t('suppliersPage.sum'), align: 'right', render: d => formatPrice(d.sum), sortValue: d => d.sum, className: 'tabular-nums font-medium text-gray-900 dark:text-gray-100', sum: list => formatPrice(list.reduce((s, d) => s + d.sum, 0)) },
    { id: 'note', label: t('suppliersPage.note'), render: d => d.note || '—', sortValue: d => d.note, maxWidth: 220, defaultVisible: false, className: 'text-gray-500 dark:text-gray-400' },
  ]

  const filters: DataTableFilter[] = [
    { id: 'date', label: t('suppliersPage.date'), render: () => <DateRangeFilter value={range} onChange={setRange} className="w-full" /> },
    { id: 'supplier', label: t('suppliersPage.supplier'), render: () => <SearchSelect options={options} value={supplierFilter} onChange={setSupplierFilter} placeholder={t('suppliersPage.allSuppliers')} /> },
    { id: 'search', label: t('dataTable.search'), wide: true, render: () => <FilterSearchInput value={search} onChange={setSearch} placeholder={t('suppliersPage.docSearch')} /> },
  ]

  return (
    <div className="space-y-5">
      <h1 className="sr-only">{t('suppliersPage.purchasesTitle')}</h1>

      <DataTable
        tableId="supplier-purchases"
        rows={filtered}
        columns={columns}
        getRowId={d => d.key}
        loading={loading}
        emptyIcon={PackagePlus}
        emptyText={t('suppliersPage.noPurchases')}
        onRowClick={d => setSelected(d)}
        selectable
        totals
        pageSize={PAGE_SIZE}
        resetKey={`${range?.from}|${range?.to}|${supplierFilter}|${search}|${activeBranchId ?? ''}`}
        actions={d => <RowActionButton kind="view" label={t('dataTable.view')} onClick={() => setSelected(d)} />}
        toolbarLeft={
          <button onClick={exportCsv} disabled={filtered.length === 0} className={toolbarExportCls}>
            <Download className="h-4 w-4" /> {t('reportsKit.export')}
          </button>
        }
        filters={filters}
        onResetFilters={() => { setRange(null); setSupplierFilter(''); setSearch('') }}
        filtersActive={!!range || !!supplierFilter || !!search}
      />

      <Dialog open={selected !== null} onOpenChange={open => { if (!open) setSelected(null) }}>
        <DialogContent className="sm:max-w-3xl">
          <DialogHeader>
            <DialogTitle>{t('aktSverka.typePurchase')}{selected ? ` · ${formatDate(selected.at.slice(0, 10))} ${selected.at.slice(11, 16)}` : ''}</DialogTitle>
          </DialogHeader>
          {selected && (
            <div className="space-y-4 text-sm">
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                <div className="rounded-lg bg-gray-50 dark:bg-gray-800/60 px-3 py-2.5">
                  <p className="text-xs text-gray-400 dark:text-gray-500">{t('suppliersPage.supplier')}</p>
                  <p className="mt-0.5 font-medium text-gray-900 dark:text-gray-100">{selected.supplierName}</p>
                </div>
                <div className="rounded-lg bg-gray-50 dark:bg-gray-800/60 px-3 py-2.5">
                  <p className="text-xs text-gray-400 dark:text-gray-500">{t('suppliersPage.warehouse')}</p>
                  <p className="mt-0.5 font-medium text-gray-900 dark:text-gray-100">{selected.warehouses}</p>
                </div>
                <div className="rounded-lg bg-gray-50 dark:bg-gray-800/60 px-3 py-2.5">
                  <p className="text-xs text-gray-400 dark:text-gray-500">{t('suppliersPage.qty')}</p>
                  <p className="mt-0.5 font-semibold tabular-nums text-gray-900 dark:text-gray-100">{fmtQty(selected.qty)}</p>
                </div>
                <div className="rounded-lg bg-gray-50 dark:bg-gray-800/60 px-3 py-2.5">
                  <p className="text-xs text-gray-400 dark:text-gray-500">{t('suppliersPage.sum')}</p>
                  <p className="mt-0.5 font-semibold tabular-nums text-gray-900 dark:text-gray-100">{formatPrice(selected.sum)}</p>
                </div>
              </div>
              {selected.note && (
                <p><span className="text-gray-400 dark:text-gray-500">{t('suppliersPage.note')}:</span> <span className="text-gray-900 dark:text-gray-100">{selected.note}</span></p>
              )}
              <div className="max-h-[55vh] overflow-y-auto rounded-lg border border-gray-100 dark:border-gray-800">
                <table className="w-full text-[13px]">
                  <thead className="sticky top-0 bg-white dark:bg-gray-900">
                    <tr className="border-b border-gray-100 dark:border-gray-800 text-gray-500 dark:text-gray-400">
                      <th className="px-3 py-2 text-left font-medium">{t('aktSverka.no')}</th>
                      <th className="px-3 py-2 text-left font-medium">{t('suppliersPage.product')}</th>
                      <th className="px-3 py-2 text-left font-medium">{t('kirimReport.variant')}</th>
                      <th className="px-3 py-2 text-right font-medium">{t('suppliersPage.qty')}</th>
                      <th className="px-3 py-2 text-right font-medium">{t('kirimReport.purchasePrice')}</th>
                      <th className="px-3 py-2 text-right font-medium">{t('kirimReport.sellingPrice')}</th>
                      <th className="px-3 py-2 text-right font-medium">{t('suppliersPage.sum')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {selected.rows.map((e, j) => (
                      <tr key={e.id} className="border-b border-gray-50 dark:border-gray-800/60 last:border-0">
                        <td className="px-3 py-2 text-gray-400 dark:text-gray-500">{j + 1}</td>
                        <td className="px-3 py-2 text-gray-900 dark:text-gray-100">{e.product_name ?? '—'}</td>
                        <td className="px-3 py-2 text-gray-500 dark:text-gray-400">{variantOf(e) || '—'}</td>
                        <td className="px-3 py-2 text-right tabular-nums">{fmtQty(Number(e.quantity))}</td>
                        <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap">{formatPrice(Number(e.purchase_price ?? 0))}</td>
                        <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap text-gray-500 dark:text-gray-400">{formatPrice(Number(e.selling_price ?? 0))}</td>
                        <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap font-medium text-gray-900 dark:text-gray-100">{formatPrice(entryAmount(e))}</td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr className="bg-gray-50 dark:bg-gray-800/50 font-semibold text-gray-900 dark:text-gray-100">
                      <td className="px-3 py-2" colSpan={3}>{t('reportsKit.total')}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{fmtQty(selected.qty)}</td>
                      <td colSpan={2} />
                      <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap">{formatPrice(selected.sum)}</td>
                    </tr>
                  </tfoot>
                </table>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  )
}
