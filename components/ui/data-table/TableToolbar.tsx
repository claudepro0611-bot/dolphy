'use client'

import type { ReactNode } from 'react'
import { Eye, EyeOff, RotateCcw, Settings2, SlidersHorizontal } from 'lucide-react'
import { cn } from '@/lib/utils'
import { useLanguage } from '@/lib/i18n/LanguageContext'

/** Secondary (outline) toolbar button; `active` = the white elevated state. */
export const toolbarBtnCls = (active = false) => cn(
  'inline-flex h-9 items-center gap-1.5 rounded-lg border px-3 text-sm font-medium transition-colors disabled:opacity-50 disabled:cursor-not-allowed',
  active
    ? 'bg-white dark:bg-gray-900 shadow-sm border-gray-100 dark:border-gray-700 text-gray-900 dark:text-gray-100'
    : 'bg-white dark:bg-gray-900 border-gray-200 dark:border-gray-700 text-gray-600 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-800 hover:text-gray-900 dark:hover:text-gray-100',
)

/** Primary toolbar action ("Add ..."). */
export const toolbarPrimaryCls = 'inline-flex h-9 items-center gap-2 rounded-lg bg-slate-900 hover:bg-slate-800 dark:bg-gray-100 dark:hover:bg-white px-4 text-sm font-medium text-white dark:text-gray-900 transition-colors disabled:opacity-50'

/** Export-class action (indigo accent per the design system). */
export const toolbarExportCls = 'inline-flex h-9 items-center gap-2 rounded-lg bg-indigo-600 hover:bg-indigo-700 px-4 text-sm font-medium text-white transition-colors disabled:opacity-50'

interface TableToolbarProps {
  /** Left side: primary "Add" button, import/export. */
  left?: ReactNode
  filtersOpen?: boolean
  onToggleFilters?: () => void
  onReset?: () => void
  resetDisabled?: boolean
  onOpenSettings?: () => void
  /** Eye toggle (summary cards); omitted when undefined. */
  summaryVisible?: boolean
  onToggleSummary?: () => void
}

export function TableToolbar({ left, filtersOpen, onToggleFilters, onReset, resetDisabled, onOpenSettings, summaryVisible, onToggleSummary }: TableToolbarProps) {
  const { t } = useLanguage()
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="flex flex-wrap items-center gap-2">{left}</div>
      <div className="flex flex-wrap items-center gap-2">
        {onToggleFilters && (
          <button type="button" onClick={onToggleFilters} aria-pressed={!!filtersOpen} className={toolbarBtnCls(!!filtersOpen)}>
            <SlidersHorizontal className="h-4 w-4 text-gray-400" /> {t('dataTable.filter')}
          </button>
        )}
        {onReset && (
          <button type="button" onClick={onReset} disabled={resetDisabled} className={toolbarBtnCls()}>
            <RotateCcw className="h-4 w-4 text-gray-400" /> {t('dataTable.reset')}
          </button>
        )}
        {onOpenSettings && (
          <button type="button" onClick={onOpenSettings} className={toolbarBtnCls()}>
            <Settings2 className="h-4 w-4 text-gray-400" /> {t('dataTable.settings')}
          </button>
        )}
        {onToggleSummary && (
          <button
            type="button"
            onClick={onToggleSummary}
            aria-label={summaryVisible ? t('dataTable.hideSummary') : t('dataTable.showSummary')}
            title={summaryVisible ? t('dataTable.hideSummary') : t('dataTable.showSummary')}
            className={cn(toolbarBtnCls(), 'w-9 justify-center px-0')}
          >
            {summaryVisible ? <Eye className="h-4 w-4 text-gray-400" /> : <EyeOff className="h-4 w-4 text-gray-400" />}
          </button>
        )}
      </div>
    </div>
  )
}
