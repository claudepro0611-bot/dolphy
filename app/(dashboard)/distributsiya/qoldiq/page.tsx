'use client'

import { Suspense, useCallback, useEffect, useMemo, useState } from 'react'
import { useSearchParams } from 'next/navigation'
import { Boxes, Download, Package } from 'lucide-react'
import { createClient } from '@/lib/supabase/client'
import { toast } from '@/lib/toast'
import { useDict, useDistError } from '@/lib/dist/i18n'
import {
  db, fetchAvail, fetchGroups, fetchProducts, fetchWarehouses, fmtMoney, fmtNum, fmtQty, tashkentToday,
  type DistGroup, type DistProduct, type DistWarehouse,
} from '@/lib/distribution'
import { DataTable, FilterSearchInput, filterControlCls, type DataTableColumn, type DataTableFilter } from '@/components/ui/data-table'
import { DateRange, Kpi, Page, PageHeader, Pill, Select, Tabs, btnOutline, exportXlsx, nameMap } from '@/components/distribution/kit'
import { MovesModal } from '@/components/distribution/catalog/MovesModal'
import { Check, productMatches, sumBy, useCatalogLabels } from '@/components/distribution/catalog/shared'

const D = {
  uz: {
    title: 'Qoldiq', subtitle: "Omborlar bo'yicha tovar qoldig'i va harakati", tabStock: 'Qoldiq', tabMoves: 'Harakat',
    allWh: 'Barcha omborlar', warehouse: 'Ombor', product: 'Mahsulot', code: 'Kodi', group: 'Guruh', unit: 'Birlik', qty: 'Qoldiq',
    reserved: 'Bron (yangi buyurtmalar)', available: 'Mavjud', avgCost: "O'rtacha tannarx", value: 'Qiymati', low: 'Kam qoldi',
    search: 'Qidirish', searchPh: 'Nomi, kodi yoki shtrix-kodi', all: 'Hammasi', noGroup: 'Guruhsiz', onlyStock: 'Faqat qoldig\'i borlar',
    lowOnly: 'Faqat kam qolganlar', empty: "Qoldiq yo'q", export: 'Excel', period: 'Davr', opening: 'Boshiga', in: 'Kirim', out: 'Chiqim', closing: 'Oxiriga',
    kpiProducts: 'Mahsulotlar', kpiQty: 'Jami miqdor', kpiValue: 'Qoldiq qiymati', kpiLow: 'Kam qolgan', noMoves: "Bu davrda harakat yo'q",
    clickHint: "Qatorni bosing — mahsulot harakatlari ochiladi",
  },
  ru: {
    title: 'Остатки', subtitle: 'Остатки и движение товаров по складам', tabStock: 'Остатки', tabMoves: 'Движение',
    allWh: 'Все склады', warehouse: 'Склад', product: 'Товар', code: 'Код', group: 'Группа', unit: 'Ед.', qty: 'Остаток',
    reserved: 'Резерв (новые заказы)', available: 'Доступно', avgCost: 'Средняя себестоимость', value: 'Стоимость', low: 'Мало',
    search: 'Поиск', searchPh: 'Название, код или штрихкод', all: 'Все', noGroup: 'Без группы', onlyStock: 'Только с остатком',
    lowOnly: 'Только с малым остатком', empty: 'Остатков нет', export: 'Excel', period: 'Период', opening: 'На начало', in: 'Приход', out: 'Расход', closing: 'На конец',
    kpiProducts: 'Товаров', kpiQty: 'Общее кол-во', kpiValue: 'Стоимость остатков', kpiLow: 'С малым остатком', noMoves: 'Нет движений за период',
    clickHint: 'Нажмите на строку — откроются движения товара',
  },
  en: {
    title: 'Stock', subtitle: 'Stock on hand and movements by warehouse', tabStock: 'Stock', tabMoves: 'Movement',
    allWh: 'All warehouses', warehouse: 'Warehouse', product: 'Product', code: 'Code', group: 'Group', unit: 'Unit', qty: 'On hand',
    reserved: 'Reserved (new orders)', available: 'Available', avgCost: 'Average cost', value: 'Value', low: 'Low',
    search: 'Search', searchPh: 'Name, code or barcode', all: 'All', noGroup: 'No group', onlyStock: 'Only in stock',
    lowOnly: 'Only low stock', empty: 'No stock', export: 'Excel', period: 'Period', opening: 'Opening', in: 'In', out: 'Out', closing: 'Closing',
    kpiProducts: 'Products', kpiQty: 'Total qty', kpiValue: 'Stock value', kpiLow: 'Low stock', noMoves: 'No movements in this period',
    clickHint: 'Click a row to open the product movements',
  },
} as const

