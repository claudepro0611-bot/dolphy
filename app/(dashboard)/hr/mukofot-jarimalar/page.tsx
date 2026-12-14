'use client'

import { NumberInput } from '@/components/ui/NumberInput'
import { useState, useMemo, useCallback, useEffect } from 'react'
import { localYmd } from '@/lib/utils/date'
import { useRouter } from 'next/navigation'
import { Gift, ShieldAlert, Coins } from 'lucide-react'
import { toast } from '@/lib/toast'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { SearchSelect } from '@/components/ui/SearchSelect'
import { DataTable, filterControlCls, toolbarBtnCls, toolbarPrimaryCls, type DataTableColumn, type DataTableFilter } from '@/components/ui/data-table'
import { createClient } from '@/lib/supabase/client'
import { readPageCache, writePageCache } from '@/lib/pageCache'
import { formatDate, formatDateTime } from '@/lib/utils/formatters'
import { cn } from '@/lib/utils'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { useCurrency } from '@/lib/currency/CurrencyContext'
import type { RewardPenaltyEntry, RewardPenaltyTypeDef, RewardPenaltyKind } from '@/lib/types'
import { DateInput } from '@/components/ui/date-input'

type Period = 'today' | 'week' | 'month' | 'all'
type TypeFilter = 'all' | 'reward' | 'penalty'
const DEFAULT_PERIOD: Period = 'month'

interface EmployeeLite {
  id: string
  firstName: string
  lastName: string
  departmentName: string
  salary: number
}

interface RewardPenaltyTypeRow {
  id: string
  name: string
  amount: number
  kind: RewardPenaltyKind
  category: 'reward' | 'penalty'
  description: string | null
}

function mapType(row: RewardPenaltyTypeRow): RewardPenaltyTypeDef {
  return {
    id: row.id,
    name: row.name,
    amount: Number(row.amount),
    kind: row.kind,
    description: row.description ?? '',
  }
}

type EntryItem = RewardPenaltyEntry & { createdAt: string }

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
  created_at: string | null
}

function mapEntry(row: RewardPenaltyRow): EntryItem {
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
    createdAt: row.created_at ?? '',
  }
}

const labelCls = 'block text-[13px] font-medium text-gray-700 dark:text-gray-300 mb-1'
const inputCls = 'w-full h-9 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 text-sm text-gray-900 dark:text-gray-100 placeholder:text-gray-400 dark:placeholder:text-gray-500 outline-none focus:border-gray-400 dark:focus:border-gray-500 transition-colors'
const textareaCls = 'w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 py-2 text-sm text-gray-900 dark:text-gray-100 placeholder:text-gray-400 dark:placeholder:text-gray-500 outline-none focus:border-gray-400 dark:focus:border-gray-500 resize-none transition-colors'

