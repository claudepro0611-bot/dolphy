'use client'

// Akt sverka (reconciliation statement) with one retail customer.
// Structure follows the supplier statement (yetkazuvchilar/[id]/akt-sverka).
//
// Convention: Debet = the customer's debt grows, Kredit = it shrinks.
// Balance = customer's debt (+ debt, shown red; − advance, shown green), the
// same sign as get_customer_nasiya_balance and the customer card.
//
// ROW MODEL (invariant: the all-branch closing balance equals
// get_customer_nasiya_balance = posted 'given' − posted 'repaid'):
//   - Sale (transactions, completed, or cancelled = fully returned):
//       Debet "Sotuv" = full total_amount, plus Kredit "To'lov (sotuvda)" =
//       total − posted nasiya 'given' linked to that sale (the part paid at
//       the till). The pair nets to exactly the sale's nasiya part, while the
//       statement still shows the real sale amount and the real payment —
//       which reads like the paper akt the owner compares it with.
//       (If the linked debt ever exceeds the total, the excess is a Debet
//       "Nasiya" row instead.)
//   - Customer payment (nasiya 'repaid', return_id null): Kredit "To'lov".
//   - Return (returns, manual by customer_id or POS through the sale):
//       Kredit "Qaytarish" = return total; the part NOT credited to the
//       balance (POS cash refund, or a return without a nasiya row) is a
//       Debet "Pul qaytarildi" row. Net effect = the nasiya credit row
//       (repaid with return_id), so the invariant holds.
//   - Any other posted 'given' (manual give_nasiya, or a sale not loaded):
//       Debet "Nasiya"; any 'repaid' with a return we did not load: Kredit
//       "Qaytarish". Every posted nasiya row is therefore counted once.
//   - Cancelled nasiya rows (cancelled payments / debts) are listed struck
//     through and excluded from every total and from the running balance.
//   The branch filter applies to every source table, so with a single branch
//   selected the statement covers that branch only.

import { useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import { useParams } from 'next/navigation'
import { ArrowDown, ArrowLeft, Loader2 } from 'lucide-react'
import { createClient } from '@/lib/supabase/client'
import { fetchAllRows } from '@/lib/supabase/helpers'
import { readPageCache, writePageCache } from '@/lib/pageCache'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { useCurrency } from '@/lib/currency/CurrencyContext'
import { formatDate } from '@/lib/utils/formatters'
import { localYmd } from '@/lib/utils/date'
import { cn } from '@/lib/utils'
import { useSettings } from '@/lib/useSettings'
import { eqBranch, useWarehouseScope } from '@/lib/branchStock'
import { useSession } from '@/lib/session/SessionContext'
import { monthToDate } from '@/components/reports/ReportKit'
import { downloadXlsx, x2 } from '@/lib/production-reports'
import { PAY_METHOD_KEY, methodOf } from '@/lib/customer-payment'
import { SaleDetailDialog } from '@/components/sales/SaleDetailDialog'
import { ReturnDetailDialog } from '@/components/sales/ReturnDetailDialog'
import { PaymentDetailDialog, type PaymentDetail } from '@/components/sales/PaymentDetailDialog'
import type { TranslationKey } from '@/lib/i18n/translations'
import { DateInput } from '@/components/ui/date-input'

type Kind = 'sale' | 'salePay' | 'payment' | 'return' | 'refund' | 'nasiya'

interface Row {
  key: string
  kind: Kind
  number: string
  at: string
  /** Tie-break inside one timestamp: sale, its payment, then the rest. */
  seq: number
  debit: number
  credit: number
  note: string
  cancelled: boolean
  saleId?: string
  returnId?: string
  /** Customer (debt) payment behind the row (nasiya_transactions id). */
  paymentId?: string
  /** Payment method text of a payment row (for the payment card). */
  method?: string
}

interface SaleRow { id: string; number: number | null; created_at: string; total_amount: number; status: string; payment_method: string | null }
interface NasiyaRow { id: string; type: string; amount: number; status: string; created_at: string; note: string | null; payment_method: string | null; number: number | null; related_transaction_id: string | null; return_id: string | null }
interface ReturnRow { id: string; number: number | null; created_at: string; reason: string | null; note: string | null; refund_method: string | null; transaction_id: string | null; return_items: { refund_amount: number }[] }

const KIND_KEY: Record<Kind, TranslationKey> = {
  sale: 'customerAkt.typeSale',
  salePay: 'customerAkt.typeSalePayment',
  payment: 'customerAkt.typePayment',
  return: 'customerAkt.typeReturn',
  refund: 'customerAkt.typeRefund',
  nasiya: 'customerAkt.typeNasiya',
}

const CARD_CLS = 'rounded-xl bg-white dark:bg-gray-900 border border-gray-100 dark:border-gray-800 shadow-sm'
const FIELD_CLS = 'h-9 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 text-sm text-gray-900 dark:text-gray-100 outline-none focus:border-gray-400 dark:focus:border-gray-500 transition-colors'

const dayOf = (iso: string) => localYmd(new Date(iso))
const timeOf = (iso: string) => {
  const d = new Date(iso)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}
const EPS = 0.005

interface AktCache { customer: { id: string; name: string; branchId: string | null }; rows: Row[] }

/** One goods line of a sale / return for the detailed ("Tovarlar bilan") statement. */
interface ItemLine { name: string; qty: number; price: number; sum: number }
interface DetailRow {
  key: string
  at: string
  kind: Kind
  number: string
  /** Product (with batch / size) or payment method. */
  item: string
  qty: number | null
  price: number | null
  debit: number
  credit: number
  /** Running balance, only on the last line of a document. */
  balance: number | null
  cancelled: boolean
}
const itemName = (name: string | null | undefined, size: string | null | undefined, color: string | null | undefined) =>
  [name ?? '', size && size !== '-' ? size : '', color ?? ''].filter(Boolean).join(' · ')

interface Totals { sales: number; returns: number; payments: number; other: number }
function totalsOf(list: Row[]): Totals {
  const tot: Totals = { sales: 0, returns: 0, payments: 0, other: 0 }
  for (const r of list) {
    if (r.cancelled) continue
    if (r.kind === 'sale') tot.sales += r.debit
    else if (r.kind === 'return') tot.returns += r.credit
    else if (r.kind === 'salePay' || r.kind === 'payment') tot.payments += r.credit
    else tot.other += r.debit - r.credit
  }
  return tot
}
const net = (tot: Totals) => tot.sales - tot.returns - tot.payments + tot.other

export default function CustomerAktSverkaPage() {
  const { id } = useParams<{ id: string }>()
  const { t } = useLanguage()
  const { formatPrice } = useCurrency()
  const { multiBranch, activeBranchId, branchName } = useWarehouseScope()
  // Own branch picker only for multi-branch owner/admin on "All branches";
  // otherwise the header switcher / RLS already narrows the data.
  const showBranchPicker = multiBranch && activeBranchId === null

  const [draft, setDraft] = useState(() => ({ branch: '', ...monthToDate() }))
  const [applied, setApplied] = useState(draft)
  const branch = activeBranchId ?? (applied.branch || null)

  const [customer, setCustomer] = useState<{ id: string; name: string; branchId: string | null } | null>(null)
  const [rows, setRows] = useState<Row[]>([])
  const [loading, setLoading] = useState(true)
  const [openSale, setOpenSale] = useState<string | null>(null)
  const [openReturn, setOpenReturn] = useState<string | null>(null)
  const [openPayment, setOpenPayment] = useState<PaymentDetail | null>(null)
  // Detailed Excel (Sozlamalar -> Do'kon turi -> "Akt sverka Excel tovarlar bilan"):
  // the screen keeps the brief statement, the Excel lists every sale / return line by line.
  const { settings: shopSettings } = useSettings()
  const detailed = shopSettings.retail.aktDetailedXlsx
  const [saleItems, setSaleItems] = useState<Map<string, ItemLine[]>>(new Map())
  const [returnItems, setReturnItems] = useState<Map<string, ItemLine[]>>(new Map())

  const branches = useSession().branches.filter(b => b.isActive)

  useEffect(() => {
    let cancelled = false
    ;(async () => {
      // Statement per customer + branch: shown at once on return, refreshed in the background.
      const cacheKey = `customers/[id]/akt-sverka|${id}|${branch ?? ''}`
      const cached = readPageCache<AktCache>(cacheKey)
      if (cached) { setCustomer(cached.customer); setRows(cached.rows); setLoading(false) } else setLoading(true)
      const supabase = createClient()
      const [custRes, salesRes, nasiyaRes, manualRetRes, posRetRes] = await Promise.all([
        supabase.from('customers').select('id, full_name, branch_id').eq('id', id).maybeSingle(),
        fetchAllRows<SaleRow>((from, to) =>
          eqBranch(supabase.from('transactions')
            .select('id, number, created_at, total_amount, status, payment_method')
            .eq('customer_id', id).in('status', ['completed', 'cancelled']), branch)
            .order('id').range(from, to)),
        fetchAllRows<NasiyaRow>((from, to) =>
          eqBranch(supabase.from('nasiya_transactions')
            .select('id, type, amount, status, created_at, note, payment_method, number, related_transaction_id, return_id')
            .eq('customer_id', id), branch)
            .order('id').range(from, to)),
        fetchAllRows((from, to) => eqBranch(supabase.from('returns')
          .select('id, number, created_at, reason, note, refund_method, transaction_id, return_items(refund_amount)')
          .eq('customer_id', id), branch).order('id').range(from, to)),
        fetchAllRows((from, to) => eqBranch(supabase.from('returns')
          .select('id, number, created_at, reason, note, refund_method, transaction_id, return_items(refund_amount), transactions!inner(customer_id)')
          .eq('transactions.customer_id', id), branch).order('id').range(from, to)),
      ])
      if (cancelled) return

      const c = custRes.data as { id: string; full_name: string; branch_id?: string | null } | null
      if (!c) { setCustomer(null); setRows([]); setLoading(false); return }

      const returns = new Map<string, ReturnRow>()
      for (const r of [...((manualRetRes.data ?? []) as unknown as ReturnRow[]), ...((posRetRes.data ?? []) as unknown as ReturnRow[])]) returns.set(r.id, r)
      const returnedSales = new Set(Array.from(returns.values()).map(r => r.transaction_id).filter((x): x is string => !!x))
      // A cancelled sale is a fully returned one (return_items flips the
      // status); anything else cancelled is not a real sale.
      const sales = salesRes.data.filter(s => s.status === 'completed' || returnedSales.has(s.id))
      const saleIds = new Set(sales.map(s => s.id))

      const posted = nasiyaRes.data.filter(n => n.status !== 'cancelled')
      const givenBySale = new Map<string, number>()
      const creditByReturn = new Map<string, number>()
      const list: Row[] = []
      const methodText = (m: string | null) => {
        const pm = methodOf(m)
        return pm ? t(PAY_METHOD_KEY[pm]) : (m ?? '')
      }

      for (const n of posted) {
        if (n.type === 'given' && n.related_transaction_id && saleIds.has(n.related_transaction_id)) {
          givenBySale.set(n.related_transaction_id, (givenBySale.get(n.related_transaction_id) ?? 0) + Number(n.amount))
        } else if (n.type === 'repaid' && n.return_id && returns.has(n.return_id)) {
          creditByReturn.set(n.return_id, (creditByReturn.get(n.return_id) ?? 0) + Number(n.amount))
        }
      }

      for (const s of sales) {
        const total = Number(s.total_amount)
        const paid = total - (givenBySale.get(s.id) ?? 0)
        const num = s.number != null ? String(s.number) : s.id.slice(0, 8).toUpperCase()
        const note = [methodText(s.payment_method), s.status === 'cancelled' ? t('customerAkt.fullyReturned') : ''].filter(Boolean).join(' · ')
        list.push({ key: `s:${s.id}`, kind: 'sale', number: num, at: s.created_at, seq: 0, debit: total, credit: 0, note, cancelled: false, saleId: s.id })
        if (Math.abs(paid) > EPS) {
          list.push({
            key: `sp:${s.id}`, kind: paid > 0 ? 'salePay' : 'nasiya', number: num, at: s.created_at, seq: 1,
            debit: paid < 0 ? -paid : 0, credit: paid > 0 ? paid : 0,
            note: paid > 0 ? methodText(s.payment_method) : '', cancelled: false, saleId: s.id, method: methodText(s.payment_method),
          })
        }
      }

      for (const r of returns.values()) {
        const total = r.return_items.reduce((sum, i) => sum + Number(i.refund_amount), 0)
        const refunded = total - (creditByReturn.get(r.id) ?? 0)
        const num = r.number != null ? String(r.number) : r.id.slice(0, 8).toUpperCase()
        const note = [r.reason, r.note].filter(Boolean).join(' · ')
        list.push({ key: `r:${r.id}`, kind: 'return', number: num, at: r.created_at, seq: 2, debit: 0, credit: total, note, cancelled: false, returnId: r.id })
        if (Math.abs(refunded) > EPS) {
          list.push({
            key: `rf:${r.id}`, kind: refunded > 0 ? 'refund' : 'return', number: num, at: r.created_at, seq: 3,
            debit: refunded > 0 ? refunded : 0, credit: refunded < 0 ? -refunded : 0,
            note: refunded > 0 && r.refund_method && r.refund_method !== 'credit' ? methodText(r.refund_method) : '', cancelled: false, returnId: r.id,
          })
        }
      }

      for (const n of nasiyaRes.data) {
        const isCancelled = n.status === 'cancelled'
        const amount = Number(n.amount)
        if (n.type === 'given') {
          // Posted debts of loaded sales are already inside the sale pair.
          if (!isCancelled && n.related_transaction_id && saleIds.has(n.related_transaction_id)) continue
          list.push({
            key: `n:${n.id}`, kind: 'nasiya', number: n.number != null ? String(n.number) : '', at: n.created_at, seq: 2,
            debit: amount, credit: 0, note: ['Nasiya', n.note].filter(Boolean).join(' · '), cancelled: isCancelled, saleId: n.related_transaction_id ?? undefined,
          })
        } else if (n.type === 'repaid') {
          if (n.return_id && returns.has(n.return_id) && !isCancelled) continue
          list.push({
            key: `n:${n.id}`, kind: n.return_id ? 'return' : 'payment', number: n.number != null ? String(n.number) : '', at: n.created_at, seq: 2,
            debit: 0, credit: amount, note: [n.return_id ? '' : methodText(n.payment_method), n.note].filter(Boolean).join(' · '),
            cancelled: isCancelled, returnId: n.return_id ?? undefined,
            paymentId: n.return_id ? undefined : n.id, method: methodText(n.payment_method),
          })
        }
      }

      const cust = { id: c.id, name: c.full_name, branchId: c.branch_id ?? null }
      // Cancelled payments / debts are not part of the statement: not shown at all.
      const shown = list.filter(r => !r.cancelled)
      setCustomer(cust)
      setRows(shown)
      // Only a complete statement is cached; a failed source would cache a wrong balance.
      if (!salesRes.error && !nasiyaRes.error && !manualRetRes.error && !posRetRes.error) {
        writePageCache<AktCache>(cacheKey, { customer: cust, rows: shown })
      }
      setLoading(false)
    })()
    return () => { cancelled = true }
  }, [id, branch, t])

  useEffect(() => {
    if (!detailed) return
    const saleIds = [...new Set(rows.filter(r => r.kind === 'sale' && r.saleId).map(r => r.saleId!))]
    const returnIds = [...new Set(rows.filter(r => r.kind === 'return' && r.returnId).map(r => r.returnId!))]
    let cancelled = false
    ;(async () => {
      const supabase = createClient()
      const chunks = <T,>(a: T[]) => Array.from({ length: Math.ceil(a.length / 150) }, (_, i) => a.slice(i * 150, i * 150 + 150))
      const sItems = new Map<string, ItemLine[]>()
      for (const ids of chunks(saleIds)) {
        const { data } = await supabase.from('transaction_items')
          .select('transaction_id, product_name, quantity, price, is_gift, product_sizes(size, color)')
          .in('transaction_id', ids)
        for (const it of (data ?? []) as unknown as { transaction_id: string; product_name: string | null; quantity: number; price: number; is_gift: boolean | null; product_sizes: { size: string | null; color: string | null } | null }[]) {
          const qty = Number(it.quantity), price = it.is_gift ? 0 : Number(it.price)
          const list = sItems.get(it.transaction_id) ?? []
          list.push({ name: itemName(it.product_name, it.product_sizes?.size, it.product_sizes?.color), qty, price, sum: Math.round(qty * price * 100) / 100 })
          sItems.set(it.transaction_id, list)
        }
      }
      const rItems = new Map<string, ItemLine[]>()
      for (const ids of chunks(returnIds)) {
        const { data } = await supabase.from('return_items')
          .select('return_id, quantity, refund_amount, transaction_items(product_name), product_sizes(size, color)')
          .in('return_id', ids)
        for (const it of (data ?? []) as unknown as { return_id: string; quantity: number; refund_amount: number; transaction_items: { product_name: string | null } | null; product_sizes: { size: string | null; color: string | null } | null }[]) {
          const qty = Number(it.quantity), sum = Number(it.refund_amount)
          const list = rItems.get(it.return_id) ?? []
          list.push({ name: itemName(it.transaction_items?.product_name, it.product_sizes?.size, it.product_sizes?.color), qty, price: qty ? Math.round((sum / qty) * 100) / 100 : sum, sum })
          rItems.set(it.return_id, list)
        }
      }
      if (cancelled) return
      setSaleItems(sItems)
      setReturnItems(rItems)
    })()
    return () => { cancelled = true }
  }, [detailed, rows])

  // Chronological pass from the very first movement for running balances.
  const withBalance = useMemo(() => {
    const sorted = [...rows].sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.seq - b.seq || a.key.localeCompare(b.key))
    const out: (Row & { balance: number })[] = []
    for (const r of sorted) {
      const prev = out.length ? out[out.length - 1].balance : 0
      out.push({ ...r, balance: r.cancelled ? prev : prev + r.debit - r.credit })
    }
    return out
  }, [rows])

  const all = useMemo(() => totalsOf(rows), [rows])
  const finalBalance = net(all)

  const inPeriod = useMemo(
    () => withBalance.filter(r => { const d = dayOf(r.at); return d >= applied.from && d <= applied.to }),
    [withBalance, applied],
  )
  const period = useMemo(() => {
    const start = net(totalsOf(withBalance.filter(r => dayOf(r.at) < applied.from)))
    const tot = totalsOf(inPeriod)
    return { start, ...tot, end: start + net(tot) }
  }, [withBalance, inPeriod, applied])

  const tableRows = useMemo(() => [...inPeriod].reverse(), [inPeriod])
  const periodDebit = inPeriod.reduce((s, r) => s + (r.cancelled ? 0 : r.debit), 0)
  const periodCredit = inPeriod.reduce((s, r) => s + (r.cancelled ? 0 : r.credit), 0)

  // Detailed rows: oldest first (as on a paper akt); a sale / return becomes
  // one line per product (a sale-level discount as its own line), a payment
  // is one line with qty 1 and the amount as the price.
  const detailRows = useMemo<DetailRow[]>(() => {
    const out: DetailRow[] = []
    for (const r of inPeriod) {
      const items = r.kind === 'sale' && r.saleId ? saleItems.get(r.saleId) : r.kind === 'return' && r.returnId && r.key.startsWith('r:') ? returnItems.get(r.returnId) : undefined
      const amount = r.debit || r.credit
      if (items && items.length) {
        const isDebit = r.debit > 0
        items.forEach((it, i) => out.push({
          key: `${r.key}:${i}`, at: r.at, kind: r.kind, number: r.number, item: it.name, qty: it.qty, price: it.price,
          debit: isDebit ? it.sum : 0, credit: isDebit ? 0 : it.sum, balance: null, cancelled: r.cancelled,
        }))
        const diff = Math.round((amount - items.reduce((sum, it) => sum + it.sum, 0)) * 100) / 100
        if (Math.abs(diff) > EPS) {
          out.push({
            key: `${r.key}:adj`, at: r.at, kind: r.kind, number: r.number, item: t('customerAkt.discountLine'), qty: null, price: null,
            debit: isDebit ? diff : 0, credit: isDebit ? 0 : diff, balance: null, cancelled: r.cancelled,
          })
        }
        out[out.length - 1].balance = r.cancelled ? null : r.balance
      } else {
        out.push({
          key: r.key, at: r.at, kind: r.kind, number: r.number, item: r.note || '—', qty: 1, price: amount,
          debit: r.debit, credit: r.credit, balance: r.cancelled ? null : r.balance, cancelled: r.cancelled,
        })
      }
    }
    return out
  }, [inPeriod, saleItems, returnItems, t])

  const money = (n: number) => formatPrice(n)
  const balanceCls = (n: number) => (n > EPS ? 'text-red-600 dark:text-red-400' : n < -EPS ? 'text-emerald-600 dark:text-emerald-400' : 'text-gray-900 dark:text-gray-100')

  function exportXlsx() {
    if (!customer) return
    if (detailed) {
      void downloadXlsx(`akt_sverka_${customer.name.replace(/\s+/g, '_')}`,
        [t('customerAkt.dateTime'), t('customerAkt.type'), t('customerAkt.number'), t('customerAkt.item'), t('customerAkt.qty'), t('customerAkt.price'), t('customerAkt.debit'), t('customerAkt.credit'), t('customerAkt.runningBalance')],
        [
          ['', t('customerAkt.openingBalance'), '', '', '', '', '', '', x2(period.start)],
          ...detailRows.map(r => [
            formatDate(dayOf(r.at)), r.cancelled ? `${t(KIND_KEY[r.kind])} (${t('customerAkt.cancelled')})` : t(KIND_KEY[r.kind]), r.number ? `#${r.number}` : '',
            r.item, r.qty ?? '', r.price != null ? x2(r.price) : '', r.debit ? x2(r.debit) : '', r.credit ? x2(r.credit) : '', r.balance != null ? x2(r.balance) : '',
          ]),
          [t('customerAkt.total'), '', '', '', '', '', x2(periodDebit), x2(periodCredit), x2(period.end)],
        ],
        t('customerAkt.title'))
      return
    }
    void downloadXlsx(`akt_sverka_${customer.name.replace(/\s+/g, '_')}`,
      [t('customerAkt.no'), t('customerAkt.number'), t('customerAkt.dateTime'), t('customerAkt.type'), t('customerAkt.debit'), t('customerAkt.credit'), t('customerAkt.runningBalance'), t('customerAkt.note')],
      tableRows.map((r, i) => [
        i + 1, r.number ? `#${r.number}` : '', `${dayOf(r.at)} ${timeOf(r.at)}`,
        r.cancelled ? `${t(KIND_KEY[r.kind])} (${t('customerAkt.cancelled')})` : t(KIND_KEY[r.kind]),
        r.debit ? x2(r.debit) : '', r.credit ? x2(r.credit) : '', r.cancelled ? '' : x2(r.balance), r.note,
      ]),
      t('customerAkt.title'))
  }

  if (loading && !customer) return <div className="flex h-64 items-center justify-center"><Loader2 className="h-5 w-5 animate-spin text-gray-400" /></div>
  if (!customer) {
    return (
      <Link href="/customers" className="inline-flex items-center gap-1.5 text-sm text-gray-600 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100 transition-colors">
        <ArrowLeft className="h-4 w-4" /> {t('customerAkt.notFound')}
      </Link>
    )
  }

  const summaryRow = (label: string, value: number, strong = false, colored = false) => (
    <div className={cn('flex items-center justify-between border-b border-gray-100 dark:border-gray-800 py-2.5 last:border-0', strong ? 'font-semibold text-gray-900 dark:text-gray-100' : 'text-gray-500 dark:text-gray-400')}>
      <span>{label}</span>
      <span className={cn('tabular-nums', colored ? balanceCls(value) : strong ? '' : 'text-gray-900 dark:text-gray-100')}>{money(value)}</span>
    </div>
  )

  return (
    <div className="space-y-5">
      <Link href={`/customers/${customer.id}`} className="inline-flex items-center gap-1.5 text-[13px] font-medium text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-200 transition-colors w-fit">
        <ArrowLeft className="h-3.5 w-3.5" /> {t('customerAkt.back')}
      </Link>

      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold text-gray-900 dark:text-gray-100">{t('customerAkt.title')}</h1>
          <p className="text-sm text-gray-500 dark:text-gray-400 mt-0.5">
            {customer.name}
            {multiBranch && branch && ` · ${branchName(branch)}`}
          </p>
        </div>
        <button onClick={exportXlsx} className="flex items-center gap-2 rounded-lg bg-indigo-600 hover:bg-indigo-700 px-4 py-2 text-sm font-medium text-white transition-colors">
          {t('customerAkt.export')}
        </button>
      </div>

      <div className={cn(CARD_CLS, 'p-4')}>
        <p className="mb-3 text-[15px] font-semibold text-gray-900 dark:text-gray-100">{t('customerAkt.filters')}</p>
        <div className="flex flex-wrap items-end gap-3">
          {showBranchPicker && (
            <label className="block">
              <span className="mb-1 block text-xs text-gray-500 dark:text-gray-400">{t('customerAkt.branch')}</span>
              <select value={draft.branch} onChange={e => setDraft(d => ({ ...d, branch: e.target.value }))} className={cn(FIELD_CLS, 'w-52')}>
                <option value="">{t('customerAkt.allBranches')}</option>
                {branches.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}
              </select>
            </label>
          )}
          <label className="block">
            <span className="mb-1 block text-xs text-gray-500 dark:text-gray-400">{t('customerAkt.dateFrom')}</span>
            <DateInput value={draft.from} max={draft.to} onChange={e => setDraft(d => ({ ...d, from: e.target.value }))} className={FIELD_CLS} />
          </label>
          <label className="block">
            <span className="mb-1 block text-xs text-gray-500 dark:text-gray-400">{t('customerAkt.dateTo')}</span>
            <DateInput value={draft.to} min={draft.from} onChange={e => setDraft(d => ({ ...d, to: e.target.value }))} className={FIELD_CLS} />
          </label>
          <button
            onClick={() => setApplied({ ...draft, from: draft.from || '0000-01-01', to: draft.to || '9999-12-31' })}
            className="h-9 rounded-lg bg-slate-900 hover:bg-slate-800 dark:bg-gray-100 dark:hover:bg-white dark:text-gray-900 text-white px-4 text-sm font-medium transition-colors"
          >
            {t('customerAkt.apply')}
          </button>
          {loading && <Loader2 className="mb-2 h-4 w-4 animate-spin text-gray-400" />}
          <span className="ml-auto self-center text-xs text-gray-400 dark:text-gray-500">{t('customerAkt.hint')}</span>
        </div>
      </div>

      <div>
        <p className="mb-2 text-[15px] font-semibold text-gray-900 dark:text-gray-100">{t('customerAkt.summaryTitle')}</p>
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <div className={cn(CARD_CLS, 'p-6 text-sm')}>
            <p className="mb-2 text-[15px] font-semibold text-gray-900 dark:text-gray-100">{t('customerAkt.allTime')}</p>
            {summaryRow(t('customerAkt.sales'), all.sales)}
            {summaryRow(t('customerAkt.returns'), all.returns)}
            {summaryRow(t('customerAkt.payments'), all.payments)}
            {Math.abs(all.other) > EPS && summaryRow(t('customerAkt.other'), all.other)}
            {summaryRow(t('customerAkt.finalBalance'), finalBalance, true, true)}
          </div>
          <div className={cn(CARD_CLS, 'p-6 text-sm')}>
            <p className="mb-2 text-[15px] font-semibold text-gray-900 dark:text-gray-100">{t('customerAkt.period')}</p>
            {summaryRow(t('customerAkt.openingBalance'), period.start, true, true)}
            {summaryRow(t('customerAkt.sales'), period.sales)}
            {summaryRow(t('customerAkt.returns'), period.returns)}
            {summaryRow(t('customerAkt.payments'), period.payments)}
            {Math.abs(period.other) > EPS && summaryRow(t('customerAkt.other'), period.other)}
            {summaryRow(t('customerAkt.closingBalance'), period.end, true, true)}
          </div>
        </div>
      </div>

      <div>
        <p className="mb-2 text-[15px] font-semibold text-gray-900 dark:text-gray-100">{t('customerAkt.transactions')}</p>
        <div className={cn(CARD_CLS, 'overflow-hidden')}>
          {tableRows.length === 0 ? (
            <div className="flex h-40 items-center justify-center text-sm text-gray-400 dark:text-gray-500">{t('customerAkt.empty')}</div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-gray-100 dark:border-gray-800 text-gray-500 dark:text-gray-400">
                    <th className="px-4 py-3 text-left font-medium">{t('customerAkt.no')}</th>
                    <th className="px-4 py-3 text-left font-medium">{t('customerAkt.number')}</th>
                    <th className="px-4 py-3 text-left font-medium whitespace-nowrap"><span className="inline-flex items-center gap-1">{t('customerAkt.dateTime')} <ArrowDown className="h-3 w-3" /></span></th>
                    <th className="px-4 py-3 text-left font-medium">{t('customerAkt.type')}</th>
                    <th className="px-4 py-3 text-right font-medium">{t('customerAkt.debit')}</th>
                    <th className="px-4 py-3 text-right font-medium">{t('customerAkt.credit')}</th>
                    <th className="px-4 py-3 text-right font-medium whitespace-nowrap">{t('customerAkt.runningBalance')}</th>
                    <th className="px-4 py-3 text-left font-medium">{t('customerAkt.note')}</th>
                  </tr>
                </thead>
                <tbody>
                  {tableRows.map((r, i) => {
                    const isPayment = (r.kind === 'payment' && !!r.paymentId) || r.kind === 'salePay'
                    const open = isPayment
                      ? () => setOpenPayment({
                          kind: r.kind === 'salePay' ? 'sale' : 'debt', number: r.number ? `#${r.number}` : '—', at: r.at,
                          customer: customer.name, branch: '', method: r.method ?? '', amount: r.credit, note: r.kind === 'salePay' ? '' : r.note,
                          createdBy: '—', enteredAt: null, cancelled: r.cancelled, cancelledAt: null, cancelledBy: '', cancelNote: '',
                          txId: r.saleId ?? null, saleNo: r.kind === 'salePay' && r.number ? r.number : null, paymentId: r.paymentId ?? null,
                        })
                      : r.saleId ? () => setOpenSale(r.saleId!) : r.returnId ? () => setOpenReturn(r.returnId!) : null
                    return (
                      <tr key={r.key} className={cn('border-b border-gray-50 dark:border-gray-800/60 last:border-0', r.cancelled && 'text-gray-400 dark:text-gray-500 line-through')}>
                        <td className="px-4 py-2.5 text-gray-500 dark:text-gray-400">{i + 1}</td>
                        <td className="px-4 py-2.5 whitespace-nowrap">
                          {r.number && (open ? (
                            <button onClick={open} className="text-gray-600 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100 underline-offset-2 hover:underline transition-colors">#{r.number}</button>
                          ) : <span className="text-gray-600 dark:text-gray-400">#{r.number}</span>)}
                        </td>
                        <td className="px-4 py-2.5 whitespace-nowrap text-gray-900 dark:text-gray-100">{formatDate(dayOf(r.at))} {timeOf(r.at)}</td>
                        <td className="px-4 py-2.5 whitespace-nowrap text-gray-900 dark:text-gray-100">
                          {t(KIND_KEY[r.kind])}
                          {r.cancelled && <span className="ml-2 inline-block rounded-full bg-gray-100 dark:bg-gray-800 px-2 py-0.5 text-xs text-gray-500 dark:text-gray-400 no-underline">{t('customerAkt.cancelled')}</span>}
                        </td>
                        <td className="px-4 py-2.5 text-right tabular-nums whitespace-nowrap text-gray-900 dark:text-gray-100">{r.debit ? money(r.debit) : ''}</td>
                        <td className="px-4 py-2.5 text-right tabular-nums whitespace-nowrap text-gray-900 dark:text-gray-100">{r.credit ? money(r.credit) : ''}</td>
                        <td className={cn('px-4 py-2.5 text-right tabular-nums whitespace-nowrap font-semibold', balanceCls(r.balance))}>{r.cancelled ? '' : money(r.balance)}</td>
                        <td className="px-4 py-2.5 text-gray-600 dark:text-gray-400">{r.note}</td>
                      </tr>
                    )
                  })}
                </tbody>
                <tfoot>
                  <tr className="bg-gray-50 dark:bg-gray-800/50 font-semibold text-gray-900 dark:text-gray-100">
                    <td className="px-4 py-3" colSpan={4}>{t('customerAkt.total')}</td>
                    <td className="px-4 py-3 text-right tabular-nums whitespace-nowrap">{money(periodDebit)}</td>
                    <td className="px-4 py-3 text-right tabular-nums whitespace-nowrap">{money(periodCredit)}</td>
                    <td className={cn('px-4 py-3 text-right tabular-nums whitespace-nowrap', balanceCls(period.end))}>{money(period.end)}</td>
                    <td />
                  </tr>
                </tfoot>
              </table>
            </div>
          )}
        </div>
      </div>

      <SaleDetailDialog transactionId={openSale} onClose={() => setOpenSale(null)} />
      <PaymentDetailDialog
        payment={openPayment}
        onClose={() => setOpenPayment(null)}
        onOpenSale={txId => { setOpenPayment(null); setOpenSale(txId) }}
        canCancel={false}
        onCancel={() => {}}
        cancelBusy={false}
      />
      <ReturnDetailDialog returnId={openReturn} onClose={() => setOpenReturn(null)} onOpenSale={txId => { setOpenReturn(null); setOpenSale(txId) }} />
    </div>
  )
}
