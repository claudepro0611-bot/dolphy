'use client'

import { Search } from 'lucide-react'
import { cn } from '@/lib/utils'
import type { DataTableFilter } from './types'

/** Native select / text input inside the filter panel. */
export const filterControlCls = 'h-9 w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 text-sm text-gray-900 dark:text-gray-100 placeholder:text-gray-400 dark:placeholder:text-gray-500 outline-none focus:border-gray-400 dark:focus:border-gray-500 transition-colors'

export function FilterSearchInput({ value, onChange, placeholder }: { value: string; onChange: (v: string) => void; placeholder?: string }) {
  return (
    <div className="relative">
      <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-gray-400" />
      <input value={value} onChange={e => onChange(e.target.value)} placeholder={placeholder} className={cn(filterControlCls, 'pl-8')} />
    </div>
  )
}

/** Light card with a responsive grid of labelled filters. */
export function FilterPanel({ filters }: { filters: DataTableFilter[] }) {
  if (filters.length === 0) return null
  return (
    <div className="rounded-xl bg-white dark:bg-gray-900 border border-gray-100 dark:border-gray-800 shadow-sm p-4">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4 xl:grid-cols-5">
        {filters.map(f => (
          <div key={f.id} className={cn('min-w-0', f.wide && 'sm:col-span-2')}>
            <p className="mb-1 text-xs font-medium text-gray-500 dark:text-gray-400">{f.label}</p>
            {f.render()}
          </div>
        ))}
      </div>
    </div>
  )
}