export default function MukofotJarimalarPage() {
  const router = useRouter()
  const { t } = useLanguage()
  const { formatPrice } = useCurrency()
  const [isOwner, setIsOwner] = useState<boolean | null>(null)
  const [employees, setEmployees] = useState<EmployeeLite[]>([])
  const [rewardTypes, setRewardTypes] = useState<RewardPenaltyTypeDef[]>([])
  const [penaltyTypes, setPenaltyTypes] = useState<RewardPenaltyTypeDef[]>([])
  const [entries, setEntries] = useState<EntryItem[]>([])
  const [loading, setLoading] = useState(true)
  const [savingReward, setSavingReward] = useState(false)
  const [savingPenalty, setSavingPenalty] = useState(false)

  // Percent-based rewards/penalties are calculated from the employee's real
  // salary (computeAmount below), so this page needs the actual value, not
  // the employees_safe view's masked one for non-owners — restrict the
  // whole page to owners rather than let it silently compute 0 UZS for
  // everyone else.
  useEffect(() => {
    const supabase = createClient()
    supabase.auth.getUser().then(async ({ data: { user } }) => {
      if (!user) return
      const { data } = await supabase.from('users').select('role').eq('id', user.id).single()
      const owner = data?.role === 'owner'
      setIsOwner(owner)
      if (!owner) router.push('/hr/xodim')
    })
  }, [router])

  const fetchData = useCallback(async () => {
    // Last data: shown at once on return, refreshed in the background.
    const cached = readPageCache<{ employees: EmployeeLite[]; rewardTypes: RewardPenaltyTypeDef[]; penaltyTypes: RewardPenaltyTypeDef[]; entries: EntryItem[] }>('hr/mukofot-jarimalar')
    if (cached) {
      setEmployees(cached.employees)
      setRewardTypes(cached.rewardTypes)
      setPenaltyTypes(cached.penaltyTypes)
      setEntries(cached.entries)
      setLoading(false)
    } else setLoading(true)
    const supabase = createClient()
    const [
      { data: empRows, error: empError },
      { data: typeRows, error: typeError },
      { data: entryRows, error: entryError },
    ] = await Promise.all([
      supabase.from('employees_safe').select('id, first_name, last_name, department_name, salary'),
      supabase.from('reward_penalty_types').select('*'),
      supabase.from('reward_penalty_entries').select('*').order('date', { ascending: false }),
    ])

    if (empError || typeError || entryError) {
      toast.error(t('common.error'))
      setLoading(false)
      return
    }

    const empList: EmployeeLite[] = (empRows as { id: string; first_name: string; last_name: string; department_name: string | null; salary: number }[]).map(e => ({
      id: e.id, firstName: e.first_name, lastName: e.last_name, departmentName: e.department_name ?? '', salary: Number(e.salary),
    }))
    const typeRowsTyped = typeRows as RewardPenaltyTypeRow[]
    const rewardList = typeRowsTyped.filter(r => r.category === 'reward').map(mapType)
    const penaltyList = typeRowsTyped.filter(r => r.category === 'penalty').map(mapType)
    const entryList = (entryRows as RewardPenaltyRow[]).map(mapEntry)
    setEmployees(empList)
    setRewardTypes(rewardList)
    setPenaltyTypes(penaltyList)
    setEntries(entryList)
    writePageCache('hr/mukofot-jarimalar', { employees: empList, rewardTypes: rewardList, penaltyTypes: penaltyList, entries: entryList })
    setLoading(false)
  }, [t])

  useEffect(() => {
    fetchData()
  }, [fetchData])

  const [period, setPeriod] = useState<Period>(DEFAULT_PERIOD)
  const [employeeFilter, setEmployeeFilter] = useState('all')
  const [typeFilter, setTypeFilter] = useState<TypeFilter>('all')

  const [isRewardOpen, setIsRewardOpen] = useState(false)
  const [isPenaltyOpen, setIsPenaltyOpen] = useState(false)
  const [rewardForm, setRewardForm] = useState({ employeeId: '', typeId: '', amount: '', date: '', note: '' })
  const [penaltyForm, setPenaltyForm] = useState({ employeeId: '', typeId: '', amount: '', date: '', reason: '' })

  const employeeOptions = useMemo(() =>
    employees.map(e => ({ value: e.id, label: `${e.firstName} ${e.lastName}`, sublabel: e.departmentName })),
    [employees],
  )
  const rewardTypeOptions = useMemo(() =>
    rewardTypes.map(rt => ({ value: rt.id, label: rt.name, sublabel: rt.kind === 'percent' ? `${rt.amount}%` : formatPrice(rt.amount) })),
    [rewardTypes, formatPrice],
  )
  const penaltyTypeOptions = useMemo(() =>
    penaltyTypes.map(pt => ({ value: pt.id, label: pt.name, sublabel: pt.kind === 'percent' ? `${pt.amount}%` : formatPrice(pt.amount) })),
    [penaltyTypes, formatPrice],
  )

  // Running document number: 1 = the first entry ever recorded (by creation time).
  const numberById = useMemo(() => {
    const ordered = entries.slice().sort((a, b) =>
      (a.createdAt || a.date).localeCompare(b.createdAt || b.date) || a.id.localeCompare(b.id))
    return new Map(ordered.map((e, i) => [e.id, i + 1]))
  }, [entries])

  const filtered = useMemo(() => {
    let list = entries
    const now = new Date()
    if (period !== 'all') {
      list = list.filter(e => {
        const d = new Date(e.date)
        if (period === 'today') {
          return d.toDateString() === now.toDateString()
        }
        if (period === 'week') {
          const diff = (now.getTime() - d.getTime()) / (1000 * 60 * 60 * 24)
          return diff >= 0 && diff < 7
        }
        return d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth()
      })
    }
    if (employeeFilter !== 'all') list = list.filter(e => e.employeeId === employeeFilter)
    if (typeFilter !== 'all') list = list.filter(e => e.type === typeFilter)
    return list.slice().sort((a, b) => b.date.localeCompare(a.date) || (numberById.get(b.id) ?? 0) - (numberById.get(a.id) ?? 0))
  }, [entries, period, employeeFilter, typeFilter, numberById])

  function openReward() {
    setRewardForm({ employeeId: '', typeId: '', amount: '', date: localYmd(), note: '' })
    setIsRewardOpen(true)
  }

  function openPenalty() {
    setPenaltyForm({ employeeId: '', typeId: '', amount: '', date: localYmd(), reason: '' })
    setIsPenaltyOpen(true)
  }

  function computeAmount(employeeId: string, typeId: string, types: typeof rewardTypes) {
    const emp = employees.find(e => e.id === employeeId)
    const type = types.find(t => t.id === typeId)
    if (!type) return ''
    if (type.kind === 'percent' && emp) return String(Math.round(emp.salary * (type.amount / 100)))
    return String(type.amount)
  }

  async function saveReward() {
    if (!rewardForm.employeeId || !rewardForm.typeId || !rewardForm.amount) {
      toast.error(t('hr.mukofotJarimalar.toasts.requiredError'))
      return
    }
    const emp = employees.find(e => e.id === rewardForm.employeeId)
    const type = rewardTypes.find(rt => rt.id === rewardForm.typeId)
    if (!emp || !type) return
    setSavingReward(true)
    const supabase = createClient()
    const { error } = await supabase.rpc('create_reward_penalty_entry', {
      p_data: {
        employee_id: emp.id,
        type_id: type.id,
        amount: Number(rewardForm.amount),
        date: rewardForm.date || localYmd(),
        note: rewardForm.note,
      },
    })
    setSavingReward(false)
    if (error) {
      toast.error(t('common.error'))
      return
    }
    setIsRewardOpen(false)
    toast.success(t('hr.mukofotJarimalar.toasts.rewardSuccess'))
    await fetchData()
  }

  async function savePenalty() {
    if (!penaltyForm.employeeId || !penaltyForm.typeId || !penaltyForm.amount || !penaltyForm.reason.trim()) {
      toast.error(t('hr.mukofotJarimalar.toasts.requiredError'))
      return
    }
    const emp = employees.find(e => e.id === penaltyForm.employeeId)
    const type = penaltyTypes.find(pt => pt.id === penaltyForm.typeId)
    if (!emp || !type) return
    setSavingPenalty(true)
    const supabase = createClient()
    const { error } = await supabase.rpc('create_reward_penalty_entry', {
      p_data: {
        employee_id: emp.id,
        type_id: type.id,
        amount: Number(penaltyForm.amount),
        date: penaltyForm.date || localYmd(),
        note: penaltyForm.reason,
      },
    })
    setSavingPenalty(false)
    if (error) {
      toast.error(t('common.error'))
      return
    }
    setIsPenaltyOpen(false)
    toast.success(t('hr.mukofotJarimalar.toasts.penaltySuccess'))
    await fetchData()
  }

  const kindText = (e: EntryItem) => (e.type === 'reward' ? t('hr.list.bonus') : t('hr.list.penalty'))
  const signed = (e: EntryItem) => (e.type === 'reward' ? e.amount : -e.amount)
  const signedPrice = (v: number) => `${v > 0 ? '+' : v < 0 ? '−' : ''}${formatPrice(Math.abs(v))}`
  const signedCls = (v: number) => (v > 0 ? 'text-green-600 dark:text-green-400' : v < 0 ? 'text-red-600 dark:text-red-400' : 'text-gray-900 dark:text-gray-100')

  const columns: DataTableColumn<EntryItem>[] = [
    { id: 'number', label: t('hr.list.number'), render: e => numberById.get(e.id) ?? '—', sortValue: e => numberById.get(e.id), className: 'tabular-nums text-gray-500 dark:text-gray-400' },
    { id: 'date', label: t('hr.list.date'), render: e => formatDate(e.date), sortValue: e => e.date, className: 'tabular-nums text-gray-500 dark:text-gray-400' },
    { id: 'employee', label: t('hr.list.employee'), render: e => e.employeeName || '—', sortValue: e => e.employeeName, maxWidth: 240, hideable: false, className: 'font-medium text-gray-900 dark:text-gray-100' },
    { id: 'department', label: t('hr.list.department'), render: e => e.departmentName || '—', sortValue: e => e.departmentName, defaultVisible: false },
    { id: 'category', label: t('hr.list.category'), render: e => e.typeName || '—', sortValue: e => e.typeName, maxWidth: 240 },
    {
      id: 'kind', label: t('hr.list.type'), title: kindText, sortValue: kindText, defaultVisible: false,
      render: e => (
        <span className={cn('inline-flex items-center gap-1.5 text-xs font-medium', e.type === 'reward' ? 'text-green-600 dark:text-green-400' : 'text-red-600 dark:text-red-400')}>
          <span className={cn('h-1.5 w-1.5 rounded-full', e.type === 'reward' ? 'bg-green-500' : 'bg-red-500')} />
          {kindText(e)}
        </span>
      ),
    },
    {
      id: 'amount', label: t('hr.list.amount'), align: 'right', sortValue: signed,
      render: e => <span className={cn('font-semibold tabular-nums', signedCls(signed(e)))}>{signedPrice(signed(e))}</span>,
      title: e => signedPrice(signed(e)),
      sum: rows => {
        const total = rows.reduce((s, e) => s + signed(e), 0)
        return <span className={signedCls(total)}>{signedPrice(total)}</span>
      },
    },
    { id: 'note', label: t('hr.list.note'), render: e => e.note || '—', maxWidth: 280, defaultVisible: false, className: 'text-gray-500 dark:text-gray-400' },
    { id: 'created', label: t('hr.list.created'), render: e => (e.createdAt ? formatDateTime(e.createdAt) : '—'), sortValue: e => e.createdAt, defaultVisible: false, className: 'tabular-nums text-gray-500 dark:text-gray-400' },
  ]

  const filters: DataTableFilter[] = [
    {
      id: 'period', label: t('dataTable.period'), render: () => (
        <select value={period} onChange={e => setPeriod(e.target.value as Period)} className={filterControlCls}>
          <option value="today">{t('hr.mukofotJarimalar.filters.periodToday')}</option>
          <option value="week">{t('hr.mukofotJarimalar.filters.periodWeek')}</option>
          <option value="month">{t('hr.mukofotJarimalar.filters.periodMonth')}</option>
          <option value="all">{t('hr.list.periodAll')}</option>
        </select>
      ),
    },
    {
      id: 'employee', label: t('hr.list.employee'), wide: true, render: () => (
        <SearchSelect
          options={[{ value: 'all', label: t('hr.list.allEmployees') }, ...employeeOptions]}
          value={employeeFilter}
          onChange={setEmployeeFilter}
          placeholder={t('hr.list.allEmployees')}
        />
      ),
    },
    {
      id: 'type', label: t('hr.list.type'), render: () => (
        <select value={typeFilter} onChange={e => setTypeFilter(e.target.value as TypeFilter)} className={filterControlCls}>
          <option value="all">{t('hr.list.allTypes')}</option>
          <option value="reward">{t('hr.list.bonus')}</option>
          <option value="penalty">{t('hr.list.penalty')}</option>
        </select>
      ),
    },
  ]

  if (isOwner === null || !isOwner) return null

  return (
    <div className="space-y-5">
      <h1 className="sr-only">{t('hr.mukofotJarimalar.title')}</h1>

      <DataTable
        tableId="hr-mukofot-jarimalar"
        rows={filtered}
        columns={columns}
        getRowId={e => e.id}
        loading={loading && entries.length === 0}
        emptyIcon={Coins}
        emptyText={t('hr.mukofotJarimalar.notFound')}
        totals
        resetKey={`${period}|${employeeFilter}|${typeFilter}`}
        toolbarLeft={<>
          <button type="button" onClick={openReward} className={toolbarPrimaryCls}>
            <Gift className="h-4 w-4" /> {t('hr.mukofotJarimalar.giveReward')}
          </button>
          <button type="button" onClick={openPenalty} className={toolbarBtnCls()}>
            <ShieldAlert className="h-4 w-4 text-gray-400" /> {t('hr.mukofotJarimalar.givePenalty')}
          </button>
        </>}
        filters={filters}
        onResetFilters={() => { setPeriod(DEFAULT_PERIOD); setEmployeeFilter('all'); setTypeFilter('all') }}
        filtersActive={period !== DEFAULT_PERIOD || employeeFilter !== 'all' || typeFilter !== 'all'}
      />

      {/* Give Reward Modal */}
      <Dialog open={isRewardOpen} onOpenChange={setIsRewardOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Gift className="h-4 w-4 text-green-600 dark:text-green-400" />
              {t('hr.mukofotJarimalar.modal.rewardTitle')}
            </DialogTitle>
          </DialogHeader>
          <div className="space-y-4 mt-2">
            <div>
              <label className={labelCls}>{t('hr.mukofotJarimalar.modal.employeeLabel')}</label>
              <SearchSelect
                options={employeeOptions}
                value={rewardForm.employeeId}
                onChange={v => setRewardForm(f => ({ ...f, employeeId: v, amount: computeAmount(v, f.typeId, rewardTypes) || f.amount }))}
                placeholder={t('hr.mukofotJarimalar.modal.employeePlaceholder')}
              />
            </div>
            <div>
              <label className={labelCls}>{t('hr.mukofotJarimalar.modal.typeLabel')}</label>
              <SearchSelect
                options={rewardTypeOptions}
                value={rewardForm.typeId}
                onChange={v => setRewardForm(f => ({ ...f, typeId: v, amount: computeAmount(f.employeeId, v, rewardTypes) || f.amount }))}
                placeholder={t('hr.mukofotJarimalar.modal.typePlaceholder')}
              />
            </div>
            <div>
              <label className={labelCls}>{t('hr.mukofotJarimalar.modal.amountLabel')}</label>
              <NumberInput
                value={rewardForm.amount}
                onChange={e => setRewardForm(f => ({ ...f, amount: e.target.value }))}
                className={inputCls}
              />
            </div>
            <div>
              <label className={labelCls}>{t('hr.mukofotJarimalar.modal.dateLabel')}</label>
              <DateInput
                value={rewardForm.date}
                onChange={e => setRewardForm(f => ({ ...f, date: e.target.value }))}
                className={inputCls}
              />
            </div>
            <div>
              <label className={labelCls}>{t('hr.mukofotJarimalar.modal.noteLabel')}</label>
              <textarea
                value={rewardForm.note}
                onChange={e => setRewardForm(f => ({ ...f, note: e.target.value }))}
                rows={2}
                className={textareaCls}
                placeholder={t('hr.mukofotJarimalar.modal.notePlaceholder')}
              />
            </div>
          </div>
          <DialogFooter className="mt-4">
            <Button variant="outline" onClick={() => setIsRewardOpen(false)}>{t('common.cancel')}</Button>
            <Button onClick={saveReward} disabled={savingReward} loading={savingReward}>{t('common.save')}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Give Penalty Modal */}
      <Dialog open={isPenaltyOpen} onOpenChange={setIsPenaltyOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <ShieldAlert className="h-4 w-4 text-red-600 dark:text-red-400" />
              {t('hr.mukofotJarimalar.modal.penaltyTitle')}
            </DialogTitle>
          </DialogHeader>
          <div className="space-y-4 mt-2">
            <div>
              <label className={labelCls}>{t('hr.mukofotJarimalar.modal.employeeLabel')}</label>
              <SearchSelect
                options={employeeOptions}
                value={penaltyForm.employeeId}
                onChange={v => setPenaltyForm(f => ({ ...f, employeeId: v, amount: computeAmount(v, f.typeId, penaltyTypes) || f.amount }))}
                placeholder={t('hr.mukofotJarimalar.modal.employeePlaceholder')}
              />
            </div>
            <div>
              <label className={labelCls}>{t('hr.mukofotJarimalar.modal.typeLabel')}</label>
              <SearchSelect
                options={penaltyTypeOptions}
                value={penaltyForm.typeId}
                onChange={v => setPenaltyForm(f => ({ ...f, typeId: v, amount: computeAmount(f.employeeId, v, penaltyTypes) || f.amount }))}
                placeholder={t('hr.mukofotJarimalar.modal.typePlaceholder')}
              />
            </div>
            <div>
              <label className={labelCls}>{t('hr.mukofotJarimalar.modal.amountLabel')}</label>
              <NumberInput
                value={penaltyForm.amount}
                onChange={e => setPenaltyForm(f => ({ ...f, amount: e.target.value }))}
                className={inputCls}
              />
            </div>
            <div>
              <label className={labelCls}>{t('hr.mukofotJarimalar.modal.dateLabel')}</label>
              <DateInput
                value={penaltyForm.date}
                onChange={e => setPenaltyForm(f => ({ ...f, date: e.target.value }))}
                className={inputCls}
              />
            </div>
            <div>
              <label className={labelCls}>{t('hr.mukofotJarimalar.modal.reasonLabel')}</label>
              <textarea
                value={penaltyForm.reason}
                onChange={e => setPenaltyForm(f => ({ ...f, reason: e.target.value }))}
                rows={2}
                className={textareaCls}
                placeholder={t('hr.mukofotJarimalar.modal.reasonPlaceholder')}
              />
            </div>
          </div>
          <DialogFooter className="mt-4">
            <Button variant="outline" onClick={() => setIsPenaltyOpen(false)}>{t('common.cancel')}</Button>
            <Button onClick={savePenalty} disabled={savingPenalty} loading={savingPenalty}>{t('common.save')}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
