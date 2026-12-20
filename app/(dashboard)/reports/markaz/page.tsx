'use client'

// Hisobot markazi: pick ONE customer, supplier or product by hand and see
// everything about it for the chosen period. Each tab loads only the data of
// the selected record, so nothing heavy is fetched until a record is picked.

import { useEffect, useMemo, useState, type ReactNode } from 'react'
import Link from 'next/link'
import { Boxes, CalendarDays, Package, PackagePlus, Plus, Receipt, RotateCcw, ShoppingBag, Truck, Wallet, X } from 'lucide-react'
import { createClient } from '@/lib/supabase/client'
import { fetchAllByIds, fetchAllRows } from '@/lib/supabase/helpers'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { useCurrency } from '@/lib/currency/CurrencyContext'
import { useActiveBranchId, useBranchFilter } from '@/lib/session/useBranch'
import { useSession } from '@/lib/session/SessionContext'
import { withDefaultPermissions, type Permissions } from '@/lib/permissions'
import { formatDate } from '@/lib/utils/formatters'
import { formatQty } from '@/lib/qty'
import { entryAmount, fetchSupplierAdjustments, returnValue } from '@/lib/suppliers'
import { SearchSelect, type SearchSelectOption } from '@/components/ui/SearchSelect'
import { NumberInput } from '@/components/ui/NumberInput'
import type { DateRangeValue } from '@/components/ui/date-range-filter'
import { KpiGrid, ReportHeader, ReportTable, downloadCsv, monthToDate, segBtnCls, type ReportColumn } from '@/components/reports/ReportKit'

type Tab = 'customer' | 'supplier' | 'product'

const SALE_STATUSES = ['completed', 'cancelled']
const WALK_IN = '__walkin__'
const NO_SUPPLIER = '__nosupplier__'

const linkBtn = 'inline-flex h-9 items-center rounded-lg border border-gray-200 dark:border-gray-700 px-3 text-sm text-gray-600 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100 transition-colors'

interface Option { id: string; label: string; sub?: string; keywords?: string }

// ─── Shared small pieces ──────────────────────────────────────────────────

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="space-y-3">
      <p className="text-sm font-semibold text-gray-900 dark:text-gray-100">{title}</p>
      {children}
    </div>
  )
}

function Picker({ options, value, onChange, placeholder, extra }: {
  options: Option[]
  value: string
  onChange: (v: string) => void
  placeholder: string
  extra?: ReactNode
}) {
  const opts = useMemo<SearchSelectOption[]>(
    () => options.map(o => ({ value: o.id, label: o.label, sublabel: o.sub, keywords: o.keywords })),
    [options],
  )
  return (
    <div className="flex flex-wrap items-center gap-2">
      <div className="w-full max-w-sm"><SearchSelect options={opts} value={value} onChange={onChange} placeholder={placeholder} /></div>
      {extra}
    </div>
  )
}

function PickHint({ text }: { text: string }) {
  return (
    <div className="flex h-40 items-center justify-center rounded-xl border border-dashed border-gray-200 dark:border-gray-800 text-sm text-gray-400 dark:text-gray-500">{text}</div>
  )
}

const inRange = (date: string, range: DateRangeValue | null) =>
  !range || (date.slice(0, 10) >= range.from && date.slice(0, 10) <= range.to)

// ─── Customer ─────────────────────────────────────────────────────────────

interface CTxn { id: string; number: number | null; date: string; total_amount: number; payment_method: string | null; status: string }
interface CItem { transaction_id: string; product_id: string | null; product_name: string | null; quantity: number; price: number }
interface CReturn { return_id: string; product_id: string | null; product_name: string | null; quantity: number; refund_amount: number }
interface ProductLine { key: string; name: string; qty: number; sum: number }

