'use client'

import { useBaseCurrency } from '@/lib/currency/base'
import { useMemo, useState, useEffect } from 'react'
import Link from 'next/link'
import {
  AreaChart, Area, BarChart, Bar,
  XAxis, YAxis, CartesianGrid, Tooltip,
  ResponsiveContainer,
} from 'recharts'
import { EChartsDonut, donutSliceColor } from '@/components/charts/EChartsDonut'
import { useTheme } from 'next-themes'
import {
  Trophy, BarChart3,
  Wallet, ShoppingBag, PackagePlus, TrendingUp, AlertTriangle,
  type LucideIcon,
} from 'lucide-react'
import { createClient } from '@/lib/supabase/client'
import { useHiddenReportWarehouses, isHiddenWarehouse } from '@/lib/reportWarehouses'
import { fetchAllRows } from '@/lib/supabase/helpers'
import { readPageCache, writePageCache } from '@/lib/pageCache'
import { useLocalStorage } from '@/hooks/useLocalStorage'
import { useDashboardFilter, buildChartBuckets, FILTER_ALL } from '@/hooks/useDashboardFilter'
import { useDashboardConfig } from '@/hooks/useDashboardConfig'
import { useCurrency } from '@/lib/currency/CurrencyContext'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { usePaymentStatus } from '@/lib/usePaymentStatus'
import { useSession } from '@/lib/session/SessionContext'
import { useSettings } from '@/lib/useSettings'
import { useBranchFilter, useIsMultiBranch } from '@/lib/session/useBranch'
import { formatDate, formatDateTime } from '@/lib/utils/formatters'
import { businessDay } from '@/lib/utils/date'
import { formatQty } from '@/lib/qty'
import { cn } from '@/lib/utils'
import { Skeleton } from '@/components/ui/skeleton'
import { SaleDetailDialog } from '@/components/sales/SaleDetailDialog'
import { DashboardFilterBar } from '@/components/dashboard/DashboardFilterBar'
import { ProductionHome } from '@/components/production/home/ProductionHome'
import DistOrdersPage from '@/app/(dashboard)/distributsiya/buyurtmalar/page'
import { Segmented } from '@/components/production/ProdKit'
import { PRODUCTION_PERMISSION_KEYS, withDefaultPermissions, type Permissions } from '@/lib/permissions'
import type { TranslationKey } from '@/lib/i18n/translations'
import type { Transaction } from '@/lib/types'
import { isServicePayout, type ExpenseWithCategory } from '@/lib/service-payout'

// ─── constants ────────────────────────────────────────────────────────────────

const SLICE_COLORS = ['#005A9C', '#60C1E5', '#1B365D', '#3A88C4', '#B9DDEF', '#A1A1AA']

function TrendBadge({ value }: { value: number }) {
  const up = value >= 0
  return (
    <span className={cn(
      'text-xs font-medium rounded-md px-1.5 py-0.5 shrink-0',
      up
        ? 'text-emerald-600 bg-emerald-50 dark:text-emerald-400 dark:bg-emerald-500/10'
        : 'text-red-500 bg-red-50 dark:text-red-400 dark:bg-red-500/10',
    )}>
      {up ? '↑' : '↓'} {Math.abs(value).toFixed(1)}%
    </span>
  )
}

const CARD_CLS = 'rounded-xl bg-white dark:bg-gray-900 border border-gray-100 dark:border-gray-800 shadow-sm hover:shadow-md transition-all duration-200'

const KPI_CARD_CLS = 'rounded-xl bg-white dark:bg-gray-900 border border-gray-100 dark:border-gray-800 shadow-sm hover:shadow-md transition-all duration-200 p-4 min-h-[110px]'

// Hero variant for the "Sof foyda" KPI card — dark blue gradient, no border (bg supplies the surface).
const KPI_HERO_CARD_CLS = 'rounded-xl border-0 shadow-sm hover:shadow-md transition-all duration-200 p-4 min-h-[110px]'


const WEEKDAY_KEYS: TranslationKey[] = [
  'dashboard.weekdaysShort.mon', 'dashboard.weekdaysShort.tue', 'dashboard.weekdaysShort.wed',
  'dashboard.weekdaysShort.thu', 'dashboard.weekdaysShort.fri', 'dashboard.weekdaysShort.sat', 'dashboard.weekdaysShort.sun',
]
const MONTH_KEYS: TranslationKey[] = [
  'dashboard.monthsShort.jan', 'dashboard.monthsShort.feb', 'dashboard.monthsShort.mar', 'dashboard.monthsShort.apr',
  'dashboard.monthsShort.may', 'dashboard.monthsShort.jun', 'dashboard.monthsShort.jul', 'dashboard.monthsShort.aug',
  'dashboard.monthsShort.sep', 'dashboard.monthsShort.oct', 'dashboard.monthsShort.nov', 'dashboard.monthsShort.dec',
]

// transactions.date is a bare calendar day; formatDateTime() on it printed a
// fake "05:00". Show the real time from created_at only when it was recorded on
// that same Tashkent day (a backdated/manual sale gets just its date).
function saleWhen(tx: Transaction): string {
  if (tx.createdAt && (!tx.date || businessDay(tx.createdAt) === tx.date)) return formatDateTime(tx.createdAt)
  return tx.date ? formatDate(tx.date) : ''
}

// null = no previous-period baseline: the trend badge is hidden instead of "0%".
function pct(curr: number, prev: number): number | null {
  if (prev === 0) return null
  return ((curr - prev) / prev) * 100
}

// ─── Daily sales custom tooltip ──────────────────────────────────────────────

function DailySalesTooltip({ active, payload, label }: {
  active?: boolean
  payload?: Array<{ name: string; value: number }>
  label?: string
}) {
  const { t } = useLanguage()
  const { formatPrice } = useCurrency()
  if (!active || !payload?.length) return null
  const curVal  = payload.find(p => p.name === 'current')?.value ?? 0
  return (
    <div className="rounded-xl bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-700 shadow-xl p-3 min-w-[160px] space-y-1">
      <p className="text-[11px] font-semibold text-gray-400 dark:text-gray-500 uppercase tracking-wide">
        {t('dashboard.dailySales.tooltipTime')}: {label}
      </p>
      <p className="text-[13px] text-gray-900 dark:text-gray-100 font-semibold tabular-nums">{formatPrice(curVal)}</p>
    </div>
  )
}

// ─── Top products donut slice type ───────────────────────────────────────────

interface TopProductSlice {
  name: string
  qty: number
  revenue: number
  pct: number
  color: string
}

// ─── KPI card (cards 1 & 2) ───────────────────────────────────────────────────