interface StockRow { product: DistProduct; qty: number; reserved: number; available: number; avgCost: number; value: number }
interface MoveRow { key: string; warehouseId: string; product: DistProduct; opening: number; qtyIn: number; qtyOut: number; closing: number; value: number }

const isLow = (r: { product: DistProduct; qty: number }) => r.product.minStock > 0 && r.qty < r.product.minStock
const groupOk = (p: DistProduct, group: string) => !group || (group === '__none' ? !p.groupId : p.groupId === group)

function StockInner() {
  const d = useDict(D)
  const { unit } = useCatalogLabels()
  const errText = useDistError()
  const params = useSearchParams()
  const [tab, setTab] = useState<'stock' | 'moves'>('stock')
  const [products, setProducts] = useState<DistProduct[]>([])
  const [groups, setGroups] = useState<DistGroup[]>([])
  const [warehouses, setWarehouses] = useState<DistWarehouse[]>([])
  const [wh, setWh] = useState(params.get('warehouse') ?? '')
  const [refsReady, setRefsReady] = useState(false)
  const [loading, setLoading] = useState(true)
  const [stock, setStock] = useState<StockRow[]>([])
  const [search, setSearch] = useState('')
  const [group, setGroup] = useState('')
  const [onlyStock, setOnlyStock] = useState(true)
  const [lowOnly, setLowOnly] = useState(false)
  // movement tab
  const [from, setFrom] = useState(() => tashkentToday().slice(0, 8) + '01')
  const [to, setTo] = useState(() => tashkentToday())
  const [moves, setMoves] = useState<MoveRow[]>([])
  const [movesLoading, setMovesLoading] = useState(false)
  const [openRow, setOpenRow] = useState<MoveRow | null>(null)

  useEffect(() => {
    const s = createClient()
    Promise.all([fetchProducts(s), fetchGroups(s), fetchWarehouses(s)])
      .then(([p, g, w]) => { setProducts(p); setGroups(g); setWarehouses(w); setRefsReady(true) })
      .catch(e => toast.error(errText(e as { message?: string })))
  }, [errText])

  const productById = useMemo(() => new Map(products.map(p => [p.id, p])), [products])
  const whName = useMemo(() => nameMap(warehouses), [warehouses])
  const groupName = useMemo(() => nameMap(groups), [groups])

  const loadStock = useCallback(async () => {
    if (!refsReady) return
    setLoading(true)
    const s = createClient()
    try {
      const ids = wh ? [wh] : warehouses.filter(w => w.isActive).map(w => w.id)
      const maps = await Promise.all(ids.map(id => fetchAvail(s, id)))
      const agg = new Map<string, { qty: number; reserved: number; available: number; value: number }>()
      for (const m of maps) for (const a of m.values()) {
        const x = agg.get(a.productId) ?? { qty: 0, reserved: 0, available: 0, value: 0 }
        x.qty += a.qty; x.reserved += a.reserved; x.available += a.available; x.value += a.qty * a.avgCost
        agg.set(a.productId, x)
      }
      const out: StockRow[] = []
      for (const [pid, x] of agg) {
        const product = productById.get(pid)
        if (!product) continue
        out.push({ product, qty: x.qty, reserved: x.reserved, available: x.available, avgCost: x.qty > 0 ? x.value / x.qty : 0, value: x.value })
      }
      out.sort((a, b) => a.product.name.localeCompare(b.product.name))
      setStock(out)
    } catch (e) {
      toast.error(errText(e as { message?: string }))
    } finally {
      setLoading(false)
    }
  }, [refsReady, wh, warehouses, productById, errText])
  useEffect(() => { if (tab === 'stock') void loadStock() }, [tab, loadStock])

  const loadMoves = useCallback(async () => {
    if (!refsReady || !from || !to) return
    setMovesLoading(true)
    const { data, error } = await db(createClient()).rpc('dist_stock_report', { p_from: from, p_to: to, p_warehouse: wh || null })
    setMovesLoading(false)
    if (error) { toast.error(errText(error)); return }
    const out: MoveRow[] = []
    for (const r of (data ?? []) as { warehouse_id: string; product_id: string; opening: number; qty_in: number; qty_out: number; closing: number; value: number }[]) {
      const product = productById.get(r.product_id)
      if (!product) continue
      const row = { key: `${r.warehouse_id}|${r.product_id}`, warehouseId: r.warehouse_id, product,
        opening: Number(r.opening), qtyIn: Number(r.qty_in), qtyOut: Number(r.qty_out), closing: Number(r.closing), value: Number(r.value) }
      if (!row.opening && !row.qtyIn && !row.qtyOut && !row.closing) continue
      out.push(row)
    }
    out.sort((a, b) => a.product.name.localeCompare(b.product.name) || (whName.get(a.warehouseId) ?? '').localeCompare(whName.get(b.warehouseId) ?? ''))
    setMoves(out)
  }, [refsReady, from, to, wh, productById, whName, errText])
  useEffect(() => { if (tab === 'moves') void loadMoves() }, [tab, loadMoves])

  const stockRows = useMemo(() => stock.filter(r => productMatches(r.product, search) && groupOk(r.product, group)
    && (!onlyStock || r.qty !== 0 || r.reserved !== 0) && (!lowOnly || isLow(r))),
  [stock, search, group, onlyStock, lowOnly])
  const moveRows = useMemo(() => moves.filter(r => productMatches(r.product, search) && groupOk(r.product, group)), [moves, search, group])

  const gName = (p: DistProduct) => (p.groupId ? groupName.get(p.groupId) : '') ?? ''

  const stockCols: DataTableColumn<StockRow>[] = [
    { id: 'code', label: d.code, render: r => r.product.code || '—', sortValue: r => r.product.code, defaultVisible: false },
    { id: 'product', label: d.product, render: r => <span className="font-medium text-gray-900 dark:text-gray-100">{r.product.name}</span>, sortValue: r => r.product.name, maxWidth: 360, title: r => r.product.name },
    { id: 'group', label: d.group, render: r => gName(r.product) || '—', sortValue: r => gName(r.product) },
    { id: 'unit', label: d.unit, render: r => unit(r.product.unit) },
    {
      id: 'qty', label: d.qty, align: 'right', sortValue: r => r.qty, sum: rs => fmtQty(sumBy(rs, r => r.qty)),
      render: r => (
        <span className="inline-flex items-center justify-end gap-1.5">
          {isLow(r) && <Pill tone="amber">{d.low}</Pill>}
          <span className="font-medium tabular-nums">{fmtQty(r.qty)}</span>
        </span>
      ),
    },
    { id: 'reserved', label: d.reserved, align: 'right', render: r => (r.reserved ? fmtQty(r.reserved) : <span className="text-gray-300 dark:text-gray-600">—</span>), sortValue: r => r.reserved, sum: rs => fmtQty(sumBy(rs, r => r.reserved)) },
    { id: 'available', label: d.available, align: 'right', render: r => <span className={r.available < 0 ? 'text-red-600 dark:text-red-400' : ''}>{fmtQty(r.available)}</span>, sortValue: r => r.available, sum: rs => fmtQty(sumBy(rs, r => r.available)) },
    { id: 'avgCost', label: d.avgCost, align: 'right', render: r => fmtMoney(r.avgCost), sortValue: r => r.avgCost },
    { id: 'value', label: d.value, align: 'right', render: r => fmtMoney(r.value), sortValue: r => r.value, sum: rs => fmtMoney(sumBy(rs, r => r.value)) },
  ]

  const moveCols: DataTableColumn<MoveRow>[] = [
    { id: 'product', label: d.product, render: r => <span className="font-medium text-gray-900 dark:text-gray-100">{r.product.name}</span>, sortValue: r => r.product.name, maxWidth: 360, title: r => r.product.name },
    ...(!wh ? [{ id: 'warehouse', label: d.warehouse, render: (r: MoveRow) => whName.get(r.warehouseId) ?? '—', sortValue: (r: MoveRow) => whName.get(r.warehouseId) ?? '' }] : []),
    { id: 'group', label: d.group, render: r => gName(r.product) || '—', sortValue: r => gName(r.product), defaultVisible: false },
    { id: 'unit', label: d.unit, render: r => unit(r.product.unit) },
    { id: 'opening', label: d.opening, align: 'right', render: r => fmtQty(r.opening), sortValue: r => r.opening, sum: rs => fmtQty(sumBy(rs, r => r.opening)) },
    { id: 'in', label: d.in, align: 'right', render: r => (r.qtyIn ? <span className="text-emerald-600 dark:text-emerald-400">+{fmtQty(r.qtyIn)}</span> : '—'), sortValue: r => r.qtyIn, sum: rs => fmtQty(sumBy(rs, r => r.qtyIn)) },
    { id: 'out', label: d.out, align: 'right', render: r => (r.qtyOut ? <span className="text-red-600 dark:text-red-400">−{fmtQty(r.qtyOut)}</span> : '—'), sortValue: r => r.qtyOut, sum: rs => fmtQty(sumBy(rs, r => r.qtyOut)) },
    { id: 'closing', label: d.closing, align: 'right', render: r => <span className="font-medium">{fmtQty(r.closing)}</span>, sortValue: r => r.closing, sum: rs => fmtQty(sumBy(rs, r => r.closing)) },
    { id: 'value', label: d.value, align: 'right', render: r => fmtMoney(r.value), sortValue: r => r.value, sum: rs => fmtMoney(sumBy(rs, r => r.value)) },
  ]

  const commonFilters: DataTableFilter[] = [
    { id: 'search', label: d.search, wide: true, render: () => <FilterSearchInput value={search} onChange={setSearch} placeholder={d.searchPh} /> },
    {
      id: 'group', label: d.group, render: () => (
        <select value={group} onChange={e => setGroup(e.target.value)} className={filterControlCls}>
          <option value="">{d.all}</option><option value="__none">{d.noGroup}</option>
          {groups.map(g => <option key={g.id} value={g.id}>{g.name}</option>)}
        </select>
      ),
    },
  ]
  const stockFilters: DataTableFilter[] = [
    ...commonFilters,
    { id: 'flags', label: d.qty, render: () => <div className="flex h-9 flex-wrap items-center gap-4"><Check checked={onlyStock} onChange={setOnlyStock} label={d.onlyStock} /><Check checked={lowOnly} onChange={setLowOnly} label={d.lowOnly} /></div>, wide: true },
  ]

  const whSelect = (
    <Select value={wh} onChange={setWh} className="w-full sm:w-64" placeholder={d.allWh}
      options={warehouses.filter(w => w.isActive || w.id === wh).map(w => ({ value: w.id, label: w.name }))} />
  )

  function exportStock() {
    exportXlsx('qoldiq', [{
      name: d.tabStock, rows: stockRows.map(r => ({
        [d.code]: r.product.code, [d.product]: r.product.name, [d.group]: gName(r.product), [d.unit]: unit(r.product.unit),
        [d.qty]: r.qty, [d.reserved]: r.reserved, [d.available]: r.available, [d.avgCost]: Math.round(r.avgCost * 100) / 100, [d.value]: Math.round(r.value * 100) / 100,
      })),
    }])
  }
  function exportMoves() {
    exportXlsx(`harakat_${from}_${to}`, [{
      name: d.tabMoves, rows: moveRows.map(r => ({
        [d.product]: r.product.name, [d.warehouse]: whName.get(r.warehouseId) ?? '', [d.unit]: unit(r.product.unit),
        [d.opening]: r.opening, [d.in]: r.qtyIn, [d.out]: r.qtyOut, [d.closing]: r.closing, [d.value]: r.value,
      })),
    }])
  }

  const totals = {
    products: stockRows.filter(r => r.qty !== 0).length,
    qty: sumBy(stockRows, r => r.qty), value: sumBy(stockRows, r => r.value), low: stock.filter(isLow).length,
  }

  return (
    <Page>
      <PageHeader title={d.title} subtitle={d.subtitle} icon={Boxes}
        actions={<Tabs value={tab} onChange={setTab} items={[{ key: 'stock', label: d.tabStock }, { key: 'moves', label: d.tabMoves }]} />} />

      {tab === 'stock' ? (
        <DataTable
          tableId="dist-stock" rows={stockRows} columns={stockCols} getRowId={r => r.product.id} loading={loading || !refsReady}
          emptyIcon={Package} emptyText={d.empty} totals resetKey={`${wh}|${search}|${group}|${onlyStock}|${lowOnly}`}
          summary={
            <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
              <Kpi label={d.kpiProducts} value={fmtNum(totals.products)} />
              <Kpi label={d.kpiQty} value={fmtQty(totals.qty)} />
              <Kpi label={d.kpiValue} value={fmtMoney(totals.value)} />
              <Kpi label={d.kpiLow} value={fmtNum(totals.low)} tone={totals.low ? 'amber' : undefined} />
            </div>
          }
          toolbarLeft={<>
            {whSelect}
            <button type="button" className={btnOutline} onClick={exportStock} disabled={!stockRows.length}><Download className="h-4 w-4" />{d.export}</button>
          </>}
          filters={stockFilters}
          onResetFilters={() => { setSearch(''); setGroup(''); setOnlyStock(true); setLowOnly(false) }}
          filtersActive={!!search || !!group || !onlyStock || lowOnly}
        />
      ) : (
        <DataTable
          tableId="dist-stock-moves" rows={moveRows} columns={moveCols} getRowId={r => r.key} loading={movesLoading || !refsReady}
          emptyIcon={Package} emptyText={d.noMoves} totals resetKey={`${wh}|${from}|${to}|${search}|${group}`}
          onRowClick={r => setOpenRow(r)}
          beforeTable={<p className="text-xs text-gray-400">{d.clickHint}</p>}
          toolbarLeft={<>
            {whSelect}
            <DateRange from={from} to={to} onChange={(f, t) => { setFrom(f); setTo(t) }} />
            <button type="button" className={btnOutline} onClick={exportMoves} disabled={!moveRows.length}><Download className="h-4 w-4" />{d.export}</button>
          </>}
          filters={commonFilters}
          onResetFilters={() => { setSearch(''); setGroup('') }}
          filtersActive={!!search || !!group}
        />
      )}

      {openRow && (
        <MovesModal key={openRow.key + from + to} open product={openRow.product} warehouseId={openRow.warehouseId}
          warehouseName={id => whName.get(id) ?? '—'} from={from} to={to} opening={openRow.opening} onClose={() => setOpenRow(null)} />
      )}
    </Page>
  )
}

export default function StockPage() {
  return <Suspense fallback={null}><StockInner /></Suspense>
}
