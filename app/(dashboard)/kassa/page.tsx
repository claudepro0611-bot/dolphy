'use client'

// Retail Kassa: the money ledger of the shop (retail_cash_moves /
// retail_cash_balance, migration 20261117000002_retail_cash_ledger.sql).
// Nothing is posted here: every row comes from an existing document (paid
// part of a sale, nasiya repayment, supplier payment, expense, cash refund),
// so the balance always equals the sum of those documents.

import { useCallback, useEffect, useMemo, useState } from 'react'
import { ArrowDownCircle, ArrowUpCircle, Loader2, Scale, Wallet, type LucideIcon } from 'lucide-react'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createClient } from '@/lib/supabase/client'
import { fetchAllRows } from '@/lib/supabase/helpers'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { useCurrency } from '@/lib/currency/CurrencyContext'
import { useActiveBranchId } from '@/lib/session/useBranch'
import { toast } from '@/lib/toast'
import { cn } from '@/lib/utils'
import { Pagination } from '@/components/ui/Pagination'
import { BranchScopeLabel } from '@/components/reports/BranchScopeLabel'
import { ReportPeriodFilterBar } from '@/components/reports/ReportPeriodFilterBar'
import { periodRange, type Period } from '@/lib/reports/period'
import type { TranslationKey } from '@/lib/i18n/translations'

type Method = 'cash' | 'card' | 'transfer'
type Kind = 'sale' | 'customer_payment' | 'supplier_payment' | 'expense' | 'refund'
const METHODS: Method[] = ['cash', 'card', 'transfer']
// Table rows per page; totals/running balance still use every row.
const ROWS_PER_PAGE = 100

interface MoveRow {
  day: string
  at: string
  kind: Kind
  method: Method
  amount: number
  doc_no: number | null
  counterparty: string | null
  note: string | null
  ref_id: string
}

const KIND_KEY: Record<Kind, TranslationKey> = {
  sale: 'kassa.kinds.sale',
  customer_payment: 'kassa.kinds.customer_payment',
  supplier_payment: 'kassa.kinds.supplier_payment',
  expense: 'kassa.kinds.expense',
  refund: 'kassa.kinds.refund',
}
const METHOD_KEY: Record<Method, TranslationKey> = {
  cash: 'kassa.methods.cash',
  card: 'kassa.methods.card',
  transfer: 'kassa.methods.transfer',
}

function fmtDay(d: string) {
  const [y, m, day] = d.split('-')
  return `${day}.${m}.${y}`
}

function KpiCard({ title, value, icon: Icon, tone }: { title: string; value: string; icon: LucideIcon; tone?: 'pos' | 'neg' }) {
  return (
    <div className="rounded-xl bg-white dark:bg-gray-900 border border-gray-100 dark:border-gray-800 shadow-sm p-4">
      <div className="mb-3 flex h-8 w-8 items-center justify-center rounded-lg bg-gray-50 dark:bg-gray-800">
        <Icon className="h-3.5 w-3.5 text-gray-400 dark:text-gray-500" />
      </div>
      <p className="mb-1.5 text-xs text-gray-500 dark:text-gray-400">{title}</p>
      <p className={cn(
        'text-base sm:text-lg font-semibold tabular-nums [overflow-wrap:anywhere] leading-tight',
        tone === 'neg' ? 'text-red-600 dark:text-red-400' : tone === 'pos' ? 'text-emerald-600 dark:text-emerald-400' : 'text-gray-900 dark:text-gray-100',
      )}>{value}</p>
    </div>
  )
}

