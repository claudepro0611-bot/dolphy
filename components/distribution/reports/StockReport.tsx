'use client'

// Hisobotlar -> Ombor: dist_stock_report totals per warehouse (opening, in,
// out, closing, value); pick a warehouse to see its products.

import { useEffect, useMemo, useState } from 'react'
import { Warehouse } from 'lucide-react'
import { toast } from '@/lib/toast'
import { createClient } from '@/lib/supabase/client'
import { useDict, useDistError } from '@/lib/dist/i18n'
import { db, fmtMoney, fmtQty } from '@/lib/distribution'
import { DataTable, type DataTableColumn } from '@/components/ui/data-table'
import { Select, exportXlsx, nameMap, useDistRefs } from '@/components/distribution/kit'
import { ExcelButton, n } from '@/components/distribution/finance/common'

const D = {
  uz: {
    warehouse: 'Ombor', product: 'Mahsulot', opening: 'Boshida', in: 'Kirim', out: 'Chiqim', closing: 'Oxirida', value: 'Qiymati', products: 'Mahsulotlar',
    allWh: 'Barcha omborlar (jami)', empty: "Harakat yo'q", sheetWh: 'Omborlar', sheetPr: 'Mahsulotlar',
    hint: "Miqdorlar ombor harakatlaridan; qiymat = oxirgi qoldiq × joriy o'rtacha tannarx.",
  },
  ru: {
    warehouse: 'Склад', product: 'Товар', opening: 'На начало', in: 'Приход', out: 'Расход', closing: 'На конец', value: 'Стоимость', products: 'Товары',
    allWh: 'Все склады (итого)', empty: 'Движений нет', sheetWh: 'Склады', sheetPr: 'Товары',
    hint: 'Количества по движениям склада; стоимость = конечный остаток × текущая средняя себестоимость.',
  },
  en: {
    warehouse: 'Warehouse', product: 'Product', opening: 'Opening', in: 'In', out: 'Out', closing: 'Closing', value: 'Value', products: 'Products',
    allWh: 'All warehouses (totals)', empty: 'No moves', sheetWh: 'Warehouses', sheetPr: 'Products',
    hint: 'Quantities from stock moves; value = closing qty × current average cost.',
  },
} as const

interface R { warehouseId: string; productId: string; opening: number; qtyIn: number; qtyOut: number; closing: number; value: number }
interface Agg { key: string; name: string; opening: number; qtyIn: number; qtyOut: number; closing: number; value: number; count?: number }

