'use client'

import { useState, useMemo, useEffect, useCallback } from 'react'
import {
  Loader2, ArrowDownCircle, ShoppingBag, Undo2, Trash2, Package, LogOut, type LucideIcon,
} from 'lucide-react'
import { toast } from '@/lib/toast'
import { useTheme } from 'next-themes'
import {
  AreaChart, Area, XAxis, YAxis, CartesianGrid, Tooltip, Legend, ResponsiveContainer,
} from 'recharts'
import { createClient } from '@/lib/supabase/client'
import { fetchAllRows } from '@/lib/supabase/helpers'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { useCurrency } from '@/lib/currency/CurrencyContext'
import { useActiveBranchId, useBranchFilter } from '@/lib/session/useBranch'
import { readPageCache, writePageCache } from '@/lib/pageCache'
import { BranchScopeLabel } from '@/components/reports/BranchScopeLabel'
import { ReportPeriodFilterBar } from '@/components/reports/ReportPeriodFilterBar'
import { DonutChart, type DonutSlice } from '@/components/reports/DonutChart'
import { periodRange, bucketGranularity, buildBuckets, bucketKey, bucketLabel, type Period } from '@/lib/reports/period'
import { Pagination } from '@/components/ui/Pagination'
import { formatQty } from '@/lib/qty'
import { sizeLabel } from '@/lib/sizes'
import { useProductUnits } from '@/lib/useProductUnits'
import { useHiddenReportWarehouses, isHiddenWarehouse } from '@/lib/reportWarehouses'

const TABLE_ITEMS_PER_PAGE = 50

// ─── KPI card (same convention as dashboard/page.tsx's KpiCard/KpiIconBox) ──

function KpiIconBox({ icon: Icon }: { icon: LucideIcon }) {
  return (
    <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-gray-50 dark:bg-gray-800">
      <Icon className="h-3.5 w-3.5 text-gray-400 dark:text-gray-500" />
    </div>
  )
}

const KPI_CARD_CLS = 'rounded-xl bg-white dark:bg-gray-900 border border-gray-100 dark:border-gray-800 shadow-sm hover:shadow-md transition-all duration-200 p-4'

interface KpiCardProps {
  title: string
  value: string
  subValue?: string
  icon: LucideIcon
  valueClassName?: string
}

function KpiCard({ title, value, subValue, icon, valueClassName }: KpiCardProps) {
  return (
    <div className={KPI_CARD_CLS}>
      <div className="flex items-start justify-between mb-3">
        <KpiIconBox icon={icon} />
      </div>
      <p className="text-xs text-gray-500 dark:text-gray-400 mb-1.5">{title}</p>
      <p className={`text-base sm:text-lg font-semibold tabular-nums [overflow-wrap:anywhere] leading-tight ${valueClassName ?? 'text-gray-900 dark:text-gray-100'}`}>{value}</p>
      {subValue && <p className="text-xs text-gray-400 dark:text-gray-500 mt-0.5">{subValue}</p>}
    </div>
  )
}

// ─── Row types ──────────────────────────────────────────────────────────────

interface ProductRow {
  id: string
  name: string
  category: string | null
}

interface ProductSizeRow {
  id: string
  product_id: string | null
  size: string | null
  color: string | null
  stock: number
  purchase_price: number | null
  warehouse_id?: string | null
}

interface StockInRow {
  quantity: number
  total_amount: number
  date: string
  entry_type: string
  product_size_id: string | null
}

interface StockOutRow {
  quantity: number
  total_amount: number
  date: string
  entry_type: string | null
  product_size_id: string | null
  /** Cost snapshot at write-off time (null on legacy rows). */
  purchase_price?: number | null
}

// Chart B (product/category donut) derives BOTH revenue and profit from
// transaction_items so the two figures for the same slice are guaranteed
// consistent with each other — see the module doc comment above the donut
// memos below for why this is kept separate from the stock_out_entries-based
// `saleEntries` used by Chart A and the per-product table.
interface TxnRow {
  id: string
  date: string
  status: string
}

interface TxnItemRow {
  transaction_id: string
  product_id: string | null
  price: number
  purchase_price: number | null
  quantity: number
}

/** retail_return_lines (migration 20261123000001): every return on its return day, sale-time cost. */
interface ReturnLineRow {
  return_id: string
  product_id: string | null
  day: string
  refund_amount: number
  cost: number
}

type FilterTab = 'all' | 'sold' | 'brak' | 'returned'

const FILTER_TABS: { value: FilterTab; labelKey: 'reports.inventar.filters.all' | 'reports.inventar.filters.sold' | 'reports.inventar.filters.brak' | 'reports.inventar.filters.returned' }[] = [
  { value: 'all', labelKey: 'reports.inventar.filters.all' },
  { value: 'sold', labelKey: 'reports.inventar.filters.sold' },
  { value: 'brak', labelKey: 'reports.inventar.filters.brak' },
  { value: 'returned', labelKey: 'reports.inventar.filters.returned' },
]

