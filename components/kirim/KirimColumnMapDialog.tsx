'use client'

// Kirim Excel import, step 1: the user says which file column is what (Sana,
// Yetkazib beruvchi, Tovar, Miqdor, Narx) and which row holds the headers.
// Columns are pre-picked from the header text (and the last choice made for
// the same header text, kept in localStorage); a file without a date column
// takes one date for every row. Step 2 is KirimImportDialog (row check).

import { useMemo, useState } from 'react'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { localYmd } from '@/lib/utils/date'
import { cn } from '@/lib/utils'
import { DateInput } from '@/components/ui/date-input'

export type KirimField = 'date' | 'supplier' | 'product' | 'qty' | 'price'
export type KirimColumnMap = Record<KirimField, number>
export interface KirimMapResult { headerIndex: number; cols: KirimColumnMap; defaultDate: string }

const FIELDS: KirimField[] = ['date', 'supplier', 'product', 'qty', 'price']
const REQUIRED: KirimField[] = ['product', 'qty']
const STORAGE_KEY = 'kirim-import-colmap'
const PREVIEW_ROWS = 8

export const PRODUCT_COL = /tovar|tavar|mahsulot|товар|наимен|nomi|product/
const GUESS: Record<KirimField, RegExp> = {
  date: /sana|date|дата/,
  supplier: /yetkaz|постав|supplier/,
  product: PRODUCT_COL,
  qty: /miqdor|soni|litr|kg|dona|кол|шт|qty|quantity/,
  price: /narx|цена|price/,
}

