// Manual (back-office) retail sale: "Qo'lda sotuv" (/sotuvlar/yangi).
// Pure helpers for the form: number parsing, line / order totals, the
// payment split check, the create_manual_sale payload (lines split across the
// warehouse rows of a variant, like the POS) and RPC error mapping.
// Stock, transactions and debt are written only by the SECURITY DEFINER RPC
// create_manual_sale (migration 20261113000001_manual_retail_sale.sql).
//
// Server rules mirrored here: owner/admin or the 'pos' permission may sell,
// a debt part needs owner/admin or 'nasiya'; business day back to today-31
// (owner/admin) or today-1 (others); 1..200 lines; the split must equal the
// total exactly (to the tiyin).

import type { TranslationKey } from '@/lib/i18n/translations'
import { isMissingError } from '@/lib/approvals'
import { branchStockErrorKey } from '@/lib/branchStock'

import { roundQty } from './qty'
export const MANUAL_SALE_RPC = 'create_manual_sale'
export const MANUAL_SALE_MAX_LINES = 200
export const MANUAL_SALE_NOTE_MAX = 1000
/** Backdate limit in days (business day), by role. */
export const backdateDays = (ownerAdmin: boolean) => (ownerAdmin ? 31 : 1)
/** Sales (create_manual_sale / sell_cart, migration 20261126000006): owner/admin any past date, staff 1 day. */
export const saleBackdateDays = (ownerAdmin: boolean) => (ownerAdmin ? 36500 : 1)

/** "1 200,5" -> 1200.5; '' -> NaN. */
export function numIn(v: string): number {
  const s = v.replace(/\s/g, '').replace(',', '.')
  if (!s) return NaN
  const n = Number(s)
  return Number.isFinite(n) ? n : NaN
}

export const round2 = (n: number) => Math.round(n * 100) / 100

/** Amount of one line, as the server computes it: round2(price * (1 - d/100)) * qty. */
export function lineTotal(qty: number, price: number, discountPct: number): number {
  return round2(round2(price * (1 - discountPct / 100)) * qty)
}

export interface PaymentSplit { cash: number; card: number; transfer: number; debt: number }

export function paidSum(p: PaymentSplit): number {
  return round2(p.cash + p.card + p.transfer + p.debt)
}

/** Split equals the total (to the tiyin). */
export function splitMatches(p: PaymentSplit, total: number): boolean {
  return Math.abs(paidSum(p) - total) < 0.005
}

export interface ManualSaleRowStock { id: string; stock: number }

export interface ManualSaleLineInput {
  /** product_sizes.id of the variant's first warehouse row. */
  sizeId: string
  /** Every warehouse row of the variant in the branch (most stock first). */
  rows: ManualSaleRowStock[]
  quantity: number
  price: number
  discountPct: number
}

export interface ManualSaleItem { supplier_id?: string; supplier_price?: number; product_size_id: string; quantity: number; price: number; discount_pct: number }

/**
 * One payload item per warehouse row: a variant held in several warehouses
 * takes its quantity from the rows with most stock first; any shortfall stays
 * on the first row so the server reports insufficient stock (same as the POS).
 * Equal row + price + discount items are merged.
 */
export function splitItems(lines: ManualSaleLineInput[]): ManualSaleItem[] {
  const used = new Map<string, number>()
  const merged = new Map<string, ManualSaleItem>()
  const put = (id: string, quantity: number, price: number, discount: number) => {
    const k = `${id}|${price}|${discount}`
    const prev = merged.get(k)
    if (prev) prev.quantity = roundQty(prev.quantity + quantity)
    else merged.set(k, { product_size_id: id, quantity: roundQty(quantity), price, discount_pct: discount })
    used.set(id, roundQty((used.get(id) ?? 0) + quantity))
  }
  for (const l of lines) {
    const rows = l.rows.length > 0 ? l.rows : [{ id: l.sizeId, stock: 0 }]
    if (rows.length < 2) { put(rows[0].id, l.quantity, l.price, l.discountPct); continue }
    let left = l.quantity
    for (const r of rows) {
      if (left <= 0) break
      const take = Math.min(left, Math.max(0, r.stock - (used.get(r.id) ?? 0)))
      if (take > 0) { put(r.id, take, l.price, l.discountPct); left = roundQty(left - take) }
    }
    if (left > 0) put(rows[0].id, left, l.price, l.discountPct)
  }
  return [...merged.values()]
}

