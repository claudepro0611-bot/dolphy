'use client'

// Buyurtmalar (customer orders, migration 20261110000021): list with filters
// (delivery date range, customer, status), delivered progress from
// prod_order_lines_v, totals and export. Orders move neither stock nor money;
// the invoice is the sale ("Nakladnoy yaratish" on the order page). No
// distribution (routes / drivers). Route guard: proxy.ts
// (ROUTE_PERMISSIONS '/zavod-buyurtmalar' -> prod_sales).

import { useCallback, useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { ClipboardList, Search } from 'lucide-react'
import { toast } from '@/lib/toast'
import { createClient } from '@/lib/supabase/client'
import { readPageCache, writePageCache } from '@/lib/pageCache'
import { fetchAllRows } from '@/lib/supabase/helpers'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { useCurrency } from '@/lib/currency/CurrencyContext'
import { formatDate } from '@/lib/utils/formatters'
import { localYmd } from '@/lib/utils/date'
import { cn } from '@/lib/utils'
import { DateRangeFilter, type DateRangeValue } from '@/components/ui/date-range-filter'
import { Pagination } from '@/components/ui/Pagination'
import {
  ColumnSettings, FilterBar, PageHeader, Segmented, TableCard, useHiddenColumns,
  prodFieldCls, tdCls, thCls, thRightCls, trCls,
} from '@/components/production/ProdKit'
import { ExportButton } from '@/components/production/ReportKit'
import { NotAvailableNote } from '@/components/production/InventoryKit'
import { useProdCustomers } from '@/components/production/SalesKit'
import { OrderStatusBadge, useOrdersAvailable } from '@/components/production/OrdersKit'
import { useProdRefs } from '@/components/production/useProdRefs'
import { round2 } from '@/lib/production'
import { downloadXlsx, x2 } from '@/lib/production-reports'
import {
  ORDER_COLS, ORDER_STATUSES, deliveredShare, isOpenOrder, mapOrderLine, orderStatusKey,
  type OrderLine, type OrderRow,
} from '@/lib/orders'

const PAGE_SIZE = 50

export default function OrdersListPage() {
  const { t } = useLanguage()
  const { formatPrice } = useCurrency()
  const router = useRouter()
  const available = useOrdersAvailable()
  const { customers } = useProdCustomers()
  const { warehouseById } = useProdRefs()

  const [rows, setRows] = useState<OrderRow[]>([])
  const [lines, setLines] = useState<Map<string, OrderLine[]>>(new Map())
  const [loading, setLoading] = useState(true)
  const [range, setRange] = useState<DateRangeValue | null>(null)
  const [customerId, setCustomerId] = useState('')
  const [status, setStatus] = useState('')
  const [search, setSearch] = useState('')
  const [page, setPage] = useState(1)

  // ?customer=<id> / ?status=<s> (dashboard, customer card) only on the client.
  useEffect(() => {
    const p = new URLSearchParams(window.location.search)
    const c = p.get('customer')
    if (c) setCustomerId(c)
    const s = p.get('status')
    if (s && (ORDER_STATUSES as readonly string[]).includes(s)) setStatus(s)
  }, [])

  const load = useCallback(async () => {
    if (!available) return
    // Rows per period + customer + status: shown at once on return, refreshed in the background.
    const cacheKey = `zavod-buyurtmalar|${range?.from ?? ''}|${range?.to ?? ''}|${customerId}|${status}`
    const cached = readPageCache<{ rows: OrderRow[]; lines: [string, OrderLine[]][] }>(cacheKey)
    if (cached) { setRows(cached.rows); setLines(new Map(cached.lines)); setLoading(false) } else setLoading(true)
    const supabase = createClient()
    const [oRes, lRes] = await Promise.all([
      fetchAllRows<OrderRow>((from, to) => {
        let q = supabase.from('prod_sales_orders').select(ORDER_COLS)
        if (range) q = q.gte('delivery_date', range.from).lte('delivery_date', range.to)
        if (customerId) q = q.eq('customer_id', customerId)
        if (status) q = q.eq('status', status)
        return q.order('number', { ascending: false }).range(from, to)
      }),
      fetchAllRows((from, to) => {
        let q = supabase.from('prod_order_lines_v').select('order_id, order_item_id, item_id, qty, delivered_qty, remaining_qty, over_qty')
        if (range) q = q.gte('delivery_date', range.from).lte('delivery_date', range.to)
        if (customerId) q = q.eq('customer_id', customerId)
        if (status) q = q.eq('order_status', status)
        return q.order('order_id').order('sort_order').range(from, to)
      }),
    ])
    if (oRes.error) toast.error(t('productionErrors.unknown'))
    const byOrder = new Map<string, OrderLine[]>()
    for (const r of lRes.data) {
      const l = mapOrderLine(r as Record<string, unknown>)
      const list = byOrder.get(l.orderId) ?? []
      list.push(l)
      byOrder.set(l.orderId, list)
    }
    setRows(oRes.data)
    setLines(byOrder)
    if (!oRes.error && !lRes.error) writePageCache(cacheKey, { rows: oRes.data, lines: [...byOrder] })
    setPage(1)
    setLoading(false)
  }, [available, range, customerId, status, t])

  useEffect(() => { load() }, [load])

  const { isVisible, toggle } = useHiddenColumns('zavod-buyurtmalar')

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    if (!q) return rows
    return rows.filter(r => String(r.number).includes(q) || r.customer_name.toLowerCase().includes(q) || (r.note ?? '').toLowerCase().includes(q))
  }, [rows, search])

  const totals = useMemo(() => {
    const live = filtered.filter(r => r.status !== 'cancelled')
    return {
      count: live.length,
      open: live.filter(r => isOpenOrder(r.status)).length,
      total: round2(live.reduce((s, r) => s + Number(r.total), 0)),
    }
  }, [filtered])

  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE))
  const safePage = Math.min(page, totalPages)
  const paginated = filtered.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE)
  const today = localYmd()

  const columns = [
    { key: 'orderDate', label: t('prodOrders.common.orderDate') },
    { key: 'warehouse', label: t('production.common.warehouse') },
    { key: 'total', label: t('prodSales.common.totalWithVat') },
    { key: 'progress', label: t('prodOrders.common.progress') },
    { key: 'status', label: t('production.common.status') },
    { key: 'author', label: t('production.common.author') },
  ]
  const show = isVisible

  const pct = (id: string) => {
    const share = deliveredShare(lines.get(id) ?? [])
    return share === null ? null : Math.round(share * 100)
  }

  function exportXlsx() {
    downloadXlsx('zavod_buyurtmalar', [
      t('production.common.number'), t('prodOrders.common.orderDate'), t('prodOrders.common.deliveryDate'), t('prodSales.common.customer'),
      t('prodOrders.common.preferredWarehouse'), t('prodSales.common.vatRate'), `${t('prodSales.common.subtotal')} (UZS)`, `${t('prodSales.common.vat')} (UZS)`,
      `${t('prodSales.common.totalWithVat')} (UZS)`, `${t('prodOrders.common.progress')} (%)`, t('production.common.status'), t('production.common.author'), t('production.common.note'),
    ], filtered.map(r => [
      r.number, r.order_date, r.delivery_date, r.customer_name, r.warehouse_id ? warehouseById.get(r.warehouse_id)?.name ?? '' : '',
      Number(r.vat_rate), x2(Number(r.subtotal)), x2(Number(r.vat_amount)), x2(Number(r.total)), pct(r.id) ?? '',
      t(orderStatusKey(r.status)), r.created_by_name ?? '', r.note ?? '',
    ]), t('prodOrders.title'))
  }

  function reset() {
    setRange(null)
    setCustomerId('')
    setStatus('')
    setSearch('')
  }

  const anyFilter = !!range || !!customerId || !!status || !!search

  return (
    <div className="space-y-5">
      <PageHeader
        title={t('prodOrders.title')}
        subtitle={t('prodOrders.subtitle')}
        actionLabel={available ? t('prodOrders.new') : undefined}
        actionHref="/zavod-buyurtmalar/yangi"
      />

      {available === false ? <NotAvailableNote /> : (
        <>
          <FilterBar onReset={reset} columns={<><ExportButton onClick={exportXlsx} disabled={filtered.length === 0} /><ColumnSettings columns={columns} isVisible={isVisible} toggle={toggle} /></>}>
            <div className="flex items-center gap-2">
              <span className="text-[13px] text-gray-500 dark:text-gray-400">{t('prodOrders.common.deliveryDate')}</span>
              <DateRangeFilter value={range} onChange={setRange} />
            </div>
            <select value={customerId} onChange={e => setCustomerId(e.target.value)} className={cn(prodFieldCls, 'w-52')}>
              <option value="">{t('prodSales.common.allCustomers')}</option>
              {customers.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
            <Segmented<string>
              value={status}
              onChange={setStatus}
              options={[
                { value: '', label: t('prodOrders.common.all') },
                ...ORDER_STATUSES.map(s => ({ value: s, label: t(orderStatusKey(s)) })),
              ]}
            />
            <div className="relative w-full sm:w-64">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-400" />
              <input value={search} onChange={e => { setSearch(e.target.value); setPage(1) }} placeholder={t('prodOrders.search')} className={cn(prodFieldCls, 'pl-9')} />
            </div>
          </FilterBar>

          <TableCard loading={loading || available === null} empty={filtered.length === 0} filtered={anyFilter} onShowAll={reset} emptyText={t('prodOrders.empty')} emptyIcon={ClipboardList}>
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-gray-100 dark:border-gray-800 text-gray-500 dark:text-gray-400">
                  <th className={thCls}>{t('production.common.number')}</th>
                  {show('orderDate') && <th className={thCls}>{t('prodOrders.common.orderDate')}</th>}
                  <th className={thCls}>{t('prodOrders.common.deliveryDate')}</th>
                  <th className={thCls}>{t('prodSales.common.customer')}</th>
                  {show('warehouse') && <th className={thCls}>{t('production.common.warehouse')}</th>}
                  {show('total') && <th className={thRightCls}>{t('prodSales.common.totalWithVat')}</th>}
                  {show('progress') && <th className={thRightCls}>{t('prodOrders.common.progress')}</th>}
                  {show('status') && <th className={thCls}>{t('production.common.status')}</th>}
                  {show('author') && <th className={thCls}>{t('production.common.author')}</th>}
                </tr>
              </thead>
              <tbody>
                {paginated.map(r => {
                  const overdue = isOpenOrder(r.status) && r.delivery_date < today
                  const p = pct(r.id)
                  return (
                    <tr key={r.id} onClick={() => router.push(`/zavod-buyurtmalar/${r.id}`)} className={cn(trCls, 'cursor-pointer', r.status === 'cancelled' && 'opacity-60')}>
                      <td className={cn(tdCls, 'font-medium text-gray-900 dark:text-gray-100')}>#{r.number}</td>
                      {show('orderDate') && <td className={cn(tdCls, 'whitespace-nowrap text-gray-500 dark:text-gray-400')}>{formatDate(r.order_date)}</td>}
                      <td className={cn(tdCls, 'whitespace-nowrap', overdue ? 'font-medium text-red-600 dark:text-red-400' : 'text-gray-700 dark:text-gray-300')}>
                        {formatDate(r.delivery_date)}
                        {overdue && <span className="ml-1.5 text-[11px]">{t('prodOrders.overdue')}</span>}
                      </td>
                      <td className={tdCls} onClick={e => e.stopPropagation()}>
                        <Link href={`/zavod-mijozlar/${r.customer_id}`} className="text-gray-900 dark:text-gray-100 hover:text-gray-600 dark:hover:text-gray-400 transition-colors">{customers.find(c => c.id === r.customer_id)?.name ?? r.customer_name}</Link>
                      </td>
                      {show('warehouse') && <td className={cn(tdCls, 'text-gray-500 dark:text-gray-400')}>{r.warehouse_id ? warehouseById.get(r.warehouse_id)?.name ?? '—' : '—'}</td>}
                      {show('total') && <td className={cn(tdCls, 'text-right whitespace-nowrap tabular-nums font-medium text-gray-900 dark:text-gray-100')}>{formatPrice(Number(r.total))}</td>}
                      {show('progress') && (
                        <td className={cn(tdCls, 'text-right')}>
                          {p === null ? '—' : (
                            <div className="ml-auto flex w-28 items-center gap-2">
                              <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-gray-100 dark:bg-gray-800">
                                <div className="h-full rounded-full bg-gray-900 dark:bg-gray-100" style={{ width: `${p}%` }} />
                              </div>
                              <span className="w-9 text-right text-[12px] tabular-nums text-gray-500 dark:text-gray-400">{p}%</span>
                            </div>
                          )}
                        </td>
                      )}
                      {show('status') && <td className={tdCls}><OrderStatusBadge status={r.status} /></td>}
                      {show('author') && <td className={cn(tdCls, 'text-gray-500 dark:text-gray-400')}>{r.created_by_name ?? '—'}</td>}
                    </tr>
                  )
                })}
              </tbody>
            </table>
            <div className="flex flex-wrap items-center justify-end gap-x-6 gap-y-1 border-t border-gray-100 dark:border-gray-800 bg-gray-50 dark:bg-gray-800/50 px-4 py-3 text-sm">
              <span className="text-gray-500 dark:text-gray-400">{t('prodOrders.common.ordersCount')}: <b className="tabular-nums text-gray-900 dark:text-gray-100">{totals.count}</b></span>
              <span className="text-gray-500 dark:text-gray-400">{t('prodOrders.common.openCount')}: <b className="tabular-nums text-gray-900 dark:text-gray-100">{totals.open}</b></span>
              <span className="text-gray-500 dark:text-gray-400">{t('prodSales.common.totalWithVat')}: <b className="tabular-nums text-gray-900 dark:text-gray-100">{formatPrice(totals.total)}</b></span>
            </div>
          </TableCard>
          {filtered.length > PAGE_SIZE && (
            <Pagination currentPage={safePage} totalPages={totalPages} totalItems={filtered.length} itemsPerPage={PAGE_SIZE} onPageChange={setPage} />
          )}
        </>
      )}
    </div>
  )
}
