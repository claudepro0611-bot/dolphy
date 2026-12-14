'use client'

import { useState, useMemo, useCallback, useEffect } from 'react'
import { Plus, AlertTriangle, Building2 } from 'lucide-react'
import { toast } from '@/lib/toast'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { SearchSelect } from '@/components/ui/SearchSelect'
import { DataTable, FilterSearchInput, RowActionButton, filterControlCls, toolbarPrimaryCls, type DataTableColumn, type DataTableFilter } from '@/components/ui/data-table'
import { createClient } from '@/lib/supabase/client'
import { readPageCache, writePageCache } from '@/lib/pageCache'
import { formatDateTime } from '@/lib/utils/formatters'
import { cn } from '@/lib/utils'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import type { Department } from '@/lib/types'

const emptyForm = { name: '', managerId: '', managerName: '', description: '', status: 'active' as Department['status'] }

type DepartmentItem = Department & { createdAt: string }
type StatusFilter = 'all' | Department['status']

interface DepartmentRow {
  id: string
  name: string
  manager_id: string | null
  manager_name: string | null
  description: string | null
  status: Department['status']
  created_at: string | null
}

function mapDepartment(row: DepartmentRow, employeesCount: number): DepartmentItem {
  return {
    id: row.id,
    name: row.name,
    managerId: row.manager_id ?? '',
    managerName: row.manager_name ?? '',
    description: row.description ?? '',
    employeesCount,
    status: row.status,
    createdAt: row.created_at ?? '',
  }
}

interface EmployeeLite {
  id: string
  firstName: string
  lastName: string
  positionName: string
  positionId: string
  departmentId: string
  status: 'active' | 'on-leave' | 'terminated'
}

interface PositionLite {
  id: string
  employeesCount: number
}

const labelCls = 'block text-[13px] font-medium text-gray-700 dark:text-gray-300 mb-1'
const inputCls = 'w-full h-9 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 text-sm text-gray-900 dark:text-gray-100 placeholder:text-gray-400 dark:placeholder:text-gray-500 outline-none focus:border-gray-400 dark:focus:border-gray-500 transition-colors'
const segBtnCls = (active: boolean) => cn(
  'flex-1 h-8 rounded-md text-[13px] font-medium border transition-colors',
  active
    ? 'bg-white dark:bg-gray-900 shadow-sm border-gray-100 dark:border-gray-700 text-gray-900 dark:text-gray-100'
    : 'border-transparent text-gray-500 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100',
)

