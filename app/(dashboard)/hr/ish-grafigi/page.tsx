'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import { CalendarClock, Pencil } from 'lucide-react'
import type { SupabaseClient } from '@supabase/supabase-js'
import { toast } from '@/lib/toast'
import { createClient } from '@/lib/supabase/client'
import { untypedRpc } from '@/lib/approvals'
import { localYmd } from '@/lib/utils/date'
import { cn } from '@/lib/utils'
import { useCurrency } from '@/lib/currency/CurrencyContext'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { useSession } from '@/lib/session/SessionContext'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { SearchSelect } from '@/components/ui/SearchSelect'
import { Tabs, TabsList, TabsTrigger, TabsContent } from '@/components/ui/tabs'
import { DataTable, filterControlCls, type DataTableColumn } from '@/components/ui/data-table'

interface Emp { id: string; name: string; position: string }
interface Day {
  day: string; scheduled: boolean; planned_hours: number; std_hours: number; status: 'present' | 'absent' | 'off'
  check_in: string | null; check_out: string | null; hours: number; is_override: boolean; future: boolean; note: string | null
}
interface Pay {
  employee_id: string; name: string; position_name: string | null; department_name: string | null; pay_type: 'monthly' | 'daily' | 'hourly'
  rate: number; days_worked: number; hours: number; earned: number; bonus: number; penalty: number; advance: number; paid: number; balance: number
}

