'use client'

import { useEffect, useMemo, useState } from 'react'
import { useTheme } from 'next-themes'
import { BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer } from 'recharts'
import { Package, Receipt, RotateCcw, ShoppingBag, Wallet } from 'lucide-react'
import { createClient } from '@/lib/supabase/client'
import { fetchAllByIds, fetchAllRows } from '@/lib/supabase/helpers'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { useProductUnits } from '@/lib/useProductUnits'
import { formatQty } from '@/lib/qty'
import { useCurrency } from '@/lib/currency/CurrencyContext'
import { useActiveBranchId, useBranchFilter } from '@/lib/session/useBranch'
import { readPageCache, writePageCache } from '@/lib/pageCache'
import { bucketGranularity, buildBuckets, bucketKey, bucketLabel } from '@/lib/reports/period'
import type { DateRangeValue } from '@/components/ui/date-range-filter'
import { KpiGrid, ReportHeader, ReportTable, downloadCsv, monthToDate, segBtnCls, type ReportColumn } from '@/components/reports/ReportKit'

interface TxnRow {
  id: string
  date: string
  total_amount: number
  payment_method: string | null
  cashier_name: string | null
  status: string
}

interface ItemRow {
  id: string
  transaction_id: string
  product_id: string | null
  product_name: string | null
  quantity: number
  price: number
  transactions: { date: string; status: string } | null
}

/** retail_return_lines (migration 20261123000001): every return (POS + manual) on its return day. */
interface ReturnLine {
  return_id: string
  day: string
  transaction_id: string | null
  payment_method: string | null
  product_id: string | null
  product_name: string | null
  category: string | null
  quantity: number
  refund_amount: number
}

type Dim = 'product' | 'category' | 'cashier' | 'payment'

interface SalesRow {
  key: string
  name: string
  sub?: string
  receipts: number
  qty: number
  revenue: number
  share: number
}

// Same basis as the dashboard (retail_dashboard), Foyda and Moliya: every sale
// on its sale day at full amount (fully returned sales — status 'cancelled' —
// included), every return as a negative line on its return day. A fully
// returned sale is not counted as a receipt (same as the dashboard).
const SALE_STATUSES = ['completed', 'cancelled']

