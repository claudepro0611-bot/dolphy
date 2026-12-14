'use client'

// Building blocks of the Distributsiya orders list, shaped after the Sales
// Doctor "Заявки" page: brand-coloured toolbar menus, the status chip with its menu,
// the row "⋮" menu and the outlined multi-select filters.

import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { Check, ChevronDown, CornerDownLeft, FileText, ShieldCheck, Truck, X, XCircle, type LucideIcon } from 'lucide-react'
import { cn } from '@/lib/utils'
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { STATUS_PILL, type DistOrderStatus } from '@/lib/distribution'

/** SD status icons: file-document, truck-delivery, shield-check, keyboard-return, close-circle. */
export const STATUS_ICON: Record<DistOrderStatus, LucideIcon> = {
  new: FileText,
  shipped: Truck,
  delivered: ShieldCheck,
  returned: CornerDownLeft,
  cancelled: XCircle,
}

/** Toolbar button in the firm's brand colour (theme `primary`; SD uses its own teal here). */
export const brandBtnCls = 'inline-flex h-9 items-center gap-2 rounded bg-primary px-3.5 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50 outline-none'
/** Outlined blue-grey toolbar button ("Показать по", "Excel", "Сбросить фильтр"). */
export const outlineBtnCls = 'inline-flex h-9 items-center gap-1.5 rounded border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 text-sm font-medium text-[#455A64] dark:text-gray-300 shadow-[0_1px_3px_0_rgba(0,0,0,0.12)] transition-colors hover:bg-gray-50 dark:hover:bg-gray-800 outline-none'
/** Table link: number and client (SD .table-link). */
export const tableLinkCls = 'font-medium text-[#00539b] dark:text-sky-400 underline decoration-dashed underline-offset-[3px] hover:no-underline'

export interface MenuEntry {
  key: string
  label: ReactNode
  icon?: ReactNode
  /** Icon on the right side (SD group-processing list). */
  iconRight?: ReactNode
  onClick: () => void
  disabled?: boolean
  separatorBefore?: boolean
  /** Extra classes on the item (status colour, red "edit" entries). */
  className?: string
}

const itemCls = 'min-h-10 gap-3 px-3 py-2 text-sm cursor-pointer'

function MenuItems({ items }: { items: MenuEntry[] }) {
  return (
    <DropdownMenuGroup>
      {items.map(it => (
        <div key={it.key}>
          {it.separatorBefore && <DropdownMenuSeparator />}
          <DropdownMenuItem disabled={it.disabled} onClick={it.onClick} className={cn(itemCls, it.className)}>
            {it.icon}
            <span className="flex-1 whitespace-nowrap">{it.label}</span>
            {it.iconRight}
          </DropdownMenuItem>
        </div>
      ))}
    </DropdownMenuGroup>
  )
}