const DICT = {
  uz: { title: 'Ish grafigi', tabAtt: 'Davomat', tabPay: 'Hisob-kitob', employee: 'Xodim', pick: 'Xodimni tanlang', month: 'Oy', date: 'Kun', plan: 'Reja', state: 'Holat', in: 'Kelish', out: 'Ketish', hours: 'Soat', note: 'Izoh', present: 'Keldi', absent: 'Kelmadi', off: 'Dam', manual: "Qo'lda", edit: 'Tahrirlash', editDay: 'Kunni tahrirlash', save: 'Saqlash', cancel: 'Bekor qilish', reset: 'Rejaga qaytarish', saved: 'Saqlandi', badTime: "Ketish vaqti kelishdan keyin bo'lishi kerak", hint: "Har kun grafik bo'yicha avtomatik to'ladi. Xodim erta ketsa, kech kelsa yoki kelmasa, shu kunni qo'lda tahrirlang.", planned: 'Reja bo\'yicha', worked: 'Ishlangan', daysWorked: 'Ishlangan kun', dayNames: ['Du', 'Se', 'Cho', 'Pa', 'Ju', 'Sha', 'Ya'], monthly: 'Oylik', daily: 'Kunlik', hourly: 'Soatlik', rate: 'Stavka / oylik', payType: 'Turi', days: 'Kun', hrs: 'Soat', earned: 'Hisoblangan', adj: 'Mukofot / jarima', advance: 'Avans', paid: "To'langan", balance: 'Qoldiq', empty: 'Xodim topilmadi', ownerOnly: "Hisob-kitobni faqat egasi (owner) ko'ra oladi", payHint: "Oylik: reja soatiga nisbatan; kunlik: ishlangan kun \u00d7 stavka; soatlik: ishlangan soat \u00d7 stavka. Kelajak kunlar oylikda reja bo'yicha olinadi." },
  ru: { title: 'График работы', tabAtt: 'Посещаемость', tabPay: 'Расчёт', employee: 'Сотрудник', pick: 'Выберите сотрудника', month: 'Месяц', date: 'День', plan: 'План', state: 'Статус', in: 'Приход', out: 'Уход', hours: 'Часы', note: 'Примечание', present: 'Пришёл', absent: 'Не пришёл', off: 'Выходной', manual: 'Вручную', edit: 'Изменить', editDay: 'Изменить день', save: 'Сохранить', cancel: 'Отмена', reset: 'Вернуть по графику', saved: 'Сохранено', badTime: 'Время ухода должно быть позже прихода', hint: 'Каждый день заполняется по графику автоматически. Если сотрудник ушёл раньше, опоздал или не пришёл, измените этот день вручную.', planned: 'По плану', worked: 'Отработано', daysWorked: 'Отработано дней', dayNames: ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'], monthly: 'Оклад', daily: 'Посуточно', hourly: 'Почасово', rate: 'Ставка / оклад', payType: 'Тип', days: 'Дни', hrs: 'Часы', earned: 'Начислено', adj: 'Премии / штрафы', advance: 'Аванс', paid: 'Выплачено', balance: 'Остаток', empty: 'Сотрудники не найдены', ownerOnly: 'Расчёт видит только владелец', payHint: 'Оклад: по отношению к плановым часам; посуточно: дни \u00d7 ставка; почасово: часы \u00d7 ставка. Будущие дни для оклада берутся по плану.' },
  en: { title: 'Work schedule', tabAtt: 'Attendance', tabPay: 'Payroll', employee: 'Employee', pick: 'Choose an employee', month: 'Month', date: 'Day', plan: 'Plan', state: 'Status', in: 'In', out: 'Out', hours: 'Hours', note: 'Note', present: 'Present', absent: 'Absent', off: 'Day off', manual: 'Manual', edit: 'Edit', editDay: 'Edit day', save: 'Save', cancel: 'Cancel', reset: 'Back to schedule', saved: 'Saved', badTime: 'Out time must be after in time', hint: 'Every day fills in from the schedule. If someone leaves early, comes late or is absent, edit that day by hand.', planned: 'Planned', worked: 'Worked', daysWorked: 'Days worked', dayNames: ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'], monthly: 'Monthly', daily: 'Daily', hourly: 'Hourly', rate: 'Rate / salary', payType: 'Type', days: 'Days', hrs: 'Hours', earned: 'Earned', adj: 'Bonus / penalty', advance: 'Advance', paid: 'Paid', balance: 'Left', empty: 'No employees found', ownerOnly: 'Only the owner can see payroll', payHint: 'Monthly: against planned hours; daily: days \u00d7 rate; hourly: hours \u00d7 rate. Future days count on schedule for monthly pay.' },
} as const

const inputCls = 'w-full h-9 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 text-sm text-gray-900 dark:text-gray-100 placeholder:text-gray-400 dark:placeholder:text-gray-500 outline-none focus:border-gray-400 dark:focus:border-gray-500 transition-colors'
const labelCls = 'mb-1 block text-[13px] font-medium text-gray-700 dark:text-gray-300'
const hm = (t: string | null) => (t ? t.slice(0, 5) : '')
const r2 = (n: number) => Math.round(n * 100) / 100

export default function IshGrafigiPage() {
  const { language } = useLanguage()
  const tx = DICT[language as keyof typeof DICT] ?? DICT.uz
  const { formatPrice } = useCurrency()
  const isOwner = useSession().profile?.role === 'owner'

  const [tab, setTab] = useState('att')
  const [month, setMonth] = useState(() => localYmd().slice(0, 7))
  const [emps, setEmps] = useState<Emp[]>([])
  const [empId, setEmpId] = useState('')
  const [days, setDays] = useState<Day[]>([])
  const [pay, setPay] = useState<Pay[]>([])
  const [loading, setLoading] = useState(false)

  const [edit, setEdit] = useState<Day | null>(null)
  const [form, setForm] = useState({ status: 'present' as 'present' | 'absent', checkIn: '', checkOut: '', note: '' })
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    void (async () => {
      const supabase = createClient() as unknown as SupabaseClient
      const { data } = await supabase.from('employees_safe').select('id, first_name, last_name, position_name, status').neq('status', 'terminated').order('last_name')
      const list = ((data ?? []) as { id: string; first_name: string; last_name: string; position_name: string | null }[])
        .map(x => ({ id: x.id, name: `${x.last_name} ${x.first_name}`.trim(), position: x.position_name ?? '' }))
      setEmps(list)
      setEmpId(prev => prev || list[0]?.id || '')
    })()
  }, [])

  const loadDays = useCallback(async () => {
    if (!empId) { setDays([]); return }
    setLoading(true)
    const { data, error } = await untypedRpc(createClient(), 'attendance_month', { p_employee_id: empId, p_month: `${month}-01` })
    setLoading(false)
    if (error) { toast.error(error.message || 'Error'); return }
    setDays(((data ?? []) as Day[]).map(d => ({ ...d, hours: Number(d.hours), planned_hours: Number(d.planned_hours), std_hours: Number(d.std_hours) })))
  }, [empId, month])

  const loadPay = useCallback(async () => {
    if (!isOwner) return
    setLoading(true)
    const { data } = await untypedRpc(createClient(), 'payroll_month', { p_month: `${month}-01` })
    setLoading(false)
    setPay(((data ?? []) as Pay[]).map(r => ({ ...r, rate: Number(r.rate), days_worked: Number(r.days_worked), hours: Number(r.hours), earned: Number(r.earned), bonus: Number(r.bonus), penalty: Number(r.penalty), advance: Number(r.advance), paid: Number(r.paid), balance: Number(r.balance) })))
  }, [isOwner, month])

  useEffect(() => { if (tab === 'att') void loadDays() }, [tab, loadDays])
  useEffect(() => { if (tab === 'pay') void loadPay() }, [tab, loadPay])

  const summary = useMemo(() => ({
    planned: r2(days.reduce((s, d) => s + d.planned_hours, 0)),
    worked: r2(days.filter(d => !d.future).reduce((s, d) => s + d.hours, 0)),
    worked_days: days.filter(d => !d.future && d.hours > 0).length,
  }), [days])

  const dayName = (iso: string) => tx.dayNames[(new Date(`${iso}T00:00:00`).getDay() + 6) % 7]

  function openEdit(d: Day) {
    setEdit(d)
    setForm({ status: d.status === 'absent' ? 'absent' : 'present', checkIn: hm(d.check_in) || '09:00', checkOut: hm(d.check_out) || '18:00', note: d.note ?? '' })
  }

  async function save() {
    if (!edit) return
    if (form.status === 'present' && form.checkOut <= form.checkIn) { toast.error(tx.badTime); return }
    setBusy(true)
    const { error } = await untypedRpc(createClient(), 'set_attendance', {
      p_employee_id: empId, p_day: edit.day,
      p_data: { status: form.status, check_in: form.status === 'present' ? form.checkIn : null, check_out: form.status === 'present' ? form.checkOut : null, note: form.note },
    })
    setBusy(false)
    if (error) { toast.error(error.message || 'Error'); return }
    toast.success(tx.saved)
    setEdit(null)
    void loadDays()
  }

  async function reset() {
    if (!edit) return
    setBusy(true)
    const { error } = await untypedRpc(createClient(), 'clear_attendance', { p_employee_id: empId, p_day: edit.day })
    setBusy(false)
    if (error) { toast.error(error.message || 'Error'); return }
    toast.success(tx.saved)
    setEdit(null)
    void loadDays()
  }

  const typeText = (t: string) => (t === 'daily' ? tx.daily : t === 'hourly' ? tx.hourly : tx.monthly)
  const payCols: DataTableColumn<Pay>[] = [
    { id: 'name', label: tx.employee, render: r => <span className="font-medium text-gray-900 dark:text-gray-100">{r.name}</span>, sortValue: r => r.name, hideable: false, maxWidth: 240 },
    { id: 'position', label: 'Lavozim', render: r => r.position_name || '—', sortValue: r => r.position_name ?? '', maxWidth: 180, defaultVisible: false },
    { id: 'type', label: tx.payType, render: r => typeText(r.pay_type), sortValue: r => r.pay_type },
    { id: 'rate', label: tx.rate, align: 'right', render: r => formatPrice(r.rate), sortValue: r => r.rate, className: 'tabular-nums' },
    { id: 'days', label: tx.days, align: 'right', render: r => r.days_worked, sortValue: r => r.days_worked, className: 'tabular-nums' },
    { id: 'hours', label: tx.hrs, align: 'right', render: r => r.hours, sortValue: r => r.hours, className: 'tabular-nums' },
    { id: 'earned', label: tx.earned, align: 'right', render: r => formatPrice(r.earned), sortValue: r => r.earned, className: 'tabular-nums font-medium text-gray-900 dark:text-gray-100', sum: rs => formatPrice(rs.reduce((s, r) => s + r.earned, 0)) },
    {
      id: 'adj', label: tx.adj, align: 'right', sortValue: r => r.bonus - r.penalty, className: 'tabular-nums',
      render: r => <span className={r.bonus - r.penalty < 0 ? 'text-red-600 dark:text-red-400' : r.bonus - r.penalty > 0 ? 'text-green-600 dark:text-green-400' : ''}>{formatPrice(r2(r.bonus - r.penalty))}</span>,
    },
    { id: 'advance', label: tx.advance, align: 'right', render: r => formatPrice(r.advance), sortValue: r => r.advance, className: 'tabular-nums', sum: rs => formatPrice(rs.reduce((s, r) => s + r.advance, 0)) },
    { id: 'paid', label: tx.paid, align: 'right', render: r => formatPrice(r.paid), sortValue: r => r.paid, className: 'tabular-nums', sum: rs => formatPrice(rs.reduce((s, r) => s + r.paid, 0)) },
    {
      id: 'balance', label: tx.balance, align: 'right', sortValue: r => r.balance, className: 'tabular-nums font-medium',
      render: r => <span className={r.balance > 0 ? 'text-red-600 dark:text-red-400' : 'text-green-600 dark:text-green-400'}>{formatPrice(r.balance)}</span>,
      sum: rs => formatPrice(rs.reduce((s, r) => s + r.balance, 0)),
    },
  ]

  const monthInput = (
    <input type="month" value={month} onChange={e => e.target.value && setMonth(e.target.value)} aria-label={tx.month} className={cn(filterControlCls, 'w-40')} />
  )

  return (
    <div className="space-y-5">
      <h1 className="text-xl font-semibold text-gray-900 dark:text-gray-100">{tx.title}</h1>

      <Tabs value={tab} onValueChange={setTab}>
        <TabsList variant="underline">
          <TabsTrigger value="att">{tx.tabAtt}</TabsTrigger>
          {isOwner && <TabsTrigger value="pay">{tx.tabPay}</TabsTrigger>}
        </TabsList>

        <TabsContent value="att" className="mt-4 space-y-4">
          <div className="flex flex-wrap items-end gap-3">
            <div className="w-72 max-w-full">
              <span className={labelCls}>{tx.employee}</span>
              <SearchSelect value={empId} onChange={setEmpId} placeholder={tx.pick}
                options={emps.map(e => ({ value: e.id, label: e.name, sublabel: e.position }))} />
            </div>
            <div>
              <span className={labelCls}>{tx.month}</span>
              {monthInput}
            </div>
            <div className="ml-auto flex gap-4 text-sm text-gray-500 dark:text-gray-400">
              <span>{tx.planned}: <b className="tabular-nums text-gray-900 dark:text-gray-100">{summary.planned}</b></span>
              <span>{tx.worked}: <b className="tabular-nums text-gray-900 dark:text-gray-100">{summary.worked}</b></span>
              <span>{tx.daysWorked}: <b className="tabular-nums text-gray-900 dark:text-gray-100">{summary.worked_days}</b></span>
            </div>
          </div>
          <p className="text-xs text-gray-400 dark:text-gray-500">{tx.hint}</p>

          <div className="overflow-x-auto rounded-xl border border-gray-100 bg-white shadow-sm dark:border-gray-800 dark:bg-gray-900">
            {days.length === 0 ? (
              <div className="flex flex-col items-center gap-2 py-12 text-sm text-gray-400 dark:text-gray-500">
                <CalendarClock className="h-6 w-6" />{loading ? '...' : tx.empty}
              </div>
            ) : (
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-gray-100 text-left text-xs font-medium text-gray-500 dark:border-gray-800 dark:text-gray-400">
                    <th className="px-4 py-3">{tx.date}</th><th className="px-3 py-3">{tx.plan}</th><th className="px-3 py-3">{tx.state}</th>
                    <th className="px-3 py-3">{tx.in}</th><th className="px-3 py-3">{tx.out}</th><th className="px-3 py-3 text-right">{tx.hours}</th>
                    <th className="px-3 py-3">{tx.note}</th><th className="px-3 py-3" />
                  </tr>
                </thead>
                <tbody>
                  {days.map(d => (
                    <tr key={d.day} className={cn('border-b border-gray-50 last:border-0 dark:border-gray-800/60', d.future && 'text-gray-400 dark:text-gray-500', !d.scheduled && !d.is_override && 'bg-gray-50/60 dark:bg-gray-800/30')}>
                      <td className="px-4 py-2.5 tabular-nums">{d.day.slice(8)}.{d.day.slice(5, 7)} <span className="text-gray-400">{dayName(d.day)}</span></td>
                      <td className="px-3 py-2.5 tabular-nums text-gray-500 dark:text-gray-400">{d.scheduled ? `${d.planned_hours} ${tx.hours.toLowerCase()}` : tx.off}</td>
                      <td className="px-3 py-2.5">
                        {d.status === 'absent'
                          ? <span className="rounded-full bg-red-100 px-2 py-0.5 text-xs text-red-700 dark:bg-red-900/30 dark:text-red-400">{tx.absent}</span>
                          : d.status === 'off'
                            ? <span className="text-xs text-gray-400">{tx.off}</span>
                            : <span className="rounded-full bg-green-100 px-2 py-0.5 text-xs text-green-700 dark:bg-green-900/30 dark:text-green-400">{tx.present}</span>}
                        {d.is_override && <span className="ml-1.5 text-[11px] text-gray-400">{tx.manual}</span>}
                      </td>
                      <td className="px-3 py-2.5 tabular-nums">{hm(d.check_in) || '—'}</td>
                      <td className="px-3 py-2.5 tabular-nums">{hm(d.check_out) || '—'}</td>
                      <td className="px-3 py-2.5 text-right tabular-nums font-medium">{d.hours}</td>
                      <td className="max-w-[200px] truncate px-3 py-2.5 text-gray-500 dark:text-gray-400">{d.note || ''}</td>
                      <td className="px-3 py-2.5 text-right">
                        <button type="button" onClick={() => openEdit(d)} aria-label={tx.edit} title={tx.edit} className="p-1.5 text-gray-400 hover:text-gray-900 dark:hover:text-gray-100"><Pencil className="h-4 w-4" /></button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </TabsContent>

        {isOwner && (
          <TabsContent value="pay" className="mt-4 space-y-3">
            <DataTable
              tableId="hr-hisob-kitob"
              rows={pay}
              columns={payCols}
              getRowId={r => r.employee_id}
              loading={loading && pay.length === 0}
              emptyIcon={CalendarClock}
              emptyText={tx.empty}
              totals
              resetKey={month}
              toolbarLeft={monthInput}
            />
            <p className="text-xs text-gray-400 dark:text-gray-500">{tx.payHint}</p>
          </TabsContent>
        )}
      </Tabs>

      <Dialog open={!!edit} onOpenChange={o => { if (!o && !busy) setEdit(null) }}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader><DialogTitle>{tx.editDay}{edit ? ` · ${edit.day.slice(8)}.${edit.day.slice(5, 7)}` : ''}</DialogTitle></DialogHeader>
          {edit && (
            <div className="space-y-4">
              <div className="flex gap-1 rounded-lg bg-gray-100 p-0.5 dark:bg-gray-800">
                {(['present', 'absent'] as const).map(k => (
                  <button key={k} type="button" onClick={() => setForm(f => ({ ...f, status: k }))} aria-pressed={form.status === k}
                    className={cn('h-8 flex-1 rounded-md border px-2 text-[13px] font-medium transition-colors', form.status === k ? 'border-gray-100 bg-white text-gray-900 shadow-sm dark:border-gray-700 dark:bg-gray-900 dark:text-gray-100' : 'border-transparent text-gray-500 hover:text-gray-900 dark:text-gray-400 dark:hover:text-gray-100')}>
                    {k === 'present' ? tx.present : tx.absent}
                  </button>
                ))}
              </div>
              {form.status === 'present' && (
                <div className="grid grid-cols-2 gap-3">
                  <label className="block"><span className={labelCls}>{tx.in}</span><input type="time" value={form.checkIn} onChange={e => setForm(f => ({ ...f, checkIn: e.target.value }))} className={inputCls} /></label>
                  <label className="block"><span className={labelCls}>{tx.out}</span><input type="time" value={form.checkOut} onChange={e => setForm(f => ({ ...f, checkOut: e.target.value }))} className={inputCls} /></label>
                </div>
              )}
              <input value={form.note} onChange={e => setForm(f => ({ ...f, note: e.target.value }))} placeholder={tx.note} className={inputCls} />
              <div className="flex items-center justify-between gap-2">
                {edit.is_override ? <Button variant="outline" onClick={reset} disabled={busy}>{tx.reset}</Button> : <span />}
                <div className="flex gap-2">
                  <Button variant="outline" onClick={() => setEdit(null)} disabled={busy}>{tx.cancel}</Button>
                  <Button onClick={save} loading={busy} className="bg-slate-900 px-6 text-white hover:bg-slate-800">{tx.save}</Button>
                </div>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  )
}
