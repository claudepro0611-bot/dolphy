'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import { Trash2 } from 'lucide-react'
import type { SupabaseClient } from '@supabase/supabase-js'
import { toast } from '@/lib/toast'
import { createClient } from '@/lib/supabase/client'
import { untypedRpc } from '@/lib/approvals'
import { localYmd } from '@/lib/utils/date'
import { formatDate } from '@/lib/utils/formatters'
import { cn } from '@/lib/utils'
import { useCurrency } from '@/lib/currency/CurrencyContext'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { Button } from '@/components/ui/button'
import { NumberInput } from '@/components/ui/NumberInput'

interface Payment { id: string; period: string; amount: number; method: string; paidOn: string; note: string }
interface Props {
  employeeId: string
  salary: number
  /** Rewards (+) and penalties (-) of this employee with their dates. */
  adjustments: { date: string; amount: number; type: 'reward' | 'penalty' }[]
}

const DICT = {
  uz: { month: 'Oy', salary: 'Oylik', bonus: 'Mukofot', fine: 'Jarima', due: 'Hisoblangan', paid: "To'langan", left: 'Qoldiq', amount: 'Summa', method: "To'lov usuli", cash: 'Naqd', card: 'Karta', transfer: "O'tkazma", note: 'Izoh', pay: "To'lash", history: "To'lovlar tarixi", empty: "Hali to'lov yo'q", paidOk: "Oylik to'landi", removed: "To'lov o'chirildi", bad: 'Summani kiriting', remove: "O'chirish", sure: "O'chiraymi?", expenseNote: "To'lov xarajatlarga ham yoziladi" },
  ru: { month: 'Месяц', salary: 'Оклад', bonus: 'Премия', fine: 'Штраф', due: 'Начислено', paid: 'Выплачено', left: 'Остаток', amount: 'Сумма', method: 'Способ оплаты', cash: 'Наличные', card: 'Карта', transfer: 'Перевод', note: 'Примечание', pay: 'Выплатить', history: 'История выплат', empty: 'Выплат пока нет', paidOk: 'Зарплата выплачена', removed: 'Выплата удалена', bad: 'Введите сумму', remove: 'Удалить', sure: 'Удалить?', expenseNote: 'Выплата также записывается в расходы' },
  en: { month: 'Month', salary: 'Salary', bonus: 'Bonus', fine: 'Penalty', due: 'Earned', paid: 'Paid', left: 'Left', amount: 'Amount', method: 'Payment method', cash: 'Cash', card: 'Card', transfer: 'Transfer', note: 'Note', pay: 'Pay', history: 'Payment history', empty: 'No payments yet', paidOk: 'Salary paid', removed: 'Payment removed', bad: 'Enter an amount', remove: 'Delete', sure: 'Delete?', expenseNote: 'The payment is also booked as an expense' },
} as const

const inputCls = 'w-full h-9 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 text-sm text-gray-900 dark:text-gray-100 placeholder:text-gray-400 dark:placeholder:text-gray-500 outline-none focus:border-gray-400 dark:focus:border-gray-500 transition-colors'
const r2 = (n: number) => Math.round(n * 100) / 100

