'use client'

import { useState, useMemo, useCallback, useEffect } from 'react'
import { Plus, AlertTriangle, Briefcase } from 'lucide-react'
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
import type { Position } from '@/lib/types'

const emptyForm = { name: '', departmentId: '', departmentName: '', description: '', status: 'active' as Position['status'] }

type PositionItem = Position & { createdAt: string }
type StatusFilter = 'all' | Position['status']

interface PositionRow {
  id: string
  name: string
  department_id: string | null
  department_name: string | null
  description: string | null
  status: Position['status']
  created_at: string | null
}

function mapPosition(row: PositionRow, employeesCount: number): PositionItem {
  return {
    id: row.id,
    name: row.name,
    departmentId: row.department_id ?? '',
    departmentName: row.department_name ?? '',
    description: row.description ?? '',
    employeesCount,
    status: row.status,
    createdAt: row.created_at ?? '',
  }
}

interface DepartmentLite {
  id: string
  name: string
}

const labelCls = 'block text-[13px] font-medium text-gray-700 dark:text-gray-300 mb-1'
const inputCls = 'w-full h-9 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 text-sm text-gray-900 dark:text-gray-100 placeholder:text-gray-400 dark:placeholder:text-gray-500 outline-none focus:border-gray-400 dark:focus:border-gray-500 transition-colors'
const segBtnCls = (active: boolean) => cn(
  'flex-1 h-8 rounded-md text-[13px] font-medium border transition-colors',
  active
    ? 'bg-white dark:bg-gray-900 shadow-sm border-gray-100 dark:border-gray-700 text-gray-900 dark:text-gray-100'
    : 'border-transparent text-gray-500 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100',
)

