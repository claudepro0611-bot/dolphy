'use client'

import { useEffect, useMemo, useState } from 'react'
import { Coins, Percent, ShoppingBag, TrendingUp } from 'lucide-react'
import { createClient } from '@/lib/supabase/client'
import { fetchAllByIds, fetchAllRows } from '@/lib/supabase/helpers'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { useProductUnits } from '@/lib/useProductUnits'
import { useCurrency } from '@/lib/currency/CurrencyContext'
import { useActiveBranchId, useBranchFilter } from '@/lib/session/useBranch'
import { readPageCache, writePageCache } from '@/lib/pageCache'
import { cn } from '@/lib/utils'
import { formatQty, roundQty } from '@/lib/qty'
import type { DateRangeValue } from '@/components/ui/date-range-filter'
import { KpiGrid, ReportHeader, ReportTable, downloadCsv, monthToDate, segBtnCls, type ReportColumn } from '@/components/reports/ReportKit'

interface ItemRow {
  id: string
  product_id: string | null
  product_name: string | null
  quantity: number
  returned_quantity: number
  price: number
  purchase_price: number | null
  transactions: { date: string; status: string; seller_id: string | null; cashier_id: string | null; cashier_name: string | null } | null
}

/** Who made the sale: the assigned seller, else the cashier (same rule as the seller commission report). */
interface SellerRef { seller_id: string | null; cashier_id: string | null; cashier_name: string | null }

interface ProfitRow {
  key: string
  name: string
  category: string
  qty: number
  revenue: number
  cost: number
  profit: number
  margin: number
  /** Stock-outs without a sale (entry_type 'manual') at cost — shown, not subtracted. */
  manualOut: number
}

type GroupBy = 'product' | 'category' | 'seller'

const NO_SELLER = '—'

