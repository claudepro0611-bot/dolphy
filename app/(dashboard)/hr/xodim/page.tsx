'use client'

import { NumberInput } from '@/components/ui/NumberInput'
import { useState, useMemo, useCallback, useEffect } from 'react'
import { localYmd } from '@/lib/utils/date'
import { UserPlus, Users, ArrowLeft } from 'lucide-react'
import { toast } from '@/lib/toast'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { Tabs, TabsList, TabsTrigger, TabsContent } from '@/components/ui/tabs'
import { Button } from '@/components/ui/button'
import { MiniBadge } from '@/components/ui/MiniBadge'
import { SearchSelect } from '@/components/ui/SearchSelect'
import { DataTable, FilterSearchInput, RowActionButton, filterControlCls, toolbarPrimaryCls, type DataTableColumn, type DataTableFilter } from '@/components/ui/data-table'
import { createClient } from '@/lib/supabase/client'
import { readPageCache, writePageCache } from '@/lib/pageCache'
import { getCompanyId } from '@/lib/supabase/helpers'
import { formatDate, formatDateTime, formatPhone } from '@/lib/utils/formatters'
import { cn } from '@/lib/utils'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { useCurrency } from '@/lib/currency/CurrencyContext'
import type { Employee, PositionHistoryEntry, RewardPenaltyEntry } from '@/lib/types'
import { DateInput } from '@/components/ui/date-input'
import { untypedRpc } from '@/lib/approvals'
import { useSession } from '@/lib/session/SessionContext'

const emptyForm = {
  firstName: '', lastName: '', phone: '', birthDate: '',
  positionId: '', positionName: '', departmentId: '', departmentName: '',
  salary: '', startDate: '', address: '', status: 'active' as Employee['status'],
  payType: 'monthly' as PayType, rate: '', workStart: '09:00', workEnd: '18:00', workDays: [1, 2, 3, 4, 5, 6] as number[],
}

type PayType = 'monthly' | 'daily' | 'hourly'
type EmployeeItem = Employee & { createdAt: string; payType?: PayType; rate?: number; workStart?: string; workEnd?: string; workDays?: number[] }
type StatusFilter = 'all' | Employee['status']

interface EmployeeRow {
  id: string
  first_name: string
  last_name: string
  phone: string | null
  birth_date: string | null
  address: string | null
  position_id: string | null
  position_name: string | null
  department_id: string | null
  department_name: string | null
  salary: number
  start_date: string
  photo_url: string | null
  status: Employee['status']
  created_at: string | null
  pay_type?: PayType | null
  rate?: number | null
  work_start?: string | null
  work_end?: string | null
  work_days?: number[] | null
}

function mapEmployee(row: EmployeeRow): EmployeeItem {
  return {
    id: row.id,
    firstName: row.first_name,
    lastName: row.last_name,
    phone: row.phone ?? '',
    birthDate: row.birth_date ?? '',
    address: row.address ?? '',
    positionId: row.position_id ?? '',
    positionName: row.position_name ?? '',
    departmentId: row.department_id ?? '',
    departmentName: row.department_name ?? '',
    salary: Number(row.salary),
    startDate: row.start_date,
    photoUrl: row.photo_url ?? '',
    status: row.status,
    history: [],
    createdAt: row.created_at ?? '',
    payType: row.pay_type ?? 'monthly',
    rate: Number(row.rate) || 0,
    workStart: (row.work_start ?? '09:00').slice(0, 5),
    workEnd: (row.work_end ?? '18:00').slice(0, 5),
    workDays: row.work_days ?? [1, 2, 3, 4, 5, 6],
  }
}

interface PositionHistoryRow {
  id: string
  date: string
  position_name: string | null
  department_name: string | null
  salary: number
  note: string | null
}

function mapHistory(row: PositionHistoryRow): PositionHistoryEntry {
  return {
    id: row.id,
    date: row.date,
    positionName: row.position_name ?? '',
    departmentName: row.department_name ?? '',
    salary: Number(row.salary),
    note: row.note ?? '',
  }
}

interface RewardPenaltyRow {
  id: string
  employee_id: string
  employee_name: string | null
  department_name: string | null
  type: RewardPenaltyEntry['type']
  type_id: string | null
  type_name: string | null
  amount: number
  date: string
  note: string | null
}

function mapRewardPenalty(row: RewardPenaltyRow): RewardPenaltyEntry {
  return {
    id: row.id,
    employeeId: row.employee_id,
    employeeName: row.employee_name ?? '',
    departmentName: row.department_name ?? '',
    type: row.type,
    typeId: row.type_id ?? '',
    typeName: row.type_name ?? '',
    amount: Number(row.amount),
    date: row.date,
    note: row.note ?? '',
  }
}