export default function SalesReportPage() {
  const { t } = useLanguage()
  const { fmt: fmtUnitQty } = useProductUnits()
  const { formatPrice, formatShortPrice } = useCurrency()
  const { resolvedTheme } = useTheme()
  const isDark = resolvedTheme === 'dark'

  const [range, setRange] = useState<DateRangeValue | null>(monthToDate)
  const [dim, setDim] = useState<Dim>('product')
  const [loading, setLoading] = useState(true)
  const [txns, setTxns] = useState<TxnRow[]>([])
  const [items, setItems] = useState<ItemRow[]>([])
  const [categories, setCategories] = useState<Map<string, string>>(new Map())
  const [returns, setReturns] = useState<ReturnLine[]>([])
  // Cashier of the original sale, for returns whose sale is outside the period.
  const [returnCashiers, setReturnCashiers] = useState<Map<string, string | null>>(new Map())
  const applyBranch = useBranchFilter()
  const activeBranchId = useActiveBranchId()

  useEffect(() => {
    let cancelled = false
    ;(async () => {
      const cacheKey = `reports/sotuvlar.v3|${range?.from ?? ''}|${range?.to ?? ''}|${activeBranchId ?? ''}`
      type Cache = { txns: TxnRow[]; items: ItemRow[]; categories: [string, string][]; returns: ReturnLine[]; returnCashiers: [string, string | null][] }
      const cached = readPageCache<Cache>(cacheKey)
      if (cached) {
        setTxns(cached.txns); setItems(cached.items); setCategories(new Map(cached.categories))
        setReturns(cached.returns); setReturnCashiers(new Map(cached.returnCashiers)); setLoading(false)
      } else setLoading(true)
      const supabase = createClient()
      const [txnRes, itemRes, productRes, retRes] = await Promise.all([
        fetchAllRows<TxnRow>((from, to) => {
          let q = applyBranch(supabase.from('transactions').select('id, date, total_amount, payment_method, cashier_name, status').in('status', SALE_STATUSES))
          if (range) q = q.gte('date', range.from).lte('date', range.to)
          return q.order('id').range(from, to) as unknown as PromiseLike<{ data: TxnRow[] | null; error: unknown }>
        }),
        fetchAllRows<ItemRow>((from, to) => {
          // transaction_items.branch_id is a denormalized copy of its sale's branch.
          let q = applyBranch(supabase.from('transaction_items')
            .select('id, transaction_id, product_id, product_name, quantity, price, transactions!inner(date, status)')
            .in('transactions.status', SALE_STATUSES))
          if (range) q = q.gte('transactions.date', range.from).lte('transactions.date', range.to)
          return q.order('id').range(from, to) as unknown as PromiseLike<{ data: ItemRow[] | null; error: unknown }>
        }),
        fetchAllRows<{ id: string; category: string | null }>((from, to) =>
          supabase.from('products').select('id, category').order('id').range(from, to)),
        fetchAllRows<ReturnLine>((from, to) => {
          let q = applyBranch((supabase.from as unknown as (t: string) => ReturnType<typeof supabase.from>)('retail_return_lines')
            .select('return_id, day, transaction_id, payment_method, product_id, product_name, category, quantity, refund_amount'))
          if (range) q = q.gte('day', range.from).lte('day', range.to)
          return q.order('return_id').order('product_size_id').order('quantity').order('refund_amount')
            .range(from, to) as unknown as PromiseLike<{ data: ReturnLine[] | null; error: unknown }>
        }),
      ])
      const inPeriod = new Set(txnRes.data.map(x => x.id))
      const missing = [...new Set(retRes.data.map(r => r.transaction_id).filter((id): id is string => !!id && !inPeriod.has(id)))]
      const cashRes = missing.length === 0
        ? { data: [] as { id: string; cashier_name: string | null }[], error: null }
        : await fetchAllByIds<{ id: string; cashier_name: string | null }>(missing, (chunk, from, to) =>
            supabase.from('transactions').select('id, cashier_name').in('id', chunk).order('id').range(from, to))
      if (cancelled) return
      const categoryEntries = productRes.data.map(p => [p.id, p.category ?? '—'] as [string, string])
      const cashierEntries = cashRes.data.map(x => [x.id, x.cashier_name] as [string, string | null])
      setTxns(txnRes.data)
      setItems(itemRes.data)
      setCategories(new Map(categoryEntries))
      setReturns(retRes.error ? [] : retRes.data)
      setReturnCashiers(new Map(cashierEntries))
      if (!txnRes.error && !itemRes.error && !productRes.error && !retRes.error && !cashRes.error) {
        writePageCache(cacheKey, { txns: txnRes.data, items: itemRes.data, categories: categoryEntries, returns: retRes.data, returnCashiers: cashierEntries })
      }
      setLoading(false)
    })()
    return () => { cancelled = true }
  }, [range, applyBranch, activeBranchId])

  const totals = useMemo(() => {
    const gross = txns.reduce((s, x) => s + Number(x.total_amount), 0)
    const returnsSum = returns.reduce((s, r) => s + Number(r.refund_amount), 0)
    const returnCount = new Set(returns.map(r => r.return_id)).size
    // Receipts = sales in the period that were not fully returned (status
    // 'cancelled'); their money still counts above, the return on its own day.
    const kept = txns.filter(x => x.status !== 'cancelled')
    const receipts = kept.length
    const keptGross = kept.reduce((s, x) => s + Number(x.total_amount), 0)
    const qty = items.reduce((s, i) => s + Number(i.quantity), 0) - returns.reduce((s, r) => s + Number(r.quantity), 0)
    return { revenue: gross - returnsSum, gross, returnsSum, returnCount, receipts, qty, avg: receipts > 0 ? keptGross / receipts : 0 }
  }, [txns, items, returns])

  const rows = useMemo<SalesRow[]>(() => {
    const map = new Map<string, SalesRow & { txnSet: Set<string> }>()
    const touch = (key: string, name: string, sub?: string) => {
      let r = map.get(key)
      if (!r) { r = { key, name, sub, receipts: 0, qty: 0, revenue: 0, share: 0, txnSet: new Set() }; map.set(key, r) }
      return r
    }
    if (dim === 'product' || dim === 'category') {
      for (const it of items) {
        const qty = Number(it.quantity)
        const category = (it.product_id && categories.get(it.product_id)) || '—'
        const r = dim === 'product'
          ? touch(it.product_id ?? it.product_name ?? '—', it.product_name ?? '—', category)
          : touch(category, category)
        r.qty += qty
        r.revenue += Number(it.price) * qty
        if (it.transactions?.status !== 'cancelled') r.txnSet.add(it.transaction_id)
      }
      for (const m of returns) {
        const category = m.category || (m.product_id && categories.get(m.product_id)) || '—'
        const r = dim === 'product'
          ? touch(m.product_id ?? m.product_name ?? '—', m.product_name ?? '—', category)
          : touch(category, category)
        r.qty -= Number(m.quantity)
        r.revenue -= Number(m.refund_amount)
      }
    } else {
      const qtyByTxn = new Map<string, number>()
      for (const it of items) qtyByTxn.set(it.transaction_id, (qtyByTxn.get(it.transaction_id) ?? 0) + Number(it.quantity))
      const cashierByTxn = new Map<string, string | null>(returnCashiers)
      for (const x of txns) {
        cashierByTxn.set(x.id, x.cashier_name)
        const name = dim === 'cashier' ? (x.cashier_name || '—') : (x.payment_method || '—')
        const r = touch(name, name)
        r.revenue += Number(x.total_amount)
        r.qty += qtyByTxn.get(x.id) ?? 0
        if (x.status !== 'cancelled') r.txnSet.add(x.id)
      }
      // A POS return goes to its sale's cashier / payment type; manual returns
      // (no sale) have neither and get their own row.
      for (const m of returns) {
        const r = !m.transaction_id
          ? touch('__returns', t('reports.moliya.pnl.returns'))
          : (() => {
              const name = dim === 'cashier' ? (cashierByTxn.get(m.transaction_id) || '—') : (m.payment_method || '—')
              return touch(name, name)
            })()
        r.qty -= Number(m.quantity)
        r.revenue -= Number(m.refund_amount)
      }
    }
    const sum = Array.from(map.values()).reduce((s, r) => s + r.revenue, 0)
    return Array.from(map.values()).map(({ txnSet, ...r }) => ({ ...r, receipts: txnSet.size, share: sum > 0 ? (r.revenue / sum) * 100 : 0 }))
  }, [items, txns, categories, dim, returns, returnCashiers, t])

  // Daily (or weekly for long ranges) net revenue: sales on the sale day,
  // returns on the return day.
  const chartData = useMemo(() => {
    const dates = [...txns.map(x => x.date), ...returns.map(r => r.day)].sort()
    const from = range?.from ?? dates[0]
    const to = range?.to ?? dates[dates.length - 1]
    if (!from || !to) return []
    const gran = bucketGranularity(from, to)
    const buckets = buildBuckets(from, to, gran)
    const map = new Map(buckets.map(b => [b, 0]))
    const add = (date: string, amt: number) => {
      const k = bucketKey(date, from, gran)
      if (map.has(k)) map.set(k, (map.get(k) ?? 0) + amt)
    }
    for (const x of txns) add(x.date, Number(x.total_amount))
    for (const r of returns) add(r.day, -Number(r.refund_amount))
    return buckets.map(b => ({ label: bucketLabel(b), revenue: map.get(b) ?? 0 }))
  }, [txns, returns, range])

  const dimLabel: Record<Dim, string> = {
    product: t('reportsKit.product'),
    category: t('reportsKit.category'),
    cashier: t('salesReport.cashier'),
    payment: t('salesReport.payment'),
  }

  const pct = (n: number) => `${n.toFixed(1).replace(/\.0$/, '')}%`

  const columns: ReportColumn<SalesRow>[] = [
    {
      key: 'name', label: dimLabel[dim],
      render: r => (
        <div>
          <p className="text-gray-900 dark:text-gray-100">{r.name}</p>
          {r.sub && <p className="text-xs text-gray-400 dark:text-gray-500">{r.sub}</p>}
        </div>
      ),
      sortValue: r => r.name, footer: t('reportsKit.total'),
    },
    { key: 'receipts', label: t('salesReport.receipts'), align: 'right', render: r => r.receipts, sortValue: r => r.receipts, footer: dim === 'cashier' || dim === 'payment' ? totals.receipts : undefined },
    { key: 'qty', label: t('reportsKit.qty'), align: 'right', render: r => (dim === 'product' ? fmtUnitQty(r.qty, r.key) : formatQty(r.qty)), sortValue: r => r.qty, footer: formatQty(totals.qty) },
    { key: 'revenue', label: t('salesReport.revenue'), align: 'right', render: r => <span className="font-medium text-gray-900 dark:text-gray-100">{formatPrice(r.revenue)}</span>, sortValue: r => r.revenue, footer: formatPrice(rows.reduce((s, r) => s + r.revenue, 0)) },
    {
      key: 'share', label: t('salesReport.share'), align: 'right',
      render: r => (
        <div className="flex items-center justify-end gap-2">
          <div className="h-1.5 w-16 rounded-full bg-gray-100 dark:bg-gray-800 overflow-hidden">
            <div className="h-full rounded-full bg-gray-900 dark:bg-gray-100" style={{ width: `${Math.min(100, r.share)}%` }} />
          </div>
          <span className="w-12 text-gray-500 dark:text-gray-400">{pct(r.share)}</span>
        </div>
      ),
      sortValue: r => r.share,
    },
  ]

  function exportCsv() {
    downloadCsv(`sotuvlar_${dim}`, [dimLabel[dim], t('salesReport.receipts'), t('reportsKit.qty'), t('salesReport.revenue'), t('salesReport.share')],
      [...rows].sort((a, b) => b.revenue - a.revenue).map(r => [r.name, r.receipts, r.qty, Math.round(r.revenue), r.share.toFixed(1)]))
  }

  const axisColor = isDark ? '#A1A1AA' : '#637A98'
  const gridColor = isDark ? 'rgba(255,255,255,0.08)' : '#DDE6EF'

  return (
    <div className="space-y-6">
      <ReportHeader title={t('salesReport.title')} subtitle={t('salesReport.subtitle')} range={range} onRangeChange={setRange} onExport={exportCsv} exportLabel={t('reportsKit.export')} showBranch>
        <div className="ml-auto inline-flex flex-wrap rounded-lg bg-gray-100 dark:bg-gray-800 p-0.5">
          {(['product', 'category', 'cashier', 'payment'] as const).map(d => (
            <button key={d} onClick={() => setDim(d)} className={segBtnCls(dim === d)}>{dimLabel[d]}</button>
          ))}
        </div>
      </ReportHeader>

      <KpiGrid items={[
        { label: t('salesReport.receipts'), value: String(totals.receipts), icon: Receipt },
        { label: t('salesReport.itemsSold'), value: formatQty(totals.qty), icon: Package },
        { label: t('salesReport.revenue'), value: formatPrice(totals.revenue), icon: Wallet },
        { label: t('salesReport.avgReceipt'), value: formatPrice(Math.round(totals.avg)), icon: ShoppingBag },
        {
          label: t('reports.moliya.pnl.returns'),
          value: totals.returnsSum > 0 ? `−${formatPrice(totals.returnsSum)} · ${totals.returnCount}` : formatPrice(0),
          icon: RotateCcw,
          tone: totals.returnsSum > 0 ? 'negative' : undefined,
        },
      ]} />

      <div className="rounded-xl bg-white dark:bg-gray-900 border border-gray-100 dark:border-gray-800 shadow-sm p-5">
        <p className="mb-3 text-[13px] font-medium text-gray-700 dark:text-gray-300">{t('salesReport.chartTitle')}</p>
        {chartData.length === 0 ? (
          <div className="flex h-56 items-center justify-center text-sm text-gray-400 dark:text-gray-500">{t('reportsKit.empty')}</div>
        ) : (
          <ResponsiveContainer width="100%" height={240}>
            <BarChart data={chartData}>
              <CartesianGrid strokeDasharray="3 3" stroke={gridColor} vertical={false} />
              <XAxis dataKey="label" tick={{ fill: axisColor, fontSize: 11 }} tickLine={false} axisLine={false} interval="preserveStartEnd" />
              <YAxis tick={{ fill: axisColor, fontSize: 11 }} tickLine={false} axisLine={false} tickFormatter={v => formatShortPrice(Number(v))} width={55} />
              <Tooltip
                cursor={{ fill: isDark ? 'rgba(255,255,255,0.04)' : 'rgba(0,0,0,0.03)' }}
                contentStyle={{ background: isDark ? '#1B365D' : '#fff', border: `1px solid ${isDark ? '#31496B' : '#DDE6EF'}`, borderRadius: 8, fontSize: 12 }}
                formatter={v => [formatPrice(Number(v)), t('salesReport.revenue')]}
              />
              <Bar dataKey="revenue" fill="#005A9C" radius={[4, 4, 0, 0]} maxBarSize={32} />
            </BarChart>
          </ResponsiveContainer>
        )}
      </div>

      <ReportTable
        key={dim}
        rows={rows}
        columns={columns}
        rowKey={r => r.key}
        loading={loading}
        emptyText={t('reportsKit.empty')}
        initialSort={{ key: 'revenue', dir: 'desc' }}
      />
    </div>
  )
}
