'use client'

import { NumberInput } from '@/components/ui/NumberInput'
import { useState, useMemo, useCallback, useEffect } from 'react'
import { Plus, AlertTriangle, Tags } from 'lucide-react'
import { toast } from '@/lib/toast'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { DataTable, FilterSearchInput, RowActionButton, filterControlCls, toolbarPrimaryCls, type DataTableColumn, type DataTableFilter } from '@/components/ui/data-table'
import { createClient } from '@/lib/supabase/client'
import { readPageCache, writePageCache } from '@/lib/pageCache'
import { formatDateTime } from '@/lib/utils/formatters'
import { cn } from '@/lib/utils'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { useCurrency } from '@/lib/currency/CurrencyContext'
import type { RewardPenaltyTypeDef, RewardPenaltyKind } from '@/lib/types'

type Unit = 'UZS' | '%'
type Category = 'reward' | 'penalty'
type CategoryFilter = 'all' | Category
const emptyForm = { name: '', amount: '', unit: 'UZS' as Unit, description: '' }

type TypeItem = RewardPenaltyTypeDef & { category: Category; createdAt: string }

interface RewardPenaltyTypeRow {
  id: string
  name: string
  amount: number
  kind: RewardPenaltyKind
  category: Category
  description: string | null
  created_at: string | null
}

function mapType(row: RewardPenaltyTypeRow): TypeItem {
  return {
    id: row.id,
    name: row.name,
    amount: Number(row.amount),
    kind: row.kind,
    description: row.description ?? '',
    category: row.category,
    createdAt: row.created_at ?? '',
  }
}

const labelCls = 'block text-[13px] font-medium text-gray-700 dark:text-gray-300 mb-1'
const inputCls = 'w-full h-9 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 text-sm text-gray-900 dark:text-gray-100 placeholder:text-gray-400 dark:placeholder:text-gray-500 outline-none focus:border-gray-400 dark:focus:border-gray-500 transition-colors'
const segBtnCls = (active: boolean) => cn(
  'flex-1 h-8 rounded-md text-[13px] font-medium border transition-colors',
  active
    ? 'bg-white dark:bg-gray-900 shadow-sm border-gray-100 dark:border-gray-700 text-gray-900 dark:text-gray-100'
    : 'border-transparent text-gray-500 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100',
)

/** Bonus = green pill, penalty = red pill (semantic status colours). */
function CategoryPill({ category, label }: { category: Category; label: string }) {
  return (
    <span className={cn(
      'inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium',
      category === 'reward'
        ? 'bg-green-100 text-green-700 dark:bg-green-500/15 dark:text-green-400'
        : 'bg-red-100 text-red-700 dark:bg-red-500/15 dark:text-red-400',
    )}>
      {label}
    </span>
  )
}

