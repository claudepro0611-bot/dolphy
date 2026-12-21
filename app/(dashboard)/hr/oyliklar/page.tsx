'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import { Banknote, Trash2 } from 'lucide-react'
import type { SupabaseClient } from '@supabase/supabase-js'
import { toast } from '@/lib/toast'
import { createClient } from '@/lib/supabase/client'
import { untypedRpc } from '@/lib/approvals'
import { localYmd } from '@/lib/utils/date'
import { formatDate } from '@/lib/utils/formatters'
import { cn } from '@/lib/utils'
import { useCurrency } from '@/lib/currency/CurrencyContext'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { useSession } from '@/lib/session/SessionContext'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { NumberInput } from '@/components/ui/NumberInput'
import { DataTable, filterControlCls, type DataTableColumn } from '@/components/ui/data-table'

interface Emp { id: string; name: string; position: string; salary: number; status: string }
interface Payment { id: string; employeeId: string; amount: number; method: string; paidOn: string; note: string }
interface Adj { employeeId: string; type: 'reward' | 'penalty'; amount: number }
interface Row extends Emp { bonus: number; fine: number; due: number; paid: number; left: number }

const DICT = {
  uz: { title: 'Oyliklar', month: 'Oy', employee: 'Xodim', position: 'Lavozim', salary: 'Oylik', adj: 'Mukofot / jarima', due: 'Hisoblangan', paid: "To'langan", left: 'Qoldiq', pay: "To'lash", payTitle: "Oylik to'lash", amount: 'Summa', method: "To'lov usuli", cash: 'Naqd', card: 'Karta', transfer: "O'tkazma", note: 'Izoh', expenseNote: "To'lov xarajatlarga ham yoziladi", history: "Shu oydagi to'lovlar", empty: 'Xodim topilmadi', noPay: "Bu oyda to'lov yo'q", paidOk: "Oylik to'landi", removed: "To'lov o'chirildi", bad: 'Summani kiriting', remove: "O'chirish", sure: "O'chiraymi?", ownerOnly: "Oyliklarni faqat egasi (owner) ko'ra oladi", save: "To'lash", cancel: 'Bekor qilish' },
  ru: { title: 'Зарплаты', month: 'Месяц', employee: 'Сотрудник', position: 'Должность', salary: 'Оклад', adj: 'Премии / штрафы', due: 'Начислено', paid: 'Выплачено', left: 'Остаток', pay: 'Выплатить', payTitle: 'Выплата зарплаты', amount: 'Сумма', method: 'Способ оплаты', cash: 'Наличные', card: 'Карта', transfer: 'Перевод', note: 'Примечание', expenseNote: 'Выплата также записывается в расходы', history: 'Выплаты за этот месяц', empty: 'Сотрудники не найдены', noPay: 'В этом месяце выплат нет', paidOk: 'Зарплата выплачена', removed: 'Выплата удалена', bad: 'Введите сумму', remove: 'Удалить', sure: 'Удалить?', ownerOnly: 'Зарплаты видит только владелец', save: 'Выплатить', cancel: 'Отмена' },
  en: { title: 'Salaries', month: 'Month', employee: 'Employee', position: 'Position', salary: 'Salary', adj: 'Bonus / penalty', due: 'Earned', paid: 'Paid', left: 'Left', pay: 'Pay', payTitle: 'Pay salary', amount: 'Amount', method: 'Payment method', cash: 'Cash', card: 'Card', transfer: 'Transfer', note: 'Note', expenseNote: 'The payment is also booked as an expense', history: "This month's payments", empty: 'No employees found', noPay: 'No payments this month', paidOk: 'Salary paid', removed: 'Payment removed', bad: 'Enter an amount', remove: 'Delete', sure: 'Delete?', ownerOnly: 'Only the owner can see salaries', save: 'Pay', cancel: 'Cancel' },
} as const

const inputCls = 'w-full h-9 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 text-sm text-gray-900 dark:text-gray-100 placeholder:text-gray-400 dark:placeholder:text-gray-500 outline-none focus:border-gray-400 dark:focus:border-gray-500 transition-colors'
const labelCls = 'mb-1 block text-[13px] font-medium text-gray-700 dark:text-gray-300'
const r2 = (n: number) => Math.round(n * 100) / 100

