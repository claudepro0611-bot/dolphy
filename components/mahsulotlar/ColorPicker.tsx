'use client'

// Product colours: preset chips plus any colour typed by hand. A typed colour
// is matched case-insensitively against the colours the firm already uses and
// takes their spelling ('qora' -> 'Qora'), so one colour never gets two names.

import { useId, useMemo, useState } from 'react'
import { Plus, X } from 'lucide-react'
import { cn } from '@/lib/utils'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { colorKey, resolveColor, uniqueColors } from '@/lib/colors'

export const PRESET_COLORS = ['Qora', 'Oq', "Ko'k", 'Qizil', 'Yashil', 'Sariq', 'Kulrang', 'Jigarrang', 'Bej']

export function ColorPicker({ value, onChange, known }: {
  value: string[]
  onChange: (colors: string[]) => void
  /** Colours already used in the firm's catalog (spelling to reuse). */
  known: string[]
}) {
  const { t } = useLanguage()
  const listId = useId()
  const [draft, setDraft] = useState('')
  const selectedKeys = useMemo(() => new Set(value.map(colorKey)), [value])
  // Presets (in the firm's spelling when it differs) + the product's own colours.
  const chips = useMemo(
    () => uniqueColors([...PRESET_COLORS.map(c => resolveColor(c, known)), ...value]),
    [known, value],
  )
  const suggestions = useMemo(() => uniqueColors(known).filter(c => !selectedKeys.has(colorKey(c))), [known, selectedKeys])

  function toggle(c: string) {
    const k = colorKey(c)
    onChange(selectedKeys.has(k) ? value.filter(x => colorKey(x) !== k) : [...value, c])
  }

  function add() {
    const c = resolveColor(draft, [...value, ...known, ...PRESET_COLORS])
    setDraft('')
    if (!c || selectedKeys.has(colorKey(c))) return
    onChange([...value, c])
  }

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-1.5">
        {chips.map(c => {
          const on = selectedKeys.has(colorKey(c))
          const custom = on && !PRESET_COLORS.some(p => colorKey(p) === colorKey(c))
          return (
            <button key={colorKey(c)} type="button" onClick={() => toggle(c)}
              className={cn('inline-flex items-center gap-1 px-3 py-1 rounded-md text-[13px] font-medium border transition-colors', on
                ? 'bg-slate-900 hover:bg-slate-800 text-white border-slate-900 dark:bg-slate-100 dark:hover:bg-white dark:text-slate-900 dark:border-slate-100'
                : 'border-gray-200 dark:border-gray-700 text-gray-600 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-800')}>
              {c}
              {custom && <X className="h-3 w-3 opacity-70" />}
            </button>
          )
        })}
      </div>
      <div className="flex gap-2">
        <input
          list={listId}
          value={draft}
          maxLength={40}
          onChange={e => setDraft(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); add() } }}
          placeholder={t('catalogAudit.colorPlaceholder')}
          className="h-8 min-w-0 flex-1 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 text-[13px] text-gray-900 dark:text-gray-100 placeholder:text-gray-400 outline-none focus:border-gray-400 dark:focus:border-gray-500 transition-colors"
        />
        <datalist id={listId}>{suggestions.map(c => <option key={colorKey(c)} value={c} />)}</datalist>
        <button type="button" onClick={add} disabled={!draft.trim()}
          className="inline-flex h-8 shrink-0 items-center gap-1 rounded-lg border border-gray-200 dark:border-gray-700 px-2.5 text-[12px] font-medium text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors disabled:opacity-50">
          <Plus className="h-3.5 w-3.5" /> {t('catalogAudit.colorAdd')}
        </button>
      </div>
    </div>
  )
}
