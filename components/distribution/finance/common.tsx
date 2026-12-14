'use client'

// Shared bits of the Distributsiya finance / report pages (tolovlar, kassa,
// qarzlar, hisobotlar, rejalar, home): period helpers, labels, a client
// search-select, a confirm dialog and the Excel button.

import { useEffect, useMemo, useRef, useState } from 'react'
import { useTheme } from 'next-themes'
import { Check, ChevronDown, FileSpreadsheet, Search } from 'lucide-react'
import type { SupabaseClient } from '@supabase/supabase-js'
import { cn } from '@/lib/utils'
import { useDict } from '@/lib/dist/i18n'
import { db, tashkentToday, type DistClient } from '@/lib/distribution'
import { Modal, btnDanger, btnOutline, btnPrimary, inputCls } from '@/components/distribution/kit'

// ── Dates ───────────────────────────────────────────────────────────────────────
export const monthStart = (d: string) => d.slice(0, 8) + '01'
export function monthEnd(d: string): string {
  const [y, m] = d.slice(0, 7).split('-').map(Number)
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate()
  return `${d.slice(0, 7)}-${String(last).padStart(2, '0')}`
}
export function addDays(d: string, n: number): string {
  const x = new Date(d + 'T00:00:00Z')
  x.setUTCDate(x.getUTCDate() + n)
  return x.toISOString().slice(0, 10)
}
export function daysBetween(a: string, b: string): number {
  return Math.round((new Date(b + 'T00:00:00Z').getTime() - new Date(a + 'T00:00:00Z').getTime()) / 86400000)
}
/** Every day from..to (inclusive), capped at 400. */
export function dayList(from: string, to: string): string[] {
  const out: string[] = []
  for (let d = from; d <= to && out.length < 400; d = addDays(d, 1)) out.push(d)
  return out
}
export const thisMonth = () => ({ from: monthStart(tashkentToday()), to: tashkentToday() })
/** "2026-11-05" -> "05.11.2026" */
export const fmtDate = (d: string | null | undefined) => (d ? `${d.slice(8, 10)}.${d.slice(5, 7)}.${d.slice(0, 4)}` : '—')

// ── Data ────────────────────────────────────────────────────────────────────────
type Q = ReturnType<ReturnType<typeof db>['from']>
/** Runs a query in 1000-row pages: build(q) gets a fresh select each time. */
export async function fetchPaged<R>(s: SupabaseClient, table: string, columns: string, build: (q: Q) => Q): Promise<R[]> {
  const out: R[] = []
  for (let from = 0; ; from += 1000) {
    const { data, error } = await build(db(s).from(table).select(columns)).range(from, from + 999)
    if (error) throw error
    const rows = (data ?? []) as R[]
    out.push(...rows)
    if (rows.length < 1000) break
  }
  return out
}
/** Reads rows by id in chunks (PostgREST URL limit). */
export async function fetchByIds<R>(s: SupabaseClient, table: string, columns: string, ids: string[]): Promise<R[]> {
  const uniq = [...new Set(ids.filter(Boolean))]
  const out: R[] = []
  for (let i = 0; i < uniq.length; i += 150) {
    const { data } = await db(s).from(table).select(columns).in('id', uniq.slice(i, i + 150))
    out.push(...((data ?? []) as R[]))
  }
  return out
}
export const n = (v: unknown) => (v === null || v === undefined || v === '' ? 0 : Number(v))

export function useIsDark() {
  const { resolvedTheme } = useTheme()
  return resolvedTheme === 'dark'
}