export default function OyliklarPage() {
  const { language } = useLanguage()
  const tx = DICT[language as keyof typeof DICT] ?? DICT.uz
  const { formatPrice } = useCurrency()
  const role = useSession().profile?.role
  const isOwner = role === 'owner'

  const [month, setMonth] = useState(() => localYmd().slice(0, 7))
  const [emps, setEmps] = useState<Emp[]>([])
  const [adjs, setAdjs] = useState<(Adj & { date: string })[]>([])
  const [payments, setPayments] = useState<Payment[]>([])
  const [loading, setLoading] = useState(true)
  const [target, setTarget] = useState<Row | null>(null)
  const [amount, setAmount] = useState('')
  const [method, setMethod] = useState<'cash' | 'card' | 'transfer'>('cash')
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [confirmId, setConfirmId] = useState<string | null>(null)

  const load = useCallback(async () => {
    const supabase = createClient() as unknown as SupabaseClient
    const start = `${month}-01`
    const [y, m] = month.split('-').map(Number)
    const next = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`
    const [e, a, p] = await Promise.all([
      supabase.from('employees_safe').select('id, first_name, last_name, position_name, salary, status').neq('status', 'terminated').order('last_name'),
      supabase.from('reward_penalty_entries').select('employee_id, type, amount, date').gte('date', start).lt('date', next),
      supabase.from('salary_payments').select('id, employee_id, amount, payment_method, paid_on, note').eq('period', start).order('created_at', { ascending: false }),
    ])
    setEmps(((e.data ?? []) as { id: string; first_name: string; last_name: string; position_name: string | null; salary: number | null; status: string }[])
      .map(x => ({ id: x.id, name: `${x.last_name} ${x.first_name}`.trim(), position: x.position_name ?? '', salary: Number(x.salary) || 0, status: x.status })))
    setAdjs(((a.data ?? []) as { employee_id: string; type: 'reward' | 'penalty'; amount: number; date: string }[])
      .map(x => ({ employeeId: x.employee_id, type: x.type, amount: Number(x.amount), date: x.date })))
    setPayments(((p.data ?? []) as { id: string; employee_id: string; amount: number; payment_method: string; paid_on: string; note: string | null }[])
      .map(x => ({ id: x.id, employeeId: x.employee_id, amount: Number(x.amount), method: x.payment_method, paidOn: x.paid_on, note: x.note ?? '' })))
    setLoading(false)
  }, [month])

  useEffect(() => { if (isOwner) void load() }, [isOwner, load])

  const rows: Row[] = useMemo(() => emps.map(e => {
    const bonus = adjs.filter(a => a.employeeId === e.id && a.type === 'reward').reduce((s, a) => s + a.amount, 0)
    const fine = adjs.filter(a => a.employeeId === e.id && a.type === 'penalty').reduce((s, a) => s + a.amount, 0)
    const paid = r2(payments.filter(p => p.employeeId === e.id).reduce((s, p) => s + p.amount, 0))
    const due = r2(e.salary + bonus - fine)
    return { ...e, bonus, fine, due, paid, left: r2(due - paid) }
  }), [emps, adjs, payments])

  const nameOf = useMemo(() => new Map(emps.map(e => [e.id, e.name])), [emps])
  const methodText = (m: string) => (m === 'card' ? tx.card : m === 'transfer' ? tx.transfer : tx.cash)

  function openPay(r: Row) {
    setTarget(r)
    setAmount(r.left > 0 ? String(r.left) : '')
    setMethod('cash')
    setNote('')
  }

  async function pay() {
    if (!target) return
    const value = Number(amount)
    if (!(value > 0)) { toast.error(tx.bad); return }
    setBusy(true)
    const { error } = await untypedRpc(createClient(), 'pay_salary', {
      p_employee_id: target.id,
      p_data: { period: month, amount: value, payment_method: method, note },
    })
    setBusy(false)
    if (error) { toast.error(error.message || 'Error'); return }
    toast.success(tx.paidOk)
    setTarget(null)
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

  const num = 'tabular-nums'
  const columns: DataTableColumn<Row>[] = [
    { id: 'name', label: tx.employee, render: r => <span className="font-medium text-gray-900 dark:text-gray-100">{r.name}</span>, sortValue: r => r.name, hideable: false, maxWidth: 240 },
    { id: 'position', label: tx.position, render: r => r.position || '—', sortValue: r => r.position, maxWidth: 200 },
    { id: 'salary', label: tx.salary, align: 'right', render: r => formatPrice(r.salary), sortValue: r => r.salary, className: num, sum: rs => formatPrice(rs.reduce((s, r) => s + r.salary, 0)) },
    {
      id: 'adj', label: tx.adj, align: 'right', sortValue: r => r.bonus - r.fine, className: num,
      render: r => <span className={r.bonus - r.fine < 0 ? 'text-red-600 dark:text-red-400' : r.bonus - r.fine > 0 ? 'text-green-600 dark:text-green-400' : ''}>{formatPrice(r2(r.bonus - r.fine))}</span>,
    },
    { id: 'due', label: tx.due, align: 'right', render: r => formatPrice(r.due), sortValue: r => r.due, className: `${num} font-medium text-gray-900 dark:text-gray-100`, sum: rs => formatPrice(rs.reduce((s, r) => s + r.due, 0)) },
    { id: 'paid', label: tx.paid, align: 'right', render: r => formatPrice(r.paid), sortValue: r => r.paid, className: num, sum: rs => formatPrice(rs.reduce((s, r) => s + r.paid, 0)) },
    {
      id: 'left', label: tx.left, align: 'right', sortValue: r => r.left, className: `${num} font-medium`,
      render: r => <span className={r.left > 0 ? 'text-red-600 dark:text-red-400' : 'text-green-600 dark:text-green-400'}>{formatPrice(r.left)}</span>,
      sum: rs => formatPrice(rs.reduce((s, r) => s + r.left, 0)),
    },
  ]

  if (role && !isOwner) {
    return <p className="py-16 text-center text-sm text-gray-500 dark:text-gray-400">{tx.ownerOnly}</p>
  }

  return (
    <div className="space-y-5">
      <h1 className="sr-only">{tx.title}</h1>

      <DataTable
        tableId="hr-oyliklar"
        rows={rows}
        columns={columns}
        getRowId={r => r.id}
        loading={loading && rows.length === 0}
        emptyIcon={Banknote}
        emptyText={tx.empty}
        totals
        resetKey={month}
        toolbarLeft={
          <label className="flex items-center gap-2 text-sm text-gray-500 dark:text-gray-400">
            {tx.month}
            <input type="month" value={month} onChange={e => e.target.value && setMonth(e.target.value)} className={cn(filterControlCls, 'w-40')} />
          </label>
        }
        actions={r => (
          <button type="button" onClick={() => openPay(r)}
            className="rounded-lg border border-gray-200 px-3 py-1 text-xs font-medium text-gray-700 transition-colors hover:bg-gray-50 dark:border-gray-700 dark:text-gray-300 dark:hover:bg-gray-800">
            {tx.pay}
          </button>
        )}
      />

      <div className="rounded-xl border border-gray-100 bg-white p-5 shadow-sm dark:border-gray-800 dark:bg-gray-900">
        <h2 className="mb-3 text-sm font-semibold text-gray-900 dark:text-gray-100">{tx.history}</h2>
        {payments.length === 0 ? (
          <p className="py-4 text-center text-sm text-gray-400 dark:text-gray-500">{tx.noPay}</p>
        ) : (
          <div className="space-y-1.5">
            {payments.map(p => (
              <div key={p.id} className="flex items-center justify-between gap-2 rounded-lg bg-gray-50 px-3 py-2.5 dark:bg-gray-800">
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium text-gray-900 dark:text-gray-100">{nameOf.get(p.employeeId) ?? '—'} · <span className={num}>{formatPrice(p.amount)}</span></p>
                  <p className="truncate text-[11px] text-gray-400 dark:text-gray-500">{formatDate(p.paidOn)} · {methodText(p.method)}{p.note ? ` · ${p.note}` : ''}</p>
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

      <Dialog open={!!target} onOpenChange={o => { if (!o) setTarget(null) }}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader><DialogTitle>{tx.payTitle}</DialogTitle></DialogHeader>
          {target && (
            <div className="space-y-4">
              <div className="rounded-lg bg-gray-50 px-3 py-2.5 text-sm dark:bg-gray-800">
                <p className="font-medium text-gray-900 dark:text-gray-100">{target.name} · {month}</p>
                <p className="mt-0.5 text-xs text-gray-500 dark:text-gray-400">{tx.due}: {formatPrice(target.due)} · {tx.paid}: {formatPrice(target.paid)} · {tx.left}: {formatPrice(target.left)}</p>
              </div>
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
              <input value={note} onChange={e => setNote(e.target.value)} placeholder={tx.note} className={inputCls} />
              <p className="text-[11px] text-gray-400 dark:text-gray-500">{tx.expenseNote}</p>
              <div className="flex justify-end gap-2">
                <Button variant="outline" onClick={() => setTarget(null)}>{tx.cancel}</Button>
                <Button onClick={pay} loading={busy} className="bg-slate-900 px-6 text-white hover:bg-slate-800">{tx.save}</Button>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  )
}
