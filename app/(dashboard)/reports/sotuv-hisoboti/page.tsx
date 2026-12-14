'use client'

import { Fragment, useEffect, useMemo, useState } from 'react'
import { ArrowDown, ArrowUp, Loader2 } from 'lucide-react'
import { createClient } from '@/lib/supabase/client'
import { fetchAllByIds, fetchAllRows } from '@/lib/supabase/helpers'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { useProductUnits } from '@/lib/useProductUnits'
import { useCurrency } from '@/lib/currency/CurrencyContext'
import { useFeatures } from '@/lib/features'
import { useActiveBranchId, useBranchFilter } from '@/lib/session/useBranch'
import { readPageCache, writePageCache } from '@/lib/pageCache'
import { formatDate, formatDateTime } from '@/lib/utils/formatters'
import { cn } from '@/lib/utils'
import { DateRangeFilter, type DateRangeValue } from '@/components/ui/date-range-filter'
import { Sheet, SheetContent, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { SaleDetailDialog } from '@/components/sales/SaleDetailDialog'
import { MultiSelectFilter } from '@/components/reports/MultiSelectFilter'
import { ReportHeader, downloadCsv, monthToDate } from '@/components/reports/ReportKit'

// "Sotuv hisoboti": one row per product with what was sold (to customers /
// over the counter / as a gift), what came back and the net result, every
// amount drilling down to the receipts behind it. Same basis as the other
// sales reports: a sale on its sale day (fully returned sales included), a
// return as its own line on its return day.

interface ItemRow {
  id: string
  transaction_id: string
  product_id: string | null
  product_name: string | null
  quantity: number
  price: number
  is_gift: boolean
  transactions: { date: string; created_at: string; number: number | null; status: string; customer_id: string | null; customer_name: string | null; cashier_name: string | null } | null
}

interface ReturnLine {
  return_id: string
  day: string
  transaction_id: string | null
  product_id: string | null
  product_name: string | null
  category: string | null
  quantity: number
  refund_amount: number
}

interface TxnInfo { id: string; number: number | null; customer_id: string | null; customer_name: string | null; cashier_name: string | null }
interface ProductInfo { id: string; name: string; category: string }

type Channel = 'customer' | 'retail' | 'gift'
type Bucket = Channel | 'return'
const ALL_CHANNELS: Channel[] = ['customer', 'retail', 'gift']
const SALE_STATUSES = ['completed', 'cancelled']

interface Row {
  key: string
  name: string
  category: string
  cQty: number; cSum: number
  rQty: number; rSum: number
  gQty: number
  retQty: number; retSum: number
  totalSum: number
}

interface Doc { id: string; txnId: string | null; number: number | null; at: string; party: string; qty: number; price: number; sum: number }

type SortKey = 'name' | 'category' | 'cQty' | 'cSum' | 'rQty' | 'rSum' | 'gQty' | 'retQty' | 'retSum' | 'totalSum'

interface Col { key: SortKey; label: string; group?: string; groupStart?: boolean; align?: 'left' | 'right'; bucket?: Bucket; money?: boolean }

export default function SalesDetailReportPage() {
  const { t } = useLanguage()
  const { fmt: fmtUnitQty } = useProductUnits()
  const { formatPrice } = useCurrency()
  const { features } = useFeatures()
  const giftsOn = !!features.gifts
  const applyBranch = useBranchFilter()
  const activeBranchId = useActiveBranchId()

  const [range, setRange] = useState<DateRangeValue | null>(monthToDate)
  const [loading, setLoading] = useState(true)
  const [items, setItems] = useState<ItemRow[]>([])
  const [returns, setReturns] = useState<ReturnLine[]>([])
  const [returnTxns, setReturnTxns] = useState<Map<string, TxnInfo>>(new Map())
  const [products, setProducts] = useState<ProductInfo[]>([])

  const [categorySel, setCategorySel] = useState<string[]>([])
  const [customerSel, setCustomerSel] = useState<string[]>([])
  const [cashierSel, setCashierSel] = useState<string[]>([])
  const [channelSel, setChannelSel] = useState<Channel[]>(ALL_CHANNELS)
  const [showIdle, setShowIdle] = useState(false)
  const [sort, setSort] = useState<{ key: SortKey; dir: 'asc' | 'desc' }>({ key: 'name', dir: 'asc' })

  const [drawer, setDrawer] = useState<{ row: Row; bucket: Bucket } | null>(null)
  const [openTxn, setOpenTxn] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    ;(async () => {
      const cacheKey = `reports/sotuv-hisoboti.v2|${range?.from ?? ''}|${range?.to ?? ''}|${activeBranchId ?? ''}`
      type Cache = { items: ItemRow[]; returns: ReturnLine[]; returnTxns: [string, TxnInfo][]; products: ProductInfo[] }
      const cached = readPageCache<Cache>(cacheKey)
      if (cached) {
        setItems(cached.items); setReturns(cached.returns)
        setReturnTxns(new Map(cached.returnTxns)); setProducts(cached.products); setLoading(false)
      } else setLoading(true)
      const supabase = createClient()
      const [itemRes, productRes, retRes] = await Promise.all([
        fetchAllRows<ItemRow>((from, to) => {
          let q = applyBranch(supabase.from('transaction_items')
            .select('id, transaction_id, product_id, product_name, quantity, price, is_gift, transactions!inner(date, created_at, number, status, customer_id, customer_name, cashier_name)')
            .in('transactions.status', SALE_STATUSES))
          if (range) q = q.gte('transactions.date', range.from).lte('transactions.date', range.to)
          return q.order('id').range(from, to) as unknown as PromiseLike<{ data: ItemRow[] | null; error: unknown }>
        }),
        fetchAllRows<{ id: string; name: string | null; category: string | null }>((from, to) =>
          supabase.from('products').select('id, name, category').order('id').range(from, to)),
        fetchAllRows<ReturnLine>((from, to) => {
          let q = applyBranch((supabase.from as unknown as (t: string) => ReturnType<typeof supabase.from>)('retail_return_lines')
            .select('return_id, day, transaction_id, product_id, product_name, category, quantity, refund_amount'))
          if (range) q = q.gte('day', range.from).lte('day', range.to)
          return q.order('return_id').order('product_size_id').order('quantity').order('refund_amount')
            .range(from, to) as unknown as PromiseLike<{ data: ReturnLine[] | null; error: unknown }>
        }),
      ])
      // The sale a return belongs to (may lie outside the period): its customer and cashier.
      const retTxnIds = [...new Set(retRes.data.map(r => r.transaction_id).filter((id): id is string => !!id))]
      const txnRes = retTxnIds.length === 0
        ? { data: [] as TxnInfo[], error: null }
        : await fetchAllByIds<TxnInfo>(retTxnIds, (chunk, from, to) =>
            supabase.from('transactions').select('id, number, customer_id, customer_name, cashier_name').in('id', chunk).order('id').range(from, to))
      if (cancelled) return
      const productList = productRes.data.map(p => ({ id: p.id, name: p.name ?? '—', category: p.category ?? '—' }))
      const txnEntries = txnRes.data.map(x => [x.id, x] as [string, TxnInfo])
      setItems(itemRes.data)
      setReturns(retRes.error ? [] : retRes.data)
      setReturnTxns(new Map(txnEntries))
      setProducts(productList)
      if (!itemRes.error && !productRes.error && !retRes.error && !txnRes.error) {
        writePageCache(cacheKey, { items: itemRes.data, returns: retRes.data, returnTxns: txnEntries, products: productList })
      }
      setLoading(false)
    })()
    return () => { cancelled = true }
  }, [range, applyBranch, activeBranchId])

  const categoryOf = useMemo(() => new Map(products.map(p => [p.id, p.category])), [products])

  const options = useMemo(() => {
    const customers = new Map<string, string>()
    const cashiers = new Set<string>()
    for (const it of items) {
      const tx = it.transactions
      if (tx?.customer_id) customers.set(tx.customer_id, tx.customer_name || '—')
      if (tx?.cashier_name) cashiers.add(tx.cashier_name)
    }
    return {
      categories: [...new Set(products.map(p => p.category))].sort((a, b) => a.localeCompare(b)).map(c => ({ value: c, label: c })),
      customers: [...customers.entries()].sort((a, b) => a[1].localeCompare(b[1])).map(([value, label]) => ({ value, label })),
      cashiers: [...cashiers].sort((a, b) => a.localeCompare(b)).map(c => ({ value: c, label: c })),
    }
  }, [items, products])

  // Channels in play: 'Sovg'a' exists only while the gifts module is on.
  const channels = useMemo(() => new Set<Channel>(channelSel.filter(c => giftsOn || c !== 'gift')), [channelSel, giftsOn])
  const filtersActive = categorySel.length > 0 || customerSel.length > 0 || cashierSel.length > 0 || channelSel.length !== ALL_CHANNELS.length

  // Filtered source lines (shared by the table and the drill-down drawer).
  const { fItems, fReturns } = useMemo(() => {
    const cat = new Set(categorySel), cust = new Set(customerSel), cash = new Set(cashierSel)
    const catOk = (c: string) => cat.size === 0 || cat.has(c)
    const fItems = items.filter(it => {
      const tx = it.transactions
      if (it.is_gift && !giftsOn) return false
      const ch: Channel = it.is_gift ? 'gift' : tx?.customer_id ? 'customer' : 'retail'
      if (!channels.has(ch)) return false
      if (!catOk((it.product_id && categoryOf.get(it.product_id)) || '—')) return false
      if (cust.size && !(tx?.customer_id && cust.has(tx.customer_id))) return false
      if (cash.size && !(tx?.cashier_name && cash.has(tx.cashier_name))) return false
      return true
    })
    const fReturns = returns.filter(m => {
      const tx = m.transaction_id ? returnTxns.get(m.transaction_id) : undefined
      const ch: Channel = tx?.customer_id ? 'customer' : 'retail'
      if (!channels.has(ch)) return false
      if (!catOk(m.category || (m.product_id && categoryOf.get(m.product_id)) || '—')) return false
      if (cust.size && !(tx?.customer_id && cust.has(tx.customer_id))) return false
      if (cash.size && !(tx?.cashier_name && cash.has(tx.cashier_name))) return false
      return true
    })
    return { fItems, fReturns }
  }, [items, returns, returnTxns, categoryOf, categorySel, customerSel, cashierSel, channels, giftsOn])

  const rows = useMemo<Row[]>(() => {
    const map = new Map<string, Row>()
    const touch = (key: string, name: string, cat: string) => {
      let r = map.get(key)
      if (!r) {
        r = { key, name, category: cat, cQty: 0, cSum: 0, rQty: 0, rSum: 0, gQty: 0, retQty: 0, retSum: 0, totalSum: 0 }
        map.set(key, r)
      }
      return r
    }
    for (const it of fItems) {
      const qty = Number(it.quantity), sum = Number(it.price) * qty
      const r = touch(it.product_id ?? it.product_name ?? '—', it.product_name ?? '—', (it.product_id && categoryOf.get(it.product_id)) || '—')
      if (it.is_gift) r.gQty += qty
      else if (it.transactions?.customer_id) { r.cQty += qty; r.cSum += sum }
      else { r.rQty += qty; r.rSum += sum }
    }
    for (const m of fReturns) {
      const r = touch(m.product_id ?? m.product_name ?? '—', m.product_name ?? '—', m.category || (m.product_id && categoryOf.get(m.product_id)) || '—')
      r.retQty += Number(m.quantity)
      r.retSum += Number(m.refund_amount)
    }
    // Products with no movement in the period (only when no customer / cashier is picked).
    if (showIdle && customerSel.length === 0 && cashierSel.length === 0) {
      const cat = new Set(categorySel)
      for (const p of products) if (!map.has(p.id) && (cat.size === 0 || cat.has(p.category))) touch(p.id, p.name, p.category)
    }
    const list = [...map.values()]
    for (const r of list) r.totalSum = r.cSum + r.rSum - r.retSum
    return list
  }, [fItems, fReturns, categoryOf, products, showIdle, customerSel, cashierSel, categorySel])

  const sorted = useMemo(() => {
    const dir = sort.dir === 'asc' ? 1 : -1
    return [...rows].sort((a, b) => {
      const va = a[sort.key], vb = b[sort.key]
      return (typeof va === 'number' && typeof vb === 'number' ? va - vb : String(va).localeCompare(String(vb))) * dir
    })
  }, [rows, sort])

  const sums = useMemo(() => rows.reduce((s, r) => ({
    cSum: s.cSum + r.cSum, rSum: s.rSum + r.rSum, retSum: s.retSum + r.retSum, totalSum: s.totalSum + r.totalSum,
  }), { cSum: 0, rSum: 0, retSum: 0, totalSum: 0 }), [rows])

  const bucketLabel: Record<Bucket, string> = {
    customer: t('salesDetail.customers'), retail: t('salesDetail.retail'), gift: t('salesDetail.gift'), return: t('salesDetail.groupReturn'),
  }

  const docs = useMemo<Doc[]>(() => {
    if (!drawer) return []
    const { row, bucket } = drawer
    const guest = t('salesDetail.walkIn')
    if (bucket === 'return') {
      return fReturns
        .filter(m => (m.product_id ?? m.product_name ?? '—') === row.key)
        .map((m, i): Doc => {
          const tx = m.transaction_id ? returnTxns.get(m.transaction_id) : undefined
          const qty = Number(m.quantity), sum = Number(m.refund_amount)
          return { id: `${m.return_id}-${i}`, txnId: m.transaction_id, number: tx?.number ?? null, at: m.day, party: tx?.customer_name || guest, qty, price: qty > 0 ? sum / qty : 0, sum }
        })
        .sort((a, b) => b.at.localeCompare(a.at))
    }
    return fItems
      .filter(it => (it.product_id ?? it.product_name ?? '—') === row.key
        && (it.is_gift ? 'gift' : it.transactions?.customer_id ? 'customer' : 'retail') === bucket)
      .map((it): Doc => {
        const qty = Number(it.quantity), price = Number(it.price)
        return { id: it.id, txnId: it.transaction_id, number: it.transactions?.number ?? null, at: it.transactions?.created_at ?? it.transactions?.date ?? '', party: it.transactions?.customer_name || guest, qty, price, sum: price * qty }
      })
      .sort((a, b) => b.at.localeCompare(a.at))
  }, [drawer, fItems, fReturns, returnTxns, t])

  function toggleChannel(c: Channel) {
    setChannelSel(prev => (prev.includes(c) ? (prev.length > 1 ? prev.filter(x => x !== c) : prev) : [...prev, c]))
  }
  function sortBy(key: SortKey) {
    setSort(prev => (prev.key === key ? { key, dir: prev.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: key === 'name' || key === 'category' ? 'asc' : 'desc' }))
  }
  function resetFilters() { setCategorySel([]); setCustomerSel([]); setCashierSel([]); setChannelSel(ALL_CHANNELS) }

  function exportCsv() {
    const q = t('salesDetail.qty'), sm = t('salesDetail.sum')
    downloadCsv('sotuv_hisoboti',
      [t('salesDetail.product'), t('reportsKit.category'),
        `${t('salesDetail.customers')} ${q}`, `${t('salesDetail.customers')} ${sm}`,
        `${t('salesDetail.retail')} ${q}`, `${t('salesDetail.retail')} ${sm}`,
        ...(giftsOn ? [`${t('salesDetail.gift')} ${q}`] : []),
        `${t('salesDetail.groupReturn')} ${q}`, `${t('salesDetail.groupReturn')} ${sm}`,
        `${t('salesDetail.groupNet')} ${sm}`],
      sorted.map(r => [r.name, r.category, r.cQty, Math.round(r.cSum), r.rQty, Math.round(r.rSum), ...(giftsOn ? [r.gQty] : []), r.retQty, Math.round(r.retSum), Math.round(r.totalSum)]))
  }

  // ─── Table definition ────────────────────────────────────────────────
  const cols: Col[] = [
    { key: 'name', label: t('salesDetail.product') },
    { key: 'category', label: t('reportsKit.category') },
    ...(channels.has('customer') ? [
      { key: 'cQty', label: t('salesDetail.qty'), group: t('salesDetail.customers'), groupStart: true, align: 'right', bucket: 'customer' },
      { key: 'cSum', label: t('salesDetail.sum'), group: t('salesDetail.customers'), align: 'right', bucket: 'customer', money: true },
    ] as Col[] : []),
    ...(channels.has('retail') ? [
      { key: 'rQty', label: t('salesDetail.qty'), group: t('salesDetail.retail'), groupStart: true, align: 'right', bucket: 'retail' },
      { key: 'rSum', label: t('salesDetail.sum'), group: t('salesDetail.retail'), align: 'right', bucket: 'retail', money: true },
    ] as Col[] : []),
    ...(giftsOn && channels.has('gift') ? [
      { key: 'gQty', label: t('salesDetail.qty'), group: t('salesDetail.gift'), groupStart: true, align: 'right', bucket: 'gift' },
    ] as Col[] : []),
    { key: 'retQty', label: t('salesDetail.qty'), group: t('salesDetail.groupReturn'), groupStart: true, align: 'right', bucket: 'return' },
    { key: 'retSum', label: t('salesDetail.sum'), group: t('salesDetail.groupReturn'), align: 'right', bucket: 'return', money: true },
    { key: 'totalSum', label: t('salesDetail.sum'), group: t('salesDetail.groupNet'), groupStart: true, align: 'right', money: true },
  ]
  // Header row 1: merged group captions (the two leading columns have none).
  const groupCells: { label: string; span: number; start: boolean }[] = []
  for (const c of cols) {
    if (!c.group) continue
    const last = groupCells[groupCells.length - 1]
    if (last && last.label === c.group && !c.groupStart) last.span += 1
    else groupCells.push({ label: c.group, span: 1, start: !!c.groupStart })
  }

  function cell(r: Row, c: Col) {
    if (c.key === 'name') return <span className="text-gray-900 dark:text-gray-100">{r.name}</span>
    if (c.key === 'category') return <span className="text-gray-500 dark:text-gray-400">{r.category}</span>
    const n = Number(r[c.key])
    if (c.money) {
      const neg = c.key === 'retSum' && n > 0
      const text = neg ? `−${formatPrice(n)}` : formatPrice(n)
      const tone = neg ? 'text-red-600 dark:text-red-400' : c.key === 'totalSum' ? 'font-semibold text-gray-900 dark:text-gray-100' : 'text-gray-700 dark:text-gray-300'
      if (c.bucket && n !== 0) {
        return (
          <button type="button" onClick={() => setDrawer({ row: r, bucket: c.bucket! })} className={cn('tabular-nums underline decoration-gray-300 dark:decoration-gray-600 underline-offset-2 hover:decoration-current transition-colors', tone)}>
            {text}
          </button>
        )
      }
      return <span className={cn('tabular-nums', n === 0 ? 'text-gray-400 dark:text-gray-500' : tone)}>{text}</span>
    }
    return <span className={cn('tabular-nums', n === 0 ? 'text-gray-400 dark:text-gray-500' : c.key === 'retQty' ? 'text-red-600 dark:text-red-400' : 'text-gray-700 dark:text-gray-300')}>{fmtUnitQty(n, r.key)}</span>
  }

  const th = 'px-4 py-2.5 font-medium whitespace-nowrap bg-gray-50 dark:bg-gray-900 text-gray-500 dark:text-gray-400'
  const sep = 'border-l border-gray-100 dark:border-gray-800'
  const foot = 'px-4 py-3 bg-gray-50 dark:bg-gray-900 border-t border-gray-100 dark:border-gray-800'

  return (
    <div className="space-y-4">
      <ReportHeader title={t('salesDetail.title')} subtitle={t('salesDetail.subtitle')} range={range} onExport={exportCsv} exportLabel={t('reportsKit.export')} showBranch>
        <div className="flex flex-wrap items-end gap-3">
          <div>
            <p className="mb-1 text-xs font-medium text-gray-700 dark:text-gray-300">{t('salesDetail.period')}</p>
            <DateRangeFilter value={range} onChange={setRange} />
          </div>
          <MultiSelectFilter label={t('reportsKit.category')} options={options.categories} selected={categorySel} onChange={setCategorySel} placeholder={t('salesDetail.allCategories')} />
          <div>
            <p className="mb-1 text-xs font-medium text-gray-700 dark:text-gray-300">{t('salesDetail.saleTypes')}</p>
            <div className="inline-flex h-9 items-center rounded-lg bg-gray-100 dark:bg-gray-800 p-0.5" role="group" aria-label={t('salesDetail.saleTypes')}>
              {ALL_CHANNELS.filter(c => giftsOn || c !== 'gift').map(c => {
                const on = channels.has(c)
                return (
                  <button
                    key={c}
                    type="button"
                    aria-pressed={on}
                    onClick={() => toggleChannel(c)}
                    className={cn(
                      'h-8 rounded-md px-3 text-[13px] font-medium transition-colors',
                      on
                        ? 'bg-white dark:bg-gray-900 shadow-sm border border-gray-100 dark:border-gray-700 text-gray-900 dark:text-gray-100'
                        : 'border border-transparent text-gray-400 dark:text-gray-500 hover:text-gray-700 dark:hover:text-gray-300',
                    )}
                  >
                    {c === 'customer' ? t('salesDetail.customers') : c === 'retail' ? t('salesDetail.retail') : t('salesDetail.gift')}
                  </button>
                )
              })}
            </div>
          </div>
          <MultiSelectFilter label={t('salesDetail.customersLabel')} options={options.customers} selected={customerSel} onChange={setCustomerSel} placeholder={t('salesDetail.allCustomers')} />
          <MultiSelectFilter label={t('salesReport.cashier')} options={options.cashiers} selected={cashierSel} onChange={setCashierSel} placeholder={t('salesDetail.allCashiers')} />
          <label className="flex h-9 cursor-pointer select-none items-center gap-2 text-[13px] text-gray-600 dark:text-gray-400">
            <input type="checkbox" checked={showIdle} onChange={e => setShowIdle(e.target.checked)} className="h-4 w-4 rounded border-gray-300 accent-slate-900" />
            {t('salesDetail.showIdle')}
          </label>
          {filtersActive && (
            <button type="button" onClick={resetFilters} className="h-9 rounded-lg px-2.5 text-xs font-medium text-gray-600 transition-colors hover:text-gray-900 dark:text-gray-400 dark:hover:text-gray-100">
              {t('salesDetail.reset')}
            </button>
          )}
        </div>
      </ReportHeader>

      <div className="overflow-hidden rounded-xl border border-gray-100 bg-white shadow-sm dark:border-gray-800 dark:bg-gray-900">
        {loading ? (
          <div className="flex h-48 items-center justify-center"><Loader2 className="h-5 w-5 animate-spin text-gray-400" /></div>
        ) : sorted.length === 0 ? (
          <div className="flex h-48 items-center justify-center text-sm text-gray-400 dark:text-gray-500">{t('reportsKit.empty')}</div>
        ) : (
          <div className="max-h-[calc(100vh-15rem)] overflow-auto">
            <table className="w-full border-separate border-spacing-0 text-sm">
              <thead className="sticky top-0 z-10">
                <tr>
                  <th className={cn(th, 'pb-0')} colSpan={3} />
                  {groupCells.map((g, i) => (
                    <th key={i} colSpan={g.span} className={cn(th, 'pb-0 text-center text-xs font-semibold uppercase tracking-wide text-gray-900 dark:text-gray-100', g.start && sep)}>{g.label}</th>
                  ))}
                </tr>
                <tr>
                  <th className={cn(th, 'w-10 text-left border-b border-gray-100 dark:border-gray-800')}>#</th>
                  {cols.map(c => (
                    <th key={c.key} className={cn(th, 'border-b border-gray-100 dark:border-gray-800', c.align === 'right' ? 'text-right' : 'text-left', c.groupStart && sep)}>
                      <button type="button" onClick={() => sortBy(c.key)} className={cn('inline-flex items-center gap-1 transition-colors hover:text-gray-900 dark:hover:text-gray-100', sort.key === c.key && 'text-gray-900 dark:text-gray-100')}>
                        {c.label}
                        {sort.key === c.key && (sort.dir === 'desc' ? <ArrowDown className="h-3 w-3" /> : <ArrowUp className="h-3 w-3" />)}
                      </button>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {sorted.map((r, i) => (
                  <tr key={r.key} className="transition-colors hover:bg-gray-50 dark:hover:bg-gray-800/40">
                    <td className="border-b border-gray-50 px-4 py-2 text-gray-400 dark:border-gray-800/60 dark:text-gray-500">{i + 1}</td>
                    {cols.map(c => (
                      <td key={c.key} className={cn('border-b border-gray-50 px-4 py-2 dark:border-gray-800/60', c.align === 'right' ? 'whitespace-nowrap text-right' : 'text-left', c.groupStart && sep)}>{cell(r, c)}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
              <tfoot className="sticky bottom-0 z-10">
                <tr className="font-semibold text-gray-900 dark:text-gray-100">
                  <td className={foot} colSpan={3}>{t('reportsKit.total')}</td>
                  {cols.slice(2).map(c => {
                    const value = c.key === 'cSum' ? sums.cSum : c.key === 'rSum' ? sums.rSum : c.key === 'retSum' ? sums.retSum : c.key === 'totalSum' ? sums.totalSum : null
                    return (
                      <td key={c.key} className={cn(foot, 'whitespace-nowrap text-right tabular-nums', c.groupStart && sep)}>
                        {value === null ? '' : c.key === 'retSum' && value > 0 ? `−${formatPrice(value)}` : formatPrice(value)}
                      </td>
                    )
                  })}
                </tr>
              </tfoot>
            </table>
          </div>
        )}
      </div>

      <Sheet open={!!drawer} onOpenChange={o => { if (!o) setDrawer(null) }}>
        <SheetContent side="right" className="gap-0 data-[side=right]:w-full data-[side=right]:sm:max-w-2xl">
          <SheetHeader className="border-b border-gray-100 dark:border-gray-800">
            <SheetTitle className="pr-8 text-sm font-semibold">
              {drawer && (
                <Fragment>
                  {range ? `${formatDate(range.from)} — ${formatDate(range.to)} · ` : ''}{drawer.row.name} ({bucketLabel[drawer.bucket]})
                </Fragment>
              )}
            </SheetTitle>
          </SheetHeader>
          <div className="flex-1 overflow-auto">
            <table className="w-full text-sm">
              <thead className="sticky top-0 bg-white dark:bg-gray-900">
                <tr className="border-b border-gray-100 text-gray-500 dark:border-gray-800 dark:text-gray-400">
                  <th className="w-10 px-4 py-2.5 text-left font-medium">#</th>
                  <th className="px-3 py-2.5 text-left font-medium">{t('salesDetail.number')}</th>
                  <th className="px-3 py-2.5 text-left font-medium">{t('salesDetail.date')}</th>
                  <th className="px-3 py-2.5 text-left font-medium">{t('salesDetail.party')}</th>
                  <th className="px-3 py-2.5 text-right font-medium">{t('salesDetail.qty')}</th>
                  <th className="px-3 py-2.5 text-right font-medium">{t('salesDetail.price')}</th>
                  <th className="px-4 py-2.5 text-right font-medium">{t('salesDetail.sum')}</th>
                </tr>
              </thead>
              <tbody>
                {docs.map((d, i) => (
                  <tr key={d.id} className="border-b border-gray-50 transition-colors hover:bg-gray-50 dark:border-gray-800/60 dark:hover:bg-gray-800/40">
                    <td className="px-4 py-2 text-gray-400 dark:text-gray-500">{i + 1}</td>
                    <td className="whitespace-nowrap px-3 py-2">
                      {d.txnId && d.number != null
                        ? <button type="button" onClick={() => setOpenTxn(d.txnId)} className="text-gray-700 underline decoration-gray-300 underline-offset-2 hover:text-gray-900 dark:text-gray-300 dark:decoration-gray-600 dark:hover:text-gray-100">#{d.number}</button>
                        : <span className="text-gray-400">—</span>}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2 text-gray-600 dark:text-gray-400">{d.at.length > 10 ? formatDateTime(d.at) : formatDate(d.at)}</td>
                    <td className="px-3 py-2 text-gray-900 dark:text-gray-100">{d.party}</td>
                    <td className="whitespace-nowrap px-3 py-2 text-right tabular-nums">{drawer ? fmtUnitQty(d.qty, drawer.row.key) : d.qty}</td>
                    <td className="whitespace-nowrap px-3 py-2 text-right tabular-nums text-gray-600 dark:text-gray-400">{formatPrice(d.price)}</td>
                    <td className="whitespace-nowrap px-4 py-2 text-right font-medium tabular-nums text-gray-900 dark:text-gray-100">{formatPrice(d.sum)}</td>
                  </tr>
                ))}
              </tbody>
              {docs.length > 0 && (
                <tfoot className="sticky bottom-0 bg-gray-50 dark:bg-gray-900">
                  <tr className="font-semibold text-gray-900 dark:text-gray-100">
                    <td className="px-4 py-3" colSpan={6}>{t('reportsKit.total')}</td>
                    <td className="whitespace-nowrap px-4 py-3 text-right tabular-nums">{formatPrice(docs.reduce((s, d) => s + d.sum, 0))}</td>
                  </tr>
                </tfoot>
              )}
            </table>
          </div>
        </SheetContent>
      </Sheet>

      <SaleDetailDialog transactionId={openTxn} onClose={() => setOpenTxn(null)} />
    </div>
  )
}