function CustomerTab({ options, range }: { options: Option[]; range: DateRangeValue | null }) {
  const { t } = useLanguage()
  const { formatPrice } = useCurrency()
  const applyBranch = useBranchFilter()
  const activeBranchId = useActiveBranchId()
  const [id, setId] = useState('')
  const [loading, setLoading] = useState(false)
  const [txns, setTxns] = useState<CTxn[]>([])
  const [items, setItems] = useState<CItem[]>([])
  const [returns, setReturns] = useState<CReturn[]>([])

  useEffect(() => {
    if (!id) return
    let cancelled = false
    ;(async () => {
      setLoading(true)
      const supabase = createClient()
      const [txnRes, retRes] = await Promise.all([
        fetchAllRows<CTxn>((from, to) => {
          let q = applyBranch(supabase.from('transactions').select('id, number, date, total_amount, payment_method, status')
            .eq('customer_id', id).in('status', SALE_STATUSES))
          if (range) q = q.gte('date', range.from).lte('date', range.to)
          return q.order('id').range(from, to) as unknown as PromiseLike<{ data: CTxn[] | null; error: unknown }>
        }),
        fetchAllRows<CReturn>((from, to) => {
          let q = applyBranch((supabase.from as unknown as (t: string) => ReturnType<typeof supabase.from>)('retail_return_lines')
            .select('return_id, product_id, product_name, quantity, refund_amount').filter('customer_id', 'eq', id))
          if (range) q = q.gte('day', range.from).lte('day', range.to)
          return q.order('return_id').order('product_size_id').order('quantity').order('refund_amount')
            .range(from, to) as unknown as PromiseLike<{ data: CReturn[] | null; error: unknown }>
        }),
      ])
      const itemRes = await fetchAllByIds<CItem>(txnRes.data.map(x => x.id), (chunk, from, to) =>
        supabase.from('transaction_items').select('id, transaction_id, product_id, product_name, quantity, price')
          .in('transaction_id', chunk).order('id').range(from, to) as unknown as PromiseLike<{ data: CItem[] | null; error: unknown }>)
      if (cancelled) return
      setTxns(txnRes.data); setItems(itemRes.data); setReturns(retRes.error ? [] : retRes.data)
      setLoading(false)
    })()
    return () => { cancelled = true }
  }, [id, range, applyBranch, activeBranchId])

  const kept = useMemo(() => txns.filter(x => x.status !== 'cancelled'), [txns])
  const totals = useMemo(() => {
    const gross = txns.reduce((s, x) => s + Number(x.total_amount), 0)
    const returnsSum = returns.reduce((s, r) => s + Number(r.refund_amount), 0)
    const keptGross = kept.reduce((s, x) => s + Number(x.total_amount), 0)
    const qty = items.reduce((s, i) => s + Number(i.quantity), 0) - returns.reduce((s, r) => s + Number(r.quantity), 0)
    const last = kept.reduce((m, x) => (x.date > m ? x.date : m), '')
    return { revenue: gross - returnsSum, returnsSum, receipts: kept.length, qty, avg: kept.length ? keptGross / kept.length : 0, last }
  }, [txns, kept, items, returns])

  const lines = useMemo<ProductLine[]>(() => {
    const map = new Map<string, ProductLine>()
    const touch = (pid: string | null, name: string | null) => {
      const key = pid ?? name ?? '—'
      let l = map.get(key)
      if (!l) { l = { key, name: name ?? '—', qty: 0, sum: 0 }; map.set(key, l) }
      return l
    }
    for (const it of items) { const l = touch(it.product_id, it.product_name); l.qty += Number(it.quantity); l.sum += Number(it.price) * Number(it.quantity) }
    for (const r of returns) { const l = touch(r.product_id, r.product_name); l.qty -= Number(r.quantity); l.sum -= Number(r.refund_amount) }
    return [...map.values()]
  }, [items, returns])

  const productCols: ReportColumn<ProductLine>[] = [
    { key: 'name', label: t('reportHub.product'), render: l => <span className="text-gray-900 dark:text-gray-100">{l.name}</span>, sortValue: l => l.name, footer: t('reportsKit.total') },
    { key: 'qty', label: t('reportHub.qty'), align: 'right', render: l => formatQty(l.qty), sortValue: l => l.qty, footer: formatQty(totals.qty) },
    { key: 'sum', label: t('reportHub.amount'), align: 'right', render: l => <span className="font-medium text-gray-900 dark:text-gray-100">{formatPrice(l.sum)}</span>, sortValue: l => l.sum, footer: formatPrice(lines.reduce((s, l) => s + l.sum, 0)) },
  ]
  const receiptCols: ReportColumn<CTxn>[] = [
    { key: 'number', label: t('reportHub.number'), render: x => x.number ?? '—', sortValue: x => x.number ?? 0 },
    { key: 'date', label: t('reportHub.date'), render: x => <span className="text-gray-500 dark:text-gray-400">{formatDate(x.date)}</span>, sortValue: x => x.date },
    { key: 'pay', label: t('reportHub.paymentType'), render: x => x.payment_method || '—', sortValue: x => x.payment_method ?? '' },
    { key: 'amount', label: t('reportHub.amount'), align: 'right', render: x => <span className="font-medium text-gray-900 dark:text-gray-100">{formatPrice(Number(x.total_amount))}</span>, sortValue: x => Number(x.total_amount) },
  ]

  const name = options.find(o => o.id === id)?.label ?? ''
  function exportCsv() {
    downloadCsv(`mijoz_${name}`, [t('reportHub.product'), t('reportHub.qty'), t('reportHub.amount')],
      [...lines].sort((a, b) => b.sum - a.sum).map(l => [l.name, l.qty, Math.round(l.sum)]))
  }

  return (
    <div className="space-y-6">
      <Picker options={options} value={id} onChange={setId} placeholder={t('reportHub.pickCustomer')} extra={id ? (
        <>
          <Link href={`/customers/${id}`} className={linkBtn}>{t('reportHub.openCard')}</Link>
          <Link href={`/customers/${id}/sotuv-tarixi`} className={linkBtn}>{t('reportHub.openHistory')}</Link>
          <Link href={`/customers/${id}/akt-sverka`} className={linkBtn}>{t('reportHub.openAkt')}</Link>
          <button onClick={exportCsv} className="h-9 rounded-lg bg-indigo-600 hover:bg-indigo-700 px-4 text-sm font-medium text-white transition-colors">{t('reportsKit.export')}</button>
        </>
      ) : undefined} />
      {!id ? <PickHint text={t('reportHub.pickHint')} /> : (
        <>
          <KpiGrid items={[
            { label: t('reportHub.receipts'), value: String(totals.receipts), icon: Receipt },
            { label: t('reportHub.itemsBought'), value: formatQty(totals.qty), icon: Package },
            { label: t('reportHub.spent'), value: formatPrice(totals.revenue), icon: Wallet },
            { label: t('reportHub.avgReceipt'), value: formatPrice(Math.round(totals.avg)), icon: ShoppingBag },
            { label: t('reportHub.lastPurchase'), value: totals.last ? formatDate(totals.last) : '—', icon: CalendarDays },
            { label: t('reportHub.returns'), value: totals.returnsSum > 0 ? `−${formatPrice(totals.returnsSum)}` : formatPrice(0), icon: RotateCcw, tone: totals.returnsSum > 0 ? 'negative' : undefined },
          ]} />
          <Section title={t('reportHub.productsTitle')}>
            <ReportTable rows={lines} columns={productCols} rowKey={l => l.key} loading={loading} emptyText={t('reportsKit.empty')} initialSort={{ key: 'sum', dir: 'desc' }} />
          </Section>
          <Section title={t('reportHub.receiptsTitle')}>
            <ReportTable rows={kept} columns={receiptCols} rowKey={x => x.id} loading={loading} emptyText={t('reportsKit.empty')} initialSort={{ key: 'date', dir: 'desc' }} />
          </Section>
        </>
      )}
    </div>
  )
}

