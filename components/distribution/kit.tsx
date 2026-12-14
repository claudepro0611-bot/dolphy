'use client'

// Shared building blocks of the standalone Distributsiya pages (migration
// 20261130000001). Pages: app/(dashboard)/distributsiya/*. Look: the app's
// monochrome system (CLAUDE.md) with the firm's brand blue (theme `primary`)
// on primary actions, like the orders list.

import { useCallback, useEffect, useState, type ReactNode } from 'react'
import * as XLSX from 'xlsx'
import { X, type LucideIcon } from 'lucide-react'
import { cn } from '@/lib/utils'
import { createClient } from '@/lib/supabase/client'
import { useSession } from '@/lib/session/SessionContext'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import {
  fetchCashboxes, fetchGroups, fetchPriceTypes, fetchProducts, fetchRefs, fetchStaff, fetchSuppliers, fetchWarehouses,
  type DistCashbox, type DistGroup, type DistPriceType, type DistProduct, type DistRef, type DistStaff, type DistSupplier, type DistWarehouse,
} from '@/lib/distribution'
import { DateInput } from '@/components/ui/date-input'

// ── Classes ─────────────────────────────────────────────────────────────────────
export const btnPrimary = 'inline-flex h-9 items-center justify-center gap-2 rounded-lg bg-primary px-3.5 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50 disabled:pointer-events-none'
export const btnOutline = 'inline-flex h-9 items-center justify-center gap-2 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3.5 text-sm font-medium text-gray-700 dark:text-gray-200 transition-colors hover:bg-gray-50 dark:hover:bg-gray-800 disabled:opacity-50 disabled:pointer-events-none'
export const btnDanger = 'inline-flex h-9 items-center justify-center gap-2 rounded-lg border border-red-200 dark:border-red-900 bg-white dark:bg-gray-900 px-3.5 text-sm font-medium text-red-600 dark:text-red-400 transition-colors hover:bg-red-50 dark:hover:bg-red-950 disabled:opacity-50'
export const inputCls = 'h-9 w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 text-sm text-gray-900 dark:text-gray-100 outline-none focus:border-gray-400 dark:focus:border-gray-500 disabled:opacity-60'
export const textareaCls = 'min-h-20 w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 py-2 text-sm text-gray-900 dark:text-gray-100 outline-none focus:border-gray-400 dark:focus:border-gray-500'
export const cardCls = 'rounded-xl border border-gray-100 dark:border-gray-800 bg-white dark:bg-gray-900 shadow-sm'
export const thCls = 'px-3 py-2 text-left text-xs font-medium uppercase tracking-wide text-gray-500 dark:text-gray-400 border-b border-gray-100 dark:border-gray-800 whitespace-nowrap'
export const tdCls = 'px-3 py-2 text-sm text-gray-800 dark:text-gray-200 border-b border-gray-50 dark:border-gray-800/60'

