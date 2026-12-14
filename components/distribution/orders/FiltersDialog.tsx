'use client'

// Orders list filters in a centred dialog (Smartup-like content): the most used
// filters (status, type) are one-click toggle buttons at the top, every other
// filter is an open field in one column - type to search, tick in place, the
// chosen values show as chips inside the field. Changes apply on "Qo'llash".

import { useMemo, useRef, useState } from 'react'
import { Check, Search, X } from 'lucide-react'
import { cn } from '@/lib/utils'
import { useDict } from '@/lib/dist/i18n'
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog'
import type { FilterOption } from './parts'

const D = {
  uz: { title: 'Filtrlar', search: 'Qidirish…', apply: "Qo'llash", clear: 'Tozalash', close: 'Yopish', empty: "Topilmadi", from: 'dan', to: 'gacha', all: 'Hammasi' },
  ru: { title: 'Фильтры', search: 'Поиск…', apply: 'Применить', clear: 'Сбросить', close: 'Закрыть', empty: 'Не найдено', from: 'с', to: 'по', all: 'Все' },
  en: { title: 'Filters', search: 'Search…', apply: 'Apply', clear: 'Clear', close: 'Close', empty: 'Nothing found', from: 'from', to: 'to', all: 'All' },
} as const

export type FilterValues = Record<string, string[] | undefined>
export interface FilterTime { from: string; to: string }

/** Filters shown as toggle buttons (few values, used most). */
const TOGGLE_IDS = ['status', 'type']

export function FiltersDialog({ open, defs, options, value, time, onClose, onApply, toneOf }: {
  open: boolean
  defs: { id: string; label: string }[]
  options: Record<string, FilterOption[]>
  value: FilterValues
  time: FilterTime
  onClose: () => void
  onApply: (value: FilterValues, time: FilterTime) => void
  /** Optional colour classes for a toggle value (status chips). */
  toneOf?: (filterId: string, value: string) => string | undefined
}) {
  // Mounted only while open (the parent renders it conditionally), so the draft starts from the applied filters.
  const d = useDict(D)
  const [draft, setDraft] = useState<FilterValues>(value)
  const [draftTime, setDraftTime] = useState<FilterTime>(time)
  const total = defs.reduce((a, x) => a + (x.id === 'time' ? (draftTime.from || draftTime.to ? 1 : 0) : (draft[x.id]?.length ?? 0)), 0)
  const set = (id: string, v: string[]) => setDraft(prev => ({ ...prev, [id]: v }))
  const toggles = defs.filter(x => TOGGLE_IDS.includes(x.id))
  const fields = defs.filter(x => !TOGGLE_IDS.includes(x.id))

  return (
    <Dialog open={open} onOpenChange={o => { if (!o) onClose() }}>
      <DialogContent showCloseButton={false} className="flex max-h-[88vh] flex-col gap-0 overflow-hidden rounded p-0 sm:max-w-[820px]">
        <div className="flex items-center justify-between border-b border-gray-200 dark:border-gray-700 px-4 py-3">
          <DialogTitle className="text-lg font-medium text-gray-900 dark:text-gray-100">{d.title}{total > 0 && <span className="ml-2 text-sm font-normal text-gray-500">({total})</span>}</DialogTitle>
          <button type="button" onClick={onClose} aria-label={d.close} className="flex h-8 w-8 items-center justify-center rounded-full text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-800"><X className="h-5 w-5" /></button>
        </div>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
          {toggles.map(x => {
            const sel = draft[x.id] ?? []
            return (
              <div key={x.id} className="space-y-1.5">
                <div className="text-xs font-medium text-gray-500 dark:text-gray-400">{x.label}</div>
                <div className="flex flex-wrap gap-1.5">
                  <button type="button" onClick={() => set(x.id, [])}
                    className={cn('rounded-full border px-3 py-1 text-sm transition-colors', sel.length === 0 ? 'border-primary bg-primary text-primary-foreground' : 'border-gray-300 dark:border-gray-700 text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800')}>
                    {d.all}
                  </button>
                  {(options[x.id] ?? []).map(o => {
                    const on = sel.includes(o.value)
                    const tone = toneOf?.(x.id, o.value)
                    return (
                      <button key={o.value} type="button" onClick={() => set(x.id, on ? sel.filter(v => v !== o.value) : [...sel, o.value])}
                        className={cn('inline-flex items-center gap-1 rounded-full border px-3 py-1 text-sm transition-colors',
                          on ? cn('border-transparent font-medium ring-2 ring-primary/40', tone ?? 'bg-primary/10 text-primary') : 'border-gray-300 dark:border-gray-700 text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800')}>
                        {on && <Check className="h-3.5 w-3.5" />}{o.label}
                      </button>
                    )
                  })}
                </div>
              </div>
            )
          })}

          <div className="grid grid-cols-1 gap-x-4 gap-y-4 sm:grid-cols-2">
          {fields.map(x => x.id === 'time' ? (
            <div key="time" className="space-y-1.5">
              <div className="text-xs font-medium text-gray-500 dark:text-gray-400">{x.label}</div>
              <div className="flex items-center gap-2">
                <input type="time" aria-label={`${x.label} ${d.from}`} value={draftTime.from} onChange={e => setDraftTime(p => ({ ...p, from: e.target.value }))}
                  className="h-10 min-w-0 flex-1 rounded border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 text-sm outline-none focus:border-primary" />
                <span className="text-gray-400">—</span>
                <input type="time" aria-label={`${x.label} ${d.to}`} value={draftTime.to} onChange={e => setDraftTime(p => ({ ...p, to: e.target.value }))}
                  className="h-10 min-w-0 flex-1 rounded border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 text-sm outline-none focus:border-primary" />
              </div>
            </div>
          ) : (
            <PickField key={x.id} label={x.label} options={options[x.id] ?? []} value={draft[x.id] ?? []} onChange={v => set(x.id, v)}
              placeholder={d.search} emptyText={d.empty} />
          ))}
          </div>
        </div>

        <div className="flex items-center justify-between gap-2 border-t border-gray-200 dark:border-gray-700 px-4 py-3">
          <button type="button" onClick={() => { setDraft({}); setDraftTime({ from: '', to: '' }) }} disabled={total === 0}
            className="h-9 rounded px-3 text-sm text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-800 disabled:opacity-40">{d.clear}</button>
          <button type="button" onClick={() => { onApply(draft, draftTime); onClose() }}
            className="h-9 rounded bg-primary px-5 text-sm font-medium text-primary-foreground hover:bg-primary/90">{d.apply}</button>
        </div>
      </DialogContent>
    </Dialog>
  )
}

