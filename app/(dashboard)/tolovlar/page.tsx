'use client'

import { useEffect, useMemo, useState } from 'react'
import { readPageCache, writePageCache } from '@/lib/pageCache'
import { Download, Wallet } from 'lucide-react'
import { createClient } from '@/lib/supabase/client'
import { fetchAllRows } from '@/lib/supabase/helpers'
import { DateRangeFilter, type DateRangeValue } from '@/components/ui/date-range-filter'
import { DataTable, FilterSearchInput, RowActionButton, filterControlCls, toolbarExportCls, type DataTableColumn, type DataTableFilter } from '@/components/ui/data-table'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { useCurrency } from '@/lib/currency/CurrencyContext'
import { formatDateTime } from '@/lib/utils/formatters'
import { businessDay, inDayRange, localYmd } from '@/lib/utils/date'
import { cn } from '@/lib/utils'
import { SaleDetailDialog, receiptNo } from '@/components/sales/SaleDetailDialog'
import { PaymentDetailDialog, PaymentStatusPill, type PaymentDetail } from '@/components/sales/PaymentDetailDialog'
import { eqBranch, useWarehouseScope } from '@/lib/branchStock'
import { methodOf, selectPaymentsView, withStatusFallback, type RetailPaymentRow } from '@/lib/customer-payment'
import { CustomerPaymentButton, useCancelRetailPayment } from '@/components/customers/CustomerPaymentDialog'
import { EditPaymentDialog, type EditablePayment } from '@/components/customers/EditPaymentDialog'
import { useRouter } from 'next/navigation'
import { useDeleteRetailDoc } from '@/lib/retailDocActions'

const PAYMENT_METHODS = ['Naqd', 'Karta', 'Click', 'Payme']

type StatusFilter = 'all' | 'posted' | 'cancelled'

/** One list row = the detail dialog's data (PaymentDetail) + list-only fields. */
interface PaymentRow extends PaymentDetail {
  id: string
  /** Business day (Asia/Tashkent) the row belongs to: the sale's document date, else the moment's day. */
  day?: string
  /** List '#': sale receipt number for sales / refunds, payment number for customer payments. */
  receipt: string
}

// Stored labels of the cash / card / transfer methods (same as the manual sale).
const METHOD_LABEL = { cash: 'Naqd', card: 'Karta', transfer: "O'tkazma" } as const

interface TxnRow { id: string; number?: number | null; customer_name: string | null; total_amount: number; created_at: string; date?: string | null; entered_at?: string | null; note?: string | null; payment_method: string | null; cashier_name: string | null; status: string; branch_id?: string | null; payment_breakdown?: Record<string, number | string> | null }
interface ReturnRow { id: string; number?: number | null; created_at: string; entered_at?: string | null; note?: string | null; created_by: string | null; branch_id?: string | null; refund_method?: string | null; transactions: { id: string; number?: number | null; customer_name: string | null; payment_method: string | null } | null; return_items: { refund_amount: number }[]; nasiya_transactions?: { amount: number; type: string; status?: string | null }[] | null }
interface NasiyaRow { id: string; amount: number; created_at: string; note: string | null; related_transaction_id: string | null; branch_id?: string | null; status?: string | null; payment_method?: string | null; cancel_note?: string | null; cancelled_at?: string | null; customers: { full_name: string | null } | null }
/** retail_customer_payments_v columns read here (number is the integer payment number after 20261114000001). */
type ViewRow = Omit<RetailPaymentRow, 'number'> & { number: number | string | null; entered_at: string | null }

function csvCell(value: string): string {
  return `"${value.replace(/"/g, '""')}"`
}