export interface ManualSalePayload {
  sale_date: string
  branch_id?: string | null
  customer_id?: string | null
  /** Guest display name (used only without customer_id). */
  customer_name?: string | null
  items: ManualSaleItem[]
  discount_amount?: number
  payment: PaymentSplit
  note: string | null
}

export interface ManualSaleResult { pending: boolean; transactionId: string | null; number: string | null; total: number | null; debtAdded: number | null }

export function parseManualSaleResult(data: unknown): ManualSaleResult {
  const empty: ManualSaleResult = { pending: false, transactionId: null, number: null, total: null, debtAdded: null }
  if (typeof data === 'string') return { ...empty, transactionId: data }
  const row = (Array.isArray(data) ? data[0] : data) as Record<string, unknown> | null | undefined
  if (!row || typeof row !== 'object') return empty
  const num = (v: unknown) => (v === null || v === undefined || v === '' ? null : Number(v))
  const id = row.transaction_id ?? row.id
  return {
    // Module "Sotuvni tasdiqlash": only a request was saved.
    pending: row.pending === true,
    transactionId: typeof id === 'string' ? id : null,
    number: typeof row.number === 'string' ? row.number : null,
    total: num(row.total),
    debtAdded: num(row.debt_added),
  }
}

type RpcError = { message?: string | null; details?: string | null; code?: string | null } | null

/** create_manual_sale is not deployed yet (migration not applied). */
export function isManualSaleMissing(error: RpcError): boolean {
  if (!error) return false
  return isMissingError(error) && /create_manual_sale|function|Could not find/i.test(`${error.message ?? ''} ${error.details ?? ''}`)
}

/** 'manual' rows of transactions / transactions_net (column 'source'). */
export const isManualSource = (source: unknown) => source === 'manual'

export interface ManualSaleError { key: TranslationKey; productSizeId: string | null }

const ERROR_KEYS: Record<string, TranslationKey> = {
  debt_forbidden: 'sales.manual.errors.debtForbidden',
  customer_required_for_debt: 'sales.manual.need.customerForDebt',
  customer_not_found: 'pos.invalidCustomer',
  payment_mismatch: 'sales.manual.errors.paymentMismatch',
  discount_exceeds_total: 'sales.manual.errors.discount',
  price_below_shelf: 'sales.manual.errors.priceBelowShelf',
  price_below_cost: 'sales.manual.errors.priceBelowCost',
  gift_forbidden: 'pos.gift.forbidden',
  gift_requires_paid_item: 'pos.gift.needsPaidItem',
  gift_limit_exceeded: 'pos.gift.limitExceeded',
  insufficient_stock: 'sales.manual.errors.insufficientStock',
  product_size_not_found: 'sales.manual.errors.productNotFound',
  invalid_input: 'sales.manual.errors.invalidInput',
  no_default_branch: 'sales.manual.errors.noDefaultBranch',
}

/** error.message is exactly the code (contract); error.details carries the field / id. */
export function manualSaleError(error: RpcError): ManualSaleError {
  const m = (error?.message ?? '').trim()
  const details = (error?.details ?? '').trim()
  const uuid = /^[0-9a-f-]{36}$/i.test(details) ? details : null
  if (m === 'period_locked') return { key: 'settings.periodLock.blocked', productSizeId: null }
  if (m === 'sale_date_out_of_range') {
    return { key: details === 'future' ? 'sales.manual.errors.futureDate' : 'sales.manual.errors.tooOld', productSizeId: null }
  }
  if (ERROR_KEYS[m]) return { key: ERROR_KEYS[m], productSizeId: uuid }
  // branch_forbidden / wrong_branch / customer_wrong_branch.
  const branchKey = branchStockErrorKey(m)
  if (branchKey) return { key: branchKey, productSizeId: uuid }
  if (m.includes('forbidden')) return { key: 'common.forbidden', productSizeId: null }
  return { key: 'common.error', productSizeId: null }
}