const PILL_CLS = (active: boolean) =>
  `px-3 py-1.5 rounded-lg text-[13px] font-medium transition-colors ${
    active
      ? 'bg-indigo-600 dark:bg-indigo-500 shadow-sm border border-indigo-600 dark:border-indigo-500 text-white'
      : 'bg-white dark:bg-gray-900 text-gray-600 dark:text-gray-400 border border-gray-200 dark:border-gray-700 hover:bg-gray-50 dark:hover:bg-gray-800'
  }`

// 5th+ categories beyond this cap are grouped into a single "Other" slice so
// a long product catalog doesn't produce a pie chart with dozens of slivers.
const TOP_CATEGORY_COUNT = 5
// Top-N products shown in the "Mahsulot bo'yicha" donut tab, with the rest
// grouped into an "Other" slice (same convention as categories above).
const TOP_PRODUCT_COUNT = 7

// Cyclic palette for the donut's top-N slices. Reserved separately: slate-400
// (OTHER_COLOR) is always used for the "Boshqalar" bucket regardless of how
// many regular slices precede it — it is never assigned via the cyclic index.
const CATEGORY_COLORS = ['#1B365D', '#60C1E5', '#3A88C4', '#93A7BF', '#B9DDEF', '#A1A1AA']
const OTHER_COLOR = '#93A7BF'

type PieTab = 'product' | 'category'