// ── Labels ──────────────────────────────────────────────────────────────────────
const F = {
  uz: {
    cash: 'Naqd', card: 'Plastik', transfer: "O'tkazma", bank: 'Bank',
    payment: "To'lov", writeoff: 'Qarz hisobdan chiqarildi',
    pending: 'Kutilmoqda', approved: 'Tasdiqlangan', rejected: 'Rad etilgan', cancelled: 'Bekor qilingan',
    client_payment: "Mijoz to'lovi", payment_cancel: "To'lov bekor", supplier_payment: "Yetkazuvchiga to'lov",
    expense: 'Xarajat', income: 'Boshqa kirim',
    excel: 'Excel', save: 'Saqlash', cancel: 'Bekor qilish', close: 'Yopish', yes: 'Ha', all: 'Barchasi',
    search: 'Qidirish', pickClient: 'Mijozni tanlang', notFound: 'Topilmadi', confirm: 'Tasdiqlang',
  },
  ru: {
    cash: 'Наличные', card: 'Пластик', transfer: 'Перечисление', bank: 'Банк',
    payment: 'Оплата', writeoff: 'Списание долга',
    pending: 'Ожидает', approved: 'Подтверждён', rejected: 'Отклонён', cancelled: 'Отменён',
    client_payment: 'Оплата клиента', payment_cancel: 'Отмена оплаты', supplier_payment: 'Оплата поставщику',
    expense: 'Расход', income: 'Прочий приход',
    excel: 'Excel', save: 'Сохранить', cancel: 'Отмена', close: 'Закрыть', yes: 'Да', all: 'Все',
    search: 'Поиск', pickClient: 'Выберите клиента', notFound: 'Не найдено', confirm: 'Подтвердите',
  },
  en: {
    cash: 'Cash', card: 'Card', transfer: 'Transfer', bank: 'Bank',
    payment: 'Payment', writeoff: 'Debt write-off',
    pending: 'Pending', approved: 'Approved', rejected: 'Rejected', cancelled: 'Cancelled',
    client_payment: 'Client payment', payment_cancel: 'Payment cancel', supplier_payment: 'Supplier payment',
    expense: 'Expense', income: 'Other income',
    excel: 'Excel', save: 'Save', cancel: 'Cancel', close: 'Close', yes: 'Yes', all: 'All',
    search: 'Search', pickClient: 'Choose a client', notFound: 'Nothing found', confirm: 'Please confirm',
  },
} as const
export function useFin() { return useDict(F) }

export type PayMethod = 'cash' | 'card' | 'transfer'
/** SD «Вид»: Оплата | Списание долга (no cash, admin only). */
export type PayKind = 'payment' | 'writeoff'
export const PAY_KINDS: PayKind[] = ['payment', 'writeoff']
export type PayStatus = 'pending' | 'approved' | 'rejected' | 'cancelled'
export type CashKind = 'client_payment' | 'payment_cancel' | 'supplier_payment' | 'expense' | 'income' | 'transfer'
export const PAY_METHODS: PayMethod[] = ['cash', 'card', 'transfer']
export const PAY_STATUSES: PayStatus[] = ['pending', 'approved', 'rejected', 'cancelled']
export const CASH_KINDS: CashKind[] = ['client_payment', 'payment_cancel', 'supplier_payment', 'expense', 'income', 'transfer']
export const PAY_TONE: Record<PayStatus, 'amber' | 'green' | 'red' | 'gray'> = { pending: 'amber', approved: 'green', rejected: 'red', cancelled: 'gray' }

// ── UI ──────────────────────────────────────────────────────────────────────────
/** Export = the system's special-action accent (CLAUDE.md: indigo). */
export const btnExport = 'inline-flex h-9 items-center justify-center gap-2 rounded-lg bg-indigo-600 px-3.5 text-sm font-medium text-white transition-colors hover:bg-indigo-700 disabled:opacity-50 disabled:pointer-events-none'
export function ExcelButton({ onClick, disabled }: { onClick: () => void; disabled?: boolean }) {
  const f = useFin()
  return <button type="button" onClick={onClick} disabled={disabled} className={btnExport}><FileSpreadsheet className="h-4 w-4" />{f.excel}</button>
}

export function ConfirmModal({ open, text, danger, busy, onClose, onConfirm }: {
  open: boolean; text: string; danger?: boolean; busy?: boolean; onClose: () => void; onConfirm: () => void
}) {
  const f = useFin()
  return (
    <Modal open={open} onClose={onClose} title={f.confirm} size="sm"
      footer={<>
        <button type="button" className={btnOutline} onClick={onClose}>{f.cancel}</button>
        <button type="button" className={danger ? btnDanger : btnPrimary} disabled={busy} onClick={onConfirm}>{f.yes}</button>
      </>}>
      <p className="text-sm text-gray-700 dark:text-gray-300">{text}</p>
    </Modal>
  )
}