// ── Layout ──────────────────────────────────────────────────────────────────────
// The page title is already shown by the breadcrumb in the top bar, so it stays in the DOM
// for screen readers only. `icon` is kept in the signature for callers but no longer drawn.
export function PageHeader({ title, subtitle, actions }: { title: string; subtitle?: ReactNode; icon?: LucideIcon; actions?: ReactNode }) {
  if (!subtitle && !actions) return <h1 className="sr-only">{title}</h1>
  return (
    <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
      <div className="min-w-0">
        <h1 className="sr-only">{title}</h1>
        {subtitle && <p className="text-sm text-gray-500 dark:text-gray-400">{subtitle}</p>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  )
}

export function Page({ children }: { children: ReactNode }) {
  return <div className="px-4 py-5 sm:px-6">{children}</div>
}

export function Kpi({ label, value, sub, icon: Icon, tone }: { label: string; value: ReactNode; sub?: ReactNode; icon?: LucideIcon; tone?: 'red' | 'amber' | 'green' }) {
  return (
    <div className={cn(cardCls, 'p-4')}>
      <div className="flex items-start justify-between gap-2">
        <span className="text-xs font-medium text-gray-500 dark:text-gray-400">{label}</span>
        {Icon && <Icon className="h-4 w-4 text-gray-400" />}
      </div>
      <div className={cn('mt-1 text-lg font-semibold tabular-nums',
        tone === 'red' ? 'text-red-600 dark:text-red-400' : tone === 'amber' ? 'text-amber-600 dark:text-amber-400' : tone === 'green' ? 'text-emerald-600 dark:text-emerald-400' : 'text-gray-900 dark:text-gray-100')}>
        {value}
      </div>
      {sub && <div className="mt-0.5 text-xs text-gray-500 dark:text-gray-400">{sub}</div>}
    </div>
  )
}

export function Pill({ children, tone = 'gray' }: { children: ReactNode; tone?: 'gray' | 'green' | 'amber' | 'red' | 'blue' }) {
  const cls = {
    gray: 'bg-gray-100 text-gray-700 dark:bg-gray-800 dark:text-gray-300',
    green: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300',
    amber: 'bg-amber-100 text-amber-700 dark:bg-amber-950 dark:text-amber-300',
    red: 'bg-red-100 text-red-700 dark:bg-red-950 dark:text-red-300',
    blue: 'bg-sky-100 text-sky-700 dark:bg-sky-950 dark:text-sky-300',
  }[tone]
  return <span className={cn('inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium whitespace-nowrap', cls)}>{children}</span>
}

/** Segmented tabs (active = elevated white). */
export function Tabs<K extends string>({ value, onChange, items }: { value: K; onChange: (k: K) => void; items: { key: K; label: ReactNode }[] }) {
  return (
    <div className="inline-flex flex-wrap gap-1 rounded-lg bg-gray-100 dark:bg-gray-800/60 p-1">
      {items.map(it => (
        <button key={it.key} type="button" onClick={() => onChange(it.key)}
          className={cn('rounded-md px-3 py-1.5 text-sm font-medium transition-colors',
            value === it.key ? 'bg-white dark:bg-gray-900 shadow-sm border border-gray-100 dark:border-gray-700 text-gray-900 dark:text-gray-100' : 'text-gray-600 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100 border border-transparent')}>
          {it.label}
        </button>
      ))}
    </div>
  )
}

// ── Forms ───────────────────────────────────────────────────────────────────────
export function Field({ label, children, hint, className, required }: { label: string; children: ReactNode; hint?: ReactNode; className?: string; required?: boolean }) {
  return (
    <label className={cn('flex flex-col gap-1', className)}>
      <span className="text-xs font-medium text-gray-600 dark:text-gray-400">{label}{required && <span className="text-red-500"> *</span>}</span>
      {children}
      {hint && <span className="text-xs text-gray-400">{hint}</span>}
    </label>
  )
}

export function Select({ value, onChange, options, placeholder, disabled, className }: {
  value: string; onChange: (v: string) => void; options: { value: string; label: string }[]; placeholder?: string; disabled?: boolean; className?: string
}) {
  return (
    <select value={value} disabled={disabled} onChange={e => onChange(e.target.value)} className={cn(inputCls, 'pr-8', className)}>
      {placeholder !== undefined && <option value="">{placeholder}</option>}
      {options.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
    </select>
  )
}

/** Number input that keeps the raw text while typing ("12,5" -> 12.5). */
export function NumField({ value, onChange, placeholder, className, disabled, autoFocus }: {
  value: number | null; onChange: (v: number | null) => void; placeholder?: string; className?: string; disabled?: boolean; autoFocus?: boolean
}) {
  const [text, setText] = useState(value === null || value === undefined ? '' : String(value))
  useEffect(() => {
    const parsed = text.trim() === '' ? null : Number(text.replace(/\s/g, '').replace(',', '.'))
    if (parsed !== value) setText(value === null || value === undefined ? '' : String(value))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value])
  return (
    <input inputMode="decimal" value={text} placeholder={placeholder} disabled={disabled} autoFocus={autoFocus}
      className={cn(inputCls, 'tabular-nums', className)}
      onChange={e => {
        const v = e.target.value
        setText(v)
        const clean = v.replace(/\s/g, '').replace(',', '.')
        if (clean === '') onChange(null)
        else if (!Number.isNaN(Number(clean))) onChange(Number(clean))
      }} />
  )
}

export function DateRange({ from, to, onChange }: { from: string; to: string; onChange: (from: string, to: string) => void }) {
  return (
    <div className="flex items-center gap-1.5">
      <DateInput value={from} onChange={e => onChange(e.target.value, to)} className={cn(inputCls, 'w-36')} />
      <span className="text-gray-400">—</span>
      <DateInput value={to} onChange={e => onChange(from, e.target.value)} className={cn(inputCls, 'w-36')} />
    </div>
  )
}

export function Modal({ open, onClose, title, children, footer, size = 'md' }: {
  open: boolean; onClose: () => void; title: ReactNode; children: ReactNode; footer?: ReactNode; size?: 'sm' | 'md' | 'lg' | 'xl' | 'full'
}) {
  const w = { sm: 'sm:max-w-sm', md: 'sm:max-w-lg', lg: 'sm:max-w-3xl', xl: 'sm:max-w-5xl', full: 'sm:max-w-[min(1400px,96vw)]' }[size]
  return (
    <Dialog open={open} onOpenChange={o => { if (!o) onClose() }}>
      <DialogContent className={cn('gap-0 p-0', w)} showCloseButton={false}>
        <DialogHeader className="flex flex-row items-center justify-between border-b border-gray-100 dark:border-gray-800 px-5 py-3">
          <DialogTitle className="text-base font-semibold">{title}</DialogTitle>
          <button type="button" onClick={onClose} className="rounded-md p-1 text-gray-400 hover:bg-gray-100 hover:text-gray-700 dark:hover:bg-gray-800"><X className="h-4 w-4" /></button>
        </DialogHeader>
        <div className="max-h-[calc(100dvh-10rem)] overflow-y-auto px-5 py-4">{children}</div>
        {footer && <div className="flex flex-wrap justify-end gap-2 border-t border-gray-100 dark:border-gray-800 px-5 py-3">{footer}</div>}
      </DialogContent>
    </Dialog>
  )
}

export function Empty({ text, icon: Icon }: { text: string; icon?: LucideIcon }) {
  return (
    <div className="flex flex-col items-center justify-center gap-2 py-12 text-sm text-gray-400">
      {Icon && <Icon className="h-8 w-8" />}
      {text}
    </div>
  )
}

// ── Excel ───────────────────────────────────────────────────────────────────────
/** rows = array of plain objects (keys = column headers). */
export function exportXlsx(fileName: string, sheets: { name: string; rows: Record<string, string | number | null>[] }[]) {
  const wb = XLSX.utils.book_new()
  for (const sh of sheets) XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(sh.rows), sh.name.slice(0, 31))
  XLSX.writeFile(wb, fileName.endsWith('.xlsx') ? fileName : fileName + '.xlsx')
}

/** First sheet of an uploaded file as objects keyed by the header row. */
export async function readXlsx(file: File): Promise<Record<string, unknown>[]> {
  const wb = XLSX.read(await file.arrayBuffer())
  const ws = wb.Sheets[wb.SheetNames[0]]
  return XLSX.utils.sheet_to_json<Record<string, unknown>>(ws, { defval: '' })
}

// ── Access ──────────────────────────────────────────────────────────────────────
/** Owner / admin = full distribution rights (dist_is_admin in the DB). */
export function useDistRole() {
  const s = useSession()
  const role = s.profile?.role ?? null
  return { userId: s.userId, role, isAdmin: role === 'owner' || role === 'admin' }
}

// ── Reference data ──────────────────────────────────────────────────────────────
export interface DistRefs {
  products: DistProduct[]
  groups: DistGroup[]
  warehouses: DistWarehouse[]
  priceTypes: DistPriceType[]
  cashboxes: DistCashbox[]
  suppliers: DistSupplier[]
  staff: DistStaff[]
  territories: DistRef[]
  categories: DistRef[]
  reasons: DistRef[]
  extraStatuses: DistRef[]
  orderNotes: DistRef[]
}
type RefKey = keyof DistRefs
const EMPTY: DistRefs = { products: [], groups: [], warehouses: [], priceTypes: [], cashboxes: [], suppliers: [], staff: [], territories: [], categories: [], reasons: [], extraStatuses: [], orderNotes: [] }

/** Loads the named reference lists once; reload() refetches them. */
export function useDistRefs(keys: RefKey[]) {
  const [refs, setRefs] = useState<DistRefs>(EMPTY)
  const [loading, setLoading] = useState(true)
  const sig = keys.join(',')
  const reload = useCallback(async () => {
    const s = createClient()
    const want = new Set(sig.split(',') as RefKey[])
    const load: Partial<Record<RefKey, Promise<unknown>>> = {}
    if (want.has('products')) load.products = fetchProducts(s)
    if (want.has('groups')) load.groups = fetchGroups(s)
    if (want.has('warehouses')) load.warehouses = fetchWarehouses(s)
    if (want.has('priceTypes')) load.priceTypes = fetchPriceTypes(s)
    if (want.has('cashboxes')) load.cashboxes = fetchCashboxes(s)
    if (want.has('suppliers')) load.suppliers = fetchSuppliers(s)
    if (want.has('staff')) load.staff = fetchStaff(s)
    if (want.has('territories')) load.territories = fetchRefs(s, 'dist_territories')
    if (want.has('categories')) load.categories = fetchRefs(s, 'dist_client_categories')
    if (want.has('reasons')) load.reasons = fetchRefs(s, 'dist_reject_reasons')
    if (want.has('extraStatuses')) load.extraStatuses = fetchRefs(s, 'dist_extra_statuses')
    if (want.has('orderNotes')) load.orderNotes = fetchRefs(s, 'dist_order_notes')
    const entries = await Promise.all(Object.entries(load).map(async ([k, p]) => [k, await p] as const))
    setRefs(prev => ({ ...prev, ...Object.fromEntries(entries) }))
    setLoading(false)
  }, [sig])
  useEffect(() => { void reload() }, [reload])
  return { refs, loading, reload }
}

/** id -> name lookup. */
export function nameMap<T extends { id: string; name: string }>(rows: T[]): Map<string, string> {
  return new Map(rows.map(r => [r.id, r.name]))
}
export function staffName(staff: DistStaff[], id: string | null | undefined): string {
  if (!id) return '—'
  return staff.find(s => s.userId === id)?.fullName ?? '—'
}