/** An always-open field: chosen values as chips + a search input; the list drops down right under it. */
function PickField({ label, options, value, onChange, placeholder, emptyText }: {
  label: string; options: FilterOption[]; value: string[]; onChange: (v: string[]) => void; placeholder: string; emptyText: string
}) {
  const [q, setQ] = useState('')
  const [open, setOpen] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)
  const byValue = useMemo(() => new Map(options.map(o => [o.value, o.label])), [options])
  const shown = useMemo(() => {
    const s = q.trim().toLowerCase()
    return (s ? options.filter(o => o.label.toLowerCase().includes(s)) : options).slice(0, 200)
  }, [options, q])
  const toggle = (v: string) => onChange(value.includes(v) ? value.filter(x => x !== v) : [...value, v])

  return (
    <div className="space-y-1.5"
      onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) { setOpen(false); setQ('') } }}>
      <div className="text-xs font-medium text-gray-500 dark:text-gray-400">{label}</div>
      <div onClick={() => { setOpen(true); inputRef.current?.focus() }}
        className={cn('flex min-h-10 cursor-text flex-wrap items-center gap-1 rounded border bg-white dark:bg-gray-900 px-2 py-1.5 transition-colors',
          open ? 'border-primary' : 'border-gray-300 dark:border-gray-700 hover:border-gray-500')}>
        {value.filter(v => byValue.has(v)).map(v => (
          <span key={v} className="inline-flex max-w-full items-center gap-1 rounded bg-primary/10 py-0.5 pl-2 pr-0.5 text-xs font-medium text-primary">
            <span className="truncate">{byValue.get(v)}</span>
            <button type="button" tabIndex={-1} onMouseDown={e => e.preventDefault()} onClick={e => { e.stopPropagation(); toggle(v) }}
              aria-label={`${label}: ${byValue.get(v)}`} className="flex h-4 w-4 items-center justify-center rounded hover:bg-primary/20"><X className="h-3 w-3" /></button>
          </span>
        ))}
        <span className="flex min-w-[120px] flex-1 items-center gap-1.5">
          {value.length === 0 && <Search className="h-3.5 w-3.5 shrink-0 text-gray-400" />}
          <input ref={inputRef} value={q} onChange={e => { setQ(e.target.value); setOpen(true) }} onFocus={() => setOpen(true)} placeholder={value.length ? '' : placeholder}
            onKeyDown={e => {
              if (e.key === 'Enter' && shown[0]) { e.preventDefault(); toggle(shown[0].value); setQ('') }
              if (e.key === 'Backspace' && !q && value.length) onChange(value.slice(0, -1))
              if (e.key === 'Escape') { setOpen(false); setQ('') }
            }}
            className="h-7 min-w-0 flex-1 bg-transparent text-sm text-gray-900 dark:text-gray-100 outline-none placeholder:text-gray-400" />
        </span>
      </div>
      {open && (
        <div className="max-h-56 overflow-y-auto rounded border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 py-1 shadow-sm">
          {shown.length === 0 && <p className="px-3 py-3 text-center text-sm text-gray-400">{emptyText}</p>}
          {shown.map(o => {
            const on = value.includes(o.value)
            return (
              <button key={o.value} type="button" onMouseDown={e => e.preventDefault()} onClick={() => toggle(o.value)}
                className={cn('flex w-full items-center gap-2.5 px-3 py-1.5 text-left text-sm transition-colors', on ? 'bg-primary/5' : 'hover:bg-gray-50 dark:hover:bg-gray-800/60')}>
                <span className={cn('flex h-4 w-4 shrink-0 items-center justify-center rounded border', on ? 'border-primary bg-primary text-primary-foreground' : 'border-gray-400 dark:border-gray-600')}>
                  {on && <Check className="h-3 w-3" />}
                </span>
                <span className="truncate text-gray-800 dark:text-gray-200">{o.label}</span>
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}
