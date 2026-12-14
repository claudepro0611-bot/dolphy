// Retail manual customer payment ("To'lov qabul qilish"): pure helpers for
// the dialog (components/customers/CustomerPaymentDialog.tsx), the payment
// lists (/tolovlar, /customers/[id]/qarzdorlik-tarixi) and the voice card.
// Money is written only by SECURITY DEFINER RPCs:
//   record_customer_payment(p_data) / cancel_customer_payment(p_id)
// and, while those are not deployed, the existing repay_nasiya(p_customer_id,
// p_amount, p_note) (no method / date: recorded as now, method unknown).
// Server rules mirrored here: owner or the 'nasiya' permission, the customer's
// branch must be accessible, the amount may not exceed the current debt,
// backdate limit as the manual sale (owner/admin 31 days, others 1 day).

import type { SupabaseClient } from '@supabase/supabase-js'
import type { TranslationKey } from '@/lib/i18n/translations'
import { isMissingError, untypedRpc } from '@/lib/approvals'
import { branchErrorKey } from '@/lib/branches'

export const RECORD_PAYMENT_RPC = 'record_customer_payment'
export const CANCEL_PAYMENT_RPC = 'cancel_customer_payment'
export const LEGACY_REPAY_RPC = 'repay_nasiya'

export const RETAIL_PAY_METHODS = ['cash', 'card', 'transfer'] as const
export type RetailPayMethod = typeof RETAIL_PAY_METHODS[number]

export const PAY_METHOD_KEY: Record<RetailPayMethod, TranslationKey> = {
  cash: 'custPay.method.cash',
  card: 'custPay.method.card',
  transfer: 'custPay.method.transfer',
}

/** Method label stored by older rows / other sources ('Naqd', 'Karta' ...) -> method. */
export function methodOf(v: unknown): RetailPayMethod | null {
  if (typeof v !== 'string') return null
  const s = v.trim().toLowerCase()
  if (s === 'cash' || s === 'naqd') return 'cash'
  if (s === 'card' || s === 'karta') return 'card'
  if (s === 'transfer' || s === "o'tkazma" || s === 'otkazma' || s === 'bank') return 'transfer'
  return null
}

export interface RecordPaymentInput {
  customer_id: string
  amount: number
  method: RetailPayMethod
  /** ISO timestamptz of the payment moment (date + time), or YYYY-MM-DD. */
  pay_date: string
  note: string | null
  /** Owner / admin only: allow an amount above the debt (the rest = advance). */
  allow_advance?: boolean
}

export interface RecordPaymentResult {
  id: string | null
  number: string | null
  amount: number | null
  balanceAfter: number | null
  /** true when posted through the repay_nasiya fallback (no method / date). */
  legacy: boolean
}

type RpcError = { message?: string | null; details?: string | null; code?: string | null; hint?: string | null } | null

export function isRpcMissing(error: RpcError, fn: string): boolean {
  if (!error) return false
  return isMissingError(error) && new RegExp(`${fn}|function|Could not find`, 'i').test(`${error.message ?? ''} ${error.details ?? ''}`)
}

function parseResult(data: unknown, legacy: boolean): RecordPaymentResult {
  const empty: RecordPaymentResult = { id: null, number: null, amount: null, balanceAfter: null, legacy }
  if (typeof data === 'string') return { ...empty, id: data }
  const row = (Array.isArray(data) ? data[0] : data) as Record<string, unknown> | null | undefined
  if (!row || typeof row !== 'object') return empty
  const num = (v: unknown) => (v === null || v === undefined || v === '' ? null : Number(v))
  const id = row.id ?? row.payment_id
  const number = row.number
  return {
    id: typeof id === 'string' ? id : null,
    number: typeof number === 'string' ? number : typeof number === 'number' ? String(number) : null,
    amount: num(row.amount),
    balanceAfter: num(row.balance_after ?? row.debt_after),
    legacy,
  }
}

/**
 * Posts a payment: record_customer_payment, or repay_nasiya while the new RPC
 * is not deployed. `allowLegacy` = false skips the fallback (e.g. a backdated
 * payment that repay_nasiya could only record as "now").
 */
export async function recordCustomerPayment(
  supabase: SupabaseClient,
  input: RecordPaymentInput,
  opts: { allowLegacy: boolean },
): Promise<{ result: RecordPaymentResult | null; error: RpcError; missing: boolean }> {
  const { data, error } = await untypedRpc(supabase as never, RECORD_PAYMENT_RPC, { p_data: input })
  if (!error) return { result: parseResult(data, false), error: null, missing: false }
  if (!isRpcMissing(error, RECORD_PAYMENT_RPC)) return { result: null, error, missing: false }
  if (!opts.allowLegacy) return { result: null, error, missing: true }
  if (input.allow_advance) return { result: null, error, missing: true }
  const legacy = await untypedRpc(supabase as never, LEGACY_REPAY_RPC, {
    p_customer_id: input.customer_id, p_amount: input.amount, p_note: input.note,
  })
  if (legacy.error) return { result: null, error: legacy.error, missing: true }
  return { result: parseResult(legacy.data, true), error: null, missing: true }
}

