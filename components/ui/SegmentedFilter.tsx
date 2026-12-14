'use client'

// Filter tabs that stay readable on the gray page background: white bar,
// the selected option filled (blue, white text), the rest dark gray text,
// optional count badges.

import { cn } from '@/lib/utils'

export interface SegmentedOption<T extends string> {
  value: T
  label: string
  count?: number
}

export function SegmentedFilter<T extends string>({ options, value, onChange, className }: {
  options: SegmentedOption<T>[]
  value: T
  onChange: (value: T) => void
  className?: string
}) {
  return (
    <div className={cn('inline-flex items-center gap-0.5 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 p-1 shadow-sm', className)}>
      {options.map(o => {
        const active = o.value === value
        return (
          <button
            key={o.value}
            type="button"
            onClick={() => onChange(o.value)}
            aria-pressed={active}
            className={cn(
              'inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-[13px] font-medium transition-colors',
              active
                ? 'bg-blue-600 text-white shadow-sm'
                : 'text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-800 hover:text-gray-900 dark:hover:text-gray-100',
            )}
          >
            {o.label}
            {o.count !== undefined && (
              <span className={cn(
                'min-w-[1.25rem] rounded-full px-1.5 text-[11px] tabular-nums leading-5',
                active ? 'bg-white/25 text-white' : 'bg-gray-100 dark:bg-gray-800 text-gray-600 dark:text-gray-400',
              )}>
                {o.count}
              </span>
            )}
          </button>
        )
      })}
    </div>
  )
}