export default function BolimlarPage() {
  const { t } = useLanguage()
  const [departments, setDepartments] = useState<DepartmentItem[]>([])
  const [employees, setEmployees] = useState<EmployeeLite[]>([])
  const [, setPositions] = useState<PositionLite[]>([])
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [isFormOpen, setIsFormOpen] = useState(false)
  const [editDept, setEditDept] = useState<DepartmentItem | null>(null)
  const [form, setForm] = useState(emptyForm)
  const [deleteTarget, setDeleteTarget] = useState<DepartmentItem | null>(null)
  const [search, setSearch] = useState('')
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')

  const fetchData = useCallback(async () => {
    // Last data: shown at once on return, refreshed in the background.
    const cached = readPageCache<{ departments: DepartmentItem[]; employees: EmployeeLite[]; positions: PositionLite[] }>('hr/bolimlar')
    if (cached) {
      setDepartments(cached.departments)
      setEmployees(cached.employees)
      setPositions(cached.positions)
      setLoading(false)
    } else setLoading(true)
    const supabase = createClient()
    const [
      { data: deptRows, error: deptError },
      { data: empRows, error: empError },
      { data: posRows, error: posError },
    ] = await Promise.all([
      supabase.from('departments').select('*').order('name'),
      supabase.from('employees_safe').select('id, first_name, last_name, position_id, position_name, department_id, status'),
      supabase.from('positions').select('id'),
    ])

    if (deptError || empError || posError) {
      toast.error(t('common.error'))
      setLoading(false)
      return
    }

    const empList: EmployeeLite[] = (empRows as { id: string; first_name: string; last_name: string; position_id: string | null; position_name: string | null; department_id: string | null; status: EmployeeLite['status'] }[]).map(e => ({
      id: e.id,
      firstName: e.first_name,
      lastName: e.last_name,
      positionName: e.position_name ?? '',
      positionId: e.position_id ?? '',
      departmentId: e.department_id ?? '',
      status: e.status,
    }))

    const empCountByDept = new Map<string, number>()
    const empCountByPos = new Map<string, number>()
    for (const e of empList) {
      if (e.departmentId) empCountByDept.set(e.departmentId, (empCountByDept.get(e.departmentId) ?? 0) + 1)
      if (e.positionId) empCountByPos.set(e.positionId, (empCountByPos.get(e.positionId) ?? 0) + 1)
    }

    const deptList = (deptRows as DepartmentRow[]).map(d => mapDepartment(d, empCountByDept.get(d.id) ?? 0))
    const posList = (posRows as { id: string }[]).map(p => ({ id: p.id, employeesCount: empCountByPos.get(p.id) ?? 0 }))
    setDepartments(deptList)
    setEmployees(empList)
    setPositions(posList)
    writePageCache('hr/bolimlar', { departments: deptList, employees: empList, positions: posList })
    setLoading(false)
  }, [t])

  useEffect(() => {
    fetchData()
  }, [fetchData])

  const managerOptions = useMemo(() =>
    employees.map(e => ({ value: e.id, label: `${e.firstName} ${e.lastName}`, sublabel: e.positionName })),
    [employees],
  )

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    return departments.filter(d =>
      (statusFilter === 'all' || d.status === statusFilter) &&
      (!q || d.name.toLowerCase().includes(q) || d.managerName.toLowerCase().includes(q)),
    )
  }, [departments, search, statusFilter])

  function openAdd() {
    setEditDept(null)
    setForm(emptyForm)
    setIsFormOpen(true)
  }

  function openEdit(d: DepartmentItem) {
    setEditDept(d)
    setForm({ name: d.name, managerId: d.managerId, managerName: d.managerName, description: d.description, status: d.status })
    setIsFormOpen(true)
  }

  async function saveDepartment() {
    if (!form.name.trim()) {
      toast.error(t('hr.bolimlar.toasts.requiredError'))
      return
    }
    setSaving(true)
    const supabase = createClient()
    const payload = {
      name: form.name,
      manager_id: form.managerId || null,
      manager_name: form.managerName || null,
      description: form.description,
      status: form.status,
    }
    if (editDept) {
      const { error } = await supabase.rpc('update_department', { p_id: editDept.id, p_data: payload })
      setSaving(false)
      if (error) {
        toast.error(t('common.error'))
        return
      }
      toast.success(t('hr.bolimlar.toasts.updateSuccess'))
    } else {
      const { error } = await supabase.rpc('create_department', { p_data: payload })
      setSaving(false)
      if (error) {
        toast.error(t('common.error'))
        return
      }
      toast.success(t('hr.bolimlar.toasts.addSuccess'))
    }
    setIsFormOpen(false)
    fetchData()
  }

  async function toggleStatus(d: DepartmentItem) {
    const supabase = createClient()
    const newStatus = d.status === 'active' ? 'inactive' : 'active'
    const { error } = await supabase.rpc('update_department', { p_id: d.id, p_data: { status: newStatus } })
    if (error) {
      toast.error(t('common.error'))
      return
    }
    fetchData()
  }

  async function executeDelete() {
    if (!deleteTarget) return
    const supabase = createClient()
    const { error } = await supabase.rpc('delete_department', { p_id: deleteTarget.id })
    if (error) {
      toast.error(t('common.error'))
      return
    }
    toast.success(t('hr.bolimlar.toasts.deleteSuccess'))
    setDeleteTarget(null)
    fetchData()
  }

  const statusText = (d: DepartmentItem) => (d.status === 'active' ? t('status.active') : t('status.inactive'))

  const columns: DataTableColumn<DepartmentItem>[] = [
    { id: 'name', label: t('hr.list.name'), render: d => d.name, sortValue: d => d.name, maxWidth: 320, hideable: false, className: 'font-medium text-gray-900 dark:text-gray-100' },
    { id: 'manager', label: t('hr.list.manager'), render: d => d.managerName || '—', sortValue: d => d.managerName, defaultVisible: false },
    { id: 'employeesCount', label: t('hr.list.employeesCount'), align: 'right', render: d => d.employeesCount, sortValue: d => d.employeesCount, defaultVisible: false, className: 'tabular-nums' },
    { id: 'description', label: t('hr.list.description'), render: d => d.description || '—', maxWidth: 280, defaultVisible: false, className: 'text-gray-500 dark:text-gray-400' },
    {
      id: 'status', label: t('dataTable.status'), title: statusText, sortValue: statusText, defaultVisible: false,
      render: d => (
        <button
          type="button"
          onClick={e => { e.stopPropagation(); void toggleStatus(d) }}
          className={cn('relative inline-flex h-5 w-9 items-center rounded-full transition-colors focus:outline-none', d.status === 'active' ? 'bg-slate-900 dark:bg-gray-100' : 'bg-gray-200 dark:bg-gray-700')}
          aria-label={statusText(d)}
        >
          <span className={cn('inline-block h-3.5 w-3.5 transform rounded-full bg-white dark:bg-gray-900 transition-transform', d.status === 'active' ? 'translate-x-4' : 'translate-x-0.5')} />
        </button>
      ),
    },
    { id: 'created', label: t('hr.list.created'), render: d => (d.createdAt ? formatDateTime(d.createdAt) : '—'), sortValue: d => d.createdAt, className: 'tabular-nums text-gray-500 dark:text-gray-400' },
  ]

  const filters: DataTableFilter[] = [
    { id: 'search', label: t('dataTable.search'), wide: true, render: () => <FilterSearchInput value={search} onChange={setSearch} placeholder={t('hr.list.searchPlaceholder')} /> },
    {
      id: 'status', label: t('dataTable.status'), render: () => (
        <select value={statusFilter} onChange={e => setStatusFilter(e.target.value as StatusFilter)} className={filterControlCls}>
          <option value="all">{t('dataTable.all')}</option>
          <option value="active">{t('status.active')}</option>
          <option value="inactive">{t('status.inactive')}</option>
        </select>
      ),
    },
  ]

  return (
    <div className="space-y-5">
      <h1 className="sr-only">{t('hr.bolimlar.title')}</h1>

      <DataTable
        tableId="hr-bolimlar"
        rows={filtered}
        columns={columns}
        getRowId={d => d.id}
        loading={loading && departments.length === 0}
        emptyIcon={Building2}
        emptyText={t('hr.bolimlar.notFound')}
        resetKey={`${search}|${statusFilter}`}
        actions={d => (
          <>
            <RowActionButton kind="edit" label={t('common.edit')} onClick={() => openEdit(d)} />
            <RowActionButton kind="delete" label={t('common.delete')} onClick={() => setDeleteTarget(d)} />
          </>
        )}
        toolbarLeft={
          <button type="button" onClick={openAdd} className={toolbarPrimaryCls}>
            <Plus className="h-4 w-4" /> {t('hr.bolimlar.addNew')}
          </button>
        }
        filters={filters}
        onResetFilters={() => { setSearch(''); setStatusFilter('all') }}
        filtersActive={!!search || statusFilter !== 'all'}
      />

      {/* Add / Edit Modal */}
      <Dialog open={isFormOpen} onOpenChange={setIsFormOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{editDept ? t('hr.bolimlar.modal.editTitle') : t('hr.bolimlar.modal.addTitle')}</DialogTitle>
          </DialogHeader>
          <div className="space-y-4 mt-2">
            <div>
              <label className={labelCls}>{t('hr.bolimlar.modal.name')}</label>
              <input
                value={form.name}
                onChange={e => setForm(f => ({ ...f, name: e.target.value }))}
                className={inputCls}
                placeholder={t('hr.bolimlar.modal.namePlaceholder')}
              />
            </div>
            <div>
              <label className={labelCls}>{t('hr.bolimlar.modal.manager')}</label>
              <SearchSelect
                options={managerOptions}
                value={form.managerId}
                onChange={v => {
                  const emp = employees.find(e => e.id === v)
                  setForm(f => ({ ...f, managerId: v, managerName: emp ? `${emp.firstName} ${emp.lastName}` : '' }))
                }}
                placeholder={t('hr.bolimlar.modal.managerPlaceholder')}
              />
            </div>
            <div>
              <label className={labelCls}>{t('hr.bolimlar.modal.description')}</label>
              <textarea
                value={form.description}
                onChange={e => setForm(f => ({ ...f, description: e.target.value }))}
                rows={2}
                className="w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 py-2 text-sm text-gray-900 dark:text-gray-100 placeholder:text-gray-400 dark:placeholder:text-gray-500 outline-none focus:border-gray-400 dark:focus:border-gray-500 resize-none transition-colors"
                placeholder={t('hr.bolimlar.modal.descriptionPlaceholder')}
              />
            </div>
            <div>
              <label className={labelCls}>{t('hr.bolimlar.modal.statusLabel')}</label>
              <div className="flex gap-1 rounded-lg bg-gray-100 dark:bg-gray-800 p-0.5">
                {(['active', 'inactive'] as const).map(s => (
                  <button key={s} type="button" onClick={() => setForm(f => ({ ...f, status: s }))} className={segBtnCls(form.status === s)}>
                    {s === 'active' ? t('status.active') : t('status.inactive')}
                  </button>
                ))}
              </div>
            </div>
          </div>
          <DialogFooter className="mt-4">
            <Button variant="outline" onClick={() => setIsFormOpen(false)}>{t('common.cancel')}</Button>
            <Button onClick={saveDepartment} disabled={saving} loading={saving}>
              {editDept ? t('common.save') : t('common.add')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Delete Confirmation Modal */}
      <Dialog open={!!deleteTarget} onOpenChange={open => { if (!open) setDeleteTarget(null) }}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <AlertTriangle className="h-4 w-4 text-red-500" />
              {t('hr.bolimlar.deleteTitle')}
            </DialogTitle>
          </DialogHeader>
          <div className="mt-2">
            <p className="text-sm text-gray-600 dark:text-gray-400">{t('hr.bolimlar.deleteConfirm')}</p>
            {deleteTarget && <p className="mt-1 text-sm font-medium text-gray-900 dark:text-gray-100">{deleteTarget.name}</p>}
          </div>
          <DialogFooter className="mt-4">
            <Button variant="outline" onClick={() => setDeleteTarget(null)}>{t('common.cancel')}</Button>
            <Button variant="destructive" onClick={executeDelete}>{t('common.delete')}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
