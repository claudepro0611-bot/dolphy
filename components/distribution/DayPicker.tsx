'use client'

import { cn } from '@/lib/utils'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { WEEKDAYS, WEEKDAY_SHORT } from '@/lib/distribution'

/** Weekday toggles (ISO 1 = Monday ... 7 = Sunday). */
export function DayPicker({ value, onChange }: { value: number[]; onChange: (v: number[]) => void }) {
  const { t } = useLanguage()
  return (
    <div className="flex flex-wrap gap-1">
      {WEEKDAYS.map(d => {
        const on = value.includes(d)
        return (
          <button key={d} type="button" onClick={() => onChange(on ? value.filter(x => x !== d) : [...value, d].sort((a, b) => a - b))}
            className={cn('h-8 w-10 rounded-lg border text-xs font-medium transition-colors',
              on ? 'border-slate-900 bg-slate-900 text-white dark:border-slate-100 dark:bg-slate-100 dark:text-slate-900' : 'border-gray-200 dark:border-gray-700 text-gray-600 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-800')}>
            {t(WEEKDAY_SHORT[d])}
          </button>
        )
      })}
    </div>
  )
}


/** Read-only short weekday chips for lists ("Du Ch Ju"). */
export function WeekdayChips({ days, period }: { days: number[]; period?: number }) {
  const { t } = useLanguage()
  if (days.length === 0) return <span className="text-gray-400">—</span>
  return (
    <span className="inline-flex flex-wrap items-center gap-0.5">
      {[...days].sort((a, b) => a - b).map(d => (
        <span key={d} className="rounded bg-gray-100 px-1 py-px text-[11px] font-medium text-gray-700 dark:bg-gray-800 dark:text-gray-300">{t(WEEKDAY_SHORT[d])}</span>
      ))}
      {period && period > 1 ? <span className="ml-0.5 text-[11px] text-gray-400">/{period}</span> : null}
    </span>
  )
}
