'use client'

import { useCallback, useRef, useState } from 'react'
import { ChevronDown, Search } from 'lucide-react'
import { PopoverPrimitive } from '@/components/ui/popover'
import { cn } from '@/lib/utils'
import { useLanguage } from '@/lib/i18n/LanguageContext'

export interface SearchSelectOption {
  value: string
  label: string
  sublabel?: string
  disabled?: boolean
  /** Extra searchable text that is not shown (SKU, barcode, category...). */
  keywords?: string
}

interface SearchSelectProps {
  options: SearchSelectOption[]
  value: string
  onChange: (value: string) => void
  placeholder: string
  focusRingClassName?: string
}

/**
 * Searchable select. The open panel is a Base UI popover: portalled to
 * <body>, positioned against the trigger (flips up when there is no room
 * below) and registered with any parent Base UI dialog, so neither a dialog's
 * overflow nor a card's overflow-hidden can clip it and a click inside it
 * never counts as an outside click of the dialog.
 */
export function SearchSelect({ options, value, onChange, placeholder, focusRingClassName }: SearchSelectProps) {
  const { t } = useLanguage()
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState('')
  // Keyboard highlight within the filtered list (Arrow keys + Enter).
  const [active, setActive] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)

  const onOpenChange = useCallback((next: boolean) => {
    setOpen(next)
    if (!next) { setSearch(''); setActive(0) }
  }, [])

  const q = search.trim().toLowerCase()
  const filtered = q
    ? options.filter(o => o.label.toLowerCase().includes(q) || (!!o.keywords && o.keywords.toLowerCase().includes(q)))
    : options
  const selected = options.find(o => o.value === value)
  const enabledIdx = filtered.map((o, i) => (o.disabled ? -1 : i)).filter(i => i >= 0)
  const activeIdx = enabledIdx.includes(active) ? active : (enabledIdx[0] ?? -1)

  function pick(v: string) {
    onChange(v)
    onOpenChange(false)
  }

  function onSearchKey(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      if (enabledIdx.length === 0) return
      const pos = Math.max(0, enabledIdx.indexOf(activeIdx))
      const next = e.key === 'ArrowDown' ? Math.min(enabledIdx.length - 1, pos + 1) : Math.max(0, pos - 1)
      setActive(enabledIdx[next])
    } else if (e.key === 'Enter') {
      // Never let Enter bubble to form-level "next field / submit" handlers.
      e.preventDefault()
      e.stopPropagation()
      const choice = activeIdx >= 0 ? filtered[activeIdx] : undefined
      if (choice) pick(choice.value)
    }
  }

  return (
    <PopoverPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <PopoverPrimitive.Trigger
        render={<button type="button" />}
        className={cn(
          'flex h-9 w-full items-center justify-between rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 text-left text-sm outline-none transition-colors focus:ring-2',
          selected ? 'text-gray-900 dark:text-gray-100' : 'text-gray-400 dark:text-gray-500',
          focusRingClassName ?? 'focus:border-gray-400 dark:focus:border-gray-600 focus:ring-gray-100 dark:focus:ring-gray-800',
        )}
      >
        <span className="truncate">{selected ? selected.label : placeholder}</span>
        <ChevronDown className="h-3.5 w-3.5 shrink-0 text-gray-400 dark:text-gray-500" />
      </PopoverPrimitive.Trigger>
      <PopoverPrimitive.Portal>
        <PopoverPrimitive.Positioner side="bottom" align="start" sideOffset={6} collisionPadding={8} className="z-[60]">
          <PopoverPrimitive.Popup
            initialFocus={inputRef}
            className="w-[var(--anchor-width)] min-w-[220px] max-w-[calc(100vw-16px)] rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 p-2 shadow-lg outline-none"
          >
            <div className="relative mb-2">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-gray-400 dark:text-gray-500" />
              <input
                ref={inputRef}
                value={search}
                onChange={e => { setSearch(e.target.value); setActive(0) }}
                onKeyDown={onSearchKey}
                placeholder={t('common.searchPlaceholder')}
                className="h-8 w-full rounded-md border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 pl-8 pr-2 text-[13px] text-gray-900 dark:text-gray-100 outline-none focus:border-gray-400 dark:focus:border-gray-600 transition-colors"
              />
            </div>
            <div className="max-h-[min(13rem,calc(var(--available-height)-3.5rem))] space-y-0.5 overflow-y-auto">
              {filtered.length === 0 ? (
                <p className="px-2 py-3 text-center text-[12px] text-gray-400 dark:text-gray-500">{t('common.notFound')}</p>
              ) : filtered.map((o, i) => (
                <button
                  key={o.value}
                  onMouseEnter={() => { if (!o.disabled) setActive(i) }}
                  type="button"
                  disabled={o.disabled}
                  onClick={() => pick(o.value)}
                  className={cn(
                    'flex w-full rounded-md px-2 py-1.5 text-left text-[13px] transition-colors',
                    // Disabled options carry a reason: it wraps under the label instead of squeezing it.
                    o.disabled ? 'flex-col items-start gap-0.5' : 'items-center justify-between gap-2',
                    o.disabled
                      ? 'cursor-not-allowed text-gray-400 dark:text-gray-500'
                      : value === o.value
                        ? 'bg-gray-100 dark:bg-gray-800 font-medium text-gray-900 dark:text-gray-100'
                        : i === activeIdx
                          ? 'bg-gray-50 dark:bg-gray-800 text-gray-900 dark:text-gray-100'
                          : 'text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800',
                  )}
                >
                  <span className={cn('truncate', o.disabled && 'max-w-full')}>{o.label}</span>
                  {o.sublabel && <span className={cn('text-[11px] text-gray-400 dark:text-gray-500', !o.disabled && 'shrink-0')}>{o.sublabel}</span>}
                </button>
              ))}
            </div>
          </PopoverPrimitive.Popup>
        </PopoverPrimitive.Positioner>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  )
}
