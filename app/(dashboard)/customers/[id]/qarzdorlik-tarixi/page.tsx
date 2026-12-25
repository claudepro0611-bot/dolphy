'use client'


import { CurrencyAmountField, emptyCurrencyAmount, fxNote, toBase, type CurrencyAmount } from '@/components/ui/CurrencyAmountField'
import { useState, useEffect, useCallback } from 'react'
import { useParams } from 'next/navigation'
import Link from 'next/link'
import { ArrowLeft, Loader2, Wallet } from 'lucide-react'
import { toast } from '@/lib/toast'
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { createClient } from '@/lib/supabase/client'
import { fetchAllRows } from '@/lib/supabase/helpers'
import { formatDate } from '@/lib/utils/formatters'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { usePageCrumb } from '@/hooks/usePageCrumb'
import { useCurrency } from '@/lib/currency/CurrencyContext'
import { cn } from '@/lib/utils'
import { NasiyaDetailDialog, SaleDetailDialog, type NasiyaMove } from '@/components/sales/SaleDetailDialog'
import { useActiveBranchId, useBranchFilter } from '@/lib/session/useBranch'
import { readPageCache, writePageCache } from '@/lib/pageCache'
import { branchRpcErrorKey } from '@/components/customers/branchUi'
import {
  CancelledBadge, CustomerPaymentDialog, PaymentMethodLabel, useCanAcceptCustomerPayment, useCancelRetailPayment,
} from '@/components/customers/CustomerPaymentDialog'

const KARTA_KPI_CARD_CLS = 'rounded-xl bg-white dark:bg-gray-900 border border-gray-100 dark:border-gray-800 shadow-sm p-4'

interface CustomerHeader {
  id: string
  fullName: string
}

interface NasiyaTxnRow {
  id: string
  created_at: string
  type: 'given' | 'repaid'
  amount: number
  note: string | null
  related_transaction_id?: string | null
  /** Migration 20261113000002 (absent before it: every row is posted, no method). */
  status?: string | null
  payment_method?: string | null
  cancel_note?: string | null
}

