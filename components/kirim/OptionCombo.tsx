'use client'

// Text input with a drop-down of ready values (sizes / colors) for the big
// kirim rows. Replaces <input list=...><datalist>: the browser filters a
// datalist by what is already typed, so once a size was filled in only that
// one size was offered and a wrong pick could not be swapped. Here the whole
// list is shown while the field is empty or holds one of the values; it is
// filtered only while the user types something that is not a value yet.
// Typing a value that is not in the list still works (a new size / color).

import { useState } from 'react'
import { ChevronDown } from 'lucide-react'
import { cn } from '@/lib/utils'

type InputProps = Omit<React.InputHTMLAttributes<HTMLInputElement>, 'value'> & { value: string; 'data-f'?: string }

export function OptionCombo({ options, onPick, className, ...input }: {
  options: string[]
  onPick: (value: string) => void
  className?: string
} & InputProps) {
  const [open, setOpen] = useState(false)
  const typed = input.value.trim().toLowerCase()
  const isExact = options.some(o => o.toLowerCase() === typed)
  const shown = !typed || isExact ? options : options.filter(o => o.toLowerCase().includes(typed))

  return (
    <div className="relative">
      <input
        {...input}
        autoComplete="off"
        className={cn(className, options.length > 0 && 'pr-7')}
        onFocus={e => { setOpen(true); input.onFocus?.(e) }}
        onClick={e => { setOpen(true); input.onClick?.(e) }}
        onBlur={e => { setOpen(false); input.onBlur?.(e) }}
        onKeyDown={e => { if (e.key === 'Escape') setOpen(false); input.onKeyDown?.(e) }}
      />
      {options.length > 0 && <ChevronDown className="pointer-events-none absolute right-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-gray-400" />}
      {open && shown.length > 0 && (
        <div className="absolute left-0 right-0 z-30 mt-1 max-h-56 overflow-y-auto rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 py-1 shadow-md">
          {shown.map(o => (
            <button
              key={o}
              type="button"
              tabIndex={-1}
              // mousedown (not click): fires before the input loses focus and closes the list.
              onMouseDown={e => { e.preventDefault(); onPick(o); setOpen(false) }}
              className={cn(
                'block w-full truncate px-3 py-1.5 text-left text-sm tabular-nums transition-colors hover:bg-gray-50 dark:hover:bg-gray-800',
                o.toLowerCase() === typed ? 'font-medium text-gray-900 dark:text-gray-100' : 'text-gray-700 dark:text-gray-300',
              )}
            >
              {o}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