// ─── Supplier ─────────────────────────────────────────────────────────────

interface SEntry { id: string; product_id: string | null; product_name: string | null; size: string | null; color: string | null; quantity: number; purchase_price: number | null; unit_price: number | null; total_amount: number | null; date: string }
interface SPayment { id: string; amount: number; payment_method: string; date: string; note: string | null }
interface SReturn { id: string; date: string; supplier_return_items: { quantity: number; price: number }[] }
interface SupplierData { opening: number; entries: SEntry[]; payments: SPayment[]; returns: SReturn[]; adjusted: number }

function SupplierTab({ options, range }: { options: Option[]; range: DateRangeValue | null }) {
  const { t } = useLanguage()
  const { formatPrice } = useCurrency()
  const [id, setId] = useState('')
  const [loading, setLoading] = useState(false)
  const [data, setData] = useState<SupplierData | null>(null)

  // The balance is all-time (same formula as the supplier card), so everything
  // is loaded once per supplier and the period only filters what is listed.
  useEffect(() => {
    if (!id) return
    let cancelled = false
    ;(async () => {
      setLoading(true)
      const supabase = createClient()
      const [supRes, entriesRes, paymentsRes, returnsRes, adjustments] = await Promise.all([
        supabase.from('suppliers').select('opening_balance').eq('id', id).maybeSingle(),
        fetchAllRows<SEntry>((from, to) => supabase.from('stock_in_entries')
          .select('id, product_id, product_name, size, color, quantity, purchase_price, unit_price, total_amount, date')
          .eq('supplier_id', id).eq('entry_type', 'purchase').order('id').range(from, to) as unknown as PromiseLike<{ data: SEntry[] | null; error: unknown }>),
        fetchAllRows<SPayment>((from, to) => supabase.from('supplier_payments')
          .select('id, amount, payment_method, date, note').eq('supplier_id', id).order('id').range(from, to) as unknown as PromiseLike<{ data: SPayment[] | null; error: unknown }>),
        fetchAllRows<SReturn>((from, to) => supabase.from('supplier_returns')
          .select('id, date, supplier_return_items(quantity, price)').eq('supplier_id', id).order('id').range(from, to) as unknown as PromiseLike<{ data: SReturn[] | null; error: unknown }>),
        fetchSupplierAdjustments(supabase, id),
      ])
      if (cancelled) return
      setData({
        opening: Number(supRes.data?.opening_balance ?? 0),
        entries: entriesRes.data, payments: paymentsRes.data, returns: returnsRes.data,
        adjusted: adjustments.reduce((s, a) => s + a.amount, 0),
      })
      setLoading(false)
    })()
    return () => { cancelled = true }
  }, [id])

  const view = useMemo(() => {
    if (!data) return null
    const entries = data.entries.filter(e => inRange(e.date, range))
    const payments = data.payments.filter(p => inRange(p.date, range))
    const returns = data.returns.filter(r => inRange(r.date, range))
    const purchasesAll = data.entries.reduce((s, e) => s + entryAmount(e), 0)
    const paidAll = data.payments.reduce((s, p) => s + Number(p.amount), 0)
    const returnedAll = data.returns.reduce((s, r) => s + returnValue(r.supplier_return_items), 0)
    const map = new Map<string, ProductLine>()
    for (const e of entries) {
      const variant = [e.color, e.size].filter(Boolean).join(' / ')
      const name = `${e.product_name ?? '—'}${variant ? ` · ${variant}` : ''}`
      const l = map.get(name) ?? { key: name, name, qty: 0, sum: 0 }
      l.qty += Number(e.quantity); l.sum += entryAmount(e)
      map.set(name, l)
    }
    return {
      lines: [...map.values()],
      payments,
      purchases: entries.reduce((s, e) => s + entryAmount(e), 0),
      paid: payments.reduce((s, p) => s + Number(p.amount), 0),
      returned: returns.reduce((s, r) => s + returnValue(r.supplier_return_items), 0),
      qty: entries.reduce((s, e) => s + Number(e.quantity), 0),
      balance: data.opening + purchasesAll - returnedAll - paidAll + data.adjusted,
    }
  }, [data, range])

  const balance = view?.balance ?? 0
  const balanceText = Math.abs(balance) < 0.5 ? t('reportHub.settled') : `${balance > 0 ? t('reportHub.weOwe') : t('reportHub.theyOwe')}: ${formatPrice(Math.abs(balance))}`

  const productCols: ReportColumn<ProductLine>[] = [
    { key: 'name', label: t('reportHub.product'), render: l => <span className="text-gray-900 dark:text-gray-100">{l.name}</span>, sortValue: l => l.name, footer: t('reportsKit.total') },
    { key: 'qty', label: t('reportHub.qty'), align: 'right', render: l => formatQty(l.qty), sortValue: l => l.qty, footer: formatQty(view?.qty ?? 0) },
    { key: 'sum', label: t('reportHub.amount'), align: 'right', render: l => <span className="font-medium text-gray-900 dark:text-gray-100">{formatPrice(l.sum)}</span>, sortValue: l => l.sum, footer: formatPrice(view?.purchases ?? 0) },
  ]
  const payCols: ReportColumn<SPayment>[] = [
    { key: 'date', label: t('reportHub.date'), render: p => <span className="text-gray-500 dark:text-gray-400">{formatDate(p.date)}</span>, sortValue: p => p.date },
    { key: 'method', label: t('reportHub.paymentType'), render: p => p.payment_method, sortValue: p => p.payment_method },
    { key: 'amount', label: t('reportHub.amount'), align: 'right', render: p => <span className="font-medium text-gray-900 dark:text-gray-100">{formatPrice(Number(p.amount))}</span>, sortValue: p => Number(p.amount) },
  ]

  const name = options.find(o => o.id === id)?.label ?? ''
  function exportCsv() {
    downloadCsv(`yetkazuvchi_${name}`, [t('reportHub.product'), t('reportHub.qty'), t('reportHub.amount')],
      [...(view?.lines ?? [])].sort((a, b) => b.sum - a.sum).map(l => [l.name, l.qty, Math.round(l.sum)]))
  }

  return (
    <div className="space-y-6">
      <Picker options={options} value={id} onChange={setId} placeholder={t('reportHub.pickSupplier')} extra={id ? (
        <>
          <Link href={`/yetkazuvchilar/${id}`} className={linkBtn}>{t('reportHub.openCard')}</Link>
          <Link href={`/yetkazuvchilar/${id}/akt-sverka`} className={linkBtn}>{t('reportHub.openAkt')}</Link>
          <button onClick={exportCsv} className="h-9 rounded-lg bg-indigo-600 hover:bg-indigo-700 px-4 text-sm font-medium text-white transition-colors">{t('reportsKit.export')}</button>
        </>
      ) : undefined} />
      {!id ? <PickHint text={t('reportHub.pickHint')} /> : (
        <>
          <KpiGrid items={[
            { label: t('reportHub.purchases'), value: formatPrice(view?.purchases ?? 0), icon: PackagePlus },
            { label: t('reportHub.purchasedQty'), value: formatQty(view?.qty ?? 0), icon: Boxes },
            { label: t('reportHub.payments'), value: formatPrice(view?.paid ?? 0), icon: Wallet },
            { label: t('reportHub.supplierReturns'), value: formatPrice(view?.returned ?? 0), icon: RotateCcw },
            { label: t('reportHub.balance'), value: balanceText, icon: Truck, tone: balance > 0.5 ? 'negative' : balance < -0.5 ? 'positive' : undefined },
          ]} />
          <Section title={t('reportHub.productsTitle')}>
            <ReportTable rows={view?.lines ?? []} columns={productCols} rowKey={l => l.key} loading={loading} emptyText={t('reportsKit.empty')} initialSort={{ key: 'sum', dir: 'desc' }} />
          </Section>
          <Section title={t('reportHub.paymentsTitle')}>
            <ReportTable rows={view?.payments ?? []} columns={payCols} rowKey={p => p.id} loading={loading} emptyText={t('reportsKit.empty')} initialSort={{ key: 'date', dir: 'desc' }} />
          </Section>
        </>
      )}
    </div>
  )
}

