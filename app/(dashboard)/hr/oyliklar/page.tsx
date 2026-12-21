'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import { Banknote, Plus } from 'lucide-react'
import type { SupabaseClient } from '@supabase/supabase-js'
import { toast } from '@/lib/toast'
import { createClient } from '@/lib/supabase/client'
import { untypedRpc } from '@/lib/approvals'
import { localYmd } from '@/lib/utils/date'
import { formatDate, formatPhone } from '@/lib/utils/formatters'
import { cn } from '@/lib/utils'
import { useCurrency } from '@/lib/currency/CurrencyContext'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { useSession } from '@/lib/session/SessionContext'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { NumberInput } from '@/components/ui/NumberInput'
import { SearchSelect } from '@/components/ui/SearchSelect'
import { DateInput } from '@/components/ui/date-input'
import { DateRangeFilter, type DateRangeValue } from '@/components/ui/date-range-filter'
import { DataTable, RowActionButton, filterControlCls, toolbarPrimaryCls, type DataTableColumn } from '@/components/ui/data-table'

interface Emp { id: string; name: string; position: string; department: string; phone: string }
interface Payment { id: string; employeeId: string; period: string; amount: number; kind: 'salary' | 'advance'; method: string; paidOn: string; note: string }
interface Due { earned: number; advance: number; paid: number; balance: number }

const DICT = {
  uz: { title: "Oyliklar", add: "To'lov qo'shish", month: 'Oy', allMonths: 'Barcha oylar', employee: 'Xodim', allEmployees: 'Barcha xodimlar', allKinds: 'Barcha turlar', position: 'Lavozim', department: "Bo'lim", phone: 'Telefon', kind: 'Turi', salary: 'Oylik', advance: 'Avans', forMonth: 'Qaysi oy uchun', amount: 'Summa', method: "To'lov usuli", cash: 'Naqd', card: 'Karta', transfer: "O'tkazma", date: 'Sana', note: 'Izoh', date2: "To'langan sana", empty: "Hali to'lov qo'shilmagan", noPay: '', pickEmployee: 'Xodimni tanlang', expenseNote: "To'lov xarajatlarga ham yoziladi", paidOk: "To'lov qo'shildi", removed: "To'lov o'chirildi", bad: 'Xodim va summani kiriting', ownerOnly: "To'lovlarni faqat egasi (owner) ko'ra oladi", save: "Qo'shish", cancel: 'Bekor qilish', earned: 'Hisoblangan', adv: 'Avans', paid: "Oylik to'langan", left: 'Qoldiq', delTitle: "To'lovni o'chirish", delText: "To'lov va u yozilgan xarajat o'chiriladi.", del: "O'chirish", noCalc: "Bu oy uchun hisob-kitob topilmadi", total: 'Jami' },
  ru: { title: 'Зарплаты', add: 'Добавить выплату', month: 'Месяц', allMonths: 'Все месяцы', employee: 'Сотрудник', allEmployees: 'Все сотрудники', allKinds: 'Все типы', position: 'Должность', department: 'Отдел', phone: 'Телефон', kind: 'Тип', salary: 'Зарплата', advance: 'Аванс', forMonth: 'За какой месяц', amount: 'Сумма', method: 'Способ оплаты', cash: 'Наличные', card: 'Карта', transfer: 'Перевод', date: 'Дата', note: 'Примечание', date2: 'Дата выплаты', empty: 'Выплат пока нет', noPay: '', pickEmployee: 'Выберите сотрудника', expenseNote: 'Выплата также записывается в расходы', paidOk: 'Выплата добавлена', removed: 'Выплата удалена', bad: 'Укажите сотрудника и сумму', ownerOnly: 'Выплаты видит только владелец', save: 'Добавить', cancel: 'Отмена', earned: 'Начислено', adv: 'Аванс', paid: 'Зарплата выплачена', left: 'Остаток', delTitle: 'Удалить выплату', delText: 'Выплата и связанный расход будут удалены.', del: 'Удалить', noCalc: 'Расчёт за этот месяц не найден', total: 'Итого' },
  en: { title: 'Salaries', add: 'Add payment', month: 'Month', allMonths: 'All months', employee: 'Employee', allEmployees: 'All employees', allKinds: 'All types', position: 'Position', department: 'Department', phone: 'Phone', kind: 'Type', salary: 'Salary', advance: 'Advance', forMonth: 'For month', amount: 'Amount', method: 'Payment method', cash: 'Cash', card: 'Card', transfer: 'Transfer', date: 'Date', note: 'Note', date2: 'Paid on', empty: 'No payments yet', noPay: '', pickEmployee: 'Choose an employee', expenseNote: 'The payment is also booked as an expense', paidOk: 'Payment added', removed: 'Payment removed', bad: 'Choose an employee and enter an amount', ownerOnly: 'Only the owner can see payments', save: 'Add', cancel: 'Cancel', earned: 'Earned', adv: 'Advance', paid: 'Salary paid', left: 'Left', delTitle: 'Delete payment', delText: 'The payment and its expense will be deleted.', del: 'Delete', noCalc: 'No calculation found for this month', total: 'Total' },
} as const