export default function KassaPage() {
  const { t } = useLanguage()
  const { formatPrice } = useCurrency()
  const branchId = useActiveBranchId()

  const [period, setPeriod] = useState<Period>('month')
  const [customFrom, setCustomFrom] = useState('')
  const [customTo, setCustomTo] = useState('')
  const [method, setMethod] = useState<Method | 'all'>('all')
  const [loading, setLoading] = useState(true)
  const [moves, setMoves] = useState<MoveRow[]>([])
  const [opening, setOpening] = useState<Record<Method, number>>({ cash: 0, card: 0, transfer: 0 })
  const [page, setPage] = useState(1)

  const [from, to] = useMemo(() => periodRange(period, customFrom, customTo), [period, customFrom, customTo])

  const load = useCallback(async () => {
    setLoading(true)
    // retail_cash_* are not in lib/database.types.ts yet: untyped client view.
    const supabase = createClient() as unknown as SupabaseClient
    const [bal, mv] = await Promise.all([
      supabase.rpc('retail_cash_balance', { p_before: from, p_branch_id: branchId }),
      fetchAllRows<MoveRow>((f, tt) => supabase
        .rpc('retail_cash_moves', { p_from: from, p_to: to, p_branch_id: branchId })
        // Explicit total order so 1000-row pages never overlap or skip.
        .order('day').order('at').order('ref_id').order('kind').order('method')
        .range(f, tt)),
    ])
    setLoading(false)
    if (bal.error || mv.error) { toast.error(t('kassa.loadError')); return }
    const ob: Record<Method, number> = { cash: 0, card: 0, transfer: 0 }
    for (const r of (bal.data ?? []) as { method: Method; balance: number }[]) ob[r.method] = Number(r.balance)
    setOpening(ob)
    setMoves(mv.data.map(r => ({ ...r, amount: Number(r.amount) })))
  }, [from, to, branchId, t])

  useEffect(() => { load() }, [load])

  const shown = useMemo(() => (method === 'all' ? moves : moves.filter(m => m.method === method)), [moves, method])
  const openingShown = method === 'all' ? opening.cash + opening.card + opening.transfer : opening[method]
  const inflow = shown.reduce((s, m) => s + (m.amount > 0 ? m.amount : 0), 0)
  const outflow = shown.reduce((s, m) => s + (m.amount < 0 ? -m.amount : 0), 0)
  const closingShown = openingShown + inflow - outflow

  const closingBy = useMemo(() => {
    const c: Record<Method, number> = { ...opening }
    for (const m of moves) c[m.method] += m.amount
    return c
  }, [moves, opening])

  // Running balance in display order (oldest first, as returned).
  const rows = useMemo(() => {
    const out: (MoveRow & { balance: number })[] = []
    shown.reduce((bal, m) => { const next = bal + m.amount; out.push({ ...m, balance: next }); return next }, openingShown)
    return out
  }, [shown, openingShown])

  // Back to the first page whenever the row set changes (period, branch,
  // method) - adjusted during render, not in an effect.
  const [pageOf, setPageOf] = useState(shown)
  if (pageOf !== shown) { setPageOf(shown); setPage(1) }
  const totalPages = Math.ceil(rows.length / ROWS_PER_PAGE)
  const pageRows = useMemo(() => rows.slice((page - 1) * ROWS_PER_PAGE, page * ROWS_PER_PAGE), [rows, page])

  const pill = (active: boolean) => cn(
    'rounded-lg px-3 py-1.5 text-sm transition-colors',
    active
      ? 'bg-blue-600 dark:bg-blue-500 shadow-sm border border-blue-600 dark:border-blue-500 text-white dark:text-white'
      : 'border border-transparent text-gray-500 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100',
  )
  const th = 'px-3 py-2 text-left text-sm font-medium text-gray-500 dark:text-gray-400 border-b border-gray-100 dark:border-gray-800 whitespace-nowrap'
  const td = 'px-3 py-2 text-sm text-gray-700 dark:text-gray-300 border-b border-gray-50 dark:border-gray-800/60'

  return (
    <div className="space-y-6">
      <div>
        <h1 className="sr-only">{t('kassa.title')}</h1>
        <BranchScopeLabel className="mt-1" />
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <ReportPeriodFilterBar
          period={period}
          onPeriodChange={setPeriod}
          customFrom={customFrom}
          onCustomFromChange={setCustomFrom}
          customTo={customTo}
          onCustomToChange={setCustomTo}
        />
        <div className="flex items-center gap-1 rounded-lg bg-gray-100 dark:bg-gray-800/60 p-1">
          <button type="button" className={pill(method === 'all')} onClick={() => setMethod('all')}>{t('kassa.methods.all')}</button>
          {METHODS.map(m => (
            <button key={m} type="button" className={pill(method === m)} onClick={() => setMethod(m)}>{t(METHOD_KEY[m])}</button>
          ))}
        </div>
      </div>

      <div className="grid grid-cols-2 gap-4 xl:grid-cols-4">
        <KpiCard title={t('kassa.kpi.opening')} value={formatPrice(openingShown)} icon={Wallet} tone={openingShown < 0 ? 'neg' : undefined} />
        <KpiCard title={t('kassa.kpi.inflow')} value={formatPrice(inflow)} icon={ArrowDownCircle} />
        <KpiCard title={t('kassa.kpi.outflow')} value={formatPrice(outflow)} icon={ArrowUpCircle} />
        <KpiCard title={t('kassa.kpi.closing')} value={formatPrice(closingShown)} icon={Scale} tone={closingShown < 0 ? 'neg' : undefined} />
      </div>

      {method === 'all' && (
        <div className="flex flex-wrap gap-2">
          {METHODS.map(m => (
            <span key={m} className="rounded-lg border border-gray-100 dark:border-gray-800 bg-white dark:bg-gray-900 px-3 py-1.5 text-sm text-gray-500 dark:text-gray-400">
              {t(METHOD_KEY[m])}:{' '}
              <span className={cn('font-medium tabular-nums', closingBy[m] < 0 ? 'text-red-600 dark:text-red-400' : 'text-gray-900 dark:text-gray-100')}>
                {formatPrice(closingBy[m])}
              </span>
            </span>
          ))}
        </div>
      )}

      <div className="overflow-hidden rounded-xl border border-gray-100 dark:border-gray-800 bg-white dark:bg-gray-900 shadow-sm">
        {loading ? (
          <div className="flex items-center justify-center py-16 text-gray-400"><Loader2 className="h-5 w-5 animate-spin" /></div>
        ) : rows.length === 0 ? (
          <p className="py-16 text-center text-sm text-gray-500 dark:text-gray-400">{t('kassa.empty')}</p>
        ) : (
          <>
          <div className="overflow-x-auto">
            <table className="w-full">
              <thead>
                <tr>
                  <th className={th}>{t('kassa.table.date')}</th>
                  <th className={th}>{t('kassa.table.type')}</th>
                  <th className={th}>{t('kassa.table.counterparty')}</th>
                  <th className={th}>{t('kassa.table.method')}</th>
                  <th className={cn(th, 'text-right')}>{t('kassa.table.amount')}</th>
                  <th className={cn(th, 'text-right')}>{t('kassa.table.balance')}</th>
                  <th className={th}>{t('kassa.table.note')}</th>
                </tr>
              </thead>
              <tbody>
                {pageRows.map(r => (
                  <tr key={`${r.kind}:${r.ref_id}:${r.method}`} className="hover:bg-gray-50 dark:hover:bg-gray-800/40 transition-colors">
                    <td className={cn(td, 'whitespace-nowrap tabular-nums')}>{fmtDay(r.day)}</td>
                    <td className={cn(td, 'whitespace-nowrap')}>
                      {/* Money at a sale is a payment (Dilbah model): the sale itself is the customer's, not the cash desk's. */}
                      {r.kind === 'sale'
                        ? <>{t('kassa.kinds.customer_payment')}{r.doc_no ? <span className="text-gray-400 dark:text-gray-500"> · {t('kassa.saleRef')} #{r.doc_no}</span> : null}</>
                        : <>{t(KIND_KEY[r.kind])}{r.doc_no ? <span className="text-gray-400 dark:text-gray-500"> #{r.doc_no}</span> : null}</>}
                    </td>
                    <td className={td}>{r.counterparty ?? (r.kind === 'sale' ? t('kassa.walkIn') : '—')}</td>
                    <td className={cn(td, 'whitespace-nowrap')}>{t(METHOD_KEY[r.method])}</td>
                    <td className={cn(td, 'text-right tabular-nums whitespace-nowrap font-medium', r.amount < 0 ? 'text-red-600 dark:text-red-400' : 'text-emerald-600 dark:text-emerald-400')}>
                      {r.amount > 0 ? '+' : ''}{formatPrice(r.amount)}
                    </td>
                    <td className={cn(td, 'text-right tabular-nums whitespace-nowrap', r.balance < 0 && 'text-red-600 dark:text-red-400')}>{formatPrice(r.balance)}</td>
                    <td className={cn(td, 'max-w-[18rem] truncate text-gray-500 dark:text-gray-400')} title={r.note ?? ''}>{r.note ?? ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
            {totalPages > 1 && (
              <div className="px-6 py-4">
                <Pagination
                  currentPage={page}
                  totalPages={totalPages}
                  totalItems={rows.length}
                  itemsPerPage={ROWS_PER_PAGE}
                  onPageChange={setPage}
                />
              </div>
            )}
          </>
        )}
      </div>

      {branchId && <p className="text-xs text-gray-400 dark:text-gray-500">{t('kassa.supplierNote')}</p>}
    </div>
  )
}
