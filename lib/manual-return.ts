// Manual (back-office) retail return: "Qo'lda qaytarish" (/qaytarishlar/yangi),
// a return not linked to a sale / receipt. Pure helpers for the form: the
// create_manual_return payload, result parsing and RPC error mapping. Stock,
// the returns row and the customer credit are written only by the SECURITY
// DEFINER RPC create_manual_return (migration 20261113000006).
//
// Server rules mirrored here: owner/admin or the 'pos' permission may enter a
// return; crediting a customer needs owner/admin or 'nasiya'; with a customer
// the refund is always 'credit' (balance goes down, may become an advance),
// without one it is cash / card / transfer; business day back to today-31
// (owner/admin) or today-1 (others), at most today+1; 1..200 lines.

import type { TranslationKey } from '@/lib/i18n/translations'
import { isMissingError } from '@/lib/approvals'
import { branchStockErrorKey } from '@/lib/branchStock'
import { round2 } from '@/lib/manual-sale'
import { roundQty } from './qty'

export const MANUAL_RETURN_RPC = 'create_manual_return'
export const MANUAL_RETURN_MAX_LINES = 200
export const MANUAL_RETURN_REASON_MAX = 500
export const MANUAL_RETURN_NOTE_MAX = 1000

export type RefundMethod = 'cash' | 'card' | 'transfer'
export const REFUND_METHODS: RefundMethod[] = ['cash', 'card', 'transfer']

export interface ManualReturnLine { size_id: string; quantity: number; price: number }

export interface ManualReturnPayload {
  /** ISO timestamptz (date + time of the form) or 'YYYY-MM-DD'. */
  date: string
  branch_id?: string | null
  customer_id?: string | null
  reason: string | null
  note: string | null
  /** Only without a customer (with one the server books 'credit'). */
  refund_method?: RefundMethod | null
  lines: ManualReturnLine[]
}

/** Equal size + price lines are merged (the server accepts duplicates too). */
export function mergeLines(lines: ManualReturnLine[]): ManualReturnLine[] {
  const merged = new Map<string, ManualReturnLine>()
  for (const l of lines) {
    const price = round2(l.price)
    const k = `${l.size_id}|${price}`
    const prev = merged.get(k)
    if (prev) prev.quantity = roundQty(prev.quantity + l.quantity)
    else merged.set(k, { size_id: l.size_id, quantity: roundQty(l.quantity), price })
  }
  return [...merged.values()]
}

export interface ManualReturnResult {
  id: string | null
  number: string | null
  total: number | null
  refundMethod: string | null
  balanceAfter: number | null
}

export function parseManualReturnResult(data: unknown): ManualReturnResult {
  const empty: ManualReturnResult = { id: null, number: null, total: null, refundMethod: null, balanceAfter: null }
  const row = (Array.isArray(data) ? data[0] : data) as Record<string, unknown> | null | undefined
  if (!row || typeof row !== 'object') return empty
  const num = (v: unknown) => (v === null || v === undefined || v === '' ? null : Number(v))
  return {
    id: typeof row.id === 'string' ? row.id : null,
    number: typeof row.number === 'string' ? row.number : null,
    total: num(row.total),
    refundMethod: typeof row.refund_method === 'string' ? row.refund_method : null,
    balanceAfter: num(row.balance_after),
  }
}

type RpcError = { message?: string | null; details?: string | null; code?: string | null } | null

/** create_manual_return is not deployed yet (migration not applied). */
export function isManualReturnMissing(error: RpcError): boolean {
  if (!error) return false
  return isMissingError(error) && /create_manual_return|function|Could not find/i.test(`${error.message ?? ''} ${error.details ?? ''}`)
}

/** returns.source of a manual return (column added by 20261113000006). */
export const isManualReturnSource = (source: unknown) => source === 'manual'

export interface ManualReturnError {
  key: TranslationKey
  /** Label of the invalid field (invalid_input DETAIL), when known. */
  fieldKey: TranslationKey | null
  productSizeId: string | null
}

const ERROR_KEYS: Record<string, TranslationKey> = {
  credit_forbidden: 'returnsPage.manual.creditForbidden',
  customer_not_found: 'pos.invalidCustomer',
  product_size_not_found: 'sales.manual.errors.productNotFound',
  invalid_input: 'sales.manual.errors.invalidInput',
  no_default_branch: 'sales.manual.errors.noDefaultBranch',
}

const FIELD_KEYS: Record<string, TranslationKey> = {
  date: 'sales.manual.date',
  customer_id: 'sales.manual.customer',
  reason: 'returnsPage.reason',
  note: 'production.common.note',
  refund_method: 'returnsPage.manual.refundMethod',
  lines: 'sales.manual.lines',
  size_id: 'sales.manual.size',
  quantity: 'sales.manual.qty',
  price: 'sales.manual.price',
}

/** error.message is exactly the code (contract); error.details carries the field / size id. */
export function manualReturnError(error: RpcError): ManualReturnError {
  const m = (error?.message ?? '').trim()
  if (m === 'period_locked') return { key: 'settings.periodLock.blocked', fieldKey: null, productSizeId: null }
  const details = (error?.details ?? '').trim()
  const uuid = /^[0-9a-f-]{36}$/i.test(details) ? details : null
  if (m === 'return_date_out_of_range') {
    return { key: details === 'future' ? 'returnsPage.manual.futureNote' : 'sales.manual.errors.tooOld', fieldKey: null, productSizeId: null }
  }
  if (m === 'invalid_input' && details === 'return_price_above_sale') return { key: 'returnsPage.manual.priceAboveSale', fieldKey: null, productSizeId: null }
  if (m === 'invalid_input') return { key: ERROR_KEYS.invalid_input, fieldKey: FIELD_KEYS[details] ?? null, productSizeId: null }
  if (ERROR_KEYS[m]) return { key: ERROR_KEYS[m], fieldKey: null, productSizeId: uuid }
  // branch_forbidden / wrong_branch / customer_wrong_branch.
  const branchKey = branchStockErrorKey(m)
  if (branchKey) return { key: branchKey, fieldKey: null, productSizeId: uuid }
  if (m.includes('forbidden')) return { key: 'common.forbidden', fieldKey: null, productSizeId: null }
  return { key: 'common.error', fieldKey: null, productSizeId: null }
}