export default function InventarReportPage() {
  const { t } = useLanguage()
  const { labelOf: unitLabelOf } = useProductUnits()
  const { formatPrice } = useCurrency()
  const { resolvedTheme } = useTheme()
  const isDark = resolvedTheme === 'dark'

  const [period, setPeriod] = useState<Period>('month')
  const [customFrom, setCustomFrom] = useState('')
  const [customTo, setCustomTo] = useState('')
  const [loading, setLoading] = useState(true)
  const [filterTab, setFilterTab] = useState<FilterTab>('all')
  const [pieTab, setPieTab] = useState<PieTab>('product')
  const [tablePage, setTablePage] = useState(1)

  const [products, setProducts] = useState<ProductRow[]>([])
  const [allProductSizes, setProductSizes] = useState<ProductSizeRow[]>([])
  const [allStockIn, setStockInEntries] = useState<StockInRow[]>([])
  const [allStockOut, setStockOutEntries] = useState<StockOutRow[]>([])
  const [transactions, setTransactions] = useState<TxnRow[]>([])
  const [txnItems, setTxnItems] = useState<TxnItemRow[]>([])
  const [returnLines, setReturnLines] = useState<ReturnLineRow[]>([])
  const applyBranch = useBranchFilter()
  const activeBranchId = useActiveBranchId()

  const [from, to] = useMemo(() => periodRange(period, customFrom, customTo), [period, customFrom, customTo])

  // Catalog + current stock: all rows, paged (no 1000-row cap). Movement and
  // sales rows: only the selected period, filtered in the DB — previously the
  // entire history of every table was downloaded on each visit and silently
  // truncated at 1000 rows. The in-memory math below is unchanged.
  const fetchAll = useCallback(async () => {
    const cacheKey = `reports/inventar.v4|${from}|${to}|${activeBranchId ?? ''}`
    const cached = readPageCache<{ products: ProductRow[]; sizes: ProductSizeRow[]; stockIn: StockInRow[]; stockOut: StockOutRow[]; txns: TxnRow[]; txnItems: TxnItemRow[]; returnLines: ReturnLineRow[] }>(cacheKey)
    if (cached) {
      setProducts(cached.products)
      setProductSizes(cached.sizes)
      setStockInEntries(cached.stockIn)
      setStockOutEntries(cached.stockOut)
      setTransactions(cached.txns)
      setTxnItems(cached.txnItems)
      setReturnLines(cached.returnLines ?? [])
      setLoading(false)
    } else setLoading(true)
    const supabase = createClient()
    type Page<T> = PromiseLike<{ data: T[] | null; error: unknown }>
    const [productsRes, sizesRes, stockInRes, stockOutRes, txnRes, txnItemRes, returnLinesRes] = await Promise.all([
      fetchAllRows<ProductRow>((a, b) => supabase.from('products').select('id, name, category')
        .order('id').range(a, b) as unknown as Page<ProductRow>),
      // Current stock and movements are narrowed to the Header branch (no-op
      // on "All branches"); the products catalog stays company-wide.
      fetchAllRows<ProductSizeRow>((a, b) => applyBranch(supabase.from('product_sizes').select('id, product_id, size, color, stock, purchase_price, warehouse_id'))
        .order('id').range(a, b) as unknown as Page<ProductSizeRow>),
      fetchAllRows<StockInRow>((a, b) => applyBranch(supabase.from('stock_in_entries').select('quantity, total_amount, date, entry_type, product_size_id')
        .gte('date', from).lte('date', to)).order('id').range(a, b) as unknown as Page<StockInRow>),
      fetchAllRows<StockOutRow>((a, b) => applyBranch(supabase.from('stock_out_entries').select('quantity, total_amount, date, entry_type, product_size_id, purchase_price')
        .gte('date', from).lte('date', to)).order('id').range(a, b) as unknown as Page<StockOutRow>),
      // Sales on their sale day, fully returned ones ('cancelled') included:
      // the return is subtracted on its own day (returnLines), so a closed
      // period never changes.
      fetchAllRows<TxnRow>((a, b) => applyBranch(supabase.from('transactions').select('id, date, status')
        .in('status', ['completed', 'cancelled']).gte('date', from).lte('date', to)).order('id').range(a, b) as unknown as Page<TxnRow>),
      fetchAllRows<TxnItemRow>((a, b) => applyBranch(supabase.from('transaction_items')
        .select('transaction_id, product_id, price, purchase_price, quantity, transactions!inner(date, status)')
        .in('transactions.status', ['completed', 'cancelled']).gte('transactions.date', from).lte('transactions.date', to))
        .order('id').range(a, b) as unknown as Page<TxnItemRow>),
      fetchAllRows<ReturnLineRow>((a, b) => applyBranch((supabase.from as unknown as (t: string) => ReturnType<typeof supabase.from>)('retail_return_lines')
        .select('return_id, product_id, day, refund_amount, cost')
        .gte('day', from).lte('day', to)).order('return_id').order('product_id').range(a, b) as unknown as Page<ReturnLineRow>),
    ])

    if (productsRes.error || sizesRes.error || stockInRes.error || stockOutRes.error || txnRes.error || txnItemRes.error || returnLinesRes.error) {
      toast.error(t('common.error'))
    } else {
      setProducts(productsRes.data)
      setProductSizes(sizesRes.data)
      setStockInEntries(stockInRes.data)
      setStockOutEntries(stockOutRes.data)
      setTransactions(txnRes.data)
      setTxnItems(txnItemRes.data)
      setReturnLines(returnLinesRes.data)
      writePageCache(cacheKey, { products: productsRes.data, sizes: sizesRes.data, stockIn: stockInRes.data, stockOut: stockOutRes.data, txns: txnRes.data, txnItems: txnItemRes.data, returnLines: returnLinesRes.data })
    }
    setLoading(false)
  }, [t, from, to, applyBranch, activeBranchId])

  useEffect(() => { fetchAll() }, [fetchAll])
  const inRange = useCallback((d: string) => { const day = d.slice(0, 10); return day >= from && day <= to }, [from, to])

  // Warehouses switched off with "Hisobotlarda ko'rsatish": their variants and
  // the movements of those variants are left out (lib/reportWarehouses.ts).
  const hiddenWarehouses = useHiddenReportWarehouses()
  const hiddenSizeIds = useMemo(() => new Set(allProductSizes
    .filter(ps => isHiddenWarehouse(hiddenWarehouses, ps.warehouse_id)).map(ps => ps.id)), [allProductSizes, hiddenWarehouses])
  const productSizes = useMemo(() => allProductSizes.filter(ps => !hiddenSizeIds.has(ps.id)), [allProductSizes, hiddenSizeIds])
  const stockInEntries = useMemo(() => allStockIn.filter(e => !e.product_size_id || !hiddenSizeIds.has(e.product_size_id)), [allStockIn, hiddenSizeIds])
  const stockOutEntries = useMemo(() => allStockOut.filter(e => !e.product_size_id || !hiddenSizeIds.has(e.product_size_id)), [allStockOut, hiddenSizeIds])

  const filteredStockIn = useMemo(() => stockInEntries.filter(e => inRange(e.date)), [stockInEntries, inRange])
  const filteredStockOut = useMemo(() => stockOutEntries.filter(e => inRange(e.date)), [stockOutEntries, inRange])

  const purchaseEntries = useMemo(() => filteredStockIn.filter(e => e.entry_type === 'purchase'), [filteredStockIn])
  const returnEntries = useMemo(() => filteredStockIn.filter(e => e.entry_type === 'return'), [filteredStockIn])
  const saleEntries = useMemo(() => filteredStockOut.filter(e => e.entry_type === 'sale'), [filteredStockOut])
  const brakEntries = useMemo(() => filteredStockOut.filter(e => e.entry_type === 'brak'), [filteredStockOut])
  // Other stock-outs without a sale ('manual': chiqim, imports, zero-price quick
  // sales). Shown on their own so the movement totals reconcile; they are not
  // counted as a profit loss automatically.
  const manualEntries = useMemo(() => filteredStockOut.filter(e => e.entry_type !== 'sale' && e.entry_type !== 'brak'), [filteredStockOut])

  // Period-filtered transaction_items for Chart B (product/category donut),
  // joined through transactions.date — same pattern as
  // app/(dashboard)/reports/moliya/page.tsx's filteredItems/txnIdSet.
  const filteredTxns = useMemo(() => transactions.filter(txn => inRange(txn.date)), [transactions, inRange])
  const txnIdSet = useMemo(() => new Set(filteredTxns.map(txn => txn.id)), [filteredTxns])
  // Returns in the period enter as negative lines (refund / sale-time cost),
  // so revenue and profit drop on the return day, not on the sale day.
  const filteredTxnItems = useMemo<TxnItemRow[]>(() => [
    ...txnItems.filter(i => txnIdSet.has(i.transaction_id)),
    ...returnLines.filter(r => inRange(r.day)).map(r => ({
      transaction_id: r.return_id, product_id: r.product_id,
      price: Number(r.refund_amount), purchase_price: Number(r.cost), quantity: -1,
    })),
  ], [txnItems, txnIdSet, returnLines, inRange])

  // ─── Chart A: Kirim/Sotuv/Qaytarish/Brak grouped by day or week ───────────
  // Bucketing rule (shared with moliya's trend chart, see
  // lib/reports/period.ts): daily buckets when the selected range is ≤31
  // days, weekly buckets for longer ranges.
  const granularity = useMemo(() => bucketGranularity(from, to), [from, to])
  const buckets = useMemo(() => buildBuckets(from, to, granularity), [from, to, granularity])

  const movementData = useMemo(() => {
    interface Bucket { stockIn: number; sold: number; returned: number; brak: number; manual: number }
    const map = new Map<string, Bucket>()
    buckets.forEach(b => map.set(b, { stockIn: 0, sold: 0, returned: 0, brak: 0, manual: 0 }))
    const add = (rows: { date: string; quantity: number }[], key: keyof Bucket) => {
      rows.forEach(e => {
        const entry = map.get(bucketKey(e.date, from, granularity))
        if (!entry) return
        entry[key] += Number(e.quantity)
      })
    }
    add(purchaseEntries, 'stockIn')
    add(saleEntries, 'sold')
    add(returnEntries, 'returned')
    add(brakEntries, 'brak')
    add(manualEntries, 'manual')
    return buckets.map(b => ({ label: bucketLabel(b), ...map.get(b)! }))
  }, [buckets, purchaseEntries, saleEntries, returnEntries, brakEntries, manualEntries, from, granularity])

  const productNameMap = useMemo(() => {
    const m = new Map<string, string>()
    products.forEach(p => m.set(p.id, p.name))
    return m
  }, [products])

  // ─── Chart B: top categories / top products by sale revenue + profit ──────
  // Sourced from transaction_items (not the stock_out_entries-based
  // saleEntries used elsewhere on this page) so revenue and profit for the
  // same slice always reconcile — see TxnItemRow's doc comment above.
  const categoryByProductId = useMemo(() => {
    const m = new Map<string, string>()
    products.forEach(p => m.set(p.id, p.category || t('reports.inventar.charts.other')))
    return m
  }, [products, t])

  interface RevenueProfit { revenue: number; profit: number }

  const categoryData = useMemo<DonutSlice[]>(() => {
    const otherLabel = t('reports.inventar.charts.other')
    const totals = new Map<string, RevenueProfit>()
    filteredTxnItems.forEach(item => {
      const category = categoryByProductId.get(item.product_id ?? '') ?? otherLabel
      const revenue = Number(item.price) * Number(item.quantity)
      const profit = (Number(item.price) - Number(item.purchase_price ?? 0)) * Number(item.quantity)
      const cur = totals.get(category) ?? { revenue: 0, profit: 0 }
      cur.revenue += revenue
      cur.profit += profit
      totals.set(category, cur)
    })
    const sorted = Array.from(totals.entries()).sort((a, b) => b[1].revenue - a[1].revenue)
    const top = sorted.slice(0, TOP_CATEGORY_COUNT)
    const rest = sorted.slice(TOP_CATEGORY_COUNT)
    const rows = top.map(([name, v]) => ({ name, ...v }))
    if (rest.length > 0) {
      const restRevenue = rest.reduce((s, [, v]) => s + v.revenue, 0)
      const restProfit = rest.reduce((s, [, v]) => s + v.profit, 0)
      if (restRevenue > 0) rows.push({ name: otherLabel, revenue: restRevenue, profit: restProfit })
    }
    return rows.filter(r => r.revenue > 0).map((r, i) => ({
      key: r.name,
      name: r.name,
      value: r.revenue,
      profit: r.profit,
      color: r.name === otherLabel ? OTHER_COLOR : CATEGORY_COLORS[i % CATEGORY_COLORS.length],
    }))
  }, [filteredTxnItems, categoryByProductId, t])

  // Top 7 products by sale revenue for the "Mahsulot bo'yicha" donut tab,
  // with the remainder grouped into a "Boshqalar" slice (same convention as
  // categoryData above).
  const productRevenueData = useMemo<DonutSlice[]>(() => {
    const otherLabel = t('reports.inventar.charts.other')
    const totals = new Map<string, RevenueProfit>()
    filteredTxnItems.forEach(item => {
      const productId = item.product_id ?? ''
      const revenue = Number(item.price) * Number(item.quantity)
      const profit = (Number(item.price) - Number(item.purchase_price ?? 0)) * Number(item.quantity)
      const cur = totals.get(productId) ?? { revenue: 0, profit: 0 }
      cur.revenue += revenue
      cur.profit += profit
      totals.set(productId, cur)
    })
    const sorted = Array.from(totals.entries()).sort((a, b) => b[1].revenue - a[1].revenue)
    const top = sorted.slice(0, TOP_PRODUCT_COUNT)
    const rest = sorted.slice(TOP_PRODUCT_COUNT)
    const rows = top.map(([productId, v], i) => ({
      key: productId || `unknown-${i}`,
      name: productNameMap.get(productId) ?? otherLabel,
      ...v,
    }))
    if (rest.length > 0) {
      const restRevenue = rest.reduce((s, [, v]) => s + v.revenue, 0)
      const restProfit = rest.reduce((s, [, v]) => s + v.profit, 0)
      if (restRevenue > 0) rows.push({ key: '__other__', name: otherLabel, revenue: restRevenue, profit: restProfit })
    }
    return rows.filter(r => r.revenue > 0).map((r, i) => ({
      key: r.key,
      name: r.name,
      value: r.revenue,
      profit: r.profit,
      color: r.name === otherLabel ? OTHER_COLOR : CATEGORY_COLORS[i % CATEGORY_COLORS.length],
    }))
  }, [filteredTxnItems, productNameMap, t])

  const pieData = pieTab === 'product' ? productRevenueData : categoryData

  const axisColor = isDark ? '#A1A1AA' : '#637A98'
  const gridColor = isDark ? 'rgba(255,255,255,0.08)' : '#DDE6EF'
  const tooltipStyle = {
    contentStyle: { background: isDark ? '#1B1B1F' : '#fff', border: '1px solid ' + (isDark ? 'rgba(255,255,255,0.08)' : '#DDE6EF'), borderRadius: 8, fontSize: 12 },
    labelStyle: { color: isDark ? '#FAFAFA' : '#1B365D' },
  }

  // ─── KPI cards ────────────────────────────────────────────────────────────

  const stockInQty = useMemo(() => purchaseEntries.reduce((s, e) => s + Number(e.quantity), 0), [purchaseEntries])
  const stockInAmount = useMemo(() => purchaseEntries.reduce((s, e) => s + Number(e.total_amount), 0), [purchaseEntries])
  const soldQty = useMemo(() => saleEntries.reduce((s, e) => s + Number(e.quantity), 0), [saleEntries])
  const returnedQty = useMemo(() => returnEntries.reduce((s, e) => s + Number(e.quantity), 0), [returnEntries])
  const returnedAmount = useMemo(() => returnEntries.reduce((s, e) => s + Number(e.total_amount), 0), [returnEntries])
  const brakQty = useMemo(() => brakEntries.reduce((s, e) => s + Number(e.quantity), 0), [brakEntries])

  const purchasePriceBySize = useMemo(() => {
    const m = new Map<string, number>()
    allProductSizes.forEach(ps => m.set(ps.id, Number(ps.purchase_price ?? 0)))
    return m
  }, [allProductSizes])

  // Write-off loss at the cost snapshot taken when the brak was entered
  // (stock_out_entries.purchase_price), like reports/spisaniya; today's
  // product_sizes.purchase_price only for legacy rows without a snapshot.
  const brakLossAmount = useMemo(() =>
    brakEntries.reduce((s, e) => s + Number(e.quantity) * (e.purchase_price != null
      ? Number(e.purchase_price)
      : purchasePriceBySize.get(e.product_size_id ?? '') ?? 0), 0),
    [brakEntries, purchasePriceBySize],
  )

  const manualQty = useMemo(() => manualEntries.reduce((s, e) => s + Number(e.quantity), 0), [manualEntries])
  const manualCostAmount = useMemo(() =>
    manualEntries.reduce((s, e) => s + Number(e.quantity) * (e.purchase_price != null
      ? Number(e.purchase_price)
      : purchasePriceBySize.get(e.product_size_id ?? '') ?? 0), 0),
    [manualEntries, purchasePriceBySize],
  )

  // Current on-hand total — NOT period-filtered.
  const remainingQty = useMemo(() => productSizes.reduce((s, ps) => s + Number(ps.stock), 0), [productSizes])

  // ─── Per-product table ────────────────────────────────────────────────────

  interface ProductTableRow {
    id: string
    productId: string
    name: string
    colorSize: string
    stockIn: number
    sold: number
    returned: number
    brak: number
    manual: number
    remaining: number
    revenue: number
  }

  const productTable = useMemo<ProductTableRow[]>(() => {
    return productSizes.map(ps => {
      const stockIn = purchaseEntries.filter(e => e.product_size_id === ps.id).reduce((s, e) => s + Number(e.quantity), 0)
      const sold = saleEntries.filter(e => e.product_size_id === ps.id).reduce((s, e) => s + Number(e.quantity), 0)
      const returned = returnEntries.filter(e => e.product_size_id === ps.id).reduce((s, e) => s + Number(e.quantity), 0)
      const brak = brakEntries.filter(e => e.product_size_id === ps.id).reduce((s, e) => s + Number(e.quantity), 0)
      const manual = manualEntries.filter(e => e.product_size_id === ps.id).reduce((s, e) => s + Number(e.quantity), 0)
      const revenue = saleEntries.filter(e => e.product_size_id === ps.id).reduce((s, e) => s + Number(e.total_amount), 0)
      // No-size variant (size '-', food profile): color only.
      const colorSize = [ps.color, sizeLabel(ps.size)].filter(Boolean).join(' / ')
      return {
        id: ps.id,
        productId: ps.product_id ?? '',
        name: productNameMap.get(ps.product_id ?? '') ?? '',
        colorSize,
        stockIn,
        sold,
        returned,
        brak,
        manual,
        remaining: Number(ps.stock),
        revenue,
      }
    }).filter(row => {
      if (filterTab === 'sold') return row.sold > 0
      if (filterTab === 'brak') return row.brak > 0
      if (filterTab === 'returned') return row.returned > 0
      return true
    }).sort((a, b) => b.revenue - a.revenue)
  }, [productSizes, purchaseEntries, saleEntries, returnEntries, brakEntries, manualEntries, productNameMap, filterTab])

  const tableTotals = useMemo(() => ({
    stockIn: productTable.reduce((s, r) => s + r.stockIn, 0),
    sold: productTable.reduce((s, r) => s + r.sold, 0),
    returned: productTable.reduce((s, r) => s + r.returned, 0),
    brak: productTable.reduce((s, r) => s + r.brak, 0),
    manual: productTable.reduce((s, r) => s + r.manual, 0),
    remaining: productTable.reduce((s, r) => s + r.remaining, 0),
    revenue: productTable.reduce((s, r) => s + r.revenue, 0),
  }), [productTable])

  const tableTotalPages = Math.max(1, Math.ceil(productTable.length / TABLE_ITEMS_PER_PAGE))
  // Color / size column only while some variant has one (food shops: never).
  const showColorSize = productTable.some(r => !!r.colorSize)
  const pagedProductTable = useMemo(
    () => productTable.slice((tablePage - 1) * TABLE_ITEMS_PER_PAGE, tablePage * TABLE_ITEMS_PER_PAGE),
    [productTable, tablePage],
  )
  useEffect(() => { setTablePage(1) }, [filterTab])
  useEffect(() => {
    if (tablePage > tableTotalPages) setTablePage(tableTotalPages)
  }, [tablePage, tableTotalPages])

  if (loading) {
    return (
      <div className="flex h-64 items-center justify-center gap-2 text-sm text-gray-400">
        <Loader2 className="h-4 w-4 animate-spin" />
        {t('common.loading')}
      </div>
    )
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="sr-only">{t('reports.inventar.title')}</h1>
        <BranchScopeLabel />
      </div>

      <ReportPeriodFilterBar
        period={period}
        onPeriodChange={setPeriod}
        customFrom={customFrom}
        onCustomFromChange={setCustomFrom}
        customTo={customTo}
        onCustomToChange={setCustomTo}
      />

      {/* KPI cards */}
      <div className="grid grid-cols-2 lg:grid-cols-3 xl:grid-cols-6 gap-4">
        <KpiCard
          title={t('reports.inventar.kpi.stockIn')}
          value={formatQty(stockInQty)}
          subValue={formatPrice(stockInAmount)}
          icon={ArrowDownCircle}
        />
        <KpiCard
          title={t('reports.inventar.kpi.sold')}
          value={formatQty(soldQty)}
          icon={ShoppingBag}
        />
        <KpiCard
          title={t('reports.inventar.kpi.returned')}
          value={formatQty(returnedQty)}
          subValue={formatPrice(returnedAmount)}
          icon={Undo2}
        />
        <KpiCard
          title={t('reports.inventar.kpi.brak')}
          value={formatQty(brakQty)}
          subValue={formatPrice(brakLossAmount)}
          icon={Trash2}
          valueClassName="text-red-600 dark:text-red-400"
        />
        <KpiCard
          title={t('reportsAudit.manualOut')}
          value={formatQty(manualQty)}
          subValue={formatPrice(manualCostAmount)}
          icon={LogOut}
        />
        <KpiCard
          title={t('reports.inventar.kpi.remaining')}
          value={formatQty(remainingQty)}
          icon={Package}
        />
      </div>

      {/* Charts */}
      {/* Movement by period: full-width line chart (like the dashboard revenue card). */}
      <div className="rounded-xl bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-700 p-6">
        <p className="text-sm font-semibold text-gray-900 dark:text-gray-100">{t('reports.inventar.charts.movementTitle')}</p>
        <div style={{ height: 340 }} className="mt-4">
          <ResponsiveContainer width="100%" height="100%">
            <AreaChart data={movementData} margin={{ top: 4, right: 8, bottom: 0, left: 4 }}>
              <defs>
                    <linearGradient id="inv-stockIn" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%" stopColor="#64748B" stopOpacity={0.22} />
                      <stop offset="95%" stopColor="#64748B" stopOpacity={0} />
                    </linearGradient>
                    <linearGradient id="inv-sold" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%" stopColor="#059669" stopOpacity={0.22} />
                      <stop offset="95%" stopColor="#059669" stopOpacity={0} />
                    </linearGradient>
                    <linearGradient id="inv-returned" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%" stopColor="#f59e0b" stopOpacity={0.22} />
                      <stop offset="95%" stopColor="#f59e0b" stopOpacity={0} />
                    </linearGradient>
                    <linearGradient id="inv-brak" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%" stopColor="#ef4444" stopOpacity={0.22} />
                      <stop offset="95%" stopColor="#ef4444" stopOpacity={0} />
                    </linearGradient>
                    <linearGradient id="inv-manual" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%" stopColor="#A1A1AA" stopOpacity={0.22} />
                      <stop offset="95%" stopColor="#A1A1AA" stopOpacity={0} />
                    </linearGradient>
              </defs>
              <CartesianGrid strokeDasharray="3 3" stroke={gridColor} vertical={false} />
              <XAxis dataKey="label" tick={{ fill: axisColor, fontSize: 11 }} tickLine={false} axisLine={false} interval={Math.max(0, Math.floor(movementData.length / 10))} />
              <YAxis tick={{ fill: axisColor, fontSize: 11 }} tickLine={false} axisLine={false} width={44} />
              <Tooltip {...tooltipStyle} />
              <Legend wrapperStyle={{ fontSize: 12, paddingTop: 8 }} iconType="circle" />
                  <Area type="monotone" dataKey="stockIn" name={t('reports.inventar.charts.stockIn')} stroke="#64748B" strokeWidth={2} fill="url(#inv-stockIn)" dot={false} activeDot={{ r: 4, fill: '#64748B', strokeWidth: 2, stroke: '#fff' }} />
                  <Area type="monotone" dataKey="sold" name={t('reports.inventar.charts.sold')} stroke="#059669" strokeWidth={2} fill="url(#inv-sold)" dot={false} activeDot={{ r: 4, fill: '#059669', strokeWidth: 2, stroke: '#fff' }} />
                  <Area type="monotone" dataKey="returned" name={t('reports.inventar.charts.returned')} stroke="#f59e0b" strokeWidth={2} fill="url(#inv-returned)" dot={false} activeDot={{ r: 4, fill: '#f59e0b', strokeWidth: 2, stroke: '#fff' }} />
                  <Area type="monotone" dataKey="brak" name={t('reports.inventar.charts.brak')} stroke="#ef4444" strokeWidth={2} fill="url(#inv-brak)" dot={false} activeDot={{ r: 4, fill: '#ef4444', strokeWidth: 2, stroke: '#fff' }} />
                  {manualQty !== 0 && <Area type="monotone" dataKey="manual" name={t('reportsAudit.manualOut')} stroke="#A1A1AA" strokeWidth={2} fill="url(#inv-manual)" dot={false} activeDot={{ r: 4, fill: '#A1A1AA', strokeWidth: 2, stroke: '#fff' }} />}
            </AreaChart>
          </ResponsiveContainer>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-4">
        <div className="rounded-xl bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-700 overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 border-b border-gray-100 dark:border-gray-800">
            <p className="text-[13px] font-medium text-gray-700 dark:text-gray-300">{t('reports.inventar.charts.salesBreakdownTitle')}</p>
            <div className="flex items-center gap-1.5">
              <button onClick={() => setPieTab('product')} className={PILL_CLS(pieTab === 'product')}>
                {t('reports.inventar.charts.byProduct')}
              </button>
              <button onClick={() => setPieTab('category')} className={PILL_CLS(pieTab === 'category')}>
                {t('reports.inventar.charts.byCategory')}
              </button>
            </div>
          </div>
          <div className="p-4">
            <DonutChart
              data={pieData}
              formatValue={formatPrice}
              isDark={isDark}
              centerLabel={t('reports.table.total')}
              height={280}
              valueLabel={t('reports.inventar.charts.revenueLabel')}
              profitLabel={t('reports.inventar.charts.profitLabel')}
            />
          </div>
        </div>
      </div>

      {/* Filter tabs */}
      <div className="flex flex-wrap items-center gap-2">
        {FILTER_TABS.map(tab => (
          <button key={tab.value} onClick={() => setFilterTab(tab.value)} className={PILL_CLS(filterTab === tab.value)}>
            {t(tab.labelKey)}
          </button>
        ))}
      </div>

      {/* Per-product table */}
      <div className="rounded-xl bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-700 overflow-hidden">
        <div className="px-4 py-3 border-b border-gray-100 dark:border-gray-800">
          <p className="text-[13px] font-medium text-gray-700 dark:text-gray-300">{t('reports.inventar.table.title')}</p>
        </div>
        {productTable.length === 0 ? (
          <div className="flex items-center justify-center py-12 text-sm text-gray-400">{t('common.noData')}</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full">
              <thead className="bg-table-header-bg dark:bg-gray-800/50">
                <tr className="border-b border-gray-100 dark:border-gray-800">
                  <th className="px-4 py-3 text-left text-[11px] font-medium text-gray-400 uppercase tracking-wide">№</th>
                  <th className="px-4 py-3 text-left text-[11px] font-medium text-gray-400 uppercase tracking-wide">{t('reports.inventar.table.product')}</th>
                  {showColorSize && <th className="px-4 py-3 text-left text-[11px] font-medium text-gray-400 uppercase tracking-wide">{t('reports.inventar.table.colorSize')}</th>}
                  <th className="px-4 py-3 text-right text-[11px] font-medium text-gray-400 uppercase tracking-wide">{t('reports.inventar.table.stockIn')}</th>
                  <th className="px-4 py-3 text-right text-[11px] font-medium text-gray-400 uppercase tracking-wide">{t('reports.inventar.table.sold')}</th>
                  <th className="px-4 py-3 text-right text-[11px] font-medium text-gray-400 uppercase tracking-wide">{t('reports.inventar.table.returned')}</th>
                  <th className="px-4 py-3 text-right text-[11px] font-medium text-gray-400 uppercase tracking-wide">{t('reports.inventar.table.brak')}</th>
                  <th className="px-4 py-3 text-right text-[11px] font-medium text-gray-400 uppercase tracking-wide">{t('reportsAudit.manualOutShort')}</th>
                  <th className="px-4 py-3 text-right text-[11px] font-medium text-gray-400 uppercase tracking-wide">{t('reports.inventar.table.remaining')}</th>
                  <th className="px-4 py-3 text-right text-[11px] font-medium text-gray-400 uppercase tracking-wide">{t('reports.inventar.table.revenue')}</th>
                </tr>
              </thead>
              <tbody>
                {pagedProductTable.map((row, i) => (
                  <tr key={row.id} className={`border-b border-gray-100 dark:border-gray-800 hover:bg-gray-50 dark:hover:bg-gray-800/60 transition-colors ${i % 2 !== 0 ? 'bg-gray-50/50 dark:bg-gray-800/30' : ''}`}>
                    <td className="px-4 py-3 text-[12px] text-gray-400">{(tablePage - 1) * TABLE_ITEMS_PER_PAGE + i + 1}</td>
                    <td className="px-4 py-3 text-sm font-medium text-gray-900 dark:text-gray-100">{row.name}</td>
                    {showColorSize && <td className="px-4 py-3 text-sm text-gray-500 dark:text-gray-400">{row.colorSize || '—'}</td>}
                    <td className="px-4 py-3 text-sm text-right text-gray-600 dark:text-gray-400 tabular-nums">{formatQty(row.stockIn)}</td>
                    <td className="px-4 py-3 text-sm text-right text-gray-600 dark:text-gray-400 tabular-nums">{formatQty(row.sold)}</td>
                    <td className="px-4 py-3 text-sm text-right text-gray-600 dark:text-gray-400 tabular-nums">{formatQty(row.returned)}</td>
                    <td className="px-4 py-3 text-sm text-right text-gray-600 dark:text-gray-400 tabular-nums">{formatQty(row.brak)}</td>
                    <td className="px-4 py-3 text-sm text-right text-gray-600 dark:text-gray-400 tabular-nums">{formatQty(row.manual)}</td>
                    <td className="px-4 py-3 text-sm text-right text-gray-900 dark:text-gray-100 font-medium tabular-nums whitespace-nowrap">{formatQty(row.remaining)} <span className="text-xs font-normal text-gray-400 dark:text-gray-500">{unitLabelOf(row.productId)}</span></td>
                    <td className="px-4 py-3 text-sm text-right font-semibold text-gray-900 dark:text-gray-100 tabular-nums">{formatPrice(row.revenue)}</td>
                  </tr>
                ))}
                <tr className="border-t-2 border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-800/50">
                  <td className="px-4 py-3" />
                  <td className="px-4 py-3 text-sm font-semibold text-gray-900 dark:text-gray-100">{t('reports.table.total')}</td>
                  {showColorSize && <td className="px-4 py-3" />}
                  <td className="px-4 py-3 text-sm text-right font-semibold text-gray-900 dark:text-gray-100 tabular-nums">{formatQty(tableTotals.stockIn)}</td>
                  <td className="px-4 py-3 text-sm text-right font-semibold text-gray-900 dark:text-gray-100 tabular-nums">{formatQty(tableTotals.sold)}</td>
                  <td className="px-4 py-3 text-sm text-right font-semibold text-gray-900 dark:text-gray-100 tabular-nums">{formatQty(tableTotals.returned)}</td>
                  <td className="px-4 py-3 text-sm text-right font-semibold text-gray-900 dark:text-gray-100 tabular-nums">{formatQty(tableTotals.brak)}</td>
                  <td className="px-4 py-3 text-sm text-right font-semibold text-gray-900 dark:text-gray-100 tabular-nums">{formatQty(tableTotals.manual)}</td>
                  <td className="px-4 py-3 text-sm text-right font-semibold text-gray-900 dark:text-gray-100 tabular-nums">{formatQty(tableTotals.remaining)}</td>
                  <td className="px-4 py-3 text-sm text-right font-bold text-gray-900 dark:text-gray-100 tabular-nums">{formatPrice(tableTotals.revenue)}</td>
                </tr>
              </tbody>
            </table>
          </div>
        )}
        <Pagination
          currentPage={tablePage}
          totalPages={tableTotalPages}
          totalItems={productTable.length}
          itemsPerPage={TABLE_ITEMS_PER_PAGE}
          onPageChange={setTablePage}
        />
      </div>
    </div>
  )
}
