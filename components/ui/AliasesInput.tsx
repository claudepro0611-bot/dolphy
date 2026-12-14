'use client'

import { useEffect, useState } from 'react'
import { X } from 'lucide-react'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { createClient } from '@/lib/supabase/client'
import { cn } from '@/lib/utils'
import { ALIASES_MAX, ALIAS_LEN_MAX, normalizeAliases } from '@/lib/aliases'

/**
 * Chips input for product voice synonyms: Enter or comma adds the typed word,
 * x removes a chip, Backspace on an empty field removes the last one. A word
 * still being typed is added on blur, so Save never loses it.
 */
export function AliasesInput({ value, onChange, labelClassName }: {
  value: string[]
  onChange: (next: string[]) => void
  labelClassName?: string
}) {
  const { t } = useLanguage()
  const [draft, setDraft] = useState('')
  const full = value.length >= ALIASES_MAX

  function commit(text: string) {
    const parts = text.split(',')
    if (parts.every(p => !p.trim())) { setDraft(''); return }
    onChange(normalizeAliases([...value, ...parts]))
    setDraft('')
  }

  return (
    <div>
      <label className={labelClassName ?? 'block text-[13px] font-medium text-gray-700 dark:text-gray-300 mb-1'}>{t('aliases.label')}</label>
      <div className="flex min-h-9 flex-wrap items-center gap-1.5 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-2 py-1.5 focus-within:border-gray-400 dark:focus-within:border-gray-500 transition-colors">
        {value.map(a => (
          <span key={a.toLowerCase()} className="inline-flex max-w-full items-center gap-1 rounded-md bg-gray-100 dark:bg-gray-800 py-0.5 pl-2 pr-1 text-xs text-gray-700 dark:text-gray-300">
            <span className="truncate">{a}</span>
            <button
              type="button"
              onClick={() => onChange(value.filter(x => x !== a))}
              aria-label={`${t('aliases.remove')}: ${a}`}
              title={t('aliases.remove')}
              className="flex h-4 w-4 shrink-0 items-center justify-center rounded text-gray-400 hover:text-gray-900 dark:hover:text-gray-100 transition-colors"
            >
              <X className="h-3 w-3" />
            </button>
          </span>
        ))}
        {!full && (
          <input
            value={draft}
            maxLength={ALIAS_LEN_MAX * 4}
            onChange={e => {
              const v = e.target.value
              if (v.includes(',')) commit(v)
              else setDraft(v.slice(0, ALIAS_LEN_MAX))
            }}
            onKeyDown={e => {
              if (e.key === 'Enter') { e.preventDefault(); commit(draft) }
              else if (e.key === 'Backspace' && !draft && value.length) onChange(value.slice(0, -1))
            }}
            onBlur={() => commit(draft)}
            placeholder={value.length ? '' : t('aliases.placeholder')}
            className="h-6 min-w-[8rem] flex-1 bg-transparent px-1 text-sm text-gray-900 dark:text-gray-100 placeholder:text-gray-400 outline-none"
          />
        )}
      </div>
      <p className={cn('mt-1 text-[11px]', full ? 'text-amber-600 dark:text-amber-400' : 'text-gray-400 dark:text-gray-500')}>
        {full ? t('aliases.limit') : t('aliases.hint')}
      </p>
    </div>
  )
}

/** Compact grey line of aliases under a name in a list (nothing when there are none). */
export function AliasesLine({ aliases, max = 3 }: { aliases: string[] | undefined; max?: number }) {
  const { t } = useLanguage()
  if (!aliases || aliases.length === 0) return null
  const shown = aliases.slice(0, max).join(', ')
  const rest = aliases.length - max
  return (
    <p className="truncate text-xs font-normal text-gray-400 dark:text-gray-500 mt-0.5" title={aliases.join(', ')}>
      {shown}{rest > 0 ? ` (${t('aliases.also')} ${rest})` : ''}
    </p>
  )
}

/**
 * Whether `table`.aliases exists. `known` = a loaded row already carries the
 * key; otherwise (no rows yet) a head-only select probes the column once.
 */
export function useAliasesColumn(table: 'prod_items' | 'products', known: boolean): boolean {
  const [probed, setProbed] = useState(false)
  useEffect(() => {
    if (known) return
    let alive = true
    createClient().from(table).select('aliases', { head: true }).limit(1)
      .then(({ error }) => { if (alive) setProbed(!error) })
    return () => { alive = false }
  }, [table, known])
  return known || probed
}
