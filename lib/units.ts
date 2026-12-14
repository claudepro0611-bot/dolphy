// Retail unit of measure (products.unit, migration 20261123000003).
// A food shop sells by kg / l with fractional quantities; clothing, shoes and
// perfume keep 'dona' (piece). Labels are inline so this module has no
// dependency on the translations file.

export type RetailUnit = 'dona' | 'kg' | 'g' | 'l' | 'ml' | 'm' | 'm2' | 'qadoq'

export const RETAIL_UNITS: RetailUnit[] = ['dona', 'kg', 'g', 'l', 'ml', 'm', 'm2', 'qadoq']

const LABELS: Record<'uz' | 'ru' | 'en', Record<RetailUnit, string>> = {
  uz: { dona: 'dona', kg: 'kg', g: 'g', l: 'l', ml: 'ml', m: 'm', m2: 'm²', qadoq: 'qadoq' },
  ru: { dona: 'шт', kg: 'кг', g: 'г', l: 'л', ml: 'мл', m: 'м', m2: 'м²', qadoq: 'уп' },
  en: { dona: 'pc', kg: 'kg', g: 'g', l: 'l', ml: 'ml', m: 'm', m2: 'm²', qadoq: 'pack' },
}

const UNIT_ALIASES: Record<string, RetailUnit> = { 'm²': 'm2', 'м²': 'm2', 'м2': 'm2', 'kv.m': 'm2', 'kvm': 'm2', 'кв.м': 'm2' }

export function normalizeUnit(u: unknown): RetailUnit {
  const alias = typeof u === 'string' ? UNIT_ALIASES[u.trim().toLowerCase()] : undefined
  if (alias) return alias
  return (RETAIL_UNITS as string[]).includes(u as string) ? (u as RetailUnit) : 'dona'
}

export function unitLabel(u: unknown, lang: string = 'uz'): string {
  const l = (lang === 'ru' || lang === 'en' ? lang : 'uz') as 'uz' | 'ru' | 'en'
  return LABELS[l][normalizeUnit(u)]
}

/** Sold by weight / volume / length: fractional quantity (up to 3 decimals). */
export function isFractionalUnit(u: unknown): boolean {
  const n = normalizeUnit(u)
  return n === 'kg' || n === 'l' || n === 'm' || n === 'm2'
}

/** Step for the POS / kirim +/- buttons. */
export function unitStep(u: unknown): number {
  return isFractionalUnit(u) ? 0.1 : 1
}