export const normCell = (v: unknown) => String(v ?? '').trim().toLocaleLowerCase().replace(/[’'`ʻ]/g, '').replace(/\s+/g, ' ')

const TEXT = {
  uz: {
    title: 'Ustunlarni belgilang', headerRow: 'Sarlavha qatori', noHeaderRow: "Sarlavhasiz (1-qatordan ma'lumot)",
    hint: "Har bir ustun tepasida u nimaga tegishli ekanini tanlang. Tovar va Miqdor majburiy, Narx ixtiyoriy.",
    fields: { date: 'Sana', supplier: 'Yetkazib beruvchi', product: 'Tovar', qty: 'Miqdor', price: 'Narx' },
    skip: 'Kerak emas', row: 'Qator', dateAll: "Barcha qatorlar sanasi (faylda sana ustuni yo'q)",
    missing: 'Tanlanmagan', next: 'Davom etish', cancel: 'Bekor qilish', more: "yana {n} qator",
  },
  ru: {
    title: 'Укажите столбцы', headerRow: 'Строка заголовков', noHeaderRow: 'Без заголовков (данные с 1-й строки)',
    hint: 'Выберите над каждым столбцом, что в нём. Товар и Количество обязательны, Цена — по желанию.',
    fields: { date: 'Дата', supplier: 'Поставщик', product: 'Товар', qty: 'Количество', price: 'Цена' },
    skip: 'Не нужен', row: 'Строка', dateAll: 'Дата для всех строк (в файле нет столбца даты)',
    missing: 'Не выбрано', next: 'Продолжить', cancel: 'Отмена', more: 'ещё {n} строк',
  },
  en: {
    title: 'Map the columns', headerRow: 'Header row', noHeaderRow: 'No header (data from row 1)',
    hint: 'Above each column choose what it holds. Product and Quantity are required, Price is optional.',
    fields: { date: 'Date', supplier: 'Supplier', product: 'Product', qty: 'Quantity', price: 'Price' },
    skip: 'Not used', row: 'Row', dateAll: 'Date for every row (the file has no date column)',
    missing: 'Not chosen', next: 'Continue', cancel: 'Cancel', more: '{n} more rows',
  },
} as const

const colLetter = (i: number) => {
  let s = ''
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s
  return s
}

function readSaved(): Partial<Record<KirimField, string>> {
  try { return JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') ?? {} } catch { return {} }
}

/** Header row guess: first row with a product-like header (else none). */
export function guessHeaderIndex(data: unknown[][]): number {
  const i = data.findIndex(row => row.some(c => PRODUCT_COL.test(normCell(c))))
  return i
}

/**
 * Firms without the column-map step (setting kirimColumnMap off): the header
 * row must hold "Sana" and "Tovar"; columns are taken by header text only.
 * Null when no such row exists.
 */
export function autoKirimMap(data: unknown[][]): KirimMapResult | null {
  const headerIndex = data.findIndex(row => row.some(c => GUESS.date.test(normCell(c))) && row.some(c => PRODUCT_COL.test(normCell(c))))
  if (headerIndex < 0) return null
  const headers = data[headerIndex].map(normCell)
  const cols = {} as KirimColumnMap
  for (const f of FIELDS) cols[f] = headers.findIndex(h => GUESS[f].test(h))
  return { headerIndex, cols, defaultDate: '' }
}

/** Column guess for a header row: last choice for the same header text, else the header text. */
function guessCols(headers: string[]): KirimColumnMap {
  const saved = readSaved()
  const used = new Set<number>()
  const cols = {} as KirimColumnMap
  for (const f of FIELDS) {
    let i = saved[f] ? headers.findIndex((h, k) => h === saved[f] && !used.has(k)) : -1
    if (i < 0) i = headers.findIndex((h, k) => !!h && GUESS[f].test(h) && !used.has(k))
    cols[f] = i
    if (i >= 0) used.add(i)
  }
  return cols
}

export function KirimColumnMapDialog({ data, onCancel, onApply }: {
  data: unknown[][] | null
  onCancel: () => void
  onApply: (r: KirimMapResult) => void
}) {
  const { language } = useLanguage()
  const tx = TEXT[language as keyof typeof TEXT] ?? TEXT.uz
  return (
    <Dialog open={!!data} onOpenChange={open => { if (!open) onCancel() }}>
      <DialogContent className="w-[calc(100vw-2rem)] sm:max-w-5xl max-h-[calc(100dvh-2rem)] overflow-hidden flex flex-col">
        <DialogHeader><DialogTitle>{tx.title}</DialogTitle></DialogHeader>
        {data && <MapBody key={data.length} data={data} tx={tx} onCancel={onCancel} onApply={onApply} />}
      </DialogContent>
    </Dialog>
  )
}

function MapBody({ data, tx, onCancel, onApply }: {
  data: unknown[][]
  tx: (typeof TEXT)[keyof typeof TEXT]
  onCancel: () => void
  onApply: (r: KirimMapResult) => void
}) {
  const width = useMemo(() => data.reduce((m, r) => Math.max(m, r.length), 0), [data])
  const [headerIndex, setHeaderIndex] = useState(() => guessHeaderIndex(data))
  const headersOf = (hi: number) => Array.from({ length: width }, (_, i) => (hi >= 0 ? normCell(data[hi]?.[i]) : ''))
  const [cols, setCols] = useState<KirimColumnMap>(() => guessCols(headersOf(guessHeaderIndex(data))))
  const [defaultDate, setDefaultDate] = useState(localYmd())

  const changeHeader = (hi: number) => { setHeaderIndex(hi); setCols(guessCols(headersOf(hi))) }
  const fieldOf = (col: number) => FIELDS.find(f => cols[f] === col) ?? ''
  const setColumn = (col: number, field: KirimField | '') => setCols(prev => {
    const next = { ...prev }
    for (const f of FIELDS) if (next[f] === col) next[f] = -1
    if (field) next[field] = col
    return next
  })

  const body = data.slice(headerIndex + 1).filter(r => r.some(v => String(v ?? '').trim()))
  const preview = body.slice(0, PREVIEW_ROWS)
  const missing = REQUIRED.filter(f => cols[f] < 0)
  const needDate = cols.date < 0
  const canApply = missing.length === 0 && (!needDate || !!defaultDate)

  function apply() {
    if (!canApply) return
    // Remember the choice by header text, so the same file layout is pre-mapped next time.
    const headers = headersOf(headerIndex)
    const saved: Partial<Record<KirimField, string>> = {}
    for (const f of FIELDS) if (cols[f] >= 0 && headers[cols[f]]) saved[f] = headers[cols[f]]
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(saved)) } catch { /* private mode */ }
    onApply({ headerIndex, cols, defaultDate })
  }

  const selectCls = 'h-8 w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-2 text-xs text-gray-900 dark:text-gray-100 outline-none focus:border-gray-400 dark:focus:border-gray-500'

  return (
    <>
      <div className="flex flex-wrap items-end gap-4">
        <label className="flex flex-col gap-1 text-sm text-gray-600 dark:text-gray-400">
          {tx.headerRow}
          <select value={headerIndex} onChange={e => changeHeader(Number(e.target.value))} className={cn(selectCls, 'h-9 w-64 text-sm')}>
            <option value={-1}>{tx.noHeaderRow}</option>
            {data.slice(0, 30).map((r, i) => (
              <option key={i} value={i}>{`${i + 1}: ${r.map(c => String(c ?? '').trim()).filter(Boolean).join(' · ').slice(0, 60)}`}</option>
            ))}
          </select>
        </label>
        {needDate && (
          <label className="flex flex-col gap-1 text-sm text-gray-600 dark:text-gray-400">
            {tx.dateAll}
            <DateInput value={defaultDate} onChange={e => setDefaultDate(e.target.value)} className={cn(selectCls, 'h-9 w-48 text-sm')} />
          </label>
        )}
      </div>
      <p className="text-sm text-gray-500 dark:text-gray-400">{tx.hint}</p>

      <div className="min-h-0 flex-1 overflow-auto rounded-xl border border-gray-100 dark:border-gray-800">
        <table className="w-full text-sm">
          <thead className="sticky top-0 z-10 bg-gray-50 dark:bg-gray-800">
            <tr>
              <th className="w-12 px-2 py-2 text-left font-medium text-gray-500">{tx.row}</th>
              {Array.from({ length: width }, (_, c) => (
                <th key={c} className="min-w-[140px] px-2 py-2 text-left font-medium align-top">
                  <select value={fieldOf(c)} onChange={e => setColumn(c, e.target.value as KirimField | '')}
                    className={cn(selectCls, fieldOf(c) && 'border-gray-400 dark:border-gray-500 font-semibold')}>
                    <option value="">{tx.skip}</option>
                    {FIELDS.map(f => <option key={f} value={f}>{tx.fields[f]}</option>)}
                  </select>
                  <div className="mt-1 truncate text-xs font-normal text-gray-400">
                    {colLetter(c)}{headerIndex >= 0 && String(data[headerIndex]?.[c] ?? '').trim() ? ` · ${String(data[headerIndex][c]).trim()}` : ''}
                  </div>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {preview.map((r, i) => (
              <tr key={i} className="border-t border-gray-50 dark:border-gray-800/60">
                <td className="px-2 py-1.5 tabular-nums text-gray-400">{data.indexOf(r) + 1}</td>
                {Array.from({ length: width }, (_, c) => (
                  <td key={c} className={cn('px-2 py-1.5 whitespace-nowrap', fieldOf(c) ? 'text-gray-900 dark:text-gray-100' : 'text-gray-400')}>
                    {String(r[c] ?? '')}
                  </td>
                ))}
              </tr>
            ))}
            {body.length > PREVIEW_ROWS && (
              <tr><td colSpan={width + 1} className="px-2 py-2 text-center text-xs text-gray-400">{tx.more.replace('{n}', String(body.length - PREVIEW_ROWS))}</td></tr>
            )}
          </tbody>
        </table>
      </div>

      <DialogFooter className="items-center gap-3">
        {missing.length > 0 && (
          <span className="mr-auto text-sm text-red-600 dark:text-red-400">{tx.missing}: {missing.map(f => tx.fields[f]).join(', ')}</span>
        )}
        <Button variant="outline" onClick={onCancel}>{tx.cancel}</Button>
        <Button onClick={apply} disabled={!canApply}>{tx.next}</Button>
      </DialogFooter>
    </>
  )
}
