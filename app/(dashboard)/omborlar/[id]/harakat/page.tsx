'use client'

// Ombor harakati: per warehouse and period, every variant's opening balance,
// what came in and went out, and the closing balance (retail_stock_movement,
// migration 20261125000002). The table is compact (opening / in / out /
// closing / value); per-kind columns are optional in the table settings.
// A row opens the variant's documents with the running balance
// (retail_stock_movement_docs).

import { useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import { useParams, useRouter } from 'next/navigation'
import { ArrowLeft, Download, History, Loader2 } from 'lucide-react'
import { toast } from '@/lib/toast'
import { createClient } from '@/lib/supabase/client'
import { untypedRpc } from '@/lib/approvals'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { useCurrency } from '@/lib/currency/CurrencyContext'
import { DataTable, FilterSearchInput, filterControlCls, toolbarExportCls, type DataTableColumn, type DataTableFilter } from '@/components/ui/data-table'
import { DateRangeFilter, type DateRangeValue } from '@/components/ui/date-range-filter'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { downloadCsv } from '@/components/reports/ReportKit'
import { formatQty } from '@/lib/qty'
import { unitLabel } from '@/lib/units'
import { formatDate } from '@/lib/utils/formatters'
import { localYmd } from '@/lib/utils/date'
import { cn } from '@/lib/utils'
import type { TranslationKey } from '@/lib/i18n/translations'

const IN_KINDS = ['in_purchase', 'in_return', 'in_transfer', 'in_count', 'in_opening'] as const
const OUT_KINDS = ['out_sale', 'out_writeoff', 'out_transfer', 'out_supplier', 'out_count', 'out_manual'] as const
type Kind = typeof IN_KINDS[number] | typeof OUT_KINDS[number]

const KIND_LABEL: Record<Kind, TranslationKey> = {
  in_purchase: 'stockMove.kind.in_purchase',
  in_return: 'stockMove.kind.in_return',
  in_transfer: 'stockMove.kind.in_transfer',
  in_count: 'stockMove.kind.in_count',
  in_opening: 'stockMove.kind.in_opening',
  out_sale: 'stockMove.kind.out_sale',
  out_writeoff: 'stockMove.kind.out_writeoff',
  out_transfer: 'stockMove.kind.out_transfer',
  out_supplier: 'stockMove.kind.out_supplier',
  out_count: 'stockMove.kind.out_count',
  out_manual: 'stockMove.kind.out_manual',
}

interface MoveRow extends Record<Kind, number> {
  id: string
  name: string
  variant: string
  category: string
  unit: string
  cost: number
  opening: number
  closing: number
  inTotal: number
  outTotal: number
}

interface DocRow { day: string; kind: Kind; qty: number; balance: number; doc_no: number | null; counterparty: string | null; note: string | null; ref_id: string }

const n = (v: unknown) => Number(v) || 0
const monthStart = () => { const d = new Date(); return localYmd(new Date(d.getFullYear(), d.getMonth(), 1)) }

export default function WarehouseMovementPage() {
  const { t, language } = useLanguage()
  const { formatPrice } = useCurrency()
  const router = useRouter()
  const { id } = useParams<{ id: string }>()

  const [warehouses, setWarehouses] = useState<{ id: string; name: string }[]>([])
  const [range, setRange] = useState<DateRangeValue | null>(() => ({ from: monthStart(), to: localYmd() }))
  const [rows, setRows] = useState<MoveRow[]>([])
  const [loading, setLoading] = useState(true)
  const [search, setSearch] = useState('')
  const [group, setGroup] = useState('all')
  const [onlyMoved, setOnlyMoved] = useState(true)
  const [open, setOpen] = useState<MoveRow | null>(null)
  const [docs, setDocs] = useState<DocRow[] | null>(null)

  const from = range?.from ?? monthStart()
  const to = range?.to ?? localYmd()

  useEffect(() => {
    createClient().from('warehouses').select('id, name').order('created_at').then(({ data }) => setWarehouses((data ?? []) as { id: string; name: string }[]))
  }, [])

  useEffect(() => {
    let alive = true
    setLoading(true)
    untypedRpc(createClient(), 'retail_stock_movement', { p_warehouse_id: id, p_from: from, p_to: to }).then(({ data, error }) => {
      if (!alive) return
      setLoading(false)
      if (error) { toast.error(t('common.error')); setRows([]); return }
      const list = ((data ?? []) as Record<string, unknown>[]).map<MoveRow>(r => {
        const kinds = Object.fromEntries([...IN_KINDS, ...OUT_KINDS].map(k => [k, n(r[k])])) as Record<Kind, number>
        return {
          ...kinds,
          id: String(r.product_size_id),
          name: String(r.product_name ?? ''),
          variant: [r.size && r.size !== '-' ? String(r.size) : '', r.color ? String(r.color) : ''].filter(Boolean).join(' · '),
          category: String(r.category ?? ''),
          unit: String(r.unit ?? 'dona'),
          cost: n(r.purchase_price),
          opening: n(r.opening),
          closing: n(r.closing),
          inTotal: IN_KINDS.reduce((s, k) => s + kinds[k], 0),
          outTotal: OUT_KINDS.reduce((s, k) => s + kinds[k], 0),
        }
      })
      setRows(list)
    })
    return () => { alive = false }
  }, [id, from, to, t])

  // Documents of the opened variant.
  useEffect(() => {
    if (!open) { setDocs(null); return }
    let alive = true
    setDocs(null)
    untypedRpc(createClient(), 'retail_stock_movement_docs', { p_warehouse_id: id, p_product_size_id: open.id, p_from: from, p_to: to }).then(({ data, error }) => {
      if (!alive) return
      if (error) { toast.error(t('common.error')); setDocs([]); return }
      setDocs(((data ?? []) as Record<string, unknown>[]).map(d => ({
        day: String(d.day).slice(0, 10), kind: d.kind as Kind, qty: n(d.qty), balance: n(d.balance),
        doc_no: d.doc_no === null ? null : n(d.doc_no), counterparty: (d.counterparty as string | null) || null,
        note: (d.note as string | null) || null, ref_id: String(d.ref_id),
      })))
    })
    return () => { alive = false }
  }, [open, id, from, to, t])

  const groups = useMemo(() => Array.from(new Set(rows.map(r => r.category).filter(Boolean))).sort(), [rows])
  const filtered = useMemo(() => {
    let list = rows
    if (onlyMoved) list = list.filter(r => r.inTotal !== 0 || r.outTotal !== 0 || r.opening !== 0 || r.closing !== 0)
    if (group !== 'all') list = list.filter(r => r.category === group)
    const q = search.trim().toLowerCase()
    if (q) list = list.filter(r => r.name.toLowerCase().includes(q) || r.variant.toLowerCase().includes(q))
    return list
  }, [rows, onlyMoved, group, search])

  const unit = (r: MoveRow) => unitLabel(r.unit, language)
  const qty = (v: number, r?: MoveRow) => (v === 0 ? '—' : `${formatQty(v)}${r ? ` ${unit(r)}` : ''}`)
  const sumQty = (pick: (r: MoveRow) => number) => (list: MoveRow[]) => formatQty(list.reduce((s, r) => s + pick(r), 0))

  const columns: DataTableColumn<MoveRow>[] = [
    {
      id: 'product', label: t('stockMove.product'), hideable: false, maxWidth: 320, sortValue: r => r.name,
      render: r => (
        <div className="min-w-0">
          <p className="truncate font-medium text-gray-900 dark:text-gray-100">{r.name}</p>
          {(r.variant || r.category) && <p className="truncate text-[11.5px] text-gray-400 dark:text-gray-500">{[r.variant, r.category].filter(Boolean).join(' · ')}</p>}
        </div>
      ),
      title: r => [r.name, r.variant].filter(Boolean).join(' · '),
    },
    { id: 'opening', label: t('stockMove.opening'), align: 'right', className: 'tabular-nums text-gray-600 dark:text-gray-400', sortValue: r => r.opening, render: r => qty(r.opening, r), sum: sumQty(r => r.opening) },
    {
      id: 'in', label: t('stockMove.in'), align: 'right', sortValue: r => r.inTotal, sum: sumQty(r => r.inTotal),
      render: r => <span className={cn('tabular-nums', r.inTotal > 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-gray-300 dark:text-gray-600')}>{r.inTotal > 0 ? `+${formatQty(r.inTotal)}` : '—'}</span>,
    },
    ...IN_KINDS.map<DataTableColumn<MoveRow>>(k => ({
      id: k, label: t(KIND_LABEL[k]), align: 'right', defaultVisible: false, className: 'tabular-nums text-gray-500 dark:text-gray-400',
      sortValue: r => r[k], render: r => qty(r[k]), sum: sumQty(r => r[k]),
    })),
    {
      id: 'out', label: t('stockMove.out'), align: 'right', sortValue: r => r.outTotal, sum: sumQty(r => r.outTotal),
      render: r => <span className={cn('tabular-nums', r.outTotal > 0 ? 'text-red-600 dark:text-red-400' : 'text-gray-300 dark:text-gray-600')}>{r.outTotal > 0 ? `−${formatQty(r.outTotal)}` : '—'}</span>,
    },
    ...OUT_KINDS.map<DataTableColumn<MoveRow>>(k => ({
      id: k, label: t(KIND_LABEL[k]), align: 'right', defaultVisible: false, className: 'tabular-nums text-gray-500 dark:text-gray-400',
      sortValue: r => r[k], render: r => qty(r[k]), sum: sumQty(r => r[k]),
    })),
    {
      id: 'closing', label: t('stockMove.closing'), align: 'right', sortValue: r => r.closing, sum: sumQty(r => r.closing),
      render: r => <span className={cn('tabular-nums font-medium', r.closing < 0 ? 'text-red-600 dark:text-red-400' : 'text-gray-900 dark:text-gray-100')}>{formatQty(r.closing)} <span className="text-[11px] font-normal text-gray-400">{unit(r)}</span></span>,
    },
    {
      id: 'value', label: t('stockMove.value'), align: 'right', className: 'tabular-nums text-gray-600 dark:text-gray-400',
      sortValue: r => r.closing * r.cost, render: r => formatPrice(r.closing * r.cost),
      sum: list => formatPrice(list.reduce((s, r) => s + r.closing * r.cost, 0)),
    },
  ]

  const filters: DataTableFilter[] = [
    { id: 'period', label: t('stockMove.period'), render: () => <DateRangeFilter value={range} onChange={setRange} className="w-full" /> },
    {
      id: 'group', label: t('stockMove.group'), render: () => (
        <select value={group} onChange={e => setGroup(e.target.value)} className={filterControlCls}>
          <option value="all">{t('stockMove.allGroups')}</option>
          {groups.map(g => <option key={g} value={g}>{g}</option>)}
        </select>
      ),
    },
    {
      id: 'moved', label: t('stockMove.show'), render: () => (
        <select value={onlyMoved ? 'moved' : 'all'} onChange={e => setOnlyMoved(e.target.value === 'moved')} className={filterControlCls}>
          <option value="moved">{t('stockMove.onlyMoved')}</option>
          <option value="all">{t('stockMove.allProducts')}</option>
        </select>
      ),
    },
    { id: 'search', label: t('dataTable.search'), wide: true, render: () => <FilterSearchInput value={search} onChange={setSearch} placeholder={t('stockMove.search')} /> },
  ]

  function exportCsv() {
    const kinds = [...IN_KINDS, ...OUT_KINDS]
    downloadCsv(`ombor_harakati_${from}_${to}`,
      [t('stockMove.product'), t('stockMove.variant'), t('stockMove.group'), t('stockMove.opening'), ...kinds.map(k => t(KIND_LABEL[k])), t('stockMove.in'), t('stockMove.out'), t('stockMove.closing'), t('stockMove.value')],
      filtered.map(r => [r.name, r.variant, r.category, String(r.opening), ...kinds.map(k => String(r[k])), String(r.inTotal), String(r.outTotal), String(r.closing), String(Math.round(r.closing * r.cost))]))
  }

  // Breakdown of the opened variant by kind (only non-zero kinds).
  const breakdown = open ? [...IN_KINDS, ...OUT_KINDS].filter(k => open[k] !== 0) : []

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-start gap-3">
          <Link href={`/omborlar/${id}`} className="mt-0.5 flex h-8 w-8 items-center justify-center rounded-lg border border-gray-200 dark:border-gray-700 text-gray-500 hover:text-gray-900 dark:hover:text-gray-100 transition-colors" aria-label={t('stockMove.back')}>
            <ArrowLeft className="h-4 w-4" />
          </Link>
          <div>
            <h1 className="sr-only">{t('stockMove.title')}</h1>
            <p className="text-sm text-gray-500 dark:text-gray-400">{t('stockMove.subtitle')}</p>
          </div>
        </div>
        {warehouses.length > 1 && (
          <select value={id} onChange={e => router.push(`/omborlar/${e.target.value}/harakat`)} className={cn(filterControlCls, 'w-56')} aria-label={t('stockMove.warehouse')}>
            {warehouses.map(w => <option key={w.id} value={w.id}>{w.name}</option>)}
          </select>
        )}
      </div>

      <DataTable
        tableId="stock-movement"
        rows={filtered}
        columns={columns}
        getRowId={r => r.id}
        loading={loading}
        emptyIcon={History}
        emptyText={t('stockMove.empty')}
        onRowClick={r => setOpen(r)}
        totals
        pageSize={50}
        resetKey={`${from}|${to}|${group}|${onlyMoved}|${search}`}
        toolbarLeft={
          <button onClick={exportCsv} disabled={filtered.length === 0} className={toolbarExportCls}>
            <Download className="h-4 w-4" /> {t('stockMove.export')}
          </button>
        }
        filters={filters}
        onResetFilters={() => { setRange({ from: monthStart(), to: localYmd() }); setGroup('all'); setOnlyMoved(true); setSearch('') }}
        filtersActive={group !== 'all' || !onlyMoved || !!search}
      />
      <p className="text-[12px] text-gray-400 dark:text-gray-500">{t('stockMove.note')}</p>

      <Dialog open={open !== null} onOpenChange={o => { if (!o) setOpen(null) }}>
        <DialogContent className="flex h-[calc(100dvh-2rem)] w-[calc(100vw-2rem)] flex-col sm:max-w-[calc(100vw-2rem)]">
          <DialogHeader>
            <DialogTitle>{open ? [open.name, open.variant].filter(Boolean).join(' · ') : ''}</DialogTitle>
          </DialogHeader>
          {open && (
            <div className="flex min-h-0 flex-1 flex-col gap-3">
              <div className="flex flex-wrap items-center gap-x-5 gap-y-1 text-sm">
                <span className="text-gray-500 dark:text-gray-400">{t('stockMove.opening')}: <b className="tabular-nums text-gray-900 dark:text-gray-100">{formatQty(open.opening)}</b></span>
                <span className="text-gray-500 dark:text-gray-400">{t('stockMove.in')}: <b className="tabular-nums text-emerald-600 dark:text-emerald-400">{open.inTotal ? `+${formatQty(open.inTotal)}` : '—'}</b></span>
                <span className="text-gray-500 dark:text-gray-400">{t('stockMove.out')}: <b className="tabular-nums text-red-600 dark:text-red-400">{open.outTotal ? `−${formatQty(open.outTotal)}` : '—'}</b></span>
                <span className="text-gray-500 dark:text-gray-400">{t('stockMove.closing')}: <b className="tabular-nums text-gray-900 dark:text-gray-100">{formatQty(open.closing)}</b> {unit(open)}</span>
                {docs && <span className="text-gray-400 dark:text-gray-500">{docs.length} {t('stockMove.docsCount')}</span>}
              </div>
              {breakdown.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {breakdown.map(k => (
                    <span key={k} className={cn('rounded-full px-2 py-0.5 text-xs', k.startsWith('in_') ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-500/10 dark:text-emerald-400' : 'bg-red-50 text-red-700 dark:bg-red-500/10 dark:text-red-400')}>
                      {t(KIND_LABEL[k])}: {k.startsWith('in_') ? '+' : '−'}{formatQty(open[k])}
                    </span>
                  ))}
                </div>
              )}
              <div className="min-h-0 flex-1 overflow-auto rounded-lg border border-gray-100 dark:border-gray-800">
                <table className="w-full text-sm">
                  <thead className="sticky top-0 bg-gray-50 dark:bg-gray-800/80">
                    <tr className="text-left text-xs text-gray-500 dark:text-gray-400">
                      <th className="px-3 py-2 font-medium">{t('stockMove.date')}</th>
                      <th className="px-3 py-2 font-medium">{t('stockMove.type')}</th>
                      <th className="px-3 py-2 font-medium">{t('stockMove.counterparty')}</th>
                      <th className="px-3 py-2 text-right font-medium">{t('stockMove.qty')}</th>
                      <th className="px-3 py-2 text-right font-medium">{t('stockMove.balance')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {docs === null ? (
                      <tr><td colSpan={5} className="px-3 py-6 text-center"><Loader2 className="mx-auto h-4 w-4 animate-spin text-gray-300" /></td></tr>
                    ) : docs.length === 0 ? (
                      <tr><td colSpan={5} className="px-3 py-6 text-center text-gray-400">{t('stockMove.noDocs')}</td></tr>
                    ) : docs.map((d, i) => (
                      <tr key={`${d.ref_id}-${i}`} className="border-t border-gray-100 dark:border-gray-800">
                        <td className="px-3 py-2 tabular-nums text-gray-600 dark:text-gray-400 whitespace-nowrap">{formatDate(d.day)}</td>
                        <td className="px-3 py-2 text-gray-900 dark:text-gray-100 whitespace-nowrap">{t(KIND_LABEL[d.kind])}{d.doc_no ? <span className="ml-1 text-gray-400">#{d.doc_no}</span> : null}</td>
                        <td className="max-w-[480px] truncate px-3 py-2 text-gray-500 dark:text-gray-400" title={[d.counterparty, d.note].filter(Boolean).join(' · ')}>{d.counterparty || d.note || '—'}</td>
                        <td className={cn('px-3 py-2 text-right tabular-nums', d.qty > 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-red-600 dark:text-red-400')}>{d.qty > 0 ? '+' : '−'}{formatQty(Math.abs(d.qty))}</td>
                        <td className="px-3 py-2 text-right tabular-nums text-gray-900 dark:text-gray-100">{formatQty(d.balance)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  )
}