export default function ProfitReportPage() {
  const { t } = useLanguage()
  const { fmt: fmtUnitQty } = useProductUnits()
  const { formatPrice } = useCurrency()
  const [range, setRange] = useState<DateRangeValue | null>(monthToDate)
  const [groupBy, setGroupBy] = useState<GroupBy>('product')
  const [loading, setLoading] = useState(true)
  const [items, setItems] = useState<ItemRow[]>([])
  const [categories, setCategories] = useState<Map<string, string>>(new Map())
  const applyBranch = useBranchFilter()
  const activeBranchId = useActiveBranchId()

  // Returns (POS and manual): revenue and sale-time cost leave on the RETURN
  // day (retail_return_lines, migration 20261123000001), so a closed period
  // never changes — same basis as the dashboard's "Sof foyda".
  const [manualReturns, setManualReturns] = useState<{ transaction_id: string | null; product_id: string | null; product_name: string | null; category: string | null; quantity: number; refund_amount: number; cost: number }[]>([])
  useEffect(() => {
    let cancelled = false
    const supabase = createClient()
    fetchAllRows<{ transaction_id: string | null; product_id: string | null; product_name: string | null; category: string | null; quantity: number; refund_amount: number; cost: number; return_id: string }>((from, to) => {
      let q = applyBranch((supabase.from as unknown as (t: string) => ReturnType<typeof supabase.from>)('retail_return_lines')
        .select('return_id, transaction_id, product_id, product_name, category, quantity, refund_amount, cost'))
      if (range) q = q.gte('day', range.from).lte('day', range.to)
      return q.order('return_id').order('product_id').range(from, to) as unknown as PromiseLike<{ data: never[] | null; error: unknown }>
    }).then(res => { if (!cancelled) setManualReturns(res.error ? [] : res.data) })
    return () => { cancelled = true }
  }, [range, applyBranch, activeBranchId])

  // Seller view only: names of the company's users, and the seller of the sale
  // each return belongs to (a return can reference a sale from an earlier period).
  const [userNames, setUserNames] = useState<Map<string, string>>(new Map())
  const [returnSellers, setReturnSellers] = useState<Map<string, SellerRef>>(new Map())
  useEffect(() => {
    if (groupBy !== 'seller') return
    let cancelled = false
    const supabase = createClient()
    // users.login is not in the generated DB types yet, hence the cast.
    ;(supabase.from('users').select('id, full_name, login') as unknown as PromiseLike<{ data: { id: string; full_name: string | null; login: string | null }[] | null; error: unknown }>)
      .then(({ data, error }) => {
        if (cancelled || error) return
        setUserNames(new Map((data ?? []).map(u => [u.id, u.full_name || u.login || '—'] as [string, string])))
      })
    return () => { cancelled = true }
  }, [groupBy])
  useEffect(() => {
    if (groupBy !== 'seller') return
    const ids = manualReturns.map(m => m.transaction_id).filter((x): x is string => !!x)
    if (ids.length === 0) { setReturnSellers(new Map()); return }
    let cancelled = false
    const supabase = createClient()
    fetchAllByIds<SellerRef & { id: string }>(ids, (chunk, from, to) =>
      supabase.from('transactions').select('id, seller_id, cashier_id, cashier_name').in('id', chunk).order('id').range(from, to))
      .then(res => { if (!cancelled && !res.error) setReturnSellers(new Map(res.data.map(x => [x.id, x]))) })
    return () => { cancelled = true }
  }, [groupBy, manualReturns])

  // Manual stock-outs (chiqim, imports, zero-price quick sales): goods left the
  // warehouse without a sale. Shown as their own column at cost so the
  // movement reconciles; NOT treated as a profit loss automatically.
  const [manualOuts, setManualOuts] = useState<{ product_id: string | null; product_name: string | null; category: string | null; quantity: number; purchase_price: number | null; sell_price: number | null }[]>([])
  useEffect(() => {
    let cancelled = false
    const supabase = createClient()
    fetchAllRows<{ product_id: string | null; product_name: string | null; category: string | null; quantity: number; purchase_price: number | null; sell_price: number | null }>((from, to) => {
      let q = applyBranch(supabase.from('stock_out_entries')
        .select('product_id, product_name, category, quantity, purchase_price, sell_price')
        .not('entry_type', 'in', '("sale","brak")'))
      if (range) q = q.gte('date', range.from).lte('date', range.to)
      return q.order('id').range(from, to) as unknown as PromiseLike<{ data: never[] | null; error: unknown }>
    }).then(res => { if (!cancelled) setManualOuts(res.error ? [] : res.data) })
    return () => { cancelled = true }
  }, [range, applyBranch, activeBranchId])

  useEffect(() => {
    let cancelled = false
    ;(async () => {
      const cacheKey = `reports/foyda2|${range?.from ?? ''}|${range?.to ?? ''}|${activeBranchId ?? ''}`
      const cached = readPageCache<{ items: ItemRow[]; categories: [string, string][] }>(cacheKey)
      if (cached) { setItems(cached.items); setCategories(new Map(cached.categories)); setLoading(false) } else setLoading(true)
      const supabase = createClient()
      const [itemsRes, productsRes] = await Promise.all([
        fetchAllRows<ItemRow>((from, to) => {
          // transaction_items.branch_id is a denormalized copy of its sale's branch.
          let q = applyBranch(supabase.from('transaction_items')
            .select('id, product_id, product_name, quantity, returned_quantity, price, purchase_price, transactions!inner(date, status, seller_id, cashier_id, cashier_name)')
            // Fully returned sales ('cancelled') still count on their sale
            // day; the return is subtracted on its own day below.
            .in('transactions.status', ['completed', 'cancelled']))
          if (range) q = q.gte('transactions.date', range.from).lte('transactions.date', range.to)
          return q.order('id').range(from, to) as unknown as PromiseLike<{ data: ItemRow[] | null; error: unknown }>
        }),
        fetchAllRows<{ id: string; category: string | null }>((from, to) =>
          supabase.from('products').select('id, category').order('id').range(from, to)),
      ])
      if (cancelled) return
      const categoryEntries = productsRes.data.map(p => [p.id, p.category ?? '—'] as [string, string])
      setItems(itemsRes.data)
      setCategories(new Map(categoryEntries))
      if (!itemsRes.error && !productsRes.error) writePageCache(cacheKey, { items: itemsRes.data, categories: categoryEntries })
      setLoading(false)
    })()
    return () => { cancelled = true }
  }, [range, applyBranch, activeBranchId])

  const rows = useMemo<ProfitRow[]>(() => {
    const map = new Map<string, ProfitRow>()
    // Row for one line: by product, by category, or by the seller of its sale.
    // Lines with no seller (manual stock-outs, unknown sale) go to one '—' row.
    const sellerOf = (s: SellerRef | null | undefined) => {
      const id = s?.seller_id ?? s?.cashier_id ?? null
      if (id) return { key: id, name: userNames.get(id) ?? s?.cashier_name ?? '—' }
      if (s?.cashier_name) return { key: `c:${s.cashier_name}`, name: s.cashier_name }
      return { key: NO_SELLER, name: NO_SELLER }
    }
    const rowFor = (productId: string | null, productName: string | null, category: string, seller: SellerRef | null | undefined) => {
      const g = groupBy === 'seller' ? sellerOf(seller)
        : groupBy === 'product' ? { key: productId ?? productName ?? '—', name: productName ?? '—' }
          : { key: category, name: category }
      let r = map.get(g.key)
      if (!r) {
        r = { key: g.key, name: g.name, category, qty: 0, revenue: 0, cost: 0, profit: 0, margin: 0, manualOut: 0 }
        map.set(g.key, r)
      }
      return r
    }
    for (const it of items) {
      const qty = Number(it.quantity)
      if (qty <= 0) continue
      const category = (it.product_id && categories.get(it.product_id)) || '—'
      const r = rowFor(it.product_id, it.product_name, category, it.transactions)
      r.qty += qty
      r.revenue += Number(it.price) * qty
      r.cost += Number(it.purchase_price ?? 0) * qty
    }
    for (const m of manualReturns) {
      const category = m.category || (m.product_id && categories.get(m.product_id)) || '—'
      const r = rowFor(m.product_id, m.product_name, category, m.transaction_id ? returnSellers.get(m.transaction_id) : null)
      r.qty -= Number(m.quantity)
      r.revenue -= Number(m.refund_amount)
      r.cost -= Number(m.cost)
    }
    for (const o of manualOuts) {
      const category = o.category || (o.product_id && categories.get(o.product_id)) || '—'
      const r = rowFor(o.product_id, o.product_name, category, null)
      r.manualOut += Number(o.quantity) * Number(o.purchase_price ?? 0)
    }
    for (const r of map.values()) {
      r.profit = r.revenue - r.cost
      r.margin = r.revenue > 0 ? (r.profit / r.revenue) * 100 : 0
    }
    return Array.from(map.values())
  }, [items, categories, groupBy, manualReturns, manualOuts, userNames, returnSellers])

  const totals = useMemo(() => {
    const revenue = rows.reduce((s, r) => s + r.revenue, 0)
    const cost = rows.reduce((s, r) => s + r.cost, 0)
    const qty = rows.reduce((s, r) => s + r.qty, 0)
    const manualOut = rows.reduce((s, r) => s + r.manualOut, 0)
    return { revenue, cost, qty, manualOut, profit: revenue - cost, margin: revenue > 0 ? ((revenue - cost) / revenue) * 100 : 0 }
  }, [rows])

  const pct = (n: number) => `${n.toFixed(1).replace(/\.0$/, '')}%`

  const nameLabel = groupBy === 'product' ? t('reportsKit.product') : groupBy === 'seller' ? t('reportsKit.seller') : t('reportsKit.category')

  const columns: ReportColumn<ProfitRow>[] = [
    {
      key: 'name', label: nameLabel,
      render: r => (
        <div>
          <p className="text-gray-900 dark:text-gray-100">{r.name}</p>
          {groupBy === 'product' && <p className="text-xs text-gray-400 dark:text-gray-500">{r.category}</p>}
        </div>
      ),
      sortValue: r => r.name, footer: t('reportsKit.total'),
    },
    { key: 'qty', label: t('reportsKit.qty'), align: 'right', render: r => (groupBy === 'product' ? fmtUnitQty(r.qty, r.key) : formatQty(r.qty)), sortValue: r => r.qty, footer: formatQty(totals.qty) },
    { key: 'revenue', label: t('profitReport.revenue'), align: 'right', render: r => formatPrice(r.revenue), sortValue: r => r.revenue, footer: formatPrice(totals.revenue) },
    { key: 'cost', label: t('profitReport.cost'), align: 'right', render: r => <span className="text-gray-500 dark:text-gray-400">{formatPrice(r.cost)}</span>, sortValue: r => r.cost, footer: formatPrice(totals.cost) },
    {
      key: 'profit', label: t('profitReport.profit'), align: 'right',
      render: r => <span className={cn('font-medium', r.profit < 0 ? 'text-red-600 dark:text-red-400' : 'text-gray-900 dark:text-gray-100')}>{formatPrice(r.profit)}</span>,
      sortValue: r => r.profit, footer: formatPrice(totals.profit),
    },
    {
      key: 'margin', label: t('profitReport.margin'), align: 'right',
      render: r => (
        <span className={cn('rounded-full px-2 py-0.5 text-xs',
          r.margin < 0 ? 'bg-red-100 text-red-700 dark:bg-red-950/40 dark:text-red-400'
            : r.margin < 15 ? 'bg-amber-100 text-amber-700 dark:bg-amber-950/40 dark:text-amber-400'
              : 'bg-green-100 text-green-700 dark:bg-green-950/40 dark:text-green-400')}>
          {pct(r.margin)}
        </span>
      ),
      sortValue: r => r.margin, footer: pct(totals.margin),
    },
    ...(totals.manualOut !== 0 ? [{
      key: 'manualOut', label: t('reportsAudit.manualOutCost'), align: 'right' as const,
      render: (r: ProfitRow) => <span className="text-gray-500 dark:text-gray-400">{r.manualOut ? formatPrice(r.manualOut) : '—'}</span>,
      sortValue: (r: ProfitRow) => r.manualOut, footer: formatPrice(totals.manualOut),
    }] : []),
  ]

  function exportCsv() {
    downloadCsv('foyda', [nameLabel, t('reportsKit.qty'), t('profitReport.revenue'), t('profitReport.cost'), t('profitReport.profit'), t('profitReport.margin'), t('reportsAudit.manualOutCost')],
      [...rows].sort((a, b) => b.profit - a.profit).map(r => [r.name, roundQty(r.qty), Math.round(r.revenue), Math.round(r.cost), Math.round(r.profit), r.margin.toFixed(1), Math.round(r.manualOut)]))
  }

  return (
    <div className="space-y-6">
      <ReportHeader title={t('profitReport.title')} subtitle={t('profitReport.subtitle')} range={range} onRangeChange={setRange} onExport={exportCsv} exportLabel={t('reportsKit.export')} showBranch>
        <div className="ml-auto inline-flex rounded-lg bg-gray-100 dark:bg-gray-800 p-0.5">
          <button onClick={() => setGroupBy('product')} className={segBtnCls(groupBy === 'product')}>{t('reportsKit.byProduct')}</button>
          <button onClick={() => setGroupBy('category')} className={segBtnCls(groupBy === 'category')}>{t('reportsKit.byCategory')}</button>
          <button onClick={() => setGroupBy('seller')} className={segBtnCls(groupBy === 'seller')}>{t('reportsKit.bySeller')}</button>
        </div>
      </ReportHeader>

      <KpiGrid items={[
        { label: t('profitReport.revenue'), value: formatPrice(totals.revenue), icon: ShoppingBag },
        { label: t('profitReport.cost'), value: formatPrice(totals.cost), icon: Coins },
        { label: t('profitReport.profit'), value: formatPrice(totals.profit), icon: TrendingUp, tone: totals.profit < 0 ? 'negative' : 'positive' },
        { label: t('profitReport.margin'), value: pct(totals.margin), icon: Percent },
      ]} />

      <p className="-mt-2 text-[12px] text-gray-400 dark:text-gray-500">{t('profitReport.note')}</p>
      {totals.manualOut !== 0 && (
        <p className="-mt-4 text-[12px] text-gray-400 dark:text-gray-500">
          {t('reportsAudit.manualOutNote').replace('{amount}', formatPrice(totals.manualOut))}
        </p>
      )}

      <ReportTable
        key={groupBy}
        rows={rows}
        columns={columns}
        rowKey={r => r.key}
        loading={loading}
        emptyText={t('reportsKit.empty')}
        initialSort={{ key: 'profit', dir: 'desc' }}
      />
    </div>
  )
}