export function SalaryTab({ employeeId, salary, adjustments }: Props) {
  const { language } = useLanguage()
  const tx = DICT[language as keyof typeof DICT] ?? DICT.uz
  const { formatPrice } = useCurrency()
  const [month, setMonth] = useState(() => localYmd().slice(0, 7))
  const [payments, setPayments] = useState<Payment[]>([])
  const [amount, setAmount] = useState('')
  const [method, setMethod] = useState<'cash' | 'card' | 'transfer'>('cash')
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [confirmId, setConfirmId] = useState<string | null>(null)

  const load = useCallback(async () => {
    const supabase = createClient() as unknown as SupabaseClient
    const { data } = await supabase.from('salary_payments')
      .select('id, period, amount, payment_method, paid_on, note').eq('employee_id', employeeId)
      .order('period', { ascending: false }).order('created_at', { ascending: false })
    setPayments(((data ?? []) as { id: string; period: string; amount: number; payment_method: string; paid_on: string; note: string | null }[])
      .map(p => ({ id: p.id, period: p.period, amount: Number(p.amount), method: p.payment_method, paidOn: p.paid_on, note: p.note ?? '' })))
  }, [employeeId])

  useEffect(() => { void load() }, [load])

  const sums = useMemo(() => {
    const bonus = adjustments.filter(a => a.type === 'reward' && a.date.startsWith(month)).reduce((s, a) => s + a.amount, 0)
    const fine = adjustments.filter(a => a.type === 'penalty' && a.date.startsWith(month)).reduce((s, a) => s + a.amount, 0)
    const due = r2(salary + bonus - fine)
    const paid = r2(payments.filter(p => p.period.startsWith(month)).reduce((s, p) => s + p.amount, 0))
    return { bonus, fine, due, paid, left: r2(due - paid) }
  }, [adjustments, month, salary, payments])

  // Suggest what is left for the chosen month.
  useEffect(() => { setAmount(sums.left > 0 ? String(sums.left) : '') }, [sums.left, month])

  async function pay() {
    const value = Number(amount)
    if (!(value > 0)) { toast.error(tx.bad); return }
    setBusy(true)
    const { error } = await untypedRpc(createClient(), 'pay_salary', {
      p_employee_id: employeeId,
      p_data: { period: month, amount: value, payment_method: method, note },
    })
    setBusy(false)
    if (error) { toast.error(error.message || 'Error'); return }
    toast.success(tx.paidOk)
    setNote('')
    void load()
  }

  async function remove(id: string) {
    setBusy(true)
    const { error } = await untypedRpc(createClient(), 'delete_salary_payment', { p_id: id })
    setBusy(false)
    setConfirmId(null)
    if (error) { toast.error(error.message || 'Error'); return }
    toast.success(tx.removed)
    void load()
  }

  const labelCls = 'mb-1 block text-[13px] font-medium text-gray-700 dark:text-gray-300'
  const stat = (label: string, value: number, tone?: 'good' | 'bad') => (
    <div className="rounded-lg border border-gray-200 bg-gray-50 p-3 dark:border-gray-700 dark:bg-gray-800">
      <p className="text-[11px] text-gray-500 dark:text-gray-400">{label}</p>
      <p className={cn('mt-1 text-sm font-semibold tabular-nums', tone === 'good' ? 'text-green-600 dark:text-green-400' : tone === 'bad' ? 'text-red-600 dark:text-red-400' : 'text-gray-900 dark:text-gray-100')}>{formatPrice(value)}</p>
    </div>
  )
  const methodText = (m: string) => (m === 'card' ? tx.card : m === 'transfer' ? tx.transfer : tx.cash)

  return (
    <div className="space-y-4">
      <label className="block">
        <span className={labelCls}>{tx.month}</span>
        <input type="month" value={month} onChange={e => e.target.value && setMonth(e.target.value)} className={cn(inputCls, 'w-44')} />
      </label>

      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        {stat(tx.salary, salary)}
        {stat(`${tx.bonus} / ${tx.fine}`, r2(sums.bonus - sums.fine), sums.bonus - sums.fine >= 0 ? 'good' : 'bad')}
        {stat(tx.paid, sums.paid)}
        {stat(tx.left, sums.left, sums.left > 0 ? 'bad' : 'good')}
      </div>

      <div className="space-y-3 rounded-lg border border-gray-100 p-3 dark:border-gray-800">
        <div className="grid grid-cols-2 gap-3">
          <label className="block">
            <span className={labelCls}>{tx.amount}</span>
            <NumberInput value={amount} onChange={e => setAmount(e.target.value)} className={inputCls} placeholder="0" />
          </label>
          <div>
            <span className={labelCls}>{tx.method}</span>
            <div className="flex gap-1 rounded-lg bg-gray-100 p-0.5 dark:bg-gray-800">
              {(['cash', 'card', 'transfer'] as const).map(m => (
                <button key={m} type="button" onClick={() => setMethod(m)} aria-pressed={method === m}
                  className={cn('h-8 flex-1 rounded-md border px-1.5 text-[12.5px] font-medium transition-colors', method === m ? 'border-gray-100 bg-white text-gray-900 shadow-sm dark:border-gray-700 dark:bg-gray-900 dark:text-gray-100' : 'border-transparent text-gray-500 hover:text-gray-900 dark:text-gray-400 dark:hover:text-gray-100')}>
                  {methodText(m)}
                </button>
              ))}
            </div>
          </div>
        </div>
        <input value={note} onChange={e => setNote(e.target.value)} placeholder={tx.note} className={inputCls} />
        <div className="flex items-center justify-between gap-2">
          <p className="text-[11px] text-gray-400 dark:text-gray-500">{tx.expenseNote}</p>
          <Button onClick={pay} loading={busy} className="bg-slate-900 px-6 text-white hover:bg-slate-800">{tx.pay}</Button>
        </div>
      </div>

      <div>
        <p className="mb-2 text-[13px] font-medium text-gray-700 dark:text-gray-300">{tx.history}</p>
        {payments.length === 0 ? (
          <p className="py-4 text-center text-sm text-gray-400 dark:text-gray-500">{tx.empty}</p>
        ) : (
          <div className="max-h-48 space-y-1.5 overflow-y-auto">
            {payments.map(p => (
              <div key={p.id} className="flex items-center justify-between gap-2 rounded-lg bg-gray-50 px-3 py-2.5 dark:bg-gray-800">
                <div className="min-w-0">
                  <p className="text-sm font-medium tabular-nums text-gray-900 dark:text-gray-100">{formatPrice(p.amount)}</p>
                  <p className="truncate text-[11px] text-gray-400 dark:text-gray-500">{p.period.slice(0, 7)} · {formatDate(p.paidOn)} · {methodText(p.method)}{p.note ? ` · ${p.note}` : ''}</p>
                </div>
                {confirmId === p.id ? (
                  <div className="flex shrink-0 gap-1">
                    <button type="button" onClick={() => setConfirmId(null)} className="rounded-md px-2 py-1 text-xs text-gray-500 hover:text-gray-900 dark:hover:text-gray-100">×</button>
                    <button type="button" disabled={busy} onClick={() => { void remove(p.id) }} className="rounded-md bg-red-600 px-2 py-1 text-xs text-white hover:bg-red-700">{tx.sure}</button>
                  </div>
                ) : (
                  <button type="button" onClick={() => setConfirmId(p.id)} aria-label={tx.remove} className="shrink-0 p-1.5 text-gray-400 hover:text-red-600"><Trash2 className="h-4 w-4" /></button>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
