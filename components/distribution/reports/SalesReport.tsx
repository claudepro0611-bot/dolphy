'use client'

// Hisobotlar -> Sotuvlar: dist_sales_report grouped by agent / expeditor /
// client / product / product group / territory / day.

import { useEffect, useMemo, useState } from 'react'
import { BarChart3 } from 'lucide-react'
import { toast } from '@/lib/toast'
import { createClient } from '@/lib/supabase/client'
import { useDict, useDistError } from '@/lib/dist/i18n'
import { fetchClients, fmtMoney, fmtQty, type DistClient } from '@/lib/distribution'
import { DataTable, type DataTableColumn } from '@/components/ui/data-table'
import { Kpi, Tabs, exportXlsx, nameMap, staffName, useDistRefs } from '@/components/distribution/kit'
import { ExcelButton, fmtDate } from '@/components/distribution/finance/common'
import { loadPostedOrders, loadSales, type PostedOrder, type SalesRow } from './data'

const D = {
  uz: {
    agent: 'Agent', expeditor: 'Ekspeditor', client: 'Mijoz', product: 'Mahsulot', group: 'Guruh', territory: 'Hudud', day: 'Kun',
    groupBy: 'Guruhlash', orders: 'Buyurtmalar', qty: 'Miqdor', sales: 'Sotuv', returns: 'Qaytarish', net: 'Sof sotuv', cost: 'Tannarx', profit: 'Foyda', margin: 'Marja %',
    none: '— belgilanmagan', empty: "Davrda sotuv yo'q", sheet: 'Sotuvlar', hint: "Jo'natilgan va yetkazilgan buyurtmalar, jo'natish sanasi bo'yicha. Qaytarish tannarxi omborga qaytgani uchun tannarxdan ayriladi.",
  },
  ru: {
    agent: 'Агент', expeditor: 'Экспедитор', client: 'Клиент', product: 'Товар', group: 'Группа', territory: 'Территория', day: 'День',
    groupBy: 'Группировка', orders: 'Заказы', qty: 'Кол-во', sales: 'Продажи', returns: 'Возвраты', net: 'Чистые продажи', cost: 'Себестоимость', profit: 'Прибыль', margin: 'Маржа %',
    none: '— не указан', empty: 'Продаж за период нет', sheet: 'Продажи', hint: 'Отгруженные и доставленные заказы по дате отгрузки. Себестоимость возвратов вычитается: товар вернулся на склад.',
  },
  en: {
    agent: 'Agent', expeditor: 'Expeditor', client: 'Client', product: 'Product', group: 'Group', territory: 'Territory', day: 'Day',
    groupBy: 'Group by', orders: 'Orders', qty: 'Qty', sales: 'Sales', returns: 'Returns', net: 'Net sales', cost: 'Cost', profit: 'Profit', margin: 'Margin %',
    none: '— not set', empty: 'No sales in the period', sheet: 'Sales', hint: 'Shipped and delivered orders by ship date. The cost of returns is deducted: the goods went back to stock.',
  },
} as const

type By = 'agent' | 'expeditor' | 'client' | 'product' | 'group' | 'territory' | 'day'
interface Agg { key: string; name: string; orders: number | null; qty: number; sales: number; returns: number; net: number; cost: number; profit: number; margin: number | null }