export default function TolovlarPage() {
  const { t } = useLanguage()
  const { formatPrice } = useCurrency()
  const [loading, setLoading] = useState(true)
  const [rows, setRows] = useState<PaymentRow[]>([])
  const [range, setRange] = useState<DateRangeValue | null>(() => {
    const today = localYmd()
    return { from: today, to: today }
  })
  const [methodFilter, setMethodFilter] = useState('all')
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')
  const [search, setSearch] = useState('')
  const [openTx, setOpenTx] = useState<string | null>(null)
  const [openId, setOpenId] = useState<string | null>(null)
  const [reloadKey, setReloadKey] = useState(0)
  const reload = () => setReloadKey(k => k + 1)
  const { canCancel, cancel, busyId } = useCancelRetailPayment(reload)
  const [editPayment, setEditPayment] = useState<EditablePayment | null>(null)
  // Sale / refund rows: money taken or paid back inside a sale / return document,
  // so they are edited or deleted through that document.
  const router = useRouter()
  const saleDelete = useDeleteRetailDoc('sale', reload)
  const returnDelete = useDeleteRetailDoc('return', reload)
  const rangeFrom = range?.from ?? null
  const rangeTo = range?.to ?? null
  // Header branch filter; multi-branch owner/admin on "All" get a Branch column.
  const { showBranch: showBranchCol, branchName, activeBranchId } = useWarehouseScope()

  useEffect(() => {
    let active = true
    ;(async () => {
      const cacheKey = `tolovlar|${rangeFrom}|${rangeTo}|${activeBranchId ?? ''}`
      // Rows per period + branch: shown at once on return, refreshed in the background.
      const cached = readPageCache<PaymentRow[]>(cacheKey)
      if (cached) { setRows(cached); setLoading(false) } else setLoading(true)
      const supabase = createClient()
      // Date range goes into the queries: only the selected days are downloaded.
      const period = rangeFrom && rangeTo ? { from: rangeFrom, to: rangeTo } : null
      const [txns, returns, nasiya, usersRes] = await Promise.all([
        fetchAllRows<TxnRow>((from, to) =>
          // Same basis as Kassa: the sale's document date (a back-dated POS sale
          // belongs to its date), every sale incl. fully returned ones (their
          // refund is a separate row).
          eqBranch((() => {
            let qq = supabase.from('transactions')
              .select('id, number, customer_name, total_amount, created_at, date, entered_at, note, payment_method, cashier_name, status, branch_id, payment_breakdown')
              .in('status', ['completed', 'cancelled'])
            if (period) qq = qq.gte('date', period.from).lte('date', period.to)
            return qq
          })(), activeBranchId)
            .order('id').range(from, to) as unknown as PromiseLike<{ data: TxnRow[] | null; error: unknown }>),
        fetchAllRows<ReturnRow>((from, to) =>
          eqBranch(inDayRange(supabase.from('returns')
            .select('id, number, created_at, entered_at, note, created_by, branch_id, refund_method, transactions(id, number, customer_name, payment_method), return_items(refund_amount), nasiya_transactions(amount, type, status)'), 'created_at', period), activeBranchId)
            .order('id').range(from, to) as unknown as PromiseLike<{ data: ReturnRow[] | null; error: unknown }>),
        // Debt repayments: retail_customer_payments_v (method, status, payment
        // moment) once migration 20261113000002 is applied, else nasiya_transactions.
        fetchAllRows<ViewRow>((from, to) =>
          eqBranch(inDayRange(selectPaymentsView<ViewRow>(supabase, 'id, number, amount, paid_at, entered_at, note, branch_id, customer_name, payment_method, status, created_by_name, cancelled_at, cancelled_by_name, cancel_note'), 'paid_at', period), activeBranchId)
            .order('id').range(from, to) as unknown as PromiseLike<{ data: ViewRow[] | null; error: unknown }>)
          .then(async view => {
            if (!view.error) return { view: view.data, legacy: [] as NasiyaRow[] }
            const legacy = await withStatusFallback<NasiyaRow>(withStatus => fetchAllRows<NasiyaRow>((from, to) =>
              eqBranch(inDayRange(supabase.from('nasiya_transactions')
                .select(withStatus
                  ? 'id, amount, created_at, note, related_transaction_id, branch_id, status, payment_method, cancel_note, cancelled_at, customers(full_name)'
                  : 'id, amount, created_at, note, related_transaction_id, branch_id, customers(full_name)')
                .eq('type', 'repaid'), 'created_at', period), activeBranchId)
                .order('id').range(from, to) as unknown as PromiseLike<{ data: NasiyaRow[] | null; error: unknown }>))
            return { view: null as ViewRow[] | null, legacy: legacy.data }
          }),
        supabase.from('users').select('id, full_name'),
      ])
      if (!active) return
      const userName = new Map((usersRes.data ?? []).map(u => [u.id as string, (u.full_name as string | null) ?? '']))
      const saleNo = (id: string, number: number | null | undefined) => (number ? `#${number}` : receiptNo(id))
      const base = { note: '', enteredAt: null, cancelled: false, cancelledAt: null, cancelledBy: '', cancelNote: '', paymentId: null }
      const list: PaymentRow[] = []
      for (const tx of txns.data) {
        // Only money actually taken at the sale: the nasiya (debt) part is not
        // a payment — it shows in the sale and in the customer's debt.
        const bd = tx.payment_breakdown
        const paid = bd
          ? ['cash', 'card', 'click', 'payme', 'transfer'].reduce((sum, k) => sum + (Number(bd[k]) || 0), 0)
          : tx.payment_method === 'Nasiya' ? 0 : Number(tx.total_amount)
        if (paid <= 0) continue
        const no = saleNo(tx.id, tx.number)
        list.push({
          ...base,
          id: `s-${tx.id}`, kind: 'sale', at: tx.created_at, day: tx.date ?? businessDay(tx.created_at), number: no, receipt: no, saleNo: no,
          customer: tx.customer_name ?? '—', method: tx.payment_method ?? '—', amount: Math.round(paid * 100) / 100,
          createdBy: tx.cashier_name ?? '—', branch: branchName(tx.branch_id) || '—',
          note: tx.note ?? '', enteredAt: tx.entered_at ?? null, txId: tx.id,
        })
      }
      for (const r of returns.data) {
        if (r.refund_method === 'credit') continue
        // Only money paid back: the part written off the buyer's debt is not cash.
        const toDebt = (r.nasiya_transactions ?? [])
          .filter(n => n.type === 'repaid' && (n.status ?? 'posted') === 'posted')
          .reduce((s, n) => s + Number(n.amount), 0)
        const refund = Math.round((r.return_items.reduce((s, i) => s + Number(i.refund_amount), 0) - toDebt) * 100) / 100
        if (refund <= 0) continue
        const no = r.transactions ? saleNo(r.transactions.id, r.transactions.number) : null
        list.push({
          ...base,
          id: `r-${r.id}`, kind: 'refund', at: r.created_at,
          number: r.number ? `#${r.number}` : '—', receipt: no ?? '—', saleNo: no,
          customer: r.transactions?.customer_name ?? '—', method: r.transactions?.payment_method ?? '—',
          amount: -refund, createdBy: (r.created_by && userName.get(r.created_by)) || '—',
          branch: branchName(r.branch_id) || '—',
          note: r.note ?? '', enteredAt: r.entered_at ?? null, txId: r.transactions?.id ?? null,
        })
      }
      const debtRow = (p: { id: string; number: number | string | null | undefined; amount: number; at: string; enteredAt: string | null | undefined; customer: string; note: string | null; related: string | null; branchId: string | null | undefined; method: string | null | undefined; status: string | null | undefined; cashier: string | null | undefined; cancelledAt: string | null | undefined; cancelledBy: string | null | undefined; cancelNote: string | null | undefined }): PaymentRow => {
        const m = methodOf(p.method)
        const no = p.number !== null && p.number !== undefined && p.number !== '' ? `#${p.number}` : '—'
        return {
          id: `n-${p.id}`, kind: 'debt', at: p.at, number: no, receipt: no,
          customer: p.customer, method: m ? METHOD_LABEL[m] : '—', amount: Number(p.amount), createdBy: p.cashier || '—',
          branch: branchName(p.branchId) || '—', note: p.note ?? '', enteredAt: p.enteredAt ?? null,
          paymentId: p.id, cancelled: p.status === 'cancelled',
          cancelledAt: p.cancelledAt ?? null, cancelledBy: p.cancelledBy ?? '', cancelNote: p.cancelNote ?? '',
          txId: p.related, saleNo: p.related ? receiptNo(p.related) : null,
        }
      }
      if (nasiya.view) {
        for (const v of nasiya.view) list.push(debtRow({ id: v.id, number: v.number, amount: v.amount, at: v.paid_at, enteredAt: v.entered_at, customer: v.customer_name ?? '—', note: v.note, related: null, branchId: v.branch_id, method: v.payment_method, status: v.status, cashier: v.created_by_name, cancelledAt: v.cancelled_at, cancelledBy: v.cancelled_by_name, cancelNote: v.cancel_note }))
      } else {
        for (const n of nasiya.legacy) list.push(debtRow({ id: n.id, number: null, amount: n.amount, at: n.created_at, enteredAt: null, customer: n.customers?.full_name ?? '—', note: n.note, related: n.related_transaction_id, branchId: n.branch_id, method: n.payment_method, status: n.status, cashier: null, cancelledAt: n.cancelled_at, cancelledBy: null, cancelNote: n.cancel_note }))
      }
      list.sort((a, b) => b.at.localeCompare(a.at))
      setRows(list)
      writePageCache(cacheKey, list)
      setLoading(false)
    })()
    return () => { active = false }
  }, [activeBranchId, branchName, reloadKey, rangeFrom, rangeTo])

  const filtered = useMemo(() => {
    let list = rows
    if (range) {
      list = list.filter(r => {
        const day = r.day ?? businessDay(r.at)
        return day >= range.from && day <= range.to
      })
    }
    if (methodFilter !== 'all') list = list.filter(r => r.method === methodFilter)
    if (statusFilter !== 'all') list = list.filter(r => r.cancelled === (statusFilter === 'cancelled'))
    if (search.trim()) {
      const q = search.trim().toLowerCase()
      list = list.filter(r => r.customer.toLowerCase().includes(q) || r.receipt.toLowerCase().includes(q) || r.number.toLowerCase().includes(q) || r.createdBy.toLowerCase().includes(q))
    }
    return list
  }, [rows, range, methodFilter, statusFilter, search])
  const openPayment = useMemo(() => rows.find(r => r.id === openId) ?? null, [rows, openId])
  const statusText = (r: PaymentRow) => t(r.cancelled ? 'paymentsPage.statusLabel.cancelled' : r.kind === 'refund' ? 'settings.shop.tile.refunded' : 'paymentsPage.statusLabel.posted')


  function exportCSV() {
    const headers = [t('paymentsPage.date'), t('paymentsPage.receipt'), t('paymentsPage.customer'), t('paymentsPage.amount'), t('paymentsPage.method'), t('paymentsPage.statusLabel.title'), ...(showBranchCol ? [t('branches.branchLabel')] : [])]
    const data = filtered.map(r => [formatDateTime(r.at), r.receipt, r.customer, String(r.amount), r.method, statusText(r), ...(showBranchCol ? [r.branch] : [])])
    const csv = [headers, ...data].map(r => r.map(csvCell).join(',')).join('\n')
    const blob = new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8;' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `tolovlar_${localYmd()}.csv`
    a.click()
    URL.revokeObjectURL(url)
  }

  const sumAmount = (list: PaymentRow[]) => {
    const v = list.reduce((s, r) => s + (r.cancelled ? 0 : r.amount), 0)
    return <span className={v < 0 ? 'text-red-600 dark:text-red-400' : undefined}>{v < 0 ? `−${formatPrice(-v)}` : formatPrice(v)}</span>
  }
  const amountText = (r: PaymentRow) => (r.amount < 0 ? `−${formatPrice(-r.amount)}` : formatPrice(r.amount))

  const columns: DataTableColumn<PaymentRow>[] = [
    { id: 'date', label: t('paymentsPage.date'), render: r => formatDateTime(r.at), sortValue: r => r.at, className: 'tabular-nums' },
    { id: 'receipt', label: t('paymentsPage.receipt'), render: r => (r.kind === 'debt' ? `${t('settings.shop.tile.paymentNo')} ${r.receipt}` : r.receipt), sortValue: r => r.receipt, className: 'font-mono text-[12.5px]' },
    { id: 'customer', label: t('paymentsPage.customer'), render: r => r.customer, sortValue: r => r.customer, maxWidth: 220, className: 'text-gray-900 dark:text-gray-100' },
    {
      id: 'amount', label: t('paymentsPage.amount'), align: 'right', sortValue: r => r.amount, sum: sumAmount, title: amountText,
      render: r => (
        <span className={cn('tabular-nums font-medium', r.cancelled ? 'text-gray-400 dark:text-gray-500 line-through' : r.amount < 0 ? 'text-red-600 dark:text-red-400' : 'text-gray-900 dark:text-gray-100')}>
          {amountText(r)}
        </span>
      ),
    },
    { id: 'method', label: t('paymentsPage.method'), render: r => r.method, sortValue: r => r.method },
    { id: 'status', label: t('paymentsPage.statusLabel.title'), render: r => <PaymentStatusPill cancelled={r.cancelled} refund={r.kind === 'refund'} />, title: statusText, sortValue: statusText },
    ...(showBranchCol ? [{ id: 'branch', label: t('branches.branchLabel'), render: (r: PaymentRow) => r.branch, sortValue: (r: PaymentRow) => r.branch }] : []),
  ]

  const filters: DataTableFilter[] = [
    { id: 'date', label: t('paymentsPage.date'), render: () => <DateRangeFilter value={range} onChange={setRange} className="w-full" /> },
    {
      id: 'method', label: t('paymentsPage.method'), render: () => (
        <select value={methodFilter} onChange={e => setMethodFilter(e.target.value)} className={filterControlCls}>
          <option value="all">{t('paymentsPage.allMethods')}</option>
          {PAYMENT_METHODS.map(m => <option key={m} value={m}>{m}</option>)}
        </select>
      ),
    },
    {
      id: 'status', label: t('paymentsPage.statusLabel.title'), render: () => (
        <select value={statusFilter} onChange={e => setStatusFilter(e.target.value as StatusFilter)} className={filterControlCls}>
          <option value="all">{t('paymentsPage.statusLabel.all')}</option>
          <option value="posted">{t('paymentsPage.statusLabel.posted')}</option>
          <option value="cancelled">{t('paymentsPage.statusLabel.cancelled')}</option>
        </select>
      ),
    },
    { id: 'search', label: t('dataTable.search'), wide: true, render: () => <FilterSearchInput value={search} onChange={setSearch} placeholder={t('paymentsPage.search')} /> },
  ]

  return (
    <div className="space-y-5">
      <h1 className="sr-only">{t('paymentsPage.title')}</h1>

      <DataTable
        tableId="payments"
        rows={filtered}
        columns={columns}
        getRowId={r => r.id}
        loading={loading}
        emptyIcon={Wallet}
        emptyText={t('paymentsPage.empty')}
        onRowClick={r => setOpenId(r.id)}
        selectable
        totals
        resetKey={`${range?.from}|${range?.to}|${methodFilter}|${statusFilter}|${search}|${activeBranchId ?? ''}`}
        actions={canCancel ? r => {
          if (r.kind === 'debt') {
            return r.paymentId && !r.cancelled ? (
              <div className="flex items-center gap-0.5">
                <RowActionButton kind="edit" label={t('docEdit.edit')} onClick={() => setEditPayment({
                  id: r.paymentId!, amount: r.amount, at: r.at, note: r.note,
                  method: r.method === 'Karta' ? 'card' : r.method === "O'tkazma" ? 'transfer' : 'cash',
                })} />
                <RowActionButton kind="delete" label={t('custPay.cancel')} disabled={busyId === r.paymentId} onClick={() => { void cancel(r.paymentId!) }} />
              </div>
            ) : null
          }
          if (r.kind === 'sale' && r.txId) {
            const txId = r.txId
            return (
              <div className="flex items-center gap-0.5">
                <RowActionButton kind="edit" label={t('docEdit.editSale')} onClick={() => router.push(`/sotuvlar/yangi?edit=${txId}`)} />
                <RowActionButton kind="delete" label={t('docEdit.delete')} disabled={saleDelete.busyId === txId} onClick={() => { void saleDelete.remove(txId) }} />
              </div>
            )
          }
          if (r.kind === 'refund') {
            const returnId = r.id.slice(2)
            return (
              <div className="flex items-center gap-0.5">
                {!r.txId && <RowActionButton kind="edit" label={t('docEdit.editReturn')} onClick={() => router.push(`/qaytarishlar/yangi?edit=${returnId}`)} />}
                <RowActionButton kind="delete" label={t('docEdit.delete')} disabled={returnDelete.busyId === returnId} onClick={() => { void returnDelete.remove(returnId) }} />
              </div>
            )
          }
          return null
        } : undefined}
        toolbarLeft={<>
          <CustomerPaymentButton onSaved={reload} />
          <button onClick={exportCSV} disabled={filtered.length === 0} className={toolbarExportCls}>
            <Download className="h-4 w-4" /> {t('paymentsPage.export')}
          </button>
        </>}
        filters={filters}
        onResetFilters={() => { setRange(null); setMethodFilter('all'); setStatusFilter('all'); setSearch('') }}
        filtersActive={!!range || methodFilter !== 'all' || statusFilter !== 'all' || !!search}
      />

      <PaymentDetailDialog
        payment={openPayment}
        onClose={() => setOpenId(null)}
        onOpenSale={id => { setOpenId(null); setOpenTx(id) }}
        canCancel={canCancel}
        onCancel={id => { void cancel(id) }}
        cancelBusy={busyId !== null}
      />
      <SaleDetailDialog transactionId={openTx} onClose={() => setOpenTx(null)} />
      <EditPaymentDialog payment={editPayment} onClose={() => setEditPayment(null)} onSaved={reload} />
    </div>
  )
}