export default function MukofotJarimaTurlariPage() {
  const { t } = useLanguage()
  const { formatPrice } = useCurrency()
  const [types, setTypes] = useState<TypeItem[]>([])
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [search, setSearch] = useState('')
  const [categoryFilter, setCategoryFilter] = useState<CategoryFilter>('all')

  const fetchData = useCallback(async () => {
    // Last data: shown at once on return, refreshed in the background.
    const cached = readPageCache<{ types?: TypeItem[] }>('hr/mukofot-jarima-turlari')
    if (cached?.types) {
      setTypes(cached.types)
      setLoading(false)
    } else setLoading(true)
    const supabase = createClient()
    const { data, error } = await supabase.from('reward_penalty_types').select('*').order('created_at', { ascending: false })
    if (error) {
      toast.error(t('common.error'))
    } else {
      const list = (data as RewardPenaltyTypeRow[]).map(mapType)
      setTypes(list)
      writePageCache('hr/mukofot-jarima-turlari', { types: list })
    }
    setLoading(false)
  }, [t])

  useEffect(() => {
    fetchData()
  }, [fetchData])

  const [formSection, setFormSection] = useState<Category>('reward')
  const [isFormOpen, setIsFormOpen] = useState(false)
  const [editType, setEditType] = useState<TypeItem | null>(null)
  const [form, setForm] = useState(emptyForm)
  const [deleteTarget, setDeleteTarget] = useState<TypeItem | null>(null)

  const typeLabel: Record<RewardPenaltyKind, string> = {
    fixed: t('hr.turlari.typeLabel.fixed'),
    percent: t('hr.turlari.typeLabel.percent'),
    oneTime: t('hr.turlari.typeLabel.oneTime'),
    perOccurrence: t('hr.turlari.typeLabel.perOccurrence'),
    perDay: t('hr.turlari.typeLabel.perDay'),
  }
  const categoryText = (c: Category) => (c === 'reward' ? t('hr.list.bonus') : t('hr.list.penalty'))

  function amountLabel(item: TypeItem) {
    return item.kind === 'percent' ? `${item.amount}%` : formatPrice(item.amount)
  }

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    return types.filter(item =>
      (categoryFilter === 'all' || item.category === categoryFilter) &&
      (!q || item.name.toLowerCase().includes(q)),
    )
  }, [types, search, categoryFilter])

  function openAdd() {
    setFormSection(categoryFilter === 'penalty' ? 'penalty' : 'reward')
    setEditType(null)
    setForm(emptyForm)
    setIsFormOpen(true)
  }

  function openEdit(item: TypeItem) {
    setFormSection(item.category)
    setEditType(item)
    setForm({ name: item.name, amount: String(item.amount), unit: item.kind === 'percent' ? '%' : 'UZS', description: item.description })
    setIsFormOpen(true)
  }

  async function saveType() {
    if (!form.name.trim() || !form.amount) {
      toast.error(t('hr.turlari.toasts.requiredError'))
      return
    }
    setSaving(true)
    const supabase = createClient()
    const kind: RewardPenaltyKind = form.unit === '%' ? 'percent' : 'fixed'
    const payload = {
      name: form.name,
      amount: Number(form.amount),
      kind,
      category: formSection,
      description: form.description,
    }
    if (editType) {
      const { error } = await supabase.rpc('update_reward_penalty_type', { p_id: editType.id, p_data: payload })
      setSaving(false)
      if (error) {
        toast.error(t('common.error'))
        return
      }
      toast.success(t('hr.turlari.toasts.updateSuccess'))
    } else {
      const { error } = await supabase.rpc('create_reward_penalty_type', { p_data: payload })
      setSaving(false)
      if (error) {
        toast.error(t('common.error'))
        return
      }
      toast.success(t('hr.turlari.toasts.addSuccess'))
    }
    setIsFormOpen(false)
    fetchData()
  }

  async function executeDelete() {
    if (!deleteTarget) return
    const supabase = createClient()
    const { error } = await supabase.rpc('delete_reward_penalty_type', { p_id: deleteTarget.id })
    if (error) {
      toast.error(t('common.error'))
      return
    }
    toast.success(t('hr.turlari.toasts.deleteSuccess'))
    setDeleteTarget(null)
    fetchData()
  }

  const columns: DataTableColumn<TypeItem>[] = [
    { id: 'name', label: t('hr.list.name'), render: i => i.name, sortValue: i => i.name, maxWidth: 320, hideable: false, className: 'font-medium text-gray-900 dark:text-gray-100' },
    { id: 'category', label: t('hr.list.type'), render: i => <CategoryPill category={i.category} label={categoryText(i.category)} />, title: i => categoryText(i.category), sortValue: i => categoryText(i.category) },
    { id: 'amount', label: t('hr.list.value'), align: 'right', render: amountLabel, sortValue: i => i.amount, defaultVisible: false, className: 'tabular-nums font-medium text-gray-900 dark:text-gray-100' },
    { id: 'kind', label: t('hr.list.calculation'), render: i => typeLabel[i.kind], sortValue: i => typeLabel[i.kind], defaultVisible: false },
    { id: 'description', label: t('hr.list.description'), render: i => i.description || '—', maxWidth: 280, defaultVisible: false, className: 'text-gray-500 dark:text-gray-400' },
    { id: 'created', label: t('hr.list.created'), render: i => (i.createdAt ? formatDateTime(i.createdAt) : '—'), sortValue: i => i.createdAt, className: 'tabular-nums text-gray-500 dark:text-gray-400' },
  ]

  const filters: DataTableFilter[] = [
    { id: 'search', label: t('dataTable.search'), wide: true, render: () => <FilterSearchInput value={search} onChange={setSearch} placeholder={t('hr.list.searchPlaceholder')} /> },
    {
      id: 'category', label: t('hr.list.type'), render: () => (
        <select value={categoryFilter} onChange={e => setCategoryFilter(e.target.value as CategoryFilter)} className={filterControlCls}>
          <option value="all">{t('hr.list.allTypes')}</option>
          <option value="reward">{t('hr.list.bonus')}</option>
          <option value="penalty">{t('hr.list.penalty')}</option>
        </select>
      ),
    },
  ]

  return (
    <div className="space-y-5">
      <h1 className="sr-only">{t('hr.turlari.title')}</h1>

      <DataTable
        tableId="hr-mukofot-jarima-turlari"
        rows={filtered}
        columns={columns}
        getRowId={i => i.id}
        loading={loading && types.length === 0}
        emptyIcon={Tags}
        emptyText={t('hr.list.typesNotFound')}
        resetKey={`${search}|${categoryFilter}`}
        actions={i => (
          <>
            <RowActionButton kind="edit" label={t('common.edit')} onClick={() => openEdit(i)} />
            <RowActionButton kind="delete" label={t('common.delete')} onClick={() => setDeleteTarget(i)} />
          </>
        )}
        toolbarLeft={
          <button type="button" onClick={openAdd} className={toolbarPrimaryCls}>
            <Plus className="h-4 w-4" /> {t('hr.list.addType')}
          </button>
        }
        filters={filters}
        onResetFilters={() => { setSearch(''); setCategoryFilter('all') }}
        filtersActive={!!search || categoryFilter !== 'all'}
      />

      {/* Add / Edit Modal */}
      <Dialog open={isFormOpen} onOpenChange={setIsFormOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{editType ? t('hr.list.editTypeTitle') : t('hr.list.addTypeTitle')}</DialogTitle>
          </DialogHeader>
          <div className="space-y-4 mt-2">
            <div>
              <label className={labelCls}>{t('hr.list.type')}</label>
              <div className="flex gap-1 rounded-lg bg-gray-100 dark:bg-gray-800 p-0.5">
                {(['reward', 'penalty'] as const).map(c => (
                  <button key={c} type="button" onClick={() => setFormSection(c)} className={segBtnCls(formSection === c)}>
                    {categoryText(c)}
                  </button>
                ))}
              </div>
            </div>
            <div>
              <label className={labelCls}>{t('hr.turlari.modal.name')}</label>
              <input
                value={form.name}
                onChange={e => setForm(f => ({ ...f, name: e.target.value }))}
                className={inputCls}
                placeholder={t('hr.turlari.modal.namePlaceholder')}
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className={labelCls}>{t('hr.turlari.modal.amount')}</label>
                <NumberInput
                  value={form.amount}
                  onChange={e => setForm(f => ({ ...f, amount: e.target.value }))}
                  className={inputCls}
                  placeholder={t('hr.turlari.modal.amountPlaceholder')}
                />
              </div>
              <div>
                <label className={labelCls}>{t('hr.list.calculation')}</label>
                <div className="flex gap-1 rounded-lg bg-gray-100 dark:bg-gray-800 p-0.5">
                  {(['UZS', '%'] as const).map(u => (
                    <button key={u} type="button" onClick={() => setForm(f => ({ ...f, unit: u }))} className={segBtnCls(form.unit === u)}>
                      {u === 'UZS' ? t('hr.turlari.modal.unitUZS') : t('hr.turlari.modal.unitPercent')}
                    </button>
                  ))}
                </div>
              </div>
            </div>
            <div>
              <label className={labelCls}>{t('hr.turlari.modal.description')}</label>
              <textarea
                value={form.description}
                onChange={e => setForm(f => ({ ...f, description: e.target.value }))}
                rows={2}
                className="w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 py-2 text-sm text-gray-900 dark:text-gray-100 placeholder:text-gray-400 dark:placeholder:text-gray-500 outline-none focus:border-gray-400 dark:focus:border-gray-500 resize-none transition-colors"
                placeholder={t('hr.turlari.modal.descriptionPlaceholder')}
              />
            </div>
          </div>
          <DialogFooter className="mt-4">
            <Button variant="outline" onClick={() => setIsFormOpen(false)}>{t('common.cancel')}</Button>
            <Button onClick={saveType} disabled={saving} loading={saving}>
              {editType ? t('common.save') : t('common.add')}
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
              {t('hr.list.deleteTypeTitle')}
            </DialogTitle>
          </DialogHeader>
          <div className="mt-2">
            <p className="text-sm text-gray-600 dark:text-gray-400">{t('hr.list.deleteTypeConfirm')}</p>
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