// ─── Profit analysis (product tab) ────────────────────────────────────────

interface ExpenseCat { id: string; name: string; amount: number }
interface ManualLine { id: string; name: string; amount: number; sign: 1 | -1; on: boolean }
// cats === null: nothing touched yet, categories named like the product are ticked automatically.
interface ProfitState { cats: string[] | null; manual: ManualLine[]; costOn: boolean }

const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')
const inputCls = 'h-9 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 text-sm text-gray-900 dark:text-gray-100 placeholder:text-gray-400 focus:outline-none focus:border-gray-400 dark:focus:border-gray-500'
const checkCls = 'h-4 w-4 shrink-0 rounded border-gray-300 dark:border-gray-600 accent-slate-900 dark:accent-gray-100'

function loadProfitState(key: string): ProfitState {
  try {
    const raw = localStorage.getItem(key)
    if (raw) {
      const v = JSON.parse(raw) as Partial<ProfitState>
      return { cats: Array.isArray(v.cats) ? v.cats : null, manual: Array.isArray(v.manual) ? v.manual : [], costOn: v.costOn !== false }
    }
  } catch { /* ignore broken storage */ }
  return { cats: null, manual: [], costOn: true }
}

function ProfitBlock({ productId, productName, revenue, cost, qty, cats, canExpenses }: {
  productId: string; productName: string; revenue: number; cost: number; qty: number; cats: ExpenseCat[]; canExpenses: boolean
}) {
  const { t } = useLanguage()
  const { formatPrice } = useCurrency()
  const storageKey = `reportHub.profit.${productId}`
  const [state, setState] = useState<ProfitState>(() => loadProfitState(storageKey))
  const [name, setName] = useState('')
  const [amount, setAmount] = useState('')
  const [sign, setSign] = useState<1 | -1>(-1)

  const update = (next: ProfitState) => {
    setState(next)
    try { localStorage.setItem(storageKey, JSON.stringify(next)) } catch { /* storage full or blocked */ }
  }

  const autoIds = useMemo(() => {
    const p = norm(productName)
    return cats.filter(c => { const n = norm(c.name); return n.length >= 3 && (p.includes(n) || n.includes(p)) }).map(c => c.id)
  }, [cats, productName])
  const checked = useMemo(() => new Set(state.cats ?? autoIds), [state.cats, autoIds])
  const sortedCats = useMemo(() => [...cats].sort((a, b) => Number(autoIds.includes(b.id)) - Number(autoIds.includes(a.id)) || b.amount - a.amount), [cats, autoIds])

  const expenseSum = cats.filter(c => checked.has(c.id)).reduce((s, c) => s + c.amount, 0)
  const manualSum = state.manual.filter(m => m.on).reduce((s, m) => s + m.sign * m.amount, 0)
  const costPart = state.costOn ? cost : 0
  const net = revenue - costPart - expenseSum + manualSum
  const margin = revenue > 0 ? (net / revenue) * 100 : 0
  const per = (v: number) => (qty !== 0 ? formatPrice(v / qty) : '—')

  function toggleCat(id: string) {
    const next = new Set(checked)
    if (next.has(id)) next.delete(id); else next.add(id)
    update({ ...state, cats: [...next] })
  }
  function addManual() {
    const value = Number(amount.replace(',', '.'))
    if (!name.trim() || !Number.isFinite(value) || value <= 0) return
    update({ ...state, manual: [...state.manual, { id: crypto.randomUUID(), name: name.trim(), amount: value, sign, on: true }] })
    setName(''); setAmount('')
  }

  const numCls = 'px-4 py-2.5 text-right tabular-nums whitespace-nowrap'
  const rowCls = 'border-b border-gray-50 dark:border-gray-800/60 last:border-0'
  const signed = (v: number, s: '+' | '−') => <span className="text-gray-900 dark:text-gray-100">{s}{formatPrice(Math.abs(v))}</span>

  return (
    <div className="rounded-xl bg-white dark:bg-gray-900 border border-gray-100 dark:border-gray-800 shadow-sm p-5 space-y-4">
      <div>
        <p className="text-sm font-semibold text-gray-900 dark:text-gray-100">{t('reportHub.profitTitle')}</p>
        <p className="mt-0.5 text-xs text-gray-400 dark:text-gray-500">{t('reportHub.profitHint')}</p>
      </div>

      <div className="overflow-x-auto rounded-lg border border-gray-100 dark:border-gray-800">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-gray-100 dark:border-gray-800 text-gray-500 dark:text-gray-400">
              <th className="w-10 px-4 py-2.5" />
              <th className="px-4 py-2.5 text-left font-medium">{t('reportHub.profitTitle')}</th>
              <th className="px-4 py-2.5 text-right font-medium">{t('reportHub.amount')}</th>
              <th className="px-4 py-2.5 text-right font-medium">{t('reportHub.perUnit')}</th>
            </tr>
          </thead>
          <tbody>
            <tr className={rowCls}>
              <td className="px-4 py-2.5" />
              <td className="px-4 py-2.5 text-gray-900 dark:text-gray-100">{t('reportHub.lineRevenue')}</td>
              <td className={numCls}>{signed(revenue, '+')}</td>
              <td className={`${numCls} text-gray-500 dark:text-gray-400`}>{per(revenue)}</td>
            </tr>
            <tr className={rowCls}>
              <td className="px-4 py-2.5"><input type="checkbox" className={checkCls} checked={state.costOn} onChange={() => update({ ...state, costOn: !state.costOn })} /></td>
              <td className="px-4 py-2.5 text-gray-900 dark:text-gray-100">{t('reportHub.lineCost')}</td>
              <td className={numCls}>{signed(cost, '−')}</td>
              <td className={`${numCls} text-gray-500 dark:text-gray-400`}>{per(cost)}</td>
            </tr>
            {canExpenses && sortedCats.map(c => (
              <tr key={c.id} className={rowCls}>
                <td className="px-4 py-2.5"><input type="checkbox" className={checkCls} checked={checked.has(c.id)} onChange={() => toggleCat(c.id)} /></td>
                <td className="px-4 py-2.5 text-gray-900 dark:text-gray-100">{c.name}</td>
                <td className={numCls}>{signed(c.amount, '−')}</td>
                <td className={`${numCls} text-gray-500 dark:text-gray-400`}>{per(c.amount)}</td>
              </tr>
            ))}
            {state.manual.map(m => (
              <tr key={m.id} className={rowCls}>
                <td className="px-4 py-2.5"><input type="checkbox" className={checkCls} checked={m.on} onChange={() => update({ ...state, manual: state.manual.map(x => (x.id === m.id ? { ...x, on: !x.on } : x)) })} /></td>
                <td className="px-4 py-2.5 text-gray-900 dark:text-gray-100">
                  <span className="inline-flex items-center gap-2">
                    {m.name}
                    <button onClick={() => update({ ...state, manual: state.manual.filter(x => x.id !== m.id) })} aria-label={t('reportHub.removeLine')} className="text-gray-400 hover:text-gray-700 dark:hover:text-gray-200 transition-colors"><X className="h-3.5 w-3.5" /></button>
                  </span>
                </td>
                <td className={numCls}>{signed(m.amount, m.sign === 1 ? '+' : '−')}</td>
                <td className={`${numCls} text-gray-500 dark:text-gray-400`}>{per(m.amount)}</td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr className="bg-gray-50 dark:bg-gray-800/50 font-semibold">
              <td className="px-4 py-3" />
              <td className="px-4 py-3 text-gray-900 dark:text-gray-100">{t('reportHub.netProfit')} <span className="ml-2 text-xs font-normal text-gray-500 dark:text-gray-400">{t('reportHub.margin')}: {margin.toFixed(1).replace(/\.0$/, '')}%</span></td>
              <td className={`${numCls} ${net >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-red-600 dark:text-red-400'}`}>{net < 0 ? '−' : ''}{formatPrice(Math.abs(net))}</td>
              <td className={`${numCls} ${net >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-red-600 dark:text-red-400'}`}>{qty !== 0 ? `${net < 0 ? '−' : ''}${formatPrice(Math.abs(net / qty))}` : '—'}</td>
            </tr>
          </tfoot>
        </table>
      </div>
      {canExpenses && sortedCats.length === 0 && <p className="text-xs text-gray-400 dark:text-gray-500">{t('reportHub.noExpenses')}</p>}

      <div className="space-y-2">
        <p className="text-[13px] font-medium text-gray-700 dark:text-gray-300">{t('reportHub.manualTitle')}</p>
        <div className="flex flex-wrap items-center gap-2">
          <input value={name} onChange={e => setName(e.target.value)} placeholder={t('reportHub.manualName')} className={`${inputCls} w-full max-w-56`} />
          <div className="inline-flex rounded-lg bg-gray-100 dark:bg-gray-800 p-0.5">
            {([-1, 1] as const).map(sg => (
              <button key={sg} onClick={() => setSign(sg)} className={segBtnCls(sign === sg)} aria-label={sg === 1 ? '+' : '−'}>{sg === 1 ? '+' : '−'}</button>
            ))}
          </div>
          <NumberInput value={amount} onChange={e => setAmount(e.target.value)} inputMode="decimal" placeholder={t('reportHub.manualAmount')} className={`${inputCls} w-40 text-right`} />
          <button onClick={addManual} className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 dark:bg-gray-100 dark:text-gray-900 dark:hover:bg-white px-4 text-sm font-medium text-white transition-colors">
            <Plus className="h-4 w-4" /> {t('reportHub.addLine')}
          </button>
        </div>
        <p className="text-xs text-gray-400 dark:text-gray-500">{t('reportHub.savedHint')}</p>
      </div>
    </div>
  )
}

// ─── Product ──────────────────────────────────────────────────────────────

interface PKirim { id: string; supplier: string | null; quantity: number; purchase_price: number | null; unit_price: number | null; total_amount: number | null }
interface PSale {
  id: string; quantity: number; price: number; purchase_price: number | null
  transactions: { status: string; customer_id: string | null; customer_name: string | null } | null
}
interface PReturn { return_id: string; customer_id: string | null; quantity: number; refund_amount: number; cost: number }
interface PartyLine { key: string; name: string; qty: number; sum: number }

function ProductTab({ options, range, canExpenses }: { options: Option[]; range: DateRangeValue | null; canExpenses: boolean }) {
  const { t } = useLanguage()
  const { formatPrice } = useCurrency()
  const applyBranch = useBranchFilter()
  const activeBranchId = useActiveBranchId()
  const [id, setId] = useState('')
  const [loading, setLoading] = useState(false)
  const [kirim, setKirim] = useState<PKirim[]>([])
  const [sales, setSales] = useState<PSale[]>([])
  const [returns, setReturns] = useState<PReturn[]>([])
  const [stock, setStock] = useState(0)
  const [expenseCats, setExpenseCats] = useState<ExpenseCat[]>([])

  // Expense totals per category for the period (not tied to the product: the
  // user decides which categories belong to it in the profit block).
  useEffect(() => {
    if (!canExpenses || !id) return
    let cancelled = false
    ;(async () => {
      const supabase = createClient()
      const [catRes, expRes] = await Promise.all([
        fetchAllRows<{ id: string; name: string }>((from, to) => supabase.from('expense_categories').select('id, name').order('id').range(from, to) as unknown as PromiseLike<{ data: { id: string; name: string }[] | null; error: unknown }>),
        fetchAllRows<{ id: string; amount: number; category_id: string | null }>((from, to) => {
          let q = applyBranch(supabase.from('expenses').select('id, amount, category_id'))
          if (range) q = q.gte('date', range.from).lte('date', `${range.to}T23:59:59`)
          return q.order('id').range(from, to) as unknown as PromiseLike<{ data: { id: string; amount: number; category_id: string | null }[] | null; error: unknown }>
        }),
      ])
      if (cancelled) return
      const sums = new Map<string, number>()
      for (const e of expRes.data) if (e.category_id) sums.set(e.category_id, (sums.get(e.category_id) ?? 0) + Number(e.amount))
      setExpenseCats(catRes.data.map(c => ({ id: c.id, name: c.name, amount: sums.get(c.id) ?? 0 })).filter(c => c.amount > 0))
    })()
    return () => { cancelled = true }
  }, [canExpenses, id, range, applyBranch, activeBranchId])

  useEffect(() => {
    if (!id) return
    let cancelled = false
    ;(async () => {
      setLoading(true)
      const supabase = createClient()
      const [kirimRes, saleRes, retRes, sizeRes] = await Promise.all([
        fetchAllRows<PKirim>((from, to) => {
          let q = applyBranch(supabase.from('stock_in_entries').select('id, supplier, quantity, purchase_price, unit_price, total_amount')
            .eq('product_id', id).eq('entry_type', 'purchase'))
          if (range) q = q.gte('date', range.from).lte('date', `${range.to}T23:59:59`)
          return q.order('id').range(from, to) as unknown as PromiseLike<{ data: PKirim[] | null; error: unknown }>
        }),
        fetchAllRows<PSale>((from, to) => {
          let q = applyBranch(supabase.from('transaction_items')
            .select('id, quantity, price, purchase_price, transactions!inner(date, status, customer_id, customer_name)')
            .eq('product_id', id).in('transactions.status', SALE_STATUSES))
          if (range) q = q.gte('transactions.date', range.from).lte('transactions.date', range.to)
          return q.order('id').range(from, to) as unknown as PromiseLike<{ data: PSale[] | null; error: unknown }>
        }),
        fetchAllRows<PReturn>((from, to) => {
          let q = applyBranch((supabase.from as unknown as (t: string) => ReturnType<typeof supabase.from>)('retail_return_lines')
            .select('return_id, customer_id, quantity, refund_amount, cost').filter('product_id', 'eq', id))
          if (range) q = q.gte('day', range.from).lte('day', range.to)
          return q.order('return_id').order('product_size_id').order('quantity').order('refund_amount')
            .range(from, to) as unknown as PromiseLike<{ data: PReturn[] | null; error: unknown }>
        }),
        fetchAllRows<{ id: string; stock: number }>((from, to) => applyBranch(supabase.from('product_sizes').select('id, stock').eq('product_id', id))
          .order('id').range(from, to) as unknown as PromiseLike<{ data: { id: string; stock: number }[] | null; error: unknown }>),
      ])
      if (cancelled) return
      setKirim(kirimRes.data); setSales(saleRes.data); setReturns(retRes.error ? [] : retRes.data)
      setStock(sizeRes.data.reduce((s, r) => s + Number(r.stock), 0))
      setLoading(false)
    })()
    return () => { cancelled = true }
  }, [id, range, applyBranch, activeBranchId])

  const view = useMemo(() => {
    const names = new Map<string, string>()
    const buyers = new Map<string, PartyLine>()
    const touchBuyer = (cid: string | null, cname: string | null) => {
      const key = cid ?? WALK_IN
      if (cid && cname) names.set(cid, cname)
      let l = buyers.get(key)
      if (!l) { l = { key, name: '', qty: 0, sum: 0 }; buyers.set(key, l) }
      return l
    }
    for (const s of sales) {
      const l = touchBuyer(s.transactions?.customer_id ?? null, s.transactions?.customer_name ?? null)
      l.qty += Number(s.quantity); l.sum += Number(s.price) * Number(s.quantity)
    }
    for (const r of returns) { const l = touchBuyer(r.customer_id, null); l.qty -= Number(r.quantity); l.sum -= Number(r.refund_amount) }
    // Same basis as the Foyda report: cost at the sale-time purchase price, returns give it back.
    const cost = sales.reduce((s, x) => (Number(x.quantity) > 0 ? s + Number(x.purchase_price ?? 0) * Number(x.quantity) : s), 0)
      - returns.reduce((s, r) => s + Number(r.cost ?? 0), 0)
    const buyerLines = [...buyers.values()].map(l => ({ ...l, name: l.key === WALK_IN ? t('reportHub.walkIn') : (names.get(l.key) ?? options.find(o => o.id === l.key)?.label ?? '—') }))

    const sup = new Map<string, PartyLine>()
    for (const e of kirim) {
      const n = (e.supplier ?? '').trim()
      const key = n ? n.toLowerCase().replace(/\s+/g, ' ') : NO_SUPPLIER
      const l = sup.get(key) ?? { key, name: n || t('reportHub.unknownSupplier'), qty: 0, sum: 0 }
      l.qty += Number(e.quantity); l.sum += entryAmount(e)
      sup.set(key, l)
    }
    return {
      buyers: buyerLines,
      suppliers: [...sup.values()],
      soldQty: buyerLines.reduce((s, l) => s + l.qty, 0),
      revenue: buyerLines.reduce((s, l) => s + l.sum, 0),
      boughtQty: kirim.reduce((s, e) => s + Number(e.quantity), 0),
      cost,
    }
  }, [sales, returns, kirim, options, t])

  const cols = (label: string, totalQty: number, totalSum: number): ReportColumn<PartyLine>[] => [
    { key: 'name', label, render: l => <span className="text-gray-900 dark:text-gray-100">{l.name}</span>, sortValue: l => l.name, footer: t('reportsKit.total') },
    { key: 'qty', label: t('reportHub.qty'), align: 'right', render: l => formatQty(l.qty), sortValue: l => l.qty, footer: formatQty(totalQty) },
    { key: 'sum', label: t('reportHub.amount'), align: 'right', render: l => <span className="font-medium text-gray-900 dark:text-gray-100">{formatPrice(l.sum)}</span>, sortValue: l => l.sum, footer: formatPrice(totalSum) },
  ]

  const name = options.find(o => o.id === id)?.label ?? ''
  function exportCsv() {
    downloadCsv(`mahsulot_${name}`, [t('reportHub.customer'), t('reportHub.qty'), t('reportHub.amount')],
      [...view.buyers].sort((a, b) => b.sum - a.sum).map(l => [l.name, l.qty, Math.round(l.sum)]))
  }

  return (
    <div className="space-y-6">
      <Picker options={options} value={id} onChange={setId} placeholder={t('reportHub.pickProduct')} extra={id ? (
        <button onClick={exportCsv} className="h-9 rounded-lg bg-indigo-600 hover:bg-indigo-700 px-4 text-sm font-medium text-white transition-colors">{t('reportsKit.export')}</button>
      ) : undefined} />
      {!id ? <PickHint text={t('reportHub.pickHint')} /> : (
        <>
          <KpiGrid items={[
            { label: t('reportHub.sold'), value: formatQty(view.soldQty), icon: ShoppingBag },
            { label: t('reportHub.revenue'), value: formatPrice(view.revenue), icon: Wallet },
            { label: t('reportHub.purchasedQty'), value: formatQty(view.boughtQty), icon: PackagePlus },
            { label: t('reportHub.stock'), value: formatQty(stock), icon: Boxes },
          ]} />
          <ProfitBlock
            key={id}
            productId={id}
            productName={name}
            revenue={view.revenue}
            cost={view.cost}
            qty={view.soldQty}
            cats={expenseCats}
            canExpenses={canExpenses}
          />
          <Section title={t('reportHub.buyersTitle')}>
            <ReportTable rows={view.buyers} columns={cols(t('reportHub.customer'), view.soldQty, view.revenue)} rowKey={l => l.key} loading={loading} emptyText={t('reportsKit.empty')} initialSort={{ key: 'sum', dir: 'desc' }} />
          </Section>
          <Section title={t('reportHub.suppliersTitle')}>
            <ReportTable rows={view.suppliers} columns={cols(t('reportHub.supplier'), view.boughtQty, view.suppliers.reduce((s, l) => s + l.sum, 0))} rowKey={l => l.key} loading={loading} emptyText={t('reportsKit.empty')} initialSort={{ key: 'sum', dir: 'desc' }} />
          </Section>
        </>
      )}
    </div>
  )
}

// ─── Page ─────────────────────────────────────────────────────────────────

export default function ReportHubPage() {
  const { t } = useLanguage()
  const { profile } = useSession()
  const [tab, setTab] = useState<Tab>('customer')
  const [range, setRange] = useState<DateRangeValue | null>(monthToDate)
  const [customers, setCustomers] = useState<Option[]>([])
  const [suppliers, setSuppliers] = useState<Option[]>([])
  const [products, setProducts] = useState<Option[]>([])

  // Same rule as the sidebar: the owner sees everything, others per permission.
  const perms = useMemo(() => withDefaultPermissions(profile?.permissions as Partial<Permissions> | null), [profile?.permissions])
  const isOwner = profile?.role === 'owner'
  const showSuppliers = isOwner || perms.reports_yetkazuvchilar
  const showCustomers = isOwner || perms.customers

  useEffect(() => {
    let cancelled = false
    ;(async () => {
      const supabase = createClient()
      const [c, s, p] = await Promise.all([
        fetchAllRows<{ id: string; full_name: string; phone: string | null }>((from, to) => supabase.from('customers').select('id, full_name, phone').order('full_name').order('id').range(from, to) as unknown as PromiseLike<{ data: { id: string; full_name: string; phone: string | null }[] | null; error: unknown }>),
        fetchAllRows<{ id: string; name: string }>((from, to) => supabase.from('suppliers').select('id, name').order('name').order('id').range(from, to) as unknown as PromiseLike<{ data: { id: string; name: string }[] | null; error: unknown }>),
        fetchAllRows<{ id: string; name: string; sku: string | null; category: string | null }>((from, to) => supabase.from('products').select('id, name, sku, category').order('name').order('id').range(from, to) as unknown as PromiseLike<{ data: { id: string; name: string; sku: string | null; category: string | null }[] | null; error: unknown }>),
      ])
      if (cancelled) return
      setCustomers(c.data.map(x => ({ id: x.id, label: x.full_name, sub: x.phone ?? undefined, keywords: x.phone ?? undefined })))
      setSuppliers(s.data.map(x => ({ id: x.id, label: x.name })))
      setProducts(p.data.map(x => ({ id: x.id, label: x.name, sub: x.category ?? undefined, keywords: [x.sku, x.category].filter(Boolean).join(' ') })))
    })()
    return () => { cancelled = true }
  }, [])

  const tabs = ([
    ['customer', t('reportHub.tabCustomer'), showCustomers],
    ['supplier', t('reportHub.tabSupplier'), showSuppliers],
    ['product', t('reportHub.tabProduct'), true],
  ] as const).filter(x => x[2])
  const active: Tab = tabs.some(x => x[0] === tab) ? tab : 'product'

  return (
    <div className="space-y-6">
      <ReportHeader title={t('reportHub.title')} subtitle={t('reportHub.subtitle')} range={range} onRangeChange={setRange} exportLabel={t('reportsKit.export')} showBranch>
        <div className="ml-auto inline-flex rounded-lg bg-gray-100 dark:bg-gray-800 p-0.5">
          {tabs.map(([k, label]) => (
            <button key={k} onClick={() => setTab(k)} className={segBtnCls(active === k)}>{label}</button>
          ))}
        </div>
      </ReportHeader>

      {active === 'customer' && <CustomerTab options={customers} range={range} />}
      {active === 'supplier' && <SupplierTab options={suppliers} range={range} />}
      {active === 'product' && <ProductTab options={products} range={range} canExpenses={isOwner || perms.reports_xarajatlar} />}
    </div>
  )
}