interface KpiCardProps {
  title: string
  value: string
  change: number | null
  changeLabel: string
  icon: LucideIcon
  isPending?: boolean
}

function KpiCard({ title, value, change, changeLabel, isPending }: KpiCardProps) {
  return (
    <div className={KPI_CARD_CLS}>
      <p className="text-[15px] font-medium text-slate-600 dark:text-slate-400 mb-1.5">{title}</p>
      {isPending ? (
        <Skeleton className="h-[22px] w-24" />
      ) : (
        <>
          <p className="text-base sm:text-lg font-semibold text-gray-900 dark:text-gray-100 tabular-nums [overflow-wrap:anywhere] leading-tight">{value}</p>
          <div className="flex items-center gap-2 mt-1">
            {change !== null && <TrendBadge value={change} />}
            <p className="text-xs text-gray-400 dark:text-gray-500">{changeLabel}</p>
          </div>
        </>
      )}
    </div>
  )
}

// ─── Card 3: Low stock ────────────────────────────────────────────────────────

function LowStockCard({ count, isPending }: { count: number; isPending?: boolean }) {
  const { t } = useLanguage()
  const hasLow = count > 0
  return (
    <Link href="/omborlar" className="flex flex-col">
      <div className={cn(KPI_CARD_CLS, 'flex-1 hover:border-gray-200 dark:hover:border-gray-700')}>
        <p className="text-[15px] font-medium text-slate-600 dark:text-slate-400 mb-1.5 leading-snug">{t('dashboard.kpi.lowStock')}</p>
        {isPending ? (
          <Skeleton className="h-[22px] w-12" />
        ) : (
          <>
            <p className="text-base sm:text-lg font-semibold text-gray-900 dark:text-gray-100 tabular-nums [overflow-wrap:anywhere] leading-tight">{count}</p>
            {hasLow && (
              <span className="mt-1 inline-flex items-center rounded-md bg-amber-50 dark:bg-amber-500/10 px-1.5 py-0.5 text-xs font-medium text-amber-600 dark:text-amber-400 shrink-0">
                {t('dashboard.kpiLowStockSub')}
              </span>
            )}
          </>
        )}
      </div>
    </Link>
  )
}

// ─── Card 4: Monthly goal ─────────────────────────────────────────────────────

function MonthlyGoalCard({ current, goal, isPending }: { current: number; goal: number; isPending?: boolean }) {
  const { t } = useLanguage()
  const { formatPrice } = useCurrency()
  const pctVal = Math.min(100, goal > 0 ? Math.round((current / goal) * 100) : 0)
  return (
    <div className={KPI_CARD_CLS}>
      <p className="text-[15px] font-medium text-slate-600 dark:text-slate-400 mb-1.5">{t('dashboard.kpi.monthlyGoal')}</p>
      {isPending ? (
        <>
          <Skeleton className="h-[22px] w-14" />
          <Skeleton className="h-1 w-full mt-3 rounded-full" />
          <Skeleton className="h-[12px] w-28 mt-2" />
        </>
      ) : (
        <>
          <p className="text-base sm:text-lg font-semibold text-gray-900 dark:text-gray-100 tabular-nums [overflow-wrap:anywhere] leading-tight">{pctVal}%</p>
          <div className="mt-2 h-1 w-full rounded-full bg-gray-200 dark:bg-gray-700 overflow-hidden">
            <div
              className="h-full rounded-full bg-gray-900 dark:bg-gray-100 transition-[width] duration-300"
              style={{ width: `${pctVal}%` }}
            />
          </div>
          <p className="text-xs text-gray-400 dark:text-gray-500 mt-1.5 tabular-nums truncate">
            {formatPrice(current)} / {formatPrice(goal)}
          </p>
        </>
      )}
    </div>
  )
}

// ─── Card 5: Today's sales ────────────────────────────────────────────────────

function TodaySalesCard({ title, count, revenue, prevCount, changeLabel, isPending }: {
  title: string; count: number; revenue: number; prevCount: number; changeLabel: string; isPending?: boolean
}) {
  const { t } = useLanguage()
  const { formatPrice } = useCurrency()
  const changeVal = prevCount > 0 ? ((count - prevCount) / prevCount) * 100 : 0
  return (
    <div className={KPI_CARD_CLS}>
      <p className="text-[15px] font-medium text-slate-600 dark:text-slate-400 mb-1.5">{title}</p>
      {isPending ? (
        <>
          <Skeleton className="h-[22px] w-16" />
          <Skeleton className="h-[14px] w-20 mt-1" />
        </>
      ) : (
        <>
          <p className="text-base sm:text-lg font-semibold text-gray-900 dark:text-gray-100 tabular-nums [overflow-wrap:anywhere] leading-tight">{count} {t('dashboard.unitsSuffix')}</p>
          <div className="flex items-center gap-2 mt-1">
            {prevCount > 0 && <TrendBadge value={changeVal} />}
            {prevCount > 0 && <p className="text-xs text-gray-400 dark:text-gray-500">{changeLabel}</p>}
          </div>
          <p className="text-xs text-gray-400 dark:text-gray-500 mt-1 tabular-nums">{formatPrice(revenue)}</p>
        </>
      )}
    </div>
  )
}

// ─── Card 6: Net profit (gross line-item sales - COGS for the selected period) ─

function NetProfitCard({ amount, isPending }: { amount: number; isPending?: boolean }) {
  const { formatPrice } = useCurrency()
  // A loss must not look like a success: red instead of the brand gradient.
  const loss = !isPending && amount < 0
  return (
    <div className={cn(KPI_HERO_CARD_CLS, loss && 'bg-red-600 dark:bg-red-700')} style={loss ? undefined : { background: 'var(--acc-gradient)' }}>
      <p className="text-[15px] font-medium text-white/80 mb-1.5">Sof foyda</p>
      {isPending ? (
        <Skeleton className="h-[22px] w-24" />
      ) : (
        <p className="text-base sm:text-lg font-semibold tabular-nums [overflow-wrap:anywhere] leading-tight text-white">
          {formatPrice(Math.abs(amount) >= 1000 ? Math.round(amount) : amount)}
        </p>
      )}
    </div>
  )
}

// ─── Page ─────────────────────────────────────────────────────────────────────

const TX_SELECT = '*, transaction_items(product_id, product_name, quantity, price, purchase_price)'

