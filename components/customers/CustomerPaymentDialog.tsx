'use client'

import { SomConverter } from '@/components/ui/SomConverter'
import { NumberInput } from '@/components/ui/NumberInput'
// Retail "To'lov qabul qilish": a customer pays (part of) their nasiya debt.
// Customer search with the current debt, amount with "Hammasi" (= the whole
// debt), method (cash / card / transfer), date + time with the manual-sale
// backdate limits, note; Ctrl+S / Ctrl+Enter saves. Posted through
// record_customer_payment, or repay_nasiya while that RPC is not deployed
// (lib/customer-payment.ts) - then the method and a past date cannot be
// stored, which the dialog says. Customers are listed under the header branch
// filter (the RPCs re-check branch access). Visible only to owner / 'nasiya'.

import { useCallback, useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import { Info } from 'lucide-react'
import { toast } from '@/lib/toast'
import { createClient } from '@/lib/supabase/client'
import { fetchAllRows } from '@/lib/supabase/helpers'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { useCurrency } from '@/lib/currency/CurrencyContext'
import { useSession } from '@/lib/session/SessionContext'
import { useBranchFilter } from '@/lib/session/useBranch'
import { withDefaultPermissions, type Permissions } from '@/lib/permissions'
import { localYmd } from '@/lib/utils/date'
import { formatPhone } from '@/lib/utils/formatters'
import { cn } from '@/lib/utils'
import { backdateDays } from '@/lib/manual-sale'
import {
  PAY_METHOD_KEY, RECORD_PAYMENT_RPC, RETAIL_PAY_METHODS, cancelCustomerPayment, cancelPaymentErrorKey, customerPaymentErrorKey, isRpcMissing, methodOf, parseAmount,
  recordCustomerPayment, withStatusFallback, type RecordPaymentResult, type RetailPayMethod,
} from '@/lib/customer-payment'
import { untypedRpc } from '@/lib/approvals'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { SearchSelect } from '@/components/ui/SearchSelect'
import { NoteField, Segmented, prodFieldCls, prodLabelCls, secondaryBtnCls } from '@/components/production/ProdKit'
import { missingReason } from '@/components/production/PickerHints'
import { confirmAction } from '@/lib/confirm'
import { DateInput } from '@/components/ui/date-input'

const pad = (n: number) => String(n).padStart(2, '0')
const nowHm = () => { const d = new Date(); return `${pad(d.getHours())}:${pad(d.getMinutes())}` }
const round2 = (n: number) => Math.round(n * 100) / 100

function addDaysYmd(ymd: string, days: number): string {
  const [y, m, d] = ymd.split('-').map(Number)
  const dt = new Date(y, m - 1, d + days)
  return `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}`
}

function localIso(date: string, time: string): string {
  const d = new Date(`${date}T${time || '00:00'}:00`)
  return Number.isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString()
}

/** Owner / admin, or the 'nasiya' permission (record_customer_payment re-checks). */
export function useCanAcceptCustomerPayment(): boolean {
  const { profile } = useSession()
  if (!profile) return false
  if (profile.role === 'owner' || profile.role === 'admin') return true
  return withDefaultPermissions(profile.permissions as Partial<Permissions> | null).nasiya
}

/** Owner / admin may cancel a recorded payment (cancel_customer_payment re-checks). */
export function useCanCancelCustomerPayment(): boolean {
  const { profile } = useSession()
  return profile?.role === 'owner' || profile?.role === 'admin'
}

// null = unknown yet; probed once per page load with an invalid payload
// (the function answers invalid_input, a missing one PGRST202 - no write).
let rpcAvailableCache: boolean | null = null

export function useRecordPaymentAvailable(enabled = true): boolean | null {
  const [ok, setOk] = useState<boolean | null>(rpcAvailableCache)
  useEffect(() => {
    if (!enabled || rpcAvailableCache !== null) return
    let alive = true
    untypedRpc(createClient() as never, RECORD_PAYMENT_RPC, { p_data: null }).then(({ error }) => {
      rpcAvailableCache = !(error && isRpcMissing(error, RECORD_PAYMENT_RPC))
      if (alive) setOk(rpcAvailableCache)
    })
    return () => { alive = false }
  }, [enabled])
  return ok
}

export function markRecordPaymentMissing() { rpcAvailableCache = false }

interface CustomerOption { id: string; name: string; phone: string; debt: number }
interface CustomerDbRow { id: string; full_name: string; phone: string | null }
interface NasiyaRow { customer_id: string; type: string; amount: number; status?: string | null }

/** Customers of the header branch with their current nasiya debt. */
export function useDebtCustomers(enabled: boolean) {
  const applyBranch = useBranchFilter()
  const [customers, setCustomers] = useState<CustomerOption[]>([])
  const [loading, setLoading] = useState(true)

  const reload = useCallback(async () => {
    const supabase = createClient()
    const [c, n] = await Promise.all([
      fetchAllRows<CustomerDbRow>((from, to) => applyBranch(supabase.from('customers').select('id, full_name, phone')).order('id').range(from, to)),
      // Cancelled payments do not count (status column of migration 20261113000002).
      withStatusFallback<NasiyaRow>(withStatus => fetchAllRows<NasiyaRow>((from, to) =>
        applyBranch(supabase.from('nasiya_transactions').select(withStatus ? 'customer_id, type, amount, status' : 'customer_id, type, amount'))
          .order('id').range(from, to) as unknown as PromiseLike<{ data: NasiyaRow[] | null; error: unknown }>)),
    ])
    const debt = new Map<string, number>()
    for (const r of n.data) {
      if (r.status === 'cancelled') continue
      debt.set(r.customer_id, (debt.get(r.customer_id) ?? 0) + (r.type === 'given' ? 1 : -1) * Number(r.amount))
    }
    setCustomers(c.data
      .map(r => ({ id: r.id, name: r.full_name, phone: r.phone ?? '', debt: round2(debt.get(r.id) ?? 0) }))
      .sort((a, b) => (b.debt > 0 ? 1 : 0) - (a.debt > 0 ? 1 : 0) || a.name.localeCompare(b.name)))
    setLoading(false)
  }, [applyBranch])

  useEffect(() => { if (enabled) void reload() }, [enabled, reload])
  return { customers, loading, reload }
}

export function CustomerPaymentDialog({ open, onOpenChange, customerId: fixedCustomerId, onSaved }: {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Preselected customer (customer drawer / debt history / sale toast). */
  customerId?: string | null
  onSaved?: (result: RecordPaymentResult, customerId: string) => void
}) {
  const { t } = useLanguage()
  const { formatPrice } = useCurrency()
  const { profile } = useSession()
  const isOwnerAdmin = profile?.role === 'owner' || profile?.role === 'admin'
  const canPay = useCanAcceptCustomerPayment()
  const available = useRecordPaymentAvailable(open)
  const legacy = available === false
  const { customers, loading, reload } = useDebtCustomers(open)

  const [customerId, setCustomerId] = useState('')
  const [amount, setAmount] = useState('')
  const [method, setMethod] = useState<RetailPayMethod>('cash')
  const [date, setDate] = useState('')
  const [time, setTime] = useState('')
  const [note, setNote] = useState('')
  const [saving, setSaving] = useState(false)
  const [balance, setBalance] = useState<number | null>(null)
  const [allowAdvance, setAllowAdvance] = useState(false)

  useEffect(() => {
    if (!open) return
    setCustomerId(fixedCustomerId ?? '')
    setAmount('')
    setMethod('cash')
    setDate(localYmd())
    setTime(nowHm())
    setNote('')
    setAllowAdvance(false)
    void reload()
  }, [open, fixedCustomerId, reload])

  // The authoritative balance of the picked customer (the list sum is only a hint).
  useEffect(() => {
    if (!open || !customerId) { setBalance(null); return }
    let alive = true
    createClient().rpc('get_customer_nasiya_balance', { p_customer_id: customerId }).then(({ data, error }) => {
      if (alive) setBalance(error ? null : round2(Number(data ?? 0)))
    })
    return () => { alive = false }
  }, [open, customerId])

  const customer = customers.find(c => c.id === customerId) ?? null
  // Negative balance = advance (the customer prepaid).
  const debt = balance ?? customer?.debt ?? 0
  const value = parseAmount(amount)
  const amountOk = Number.isFinite(value) && value > 0
  const over = amountOk && !!customerId && value > Math.max(0, debt) + 0.004
  // Owner / admin may take more than the debt as an advance (allow_advance).
  const canAdvance = isOwnerAdmin && !legacy
  const advanceOn = canAdvance && allowAdvance
  const exceeds = over && !advanceOn
  const after = amountOk ? round2(debt - value) : debt

  const today = date ? localYmd() : ''
  const minDate = today ? addDaysYmd(today, -backdateDays(isOwnerAdmin)) : ''
  const isFuture = !!date && date > today
  const isTooOld = !!date && !!minDate && date < minDate
  const backdated = !!date && date < today
  // repay_nasiya records "now": a past date cannot be kept in the fallback.
  const legacyBackdate = legacy && backdated

  const valid = canPay && !!customerId && amountOk && !exceeds && (debt > 0 || advanceOn) && !!date && !!time && !isFuture && !isTooOld && !legacyBackdate
  const reason = valid ? undefined : !canPay ? t('custPay.noPermission') : missingReason(t, [
    !customerId && t('custPay.need.customer'),
    !!customerId && balance !== null && debt <= 0 && !advanceOn && t('custPay.need.noDebt'),
    !amountOk && t('custPay.need.amount'),
    exceeds && t('custPay.errors.exceeds'),
    (!date || !time) && t('custPay.need.date'),
    isFuture && t('custPay.errors.future'),
    isTooOld && t('custPay.errors.tooOld'),
    legacyBackdate && t('custPay.need.legacyDate'),
  ])

  const options = useMemo(() => customers.map(c => ({
    value: c.id,
    label: c.phone ? `${c.name} · ${formatPhone(c.phone)}` : c.name,
    sublabel: c.debt > 0 ? `${t('custPay.debt')}: ${formatPrice(c.debt)}` : c.debt < 0 ? `${t('custPay.advance')}: ${formatPrice(-c.debt)}` : t('custPay.noDebt'),
  })), [customers, formatPrice, t])

  async function save() {
    if (!valid || saving) return
    setSaving(true)
    const { result, error, missing } = await recordCustomerPayment(createClient(), {
      customer_id: customerId,
      amount: round2(value),
      method,
      pay_date: localIso(date, time),
      note: note.trim() || null,
      ...(over && advanceOn ? { allow_advance: true } : {}),
    }, { allowLegacy: !backdated })
    if (missing) markRecordPaymentMissing()
    setSaving(false)
    if (error || !result) {
      if (missing && backdated) { toast.error(t('custPay.need.legacyDate')); return }
      toast.error(t(customerPaymentErrorKey(error)))
      if (error?.message && /exceed/i.test(error.message)) void reload()
      return
    }
    const left = result.balanceAfter ?? round2(debt - value)
    const leftText = left < 0 ? `${t('custPay.advanceAfter')}: ${formatPrice(-left)}` : `${t('custPay.debtAfter')}: ${formatPrice(left)}`
    toast.success(t('custPay.saved'), { description: `${formatPrice(result.amount ?? value)} · ${leftText}` })
    onSaved?.(result, customerId)
    onOpenChange(false)
  }

  function onKeyDown(e: React.KeyboardEvent) {
    if ((e.ctrlKey || e.metaKey) && (e.key === 's' || e.key === 'S' || e.key === 'Enter')) {
      e.preventDefault()
      // Not the page's own Ctrl+S (FormFooter listens on window).
      e.stopPropagation()
      void save()
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md" onKeyDown={onKeyDown}>
        <DialogHeader>
          <DialogTitle>{t('custPay.title')}</DialogTitle>
        </DialogHeader>
        <div className="space-y-4">
          {legacy && (
            <p className="flex items-start gap-2 rounded-lg border border-gray-100 dark:border-gray-800 bg-gray-50 dark:bg-gray-800/50 px-3 py-2 text-[12px] text-gray-600 dark:text-gray-400" role="status">
              <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-gray-400" />
              {t('custPay.legacyNote')}
            </p>
          )}
          <div>
            <span className={prodLabelCls}>{t('custPay.customer')}</span>
            <SearchSelect options={options} value={customerId} onChange={setCustomerId} placeholder={loading ? t('common.loading') : t('custPay.selectCustomer')} />
            {customerId && (
              <span className="mt-1 block text-[12px] text-gray-500 dark:text-gray-400">
                {debt < 0 ? t('custPay.advance') : t('custPay.debt')}:{' '}
                <span className={cn('tabular-nums font-medium', debt > 0 ? 'text-red-600 dark:text-red-400' : debt < 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-gray-900 dark:text-gray-100')}>{formatPrice(Math.abs(debt))}</span>
                {' · '}
                <Link href={`/customers/${customerId}/qarzdorlik-tarixi`} onClick={() => onOpenChange(false)} className="text-gray-600 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100 transition-colors">
                  {t('customers.karta.nasiyaHistory')}
                </Link>
              </span>
            )}
          </div>
          <label className="block">
            <span className={prodLabelCls}>{t('custPay.amount')}</span>
            <div className="flex items-center gap-2">
              <NumberInput
                inputMode="decimal"
                value={amount}
                onChange={e => setAmount(e.target.value)}
                placeholder="0"
                className={cn(prodFieldCls, 'text-right tabular-nums', (exceeds || (amount.trim() !== '' && !amountOk)) && 'border-red-300 dark:border-red-500/50')}
              />
              <button type="button" onClick={() => setAmount(debt > 0 ? String(debt) : '')} disabled={!customerId || debt <= 0} className={cn(secondaryBtnCls, 'shrink-0 disabled:opacity-50')}>
                {t('custPay.all')}
              </button>
            </div>
          </label>
          <div className="-mt-1 empty:hidden"><SomConverter due={debt > 0 ? debt : undefined} actions={[{ onApply: usd => setAmount(String(usd)) }]} /></div>
          {canAdvance && (over || allowAdvance) && (
            <label className="-mt-2 flex items-center gap-2 text-[12px] text-gray-600 dark:text-gray-400 select-none">
              <input type="checkbox" checked={allowAdvance} onChange={e => setAllowAdvance(e.target.checked)} className="h-3.5 w-3.5 rounded border-gray-300" />
              {t('custPay.allowAdvance')}
            </label>
          )}
          <div>
            <span className={prodLabelCls}>{t('custPay.methodLabel')}</span>
            <Segmented
              options={RETAIL_PAY_METHODS.map(m => ({ value: m, label: t(PAY_METHOD_KEY[m]), disabled: legacy && m !== 'cash', title: legacy && m !== 'cash' ? t('custPay.legacyNote') : undefined }))}
              value={legacy ? 'cash' : method}
              onChange={setMethod}
            />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <label className="block">
              <span className={prodLabelCls}>{t('custPay.date')}</span>
              <DateInput value={date} min={minDate || undefined} max={today || undefined} onChange={e => setDate(e.target.value)}
                className={cn(prodFieldCls, (isFuture || isTooOld || legacyBackdate) && 'border-red-300 dark:border-red-500/50')} />
            </label>
            <label className="block">
              <span className={prodLabelCls}>{t('custPay.time')}</span>
              <input type="time" value={time} onChange={e => setTime(e.target.value)} className={prodFieldCls} />
            </label>
          </div>
          {backdated && !isTooOld && !legacy && (
            <p className="-mt-2 text-[12px] text-amber-700 dark:text-amber-400">{t(isOwnerAdmin ? 'sales.manual.backdateAdmin' : 'sales.manual.backdateNote')}</p>
          )}
          {customerId && amountOk && !exceeds && (
            <div className="flex items-center justify-between rounded-lg border border-gray-100 dark:border-gray-800 bg-gray-50 dark:bg-gray-800/50 px-3 py-2 text-sm">
              <span className="text-gray-500 dark:text-gray-400">{after < 0 ? t('custPay.advanceAfter') : t('custPay.debtAfter')}</span>
              <span className={cn('tabular-nums font-medium', after < 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-gray-900 dark:text-gray-100')}>{formatPrice(Math.abs(after))}</span>
            </div>
          )}
          <NoteField value={note} onChange={setNote} />
        </div>
        {!saving && reason && (
          <p role="status" className="text-right text-[12px] text-amber-700 dark:text-amber-400">{reason}</p>
        )}
        <DialogFooter className="mt-2">
          <Button variant="outline" onClick={() => onOpenChange(false)}>{t('customers.karta.cancel')}</Button>
          <Button onClick={() => void save()} disabled={!valid || saving} loading={saving}>{t('customers.karta.save')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** Header / row button that opens the dialog; hidden without the permission. */
export function CustomerPaymentButton({ customerId, variant = 'primary', className, onSaved, label }: {
  customerId?: string | null
  variant?: 'primary' | 'secondary'
  className?: string
  onSaved?: (result: RecordPaymentResult, customerId: string) => void
  label?: string
}) {
  const { t } = useLanguage()
  const allowed = useCanAcceptCustomerPayment()
  const [open, setOpen] = useState(false)
  if (!allowed) return null
  const cls = variant === 'primary'
    ? 'inline-flex items-center justify-center gap-2 rounded-lg bg-slate-900 hover:bg-slate-800 dark:bg-gray-100 dark:hover:bg-white dark:text-gray-900 px-4 py-2 text-sm font-medium text-white transition-colors'
    : 'inline-flex items-center justify-center gap-1.5 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 py-2 text-[13px] font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors'
  // Events inside the (portalled) dialog still bubble through the React tree:
  // stop them here so a table row / drawer underneath does not react.
  return (
    <span className="contents" onClick={e => e.stopPropagation()} onKeyDown={e => e.stopPropagation()}>
      <button type="button" onClick={() => setOpen(true)} className={cn(cls, className)}>
        {label ?? t('custPay.title')}
      </button>
      <CustomerPaymentDialog open={open} onOpenChange={setOpen} customerId={customerId} onSaved={onSaved} />
    </span>
  )
}

/** Cancel a recorded payment (owner / admin; cancel_customer_payment re-checks). Same confirm pattern as SalesKit. */
export function useCancelRetailPayment(onDone: () => void) {
  const { t } = useLanguage()
  const canCancel = useCanCancelCustomerPayment()
  const [busyId, setBusyId] = useState<string | null>(null)

  async function cancel(id: string) {
    if (!canCancel || busyId) return
    if (!await confirmAction(t('custPay.cancelConfirm'))) return
    setBusyId(id)
    const error = await cancelCustomerPayment(createClient(), id, null)
    setBusyId(null)
    if (error) { toast.error(t(cancelPaymentErrorKey(error))); return }
    toast.success(t('custPay.cancelled'))
    onDone()
  }

  return { canCancel, cancel, busyId }
}

/** Method pill for a payment row ('cash' | 'card' | 'transfer' | legacy null). */
export function PaymentMethodLabel({ method }: { method: string | null | undefined }) {
  const { t } = useLanguage()
  const m = methodOf(method)
  return <span className="text-gray-700 dark:text-gray-300">{m ? t(PAY_METHOD_KEY[m]) : t('custPay.noMethod')}</span>
}

export function CancelledBadge() {
  const { t } = useLanguage()
  return <span className="rounded-full bg-gray-100 dark:bg-gray-800 px-2 py-0.5 text-xs text-gray-500 dark:text-gray-400">{t('custPay.cancelledBadge')}</span>
}