/** Searchable client picker (name / number / phone / INN). */
export function ClientSelect({ clients, value, onChange, disabled, balances }: {
  clients: DistClient[]; value: string; onChange: (id: string) => void; disabled?: boolean; balances?: Map<string, number>
}) {
  const f = useFin()
  const [open, setOpen] = useState(false)
  const [q, setQ] = useState('')
  const box = useRef<HTMLDivElement>(null)
  const current = clients.find(c => c.id === value)
  useEffect(() => {
    if (!open) return
    const h = (e: MouseEvent) => { if (box.current && !box.current.contains(e.target as Node)) setOpen(false) }
    document.addEventListener('mousedown', h)
    return () => document.removeEventListener('mousedown', h)
  }, [open])
  const list = useMemo(() => {
    const s = q.trim().toLowerCase()
    return clients.filter(c => c.isActive || c.id === value)
      .filter(c => !s || `${c.number} ${c.name} ${c.legalName} ${c.phone} ${c.inn}`.toLowerCase().includes(s)).slice(0, 60)
  }, [clients, q, value])
  return (
    <div ref={box} className="relative">
      <button type="button" disabled={disabled} onClick={() => setOpen(o => !o)}
        className={cn(inputCls, 'flex items-center justify-between gap-2 text-left')}>
        <span className={cn('truncate', !current && 'text-gray-400')}>{current ? `${current.name} · #${current.number}` : f.pickClient}</span>
        <ChevronDown className="h-4 w-4 shrink-0 text-gray-400" />
      </button>
      {open && (
        <div className="absolute z-50 mt-1 w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 shadow-md">
          <div className="flex items-center gap-2 border-b border-gray-100 dark:border-gray-800 px-3">
            <Search className="h-4 w-4 text-gray-400" />
            <input autoFocus value={q} onChange={e => setQ(e.target.value)} placeholder={f.search}
              className="h-9 w-full bg-transparent text-sm text-gray-900 dark:text-gray-100 outline-none" />
          </div>
          <div className="max-h-64 overflow-y-auto py-1">
            {list.length === 0 && <div className="px-3 py-2 text-sm text-gray-400">{f.notFound}</div>}
            {list.map(c => {
              const b = balances?.get(c.id) ?? 0
              return (
                <button key={c.id} type="button" onClick={() => { onChange(c.id); setOpen(false); setQ('') }}
                  className="flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left text-sm hover:bg-gray-50 dark:hover:bg-gray-800">
                  <span className="min-w-0 truncate text-gray-800 dark:text-gray-200">
                    {c.id === value && <Check className="mr-1 inline h-3.5 w-3.5" />}{c.name} <span className="text-xs text-gray-400">#{c.number}</span>
                  </span>
                  {balances && b !== 0 && (
                    <span className={cn('shrink-0 text-xs tabular-nums', b > 0 ? 'text-red-600 dark:text-red-400' : 'text-emerald-600 dark:text-emerald-400')}>
                      {new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 0 }).format(b)}
                    </span>
                  )}
                </button>
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}

/** Thin progress bar (monochrome; green once the target is reached). */
export function Progress({ pct }: { pct: number | null }) {
  if (pct === null) return <span className="text-xs text-gray-400">—</span>
  const w = Math.max(0, Math.min(100, pct))
  return (
    <div className="flex min-w-24 items-center gap-2">
      <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-gray-100 dark:bg-gray-800">
        <div className={cn('h-full rounded-full', pct >= 100 ? 'bg-emerald-500' : 'bg-gray-900 dark:bg-gray-200')} style={{ width: `${w}%` }} />
      </div>
      <span className={cn('w-10 text-right text-xs tabular-nums', pct >= 100 ? 'text-emerald-600 dark:text-emerald-400' : 'text-gray-500 dark:text-gray-400')}>{Math.round(pct)}%</span>
    </div>
  )
}
export const pctOf = (fact: number, plan: number) => (plan > 0 ? (fact / plan) * 100 : null)