export function StockReport({ from, to }: { from: string; to: string }) {
  const d = useDict(D)
  const err = useDistError()
  const { refs } = useDistRefs(['warehouses', 'products'])
  const [rows, setRows] = useState<R[]>([])
  const [loading, setLoading] = useState(true)
  const [wh, setWh] = useState('')

  useEffect(() => {
    let alive = true
    setLoading(true)
    void db(createClient()).rpc('dist_stock_report', { p_from: from, p_to: to, p_warehouse: null }).then(({ data, error }: { data: unknown; error: { message: string } | null }) => {
      if (!alive) return
      setLoading(false)
      if (error) { toast.error(err(error)); return }
      type Row = { warehouse_id: string; product_id: string; opening: number; qty_in: number; qty_out: number; closing: number; value: number }
      setRows(((data ?? []) as Row[]).map(x => ({ warehouseId: x.warehouse_id, productId: x.product_id, opening: n(x.opening), qtyIn: n(x.qty_in), qtyOut: n(x.qty_out), closing: n(x.closing), value: n(x.value) })))
    })
    return () => { alive = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [from, to])

  const whName = useMemo(() => nameMap(refs.warehouses), [refs.warehouses])
  const prName = useMemo(() => nameMap(refs.products), [refs.products])

  const data: Agg[] = useMemo(() => {
    if (wh) {
      return rows.filter(r => r.warehouseId === wh).map(r => ({ key: r.productId, name: prName.get(r.productId) ?? '—', opening: r.opening, qtyIn: r.qtyIn, qtyOut: r.qtyOut, closing: r.closing, value: r.value }))
        .sort((a, b) => a.name.localeCompare(b.name))
    }
    const m = new Map<string, Agg>()
    for (const r of rows) {
      if (!m.has(r.warehouseId)) m.set(r.warehouseId, { key: r.warehouseId, name: whName.get(r.warehouseId) ?? '—', opening: 0, qtyIn: 0, qtyOut: 0, closing: 0, value: 0, count: 0 })
      const a = m.get(r.warehouseId)!
      a.opening += r.opening; a.qtyIn += r.qtyIn; a.qtyOut += r.qtyOut; a.closing += r.closing; a.value += r.value
      if (r.closing > 0) a.count = (a.count ?? 0) + 1
    }
    return [...m.values()].sort((a, b) => b.value - a.value)
  }, [rows, wh, whName, prName])

  const q = (get: (r: Agg) => number) => (list: Agg[]) => fmtQty(list.reduce((s, r) => s + get(r), 0))
  const columns: DataTableColumn<Agg>[] = [
    { id: 'name', label: wh ? d.product : d.warehouse, render: r => r.name, sortValue: r => r.name, hideable: false, className: 'font-medium text-gray-900 dark:text-gray-100' },
    ...(!wh ? [{ id: 'count', label: d.products, align: 'right' as const, render: (r: Agg) => r.count ?? 0, sortValue: (r: Agg) => r.count ?? 0, className: 'tabular-nums' }] : []),
    { id: 'opening', label: d.opening, align: 'right', render: r => fmtQty(r.opening), sortValue: r => r.opening, className: 'tabular-nums', sum: q(r => r.opening) },
    { id: 'in', label: d.in, align: 'right', render: r => fmtQty(r.qtyIn), sortValue: r => r.qtyIn, className: 'tabular-nums text-emerald-600 dark:text-emerald-400', sum: q(r => r.qtyIn) },
    { id: 'out', label: d.out, align: 'right', render: r => fmtQty(r.qtyOut), sortValue: r => r.qtyOut, className: 'tabular-nums text-red-600 dark:text-red-400', sum: q(r => r.qtyOut) },
    { id: 'closing', label: d.closing, align: 'right', render: r => fmtQty(r.closing), sortValue: r => r.closing, className: 'tabular-nums font-medium', sum: q(r => r.closing) },
    { id: 'value', label: d.value, align: 'right', render: r => fmtMoney(r.value), sortValue: r => r.value, className: 'tabular-nums', sum: list => fmtMoney(list.reduce((s, r) => s + r.value, 0)) },
  ]

  function excel() {
    const whRows = new Map<string, Agg>()
    for (const r of rows) {
      const a = whRows.get(r.warehouseId) ?? { key: r.warehouseId, name: whName.get(r.warehouseId) ?? '', opening: 0, qtyIn: 0, qtyOut: 0, closing: 0, value: 0 }
      a.opening += r.opening; a.qtyIn += r.qtyIn; a.qtyOut += r.qtyOut; a.closing += r.closing; a.value += r.value
      whRows.set(r.warehouseId, a)
    }
    exportXlsx(`ombor-${from}-${to}`, [
      { name: d.sheetWh, rows: [...whRows.values()].map(a => ({ [d.warehouse]: a.name, [d.opening]: a.opening, [d.in]: a.qtyIn, [d.out]: a.qtyOut, [d.closing]: a.closing, [d.value]: a.value })) },
      { name: d.sheetPr, rows: rows.filter(r => !wh || r.warehouseId === wh).map(r => ({ [d.warehouse]: whName.get(r.warehouseId) ?? '', [d.product]: prName.get(r.productId) ?? '', [d.opening]: r.opening, [d.in]: r.qtyIn, [d.out]: r.qtyOut, [d.closing]: r.closing, [d.value]: r.value })) },
    ])
  }

  return (
    <DataTable
      tableId={wh ? 'dist-rep-stock-products' : 'dist-rep-stock'} rows={data} columns={columns} getRowId={r => r.key} loading={loading} totals resetKey={`${from}|${to}|${wh}`}
      emptyIcon={Warehouse} emptyText={d.empty} onRowClick={wh ? undefined : r => setWh(r.key)}
      toolbarLeft={<div className="flex flex-wrap items-center gap-2">
        <Select value={wh} onChange={setWh} placeholder={d.allWh} options={refs.warehouses.map(w => ({ value: w.id, label: w.name }))} className="w-56" />
        <ExcelButton onClick={excel} disabled={!rows.length} />
      </div>}
      beforeTable={<p className="text-xs text-gray-500 dark:text-gray-400">{d.hint}</p>}
    />
  )
}