const inputCls = 'w-full h-9 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 text-sm text-gray-900 dark:text-gray-100 placeholder:text-gray-400 dark:placeholder:text-gray-500 outline-none focus:border-gray-400 dark:focus:border-gray-500 transition-colors'
const labelCls = 'mb-1 block text-[13px] font-medium text-gray-700 dark:text-gray-300'

export default function OyliklarPage() {
  const { language } = useLanguage()
  const tx = DICT[language as keyof typeof DICT] ?? DICT.uz
  const { formatPrice } = useCurrency()
  const role = useSession().profile?.role
  const isOwner = role === 'owner'

  // Opens on the 1st of this month up to today; the picker can change or clear it.
  const [range, setRange] = useState<DateRangeValue | null>(() => ({ from: `${localYmd().slice(0, 7)}-01`, to: localYmd() }))
  const [empFilter, setEmpFilter] = useState('all')
  const [kindFilter, setKindFilter] = useState<'all' | 'salary' | 'advance'>('all')
  const [emps, setEmps] = useState<Emp[]>([])
  const [payments, setPayments] = useState<Payment[]>([])
  const [loading, setLoading] = useState(true)

  const [open, setOpen] = useState(false)
  const [form, setForm] = useState({ employeeId: '', kind: 'salary' as 'salary' | 'advance', period: localYmd().slice(0, 7), amount: '', method: 'cash' as 'cash' | 'card' | 'transfer', paidOn: localYmd(), note: '' })
  const [due, setDue] = useState<Due | null>(null)
  const [busy, setBusy] = useState(false)
  const [removeId, setRemoveId] = useState<string | null>(null)

  const load = useCallback(async () => {
    const supabase = createClient() as unknown as SupabaseClient
    const [e, p] = await Promise.all([
      supabase.from('employees_safe').select('id, first_name, last_name, position_name, department_name, phone').order('last_name'),
      supabase.from('salary_payments').select('id, employee_id, period, amount, kind, payment_method, paid_on, note').order('paid_on', { ascending: false }).order('created_at', { ascending: false }).limit(2000),
    ])
    setEmps(((e.data ?? []) as { id: string; first_name: string; last_name: string; position_name: string | null; department_name: string | null; phone: string | null }[])
      .map(x => ({ id: x.id, name: `${x.last_name} ${x.first_name}`.trim(), position: x.position_name ?? '', department: x.department_name ?? '', phone: x.phone ?? '' })))
    setPayments(((p.data ?? []) as { id: string; employee_id: string; period: string; amount: number; kind: 'salary' | 'advance'; payment_method: string; paid_on: string; note: string | null }[])
      .map(x => ({ id: x.id, employeeId: x.employee_id, period: x.period, amount: Number(x.amount), kind: x.kind, method: x.payment_method, paidOn: x.paid_on, note: x.note ?? '' })))
    setLoading(false)
  }, [])

  useEffect(() => { if (isOwner) void load() }, [isOwner, load])

  // What is owed for the chosen employee and month, shown while adding a payment.
  useEffect(() => {
    if (!open || !form.employeeId) { setDue(null); return }
    let alive = true
    void (async () => {
      const { data } = await untypedRpc(createClient(), 'payroll_month', { p_month: `${form.period}-01` })
      if (!alive) return
      const row = ((data ?? []) as { employee_id: string; earned: number; bonus: number; penalty: number; advance: number; paid: number; balance: number }[]).find(r => r.employee_id === form.employeeId)
      setDue(row ? { earned: Number(row.earned) + Number(row.bonus) - Number(row.penalty), advance: Number(row.advance), paid: Number(row.paid), balance: Number(row.balance) } : null)
    })()
    return () => { alive = false }
  }, [open, form.employeeId, form.period])

  const empById = useMemo(() => new Map(emps.map(e => [e.id, e])), [emps])
  const rows = useMemo(() => payments.filter(p =>
    (!range || ((!range.from || p.paidOn >= range.from) && (!range.to || p.paidOn <= range.to))) && (empFilter === 'all' || p.employeeId === empFilter) && (kindFilter === 'all' || p.kind === kindFilter)),
  [payments, range, empFilter, kindFilter])

  const methodText = (m: string) => (m === 'card' ? tx.card : m === 'transfer' ? tx.transfer : tx.cash)
  const kindText = (k: string) => (k === 'advance' ? tx.advance : tx.salary)

  function openAdd() {
    setForm({ employeeId: '', kind: 'salary', period: localYmd().slice(0, 7), amount: '', method: 'cash', paidOn: localYmd(), note: '' })
    setDue(null)
    setOpen(true)
  }

  async function add() {
    const value = Number(form.amount)
    if (!form.employeeId || !(value > 0)) { toast.error(tx.bad); return }
    setBusy(true)
    const { error } = await untypedRpc(createClient(), 'pay_salary', {
      p_employee_id: form.employeeId,
      p_data: { kind: form.kind, period: form.period, amount: value, payment_method: form.method, paid_on: form.paidOn, note: form.note },
    })
    setBusy(false)
    if (error) { toast.error(error.message || 'Error'); return }
    toast.success(tx.paidOk)
    setOpen(false)
    void load()
  }

  async function remove() {
    if (!removeId) return
    setBusy(true)
    const { error } = await untypedRpc(createClient(), 'delete_salary_payment', { p_id: removeId })
    setBusy(false)
    setRemoveId(null)
    if (error) { toast.error(error.message || 'Error'); return }
    toast.success(tx.removed)
    void load()
  }

  const columns: DataTableColumn<Payment>[] = [
    { id: 'date', label: tx.date2, render: p => formatDate(p.paidOn), sortValue: p => p.paidOn, hideable: false },
    { id: 'employee', label: tx.employee, render: p => <span className="font-medium text-gray-900 dark:text-gray-100">{empById.get(p.employeeId)?.name ?? '—'}</span>, sortValue: p => empById.get(p.employeeId)?.name ?? '', maxWidth: 240 },
    { id: 'position', label: tx.position, render: p => empById.get(p.employeeId)?.position || '—', sortValue: p => empById.get(p.employeeId)?.position ?? '', maxWidth: 180 },
    { id: 'department', label: tx.department, render: p => empById.get(p.employeeId)?.department || '—', sortValue: p => empById.get(p.employeeId)?.department ?? '', maxWidth: 180, defaultVisible: false },
    { id: 'phone', label: tx.phone, render: p => formatPhone(empById.get(p.employeeId)?.phone ?? '') || '—', defaultVisible: false },
    {
      id: 'kind', label: tx.kind, sortValue: p => p.kind,
      render: p => (
        <span className={cn('rounded-full px-2 py-0.5 text-xs', p.kind === 'advance' ? 'bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-400' : 'bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400')}>{kindText(p.kind)}</span>
      ),
    },
    { id: 'period', label: tx.forMonth, render: p => p.period.slice(0, 7), sortValue: p => p.period },
    { id: 'amount', label: tx.amount, align: 'right', render: p => formatPrice(p.amount), sortValue: p => p.amount, className: 'tabular-nums font-medium text-gray-900 dark:text-gray-100', sum: rs => formatPrice(rs.reduce((s, r) => s + r.amount, 0)) },
    { id: 'method', label: tx.method, render: p => methodText(p.method), sortValue: p => p.method },
    { id: 'note', label: tx.note, render: p => p.note || '—', maxWidth: 220, className: 'text-gray-500 dark:text-gray-400' },
  ]

  if (role && !isOwner) {
    return <p className="py-16 text-center text-sm text-gray-500 dark:text-gray-400">{tx.ownerOnly}</p>
  }

  const selCls = cn(filterControlCls, 'w-auto')
  return (
    <div className="space-y-5">
      <h1 className="sr-only">{tx.title}</h1>

      <DataTable
        tableId="hr-oyliklar-tolovlar"
        rows={rows}
        columns={columns}
        getRowId={p => p.id}
        loading={loading && payments.length === 0}
        emptyIcon={Banknote}
        emptyText={tx.empty}
        totals
        resetKey={`${range?.from}|${range?.to}|${empFilter}|${kindFilter}`}
        actions={p => <RowActionButton kind="delete" label={tx.del} onClick={() => setRemoveId(p.id)} />}
        toolbarLeft={
          <>
            <button type="button" onClick={openAdd} className={toolbarPrimaryCls}><Plus className="h-4 w-4" /> {tx.add}</button>
            <DateRangeFilter value={range} onChange={setRange} />
            <select value={empFilter} onChange={e => setEmpFilter(e.target.value)} className={selCls}>
              <option value="all">{tx.allEmployees}</option>
              {emps.map(e => <option key={e.id} value={e.id}>{e.name}</option>)}
            </select>
            <select value={kindFilter} onChange={e => setKindFilter(e.target.value as 'all' | 'salary' | 'advance')} className={selCls}>
              <option value="all">{tx.allKinds}</option>
              <option value="salary">{tx.salary}</option>
              <option value="advance">{tx.advance}</option>
            </select>
          </>
        }
      />

      <Dialog open={open} onOpenChange={o => { if (!busy) setOpen(o) }}>
        <DialogContent className="max-h-[92vh] overflow-y-auto sm:max-w-md">
          <DialogHeader><DialogTitle>{tx.add}</DialogTitle></DialogHeader>
          <div className="space-y-4">
            <div>
              <span className={labelCls}>{tx.employee}</span>
              <SearchSelect value={form.employeeId} onChange={id => setForm(f => ({ ...f, employeeId: id }))} placeholder={tx.pickEmployee}
                options={emps.map(e => ({ value: e.id, label: e.name, sublabel: [e.position, e.department].filter(Boolean).join(' · ') }))} />
            </div>

            <div>
              <span className={labelCls}>{tx.kind}</span>
              <div className="flex gap-1 rounded-lg bg-gray-100 p-0.5 dark:bg-gray-800">
                {(['salary', 'advance'] as const).map(k => (
                  <button key={k} type="button" onClick={() => setForm(f => ({ ...f, kind: k }))} aria-pressed={form.kind === k}
                    className={cn('h-8 flex-1 rounded-md border px-2 text-[13px] font-medium transition-colors', form.kind === k ? 'border-gray-100 bg-white text-gray-900 shadow-sm dark:border-gray-700 dark:bg-gray-900 dark:text-gray-100' : 'border-transparent text-gray-500 hover:text-gray-900 dark:text-gray-400 dark:hover:text-gray-100')}>
                    {kindText(k)}
                  </button>
                ))}
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <label className="block">
                <span className={labelCls}>{tx.forMonth}</span>
                <input type="month" value={form.period} onChange={e => e.target.value && setForm(f => ({ ...f, period: e.target.value }))} className={inputCls} />
              </label>
              <label className="block">
                <span className={labelCls}>{tx.date2}</span>
                <DateInput value={form.paidOn} onChange={e => setForm(f => ({ ...f, paidOn: e.target.value }))} className={inputCls} />
              </label>
            </div>

            {form.employeeId && (
              <div className="rounded-lg bg-gray-50 px-3 py-2.5 text-xs text-gray-500 dark:bg-gray-800 dark:text-gray-400">
                {due
                  ? <>{tx.earned}: <b className="tabular-nums text-gray-900 dark:text-gray-100">{formatPrice(due.earned)}</b> · {tx.adv}: {formatPrice(due.advance)} · {tx.paid}: {formatPrice(due.paid)} · {tx.left}: <b className="tabular-nums text-gray-900 dark:text-gray-100">{formatPrice(due.balance)}</b></>
                  : tx.noCalc}
              </div>
            )}

            <label className="block">
              <span className={labelCls}>{tx.amount}</span>
              <NumberInput value={form.amount} onChange={e => setForm(f => ({ ...f, amount: e.target.value }))} className={inputCls} placeholder="0" />
            </label>

            <div>
              <span className={labelCls}>{tx.method}</span>
              <div className="flex gap-1 rounded-lg bg-gray-100 p-0.5 dark:bg-gray-800">
                {(['cash', 'card', 'transfer'] as const).map(m => (
                  <button key={m} type="button" onClick={() => setForm(f => ({ ...f, method: m }))} aria-pressed={form.method === m}
                    className={cn('h-8 flex-1 rounded-md border px-1.5 text-[12.5px] font-medium transition-colors', form.method === m ? 'border-gray-100 bg-white text-gray-900 shadow-sm dark:border-gray-700 dark:bg-gray-900 dark:text-gray-100' : 'border-transparent text-gray-500 hover:text-gray-900 dark:text-gray-400 dark:hover:text-gray-100')}>
                    {methodText(m)}
                  </button>
                ))}
              </div>
            </div>

            <input value={form.note} onChange={e => setForm(f => ({ ...f, note: e.target.value }))} placeholder={tx.note} className={inputCls} />
            <p className="text-[11px] text-gray-400 dark:text-gray-500">{tx.expenseNote}</p>
            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={() => setOpen(false)} disabled={busy}>{tx.cancel}</Button>
              <Button onClick={add} loading={busy} className="bg-slate-900 px-6 text-white hover:bg-slate-800">{tx.save}</Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      <Dialog open={!!removeId} onOpenChange={o => { if (!o && !busy) setRemoveId(null) }}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader><DialogTitle>{tx.delTitle}</DialogTitle></DialogHeader>
          <p className="text-sm text-gray-500 dark:text-gray-400">{tx.delText}</p>
          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={() => setRemoveId(null)} disabled={busy}>{tx.cancel}</Button>
            <Button variant="destructive" onClick={remove} loading={busy}>{tx.del}</Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  )
}
