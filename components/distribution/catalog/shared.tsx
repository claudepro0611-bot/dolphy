'use client'

// Shared pieces of the Distributsiya catalog & stock pages (mahsulotlar, narxlar,
// omborlar, qoldiq, hujjatlar, yetkazuvchilar). Standalone data layer, see
// supabase/migrations/20261130000001_dist_standalone.sql.

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Search } from 'lucide-react'
import { cn } from '@/lib/utils'
import { useDict } from '@/lib/dist/i18n'
import { fmtQty, type DistProduct, type DistUnit } from '@/lib/distribution'
import { inputCls } from '@/components/distribution/kit'

export type DocKind = 'receipt' | 'supplier_return' | 'transfer' | 'writeoff' | 'count' | 'opening'
export const DOC_KINDS: DocKind[] = ['receipt', 'supplier_return', 'transfer', 'writeoff', 'count', 'opening']
export const isDocKind = (v: string | null | undefined): v is DocKind => !!v && (DOC_KINDS as string[]).includes(v)

export type MoveKind = 'receipt' | 'opening' | 'supplier_return' | 'writeoff' | 'transfer_in' | 'transfer_out' | 'count_plus' | 'count_minus'
  | 'sale' | 'return' | 'sale_undo' | 'return_undo' | 'cancel'

const L = {
  uz: {
    // units
    u_dona: 'dona', u_kg: 'kg', u_l: 'l', u_m: 'm', u_blok: 'blok', u_quti: 'quti',
    // doc kinds
    k_receipt: 'Kirim', k_supplier_return: 'Yetkazuvchiga qaytarish', k_transfer: "Ko'chirish", k_writeoff: 'Hisobdan chiqarish',
    k_count: 'Inventarizatsiya', k_opening: "Boshlang'ich qoldiq",
    // move kinds
    m_receipt: 'Kirim', m_opening: "Boshlang'ich qoldiq", m_supplier_return: 'Yetkazuvchiga qaytarish', m_writeoff: 'Hisobdan chiqarish',
    m_transfer_in: "Ko'chirish (kirim)", m_transfer_out: "Ko'chirish (chiqim)", m_count_plus: 'Inventarizatsiya (+)', m_count_minus: 'Inventarizatsiya (−)',
    m_sale: 'Sotuv', m_return: 'Qaytarish', m_sale_undo: 'Sotuv bekor qilindi', m_return_undo: 'Qaytarish bekor qilindi', m_cancel: 'Hujjat bekor qilindi',
    // doc types of moves
    dt_doc: 'Hujjat', dt_order: 'Buyurtma',
    searchProduct: 'Mahsulot qidirish (nomi, kodi, shtrix-kod)...',
    nothing: 'Hech narsa topilmadi',
    stock: 'Qoldiq',
  },
  ru: {
    u_dona: 'шт', u_kg: 'кг', u_l: 'л', u_m: 'м', u_blok: 'блок', u_quti: 'коробка',
    k_receipt: 'Приход', k_supplier_return: 'Возврат поставщику', k_transfer: 'Перемещение', k_writeoff: 'Списание',
    k_count: 'Инвентаризация', k_opening: 'Начальный остаток',
    m_receipt: 'Приход', m_opening: 'Начальный остаток', m_supplier_return: 'Возврат поставщику', m_writeoff: 'Списание',
    m_transfer_in: 'Перемещение (приход)', m_transfer_out: 'Перемещение (расход)', m_count_plus: 'Инвентаризация (+)', m_count_minus: 'Инвентаризация (−)',
    m_sale: 'Продажа', m_return: 'Возврат', m_sale_undo: 'Отмена продажи', m_return_undo: 'Отмена возврата', m_cancel: 'Отмена документа',
    dt_doc: 'Документ', dt_order: 'Заказ',
    searchProduct: 'Поиск товара (название, код, штрихкод)...',
    nothing: 'Ничего не найдено',
    stock: 'Остаток',
  },
  en: {
    u_dona: 'pcs', u_kg: 'kg', u_l: 'l', u_m: 'm', u_blok: 'block', u_quti: 'box',
    k_receipt: 'Receipt', k_supplier_return: 'Return to supplier', k_transfer: 'Transfer', k_writeoff: 'Write-off',
    k_count: 'Stock count', k_opening: 'Opening balance',
    m_receipt: 'Receipt', m_opening: 'Opening balance', m_supplier_return: 'Return to supplier', m_writeoff: 'Write-off',
    m_transfer_in: 'Transfer (in)', m_transfer_out: 'Transfer (out)', m_count_plus: 'Stock count (+)', m_count_minus: 'Stock count (−)',
    m_sale: 'Sale', m_return: 'Return', m_sale_undo: 'Sale undone', m_return_undo: 'Return undone', m_cancel: 'Document cancelled',
    dt_doc: 'Document', dt_order: 'Order',
    searchProduct: 'Search product (name, code, barcode)...',
    nothing: 'Nothing found',
    stock: 'Stock',
  },
} as const

/** Translated units, document kinds and stock-move kinds. */
export function useCatalogLabels() {
  const d = useDict(L)
  return useMemo(() => {
    const rec = d as unknown as Record<string, string>
    return {
      d,
      unit: (u: DistUnit | string) => rec['u_' + u] ?? u,
      docKind: (k: DocKind | string) => rec['k_' + k] ?? k,
      moveKind: (k: MoveKind | string) => rec['m_' + k] ?? k,
      docType: (k: string) => rec['dt_' + k] ?? k,
    }
  }, [d])
}

// ── Numbers ────────────────────────────────────────────────────────────────────
export const round3 = (v: number) => Math.round(v * 1000) / 1000
export const round2 = (v: number) => Math.round(v * 100) / 100