// Period sums computed in the database (retail_dashboard RPC, migration
// 20261119000002) - same rules as the old in-browser sums over every sale.
interface DashAgg {
  cur: { count: number; revenue: number }
  prev: { count: number; revenue: number }
  gross: number
  cogs: number
  buckets: { p: 'c' | 'p'; d: string; h: number; amt: number }[]
  branches: { id: string; revenue: number; receipts: number; profit: number }[]
  products: { id: string; name: string | null; qty: number; revenue: number }[]
}
const EMPTY_AGG: DashAgg = { cur: { count: 0, revenue: 0 }, prev: { count: 0, revenue: 0 }, gross: 0, cogs: 0, buckets: [], branches: [], products: [] }

interface TxRow {
  id: string | null
  customer_id: string | null
  customer_name: string | null
  net_amount: number | null
  date: string | null
  created_at: string | null
  payment_method: string | null
  invoice_id: string | null
  status: string | null
  branch_id?: string | null
  transaction_items: { product_id: string | null; product_name: string | null; quantity: number; price: number; purchase_price: number | null }[] | null
}

function mapTx(tx: TxRow): Transaction {
  return {
    id: tx.id ?? '',
    customerId: tx.customer_id ?? '',
    customerName: tx.customer_name ?? '',
    products: (tx.transaction_items ?? []).map(i => ({
      productId: i.product_id ?? '',
      productName: i.product_name ?? '',
      quantity: i.quantity,
      price: Number(i.price),
      purchasePrice: Number(i.purchase_price ?? 0),
    })),
    // Net of returns (transactions_net.net_amount = total_amount - returned_amount),
    // not the gross sale total — see supabase/migrations/20260717000001_returns_flow.sql.
    totalAmount: Number(tx.net_amount),
    date: tx.date ?? '',
    createdAt: tx.created_at ?? '',
    paymentMethod: tx.payment_method ?? '',
    invoiceId: tx.invoice_id ?? '',
    status: tx.status as Transaction['status'],
  }
}

// Production-only firms (retail section off) get their own role-based start
// page (ProductionHome); none of the retail loading below runs for them.
// Waits for the session so the right one mounts first time.
export default function DashboardPage() {
  const { loading, company, profile } = useSession()
  // Retail + production sections both on: "Do'kon | Zavod" tabs, last one remembered.
  const [tab, setTab] = useLocalStorage<'shop' | 'plant'>('stylepro-dashboard-tab', 'shop')
  const { t } = useLanguage()
  const modules = company?.modules ?? { retail: true, production: false }
  const productionOnly = modules.production && !modules.retail
  const perms = withDefaultPermissions(profile?.permissions as Partial<Permissions> | null)
  const seesPlant = modules.retail && modules.production
    && (profile?.role === 'owner' || PRODUCTION_PERMISSION_KEYS.some(k => perms[k]))
  if (loading) {
    return (
      <div className="space-y-5">
        <Skeleton className="h-7 w-48" />
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
          {[0, 1, 2, 3].map(i => <Skeleton key={i} className="h-[110px] rounded-xl" />)}
        </div>
      </div>
    )
  }
  // Distributsiya-only firm (no shop, no plant): its own home.
  if (modules.distribution && !modules.retail && !modules.production) return <DistOrdersPage />
  if (productionOnly) return <ProductionHome />
  if (!seesPlant) return <RetailDashboardPage />
  return (
    <div className="min-w-0 space-y-5">
      <Segmented<'shop' | 'plant'>
        value={tab}
        onChange={setTab}
        options={[
          { value: 'shop', label: t('prodHome.tabs.shop') },
          { value: 'plant', label: t('prodHome.tabs.plant') },
        ]}
      />
      {tab === 'plant' ? <ProductionHome /> : <RetailDashboardPage />}
    </div>
  )
}

const NO_TX: Transaction[] = []

