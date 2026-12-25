'use client'

import { Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Download, Printer, Search, Loader2, Archive as ArchiveIcon, RotateCcw, Settings2, Repeat } from 'lucide-react'
import { Pagination } from '@/components/ui/Pagination'
import { SearchSelect } from '@/components/ui/SearchSelect'
import { DataTable, FilterSearchInput, RowActionButton, filterControlCls, toolbarBtnCls, type DataTableColumn, type DataTableFilter } from '@/components/ui/data-table'
import { downloadXlsx } from '@/lib/production-reports'
import { useLocalStorage } from '@/hooks/useLocalStorage'
import { useRouter } from 'next/navigation'
import { useDeleteRetailDoc } from '@/lib/retailDocActions'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { MiniBadge } from '@/components/ui/MiniBadge'
import { PendingSaleDialog, type SaleRequest } from '@/components/sales/PendingSaleDialog'
import { RequestFromUrl } from '@/components/sales/RequestFromUrl'
import type { SupabaseClient } from '@supabase/supabase-js'
import { ReturnModal, type ReturnableItem } from '@/components/arxiv/ReturnModal'
import { ExchangeModal, type ExchangeTarget } from '@/components/arxiv/ExchangeModal'
import { printElement } from '@/components/pos/printReceipt'
import { lineTotalOf } from '@/components/pos/pricing'
import { isFractionalUnit } from '@/lib/units'
import { createClient } from '@/lib/supabase/client'
import { fetchAllRows } from '@/lib/supabase/helpers'
import { businessDay, inDayRange } from '@/lib/utils/date'
import { formatDateTime, formatDuration, formatTicketNumber } from '@/lib/utils/formatters'
import { cn } from '@/lib/utils'
import { DateRangeFilter, toYmd, type DateRangeValue } from '@/components/ui/date-range-filter'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { useCurrency } from '@/lib/currency/CurrencyContext'
import type { TranslationKey } from '@/lib/i18n/translations'
import type { Shift } from '@/lib/types'
import { useActiveBranchId, useBranchFilter } from '@/lib/session/useBranch'
import { readPageCache, writePageCache } from '@/lib/pageCache'
import { useWarehouseScope } from '@/lib/branchStock'
import { useProductPacks } from '@/lib/useProductPacks'
import { useFeatures } from '@/lib/features'
import { formatPack } from '@/lib/tile'
import { useProductUnits } from '@/lib/useProductUnits'


// Requests with mode = 'shikoyat' AND status = 'resolved' also surface here
// (Task 5.3) as a third "Hal etilgan shikoyatlar" tab, following the same
// filter/table visual conventions as the Sales tab below - the main
// /requests page only ever shows the live queue, this is its archive
// counterpart.
const TYPE_LABEL_KEY: Record<string, TranslationKey> = {
  complaint: 'requests.typeLabel.complaint',
  inquiry: 'requests.typeLabel.inquiry',
  return: 'requests.typeLabel.return',
}

const ITEMS_PER_PAGE = 50
// O'tkazma / Aralash / Nasiya: labels written by create_manual_sale (Qo'lda sotuv).
const PAYMENT_METHODS = ['Naqd', 'Karta', 'Click', 'Payme', "O'tkazma", 'Aralash', 'Nasiya']

type DatePreset = 'today' | 'yesterday' | 'week' | 'month' | 'custom'

const selectCls = 'h-9 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 text-sm text-gray-700 dark:text-gray-300 outline-none focus:border-gray-400 dark:focus:border-gray-500 transition-colors'

const toRangeValue = (range: [string, string] | null): DateRangeValue | null =>
  range ? { from: range[0], to: range[1] } : null

function ymd(y: number, m: number, d: number): string {
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`
}

function presetRange(preset: DatePreset | null, customFrom: string, customTo: string): [string, string] | null {
  if (!preset) return null
  // Evaluated on every call (not at module load) so a long-open tab rolls over to the new day.
  const TODAY = toYmd(new Date())
  const [ty, tm, td] = TODAY.split('-').map(Number)
  const today = new Date(Date.UTC(ty, tm - 1, td))

  switch (preset) {
    case 'today':
      return [TODAY, TODAY]
    case 'yesterday': {
      const d = new Date(today)
      d.setUTCDate(d.getUTCDate() - 1)
      const s = ymd(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate())
      return [s, s]
    }
    case 'week': {
      const d = new Date(today)
      const dow = (d.getUTCDay() + 6) % 7
      d.setUTCDate(d.getUTCDate() - dow)
      return [ymd(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()), TODAY]
    }
    case 'month':
      return [ymd(ty, tm, 1), TODAY]
    case 'custom':
      if (!customFrom || !customTo) return null
      return customFrom <= customTo ? [customFrom, customTo] : [customTo, customFrom]
  }
}

interface TransactionRow {
  id: string
  /** Sequential per company (migration 20261114000001); absent before it. */
  number?: number | null
  customer_name: string | null
  customer_id?: string | null
  total_amount: number
  net_amount: number
  returned_amount: number
  status: string
  date: string
  created_at: string
  payment_method: string
  cashier_name: string | null
  branch_id?: string | null
  /** Sale note typed in POS / manual sale (transactions.note). */
  note?: string | null
  /** 'pos' | 'manual' (migration 20261113000001); absent before it. */
  source?: string | null
}

const TXN_COLS = 'id, customer_id, customer_name, total_amount, net_amount, returned_amount, status, date, created_at, payment_method, cashier_name, branch_id, note'

interface TransactionItemRow {
  id: string
  transaction_id: string
  product_id: string
  product_name: string
  quantity: number
  price: number
  returned_quantity: number
  product_size_id: string | null
  /** Colour / size of the sold variant (embedded product_sizes row). */
  product_sizes?: { size: string | null; color: string | null } | null
}

/** "Qora / M" (size '-' of size-less goods hidden). */
const variantOf = (i: TransactionItemRow) =>
  [i.product_sizes?.color ?? '', i.product_sizes?.size && i.product_sizes.size !== '-' ? i.product_sizes.size : ''].filter(Boolean).join(' / ')

interface ResolvedComplaintRow {
  id: string
  ticket_number: number
  customer_name: string | null
  type: string
  priority: string
  created_at: string
}

/** Sequential receipt number (migration 20261114000001); old id prefix until it is applied. */
function receiptNumber(tr: { id: string; number?: number | null }): string {
  return tr.number ? `#${tr.number}` : `#${tr.id.slice(0, 8).toUpperCase()}`
}

export type ArxivTab = 'shifts' | 'sales' | 'complaints'