interface PositionOption {
  id: string
  name: string
  departmentId: string
  departmentName: string
}

/** Department with its manager: the employee list's "Manager" column is the head of the employee's department. */
interface DepartmentLite {
  id: string
  name: string
  managerId: string
  managerName: string
}

const labelCls = 'block text-[13px] font-medium text-gray-700 dark:text-gray-300 mb-1'
const inputCls = 'w-full h-9 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 text-sm text-gray-900 dark:text-gray-100 placeholder:text-gray-400 dark:placeholder:text-gray-500 outline-none focus:border-gray-400 dark:focus:border-gray-500 transition-colors'
const segBtnCls = (active: boolean) => cn(
  'flex-1 h-8 rounded-md px-2 text-[13px] font-medium border transition-colors',
  active
    ? 'bg-white dark:bg-gray-900 shadow-sm border-gray-100 dark:border-gray-700 text-gray-900 dark:text-gray-100'
    : 'border-transparent text-gray-500 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100',
)

const EDIT_DICT = {
  uz: { payTitle: 'Ish haqi va grafik', payType: 'Ish haqi turi', monthly: 'Oylik', daily: 'Kunlik', hourly: 'Soatlik', dailyRate: 'Kunlik stavka', hourlyRate: 'Soatlik stavka', start: 'Ish boshlanishi', end: 'Ish tugashi', days: 'Ish kunlari', dayNames: ['Du', 'Se', 'Cho', 'Pa', 'Ju', 'Sha', 'Ya'], badSchedule: "Ish vaqti va ish kunlarini to'g'ri kiriting", payFail: "Grafik saqlanmadi, qayta urinib ko'ring", title: 'Xodimni tahrirlash', saved: "Xodim ma'lumotlari saqlandi", edit: 'Tahrirlash' },
  ru: { payTitle: 'Оплата и график', payType: 'Тип оплаты', monthly: 'Оклад', daily: 'Посуточно', hourly: 'Почасово', dailyRate: 'Ставка за день', hourlyRate: 'Ставка за час', start: 'Начало работы', end: 'Конец работы', days: 'Рабочие дни', dayNames: ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'], badSchedule: 'Укажите корректное время и рабочие дни', payFail: 'График не сохранён, повторите', title: 'Редактирование сотрудника', saved: 'Данные сотрудника сохранены', edit: 'Редактировать' },
  en: { payTitle: 'Pay and schedule', payType: 'Pay type', monthly: 'Monthly', daily: 'Daily', hourly: 'Hourly', dailyRate: 'Daily rate', hourlyRate: 'Hourly rate', start: 'Work starts', end: 'Work ends', days: 'Work days', dayNames: ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'], badSchedule: 'Enter valid work hours and days', payFail: 'Schedule was not saved, try again', title: 'Edit employee', saved: 'Employee saved', edit: 'Edit' },
} as const

export default function XodimPage() {
  const { t, language } = useLanguage()
  const tEdit = EDIT_DICT[language as keyof typeof EDIT_DICT] ?? EDIT_DICT.uz
  const { formatPrice } = useCurrency()
  const [employees, setEmployees] = useState<EmployeeItem[]>([])
  const [positions, setPositions] = useState<PositionOption[]>([])
  const [departments, setDepartments] = useState<DepartmentLite[]>([])
  const [rewardPenalties, setRewardPenalties] = useState<RewardPenaltyEntry[]>([])
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [selected, setSelected] = useState<Employee | null>(null)
  const [detailTab, setDetailTab] = useState('info')
  const [isDetailOpen, setIsDetailOpen] = useState(false)
  // The create form is a full-page view (like the Dilbah HR module), not a modal.
  const [isCreating, setIsCreating] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const isOwner = useSession().profile?.role === 'owner'
  const [form, setForm] = useState(emptyForm)
  const [search, setSearch] = useState('')
  const [departmentFilter, setDepartmentFilter] = useState('all')
  const [positionFilter, setPositionFilter] = useState('all')
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')

  const fetchData = useCallback(async () => {
    // Last data: shown at once on return, refreshed in the background.
    const cached = readPageCache<{ employees: EmployeeItem[]; positions: PositionOption[]; departments?: DepartmentLite[]; rewardPenalties: RewardPenaltyEntry[] }>('hr/xodim')
    if (cached) {
      setEmployees(cached.employees)
      setPositions(cached.positions)
      setDepartments(cached.departments ?? [])
      setRewardPenalties(cached.rewardPenalties)
      setLoading(false)
    } else setLoading(true)
    const supabase = createClient()
    const [
      { data: empRows, error: empError },
      { data: posRows, error: posError },
      { data: rpRows, error: rpError },
      { data: deptRows, error: deptError },
    ] = await Promise.all([
      supabase.from('employees_safe').select('*').order('created_at', { ascending: false }),
      supabase.from('positions').select('id, name, department_id, department_name').order('name'),
      supabase.from('reward_penalty_entries').select('*'),
      supabase.from('departments').select('id, name, manager_id, manager_name').order('name'),
    ])

    if (empError || posError || rpError || deptError) {
      toast.error(t('common.error'))
      setLoading(false)
      return
    }

    const empList = (empRows as EmployeeRow[]).map(mapEmployee)
    const posList: PositionOption[] = (posRows as { id: string; name: string; department_id: string | null; department_name: string | null }[]).map(p => ({
      id: p.id, name: p.name, departmentId: p.department_id ?? '', departmentName: p.department_name ?? '',
    }))
    const deptList: DepartmentLite[] = (deptRows as { id: string; name: string; manager_id: string | null; manager_name: string | null }[]).map(d => ({
      id: d.id, name: d.name, managerId: d.manager_id ?? '', managerName: d.manager_name ?? '',
    }))
    const rpList = (rpRows as RewardPenaltyRow[]).map(mapRewardPenalty)
    setEmployees(empList)
    setPositions(posList)
    setDepartments(deptList)
    setRewardPenalties(rpList)
    writePageCache('hr/xodim', { employees: empList, positions: posList, departments: deptList, rewardPenalties: rpList })
    setLoading(false)
  }, [t])

  useEffect(() => {
    fetchData()
  }, [fetchData])

  const departmentById = useMemo(() => new Map(departments.map(d => [d.id, d])), [departments])

  function managerOf(e: EmployeeItem) {
    const dep = departmentById.get(e.departmentId)
    if (!dep || !dep.managerName || dep.managerId === e.id) return ''
    return dep.managerName
  }

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    const qDigits = q.replace(/\D/g, '')
    return employees.filter(e =>
      (statusFilter === 'all' || e.status === statusFilter) &&
      (departmentFilter === 'all' || e.departmentId === departmentFilter) &&
      (positionFilter === 'all' || e.positionId === positionFilter) &&
      (!q || `${e.firstName} ${e.lastName}`.toLowerCase().includes(q) || `${e.lastName} ${e.firstName}`.toLowerCase().includes(q) || (!!qDigits && e.phone.replace(/\D/g, '').includes(qDigits))),
    )
  }, [employees, search, departmentFilter, positionFilter, statusFilter])

  const positionOptions = useMemo(() =>
    positions.map(p => ({ value: p.id, label: p.name, sublabel: p.departmentName })),
    [positions],
  )

  const employeeRewardsPenalties = useMemo(() => {
    if (!selected) return []
    return rewardPenalties
      .filter(rp => rp.employeeId === selected.id)
      .sort((a, b) => b.date.localeCompare(a.date))
  }, [selected, rewardPenalties])

  const rpTotals = useMemo(() => {
    const totalReward = employeeRewardsPenalties.filter(rp => rp.type === 'reward').reduce((s, rp) => s + rp.amount, 0)
    const totalPenalty = employeeRewardsPenalties.filter(rp => rp.type === 'penalty').reduce((s, rp) => s + rp.amount, 0)
    return { totalReward, totalPenalty, net: totalReward - totalPenalty }
  }, [employeeRewardsPenalties])

  function initials(first: string, last: string) {
    return `${first[0] ?? ''}${last[0] ?? ''}`.toUpperCase()
  }

  async function openDetail(e: Employee) {
    setSelected(e)
    setDetailTab('info')
    setIsDetailOpen(true)
    const supabase = createClient()
    const { data, error } = await supabase
      .from('position_history_safe')
      .select('*')
      .eq('employee_id', e.id)
      .order('date', { ascending: false })
    if (!error) {
      setSelected({ ...e, history: (data as PositionHistoryRow[]).map(mapHistory) })
    }
  }

  function openAdd() {
    setForm(emptyForm)
    setEditingId(null)
    setIsCreating(true)
  }

  function openEdit(e: Employee & Partial<EmployeeItem>) {
    setForm({
      firstName: e.firstName, lastName: e.lastName, phone: e.phone, birthDate: e.birthDate,
      positionId: e.positionId, positionName: e.positionName, departmentId: e.departmentId, departmentName: e.departmentName,
      salary: isOwner ? String(e.salary) : '', startDate: e.startDate, address: e.address, status: e.status,
      payType: e.payType ?? 'monthly', rate: isOwner && e.rate ? String(e.rate) : '',
      workStart: e.workStart ?? '09:00', workEnd: e.workEnd ?? '18:00', workDays: e.workDays ?? [1, 2, 3, 4, 5, 6],
    })
    setEditingId(e.id)
    setIsDetailOpen(false)
    setIsCreating(true)
  }

  async function addEmployee() {
    if (!form.firstName.trim() || !form.lastName.trim() || !form.phone.trim() || !form.positionId || (!editingId && form.payType === 'monthly' && !form.salary)) {
      toast.error(t('hr.xodim.toasts.requiredError'))
      return
    }
    if (form.workEnd <= form.workStart || form.workDays.length === 0) {
      toast.error(tEdit.badSchedule)
      toast.error(t('hr.xodim.toasts.requiredError'))
      return
    }
    setSaving(true)
    const supabase = createClient()
    const companyId = await getCompanyId(supabase)
    if (!companyId) { setSaving(false); toast.error(t('common.error')); return }
    const startDate = form.startDate || localYmd()
    const data = {
        first_name: form.firstName,
        last_name: form.lastName,
        phone: form.phone,
        birth_date: form.birthDate || null,
        address: form.address,
        position_id: form.positionId || null,
        position_name: form.positionName,
        department_id: form.departmentId || null,
        department_name: form.departmentName,
        // Only the owner sees (and can change) the salary; for others it is left as it is.
        ...(editingId && !isOwner ? {} : { salary: Number(form.salary) || 0 }),
        start_date: startDate,
        status: form.status,
    }
    const { data: created, error: empError } = editingId
      ? await untypedRpc(supabase, 'update_employee', { p_id: editingId, p_data: data })
      : await supabase.rpc('create_employee', { p_data: data })

    if (empError) {
      setSaving(false)
      toast.error(t('common.error'))
      return
    }

    // Schedule for everyone with the HR permission; pay type and rate only the owner can set.
    const employeeId = editingId ?? (created as unknown as string)
    const { error: payError } = await untypedRpc(supabase, 'set_employee_pay', {
      p_id: employeeId,
      p_data: {
        work_start: form.workStart, work_end: form.workEnd, work_days: form.workDays,
        ...(isOwner ? { pay_type: form.payType, rate: Number(form.rate) || 0 } : {}),
      },
    })
    if (payError) toast.error(tEdit.payFail)

    setSaving(false)
    setIsCreating(false)
    setEditingId(null)
    toast.success(editingId ? tEdit.saved : t('hr.xodim.toasts.addSuccess'))
    fetchData()
  }

  const fullName = (e: EmployeeItem) => `${e.lastName} ${e.firstName}`.trim()
  const statusText = (e: EmployeeItem) => (e.status === 'active' ? t('status.active') : e.status === 'on-leave' ? t('status.onLeave') : t('status.terminated'))

  const columns: DataTableColumn<EmployeeItem>[] = [
    {
      id: 'fullName', label: t('hr.list.fullName'), sortValue: fullName, title: fullName, hideable: false,
      render: e => (
        <div className="flex items-center gap-2.5">
          <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-gray-100 dark:bg-gray-800 text-[10.5px] font-semibold text-gray-600 dark:text-gray-300">
            {initials(e.firstName, e.lastName)}
          </div>
          <span className="truncate max-w-[260px] font-medium text-gray-900 dark:text-gray-100">{fullName(e)}</span>
        </div>
      ),
    },
    { id: 'department', label: t('hr.list.department'), render: e => e.departmentName || '—', sortValue: e => e.departmentName, maxWidth: 220 },
    { id: 'position', label: t('hr.list.position'), render: e => e.positionName || '—', sortValue: e => e.positionName, maxWidth: 220 },
    { id: 'manager', label: t('hr.list.manager'), render: e => managerOf(e) || '—', sortValue: managerOf, maxWidth: 220 },
    { id: 'phone', label: t('hr.list.phone'), render: e => (e.phone ? formatPhone(e.phone) : '—'), sortValue: e => e.phone, defaultVisible: false, className: 'tabular-nums text-gray-500 dark:text-gray-400' },
    { id: 'hireDate', label: t('hr.list.hireDate'), render: e => (e.startDate ? formatDate(e.startDate) : '—'), sortValue: e => e.startDate, defaultVisible: false, className: 'tabular-nums text-gray-500 dark:text-gray-400' },
    { id: 'birthDate', label: t('hr.list.birthDate'), render: e => (e.birthDate ? formatDate(e.birthDate) : '—'), sortValue: e => e.birthDate, defaultVisible: false, className: 'tabular-nums text-gray-500 dark:text-gray-400' },
    { id: 'salary', label: t('hr.list.salary'), align: 'right', render: e => formatPrice(e.salary), sortValue: e => e.salary, defaultVisible: false, className: 'tabular-nums font-medium text-gray-900 dark:text-gray-100' },
    { id: 'status', label: t('dataTable.status'), render: e => <MiniBadge status={e.status} />, title: statusText, sortValue: statusText, defaultVisible: false },
    { id: 'address', label: t('hr.list.address'), render: e => e.address || '—', maxWidth: 260, defaultVisible: false, className: 'text-gray-500 dark:text-gray-400' },
    { id: 'created', label: t('hr.list.created'), render: e => (e.createdAt ? formatDateTime(e.createdAt) : '—'), sortValue: e => e.createdAt, defaultVisible: false, className: 'tabular-nums text-gray-500 dark:text-gray-400' },
  ]

  const filters: DataTableFilter[] = [
    { id: 'search', label: t('dataTable.search'), wide: true, render: () => <FilterSearchInput value={search} onChange={setSearch} placeholder={t('hr.list.searchEmployee')} /> },
    {
      id: 'department', label: t('hr.list.department'), render: () => (
        <select value={departmentFilter} onChange={e => setDepartmentFilter(e.target.value)} className={filterControlCls}>
          <option value="all">{t('hr.list.allDepartments')}</option>
          {departments.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}
        </select>
      ),
    },
    {
      id: 'position', label: t('hr.list.position'), render: () => (
        <select value={positionFilter} onChange={e => setPositionFilter(e.target.value)} className={filterControlCls}>
          <option value="all">{t('hr.list.allPositions')}</option>
          {positions.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
      ),
    },
    {
      id: 'status', label: t('dataTable.status'), render: () => (
        <select value={statusFilter} onChange={e => setStatusFilter(e.target.value as StatusFilter)} className={filterControlCls}>
          <option value="all">{t('dataTable.all')}</option>
          <option value="active">{t('status.active')}</option>
          <option value="on-leave">{t('status.onLeave')}</option>
          <option value="terminated">{t('status.terminated')}</option>
        </select>
      ),
    },
  ]

  const filtersActive = !!search || departmentFilter !== 'all' || positionFilter !== 'all' || statusFilter !== 'all'

  return (
    <div className="space-y-5">
      {isCreating ? (
        <>
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => { setIsCreating(false); setEditingId(null) }}
              aria-label={t('common.back')}
              title={t('common.back')}
              className="flex h-9 w-9 items-center justify-center rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 text-gray-500 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-800 hover:text-gray-900 dark:hover:text-gray-100 transition-colors"
            >
              <ArrowLeft className="h-4 w-4" />
            </button>
            <h1 className="text-xl font-semibold text-gray-900 dark:text-gray-100">{editingId ? tEdit.title : t('hr.list.newEmployee')}</h1>
          </div>

          <div className="rounded-xl bg-white dark:bg-gray-900 border border-gray-100 dark:border-gray-800 shadow-sm p-6 space-y-6">
            <section>
              <h2 className="mb-3 text-sm font-semibold text-gray-900 dark:text-gray-100">{t('hr.list.mainInfo')}</h2>
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
                <div>
                  <label className={labelCls}>{t('hr.xodim.modal.firstName')}</label>
                  <input value={form.firstName} onChange={e => setForm(f => ({ ...f, firstName: e.target.value }))} className={inputCls} placeholder={t('hr.xodim.modal.firstNamePlaceholder')} />
                </div>
                <div>
                  <label className={labelCls}>{t('hr.xodim.modal.lastName')}</label>
                  <input value={form.lastName} onChange={e => setForm(f => ({ ...f, lastName: e.target.value }))} className={inputCls} placeholder={t('hr.xodim.modal.lastNamePlaceholder')} />
                </div>
                <div>
                  <label className={labelCls}>{t('hr.xodim.modal.birthDate')}</label>
                  <DateInput value={form.birthDate} onChange={e => setForm(f => ({ ...f, birthDate: e.target.value }))} className={inputCls} />
                </div>
                <div>
                  <label className={labelCls}>{t('hr.xodim.modal.phone')}</label>
                  <input value={form.phone} onChange={e => setForm(f => ({ ...f, phone: e.target.value }))} className={inputCls} placeholder={t('hr.xodim.modal.phonePlaceholder')} />
                </div>
                <div className="sm:col-span-2">
                  <label className={labelCls}>{t('hr.xodim.modal.address')}</label>
                  <input value={form.address} onChange={e => setForm(f => ({ ...f, address: e.target.value }))} className={inputCls} placeholder={t('hr.xodim.modal.addressPlaceholder')} />
                </div>
              </div>
            </section>

            <section className="border-t border-gray-100 dark:border-gray-800 pt-6">
              <h2 className="mb-3 text-sm font-semibold text-gray-900 dark:text-gray-100">{t('hr.list.workInfo')}</h2>
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
                <div>
                  <label className={labelCls}>{t('hr.list.hireDate')}</label>
                  <DateInput value={form.startDate} onChange={e => setForm(f => ({ ...f, startDate: e.target.value }))} className={inputCls} />
                </div>
                <div className="lg:col-span-2">
                  <label className={labelCls}>{t('hr.xodim.modal.statusLabel')}</label>
                  <div className="flex gap-1 rounded-lg bg-gray-100 dark:bg-gray-800 p-0.5 [&>button]:whitespace-nowrap">
                    {(['active', 'on-leave', 'terminated'] as const).map(s => (
                      <button key={s} type="button" onClick={() => setForm(f => ({ ...f, status: s }))} className={segBtnCls(form.status === s)}>
                        {s === 'active' ? t('status.active') : s === 'on-leave' ? t('status.onLeave') : t('status.terminated')}
                      </button>
                    ))}
                  </div>
                </div>
                <div>
                  <label className={labelCls}>{t('hr.xodim.modal.position')}</label>
                  <SearchSelect
                    options={positionOptions}
                    value={form.positionId}
                    onChange={v => {
                      const pos = positions.find(p => p.id === v)
                      setForm(f => ({
                        ...f,
                        positionId: v,
                        positionName: pos?.name ?? '',
                        departmentId: pos?.departmentId ?? '',
                        departmentName: pos?.departmentName ?? '',
                      }))
                    }}
                    placeholder={t('hr.xodim.modal.positionPlaceholder')}
                  />
                </div>
                <div>
                  <label className={labelCls}>{t('hr.xodim.modal.department')}</label>
                  <input value={form.departmentName} readOnly className={cn(inputCls, 'bg-gray-50 dark:bg-gray-800 text-gray-500 dark:text-gray-400')} />
                </div>
                <div>
                  <label className={labelCls}>{t('hr.xodim.modal.salary')}</label>
                  <NumberInput value={form.salary} onChange={e => setForm(f => ({ ...f, salary: e.target.value }))} className={inputCls} placeholder="3000000" disabled={!!editingId && !isOwner} />
                </div>
              </div>
            </section>

            <section className="border-t border-gray-100 dark:border-gray-800 pt-6">
              <h2 className="mb-3 text-sm font-semibold text-gray-900 dark:text-gray-100">{tEdit.payTitle}</h2>
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
                {isOwner && (
                  <div className="lg:col-span-2">
                    <label className={labelCls}>{tEdit.payType}</label>
                    <div className="flex gap-1 rounded-lg bg-gray-100 dark:bg-gray-800 p-0.5">
                      {(['monthly', 'daily', 'hourly'] as const).map(k => (
                        <button key={k} type="button" onClick={() => setForm(f => ({ ...f, payType: k }))} className={segBtnCls(form.payType === k)}>{tEdit[k]}</button>
                      ))}
                    </div>
                  </div>
                )}
                {isOwner && form.payType !== 'monthly' && (
                  <div>
                    <label className={labelCls}>{form.payType === 'daily' ? tEdit.dailyRate : tEdit.hourlyRate}</label>
                    <NumberInput value={form.rate} onChange={e => setForm(f => ({ ...f, rate: e.target.value }))} className={inputCls} placeholder="0" />
                  </div>
                )}
                <div>
                  <label className={labelCls}>{tEdit.start}</label>
                  <input type="time" value={form.workStart} onChange={e => setForm(f => ({ ...f, workStart: e.target.value }))} className={inputCls} />
                </div>
                <div>
                  <label className={labelCls}>{tEdit.end}</label>
                  <input type="time" value={form.workEnd} onChange={e => setForm(f => ({ ...f, workEnd: e.target.value }))} className={inputCls} />
                </div>
                <div className="sm:col-span-2 lg:col-span-3">
                  <label className={labelCls}>{tEdit.days}</label>
                  <div className="flex gap-1 rounded-lg bg-gray-100 dark:bg-gray-800 p-0.5">
                    {tEdit.dayNames.map((name, i) => {
                      const d = i + 1
                      const on = form.workDays.includes(d)
                      return (
                        <button key={d} type="button" aria-pressed={on}
                          onClick={() => setForm(f => ({ ...f, workDays: on ? f.workDays.filter(x => x !== d) : [...f.workDays, d].sort() }))}
                          className={segBtnCls(on)}>{name}</button>
                      )
                    })}
                  </div>
                </div>
              </div>
            </section>

            <div className="flex justify-end gap-2 border-t border-gray-100 dark:border-gray-800 pt-5">
              <Button variant="outline" onClick={() => { setIsCreating(false); setEditingId(null) }}>{t('common.cancel')}</Button>
              <Button onClick={addEmployee} disabled={saving} loading={saving}>{t('common.save')}</Button>
            </div>
          </div>
        </>
      ) : (
        <>
          <h1 className="sr-only">{t('hr.xodim.title')}</h1>

          <DataTable
            tableId="hr-xodim"
            rows={filtered}
            columns={columns}
            getRowId={e => e.id}
            loading={loading && employees.length === 0}
            emptyIcon={Users}
            emptyText={t('hr.xodim.notFound')}
            onRowClick={e => { void openDetail(e) }}
            resetKey={`${search}|${departmentFilter}|${positionFilter}|${statusFilter}`}
            actions={e => (
              <>
                <RowActionButton kind="view" label={t('dataTable.view')} onClick={() => { void openDetail(e) }} />
                <RowActionButton kind="edit" label={t('dataTable.edit')} onClick={() => openEdit(e)} />
              </>
            )}
            toolbarLeft={
              <button type="button" onClick={openAdd} className={toolbarPrimaryCls}>
                <UserPlus className="h-4 w-4" /> {t('hr.xodim.addNew')}
              </button>
            }
            filters={filters}
            onResetFilters={() => { setSearch(''); setDepartmentFilter('all'); setPositionFilter('all'); setStatusFilter('all') }}
            filtersActive={filtersActive}
          />
        </>
      )}

      {/* Employee Detail Modal */}
      <Dialog open={isDetailOpen} onOpenChange={setIsDetailOpen}>
        <DialogContent className="sm:max-w-xl">
          {selected && (
            <>
              <DialogHeader>
                <div className="flex items-center gap-3">
                  <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-gray-100 dark:bg-gray-800 text-sm font-semibold text-gray-700 dark:text-gray-300">
                    {initials(selected.firstName, selected.lastName)}
                  </div>
                  <div>
                    <DialogTitle className="text-base">{selected.firstName} {selected.lastName}</DialogTitle>
                    <div className="mt-1">
                      <MiniBadge status={selected.status} />
                    </div>
                  </div>
                </div>
              </DialogHeader>

              <Tabs value={detailTab} onValueChange={setDetailTab}>
                <TabsList variant="underline">
                  <TabsTrigger value="info">{t('hr.xodim.detail.tabs.info')}</TabsTrigger>
                  <TabsTrigger value="rewards">{t('hr.xodim.detail.tabs.rewards')}</TabsTrigger>
                  <TabsTrigger value="history">{t('hr.xodim.detail.tabs.history')}</TabsTrigger>
                </TabsList>

                <TabsContent value="info" className="mt-4 space-y-0">
                  {[
                    [t('hr.xodim.detail.info.fullName'), `${selected.firstName} ${selected.lastName}`],
                    [t('hr.xodim.detail.info.birthDate'), selected.birthDate ? formatDate(selected.birthDate) : '—'],
                    [t('hr.xodim.detail.info.phone'), formatPhone(selected.phone)],
                    [t('hr.xodim.detail.info.address'), selected.address || '—'],
                    [t('hr.xodim.detail.info.position'), selected.positionName],
                    [t('hr.xodim.detail.info.department'), selected.departmentName],
                    [t('hr.xodim.detail.info.salary'), formatPrice(selected.salary)],
                    [t('hr.xodim.detail.info.startDate'), formatDate(selected.startDate)],
                  ].map(([label, value]) => (
                    <div key={label} className="flex justify-between py-2.5 border-b border-gray-100 dark:border-gray-800 last:border-0">
                      <span className="text-sm text-gray-400 dark:text-gray-500">{label}</span>
                      <span className="text-sm font-medium text-gray-900 dark:text-gray-100">{value}</span>
                    </div>
                  ))}
                  <div className="flex justify-between py-2.5 border-b border-gray-100 dark:border-gray-800 last:border-0">
                    <span className="text-sm text-gray-400 dark:text-gray-500">{t('hr.xodim.detail.info.netSalary')}</span>
                    <span className={`text-sm font-semibold tabular-nums ${(rpTotals.totalReward - rpTotals.totalPenalty) >= 0 ? 'text-green-600 dark:text-green-400' : 'text-red-600 dark:text-red-400'}`}>
                      {formatPrice(selected.salary + rpTotals.totalReward - rpTotals.totalPenalty)}
                    </span>
                  </div>
                </TabsContent>

                <TabsContent value="rewards" className="mt-4">
                  <div className="grid grid-cols-3 gap-2 mb-4">
                    <div className="rounded-lg border border-green-200 dark:border-green-900 bg-green-50 dark:bg-green-950/30 p-3">
                      <p className="text-[11px] text-green-600 dark:text-green-400">{t('hr.xodim.detail.rewards.totalReward')}</p>
                      <p className="mt-1 text-sm font-semibold tabular-nums text-green-700 dark:text-green-400">{formatPrice(rpTotals.totalReward)}</p>
                    </div>
                    <div className="rounded-lg border border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-950/30 p-3">
                      <p className="text-[11px] text-red-600 dark:text-red-400">{t('hr.xodim.detail.rewards.totalPenalty')}</p>
                      <p className="mt-1 text-sm font-semibold tabular-nums text-red-700 dark:text-red-400">{formatPrice(rpTotals.totalPenalty)}</p>
                    </div>
                    <div className="rounded-lg border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-800 p-3">
                      <p className="text-[11px] text-gray-500 dark:text-gray-400">{t('hr.xodim.detail.rewards.net')}</p>
                      <p className="mt-1 text-sm font-semibold tabular-nums text-gray-900 dark:text-gray-100">{formatPrice(rpTotals.net)}</p>
                    </div>
                  </div>
                  {employeeRewardsPenalties.length === 0 ? (
                    <p className="text-center text-sm text-gray-400 dark:text-gray-500 py-8">{t('hr.xodim.detail.rewards.empty')}</p>
                  ) : (
                    <div className="space-y-1.5 max-h-64 overflow-y-auto">
                      {employeeRewardsPenalties.map(rp => (
                        <div key={rp.id} className="flex items-center justify-between rounded-lg bg-gray-50 dark:bg-gray-800 px-3 py-2.5">
                          <div>
                            <p className="text-sm font-medium text-gray-900 dark:text-gray-100">{rp.typeName}</p>
                            <p className="text-[11px] text-gray-400 dark:text-gray-500">{formatDate(rp.date)}{rp.note ? ` · ${rp.note}` : ''}</p>
                          </div>
                          <span className={`text-sm font-semibold tabular-nums ${rp.type === 'reward' ? 'text-green-600 dark:text-green-400' : 'text-red-600 dark:text-red-400'}`}>
                            {rp.type === 'reward' ? '+' : '-'}{formatPrice(rp.amount)}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </TabsContent>

                <TabsContent value="history" className="mt-4">
                  {selected.history.length === 0 ? (
                    <p className="text-center text-sm text-gray-400 dark:text-gray-500 py-8">{t('hr.xodim.detail.history.empty')}</p>
                  ) : (
                    <div className="space-y-3">
                      {selected.history.slice().reverse().map((h, idx) => (
                        <div key={h.id} className="flex gap-3">
                          <div className="flex flex-col items-center">
                            <div className="h-2.5 w-2.5 rounded-full bg-gray-900 dark:bg-gray-100" />
                            {idx < selected.history.length - 1 && <div className="w-px flex-1 bg-gray-200 dark:bg-gray-700 mt-1" />}
                          </div>
                          <div className="pb-3">
                            <p className="text-sm font-medium text-gray-900 dark:text-gray-100">{h.positionName} · {h.departmentName}</p>
                            <p className="text-[11px] text-gray-400 dark:text-gray-500">{formatDate(h.date)} · {formatPrice(h.salary)}</p>
                            {h.note && <p className="text-[12px] text-gray-500 dark:text-gray-400 mt-0.5">{h.note}</p>}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </TabsContent>
              </Tabs>

              <DialogFooter showCloseButton>
                <Button variant="outline" onClick={() => openEdit(selected)}>{tEdit.edit}</Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>
    </div>
  )
}
