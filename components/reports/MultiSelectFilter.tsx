'use client'

import { useMemo, useState } from 'react'
import { Check, ChevronsUpDown, Search } from 'lucide-react'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { cn } from '@/lib/utils'

// Labelled, searchable multi-select for report filters. An empty selection
// means "everything" (shown as the placeholder), same as the other filters.
// Long lists render only the first MAX_SHOWN matches until the user searches.

export interface MultiSelectOption { value: string; label: string }

const MAX_SHOWN = 100

export function MultiSelectFilter({
  label, options, selected, onChange, placeholder, className,
}: {
  label: string
  options: MultiSelectOption[]
  selected: string[]
  onChange: (next: string[]) => void
  placeholder: string
  className?: string
}) {
  const { t } = useLanguage()
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')

  const chosen = useMemo(() => new Set(selected), [selected])
  const matches = useMemo(() => {
    const q = query.trim().toLowerCase()
    return q ? options.filter(o => o.label.toLowerCase().includes(q)) : options
  }, [options, query])
  const shown = matches.slice(0, MAX_SHOWN)

  const summary = selected.length === 0
    ? placeholder
    : selected.length === 1
      ? (options.find(o => o.value === selected[0])?.label ?? placeholder)
      : `${selected.length} ${t('reportsKit.selected')}`

  function toggle(value: string) {
    onChange(chosen.has(value) ? selected.filter(v => v !== value) : [...selected, value])
  }

  return (
    <div className={cn('min-w-0', className)}>
      <p className="mb-1 text-xs font-medium text-gray-700 dark:text-gray-300">{label}</p>
      <Popover open={open} onOpenChange={o => { setOpen(o); if (!o) setQuery('') }}>
        <PopoverTrigger
          render={
            <button
              type="button"
              className="flex h-9 w-44 items-center justify-between gap-2 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 text-left text-[13px] outline-none focus:border-gray-400 dark:focus:border-gray-500 transition-colors"
            />
          }
        >
          <span className={cn('truncate', selected.length === 0 ? 'text-gray-400 dark:text-gray-500' : 'text-gray-900 dark:text-gray-100')}>{summary}</span>
          <ChevronsUpDown className="h-3.5 w-3.5 shrink-0 text-gray-400" />
        </PopoverTrigger>
        <PopoverContent align="start" className="w-64 p-0">
          <div className="border-b border-gray-100 dark:border-gray-800 p-2">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-gray-400" />
              <input
                autoFocus
                value={query}
                onChange={e => setQuery(e.target.value)}
                placeholder={t('reportsKit.search')}
                className="h-8 w-full rounded-md bg-gray-100 dark:bg-gray-800 pl-8 pr-2 text-[13px] text-gray-900 dark:text-gray-100 placeholder:text-gray-400 outline-none"
              />
            </div>
            <div className="mt-2 flex items-center justify-between px-1 text-xs">
              <button type="button" onClick={() => onChange([...new Set([...selected, ...matches.map(o => o.value)])])} className="text-gray-600 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100 transition-colors">
                {t('reportsKit.selectAll')}
              </button>
              <button type="button" onClick={() => onChange([])} className="text-gray-600 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100 transition-colors">
                {t('reportsKit.clear')}
              </button>
            </div>
            {matches.length > MAX_SHOWN && (
              <p className="mt-1.5 px-1 text-[11px] text-gray-400 dark:text-gray-500">{t('reportsKit.tooMany')}</p>
            )}
          </div>
          <div className="max-h-64 overflow-y-auto py-1">
            {shown.length === 0 && <p className="px-3 py-4 text-center text-xs text-gray-400">{t('reportsKit.empty')}</p>}
            {shown.map(o => {
              const on = chosen.has(o.value)
              return (
                <button
                  key={o.value}
                  type="button"
                  onClick={() => toggle(o.value)}
                  className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-[13px] hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors"
                >
                  <span className={cn('flex h-4 w-4 shrink-0 items-center justify-center rounded border', on ? 'border-gray-900 bg-gray-900 dark:border-gray-100 dark:bg-gray-100' : 'border-gray-300 dark:border-gray-600')}>
                    {on && <Check className="h-3 w-3 text-white dark:text-gray-900" />}
                  </span>
                  <span className="truncate text-gray-800 dark:text-gray-200">{o.label}</span>
                </button>
              )
            })}
          </div>
        </PopoverContent>
      </Popover>
    </div>
  )
}