/** Excel cell -> number | null ("12 500,5" -> 12500.5). */
export function cellNum(v: unknown): number | null {
  if (v === null || v === undefined) return null
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  const s = String(v).replace(/\s/g, '').replace(',', '.')
  if (s === '') return null
  const n = Number(s)
  return Number.isFinite(n) ? n : null
}
export const cellStr = (v: unknown) => (v === null || v === undefined ? '' : String(v).trim())

/** Lower-case match of a product against a search text. */
export function productMatches(p: DistProduct, q: string): boolean {
  if (!q) return true
  const s = q.trim().toLowerCase()
  return p.name.toLowerCase().includes(s) || p.code.toLowerCase().includes(s) || p.barcode.toLowerCase().includes(s)
}

// ── Small controls ─────────────────────────────────────────────────────────────
export function Check({ checked, onChange, label, disabled }: { checked: boolean; onChange: (v: boolean) => void; label: ReactNode; disabled?: boolean }) {
  return (
    <label className={cn('inline-flex cursor-pointer select-none items-center gap-2 text-sm text-gray-700 dark:text-gray-300', disabled && 'cursor-not-allowed opacity-60')}>
      <input type="checkbox" checked={checked} disabled={disabled} onChange={e => onChange(e.target.checked)}
        className="h-4 w-4 rounded border-gray-300 dark:border-gray-600 accent-slate-900 dark:accent-gray-100" />
      {label}
    </label>
  )
}

export function SearchInput({ value, onChange, placeholder, className }: { value: string; onChange: (v: string) => void; placeholder?: string; className?: string }) {
  return (
    <div className={cn('relative', className)}>
      <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-gray-400" />
      <input value={value} onChange={e => onChange(e.target.value)} placeholder={placeholder} className={cn(inputCls, 'pl-8')} />
    </div>
  )
}

/** Searchable product picker: type, then click / Enter to add. `info` renders the right-hand hint (e.g. stock). */
export function ProductPicker({ products, onPick, info, exclude, disabled }: {
  products: DistProduct[]; onPick: (p: DistProduct) => void; info?: (p: DistProduct) => ReactNode; exclude?: Set<string>; disabled?: boolean
}) {
  const { d, unit } = useCatalogLabels()
  const [q, setQ] = useState('')
  const [open, setOpen] = useState(false)
  const [hi, setHi] = useState(0)
  const boxRef = useRef<HTMLDivElement>(null)
  const list = useMemo(() => {
    const s = q.trim()
    return products.filter(p => p.isActive && !exclude?.has(p.id) && productMatches(p, s)).slice(0, 50)
  }, [products, q, exclude])

  useEffect(() => {
    function onDoc(e: MouseEvent) { if (boxRef.current && !boxRef.current.contains(e.target as Node)) setOpen(false) }
    document.addEventListener('mousedown', onDoc)
    return () => document.removeEventListener('mousedown', onDoc)
  }, [])

  function pick(p: DistProduct) {
    onPick(p)
    setQ('')
    setHi(0)
  }

  return (
    <div ref={boxRef} className="relative">
      <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-gray-400" />
      <input value={q} disabled={disabled} placeholder={d.searchProduct} className={cn(inputCls, 'pl-8')}
        onFocus={() => setOpen(true)}
        onChange={e => { setQ(e.target.value); setOpen(true); setHi(0) }}
        onKeyDown={e => {
          if (e.key === 'ArrowDown') { e.preventDefault(); setHi(h => Math.min(h + 1, list.length - 1)) }
          else if (e.key === 'ArrowUp') { e.preventDefault(); setHi(h => Math.max(h - 1, 0)) }
          else if (e.key === 'Enter') { e.preventDefault(); const p = list[hi]; if (p) pick(p) }
          else if (e.key === 'Escape') setOpen(false)
        }} />
      {open && !disabled && (
        <div className="absolute left-0 right-0 top-full z-30 mt-1 max-h-80 overflow-y-auto rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 py-1 shadow-md">
          {list.length === 0 && <div className="px-3 py-2 text-sm text-gray-400">{d.nothing}</div>}
          {list.map((p, i) => (
            <button key={p.id} type="button" onMouseDown={e => e.preventDefault()} onClick={() => pick(p)} onMouseEnter={() => setHi(i)}
              className={cn('flex w-full items-center justify-between gap-3 px-3 py-1.5 text-left text-sm',
                i === hi ? 'bg-gray-100 dark:bg-gray-800' : 'hover:bg-gray-50 dark:hover:bg-gray-800/60')}>
              <span className="min-w-0 truncate text-gray-900 dark:text-gray-100">
                {p.code && <span className="mr-2 text-xs text-gray-400">{p.code}</span>}{p.name}
                <span className="ml-1.5 text-xs text-gray-400">{unit(p.unit)}</span>
              </span>
              {info && <span className="shrink-0 text-xs tabular-nums text-gray-500 dark:text-gray-400">{info(p)}</span>}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

/** "Qoldiq: 12,5 dona" hint. */
export function StockHint({ qty, unitLabel }: { qty: number; unitLabel: string }) {
  const { d } = useCatalogLabels()
  return <span className={cn(qty <= 0 && 'text-red-500 dark:text-red-400')}>{d.stock}: {fmtQty(qty)} {unitLabel}</span>
}

/** Hide the app chrome on paper (sidebar / header / .no-print). */
export const PRINT_CSS = '@media print { aside, header, nav, .no-print { display: none !important; } main { padding: 0 !important; margin: 0 !important; } body { background: #fff !important; } @page { margin: 12mm; } }'

/** Sum helper. */
export function sumBy<T>(rows: T[], f: (r: T) => number): number {
  let s = 0
  for (const r of rows) s += f(r) || 0
  return s
}
