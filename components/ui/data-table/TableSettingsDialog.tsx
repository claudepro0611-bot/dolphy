'use client'

import { useState } from 'react'
import { GripVertical } from 'lucide-react'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { cn } from '@/lib/utils'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { DENSITIES, type Density, type OrderEntry } from './types'
import type { TableSettings } from './useTableSettings'
import { filterControlCls } from './FilterPanel'

interface ListItem { id: string; label: string; locked?: boolean }

interface TableSettingsDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  settings: TableSettings
  columns: ListItem[]
  filters: ListItem[]
}

const DENSITY_KEY = { compact: 'dataTable.densityCompact', normal: 'dataTable.densityNormal', comfortable: 'dataTable.densityComfortable' } as const

export function TableSettingsDialog({ open, onOpenChange, settings, columns, filters }: TableSettingsDialogProps) {
  const { t } = useLanguage()
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{t('dataTable.settingsTitle')}</DialogTitle>
          <DialogDescription>{t('dataTable.settingsSubtitle')}</DialogDescription>
        </DialogHeader>
        {/* Mounted per open, so the draft always starts from the saved settings. */}
        {open && <SettingsBody settings={settings} columns={columns} filters={filters} onClose={() => onOpenChange(false)} densityLabel={d => t(DENSITY_KEY[d])} />}
      </DialogContent>
    </Dialog>
  )
}

function SettingsBody({ settings, columns, filters, onClose, densityLabel }: {
  settings: TableSettings
  columns: ListItem[]
  filters: ListItem[]
  onClose: () => void
  densityLabel: (d: Density) => string
}) {
  const { t } = useLanguage()
  const [density, setDensity] = useState<Density>(settings.density)
  const [cols, setCols] = useState<OrderEntry[]>(settings.columns)
  const [fils, setFils] = useState<OrderEntry[]>(settings.filters)

  return (
    <>
      <label className="block">
        <span className="mb-1 block text-xs font-medium text-gray-500 dark:text-gray-400">{t('dataTable.density')}</span>
        <select value={density} onChange={e => setDensity(e.target.value as Density)} className={cn(filterControlCls, 'sm:w-60')}>
          {DENSITIES.map(d => <option key={d} value={d}>{densityLabel(d)}</option>)}
        </select>
      </label>
      <div className={cn('grid gap-4', fils.length > 0 && 'sm:grid-cols-2')}>
        {fils.length > 0 && <OrderList title={t('dataTable.filters')} entries={fils} items={filters} onChange={setFils} />}
        <OrderList title={t('dataTable.columns')} entries={cols} items={columns} onChange={setCols} />
      </div>
      <p className="text-xs text-gray-400 dark:text-gray-500">{t('dataTable.dragHint')}</p>
      <div className="-mx-4 -mb-4 flex justify-end gap-2 rounded-b-xl border-t border-gray-100 dark:border-gray-800 bg-gray-50 dark:bg-gray-900/60 p-4">
        <button type="button" onClick={onClose}
          className="rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-4 py-2 text-sm font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors">
          {t('dataTable.cancel')}
        </button>
        <button type="button" onClick={() => { settings.save({ density, columns: cols, filters: fils }); onClose() }}
          className="rounded-lg bg-slate-900 hover:bg-slate-800 dark:bg-gray-100 dark:hover:bg-white px-4 py-2 text-sm font-medium text-white dark:text-gray-900 transition-colors">
          {t('dataTable.save')}
        </button>
      </div>
    </>
  )
}

/** Checkbox list reorderable with HTML5 drag and drop. */
function OrderList({ title, entries, items, onChange }: { title: string; entries: OrderEntry[]; items: ListItem[]; onChange: (next: OrderEntry[]) => void }) {
  const [dragId, setDragId] = useState<string | null>(null)
  const [overId, setOverId] = useState<string | null>(null)
  const byId = new Map(items.map(i => [i.id, i]))

  function moveTo(targetId: string) {
    if (!dragId || dragId === targetId) return
    const from = entries.findIndex(e => e.id === dragId)
    const to = entries.findIndex(e => e.id === targetId)
    if (from < 0 || to < 0) return
    const next = [...entries]
    const [moved] = next.splice(from, 1)
    next.splice(to, 0, moved)
    onChange(next)
  }

  return (
    <div className="min-w-0">
      <p className="mb-1.5 text-xs font-medium text-gray-500 dark:text-gray-400">{title}</p>
      <ul className="max-h-72 space-y-0.5 overflow-y-auto rounded-lg border border-gray-100 dark:border-gray-800 p-1">
        {entries.map(e => {
          const item = byId.get(e.id)
          if (!item) return null
          return (
            <li
              key={e.id}
              draggable
              onDragStart={ev => { setDragId(e.id); ev.dataTransfer.effectAllowed = 'move' }}
              onDragOver={ev => { ev.preventDefault(); setOverId(e.id) }}
              onDragLeave={() => setOverId(prev => (prev === e.id ? null : prev))}
              onDrop={ev => { ev.preventDefault(); moveTo(e.id); setDragId(null); setOverId(null) }}
              onDragEnd={() => { setDragId(null); setOverId(null) }}
              className={cn(
                'flex items-center gap-2 rounded-md px-2 py-1.5 text-sm text-gray-700 dark:text-gray-300 transition-colors',
                overId === e.id && dragId !== e.id ? 'bg-gray-100 dark:bg-gray-800' : 'hover:bg-gray-50 dark:hover:bg-gray-800/60',
                dragId === e.id && 'opacity-50',
              )}
            >
              <GripVertical className="h-4 w-4 shrink-0 cursor-grab text-gray-300 dark:text-gray-600" />
              <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 select-none">
                <input
                  type="checkbox"
                  checked={e.visible}
                  disabled={item.locked}
                  onChange={() => onChange(entries.map(x => (x.id === e.id ? { ...x, visible: !x.visible } : x)))}
                  className="h-4 w-4 shrink-0 cursor-pointer rounded border-gray-300 dark:border-gray-600 accent-slate-900 dark:accent-gray-100 disabled:cursor-not-allowed disabled:opacity-50"
                />
                <span className="truncate">{item.label}</span>
              </label>
            </li>
          )
        })}
      </ul>
    </div>
  )
}
