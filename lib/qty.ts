// Retail quantities may be fractional (kg / l goods: 1266.6 kg). The DB stores
// them as numeric(14,3) and the RPCs accept at most 3 decimals and at most
// 1 000 000 (migration 20261117000001_fractional_quantities.sql). These helpers
// are the single client-side rule for parsing / validating / showing them.

export const QTY_DECIMALS = 3
export const QTY_MAX = 1_000_000

/** Rounds to the 3 decimals the DB keeps (kills float noise like 0.30000000000000004). */
export function roundQty(n: number): number {
  return Math.round(n * 1000) / 1000
}

/** "1,5" / "1.5" / " 2 " -> number; '' or invalid -> NaN. */
export function parseQty(v: string | number | null | undefined): number {
  if (typeof v === 'number') return v
  const s = String(v ?? '').replace(/[\s  ]/g, '').replace(',', '.')
  if (!/^\d{1,7}(\.\d*)?$/.test(s)) return NaN
  return Number(s)
}

/** > 0, <= QTY_MAX, at most 3 decimals. */
export function isValidQty(n: number): boolean {
  return Number.isFinite(n) && n > 0 && n <= QTY_MAX && Math.abs(roundQty(n) - n) < 1e-9
}

/** Sanitises what the user types into a quantity field (digits + one separator, 3 decimals). */
export function cleanQtyInput(v: string): string {
  let s = v.replace(/[\s  ]/g, '').replace(',', '.').replace(/[^\d.]/g, '')
  const dot = s.indexOf('.')
  if (dot !== -1) s = s.slice(0, dot + 1) + s.slice(dot + 1).replace(/\./g, '').slice(0, QTY_DECIMALS)
  return s
}

/** Display: 1266.6 -> "1 266,6", 5 -> "5". */
export function formatQty(n: number | string | null | undefined): string {
  const v = typeof n === 'string' ? Number(n) : (n ?? 0)
  if (!Number.isFinite(v)) return '0'
  return new Intl.NumberFormat('ru-RU', { maximumFractionDigits: QTY_DECIMALS }).format(v)
}
