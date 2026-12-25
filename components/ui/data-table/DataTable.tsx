'use client'

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ArrowDown, ArrowUp, ArrowUpDown, ChevronLeftIcon, ChevronRightIcon, Eye, Loader2, Pencil, Trash2, X, type LucideIcon } from 'lucide-react'
import { PaginationContent, PaginationEllipsis, PaginationItem, PaginationLink, PaginationRoot } from '@/components/ui/Pagination'
import { cn } from '@/lib/utils'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import type { DataTableColumn, DataTableFilter, Density, SortState } from './types'
import { useTableSettings } from './useTableSettings'
import { TableToolbar } from './TableToolbar'
import { FilterPanel } from './FilterPanel'
import { TableSettingsDialog } from './TableSettingsDialog'

const checkboxCls = 'h-4 w-4 cursor-pointer rounded border-gray-300 dark:border-gray-600 accent-slate-900 dark:accent-gray-100 align-middle'

const CELL_PAD: Record<Density, string> = {
  compact: 'px-3 py-1.5',
  normal: 'px-4 py-2.5',
  comfortable: 'px-4 py-3.5',
}
const HEAD_PAD: Record<Density, string> = {
  compact: 'px-3 py-2',
  normal: 'px-4 py-2.5',
  comfortable: 'px-4 py-3',
}

const alignCls = (a: DataTableColumn<unknown>['align']) => (a === 'right' ? 'text-right' : a === 'center' ? 'text-center' : 'text-left')

export interface DataTableProps<T> {
  /** localStorage key suffix: `stylepro-table:<tableId>`. */
  tableId: string
  /** Already filtered rows (sorting/pagination happen here). */
  rows: T[]
  columns: DataTableColumn<T>[]
  getRowId: (row: T) => string
  loading?: boolean
  emptyIcon?: LucideIcon
  emptyText?: string
  onRowClick?: (row: T) => void
  /** Defaults to true when onRowClick is set. */
  isRowClickable?: (row: T) => boolean
  rowClassName?: (row: T) => string | undefined | false
  selectable?: boolean
  /** Called with the currently selected rows after selection changes. */
  onSelectionChange?: (rows: T[]) => void
  /** Column sums over all filtered rows in the footer bar. */
  totals?: boolean
  /** Right "Actions" column. */
  actions?: (row: T) => ReactNode
  pageSize?: number
  /** Changing it resets to page 1 (pass a filter signature). */
  resetKey?: string
  /** Toolbar left side (Add / Export buttons). */
  toolbarLeft?: ReactNode
  filters?: DataTableFilter[]
  onResetFilters?: () => void
  filtersActive?: boolean
  /** KPI cards; the eye button toggles them. */
  summary?: ReactNode
  /** Rendered right above the table card (hints). */
  beforeTable?: ReactNode
}