// Shared by /arxiv (shift reports + resolved complaints) and /sotuvlar
// (sales list) — same data/filters, each route shows only its own tabs.
export function ArxivView({ tabs, title, actions }: { tabs: ArxivTab[]; title: TranslationKey; subtitle: TranslationKey; actions?: ReactNode }) {
  const { t, language } = useLanguage()
  const { fmt: fmtUnitQty, labelOf: unitLabelOf, unitOf } = useProductUnits()
  const packById = useProductPacks()
  const { features } = useFeatures()
  const { formatPrice } = useCurrency()
  // Firms with the approval module sell through sellers, so the column says "Seller" there.
  const sellerWord = ({ uz: 'Sotuvchi', ru: 'Продавец', en: 'Seller' } as Record<string, string>)[language] ?? 'Seller'
  const allSellersWord = ({ uz: 'Barcha sotuvchilar', ru: 'Все продавцы', en: 'All sellers' } as Record<string, string>)[language] ?? 'All sellers'
  const cashierLabel = features.sale_approval ? sellerWord : t('arxiv.salesTable.cashier')
  const allCashiersLabel = features.sale_approval ? allSellersWord : t('arxiv.filters.allCashiers')

  const [activeTab, setActiveTab] = useState<ArxivTab>(tabs[0])

  const [shifts, setShifts] = useState<Shift[]>([])
  const [transactions, setTransactions] = useState<TransactionRow[]>([])
  const [items, setItems] = useState<TransactionItemRow[]>([])
  const [products, setProducts] = useState<{ id: string; name: string }[]>([])
  const [resolvedComplaints, setResolvedComplaints] = useState<ResolvedComplaintRow[]>([])
  // Branch: reads follow the header branch; multi-branch owner/admin on
  // "All branches" get a Branch column.
  const applyBranch = useBranchFilter()
  const { showBranch: showBranchCol, branchName } = useWarehouseScope()

  // Sales date filter lives here because the sales query depends on it:
  // only the selected period is downloaded (current month by default).
  const [saleDatePreset, setSaleDatePreset] = useState<DatePreset | null>('month')
  const [saleCustomFrom, setSaleCustomFrom] = useState('')
  const [saleCustomTo, setSaleCustomTo] = useState('')
  const saleRange = presetRange(saleDatePreset, saleCustomFrom, saleCustomTo)
  const saleFrom = saleRange?.[0] ?? null
  const saleTo = saleRange?.[1] ?? null

  const hasSales = tabs.includes('sales')
  const hasShifts = tabs.includes('shifts')
  const hasComplaints = tabs.includes('complaints')
  const [staticLoading, setStaticLoading] = useState(true)
  const [salesLoading, setSalesLoading] = useState(hasSales)

  // Shifts / complaints / product names: only for the tabs this route shows.
  const branchKey = useActiveBranchId() ?? ''
  const staticKey = `arxiv-static|${tabs.join(',')}|${branchKey}`
  const fetchStatic = useCallback(async () => {
    const cached = readPageCache<{ shifts: Shift[]; products: { id: string; name: string }[]; complaints: ResolvedComplaintRow[] }>(staticKey)
    if (cached) { setShifts(cached.shifts); setProducts(cached.products); setResolvedComplaints(cached.complaints); setStaticLoading(false) } else setStaticLoading(true)
    const supabase = createClient()
    const empty = Promise.resolve({ data: [] as unknown[] })
    const [shiftsRes, productsRes, complaintsRes] = await Promise.all([
      hasShifts ? fetchAllRows((from, to) => applyBranch(supabase.from('shifts').select('*').eq('status', 'closed')).order('started_at', { ascending: false }).order('id').range(from, to)) : empty,
      hasSales ? fetchAllRows((from, to) => supabase.from('products').select('id, name').order('name').order('id').range(from, to)) : empty,
      hasComplaints ? fetchAllRows((from, to) => applyBranch(supabase.from('requests').select('id, ticket_number, customer_name, type, priority, created_at').eq('mode', 'shikoyat').eq('status', 'resolved')).order('created_at', { ascending: false }).order('id').range(from, to)) : empty,
    ])
    const fresh = {
      shifts: (shiftsRes.data ?? []) as Shift[],
      products: (productsRes.data ?? []) as { id: string; name: string }[],
      complaints: (complaintsRes.data ?? []) as ResolvedComplaintRow[],
    }
    setShifts(fresh.shifts)
    setProducts(fresh.products)
    setResolvedComplaints(fresh.complaints)
    writePageCache(staticKey, fresh)
    setStaticLoading(false)
  }, [applyBranch, hasShifts, hasSales, hasComplaints, staticKey])

  // Sales of the selected period (paged past the 1000-row cap) and the lines
  // of exactly those sales, instead of every sale and every line ever made.
  const fetchSales = useCallback(async () => {
    if (!hasSales) return
    // Sales per period + branch: shown at once on return, refreshed in the background.
    const salesKey = `arxiv-sales|${saleFrom ?? ''}|${saleTo ?? ''}|${branchKey}`
    const cached = readPageCache<{ txns: TransactionRow[]; items: TransactionItemRow[] }>(salesKey)
    if (cached) { setTransactions(cached.txns); setItems(cached.items); setSalesLoading(false) } else setSalesLoading(true)
    const supabase = createClient()
    const period = saleFrom && saleTo ? { from: saleFrom, to: saleTo } : null
    const txnQuery = (cols: string) => fetchAllRows<TransactionRow>((from, to) =>
      inDayRange(applyBranch(supabase.from('transactions_net').select(cols)), 'created_at', period)
        .order('created_at', { ascending: false })
        .range(from, to) as unknown as PromiseLike<{ data: TransactionRow[] | null; error: unknown }>)
    // 'source' (Qo'lda badge) exists only after migration 20261113000001.
    const first = await txnQuery(`${TXN_COLS}, source, number`)
    const txns = first.error ? (await txnQuery(TXN_COLS)).data : first.data
    const ids = txns.map(tr => tr.id)
    const itemRows: TransactionItemRow[] = []
    const CHUNK = 150
    const chunks: string[][] = []
    for (let i = 0; i < ids.length; i += CHUNK) chunks.push(ids.slice(i, i + CHUNK))
    const results = await Promise.all(chunks.map(chunk => fetchAllRows<TransactionItemRow>((from, to) =>
      supabase.from('transaction_items')
        .select('id, transaction_id, product_id, product_name, quantity, price, returned_quantity, product_size_id, product_sizes(size, color)')
        .in('transaction_id', chunk)
        .order('id')
        .range(from, to) as unknown as PromiseLike<{ data: TransactionItemRow[] | null; error: unknown }>)))
    for (const r of results) itemRows.push(...r.data)
    setTransactions(txns)
    setItems(itemRows)
    writePageCache(salesKey, { txns, items: itemRows })
    setSalesLoading(false)
  }, [applyBranch, hasSales, saleFrom, saleTo, branchKey])

  const fetchAll = useCallback(() => { void fetchStatic(); void fetchSales() }, [fetchStatic, fetchSales])
  // Owner / admin: edit (manual sale form) and delete of a sale without returns.
  const router = useRouter()
  const saleDelete = useDeleteRetailDoc('sale', () => { void fetchSales() })

  useEffect(() => { void fetchStatic() }, [fetchStatic])
  useEffect(() => { void fetchSales() }, [fetchSales])
  const loading = staticLoading || salesLoading

  // ?sale=<id> (link in the Qo'lda sotuv toast): open that sale once loaded.
  const [saleParam, setSaleParam] = useState<string | null>(null)
  useEffect(() => { setSaleParam(new URLSearchParams(window.location.search).get('sale')) }, [])

  const shiftBranch = (s: Shift) => branchName((s as Shift & { branch_id?: string | null }).branch_id) || '—'

  const itemsByTxn = useMemo(() => {
    const map = new Map<string, TransactionItemRow[]>()
    for (const item of items) {
      const arr = map.get(item.transaction_id) ?? []
      arr.push(item)
      map.set(item.transaction_id, arr)
    }
    return map
  }, [items])

  // A transaction is returnable at all only if at least one of its lines has
  // a recorded product_size_id — legacy sales predating the Phase 3 backfill
  // (see 20260717000001_returns_flow.sql) can't be tied to a variant.
  function isTxnReturnable(txnId: string): boolean {
    return (itemsByTxn.get(txnId) ?? []).some(i => i.product_size_id !== null)
  }

  // ─── Tab 1: Shift reports ──────────────────────────────────────────────
  const [shiftDatePreset, setShiftDatePreset] = useState<DatePreset | null>(null)
  const [shiftCustomFrom, setShiftCustomFrom] = useState('')
  const [shiftCustomTo, setShiftCustomTo] = useState('')
  const [shiftCashierFilter, setShiftCashierFilter] = useState('all')
  const [shiftPage, setShiftPage] = useState(1)
  const [selectedShift, setSelectedShift] = useState<Shift | null>(null)

  const shiftCashierOptions = useMemo(() => {
    const set = new Set<string>()
    shifts.forEach(s => { if (s.cashier_name) set.add(s.cashier_name) })
    return Array.from(set).sort()
  }, [shifts])

  const filteredShifts = useMemo(() => {
    let list = shifts
    const range = presetRange(shiftDatePreset, shiftCustomFrom, shiftCustomTo)
    if (range) {
      const [from, to] = range
      list = list.filter(s => {
        const day = businessDay(s.started_at)
        return day >= from && day <= to
      })
    }
    if (shiftCashierFilter !== 'all') {
      list = list.filter(s => s.cashier_name === shiftCashierFilter)
    }
    return list
  }, [shifts, shiftDatePreset, shiftCustomFrom, shiftCustomTo, shiftCashierFilter])

  const shiftTotalPages = Math.max(1, Math.ceil(filteredShifts.length / ITEMS_PER_PAGE))
  const paginatedShifts = filteredShifts.slice((shiftPage - 1) * ITEMS_PER_PAGE, shiftPage * ITEMS_PER_PAGE)

  // ─── Tab 2: Sales archive ───────────────────────────────────────────────
  // Module "Sotuvni tasdiqlash": sales still waiting are listed first. They are
  // not sales yet, so sums and exports leave them out.
  const [requests, setRequests] = useState<SaleRequest[]>([])
  const [openRequest, setOpenRequest] = useState<SaleRequest | null>(null)
  const fetchRequests = useCallback(async () => {
    if (!hasSales) return
    const { data } = await applyBranch((createClient() as unknown as SupabaseClient).from('sale_requests').select('*').eq('status', 'pending'))
      .order('created_at', { ascending: false }).limit(200)
    setRequests((data ?? []) as SaleRequest[])
  }, [applyBranch, hasSales])
  useEffect(() => {
    let alive = true
    void (async () => { if (alive) await fetchRequests() })()
    const timer = setInterval(() => { void fetchRequests() }, 20000)
    return () => { alive = false; clearInterval(timer) }
  }, [fetchRequests])
  // Opened by link: show that waiting sale, then drop it from the address.
  const openFromUrl = useCallback(async (id: string) => {
    window.history.replaceState(null, '', window.location.pathname)
    const { data } = await (createClient() as unknown as SupabaseClient).from('sale_requests').select('*').eq('id', id).eq('status', 'pending').maybeSingle()
    if (data) setOpenRequest(data as SaleRequest)
    void fetchRequests()
  }, [fetchRequests])
  const pendingRows: TransactionRow[] = requests.map(r => ({
    id: r.id, customer_name: r.customer_name, total_amount: Number(r.total), net_amount: Number(r.total), returned_amount: 0,
    status: 'pending', date: r.created_at, created_at: r.created_at, payment_method: r.payment_method ?? '',
    cashier_name: r.seller_name ?? r.requested_name,
  }))
  const [saleProductFilter, setSaleProductFilter] = useState('all')
  const [saleCashierFilter, setSaleCashierFilter] = useState('all')
  const [salePaymentFilter, setSalePaymentFilter] = useState('all')
  const [saleSearch, setSaleSearch] = useState('')
  const [selectedTxn, setSelectedTxn] = useState<TransactionRow | null>(null)
  const [returnTxnId, setReturnTxnId] = useState<string | null>(null)
  const [exchangeTarget, setExchangeTarget] = useState<ExchangeTarget | null>(null)
  const receiptRef = useRef<HTMLDivElement>(null)
  // Lines of a sale as the return / exchange dialogs need them.
  const returnableOf = (txnId: string | null): ReturnableItem[] => (itemsByTxn.get(txnId ?? '') ?? []).map(item => ({
    id: item.id,
    productName: item.product_name,
    variant: variantOf(item),
    quantity: item.quantity,
    returnedQuantity: item.returned_quantity,
    returnable: item.product_size_id !== null,
    unit: unitLabelOf(item.product_id),
    fractional: isFractionalUnit(unitOf(item.product_id)),
    price: Number(item.price),
    pack: isFractionalUnit(unitOf(item.product_id)) ? packById.get(item.product_id) ?? null : null,
  }))

  useEffect(() => {
    if (!saleParam || loading) return
    const txn = transactions.find(tr => tr.id === saleParam)
    setSaleParam(null)
    if (txn) { setActiveTab('sales'); setSelectedTxn(txn) }
  }, [saleParam, loading, transactions])

  const saleCashierOptions = useMemo(() => {
    const set = new Set<string>()
    transactions.forEach(tr => { if (tr.cashier_name) set.add(tr.cashier_name) })
    return Array.from(set).sort()
  }, [transactions])

  const filteredSales = useMemo(() => {
    // The date range is already applied in the query (fetchSales).
    let list = transactions
    if (saleCashierFilter !== 'all') {
      list = list.filter(tr => tr.cashier_name === saleCashierFilter)
    }
    if (salePaymentFilter !== 'all') {
      list = list.filter(tr => tr.payment_method === salePaymentFilter)
    }
    if (saleProductFilter !== 'all') {
      list = list.filter(tr => (itemsByTxn.get(tr.id) ?? []).some(i => i.product_id === saleProductFilter))
    }
    if (saleSearch.trim()) {
      const q = saleSearch.trim().toLowerCase()
      list = list.filter(tr =>
        (tr.customer_name ?? '').toLowerCase().includes(q) ||
        receiptNumber(tr).toLowerCase().includes(q) ||
        (tr.cashier_name ?? '').toLowerCase().includes(q) ||
        (tr.note ?? '').toLowerCase().includes(q),
      )
    }
    return list
  }, [transactions, saleCashierFilter, salePaymentFilter, saleProductFilter, saleSearch, itemsByTxn])


  // Order (owner): Sana, Chek No, Mijoz, Summa, Status; cashier / branch / payment
  // stay available in the table settings (hidden by default).
  const saleColumns: DataTableColumn<TransactionRow>[] = [
    { id: 'time', label: t('arxiv.salesTable.time'), render: tr => formatDateTime(tr.created_at), sortValue: tr => tr.created_at, className: 'tabular-nums text-gray-500 dark:text-gray-400' },
    { id: 'receipt', label: t('arxiv.salesTable.receipt'), render: tr => (tr.status === 'pending' ? '—' : receiptNumber(tr)), sortValue: tr => tr.number ?? 0, className: 'font-mono text-[12.5px]' },
    { id: 'customer', label: t('arxiv.salesTable.customer'), render: tr => tr.customer_name ?? '—', sortValue: tr => tr.customer_name, maxWidth: 260, className: 'text-gray-900 dark:text-gray-100' },
    {
      id: 'amount', label: t('arxiv.salesTable.amount'), align: 'right', render: tr => formatPrice(tr.net_amount), sortValue: tr => Number(tr.net_amount),
      className: 'tabular-nums font-semibold text-gray-900 dark:text-gray-100',
      sum: list => formatPrice(list.reduce((s, tr) => s + (tr.status === 'pending' ? 0 : Number(tr.net_amount)), 0)),
    },
    {
      id: 'status', label: t('arxiv.salesTable.status'), sortValue: tr => tr.status, title: tr => tr.status,
      render: tr => (
        <div className="flex items-center gap-1.5">
          <MiniBadge status={tr.status} />
          {tr.status !== 'cancelled' && tr.status !== 'returned' && Number(tr.returned_amount ?? 0) > 0 && (
            <span className="inline-flex items-center rounded-full bg-amber-50 dark:bg-amber-950/30 px-2 py-0.5 text-xs text-amber-700 dark:text-amber-400">
              {t('settings.shop.tile.partReturned')}
            </span>
          )}
          {tr.status !== 'pending' && !isTxnReturnable(tr.id) && (
            <span className="inline-flex items-center rounded-full bg-gray-100 dark:bg-gray-800 px-2 py-0.5 text-xs text-gray-500 dark:text-gray-400">
              {t('arxiv.legacyBadge')}
            </span>
          )}
        </div>
      ),
    },
    { id: 'cashier', label: cashierLabel, render: tr => tr.cashier_name ?? '—', sortValue: tr => tr.cashier_name, maxWidth: 180, defaultVisible: false, className: 'text-gray-500 dark:text-gray-400' },
    ...(showBranchCol ? [{ id: 'branch', label: t('branches.branchLabel'), render: (tr: TransactionRow) => branchName(tr.branch_id) || '—', sortValue: (tr: TransactionRow) => branchName(tr.branch_id) }] : []),
    { id: 'note', label: t('arxiv.salesTable.note'), render: tr => tr.note || '—', sortValue: tr => tr.note ?? '', title: tr => tr.note ?? '', maxWidth: 240, className: 'text-gray-500 dark:text-gray-400' },
    { id: 'payment', label: t('arxiv.salesTable.payment'), render: tr => tr.payment_method, sortValue: tr => tr.payment_method, className: 'text-gray-500 dark:text-gray-400' },
  ]

  const saleFilters: DataTableFilter[] = [
    {
      id: 'date', label: t('arxiv.filters.date'), render: () => (
        <DateRangeFilter
          className="w-full"
          value={toRangeValue(presetRange(saleDatePreset, saleCustomFrom, saleCustomTo))}
          onChange={r => { setSaleDatePreset(r ? 'custom' : null); setSaleCustomFrom(r?.from ?? ''); setSaleCustomTo(r?.to ?? '') }}
        />
      ),
    },
    {
      id: 'product', label: t('arxiv.receiptModal.product'), render: () => (
        <SearchSelect
          value={saleProductFilter}
          onChange={setSaleProductFilter}
          placeholder={t('arxiv.filters.allProducts')}
          options={[{ value: 'all', label: t('arxiv.filters.allProducts') }, ...products.map(p => ({ value: p.id, label: p.name }))]}
        />
      ),
    },
    {
      id: 'cashier', label: cashierLabel, render: () => (
        <select value={saleCashierFilter} onChange={e => setSaleCashierFilter(e.target.value)} className={filterControlCls}>
          <option value="all">{allCashiersLabel}</option>
          {saleCashierOptions.map(c => <option key={c} value={c}>{c}</option>)}
        </select>
      ),
    },
    {
      id: 'payment', label: t('arxiv.salesTable.payment'), render: () => (
        <select value={salePaymentFilter} onChange={e => setSalePaymentFilter(e.target.value)} className={filterControlCls}>
          <option value="all">{t('arxiv.filters.allPaymentTypes')}</option>
          {PAYMENT_METHODS.map(p => <option key={p} value={p}>{p}</option>)}
        </select>
      ),
    },
    { id: 'search', label: t('dataTable.search'), render: () => <FilterSearchInput value={saleSearch} onChange={setSaleSearch} placeholder={t('header.searchPlaceholder')} /> },
  ]

  // ─── Tab 3: Resolved Shikoyat tickets (Task 5.3) ────────────────────────
  const [complaintDatePreset, setComplaintDatePreset] = useState<DatePreset | null>(null)
  const [complaintCustomFrom, setComplaintCustomFrom] = useState('')
  const [complaintCustomTo, setComplaintCustomTo] = useState('')
  const [complaintSearch, setComplaintSearch] = useState('')
  const [complaintPage, setComplaintPage] = useState(1)

  const filteredComplaints = useMemo(() => {
    let list = resolvedComplaints
    const range = presetRange(complaintDatePreset, complaintCustomFrom, complaintCustomTo)
    if (range) {
      const [from, to] = range
      list = list.filter(c => {
        const day = businessDay(c.created_at)
        return day >= from && day <= to
      })
    }
    if (complaintSearch.trim()) {
      const q = complaintSearch.trim().toLowerCase().replace(/^#/, '')
      list = list.filter(c =>
        (c.customer_name ?? '').toLowerCase().includes(q) ||
        String(c.ticket_number).includes(q) ||
        formatTicketNumber(c.ticket_number).toLowerCase().includes(q),
      )
    }
    return list
  }, [resolvedComplaints, complaintDatePreset, complaintCustomFrom, complaintCustomTo, complaintSearch])

  const complaintTotalPages = Math.max(1, Math.ceil(filteredComplaints.length / ITEMS_PER_PAGE))
  const paginatedComplaints = filteredComplaints.slice((complaintPage - 1) * ITEMS_PER_PAGE, complaintPage * ITEMS_PER_PAGE)

  // Export columns chosen by the user (gear button next to the export buttons),
  // remembered per browser. Unknown / missing ids = shown.
  const [hiddenExportCols, setHiddenExportCols] = useLocalStorage<string[]>('dolphy-sales-export-hidden', [])
  const [exportSettingsOpen, setExportSettingsOpen] = useState(false)
  // One export button; the gear picks the layout: one row per sale or per sold product line.
  const [exportMode, setExportMode] = useLocalStorage<'sale' | 'line'>('dolphy-sales-export-mode', 'sale')
  const colOn = (id: string) => !hiddenExportCols.includes(id)
  const SALE_EXPORT_COLS: { id: string; label: string }[] = [
    { id: 's.time', label: t('arxiv.salesTable.time') }, { id: 's.receipt', label: t('arxiv.salesTable.receipt') },
    { id: 's.cashier', label: cashierLabel }, { id: 's.customer', label: t('arxiv.salesTable.customer') },
    { id: 's.amount', label: t('arxiv.salesTable.amount') }, { id: 's.payment', label: t('arxiv.salesTable.payment') },
    { id: 's.note', label: t('arxiv.salesTable.note') },
    ...(showBranchCol ? [{ id: 's.branch', label: t('branches.branchLabel') }] : []),
  ]
  const LINE_EXPORT_COLS: { id: string; label: string }[] = [
    { id: 'l.time', label: t('arxiv.salesTable.time') }, { id: 'l.receipt', label: t('arxiv.salesTable.receipt') },
    { id: 'l.customer', label: t('arxiv.salesTable.customer') }, { id: 'l.cashier', label: cashierLabel },
    { id: 'l.product', label: t('arxiv.export.product') }, { id: 'l.variant', label: t('arxiv.export.variant') },
    { id: 'l.qty', label: t('arxiv.export.qty') }, { id: 'l.returned', label: t('arxiv.export.returned') },
    { id: 'l.netQty', label: t('arxiv.export.netQty') }, { id: 'l.price', label: t('arxiv.export.price') },
    { id: 'l.sum', label: t('arxiv.export.sum') }, { id: 'l.payment', label: t('arxiv.salesTable.payment') },
    ...(showBranchCol ? [{ id: 'l.branch', label: t('branches.branchLabel') }] : []),
  ]
  const toggleExportCol = (id: string) => setHiddenExportCols(prev => (prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]))

  function exportCSV() {
    const cols = SALE_EXPORT_COLS.filter(c => colOn(c.id))
    const value = (tr: TransactionRow, id: string): string => {
      switch (id) {
        case 's.time': return formatDateTime(tr.created_at)
        case 's.receipt': return receiptNumber(tr)
        case 's.cashier': return tr.cashier_name ?? ''
        case 's.customer': return tr.customer_name ?? ''
        case 's.amount': return String(tr.net_amount)
        case 's.payment': return tr.payment_method
        case 's.note': return tr.note ?? ''
        case 's.branch': return branchName(tr.branch_id)
        default: return ''
      }
    }
    const headers = cols.map(c => c.label)
    const rows = filteredSales.map(tr => cols.map(c => (c.id === 's.amount' ? Number(tr.net_amount) : value(tr, c.id))))
    void downloadXlsx('sotuvlar', headers, rows, 'Sotuvlar')
  }

  // Excel by product: one row per sold line of the filtered sales (variant,
  // qty, returned, net qty, price, sum) so the file can be pivoted by product.
  const [exportingLines, setExportingLines] = useState(false)
  async function exportByProduct() {
    setExportingLines(true)
    try {
      const saleById = new Map(filteredSales.map(tr => [tr.id, tr]))
      const lines = items.filter(i => saleById.has(i.transaction_id))
      const psIds = [...new Set(lines.map(i => i.product_size_id).filter((x): x is string => !!x))]
      const variant = new Map<string, string>()
      const supabase = createClient()
      for (let i = 0; i < psIds.length; i += 200) {
        const { data } = await supabase.from('product_sizes').select('id, size, color').in('id', psIds.slice(i, i + 200))
        for (const r of (data ?? []) as { id: string; size: string | null; color: string | null }[]) {
          variant.set(r.id, [r.color, r.size && r.size !== '-' ? r.size : ''].filter(Boolean).join(' / '))
        }
      }
      const cols = LINE_EXPORT_COLS.filter(c => colOn(c.id))
      const headers = cols.map(c => c.label)
      const rows = lines
        .sort((a, b) => (saleById.get(b.transaction_id)!.created_at).localeCompare(saleById.get(a.transaction_id)!.created_at))
        .map(i => {
          const tr = saleById.get(i.transaction_id)!
          const qty = Number(i.quantity), ret = Number(i.returned_quantity) || 0, price = Number(i.price)
          const v: Record<string, string | number> = {
            'l.time': formatDateTime(tr.created_at), 'l.receipt': receiptNumber(tr), 'l.customer': tr.customer_name ?? '',
            'l.cashier': tr.cashier_name ?? '', 'l.product': i.product_name,
            'l.variant': i.product_size_id ? variant.get(i.product_size_id) ?? '' : '',
            'l.qty': qty, 'l.returned': ret, 'l.netQty': Math.round((qty - ret) * 1000) / 1000, 'l.price': price,
            'l.sum': Math.round((qty - ret) * price * 100) / 100, 'l.payment': tr.payment_method, 'l.branch': branchName(tr.branch_id),
          }
          return cols.map(c => v[c.id] ?? '')
        })
      await downloadXlsx('sotuvlar_mahsulotlar', headers, rows, 'Mahsulotlar')
    } finally {
      setExportingLines(false)
    }
  }

  return (
    <div className="space-y-6">
      <Dialog open={exportSettingsOpen} onOpenChange={setExportSettingsOpen}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader><DialogTitle>{t('arxiv.export.settings')}</DialogTitle></DialogHeader>
          <p className="text-xs text-gray-500 dark:text-gray-400">{t('arxiv.export.settingsHint')}</p>
          <div className="space-y-3">
            <div>
              <p className="mb-2 text-[13px] font-semibold text-gray-900 dark:text-gray-100">{t('arxiv.export.mode')}</p>
              <div className="grid grid-cols-2 gap-2">
                {(['sale', 'line'] as const).map(m => (
                  <button key={m} type="button" onClick={() => setExportMode(m)}
                    className={cn('rounded-lg border px-3 py-2 text-left text-sm transition-colors', exportMode === m
                      ? 'border-slate-900 bg-slate-900 text-white dark:border-slate-100 dark:bg-slate-100 dark:text-slate-900'
                      : 'border-gray-200 dark:border-gray-700 text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800')}>
                    <span className="block font-medium">{t(m === 'sale' ? 'arxiv.export.modeSale' : 'arxiv.export.modeLine')}</span>
                    <span className={cn('block text-[11px]', exportMode === m ? 'opacity-80' : 'text-gray-400')}>{t(m === 'sale' ? 'arxiv.export.modeSaleHint' : 'arxiv.export.modeLineHint')}</span>
                  </button>
                ))}
              </div>
            </div>
            <div>
              <p className="mb-2 text-[13px] font-semibold text-gray-900 dark:text-gray-100">{t('arxiv.export.columns')}</p>
              <div className="grid grid-cols-2 gap-1.5">
                {(exportMode === 'line' ? LINE_EXPORT_COLS : SALE_EXPORT_COLS).map(c => (
                  <label key={c.id} className="flex items-center gap-2 text-sm text-gray-700 dark:text-gray-300">
                    <input type="checkbox" checked={colOn(c.id)} onChange={() => toggleExportCol(c.id)} className="h-4 w-4 accent-slate-900" />
                    {c.label}
                  </label>
                ))}
              </div>
            </div>
          </div>
          <div className="mt-2 flex justify-between">
            <button onClick={() => setHiddenExportCols([])} className="text-sm text-gray-500 hover:text-gray-900 dark:hover:text-gray-100">{t('arxiv.export.showAll')}</button>
            <button onClick={() => setExportSettingsOpen(false)} className="rounded-lg bg-slate-900 hover:bg-slate-800 px-4 py-2 text-sm font-medium text-white">{t('common.close')}</button>
          </div>
        </DialogContent>
      </Dialog>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="sr-only">{t(title)}</h1>
        </div>
        {activeTab !== 'sales' && actions}
      </div>

      {/* Tabs */}
      {tabs.length > 1 && (
      <div className="flex items-center gap-2 border-b border-gray-200 dark:border-gray-700">
        {tabs.map(tab => (
          <button
            key={tab}
            onClick={() => setActiveTab(tab)}
            className={cn(
              'px-4 py-2.5 text-[13.5px] font-medium border-b-2 -mb-px transition-colors',
              activeTab === tab
                ? 'border-gray-900 dark:border-gray-100 text-gray-900 dark:text-gray-100'
                : 'border-transparent text-gray-400 dark:text-gray-500 hover:text-gray-600 dark:hover:text-gray-300',
            )}
          >
            {tab === 'shifts' ? t('arxiv.tabs.shifts') : tab === 'sales' ? t('arxiv.tabs.sales') : t('arxiv.tabs.complaints')}
          </button>
        ))}
      </div>
      )}

      {activeTab === 'shifts' ? (
        <div className="space-y-4">
          {/* Filters */}
          <div className="rounded-xl bg-white dark:bg-gray-900 border border-gray-100 dark:border-gray-800 shadow-sm p-4 space-y-3 transition-colors duration-200">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[12px] font-medium text-gray-400 dark:text-gray-500 mr-1 shrink-0">{t('arxiv.filters.period')}</span>
              <DateRangeFilter
                value={toRangeValue(presetRange(shiftDatePreset, shiftCustomFrom, shiftCustomTo))}
                onChange={r => { setShiftDatePreset(r ? 'custom' : null); setShiftCustomFrom(r?.from ?? ''); setShiftCustomTo(r?.to ?? ''); setShiftPage(1) }}
              />
            </div>
            <div className="h-px bg-gray-100 dark:bg-gray-800" />
            <div className="flex flex-wrap items-center gap-2">
              <select value={shiftCashierFilter} onChange={e => { setShiftCashierFilter(e.target.value); setShiftPage(1) }} className={selectCls}>
                <option value="all">{t('arxiv.filters.allCashiers')}</option>
                {shiftCashierOptions.map(c => <option key={c} value={c}>{c}</option>)}
              </select>
            </div>
          </div>

          {/* Table */}
          <div className="rounded-xl bg-white dark:bg-gray-900 border border-gray-100 dark:border-gray-800 shadow-sm overflow-hidden transition-colors duration-200">
            {loading ? (
              <div className="flex items-center justify-center gap-2 px-4 py-16 text-sm text-gray-400 dark:text-gray-500">
                <Loader2 className="h-4 w-4 animate-spin" />
                {t('common.loading')}
              </div>
            ) : filteredShifts.length === 0 ? (
              <div className="flex flex-col items-center justify-center gap-3 px-4 py-16 text-center">
                <div className="flex h-14 w-14 items-center justify-center rounded-full bg-gray-50 dark:bg-gray-800 border border-gray-100 dark:border-gray-700">
                  <ArchiveIcon className="h-6 w-6 text-gray-300 dark:text-gray-600" />
                </div>
                <p className="text-sm text-gray-400 dark:text-gray-500">{t('arxiv.empty')}</p>
                {!features.shift_system && <p className="max-w-md text-[12.5px] text-amber-600 dark:text-amber-400">{t('settings.shop.tile.noShift')}</p>}
              </div>
            ) : (
              <>
                <div className="overflow-x-auto">
                  <table className="w-full">
                    <thead className="bg-table-header-bg dark:bg-gray-800/50">
                      <tr className="border-b border-gray-100 dark:border-gray-800">
                        <th className="px-4 py-3 text-left text-sm font-medium text-gray-500 dark:text-gray-400">{t('arxiv.shiftsTable.date')}</th>
                        <th className="px-4 py-3 text-left text-sm font-medium text-gray-500 dark:text-gray-400">{t('arxiv.shiftsTable.cashier')}</th>
                        {showBranchCol && <th className="px-4 py-3 text-left text-sm font-medium text-gray-500 dark:text-gray-400">{t('branches.branchLabel')}</th>}
                        <th className="px-4 py-3 text-left text-sm font-medium text-gray-500 dark:text-gray-400">{t('arxiv.shiftsTable.duration')}</th>
                        <th className="px-4 py-3 text-right text-sm font-medium text-gray-500 dark:text-gray-400">{t('arxiv.shiftsTable.sales')}</th>
                        <th className="px-4 py-3 text-right text-sm font-medium text-gray-500 dark:text-gray-400">{t('arxiv.shiftsTable.amount')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {paginatedShifts.map((s, i) => (
                        <tr
                          key={s.id}
                          onClick={() => setSelectedShift(s)}
                          className={cn(
                            'border-b border-gray-100 dark:border-gray-800 hover:bg-gray-50 dark:hover:bg-gray-800/60 cursor-pointer transition-colors',
                            i % 2 !== 0 && 'bg-gray-50/50 dark:bg-gray-800/30',
                          )}
                        >
                          <td className="px-4 py-3 text-sm text-gray-500 dark:text-gray-400 whitespace-nowrap">{formatDateTime(s.started_at)}</td>
                          <td className="px-4 py-3 text-sm font-medium text-gray-900 dark:text-gray-100">{s.cashier_name}</td>
                          {showBranchCol && <td className="px-4 py-3 text-sm text-gray-500 dark:text-gray-400">{shiftBranch(s)}</td>}
                          <td className="px-4 py-3 text-sm text-gray-500 dark:text-gray-400 tabular-nums">
                            {formatDuration(s.started_at, s.ended_at)}
                            {(() => {
                              // A shift left open overnight mixes two days into one report.
                              const hours = Math.floor((new Date(s.ended_at ?? Date.now()).getTime() - new Date(s.started_at).getTime()) / 3600000)
                              return hours >= 16 ? <span className="ml-2 rounded-full bg-amber-100 dark:bg-amber-500/10 px-2 py-0.5 text-xs text-amber-700 dark:text-amber-400">{t('ux.longShift').replace('{n}', String(hours))}</span> : null
                            })()}
                          </td>
                          <td className="px-4 py-3 text-sm text-right text-gray-500 dark:text-gray-400 tabular-nums">{s.total_sales}</td>
                          <td className="px-4 py-3 text-sm text-right font-semibold text-gray-900 dark:text-gray-100 tabular-nums whitespace-nowrap">{formatPrice(s.total_amount)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <Pagination currentPage={shiftPage} totalPages={shiftTotalPages} totalItems={filteredShifts.length} itemsPerPage={ITEMS_PER_PAGE} onPageChange={setShiftPage} />
              </>
            )}
          </div>
        </div>
      ) : activeTab === 'sales' ? (
        <>
        <Suspense fallback={null}><RequestFromUrl onId={openFromUrl} /></Suspense>
        <PendingSaleDialog request={openRequest} onClose={() => setOpenRequest(null)} onDone={() => { void fetchRequests(); void fetchSales() }} />
        <DataTable
          tableId="sales"
          rows={[...pendingRows, ...filteredSales]}
          columns={saleColumns}
          getRowId={tr => tr.id}
          loading={loading}
          emptyIcon={ArchiveIcon}
          emptyText={t('arxiv.empty')}
          onRowClick={tr => (tr.status === 'pending' ? setOpenRequest(requests.find(r => r.id === tr.id) ?? null) : setSelectedTxn(tr))}
          actions={saleDelete.canEdit ? tr => (tr.status === 'completed' && !Number(tr.returned_amount) ? (
            <div className="flex items-center gap-0.5">
              <RowActionButton kind="edit" label={t('docEdit.edit')} onClick={() => router.push(`/sotuvlar/yangi?edit=${tr.id}`)} />
              <RowActionButton kind="delete" label={t('docEdit.delete')} disabled={saleDelete.busyId === tr.id} onClick={() => { void saleDelete.remove(tr.id) }} />
            </div>
          ) : null) : undefined}
          selectable
          totals
          pageSize={ITEMS_PER_PAGE}
          resetKey={`${saleDatePreset}|${saleCustomFrom}|${saleCustomTo}|${saleProductFilter}|${saleCashierFilter}|${salePaymentFilter}|${saleSearch}`}
          toolbarLeft={<>
            {actions}
            <button onClick={() => { if (exportMode === 'line') void exportByProduct(); else exportCSV() }} disabled={exportingLines || filteredSales.length === 0} className={toolbarBtnCls()}>
              <Download className="h-4 w-4 text-gray-400" />
              {t('arxiv.export.download')}
            </button>
            <button onClick={() => setExportSettingsOpen(true)} title={t('arxiv.export.settings')} aria-label={t('arxiv.export.settings')} className={toolbarBtnCls()}>
              <Settings2 className="h-4 w-4 text-gray-400" />
            </button>
          </>}
          filters={saleFilters}
          onResetFilters={() => {
            setSaleDatePreset(null); setSaleCustomFrom(''); setSaleCustomTo('')
            setSaleProductFilter('all'); setSaleCashierFilter('all'); setSalePaymentFilter('all'); setSaleSearch('')
          }}
          filtersActive={!!saleDatePreset || saleProductFilter !== 'all' || saleCashierFilter !== 'all' || salePaymentFilter !== 'all' || !!saleSearch}
        />
        </>
      ) : (
        <div className="space-y-4">
          {/* Filters */}
          <div className="rounded-xl bg-white dark:bg-gray-900 border border-gray-100 dark:border-gray-800 shadow-sm p-4 space-y-3 transition-colors duration-200">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[12px] font-medium text-gray-400 dark:text-gray-500 mr-1 shrink-0">{t('arxiv.filters.period')}</span>
              <DateRangeFilter
                value={toRangeValue(presetRange(complaintDatePreset, complaintCustomFrom, complaintCustomTo))}
                onChange={r => { setComplaintDatePreset(r ? 'custom' : null); setComplaintCustomFrom(r?.from ?? ''); setComplaintCustomTo(r?.to ?? ''); setComplaintPage(1) }}
              />
            </div>
            <div className="h-px bg-gray-100 dark:bg-gray-800" />
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative flex-1 min-w-[180px]">
                <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-gray-400 pointer-events-none" />
                <input
                  type="text"
                  placeholder={t('requests.searchPlaceholder')}
                  value={complaintSearch}
                  onChange={e => { setComplaintSearch(e.target.value); setComplaintPage(1) }}
                  className="h-9 w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 pl-9 pr-4 text-sm text-gray-900 dark:text-gray-100 placeholder:text-gray-400 outline-none focus:border-gray-400 dark:focus:border-gray-500 transition-colors"
                />
              </div>
            </div>
          </div>

          {/* Table */}
          <div className="rounded-xl bg-white dark:bg-gray-900 border border-gray-100 dark:border-gray-800 shadow-sm overflow-hidden transition-colors duration-200">
            {loading ? (
              <div className="flex items-center justify-center gap-2 px-4 py-16 text-sm text-gray-400 dark:text-gray-500">
                <Loader2 className="h-4 w-4 animate-spin" />
                {t('common.loading')}
              </div>
            ) : filteredComplaints.length === 0 ? (
              <div className="flex flex-col items-center justify-center gap-3 px-4 py-16 text-center">
                <div className="flex h-14 w-14 items-center justify-center rounded-full bg-gray-50 dark:bg-gray-800 border border-gray-100 dark:border-gray-700">
                  <ArchiveIcon className="h-6 w-6 text-gray-300 dark:text-gray-600" />
                </div>
                <p className="text-sm text-gray-400 dark:text-gray-500">{t('arxiv.empty')}</p>
              </div>
            ) : (
              <>
                <div className="overflow-x-auto">
                  <table className="w-full">
                    <thead className="bg-table-header-bg dark:bg-gray-800/50">
                      <tr className="border-b border-gray-100 dark:border-gray-800">
                        <th className="px-4 py-3 text-left text-sm font-medium text-gray-500 dark:text-gray-400">{t('arxiv.complaintsTable.ticket')}</th>
                        <th className="px-4 py-3 text-left text-sm font-medium text-gray-500 dark:text-gray-400">{t('arxiv.complaintsTable.customer')}</th>
                        <th className="px-4 py-3 text-left text-sm font-medium text-gray-500 dark:text-gray-400">{t('arxiv.complaintsTable.type')}</th>
                        <th className="px-4 py-3 text-left text-sm font-medium text-gray-500 dark:text-gray-400">{t('arxiv.complaintsTable.priority')}</th>
                        <th className="px-4 py-3 text-left text-sm font-medium text-gray-500 dark:text-gray-400">{t('arxiv.complaintsTable.date')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {paginatedComplaints.map((c, i) => (
                        <tr
                          key={c.id}
                          className={cn(
                            'border-b border-gray-100 dark:border-gray-800 transition-colors',
                            i % 2 !== 0 && 'bg-gray-50/50 dark:bg-gray-800/30',
                          )}
                        >
                          <td className="px-4 py-3 text-sm font-mono text-gray-700 dark:text-gray-300">{formatTicketNumber(c.ticket_number)}</td>
                          <td className="px-4 py-3 text-sm text-gray-900 dark:text-gray-100">{c.customer_name ?? '—'}</td>
                          <td className="px-4 py-3 text-sm text-gray-500 dark:text-gray-400">{t(TYPE_LABEL_KEY[c.type] ?? 'requests.typeLabel.inquiry')}</td>
                          <td className="px-4 py-3"><MiniBadge status={c.priority} /></td>
                          <td className="px-4 py-3 text-sm text-gray-500 dark:text-gray-400 whitespace-nowrap">{formatDateTime(c.created_at)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <Pagination currentPage={complaintPage} totalPages={complaintTotalPages} totalItems={filteredComplaints.length} itemsPerPage={ITEMS_PER_PAGE} onPageChange={setComplaintPage} />
              </>
            )}
          </div>
        </div>
      )}

      {/* Shift detail modal */}
      <Dialog open={!!selectedShift} onOpenChange={open => !open && setSelectedShift(null)}>
        <DialogContent className="sm:max-w-md">
          {selectedShift && (
            <>
              <DialogHeader>
                <div className="flex items-center justify-between gap-3">
                  <DialogTitle>{t('arxiv.shiftModal.title')}</DialogTitle>
                  <button
                    onClick={() => window.print()}
                    className="print:hidden flex items-center gap-1.5 rounded-lg border border-gray-200 dark:border-gray-700 px-3 py-1.5 text-[13px] font-medium text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors"
                  >
                    <Printer className="h-3.5 w-3.5" />
                    {t('pos.shift.print')}
                  </button>
                </div>
              </DialogHeader>
              <div className="mt-2 space-y-2 text-sm">
                <div className="flex items-center justify-between">
                  <span className="text-gray-500 dark:text-gray-400">{t('pos.shift.cashier')}</span>
                  <span className="font-medium text-gray-900 dark:text-gray-100">{selectedShift.cashier_name}</span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-gray-500 dark:text-gray-400">{t('pos.shift.date')}</span>
                  <span className="text-gray-900 dark:text-gray-100">{formatDateTime(selectedShift.started_at)}</span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-gray-500 dark:text-gray-400">{t('pos.shift.duration')}</span>
                  <span className="text-gray-900 dark:text-gray-100 tabular-nums">{formatDuration(selectedShift.started_at, selectedShift.ended_at)}</span>
                </div>

                <div className="h-px bg-gray-100 dark:bg-gray-800 my-1" />

                <div className="flex items-center justify-between">
                  <span className="text-gray-500 dark:text-gray-400">{t('pos.shift.totalSales')}</span>
                  <span className="text-gray-900 dark:text-gray-100 tabular-nums">{selectedShift.total_sales}</span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="font-medium text-gray-900 dark:text-gray-100">{t('pos.shift.totalAmount')}</span>
                  <span className="font-bold text-gray-900 dark:text-gray-100 tabular-nums">{formatPrice(selectedShift.total_amount)}</span>
                </div>

                <div className="h-px bg-gray-100 dark:bg-gray-800 my-1" />

                <div className="flex items-center justify-between">
                  <span className="text-gray-500 dark:text-gray-400">Naqd</span>
                  <span className="text-gray-900 dark:text-gray-100 tabular-nums">{formatPrice(selectedShift.cash_amount)}</span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-gray-500 dark:text-gray-400">Karta</span>
                  <span className="text-gray-900 dark:text-gray-100 tabular-nums">{formatPrice(selectedShift.card_amount)}</span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-gray-500 dark:text-gray-400">Click</span>
                  <span className="text-gray-900 dark:text-gray-100 tabular-nums">{formatPrice(selectedShift.click_amount)}</span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-gray-500 dark:text-gray-400">Payme</span>
                  <span className="text-gray-900 dark:text-gray-100 tabular-nums">{formatPrice(selectedShift.payme_amount)}</span>
                </div>

                <div className="h-px bg-gray-100 dark:bg-gray-800 my-1" />

                <div className="flex items-center justify-between">
                  <span className="font-medium text-gray-900 dark:text-gray-100">{t('pos.shift.cashInRegister')}</span>
                  <span className="font-bold text-gray-900 dark:text-gray-100 tabular-nums">{formatPrice(Number(selectedShift.initial_cash) + Number(selectedShift.cash_amount))}</span>
                </div>
              </div>
            </>
          )}
        </DialogContent>
      </Dialog>

      {/* Receipt modal */}
      <Dialog open={!!selectedTxn} onOpenChange={open => !open && setSelectedTxn(null)}>
        <DialogContent className="sm:max-w-2xl p-6">
          {selectedTxn && (
            <>
              <DialogHeader>
                <div className="flex flex-col gap-3 pr-8">
                  <div className="flex items-center gap-2">
                    <DialogTitle className="font-mono">{t('arxiv.receiptModal.title')} {receiptNumber(selectedTxn)}</DialogTitle>
                    {!isTxnReturnable(selectedTxn.id) && (
                      <span className="inline-flex items-center rounded-full bg-gray-100 dark:bg-gray-800 px-2 py-0.5 text-xs text-gray-500 dark:text-gray-400 shrink-0">
                        {t('arxiv.legacyBadge')}
                      </span>
                    )}
                  </div>
                  <div className="print:hidden flex flex-wrap items-center gap-2">
                    {selectedTxn.status !== 'cancelled' && isTxnReturnable(selectedTxn.id) && (
                      <button
                        onClick={() => setReturnTxnId(selectedTxn.id)}
                        className="flex items-center gap-1.5 rounded-lg border border-gray-200 dark:border-gray-700 px-3 py-1.5 text-[13px] font-medium text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors"
                      >
                        <RotateCcw className="h-3.5 w-3.5" />
                        {t('arxiv.returnButton')}
                      </button>
                    )}
                    {selectedTxn.status !== 'cancelled' && isTxnReturnable(selectedTxn.id) && (
                      <button
                        onClick={() => setExchangeTarget({ transactionId: selectedTxn.id, branchId: selectedTxn.branch_id ?? null, hasCustomer: !!selectedTxn.customer_id })}
                        className="flex items-center gap-1.5 rounded-lg border border-gray-200 dark:border-gray-700 px-3 py-1.5 text-[13px] font-medium text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors"
                      >
                        <Repeat className="h-3.5 w-3.5" />
                        {t('posAudit.exchange.button')}
                      </button>
                    )}
                    <button
                      onClick={() => printElement(receiptRef.current, { title: receiptNumber(selectedTxn) })}
                      className="flex items-center gap-1.5 rounded-lg border border-gray-200 dark:border-gray-700 px-3 py-1.5 text-[13px] font-medium text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors"
                    >
                      <Printer className="h-3.5 w-3.5" />
                      {t('arxiv.receiptModal.print')}
                    </button>
                  </div>
                </div>
                {selectedTxn.status === 'cancelled' && (
                  <p className="text-xs text-red-500 dark:text-red-400 mt-1">{t('arxiv.returnModal.fullyReturned')}</p>
                )}
              </DialogHeader>
              <div ref={receiptRef} className="mt-2 space-y-3 text-sm">
                <p className="hidden print:block font-mono font-semibold">{t('arxiv.receiptModal.title')} {receiptNumber(selectedTxn)}</p>
                <div className="flex items-center justify-between">
                  <span className="text-gray-500 dark:text-gray-400">{t('arxiv.salesTable.time')}</span>
                  <span className="text-gray-900 dark:text-gray-100">{formatDateTime(selectedTxn.created_at)}</span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-gray-500 dark:text-gray-400">{t('arxiv.salesTable.cashier')}</span>
                  <span className="text-gray-900 dark:text-gray-100">{selectedTxn.cashier_name ?? '—'}</span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-gray-500 dark:text-gray-400">{t('arxiv.salesTable.customer')}</span>
                  <span className="text-gray-900 dark:text-gray-100">{selectedTxn.customer_name ?? '—'}</span>
                </div>
                {selectedTxn.note && (
                  <div className="flex items-start justify-between gap-4">
                    <span className="shrink-0 text-gray-500 dark:text-gray-400">{t('arxiv.salesTable.note')}</span>
                    <span className="whitespace-pre-wrap break-words text-right text-gray-900 dark:text-gray-100">{selectedTxn.note}</span>
                  </div>
                )}

                <table className="w-full text-sm">
                  <thead className="bg-table-header-bg dark:bg-gray-800/50">
                    <tr className="border-b border-gray-200 dark:border-gray-700">
                      <th className="pb-2 text-left text-sm font-medium text-gray-500 dark:text-gray-400">{t('arxiv.receiptModal.product')}</th>
                      <th className="pb-2 pl-3 text-right whitespace-nowrap text-sm font-medium text-gray-500 dark:text-gray-400">{t('arxiv.receiptModal.quantity')}</th>
                      <th className="pb-2 text-right text-sm font-medium text-gray-500 dark:text-gray-400">{t('arxiv.receiptModal.price')}</th>
                      <th className="pb-2 text-right text-sm font-medium text-gray-500 dark:text-gray-400">{t('arxiv.receiptModal.total')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(itemsByTxn.get(selectedTxn.id) ?? []).map((item, i) => (
                      <tr key={i} className="border-b border-gray-100 dark:border-gray-800">
                        <td className="py-2.5 text-gray-900 dark:text-gray-100">{item.product_name}{variantOf(item) && <span className="ml-1 text-xs text-gray-400 dark:text-gray-500">{variantOf(item)}</span>}</td>
                        <td className="py-2.5 pl-3 text-right whitespace-nowrap text-gray-500 dark:text-gray-400 tabular-nums">{fmtUnitQty(item.quantity, item.product_id)}{(() => { const pk = isFractionalUnit(unitOf(item.product_id)) ? packById.get(item.product_id) : null; return pk ? <span className="block text-[11px] text-gray-400">{formatPack(Number(item.quantity), pk, { box: t('settings.shop.tile.box'), pcs: t('settings.shop.tile.pcs'), m2: unitLabelOf(item.product_id) })}</span> : null })()}</td>
                        <td className="py-2.5 pl-3 text-right whitespace-nowrap text-gray-500 dark:text-gray-400 tabular-nums">{formatPrice(item.price)}</td>
                        <td className="py-2.5 pl-3 text-right whitespace-nowrap font-medium text-gray-900 dark:text-gray-100 tabular-nums">{formatPrice(lineTotalOf(Number(item.price), Number(item.quantity)))}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>

                {selectedTxn.returned_amount > 0 && (
                  <div className="flex items-center justify-between">
                    <span className="text-gray-500 dark:text-gray-400">{t('arxiv.receiptModal.returned')}</span>
                    <span className="text-red-500 dark:text-red-400 tabular-nums">-{formatPrice(selectedTxn.returned_amount)}</span>
                  </div>
                )}
                <div className="flex items-center justify-between border-t border-gray-100 dark:border-gray-800 pt-2">
                  <span className="font-bold text-gray-900 dark:text-gray-100">{t('arxiv.receiptModal.total')}</span>
                  <span className="font-bold text-gray-900 dark:text-gray-100 tabular-nums">{formatPrice(selectedTxn.net_amount)}</span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-gray-500 dark:text-gray-400">{t('arxiv.salesTable.payment')}</span>
                  <span className="text-gray-900 dark:text-gray-100">{selectedTxn.payment_method}</span>
                </div>
              </div>
            </>
          )}
        </DialogContent>
      </Dialog>

      <ReturnModal
        transactionId={returnTxnId}
        items={returnableOf(returnTxnId)}
        onOpenChange={open => { if (!open) setReturnTxnId(null) }}
        onReturned={() => { setReturnTxnId(null); setSelectedTxn(null); fetchAll() }}
      />
      <ExchangeModal
        target={exchangeTarget}
        items={returnableOf(exchangeTarget?.transactionId ?? null)}
        onOpenChange={open => { if (!open) setExchangeTarget(null) }}
        onDone={() => { setExchangeTarget(null); setSelectedTxn(null); fetchAll() }}
      />
    </div>
  )
}