function RetailDashboardPage() {
  const { t } = useLanguage()
  // Recent sale row click: the receipt (products are inside, not in the list).
  const [openSaleId, setOpenSaleId] = useState<string | null>(null)
  const { formatPrice, formatShortPrice } = useCurrency()
  const paymentStatus = usePaymentStatus()
  const { resolvedTheme } = useTheme()
  const [mounted, setMounted] = useState(false)
  useEffect(() => setMounted(true), [])
  const isDark = mounted && resolvedTheme === 'dark'

  const [config, setConfig] = useDashboardConfig()
  const [topChartView] = useState<'product' | 'category'>('product')
  const usdFirm = useBaseCurrency() === 'USD'
  const [somGoal] = useLocalStorage<number>('stylepro-monthly-goal', 10000000)
  const [usdGoal] = useLocalStorage<number>('stylepro-monthly-goal-usd', 10000)
  const monthlyGoal = usdFirm ? usdGoal : somGoal
  const [categoryById, setCategoryById] = useState<Map<string, string>>(new Map())
  const [agg, setAgg] = useState<DashAgg>(EMPTY_AGG)
  const [recentSales, setRecentSales] = useState<Transaction[]>([])
  const [lowStockCount2, setLowStockCount2] = useState(0)
  const [staticLoading, setStaticLoading] = useState(true)
  const [txLoading, setTxLoading] = useState(true)
  const dataLoading = staticLoading || txLoading
  const [companyBalance, setCompanyBalance] = useState<number | null>(null)
  const { branches, canSeeAllBranches, activeBranchId } = useSession()
  const isMultiBranch = useIsMultiBranch()
  const applyBranch = useBranchFilter()
  // Rang bo'yicha qoldiq nazorati: the card counts low colors (same feed as the header bell).
  const colorStockOn = useSettings().settings.retail.colorStock

  // Period-independent data: category map, low-stock count, balance, the 10
  // most recent sales. Paged so big catalogs aren't cut at PostgREST's
  // 1000-row cap; only the columns actually used are fetched.
  useEffect(() => {
    let active = true
    const supabase = createClient()

    // Last values for this branch: shown at once on return, refreshed below.
    const staticKey = `dash-static|${activeBranchId ?? ''}|${colorStockOn ? 'c' : 'v'}`
    const cachedStatic = readPageCache<{ balance: number | null; categories: [string, string][]; low: number; recent: Transaction[] }>(staticKey)
    if (cachedStatic) {
      setCompanyBalance(cachedStatic.balance)
      setCategoryById(new Map(cachedStatic.categories))
      setLowStockCount2(cachedStatic.low)
      setRecentSales(cachedStatic.recent)
      setStaticLoading(false)
    }

    async function load() {
      // Low-stock count is computed in the DB (retail_low_stock_count,
      // migration 20261115000001); the size rows are only downloaded when
      // that RPC is not available yet.
      const lowRpc = colorStockOn
        ? (supabase.rpc as unknown as (fn: string, args: object) => PromiseLike<{ data: unknown[] | null; error: unknown }>)('retail_low_stock_colors', { p_branch_id: activeBranchId, p_limit: 1000 })
          .then(r => ({ data: r.error ? null : (r.data ?? []).length, error: r.error }))
        : (supabase.rpc as unknown as (fn: string, args: object) => PromiseLike<{ data: number | null; error: unknown }>)('retail_low_stock_count', { p_branch_id: activeBranchId })
      const [productRes, lowRes, recentRes, { data: companyRow }] = await Promise.all([
        fetchAllRows((from, to) =>
          supabase.from('products').select('id, category, min_stock').order('id').range(from, to)),
        Promise.resolve(lowRpc),
        applyBranch(supabase
          .from('transactions_net')
          .select(TX_SELECT)
          .eq('status', 'completed'))
          .order('created_at', { ascending: false })
          .limit(10),
        supabase.from('companies').select('balance').maybeSingle(),
      ])

      if (!active) return
      const balance = companyRow ? Number(companyRow.balance ?? 0) : null
      setCompanyBalance(balance)

      const productRows = productRes.data as { id: string; category: string | null; min_stock: number }[]
      const categories = productRows.map(p => [p.id, p.category ?? ''] as [string, string])
      setCategoryById(new Map(categories))
      let low = 0
      if (!lowRes.error && lowRes.data !== null) {
        low = Number(lowRes.data)
      } else {
        const sizeRes = await fetchAllRows((from, to) =>
          applyBranch(supabase.from('product_sizes').select('product_id, stock').gt('stock', 0)).order('id').range(from, to))
        if (!active) return
        const minStockMap = new Map(productRows.map(p => [p.id, p.min_stock]))
        low = (sizeRes.data as { product_id: string; stock: number }[]).filter(sz =>
          sz.stock > 0 && sz.stock <= (minStockMap.get(sz.product_id) ?? 5)
        ).length
      }
      setLowStockCount2(low)

      const recent = ((recentRes.data ?? []) as unknown as TxRow[]).map(mapTx)
      setRecentSales(recent)
      writePageCache(staticKey, { balance, categories, low, recent })
      setStaticLoading(false)
    }

    load()
    return () => { active = false }
  }, [applyBranch, activeBranchId, colorStockOn]) // refetch on branch switch

  const {
    period, setPeriod,
    customStart, setCustomStart,
    customEnd, setCustomEnd,
    category, setCategory,
    paymentMethod, setPaymentMethod,
    range, prevRange,
    hasActiveFilters, isPending: filterPending, reset,
  } = useDashboardFilter(NO_TX, categoryById)

  // The period's sums come from the database (retail_dashboard): only totals,
  // per-day/2-hour buckets, per-branch and per-product rows are downloaded,
  // never the individual sales, so the page stays fast at any data volume.
  const payFilter = paymentMethod === FILTER_ALL ? null : paymentMethod
  const catFilter = category === FILTER_ALL ? null : category
  useEffect(() => {
    let active = true
    const supabase = createClient()
    const key = `dash-agg|${range.start}|${range.end}|${prevRange.start}|${prevRange.end}|${activeBranchId ?? ''}|${payFilter ?? ''}|${catFilter ?? ''}`
    const cached = readPageCache<DashAgg>(key)
    if (cached) { setAgg(cached); setTxLoading(false) } else setTxLoading(true)

    // bind: rpc() reads this.rest internally (a detached call throws).
    const rpc = supabase.rpc.bind(supabase) as unknown as (fn: string, args: object) => PromiseLike<{ data: DashAgg | null; error: unknown }>
    Promise.resolve(rpc('retail_dashboard', {
      p_start: range.start, p_end: range.end, p_prev_start: prevRange.start, p_prev_end: prevRange.end,
      p_branch_id: activeBranchId, p_payment: payFilter, p_category: catFilter,
    })).then(({ data, error }) => {
      if (!active) return
      if (!error && data) {
        const next: DashAgg = {
          cur: { count: Number(data.cur.count), revenue: Number(data.cur.revenue) },
          prev: { count: Number(data.prev.count), revenue: Number(data.prev.revenue) },
          gross: Number(data.gross), cogs: Number(data.cogs),
          buckets: data.buckets.map(x => ({ ...x, amt: Number(x.amt) })),
          branches: data.branches.map(x => ({ ...x, revenue: Number(x.revenue), receipts: Number(x.receipts), profit: Number(x.profit) })),
          products: data.products.map(x => ({ ...x, qty: Number(x.qty), revenue: Number(x.revenue) })),
        }
        setAgg(next)
        writePageCache(key, next)
      }
      setTxLoading(false)
    })
    return () => { active = false }
  }, [range.start, range.end, prevRange.start, prevRange.end, activeBranchId, payFilter, catFilter])

  // Operating expenses of the period (ijara, maosh, ...). "Sof foyda" is
  // gross profit minus these, same business-day rule as reports/moliya.
  const [periodExpenses, setPeriodExpenses] = useState(0)
  useEffect(() => {
    let active = true
    const supabase = createClient()
    const shift = (ymd: string, days: number) => {
      const d = new Date(`${ymd}T00:00:00.000Z`)
      d.setUTCDate(d.getUTCDate() + days)
      return d.toISOString().slice(0, 10)
    }
    type ExpRow = { amount: number | string; date: string } & ExpenseWithCategory
    fetchAllRows<ExpRow>((a, b) => applyBranch(supabase.from('expenses').select('amount, date, expense_categories(name)')
      .gte('date', shift(range.start, -1)).lte('date', `${shift(range.end, 1)}T23:59:59.999Z`))
      .order('id').range(a, b) as unknown as PromiseLike<{ data: ExpRow[] | null; error: unknown }>,
    ).then(({ data, error }) => {
      if (!active || error) return
      let sum = 0
      for (const r of data) {
        // A service's executor payout is covered by the service money in the sale total: not an operating expense.
        if (isServicePayout(r)) continue
        const day = businessDay(r.date)
        if (day >= range.start && day <= range.end) sum += Number(r.amount) || 0
      }
      setPeriodExpenses(sum)
    })
    return () => { active = false }
  }, [range.start, range.end, applyBranch])

  // Write-off (spisaniya) loss of the period, same rule as reports/moliya: without
  // it "Sof foyda" here and there differed by exactly this amount.
  const [periodLoss, setPeriodLoss] = useState(0)
  useEffect(() => {
    let active = true
    const supabase = createClient()
    type Brak = { quantity: number | string; purchase_price: number | string | null; product_size_id: string | null }
    ;(async () => {
      const { data, error } = await fetchAllRows<Brak>((a, b) => applyBranch(supabase.from('stock_out_entries')
        .select('quantity, date, product_size_id, purchase_price')
        .eq('entry_type', 'brak').gte('date', range.start).lte('date', range.end))
        .order('id').range(a, b) as unknown as PromiseLike<{ data: Brak[] | null; error: unknown }>)
      if (!active || error) return
      // Old rows carry no price of their own: take the variant's purchase price.
      const ids = data.filter(r => r.purchase_price == null && r.product_size_id).map(r => r.product_size_id as string)
      const prices = new Map<string, number>()
      for (let i = 0; i < ids.length; i += 200) {
        const { data: sizes } = await supabase.from('product_sizes').select('id, purchase_price').in('id', ids.slice(i, i + 200))
        for (const s of sizes ?? []) prices.set(s.id, Number(s.purchase_price ?? 0))
      }
      if (!active) return
      setPeriodLoss(data.reduce((s, r) => s + Number(r.quantity) * (r.purchase_price != null ? Number(r.purchase_price) : prices.get(r.product_size_id ?? '') ?? 0), 0))
    })()
    return () => { active = false }
  }, [range.start, range.end, applyBranch])

  // Warehouse state right now (not the period): what the stock on hand cost
  // and what it would bring at today's selling prices.
  //   cost   = Σ stock × purchase price (weighted average)
  //   profit = Σ stock × (selling price − purchase price)
  //   Warehouses switched off with "Hisobotlarda ko'rsatish" are left out
  //   (lib/reportWarehouses.ts); totals are kept per warehouse so the switch
  //   applies without refetching.
  type StockByWh = Record<string, { cost: number; sales: number }>
  const [stockByWh, setStockByWh] = useState<StockByWh | null>(null)
  const hiddenWarehouses = useHiddenReportWarehouses()
  useEffect(() => {
    let active = true
    const key = `dash-stockvalue-wh|${activeBranchId ?? ''}`
    const cached = readPageCache<StockByWh>(key)
    if (cached) setStockByWh(cached)
    const supabase = createClient()
    type Row = { stock: number; warehouse_id: string | null; purchase_price: number | null; selling_price: number | null; products: { price: number | null } | null }
    fetchAllRows<Row>((from, to) => applyBranch(supabase.from('product_sizes')
      .select('stock, warehouse_id, purchase_price, selling_price, products(price)')
      .gt('stock', 0))
      .order('id').range(from, to) as unknown as PromiseLike<{ data: Row[] | null; error: unknown }>,
    ).then(({ data, error }) => {
      if (!active || error) return
      const next: StockByWh = {}
      for (const r of data) {
        const qty = Number(r.stock) || 0
        const sell = Number(r.selling_price) > 0 ? Number(r.selling_price) : Number(r.products?.price ?? 0)
        const acc = (next[r.warehouse_id ?? ''] ??= { cost: 0, sales: 0 })
        acc.cost += qty * Number(r.purchase_price ?? 0)
        acc.sales += qty * sell
      }
      setStockByWh(next)
      writePageCache(key, next)
    })
    return () => { active = false }
  }, [activeBranchId, applyBranch])
  const kirim = useMemo(() => {
    if (!stockByWh) return null
    let cost = 0, sales = 0
    for (const [wh, v] of Object.entries(stockByWh)) {
      if (isHiddenWarehouse(hiddenWarehouses, wh)) continue
      cost += v.cost
      sales += v.sales
    }
    return { cost: Math.round(cost * 100) / 100, sales: Math.round(sales * 100) / 100 }
  }, [stockByWh, hiddenWarehouses])

  const isPending = dataLoading || filterPending

  const axisTick = { fill: isDark ? '#A1A1AA' : '#637A98', fontSize: 11 }
  const gridProps = { strokeDasharray: '3 3', stroke: isDark ? 'rgba(255,255,255,0.08)' : '#DDE6EF', vertical: false } as const
  const monoStrong = isDark ? '#9AA8E0' : '#005A9C'
  const monoSoft   = '#A1A1AA'
  const cursorArea = isDark ? 'rgba(255,255,255,0.08)' : '#DDE6EF'
  const primaryLineColor = isDark ? '#9AA8E0' : '#005A9C'

  const curRevenue = agg.cur.revenue
  const prvRevenue = agg.prev.revenue

  // Sof foyda (net profit) = gross line-item sales minus COGS minus the
  // period's expenses (xarajatlar):
  //   SUM(price * quantity) - SUM(purchase_price * quantity) - SUM(expenses.amount) - write-off loss
  // Note: unlike curRevenue (tx.totalAmount = net_amount, already adjusted for
  // returns), curGrossSales is the raw line-item total and does not net out
  // returns the same way — for periods with returns, this KPI and the revenue
  // KPI cards are on slightly different bases.
  const curGrossSales = agg.gross
  const curCOGS = agg.cogs
  const netProfit = curGrossSales - curCOGS - periodExpenses - periodLoss

  // "By branch" breakdown — owner/admin on "All branches" in a multi-branch
  // company only. Same bases as the KPI cards above (revenue = net_amount,
  // receipts = sale count, profit = line-item sales − COGS) over the same
  // filtered transactions, so the rows sum to the KPI totals.
  const showByBranch = isMultiBranch && canSeeAllBranches && activeBranchId === null
  const byBranchRows = useMemo(() => {
    if (!showByBranch) return []
    const rows = new Map<string, { id: string; name: string; revenue: number; receipts: number; profit: number }>()
    for (const b of branches) {
      if (b.isActive) rows.set(b.id, { id: b.id, name: b.name, revenue: 0, receipts: 0, profit: 0 })
    }
    for (const x of agg.branches) {
      const bid = x.id
      let r = rows.get(bid)
      if (!r) {
        const b = branches.find(y => y.id === bid)
        r = { id: bid, name: b?.name ?? t('branchReports.unknownBranch'), revenue: 0, receipts: 0, profit: 0 }
        rows.set(bid, r)
      }
      r.revenue += x.revenue
      r.receipts += x.receipts
      r.profit += x.profit
    }
    return Array.from(rows.values()).sort((a, b) => b.revenue - a.revenue)
  }, [showByBranch, branches, agg.branches, t])



  // Top categories — donut chart, reacts to the active filters
  const topCategoriesChart = useMemo<TopProductSlice[]>(() => {
    const map: Record<string, { qty: number; revenue: number }> = {}
    agg.products.forEach(item => {
      const cat = categoryById.get(item.id) ?? t('dashboard.topProducts.others')
      if (!map[cat]) map[cat] = { qty: 0, revenue: 0 }
      map[cat].qty += item.qty
      map[cat].revenue += item.revenue
    })
    const sorted = Object.entries(map)
      .map(([name, v]) => ({ name, ...v }))
      .sort((a, b) => b.qty - a.qty)

    const top = sorted.slice(0, 4)
    const rest = sorted.slice(4)
    const restTotal = rest.reduce(
      (acc, r) => ({ qty: acc.qty + r.qty, revenue: acc.revenue + r.revenue }),
      { qty: 0, revenue: 0 },
    )

    const slices = [...top]
    if (restTotal.qty > 0) slices.push({ name: t('dashboard.topProducts.others'), ...restTotal })

    const total = slices.reduce((s, x) => s + x.qty, 0)
    return slices.map((s, i) => ({
      ...s,
      pct: total > 0 ? Math.round((s.qty / total) * 100) : 0,
      color: SLICE_COLORS[i % SLICE_COLORS.length],
    }))
  }, [t, categoryById, agg.products])

  // Top products by product — donut chart, reacts to the active filters
  const topProductsByProductChart = useMemo<TopProductSlice[]>(() => {
    const map: Record<string, { name: string; qty: number; revenue: number }> = {}
    agg.products.forEach(item => {
      const key = item.id
      if (!map[key]) map[key] = { name: item.name ?? '', qty: 0, revenue: 0 }
      map[key].qty += item.qty
      map[key].revenue += item.revenue
    })
    const sorted = Object.values(map)
      .sort((a, b) => b.qty - a.qty)

    const top = sorted.slice(0, 4)
    const rest = sorted.slice(4)
    const restTotal = rest.reduce(
      (acc, r) => ({ qty: acc.qty + r.qty, revenue: acc.revenue + r.revenue }),
      { qty: 0, revenue: 0 },
    )

    const slices = [...top]
    if (restTotal.qty > 0) slices.push({ name: t('dashboard.topProducts.others'), ...restTotal })

    const total = slices.reduce((s, x) => s + x.qty, 0)
    return slices.map((s, i) => ({
      ...s,
      pct: total > 0 ? Math.round((s.qty / total) * 100) : 0,
      color: SLICE_COLORS[i % SLICE_COLORS.length],
    }))
  }, [t, agg.products])

  const activeChart = topChartView === 'product' ? topProductsByProductChart : topCategoriesChart
  const topProductsTotal = activeChart.reduce((s, p) => s + p.qty, 0)

  // Comparison chart — granularity adapts to the selected period
  const weekdayLabels = WEEKDAY_KEYS.map(t)
  const monthLabels = MONTH_KEYS.map(t)
  // The DB returns sums per sale date and 2-hour slot; turned into one
  // pseudo-sale per slot so the shared bucket builder works unchanged.
  const chartBuckets = useMemo(() => {
    const slot = (x: DashAgg['buckets'][number]) => ({
      date: x.d, createdAt: `${x.d}T${String(x.h * 2).padStart(2, '0')}:00:00+05:00`, totalAmount: x.amt,
    }) as unknown as Transaction
    return buildChartBuckets(range, prevRange,
      agg.buckets.filter(x => x.p === 'c').map(slot), agg.buckets.filter(x => x.p === 'p').map(slot),
      weekdayLabels, monthLabels)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [range, prevRange, agg.buckets, t])

  return (
    <div className="space-y-5">
      {paymentStatus.daysLeft !== null && paymentStatus.daysLeft >= 0 && paymentStatus.daysLeft <= 3 && (
        <div className="mb-4 text-sm text-red-600 dark:text-red-400">
          To&apos;lovga {paymentStatus.daysLeft} kun qoldi — {paymentStatus.monthlyFee.toLocaleString()} UZS
        </div>
      )}

      {companyBalance !== null && companyBalance < 0 && (
        <div className="bg-red-50 dark:bg-red-500/10 border border-red-200 dark:border-red-900 rounded-lg px-4 py-3">
          <span className="text-sm text-red-700 dark:text-red-300">
            <AlertTriangle className="mr-1.5 inline h-4 w-4 align-[-3px]" aria-hidden="true" />Balans manfiy ({companyBalance.toLocaleString()} UZS). Iltimos to&apos;lov qiling.
          </span>
        </div>
      )}

      {/* Header + toolbar row */}
      <h1 className="sr-only">{t('dashboard.title')}</h1>

      {/* ── Filter bar ── */}
      <DashboardFilterBar
        period={period} setPeriod={setPeriod}
        customStart={customStart} setCustomStart={setCustomStart}
        customEnd={customEnd} setCustomEnd={setCustomEnd}
        category={category} setCategory={setCategory}
        paymentMethod={paymentMethod} setPaymentMethod={setPaymentMethod}
        hasActiveFilters={hasActiveFilters}
        reset={reset}
        config={config}
        onCustomizeSave={setConfig}
      />

      {/* KPI cards */}
      {(config.showMonthlyRevenue || config.showTotalSales || config.showLowStock || config.showMonthlyGoal || config.showTodaySales) && (
        <div className="flex flex-wrap gap-4 items-stretch [&>*]:grow [&>*]:basis-[150px] sm:[&>*]:basis-[210px]">
          {config.showMonthlyRevenue && (
            <KpiCard
              title={t(`dashboard.periodLabels.revenue.${period}`)}
              value={formatPrice(curRevenue)}
              change={pct(curRevenue, prvRevenue)}
              changeLabel={pct(curRevenue, prvRevenue) === null ? '' : t('dashboard.vsPrevPeriod')}
              icon={Wallet}
              isPending={isPending}
            />
          )}
          <NetProfitCard amount={netProfit} isPending={isPending} />
          {config.showTotalSales && (
            <KpiCard
              title={t('dashboard.kpi.sales')}
              value={`${agg.cur.count} ${t('dashboard.unitsSuffix')}`}
              change={pct(agg.cur.count, agg.prev.count)}
              changeLabel={pct(agg.cur.count, agg.prev.count) === null ? '' : t('dashboard.vsPrevPeriod')}
              icon={ShoppingBag}
              isPending={isPending}
            />
          )}
          <KpiCard
            title={t('dashboard.stockCost')}
            value={formatPrice(kirim?.cost ?? 0)}
            change={null}
            changeLabel={t('dashboard.stockCostHint')}
            icon={PackagePlus}
            isPending={isPending || !kirim}
          />
          <KpiCard
            title={t('dashboard.stockProfit')}
            value={formatPrice((kirim?.sales ?? 0) - (kirim?.cost ?? 0))}
            change={null}
            changeLabel={`${t('dashboard.stockSalesValue')}: ${formatShortPrice(kirim?.sales ?? 0)}`}
            icon={TrendingUp}
            isPending={isPending || !kirim}
          />
          {config.showLowStock && <LowStockCard count={lowStockCount2} isPending={isPending} />}
          {config.showMonthlyGoal && <MonthlyGoalCard current={curRevenue} goal={monthlyGoal} isPending={isPending} />}
          {config.showTodaySales && !config.showTotalSales && (
            <TodaySalesCard
              title={t(`dashboard.periodLabels.sales.${period}`)}
              count={agg.cur.count}
              revenue={curRevenue}
              prevCount={agg.prev.count}
              changeLabel={t('dashboard.vsPrevPeriod')}
              isPending={isPending}
            />
          )}
        </div>
      )}

      {/* ── By branch (multi-branch, owner/admin on "All branches") ── */}
      {showByBranch && (
        <div className={cn(CARD_CLS, 'p-6')}>
          <p className="mb-4 text-sm font-semibold text-gray-900 dark:text-gray-100">{t('branchReports.byBranchTitle')}</p>
          {isPending ? (
            <div className="space-y-2.5">
              {[0, 1, 2].map(i => <Skeleton key={i} className="h-[18px] w-full" />)}
            </div>
          ) : (
            <div className="overflow-x-auto -mx-6">
              <table className="w-full text-[13px]">
                <thead>
                  <tr className="border-b border-gray-100 dark:border-gray-800 text-left text-gray-400 dark:text-gray-500">
                    <th className="px-6 py-2 font-medium">{t('branchReports.branch')}</th>
                    <th className="px-6 py-2 font-medium text-right">{t('branchReports.revenue')}</th>
                    <th className="px-6 py-2 font-medium text-right">{t('branchReports.receipts')}</th>
                    <th className="px-6 py-2 font-medium text-right">{t('branchReports.profit')}</th>
                  </tr>
                </thead>
                <tbody>
                  {byBranchRows.map(r => (
                    <tr key={r.id || 'none'} className="border-b border-gray-50 dark:border-gray-800/60 last:border-0">
                      <td className="px-6 py-2.5 text-gray-900 dark:text-gray-100 font-medium whitespace-nowrap">{r.name}</td>
                      <td className="px-6 py-2.5 text-right text-gray-900 dark:text-gray-100 tabular-nums whitespace-nowrap">{formatPrice(r.revenue)}</td>
                      <td className="px-6 py-2.5 text-right text-gray-500 dark:text-gray-400 tabular-nums">{r.receipts}</td>
                      <td className={cn('px-6 py-2.5 text-right tabular-nums whitespace-nowrap', r.profit < 0 ? 'text-red-600 dark:text-red-400' : 'text-gray-900 dark:text-gray-100')}>{formatPrice(r.profit)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* ── Main chart card: Jami daromad — full width ── */}
      <div className={cn(CARD_CLS, 'p-6')}>
        <div className="flex items-start justify-between mb-1">
          <div>
            <p className="text-sm font-semibold text-gray-900 dark:text-gray-100">{t('dashboard.totalRevenue')}</p>
            <p className="text-2xl font-bold text-gray-900 dark:text-gray-100 tabular-nums mt-0.5">{formatPrice(curRevenue)}</p>
          </div>
          <div className="flex items-center gap-4 shrink-0">
            <div className="flex items-center gap-4 mt-1">
              <span className="flex items-center gap-1.5 text-[12px] text-gray-500 dark:text-gray-400">
                <span className="inline-block h-2 w-4 rounded-sm shrink-0" style={{ background: primaryLineColor }} />
                {t('dashboard.current')}
              </span>
              <span className="flex items-center gap-1.5 text-[12px] text-gray-400 dark:text-gray-500">
                <span className="inline-block h-2 w-4 rounded-sm shrink-0" style={{ background: monoSoft }} />
                {t('dashboard.previous')}
              </span>
            </div>
          </div>
        </div>

        <div style={{ height: 240 }} className="mt-4">
          {isPending ? (
            <Skeleton className="h-full w-full rounded-lg" />
          ) : (
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={chartBuckets} margin={{ top: 4, right: 4, bottom: 0, left: 4 }}>
                <defs>
                  <linearGradient id="gradCur" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%"  stopColor={primaryLineColor} stopOpacity={0.25} />
                    <stop offset="95%" stopColor={primaryLineColor} stopOpacity={0} />
                  </linearGradient>
                  <linearGradient id="gradPrv" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%"  stopColor={monoSoft} stopOpacity={0.08} />
                    <stop offset="95%" stopColor={monoSoft} stopOpacity={0.01} />
                  </linearGradient>
                </defs>
                <CartesianGrid {...gridProps} />
                <XAxis dataKey="label" tick={axisTick} axisLine={false} tickLine={false} interval={Math.max(0, Math.floor(chartBuckets.length / 8))} />
                <YAxis tickFormatter={formatShortPrice} tick={axisTick} axisLine={false} tickLine={false} width={52} />
                <Tooltip
                  contentStyle={{ borderRadius: 8, border: `1px solid ${isDark ? 'rgba(255,255,255,0.08)' : '#DDE6EF'}`, background: isDark ? '#1B1B1F' : '#fff', fontSize: 12, color: isDark ? '#FAFAFA' : '#1B365D' }}
                  formatter={(v, name) => [formatPrice(v as number), name === 'current' ? t('dashboard.current') : t('dashboard.previous')]}
                  cursor={{ stroke: cursorArea, strokeWidth: 1 }}
                />
                <Area type="monotone" dataKey="previous" stroke={monoSoft} strokeWidth={1.5} strokeDasharray="5 4" fill="url(#gradPrv)" dot={false} />
                <Area type="monotone" dataKey="current"  stroke={primaryLineColor} strokeWidth={2} fill="url(#gradCur)" dot={false} activeDot={{ r: 4, fill: primaryLineColor, stroke: isDark ? '#1B1B1F' : '#fff', strokeWidth: 2 }} />
              </AreaChart>
            </ResponsiveContainer>
          )}
        </div>
      </div>

      {/* ── Bottom row: Sotuv (bar chart) + Top mahsulotlar (donut) ── */}
      {(config.showDailyChart || config.showTopProducts) && (
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">

        {/* Sotuv — bar chart (current vs previous period) */}
        {config.showDailyChart && (
        <div className={cn(CARD_CLS, 'p-6', !config.showTopProducts && 'md:col-span-2')}>
          <div className="flex items-center justify-between mb-4">
            <p className="flex items-center gap-2 text-sm font-semibold text-gray-900 dark:text-gray-100">
              <BarChart3 className="h-4 w-4 text-gray-400 dark:text-gray-500" />
              {t('dashboard.dailySales.title')}
            </p>
          </div>
          <div style={{ height: 240 }}>
            {isPending ? (
              <Skeleton className="h-full w-full rounded-lg" />
            ) : (
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={chartBuckets} margin={{ top: 4, right: 4, bottom: 0, left: 4 }} barCategoryGap="18%">
                  <CartesianGrid {...gridProps} />
                  <XAxis
                    dataKey="label"
                    tick={{ fill: isDark ? '#A1A1AA' : '#637A98', fontSize: 10 }}
                    axisLine={false}
                    tickLine={false}
                    interval={Math.max(0, Math.floor(chartBuckets.length / 8))}
                  />
                  <YAxis
                    tickFormatter={formatShortPrice}
                    tick={axisTick}
                    axisLine={false}
                    tickLine={false}
                    width={52}
                  />
                  <Tooltip
                    content={<DailySalesTooltip />}
                    cursor={{ fill: cursorArea }}
                  />
                  {/* One bar per day (no previous-period comparison): a whole month fits the card. */}
                  <Bar dataKey="current" name="current" fill={monoStrong} radius={[4, 4, 0, 0]} maxBarSize={40} />
                </BarChart>
              </ResponsiveContainer>
            )}
          </div>
        </div>
        )}

        {/* Top mahsulotlar — donut chart */}
        {config.showTopProducts && (
        <div className={cn(CARD_CLS, 'p-6', !config.showDailyChart && 'md:col-span-2')}>
          <div className="flex items-center justify-between mb-6">
            <p className="flex items-center gap-2 text-sm font-semibold text-gray-900 dark:text-gray-100">
              <Trophy className="h-4 w-4 text-gray-400 dark:text-gray-500" />
              {topChartView === 'product' ? t('dashboard.topProducts.title') : t('dashboard.topProducts.categoryTitle')}
            </p>
          </div>

          {isPending ? (
            <>
              <div className="flex items-center justify-center" style={{ height: 200 }}>
                <Skeleton className="h-[200px] w-[200px] rounded-full" />
              </div>
              <div className="mt-5 space-y-2.5">
                {[0, 1, 2, 3].map(i => <Skeleton key={i} className="h-[16px] w-full" />)}
              </div>
            </>
          ) : activeChart.length === 0 ? (
            <p className="py-8 text-center text-sm text-gray-400 dark:text-gray-500">{t('dashboard.recentSales.empty')}</p>
          ) : (
            <>
              <div className="relative" style={{ height: 200 }}>
                <EChartsDonut
                  data={activeChart.map(slice => ({ key: slice.name, name: slice.name, value: slice.qty, color: slice.color }))}
                  isDark={isDark}
                  height={200}
                  formatValue={n => formatQty(n)}
                  valueLabel={t('dashboard.topProducts.tooltipSales')}
                  centerLabel={t('dashboard.topProducts.centerLabel')}
                  centerValue={formatQty(topProductsTotal)}
                  tooltipExtra={index => {
                    const p = activeChart[index]
                    if (!p) return null
                    return { label: t('dashboard.topProducts.tooltipRevenue'), value: formatPrice(p.revenue) }
                  }}
                />
              </div>

              <div className="mt-5 space-y-2.5">
                {activeChart.map(p => (
                  <div key={p.name} className="flex items-center justify-between text-[13px]">
                    <div className="flex items-center gap-2 min-w-0">
                      <span
                        className="h-2.5 w-2.5 rounded-full shrink-0"
                        style={{ backgroundColor: donutSliceColor(p.color, isDark), boxShadow: 'inset 0 0 0 1px rgba(0,0,0,0.08)' }}
                      />
                      <span className="text-gray-700 dark:text-gray-300 truncate">{p.name}</span>
                    </div>
                    <div className="flex items-center gap-3 shrink-0">
                      <span className="text-gray-900 dark:text-gray-100 font-medium tabular-nums">
                        {formatQty(p.qty)}
                      </span>
                      <span className="text-gray-400 dark:text-gray-500 tabular-nums w-9 text-right">{p.pct}%</span>
                    </div>
                  </div>
                ))}
              </div>
            </>
          )}
        </div>
        )}
      </div>
      )}

      {/* ── So'nggi sotuvlar ── */}
      {config.showRecentSales && (
      <div className={cn(CARD_CLS, 'p-6')}>
        <div className="flex items-center justify-between mb-4">
          <p className="text-sm font-semibold text-gray-900 dark:text-gray-100">{t('dashboard.recentSales.title')}</p>
        </div>

        {recentSales.length === 0 ? (
          <p className="py-8 text-center text-sm text-gray-400 dark:text-gray-500">{t('dashboard.recentSales.empty')}</p>
        ) : (
          <div className="overflow-x-auto -mx-6">
            <table className="w-full text-[13px]">
              <thead>
                <tr className="border-b border-gray-100 dark:border-gray-800 text-left text-gray-400 dark:text-gray-500">
                  <th className="px-6 py-2 font-medium">{t('dashboard.recentSales.table.customer')}</th>
                  <th className="px-6 py-2 font-medium text-right">{t('dashboard.recentSales.table.amount')}</th>
                  <th className="px-6 py-2 font-medium">{t('dashboard.recentSales.table.payment')}</th>
                  <th className="px-6 py-2 font-medium">{t('dashboard.recentSales.table.date')}</th>
                </tr>
              </thead>
              <tbody>
                {recentSales.map(tx => (
                  <tr key={tx.id} onClick={() => tx.id && setOpenSaleId(tx.id)} className="cursor-pointer border-b border-gray-50 dark:border-gray-800/60 last:border-0 hover:bg-gray-50 dark:hover:bg-gray-800/40 transition-colors">
                    <td className="px-6 py-2.5 text-gray-900 dark:text-gray-100 font-medium whitespace-nowrap">
                      {tx.customerName || t('dashboard.recentSales.guestCustomer')}
                    </td>
                    <td className="px-6 py-2.5 text-right text-gray-900 dark:text-gray-100 font-medium tabular-nums whitespace-nowrap">
                      {formatPrice(tx.totalAmount)}
                    </td>
                    <td className="px-6 py-2.5 text-gray-500 dark:text-gray-400 whitespace-nowrap">{tx.paymentMethod}</td>
                    <td className="px-6 py-2.5 text-gray-400 dark:text-gray-500 whitespace-nowrap">{saleWhen(tx)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
      )}
      <SaleDetailDialog transactionId={openSaleId} onClose={() => setOpenSaleId(null)} />
    </div>
  )
}