export default function LavozimPage() {
  const { t } = useLanguage()
  const [positions, setPositions] = useState<PositionItem[]>([])
  const [departments, setDepartments] = useState<DepartmentLite[]>([])
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [isFormOpen, setIsFormOpen] = useState(false)
  const [editPosition, setEditPosition] = useState<PositionItem | null>(null)
  const [form, setForm] = useState(emptyForm)
  const [deleteTarget, setDeleteTarget] = useState<PositionItem | null>(null)
  const [search, setSearch] = useState('')
  const [departmentFilter, setDepartmentFilter] = useState('all')
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')

  const fetchData = useCallback(async () => {
    // Last data: shown at once on return, refreshed in the background.
    const cached = readPageCache<{ positions: PositionItem[]; departments: DepartmentLite[] }>('hr/lavozim')
    if (cached) {
      setPositions(cached.positions)
      setDepartments(cached.departments)
      setLoading(false)
    } else setLoading(true)
    const supabase = createClient()
    const [
      { data: posRows, error: posError },
      { data: deptRows, error: deptError },
      { data: empRows, error: empError },
    ] = await Promise.all([
      supabase.from('positions').select('*').order('name'),
      supabase.from('departments').select('id, name').order('name'),
      supabase.from('employees_safe').select('position_id'),
    ])

    if (posError || deptError || empError) {
      toast.error(t('common.error'))
      setLoading(false)
      return
    }

    const empCountByPos = new Map<string, number>()
    for (const e of empRows as { position_id: string | null }[]) {
      if (e.position_id) empCountByPos.set(e.position_id, (empCountByPos.get(e.position_id) ?? 0) + 1)
    }

    const posList = (posRows as PositionRow[]).map(p => mapPosition(p, empCountByPos.get(p.id) ?? 0))
    const deptList = deptRows as DepartmentLite[]
    setPositions(posList)
    setDepartments(deptList)
    writePageCache('hr/lavozim', { positions: posList, departments: deptList })
    setLoading(false)
  }, [t])

  useEffect(() => {
    fetchData()
  }, [fetchData])

  const departmentOptions = useMemo(() =>
    departments.map(d => ({ value: d.id, label: d.name })),
    [departments],
  )

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    return positions.filter(p =>
      (statusFilter === 'all' || p.status === statusFilter) &&
      (departmentFilter === 'all' || p.departmentId === departmentFilter) &&
      (!q || p.name.toLowerCase().includes(q)),
    )
  }, [positions, search, departmentFilter, statusFilter])

  function openAdd() {
    setEditPosition(null)
    setForm(emptyForm)
    setIsFormOpen(true)
  }

  function openEdit(p: PositionItem) {
    setEditPosition(p)
    setForm({ name: p.name, departmentId: p.departmentId, departmentName: p.departmentName, description: p.description, status: p.status })
    setIsFormOpen(true)
  }

  async function savePosition() {
    if (!form.name.trim() || !form.departmentId) {
      toast.error(t('hr.lavozim.toasts.requiredError'))
      return
    }
    setSaving(true)
    const supabase = createClient()
    const payload = {
      name: form.name,
      department_id: form.departmentId,
      department_name: form.departmentName,
      description: form.description,
      status: form.status,
    }
    if (editPosition) {
      const { error } = await supabase.rpc('update_position', { p_id: editPosition.id, p_data: payload })
      setSaving(false)
      if (error) {
        toast.error(t('common.error'))
        return
      }
      toast.success(t('hr.lavozim.toasts.updateSuccess'))
    } else {
      const { error } = await supabase.rpc('create_position', { p_data: payload })
      setSaving(false)
      if (error) {
        toast.error(t('common.error'))
        return
      }
      toast.success(t('hr.lavozim.toasts.addSuccess'))
    }
    setIsFormOpen(false)
    fetchData()
  }

  async function toggleStatus(p: PositionItem) {
    const supabase = createClient()
    const newStatus = p.status === 'active' ? 'inactive' : 'active'
    const { error } = await supabase.rpc('update_position', { p_id: p.id, p_data: { status: newStatus } })
    if (error) {
      toast.error(t('common.error'))
      return
    }
    fetchData()
  }

  async function executeDelete() {
    if (!deleteTarget) return
    const supabase = createClient()
    const { error } = await supabase.rpc('delete_position', { p_id: deleteTarget.id })
    if (error) {
      toast.error(t('common.error'))
      return
    }
    toast.success(t('hr.lavozim.toasts.deleteSuccess'))
    setDeleteTarget(null)
    fetchData()
  }

  const statusText = (p: PositionItem) => (p.status === 'active' ? t('status.active') : t('status.inactive'))

  const columns: DataTableColumn<PositionItem>[] = [
    { id: 'name', label: t('hr.list.name'), render: p => p.name, sortValue: p => p.name, maxWidth: 320, hideable: false, className: 'font-medium text-gray-900 dark:text-gray-100' },
    { id: 'department', label: t('hr.list.department'), render: p => p.departmentName || '—', sortValue: p => p.departmentName, defaultVisible: false },
    { id: 'employeesCount', label: t('hr.list.employeesCount'), align: 'right', render: p => p.employeesCount, sortValue: p => p.employeesCount, defaultVisible: false, className: 'tabular-nums' },
    { id: 'description', label: t('hr.list.description'), render: p => p.description || '—', maxWidth: 280, defaultVisible: false, className: 'text-gray-500 dark:text-gray-400' },
    {
      id: 'status', label: t('dataTable.status'), title: statusText, sortValue: statusText, defaultVisible: false,
      render: p => (
        <button
          type="button"
          onClick={e => { e.stopPropagation(); void toggleStatus(p) }}
          className={cn('relative inline-flex h-5 w-9 items-center rounded-full transition-colors focus:outline-none', p.status === 'active' ? 'bg-slate-900 dark:bg-gray-100' : 'bg-gray-200 dark:bg-gray-700')}
          aria-label={statusText(p)}
        >
          <span className={cn('inline-block h-3.5 w-3.5 transform rounded-full bg-white dark:bg-gray-900 transition-transform', p.status === 'active' ? 'translate-x-4' : 'translate-x-0.5')} />
        </button>
      ),
    },
    { id: 'created', label: t('hr.list.created'), render: p => (p.createdAt ? formatDateTime(p.createdAt) : '—'), sortValue: p => p.createdAt, className: 'tabular-nums text-gray-500 dark:text-gray-400' },
  ]

  const filters: DataTableFilter[] = [
    { id: 'search', label: t('dataTable.search'), wide: true, render: () => <FilterSearchInput value={search} onChange={setSearch} placeholder={t('hr.list.searchPlaceholder')} /> },
    {
      id: 'department', label: t('hr.list.department'), render: () => (
        <select value={departmentFilter} onChange={e => setDepartmentFilter(e.target.value)} className={filterControlCls}>
          <option value="all">{t('hr.list.allDepartments')}</option>
          {departments.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}
        </select>
      ),
    },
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

  const filtersActive = !!search || departmentFilter !== 'all' || statusFilter !== 'all'

  return (
    <div className="space-y-5">
      <h1 className="sr-only">{t('hr.lavozim.title')}</h1>

      <DataTable
        tableId="hr-lavozim"
        rows={filtered}
        columns={columns}
        getRowId={p => p.id}
        loading={loading && positions.length === 0}
        emptyIcon={Briefcase}
        emptyText={t('hr.lavozim.notFound')}
        resetKey={`${search}|${departmentFilter}|${statusFilter}`}
        actions={p => (
          <>
            <RowActionButton kind="edit" label={t('common.edit')} onClick={() => openEdit(p)} />
            <RowActionButton kind="delete" label={t('common.delete')} onClick={() => setDeleteTarget(p)} />
          </>
        )}
        toolbarLeft={
          <button type="button" onClick={openAdd} className={toolbarPrimaryCls}>
            <Plus className="h-4 w-4" /> {t('hr.lavozim.addNew')}
          </button>
        }
        filters={filters}
        onResetFilters={() => { setSearch(''); setDepartmentFilter('all'); setStatusFilter('all') }}
        filtersActive={filtersActive}
      />

      {/* Add / Edit Modal */}
      <Dialog open={isFormOpen} onOpenChange={setIsFormOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{editPosition ? t('hr.lavozim.modal.editTitle') : t('hr.lavozim.modal.addTitle')}</DialogTitle>
          </DialogHeader>
          <div className="space-y-4 mt-2">
            <div>
              <label className={labelCls}>{t('hr.lavozim.modal.name')}</label>
              <input
                value={form.name}
                onChange={e => setForm(f => ({ ...f, name: e.target.value }))}
                className={inputCls}
                placeholder={t('hr.lavozim.modal.namePlaceholder')}
              />
            </div>
            <div>
              <label className={labelCls}>{t('hr.lavozim.modal.department')}</label>
              <SearchSelect
                options={departmentOptions}
                value={form.departmentId}
                onChange={v => {
                  const dep = departments.find(d => d.id === v)
                  setForm(f => ({ ...f, departmentId: v, departmentName: dep?.name ?? '' }))
                }}
                placeholder={t('hr.lavozim.modal.departmentPlaceholder')}
              />
            </div>
            <div>
              <label className={labelCls}>{t('hr.lavozim.modal.description')}</label>
              <textarea
                value={form.description}
                onChange={e => setForm(f => ({ ...f, description: e.target.value }))}
                rows={2}
                className="w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 py-2 text-sm text-gray-900 dark:text-gray-100 placeholder:text-gray-400 dark:placeholder:text-gray-500 outline-none focus:border-gray-400 dark:focus:border-gray-500 resize-none transition-colors"
                placeholder={t('hr.lavozim.modal.descriptionPlaceholder')}
              />
            </div>
            <div>
              <label className={labelCls}>{t('hr.lavozim.modal.statusLabel')}</label>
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
            <Button onClick={savePosition} disabled={saving} loading={saving}>
              {editPosition ? t('common.save') : t('common.add')}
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
              {t('hr.lavozim.deleteTitle')}
            </DialogTitle>
          </DialogHeader>
          <div className="mt-2">
            <p className="text-sm text-gray-600 dark:text-gray-400">{t('hr.lavozim.deleteConfirm')}</p>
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