export function SalesReport({ from, to }: { from: string; to: string }) {
  const d = useDict(D)
  const err = useDistError()
  const { refs } = useDistRefs(['staff', 'products', 'groups', 'territories'])
  const [rows, setRows] = useState<SalesRow[]>([])
  const [orders, setOrders] = useState<PostedOrder[]>([])
  const [clients, setClients] = useState<DistClient[]>([])
  const [loading, setLoading] = useState(true)
  const [by, setBy] = useState<By>('agent')

  useEffect(() => {
    let alive = true
    setLoading(true)
    const s = createClient()
    Promise.all([loadSales(s, from, to), loadPostedOrders(s, from, to), fetchClients(s)])
      .then(([r, o, c]) => { if (alive) { setRows(r); setOrders(o); setClients(c) } })
      .catch(e => toast.error(err(e)))
      .finally(() => { if (alive) setLoading(false) })
    return () => { alive = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [from, to])

  const clientById = useMemo(() => new Map(clients.map(c => [c.id, c])), [clients])
  const productById = useMemo(() => new Map(refs.products.map(p => [p.id, p])), [refs.products])
  const groupName = useMemo(() => nameMap(refs.groups), [refs.groups])
  const terrName = useMemo(() => nameMap(refs.territories), [refs.territories])

  const data: Agg[] = useMemo(() => {
    const keyOf = (x: { agentId: string | null; expeditorId: string | null; clientId: string; day: string; productId?: string }): string => {
      switch (by) {
        case 'agent': return x.agentId ?? ''
        case 'expeditor': return x.expeditorId ?? ''
        case 'client': return x.clientId
        case 'territory': return clientById.get(x.clientId)?.territoryId ?? ''
        case 'day': return x.day
        case 'product': return x.productId ?? ''
        case 'group': return productById.get(x.productId ?? '')?.groupId ?? ''
      }
    }
    const nameOf = (k: string): string => {
      if (!k) return d.none
      switch (by) {
        case 'agent': case 'expeditor': return staffName(refs.staff, k)
        case 'client': return clientById.get(k)?.name ?? '—'
        case 'territory': return terrName.get(k) ?? '—'
        case 'day': return fmtDate(k)
        case 'product': return productById.get(k)?.name ?? '—'
        case 'group': return groupName.get(k) ?? '—'
      }
    }
    const acc = new Map<string, { qty: number; sales: number; returns: number; saleCost: number; retCost: number; lineOrders: number }>()
    for (const r of rows) {
      const k = keyOf(r)
      if (!acc.has(k)) acc.set(k, { qty: 0, sales: 0, returns: 0, saleCost: 0, retCost: 0, lineOrders: 0 })
      const a = acc.get(k)!
      if (r.orderType === 'sale') { a.qty += r.qty; a.sales += r.amount; a.saleCost += r.cost; a.lineOrders += r.orders } else { a.qty -= r.qty; a.returns += r.amount; a.retCost += r.cost }
    }
    // Exact sale-order counts for order-level groupings; per product the row count is exact; per group it is not available.
    const cnt = new Map<string, number>()
    if (by !== 'product' && by !== 'group') for (const o of orders) if (o.orderType === 'sale') { const k = keyOf({ ...o, day: o.shipDate }); cnt.set(k, (cnt.get(k) ?? 0) + 1) }
    return [...acc.entries()].map(([k, a]) => {
      const net = a.sales - a.returns
      const cost = a.saleCost - a.retCost
      const profit = net - cost
      return { key: k, name: nameOf(k), orders: by === 'group' ? null : by === 'product' ? a.lineOrders : cnt.get(k) ?? 0, qty: a.qty, sales: a.sales, returns: a.returns, net, cost, profit, margin: net ? (profit / net) * 100 : null }
    }).sort((x, y) => (by === 'day' ? x.key.localeCompare(y.key) : y.net - x.net))
  }, [rows, orders, by, clientById, productById, groupName, terrName, refs.staff, d.none])

  const tot = data.reduce((a, r) => ({ sales: a.sales + r.sales, returns: a.returns + r.returns, net: a.net + r.net, cost: a.cost + r.cost, profit: a.profit + r.profit }), { sales: 0, returns: 0, net: 0, cost: 0, profit: 0 })
  const totalOrders = orders.filter(o => o.orderType === 'sale').length
  const byLabel: Record<By, string> = { agent: d.agent, expeditor: d.expeditor, client: d.client, product: d.product, group: d.group, territory: d.territory, day: d.day }
  const money = (get: (r: Agg) => number) => (list: Agg[]) => fmtMoney(list.reduce((s, r) => s + get(r), 0))

  const columns: DataTableColumn<Agg>[] = [
    { id: 'name', label: byLabel[by], render: r => r.name, sortValue: r => (by === 'day' ? r.key : r.name), hideable: false, maxWidth: 280, className: 'font-medium text-gray-900 dark:text-gray-100' },
    { id: 'orders', label: d.orders, align: 'right', render: r => r.orders ?? '—', sortValue: r => r.orders, className: 'tabular-nums', sum: list => (by === 'group' ? '—' : list.reduce((s, r) => s + (r.orders ?? 0), 0)) },
    { id: 'qty', label: d.qty, align: 'right', render: r => fmtQty(r.qty), sortValue: r => r.qty, className: 'tabular-nums', sum: list => fmtQty(list.reduce((s, r) => s + r.qty, 0)) },
    { id: 'sales', label: d.sales, align: 'right', render: r => fmtMoney(r.sales), sortValue: r => r.sales, className: 'tabular-nums', sum: money(r => r.sales) },
    { id: 'returns', label: d.returns, align: 'right', render: r => (r.returns ? fmtMoney(r.returns) : '—'), sortValue: r => r.returns, className: 'tabular-nums text-red-600 dark:text-red-400', sum: money(r => r.returns) },
    { id: 'net', label: d.net, align: 'right', render: r => fmtMoney(r.net), sortValue: r => r.net, className: 'tabular-nums font-medium', sum: money(r => r.net) },
    { id: 'cost', label: d.cost, align: 'right', render: r => fmtMoney(r.cost), sortValue: r => r.cost, className: 'tabular-nums text-gray-500', sum: money(r => r.cost) },
    { id: 'profit', label: d.profit, align: 'right', render: r => fmtMoney(r.profit), sortValue: r => r.profit, className: 'tabular-nums', sum: money(r => r.profit) },
    { id: 'margin', label: d.margin, align: 'right', render: r => (r.margin === null ? '—' : `${r.margin.toFixed(1)}%`), sortValue: r => r.margin, className: 'tabular-nums' },
  ]

  function excel() {
    exportXlsx(`sotuvlar-${by}-${from}-${to}`, [{
      name: d.sheet,
      rows: data.map(r => ({ [byLabel[by]]: r.name, [d.orders]: r.orders, [d.qty]: r.qty, [d.sales]: r.sales, [d.returns]: r.returns, [d.net]: r.net, [d.cost]: r.cost, [d.profit]: r.profit, [d.margin]: r.margin === null ? null : Math.round(r.margin * 10) / 10 })),
    }])
  }

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
        <Kpi label={d.sales} value={fmtMoney(tot.sales)} sub={`${d.orders}: ${totalOrders}`} />
        <Kpi label={d.returns} value={fmtMoney(tot.returns)} tone={tot.returns ? 'red' : undefined} />
        <Kpi label={d.net} value={fmtMoney(tot.net)} />
        <Kpi label={d.profit} value={fmtMoney(tot.profit)} tone={tot.profit >= 0 ? 'green' : 'red'} />
        <Kpi label={d.margin} value={tot.net ? `${((tot.profit / tot.net) * 100).toFixed(1)}%` : '—'} />
      </div>
      <DataTable
        tableId="dist-rep-sales" rows={data} columns={columns} getRowId={r => r.key || '_'} loading={loading} totals resetKey={`${by}|${from}|${to}`}
        emptyIcon={BarChart3} emptyText={d.empty}
        toolbarLeft={<div className="flex flex-wrap items-center gap-2">
          <span className="text-xs text-gray-500 dark:text-gray-400">{d.groupBy}:</span>
          <Tabs value={by} onChange={setBy} items={(Object.keys(byLabel) as By[]).map(k => ({ key: k, label: byLabel[k] }))} />
          <ExcelButton onClick={excel} disabled={!data.length} />
        </div>}
        beforeTable={<p className="text-xs text-gray-500 dark:text-gray-400">{d.hint}</p>}
      />
    </div>
  )
}
