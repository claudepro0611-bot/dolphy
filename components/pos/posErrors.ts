import type { TranslationKey } from '@/lib/i18n/translations'

// Error codes raised by sell_cart / return RPCs / exchange_sale
// (migration 20261201000003_retail_pos_shift.sql) -> message key.
// Order matters where one code contains another.
const CODES: [string, TranslationKey][] = [
  ['fractional_qty_not_allowed', 'posAudit.fractionalQty'],
  ['shift_required', 'posAudit.shiftRequired'],
  ['return_too_old', 'posAudit.returnTooOld'],
  ['manual_return_forbidden', 'posAudit.manualReturnForbidden'],
  ['customer_required_for_debt', 'pos.split.needCustomer'],
  ['debt_forbidden', 'pos.split.debtForbidden'],
  ['Insufficient stock', 'pos.noSizesAvailable'],
  ['exceeds sold quantity', 'posAudit.returnExceeds'],
]

export function retailErrorKey(message: string | null | undefined): TranslationKey | null {
  if (!message) return null
  for (const [needle, key] of CODES) if (message.includes(needle)) return key
  return null
}

/** Message + the RPC's DETAIL (product name / day limit) when it has one. */
export function retailErrorText(
  t: (k: TranslationKey) => string,
  err: { message?: string | null; details?: string | null } | null | undefined,
): string | null {
  const key = retailErrorKey(err?.message)
  if (!key) return null
  const base = t(key)
  if (key === 'posAudit.returnTooOld') return base.replace('{days}', err?.details ?? '')
  return err?.details && key === 'posAudit.fractionalQty' ? `${base}: ${err.details}` : base
}