const ERROR_KEYS: Record<string, TranslationKey> = {
  forbidden: 'custPay.errors.forbidden',
  advance_forbidden: 'custPay.errors.exceeds',
  customer_not_found: 'branchCustomers.customerNotFound',
  pay_date_out_of_range: 'custPay.errors.dateRange',
  invalid_input: 'custPay.errors.invalid',
  payment_not_found: 'custPay.errors.notFound',
  not_a_payment: 'custPay.errors.notFound',
  already_cancelled: 'custPay.errors.alreadyCancelled',
  invariant_violation: 'common.error',
}

/** Friendly message key for record / cancel / repay_nasiya errors. */
export function customerPaymentErrorKey(error: RpcError): TranslationKey {
  const m = (error?.message ?? '').trim()
  const details = (error?.details ?? '').trim()
  if (m === 'pay_date_out_of_range') return details === 'future' ? 'custPay.errors.future' : 'custPay.errors.tooOld'
  if (ERROR_KEYS[m]) return ERROR_KEYS[m]
  // repay_nasiya: "Repayment amount X exceeds outstanding nasiya balance Y".
  if (m.includes('exceeds outstanding nasiya balance') || /exceed/i.test(m)) return 'custPay.errors.exceeds'
  if (m.includes('Invalid customer_id')) return 'branchCustomers.customerNotFound'
  if (m.includes('must be a positive')) return 'custPay.errors.invalid'
  const branchKey = branchErrorKey(m)
  if (branchKey) return branchKey
  if (m.includes('forbidden')) return 'custPay.errors.forbidden'
  return 'common.error'
}

/** "1 200,5" -> 1200.5; '' -> NaN. */
export function parseAmount(v: string): number {
  const s = v.replace(/\s/g, '').replace(',', '.')
  if (!s) return NaN
  const n = Number(s)
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : NaN
}

// ---------------------------------------------------------------------------
// Cancel (owner / admin)

export async function cancelCustomerPayment(supabase: SupabaseClient, id: string, note: string | null): Promise<RpcError> {
  const { error } = await untypedRpc(supabase as never, CANCEL_PAYMENT_RPC, { p_id: id, p_note: note })
  return error ?? null
}

/** Cancel errors: 'forbidden' here means "owner / admin only". */
export function cancelPaymentErrorKey(error: RpcError): TranslationKey {
  if ((error?.message ?? '').trim() === 'forbidden') return 'custPay.errors.cancelForbidden'
  return customerPaymentErrorKey(error)
}

// ---------------------------------------------------------------------------
// Reads that must skip cancelled nasiya rows (migration 20261113000002 adds
// nasiya_transactions.status). Before that migration is applied the column
// does not exist: retry without the filter (every row is then 'posted').

type QueryResult<T> = PromiseLike<{ data: T[] | null; error: RpcError }>

/** PostgREST / Postgres "column does not exist" (42703, PGRST204 / message). */
export function isMissingColumn(error: RpcError, column: string): boolean {
  if (!error) return false
  const text = `${error.message ?? ''} ${error.details ?? ''} ${error.hint ?? ''}`
  return (error.code === '42703' || error.code === 'PGRST204' || /does not exist|Could not find/i.test(text)) && text.includes(column)
}

/**
 * Runs `build(withStatus)`; when the status column is missing, once more
 * without it. `withStatus` = the caller adds .eq('status', 'posted') or
 * selects the new columns.
 */
export async function withStatusFallback<T>(build: (withStatus: boolean) => QueryResult<T> | Promise<{ data: T[]; error: unknown }>): Promise<{ data: T[]; error: unknown; hasStatus: boolean }> {
  const first = await build(true)
  const err = first.error as RpcError
  if (!err) return { data: (first.data ?? []) as T[], error: null, hasStatus: true }
  if (!isMissingColumn(err, 'status') && !isMissingColumn(err, 'payment_method') && !isMissingColumn(err, 'cancel')) {
    return { data: [], error: err, hasStatus: true }
  }
  const second = await build(false)
  return { data: (second.data ?? []) as T[], error: second.error ?? null, hasStatus: false }
}

/** One row of retail_customer_payments_v (contract section 4). */
export interface RetailPaymentRow {
  id: string
  number: string | null
  branch_id: string | null
  customer_id: string
  customer_name: string | null
  amount: number
  payment_method: string | null
  status: 'posted' | 'cancelled'
  note: string | null
  paid_at: string
  created_by_name: string | null
  cancelled_at: string | null
  cancelled_by_name: string | null
  cancel_note: string | null
}

export const RETAIL_PAYMENTS_VIEW = 'retail_customer_payments_v'

/** Untyped select on the view (not in the generated Database types yet). */
export interface ViewQuery<T> extends PromiseLike<{ data: T[] | null; error: RpcError }> {
  eq: (c: string, v: unknown) => ViewQuery<T>
  gte: (c: string, v: string) => ViewQuery<T>
  lt: (c: string, v: string) => ViewQuery<T>
  order: (c: string, o?: { ascending: boolean }) => ViewQuery<T>
  range: (from: number, to: number) => ViewQuery<T>
}

export function selectPaymentsView<T = RetailPaymentRow>(supabase: SupabaseClient, cols: string): ViewQuery<T> {
  return (supabase.from.bind(supabase) as unknown as (t: string) => { select: (c: string) => ViewQuery<T> })(RETAIL_PAYMENTS_VIEW).select(cols)
}