/** Brand-coloured toolbar button with a drop-down ("Добавить ▾", "Накладные ▾", "Групповая обработка ▾", "Отчёты ▾"). */
export function ToolbarMenu({ label, icon, items, children, disabled }: { label: string; icon: ReactNode; items?: MenuEntry[]; children?: ReactNode; disabled?: boolean }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger disabled={disabled} className={brandBtnCls}>
        {icon}
        {label}
        <ChevronDown className="h-4 w-4" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-auto min-w-64 rounded py-2">
        {items ? <MenuItems items={items} /> : children}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** Plain drop-down on any trigger (row "⋮", "Показать по"). */
export function PlainMenu({ trigger, triggerClassName, items, align = 'end', ariaLabel }: { trigger: ReactNode; triggerClassName?: string; items: MenuEntry[]; align?: 'start' | 'end'; ariaLabel?: string }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger aria-label={ariaLabel} className={cn('outline-none', triggerClassName)}>{trigger}</DropdownMenuTrigger>
      <DropdownMenuContent align={align} className="w-auto min-w-40 rounded py-2">
        <MenuItems items={items} />
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** SD status chip (tonal, icon + title + caret); a click opens the order's menu. */
export function StatusChip({ status, label, items }: { status: DistOrderStatus; label: string; items: MenuEntry[] }) {
  const Icon = STATUS_ICON[status]
  return (
    <DropdownMenu>
      <DropdownMenuTrigger className={cn('inline-flex h-8 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded px-3 text-[13px] outline-none', STATUS_PILL[status])}>
        <Icon className="h-4 w-4" />
        {label}
        <ChevronDown className="h-3.5 w-3.5" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-auto min-w-56 rounded py-2">
        <MenuItems items={items} />
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** Read-only chip (order card, history). */
export function StatusBadge({ status, label }: { status: DistOrderStatus; label: string }) {
  const Icon = STATUS_ICON[status]
  return (
    <span className={cn('inline-flex h-7 items-center gap-1.5 whitespace-nowrap rounded px-2.5 text-[13px]', STATUS_PILL[status])}>
      <Icon className="h-4 w-4" />
      {label}
    </span>
  )
}

export interface FilterOption { value: string; label: string }

/**
 * SD filter select: outlined, the title is the placeholder; picked values show
 * as chips (first one + "+N") under a floating title. Multiple choice with search.
 */
export function MultiFilter({ label, options, value, onChange, searchText, noDataText }: {
  label: string
  options: FilterOption[]
  value: string[]
  onChange: (value: string[]) => void
  searchText: string
  noDataText: string
}) {
  const [open, setOpen] = useState(false)
  const [q, setQ] = useState('')
  const byValue = useMemo(() => new Map(options.map(o => [o.value, o.label])), [options])
  const shown = useMemo(() => {
    const s = q.trim().toLowerCase()
    return s ? options.filter(o => o.label.toLowerCase().includes(s)) : options
  }, [options, q])
  const picked = value.filter(v => byValue.has(v))
  const toggle = (v: string) => onChange(value.includes(v) ? value.filter(x => x !== v) : [...value, v])

  return (
    <Popover open={open} onOpenChange={o => { setOpen(o); if (!o) setQ('') }}>
      <div className="relative w-[214px]">
        <PopoverTrigger
          render={
            <button
              type="button"
              className={cn(
                'flex h-10 w-full items-center rounded border bg-white dark:bg-gray-900 pl-3 pr-14 text-left text-sm outline-none transition-colors',
                open ? 'border-primary' : 'border-gray-300 dark:border-gray-700 hover:border-gray-500',
              )}
            />
          }
        >
          {picked.length === 0 ? (
            <span className="truncate text-gray-500 dark:text-gray-400">{label}</span>
          ) : (
            <span className="flex min-w-0 items-center gap-1 overflow-hidden">
              <span className="truncate rounded-full bg-gray-200 dark:bg-gray-700 px-2 py-0.5 text-xs text-gray-800 dark:text-gray-100">{byValue.get(picked[0])}</span>
              {picked.length > 1 && <span className="shrink-0 rounded-full bg-gray-200 dark:bg-gray-700 px-1.5 py-0.5 text-xs text-gray-800 dark:text-gray-100">+{picked.length - 1}</span>}
            </span>
          )}
        </PopoverTrigger>
        {picked.length > 0 && <span className="pointer-events-none absolute -top-2 left-2 bg-white dark:bg-gray-900 px-1 text-[11px] leading-4 text-gray-500 dark:text-gray-400">{label}</span>}
        {picked.length > 0 && (
          <button type="button" onClick={() => onChange([])} aria-label="clear" className="absolute right-7 top-1/2 flex h-5 w-5 -translate-y-1/2 items-center justify-center rounded-full text-gray-500 hover:bg-gray-100 dark:hover:bg-gray-800">
            <X className="h-3.5 w-3.5" />
          </button>
        )}
        <ChevronDown className="pointer-events-none absolute right-2 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-500" />
      </div>
      <PopoverContent align="start" className="w-[280px] rounded p-0">
        {options.length > 8 && (
          <div className="border-b border-gray-200 dark:border-gray-700 p-2">
            <input autoFocus value={q} onChange={e => setQ(e.target.value)} placeholder={searchText}
              className="h-8 w-full rounded border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-900 px-2 text-sm outline-none focus:border-primary" />
          </div>
        )}
        <div className="max-h-72 overflow-y-auto py-1">
          {shown.map(o => {
            const on = value.includes(o.value)
            return (
              <button key={o.value} type="button" onClick={() => toggle(o.value)} className="flex w-full items-center gap-3 px-3 py-2 text-left text-sm text-gray-800 dark:text-gray-100 hover:bg-gray-100 dark:hover:bg-gray-800">
                <span className={cn('flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-sm border-2', on ? 'border-primary bg-primary text-primary-foreground' : 'border-gray-500 dark:border-gray-400')}>
                  {on && <Check className="h-3 w-3" strokeWidth={3} />}
                </span>
                <span className="min-w-0 flex-1 truncate">{o.label}</span>
              </button>
            )
          })}
          {shown.length === 0 && <p className="px-3 py-4 text-center text-sm text-gray-400">{noDataText}</p>}
        </div>
      </PopoverContent>
    </Popover>
  )
}

/** Checkbox in the brand colour. */
export function BrandCheckbox({ checked, indeterminate, onChange, label }: { checked: boolean; indeterminate?: boolean; onChange: () => void; label: string }) {
  return (
    <input type="checkbox" aria-label={label} checked={checked} onChange={onChange}
      ref={el => { if (el) el.indeterminate = !!indeterminate && !checked }}
      className="h-[18px] w-[18px] cursor-pointer align-middle accent-primary" />
  )
}

/** A value kept in localStorage (page size, "show totals"). */
export function useStored<T>(key: string, initial: T): [T, (v: T) => void] {
  const [value, setValue] = useState(initial)
  useEffect(() => {
    try {
      const raw = window.localStorage.getItem(key)
      if (raw !== null) setValue(JSON.parse(raw) as T)
    } catch { /* unreadable: keep the default */ }
  }, [key])
  const set = useCallback((next: T) => {
    setValue(next)
    try { window.localStorage.setItem(key, JSON.stringify(next)) } catch { /* storage off */ }
  }, [key])
  return [value, set]
}

/** SD outlined field: the label sits on the border once there is a value, otherwise it is the placeholder. */
export function Field({ label, filled, children, className }: { label: string; filled: boolean; children: ReactNode; className?: string }) {
  return (
    <div className={cn('relative', className)}>
      {children}
      {filled && <span className="pointer-events-none absolute -top-2 left-2.5 bg-white dark:bg-gray-900 px-1 text-[11px] leading-4 text-gray-500 dark:text-gray-400">{label}</span>}
    </div>
  )
}
export const fieldCls = 'h-10 w-full rounded border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 text-sm text-gray-900 dark:text-gray-100 outline-none transition-colors focus:border-primary disabled:cursor-not-allowed disabled:bg-gray-50 disabled:text-gray-400 dark:disabled:bg-gray-800/50'
/** Read-only value box inside a table cell (SD: price, stock, sum). */
export const valueBoxCls = 'whitespace-nowrap rounded border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-800/60 px-3 py-2 text-right tabular-nums'

export interface SummaryRow { name: string; qty: number; sum: number }

/** SD "Категория / Кол-во / Сумма" summary of an order, grouped by product category. */
export function SummaryTable({ rows, labels, formatQty, formatMoney }: {
  rows: SummaryRow[]
  labels: { category: string; qty: string; sum: string; total: string }
  formatQty: (n: number) => string
  formatMoney: (n: number) => string
}) {
  const totalQty = rows.reduce((a, r) => a + r.qty, 0)
  const totalSum = rows.reduce((a, r) => a + r.sum, 0)
  const cell = 'border-b border-gray-200 dark:border-gray-700 px-4 py-2'
  return (
    <div className="overflow-x-auto">
      <table className="w-full border-collapse overflow-hidden rounded-lg bg-gray-100 dark:bg-gray-800/60 text-sm text-gray-900 dark:text-gray-100">
        <thead>
          <tr className="font-bold">
            <th className={cn(cell, 'text-left')}>{labels.category}</th>
            <th className={cn(cell, 'text-right')}>{labels.qty}</th>
            <th className={cn(cell, 'text-right')}>{labels.sum}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(r => (
            <tr key={r.name}>
              <td className={cell}>{r.name}</td>
              <td className={cn(cell, 'text-right tabular-nums')}>{formatQty(r.qty)}</td>
              <td className={cn(cell, 'whitespace-nowrap text-right tabular-nums')}>{formatMoney(r.sum)}</td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr className="font-bold">
            <td className="px-4 py-2">{labels.total}</td>
            <td className="px-4 py-2 text-right tabular-nums">{formatQty(totalQty)}</td>
            <td className="whitespace-nowrap px-4 py-2 text-right tabular-nums">{formatMoney(totalSum)}</td>
          </tr>
        </tfoot>
      </table>
    </div>
  )
}

/** "Bonus" pill of a free-goods order line. */
export function BonusPill({ label, className }: { label: string; className?: string }) {
  return (
    <span className={cn('inline-flex items-center rounded-full bg-emerald-100 dark:bg-emerald-500/15 px-2 py-0.5 text-xs font-medium text-emerald-700 dark:text-emerald-300', className)}>{label}</span>
  )
}