export function DataTable<T>({
  tableId, rows, columns, getRowId, loading, emptyIcon: EmptyIcon, emptyText, onRowClick, isRowClickable, rowClassName,
  selectable, onSelectionChange, totals, actions, pageSize = 50, resetKey = '', toolbarLeft, filters = [], onResetFilters, filtersActive, summary, beforeTable,
}: DataTableProps<T>) {
  const { t } = useLanguage()
  const settings = useTableSettings(tableId, columns, filters)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [sort, setSort] = useState<SortState | null>(null)
  const [selected, setSelected] = useState<Set<string>>(() => new Set())
  // Page is tied to resetKey: a new filter signature starts at page 1 (no effect needed).
  const [pageState, setPageState] = useState({ key: resetKey, page: 1 })

  const colById = useMemo(() => new Map(columns.map(c => [c.id, c])), [columns])
  const visibleCols = settings.columns.filter(e => e.visible).map(e => colById.get(e.id)).filter((c): c is DataTableColumn<T> => !!c)
  const filterById = new Map(filters.map(f => [f.id, f]))
  const visibleFilters = settings.filters.filter(e => e.visible).map(e => filterById.get(e.id)).filter((f): f is DataTableFilter => !!f)
  const sumCols = columns.filter(c => c.sum)

  const sorted = useMemo(() => {
    const col = sort ? colById.get(sort.id) : undefined
    if (!sort || !col?.sortValue) return rows
    const get = col.sortValue
    const dir = sort.dir === 'asc' ? 1 : -1
    return [...rows].sort((a, b) => {
      const va = get(a), vb = get(b)
      const ea = va === null || va === undefined || va === ''
      const eb = vb === null || vb === undefined || vb === ''
      if (ea || eb) return ea === eb ? 0 : ea ? 1 : -1 // empty values always last
      if (typeof va === 'number' && typeof vb === 'number') return (va - vb) * dir
      return String(va).localeCompare(String(vb), undefined, { numeric: true }) * dir
    })
  }, [rows, sort, colById])

  const totalPages = Math.max(1, Math.ceil(sorted.length / pageSize))
  const page = Math.min(pageState.key === resetKey ? pageState.page : 1, totalPages)
  const setPage = (p: number) => setPageState({ key: resetKey, page: p })
  const paged = sorted.slice((page - 1) * pageSize, page * pageSize)

  const picked = useMemo(() => selectable ? rows.filter(r => selected.has(getRowId(r))) : [], [selectable, rows, selected, getRowId])
  // Notify only when the picked set really changed. `picked` is a new array on every render
  // whenever the caller passes an inline getRowId, and a parent that stores the list in state
  // would otherwise re-render forever (the page then never finishes a navigation away).
  const lastPickedKey = useRef<string | null>(null)
  useEffect(() => {
    const key = picked.map(getRowId).join('\u0001')
    if (key === lastPickedKey.current) return
    lastPickedKey.current = key
    onSelectionChange?.(picked)
  }, [onSelectionChange, picked, getRowId])
  const pageIds = paged.map(getRowId)
  const pagePickedCount = pageIds.filter(id => selected.has(id)).length
  const allPicked = rows.length > 0 && picked.length === rows.length

  function toggleRow(id: string) {
    setSelected(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }
  function togglePage() {
    setSelected(prev => {
      const next = new Set(prev)
      if (pageIds.every(id => next.has(id))) pageIds.forEach(id => next.delete(id))
      else pageIds.forEach(id => next.add(id))
      return next
    })
  }
  function toggleSort(id: string) {
    setSort(prev => (prev?.id === id ? { id, dir: prev.dir === 'asc' ? 'desc' : 'asc' } : { id, dir: 'asc' }))
    setPage(1)
  }

  const density = settings.density
  const wrap = density === 'comfortable'


  return (
    <div className="space-y-4">
      <TableToolbar
        left={toolbarLeft}
        filtersOpen={settings.filtersOpen}
        onToggleFilters={filters.length > 0 ? () => settings.setFiltersOpen(!settings.filtersOpen) : undefined}
        onReset={onResetFilters}
        resetDisabled={filtersActive === false}
        onOpenSettings={() => setSettingsOpen(true)}
        summaryVisible={settings.summaryVisible}
        onToggleSummary={summary ? () => settings.setSummaryVisible(!settings.summaryVisible) : undefined}
      />
      {settings.filtersOpen && <FilterPanel filters={visibleFilters} />}
      {summary && settings.summaryVisible && summary}
      {beforeTable}

      <div className="rounded-xl bg-white dark:bg-gray-900 border border-gray-100 dark:border-gray-800 shadow-sm overflow-hidden">
        {loading ? (
          <div className="flex h-48 items-center justify-center"><Loader2 className="h-5 w-5 animate-spin text-gray-400" /></div>
        ) : rows.length === 0 ? (
          <div className="flex h-48 flex-col items-center justify-center gap-2 text-sm text-gray-400 dark:text-gray-500">
            {EmptyIcon && <EmptyIcon className="h-6 w-6" />}
            {emptyText ?? t('dataTable.empty')}
          </div>
        ) : (
          <>
            {/* Phones: one card per row, a wide table showed only its first two columns. */}
            <ul className="divide-y divide-gray-100 dark:divide-gray-800 sm:hidden">
              {paged.map(row => {
                const id = getRowId(row)
                const clickable = !!onRowClick && (isRowClickable ? isRowClickable(row) : true)
                const [head, ...rest] = visibleCols
                return (
                  <li key={id} onClick={clickable ? () => onRowClick!(row) : undefined} className={cn('px-4 py-3 text-sm', clickable && 'cursor-pointer', rowClassName?.(row))}>
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0 font-medium text-gray-900 dark:text-gray-100">{head?.render(row)}</div>
                      {actions && <div className="flex shrink-0 items-center gap-0.5" onClick={e => e.stopPropagation()}>{actions(row)}</div>}
                    </div>
                    <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1.5">
                      {rest.map(c => (
                        <div key={c.id} className="min-w-0">
                          <dt className="text-xs text-gray-400 dark:text-gray-500">{c.label}</dt>
                          <dd className="truncate text-gray-700 dark:text-gray-300">{c.render(row)}</dd>
                        </div>
                      ))}
                    </dl>
                  </li>
                )
              })}
            </ul>

            <div className="hidden overflow-x-auto sm:block">
              <table className="w-full text-sm">
                <thead className="bg-gray-50/70 dark:bg-gray-800/40">
                  <tr className="border-b border-gray-100 dark:border-gray-800 text-gray-500 dark:text-gray-400">
                    {selectable && (
                      <th className={cn('w-10', HEAD_PAD[density])}>
                        <input
                          type="checkbox"
                          checked={pageIds.length > 0 && pagePickedCount === pageIds.length}
                          ref={el => { if (el) el.indeterminate = pagePickedCount > 0 && pagePickedCount < pageIds.length }}
                          onChange={togglePage}
                          aria-label={t('dataTable.selectPage')}
                          className={checkboxCls}
                        />
                      </th>
                    )}
                    {visibleCols.map(c => {
                      const active = sort?.id === c.id
                      const SortIcon = active ? (sort.dir === 'asc' ? ArrowUp : ArrowDown) : ArrowUpDown
                      return (
                        <th key={c.id} className={cn('font-medium whitespace-nowrap', HEAD_PAD[density], alignCls(c.align))} aria-sort={active ? (sort.dir === 'asc' ? 'ascending' : 'descending') : undefined}>
                          {c.sortValue ? (
                            <button
                              type="button"
                              onClick={() => toggleSort(c.id)}
                              className={cn('inline-flex items-center gap-1 transition-colors hover:text-gray-900 dark:hover:text-gray-100', active && 'text-gray-900 dark:text-gray-100', c.align === 'right' && 'flex-row-reverse')}
                            >
                              {c.label}
                              <SortIcon className={cn('h-3.5 w-3.5 shrink-0', active ? 'text-gray-900 dark:text-gray-100' : 'text-gray-300 dark:text-gray-600')} />
                            </button>
                          ) : (c.header ?? c.label)}
                        </th>
                      )
                    })}
                    {actions && <th className={cn('sticky right-0 bg-gray-50 dark:bg-gray-800 font-medium text-right whitespace-nowrap', HEAD_PAD[density])}>{t('dataTable.actions')}</th>}
                  </tr>
                </thead>
                <tbody>
                  {paged.map(row => {
                    const id = getRowId(row)
                    const clickable = !!onRowClick && (isRowClickable ? isRowClickable(row) : true)
                    const isPicked = selected.has(id)
                    return (
                      <tr
                        key={id}
                        onClick={clickable ? () => onRowClick!(row) : undefined}
                        className={cn(
                          'border-b border-gray-50 dark:border-gray-800/60 last:border-0 hover:bg-gray-50 dark:hover:bg-gray-800/40 transition-colors',
                          clickable && 'cursor-pointer',
                          isPicked && 'bg-gray-50 dark:bg-gray-800/40',
                          rowClassName?.(row),
                        )}
                      >
                        {selectable && (
                          <td className={cn('w-10', CELL_PAD[density])} onClick={e => e.stopPropagation()}>
                            <input type="checkbox" checked={isPicked} onChange={() => toggleRow(id)} aria-label={t('dataTable.selectRow')} className={checkboxCls} />
                          </td>
                        )}
                        {visibleCols.map(c => {
                          const content = c.render(row)
                          const title = c.title ? c.title(row) : typeof content === 'string' || typeof content === 'number' ? String(content) : undefined
                          return (
                            <td key={c.id} title={title} className={cn(CELL_PAD[density], alignCls(c.align), !wrap && 'whitespace-nowrap', 'text-gray-700 dark:text-gray-300', c.className)}>
                              {c.maxWidth && !wrap
                                ? <div className="truncate" style={{ maxWidth: c.maxWidth }}>{content}</div>
                                : content}
                            </td>
                          )
                        })}
                        {actions && (
                          <td className={cn('sticky right-0 bg-white dark:bg-gray-900 text-right whitespace-nowrap', CELL_PAD[density], 'py-1')} onClick={e => e.stopPropagation()}>
                            <div className="inline-flex items-center justify-end gap-0.5">{actions(row)}</div>
                          </td>
                        )}
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 border-t border-gray-100 dark:border-gray-800 bg-gray-50/70 dark:bg-gray-800/40 px-4 py-3">
              <div className="flex flex-wrap items-baseline gap-x-6 gap-y-1 text-sm text-gray-500 dark:text-gray-400 tabular-nums">
                <span>{t('dataTable.shownOf').replace('{shown}', String(paged.length)).replace('{total}', String(rows.length))}</span>
                {totals && sumCols.map(c => (
                  <span key={c.id} className="flex items-baseline gap-1.5">
                    {c.label}:
                    <b className="text-base font-semibold text-gray-900 dark:text-gray-100">{c.sum!(rows)}</b>
                  </span>
                ))}
              </div>
              <PageNav page={page} totalPages={totalPages} onChange={setPage} />
            </div>
          </>
        )}
      </div>

      {picked.length > 0 && (
        <div className="fixed bottom-6 left-1/2 z-40 flex -translate-x-1/2 items-center gap-6 rounded-xl bg-slate-900 dark:bg-gray-100 px-5 py-2.5 text-white dark:text-gray-900 shadow-lg">
          <div className="leading-tight">
            <p className="text-base font-semibold tabular-nums">{picked.length}</p>
            <p className="text-[11.5px] text-gray-300 dark:text-gray-600">{t('dataTable.selected')}</p>
          </div>
          {sumCols.map(c => (
            <div key={c.id} className="leading-tight">
              <p className="text-base font-semibold tabular-nums whitespace-nowrap">{c.sum!(picked)}</p>
              <p className="text-[11.5px] text-gray-300 dark:text-gray-600">{c.label}</p>
            </div>
          ))}
          {!allPicked && (
            <button type="button" onClick={() => setSelected(new Set(rows.map(getRowId)))} className="rounded-lg px-2 py-1 text-xs font-medium text-gray-300 dark:text-gray-600 hover:bg-white/10 dark:hover:bg-black/10 hover:text-white dark:hover:text-gray-900 transition-colors whitespace-nowrap">
              {t('dataTable.selectAllTotal').replace('{total}', String(rows.length))}
            </button>
          )}
          <button type="button" onClick={() => setSelected(new Set())} aria-label={t('dataTable.clearSelection')} title={t('dataTable.clearSelection')} className="flex h-7 w-7 items-center justify-center rounded-lg text-gray-300 dark:text-gray-600 hover:bg-white/10 dark:hover:bg-black/10 hover:text-white dark:hover:text-gray-900 transition-colors">
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      <TableSettingsDialog
        open={settingsOpen}
        onOpenChange={setSettingsOpen}
        settings={settings}
        columns={columns.map(c => ({ id: c.id, label: c.label, locked: c.hideable === false }))}
        filters={filters.map(f => ({ id: f.id, label: f.label }))}
      />
    </div>
  )
}

/** Compact page navigation built from the shared pagination primitives (monochrome active page). */
function PageNav({ page, totalPages, onChange }: { page: number; totalPages: number; onChange: (p: number) => void }) {
  if (totalPages <= 1) return null
  const delta = 2
  const start = Math.max(1, page - delta)
  const end = Math.min(totalPages, page + delta)
  const pages: number[] = []
  for (let i = start; i <= end; i++) pages.push(i)
  const navCls = 'flex h-7 w-7 items-center justify-center rounded-lg text-gray-500 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-800 disabled:opacity-30 disabled:cursor-not-allowed transition-colors'
  const pageCls = (active: boolean) => cn(
    'flex h-7 min-w-7 items-center justify-center rounded-lg border px-1.5 text-xs font-medium tabular-nums transition-colors',
    active
      ? 'bg-blue-600 dark:bg-blue-500 shadow-sm border-blue-600 dark:border-blue-500 text-white dark:text-white'
      : 'border-transparent text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-800',
  )
  const link = (p: number) => (
    <PaginationItem key={p}>
      <PaginationLink className={pageCls(p === page)} isActive={p === page} render={<button type="button" onClick={() => onChange(p)} />}>{p}</PaginationLink>
    </PaginationItem>
  )
  return (
    <PaginationRoot className="mx-0 w-auto justify-end">
      <PaginationContent className="gap-0.5">
        <PaginationItem>
          <PaginationLink aria-label="Previous" className={navCls} render={<button type="button" disabled={page === 1} onClick={() => onChange(page - 1)} />}>
            <ChevronLeftIcon className="h-3.5 w-3.5" />
          </PaginationLink>
        </PaginationItem>
        {start > 1 && link(1)}
        {start > 2 && <PaginationEllipsis className="h-7 w-7 text-gray-300 dark:text-gray-600" />}
        {pages.map(link)}
        {end < totalPages - 1 && <PaginationEllipsis className="h-7 w-7 text-gray-300 dark:text-gray-600" />}
        {end < totalPages && link(totalPages)}
        <PaginationItem>
          <PaginationLink aria-label="Next" className={navCls} render={<button type="button" disabled={page === totalPages} onClick={() => onChange(page + 1)} />}>
            <ChevronRightIcon className="h-3.5 w-3.5" />
          </PaginationLink>
        </PaginationItem>
      </PaginationContent>
    </PaginationRoot>
  )
}

const ACTION_ICON = { view: Eye, edit: Pencil, delete: Trash2 } as const

/** Icon button for the Actions column (view / edit / delete). */
export function RowActionButton({ kind, label, onClick, disabled }: { kind: keyof typeof ACTION_ICON; label: string; onClick: () => void; disabled?: boolean }) {
  const Icon = ACTION_ICON[kind]
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-label={label}
      title={label}
      className={cn(
        'flex h-7 w-7 items-center justify-center rounded-lg transition-colors disabled:opacity-40 disabled:cursor-not-allowed',
        kind === 'delete'
          ? 'ml-3 text-red-500 hover:bg-red-50 hover:text-red-600 dark:text-red-400 dark:hover:bg-red-500/10 dark:hover:text-red-300'
          : 'text-gray-400 hover:bg-gray-100 hover:text-gray-900 dark:hover:bg-gray-800 dark:hover:text-gray-100',
      )}
    >
      <Icon className="h-3.5 w-3.5" />
    </button>
  )
}