export default function QarzdorlikTarixiPage() {
  const { id: customerId } = useParams<{ id: string }>()
  const { t } = useLanguage()
  const { formatPrice } = useCurrency()
  const applyBranch = useBranchFilter()
  const activeBranchId = useActiveBranchId()

  const [loading, setLoading] = useState(true)
  const [customer, setCustomer] = useState<CustomerHeader | null>(null)
  usePageCrumb(customer?.fullName)
  const [nasiyaBalance, setNasiyaBalance] = useState(0)
  const [nasiyaHistory, setNasiyaHistory] = useState<NasiyaTxnRow[]>([])
  const [openMove, setOpenMove] = useState<NasiyaMove | null>(null)
  const [openTx, setOpenTx] = useState<string | null>(null)

  const [giveNasiyaOpen, setGiveNasiyaOpen] = useState(false)
  const [give, setGive] = useState<CurrencyAmount>(emptyCurrencyAmount)
  const [giveNote, setGiveNote] = useState('')
  const [giving, setGiving] = useState(false)

  const [repayNasiyaOpen, setRepayNasiyaOpen] = useState(false)
  const canPay = useCanAcceptCustomerPayment()

  const reloadNasiya = useCallback(async (id: string) => {
    const supabase = createClient()
    const [{ data: balanceData, error: balanceError }, { data: rows, error: rowsError }] = await Promise.all([
      supabase.rpc('get_customer_nasiya_balance', { p_customer_id: id }),
      fetchAllRows((from, to) => applyBranch(supabase.from('nasiya_transactions').select('*').eq('customer_id', id)).order('created_at', { ascending: false }).order('id').range(from, to)),
    ])
    const balance = Number(balanceData ?? 0)
    const history = rows as NasiyaTxnRow[]
    setNasiyaBalance(balance)
    setNasiyaHistory(history)
    if (!balanceError && !rowsError) {
      writePageCache(`customers/[id]/qarzdorlik-tarixi|nasiya|${id}|${activeBranchId ?? ''}`, { balance, history })
    }
  }, [applyBranch, activeBranchId])
  const { canCancel, cancel: cancelPayment, busyId } = useCancelRetailPayment(() => { if (customer) void reloadNasiya(customer.id) })

  useEffect(() => {
    let cancelled = false

    async function load() {
      // Header + debt history per customer + branch: shown at once on return, refreshed below.
      const cachedHeader = readPageCache<CustomerHeader>(`customers/[id]/qarzdorlik-tarixi|customer|${customerId}`)
      const cachedNasiya = readPageCache<{ balance: number; history: NasiyaTxnRow[] }>(
        `customers/[id]/qarzdorlik-tarixi|nasiya|${customerId}|${activeBranchId ?? ''}`,
      )
      if (cachedHeader && cachedNasiya) {
        setCustomer(cachedHeader)
        setNasiyaBalance(cachedNasiya.balance)
        setNasiyaHistory(cachedNasiya.history)
        setLoading(false)
      } else setLoading(true)
      const supabase = createClient()
      const { data, error } = await supabase
        .from('customers')
        .select('id, full_name')
        .eq('id', customerId)
        .single()

      if (cancelled) return

      if (error || !data) {
        setCustomer(null)
        setLoading(false)
        return
      }

      const header = { id: data.id, fullName: data.full_name }
      setCustomer(header)
      writePageCache(`customers/[id]/qarzdorlik-tarixi|customer|${customerId}`, header)
      await reloadNasiya(data.id)
      if (!cancelled) setLoading(false)
    }

    load()
    return () => { cancelled = true }
  }, [customerId, reloadNasiya, activeBranchId])

  async function submitGiveNasiya() {
    if (!customer) return
    const amt = toBase(give)
    if (!give.amount.trim() || Number.isNaN(amt) || amt <= 0) {
      toast.error(t(give.currency === 'USD' && give.amount.trim() ? 'currencyField.rateRequired' : 'customers.karta.requiredAmountError'))
      return
    }
    const fx = fxNote(give)
    setGiving(true)
    const supabase = createClient()
    const { error } = await supabase.rpc('give_nasiya', {
      p_customer_id: customer.id,
      p_amount: amt,
      p_related_transaction_id: null,
      p_note: [giveNote.trim(), fx].filter(Boolean).join(' · ') || null,
    })
    setGiving(false)

    if (error) {
      toast.error(t(branchRpcErrorKey(error.message) ?? 'common.error'))
      return
    }

    toast.success(t('customers.karta.giveSuccess'))
    setGiveNasiyaOpen(false)
    setGive(emptyCurrencyAmount)
    setGiveNote('')
    await reloadNasiya(customer.id)
  }

  return (
    <div className="space-y-6">
      <Link
        href="/customers"
        className="flex items-center gap-1.5 text-[13px] font-medium text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-200 transition-colors w-fit"
      >
        <ArrowLeft className="h-3.5 w-3.5" />
        {t('customers.karta.backToCustomer')}
      </Link>

      {loading ? (
        <p className="text-center text-sm text-gray-400 dark:text-gray-500 py-12">
          <Loader2 className="h-4 w-4 animate-spin inline-block mr-2" />
          {t('common.loading')}
        </p>
      ) : !customer ? (
        <p className="text-center text-sm text-gray-400 dark:text-gray-500 py-12">
          {t('customers.karta.customerNotFound')}
        </p>
      ) : (
        <>
          <div>
            <h1 className="text-xl font-semibold text-gray-900 dark:text-gray-100">{customer.fullName}</h1>
          </div>

          <div className={cn(KARTA_KPI_CARD_CLS, 'max-w-xs')}>
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-gray-50 dark:bg-gray-800 mb-3">
              <Wallet className="h-3.5 w-3.5 text-gray-400 dark:text-gray-500" />
            </div>
            <p className="text-xs text-gray-500 dark:text-gray-400 mb-1.5">{nasiyaBalance < 0 ? t('custPay.advance') : t('customers.karta.nasiyaBalance')}</p>
            <p className={cn(
              'text-base sm:text-lg font-semibold tabular-nums [overflow-wrap:anywhere] leading-tight',
              nasiyaBalance > 0 ? 'text-red-600 dark:text-red-400' : nasiyaBalance < 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-gray-900 dark:text-gray-100',
            )}>
              {formatPrice(Math.abs(nasiyaBalance))}
            </p>
          </div>

          <div className="flex items-center justify-end flex-wrap gap-2">
            <div className="flex gap-2">
              <button
                onClick={() => setGiveNasiyaOpen(true)}
                className="rounded-lg bg-blue-600 hover:bg-blue-700 text-white px-3 py-1.5 text-[13px] font-medium transition-colors"
              >
                {t('customers.karta.giveNasiya')}
              </button>
              {canPay && (
                <button
                  onClick={() => setRepayNasiyaOpen(true)}
                  className="rounded-lg bg-slate-900 hover:bg-slate-800 dark:bg-gray-100 dark:hover:bg-white dark:text-gray-900 text-white px-3 py-1.5 text-[13px] font-medium transition-colors"
                >
                  {t('customers.karta.acceptPayment')}
                </button>
              )}
            </div>
          </div>

          <div className="rounded-xl bg-white dark:bg-gray-900 border border-gray-100 dark:border-gray-800 shadow-sm overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full">
                <thead className="bg-table-header-bg dark:bg-gray-800/50">
                  <tr className="border-b border-gray-100 dark:border-gray-800">
                    <th className="px-3 py-2.5 text-left text-sm font-medium text-gray-500 dark:text-gray-400">{t('customers.karta.date')}</th>
                    <th className="px-3 py-2.5 text-left text-sm font-medium text-gray-500 dark:text-gray-400">{t('customers.karta.type')}</th>
                    <th className="px-3 py-2.5 text-right text-sm font-medium text-gray-500 dark:text-gray-400">{t('customers.karta.amount')}</th>
                    <th className="px-3 py-2.5 text-left text-sm font-medium text-gray-500 dark:text-gray-400">{t('custPay.methodLabel')}</th>
                    <th className="px-3 py-2.5 text-left text-sm font-medium text-gray-500 dark:text-gray-400">{t('customers.karta.note')}</th>
                    {canCancel && <th className="w-24" />}
                  </tr>
                </thead>
                <tbody>
                  {nasiyaHistory.length === 0 ? (
                    <tr>
                      <td colSpan={canCancel ? 6 : 5} className="px-3 py-12 text-center text-sm text-gray-400 dark:text-gray-500">
                        {t('customers.karta.noNasiyaHistory')}
                      </td>
                    </tr>
                  ) : nasiyaHistory.map(r => (
                    <tr
                      key={r.id}
                      onClick={() => setOpenMove({ id: r.id, type: r.type, amount: Number(r.amount), at: r.created_at, customer: customer?.fullName ?? '—', note: r.note, relatedTransactionId: r.related_transaction_id ?? null })}
                      className="cursor-pointer border-b border-gray-100 dark:border-gray-800 last:border-0 hover:bg-gray-50 dark:hover:bg-gray-800/40 transition-colors"
                    >
                      <td className="px-3 py-2.5 text-sm text-gray-500 dark:text-gray-400">{formatDate(r.created_at)}</td>
                      <td className="px-3 py-2.5">
                        <span className="inline-flex flex-wrap items-center gap-1.5">
                          <span className={cn(
                            'inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium',
                            r.type === 'given'
                              ? 'bg-red-100 text-red-700 dark:bg-red-500/10 dark:text-red-400'
                              : 'bg-green-100 text-green-700 dark:bg-green-500/10 dark:text-green-400',
                          )}>
                            {r.type === 'given' ? t('customers.karta.given') : t(r.payment_method ? 'ux.debtPayment' : 'ux.goodsReturn')}
                          </span>
                          {r.status === 'cancelled' && <CancelledBadge />}
                        </span>
                      </td>
                      <td className={cn('px-3 py-2.5 text-sm text-right font-medium tabular-nums', r.status === 'cancelled' ? 'text-gray-400 dark:text-gray-500 line-through' : 'text-gray-900 dark:text-gray-100')}>
                        {formatPrice(Number(r.amount))}
                      </td>
                      <td className="px-3 py-2.5 text-sm">{r.type === 'repaid' && r.payment_method ? <PaymentMethodLabel method={r.payment_method} /> : <span className="text-gray-400 dark:text-gray-500">—</span>}</td>
                      <td className="px-3 py-2.5 text-sm text-gray-700 dark:text-gray-300">{[r.note, r.status === 'cancelled' ? r.cancel_note : null].filter(Boolean).join(' · ') || '—'}</td>
                      {canCancel && (
                        <td className="px-3 py-2 text-right">
                          {r.type === 'repaid' && r.status === 'posted' && (
                            <button
                              type="button"
                              onClick={e => { e.stopPropagation(); void cancelPayment(r.id) }}
                              disabled={busyId === r.id}
                              className="rounded-lg px-2 py-1 text-[12px] font-medium text-gray-500 dark:text-gray-400 hover:bg-gray-100 hover:text-red-600 dark:hover:bg-gray-800 dark:hover:text-red-400 transition-colors disabled:opacity-50"
                            >
                              {t('custPay.cancel')}
                            </button>
                          )}
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}

      {/* Give Nasiya Modal */}
      <Dialog open={giveNasiyaOpen} onOpenChange={setGiveNasiyaOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{t('customers.karta.giveNasiya')}</DialogTitle>
          </DialogHeader>
          <div className="space-y-3 mt-2">
            <div>
              <label className="block text-[13px] font-medium text-gray-700 dark:text-gray-300 mb-1">{t('customers.karta.amountLabel')}</label>
              <CurrencyAmountField
                value={give}
                onChange={setGive}
                placeholder={t('customers.karta.amountPlaceholder')}
                className="w-full h-9 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 text-sm text-gray-900 dark:text-gray-100 placeholder:text-gray-400 outline-none focus:border-gray-400 dark:focus:border-gray-500 transition-colors"
              />
            </div>
            <div>
              <label className="block text-[13px] font-medium text-gray-700 dark:text-gray-300 mb-1">{t('customers.karta.noteLabel')}</label>
              <textarea
                value={giveNote}
                onChange={e => setGiveNote(e.target.value)}
                rows={2}
                placeholder={t('customers.karta.notePlaceholder')}
                className="w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 py-2 text-sm text-gray-900 dark:text-gray-100 placeholder:text-gray-400 dark:placeholder:text-gray-500 outline-none focus:border-gray-400 dark:focus:border-gray-500 resize-none transition-colors"
              />
            </div>
          </div>
          <DialogFooter className="mt-4">
            <Button variant="outline" onClick={() => setGiveNasiyaOpen(false)}>{t('customers.karta.cancel')}</Button>
            <Button onClick={submitGiveNasiya} disabled={giving} loading={giving}>
              {t('customers.karta.save')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Accept Payment: record_customer_payment (repay_nasiya fallback) */}
      <CustomerPaymentDialog
        open={repayNasiyaOpen}
        onOpenChange={setRepayNasiyaOpen}
        customerId={customer?.id ?? null}
        onSaved={() => { if (customer) void reloadNasiya(customer.id) }}
      />
      <NasiyaDetailDialog move={openMove} onClose={() => setOpenMove(null)} onOpenSale={id => { setOpenMove(null); setOpenTx(id) }} />
      <SaleDetailDialog transactionId={openTx} onClose={() => setOpenTx(null)} />
    </div>
  )
}
