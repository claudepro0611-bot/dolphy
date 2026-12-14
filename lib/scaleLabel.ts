// Scale (weight) labels — EAN-13 printed by shop scales:
//   PP CCCCC WWWWW K
//   PP    = scale prefix (company_settings.settings.retail.scalePrefix, default '22')
//   CCCCC = product code (PLU) programmed into the scale
//   WWWWW = weight in grams (or ml / pieces for g / ml goods)
//   K     = EAN-13 check digit
//
// Which product a PLU means (first match wins, see findByScaleCode):
//   1. the variant's sku, digits only ("00123" / "123" -> 123)
//   2. the product's sku
//   3. fallback for goods without a numeric sku: the LAST 5 DIGITS of the
//      product's barcode, then of the variant's barcode (letters ignored).
//      E.g. product barcode "2004404072647" -> PLU 72647, so a kg product
//      without sku can still be weighed: program those 5 digits into the
//      scale (scaleCodeHint() gives the number to show in the UI).
// Shared by the POS and the inventory (count) page.

export const DEFAULT_SCALE_PREFIX = '22'

export interface ScaleLabel {
  /** Product code (PLU), 1..99999. */
  code: number
  /** Weight in grams (ml / pieces for g / ml goods). */
  grams: number
}

export function ean13CheckDigit(first12: string): number {
  const sum = first12.split('').reduce((acc, d, i) => acc + Number(d) * (i % 2 === 0 ? 1 : 3), 0)
  return (10 - (sum % 10)) % 10
}

/** Normalises a stored prefix ('22' when unset / invalid). */
export function scalePrefixOf(raw: unknown): string {
  const v = raw === undefined || raw === null ? '' : String(raw).trim()
  return /^\d{2}$/.test(v) ? v : DEFAULT_SCALE_PREFIX
}

/** Parses a scanned value; null when it is not a scale label of this prefix. */
export function parseScaleBarcode(value: string, prefix: string = DEFAULT_SCALE_PREFIX): ScaleLabel | null {
  const p = scalePrefixOf(prefix)
  const v = (value ?? '').trim()
  if (!/^\d{13}$/.test(v) || !v.startsWith(p)) return null
  if (ean13CheckDigit(v.slice(0, 12)) !== Number(v[12])) return null
  const code = Number(v.slice(2, 7))
  const grams = Number(v.slice(7, 12))
  if (!code || !grams) return null
  return { code, grams }
}

/** sku "00123" / "123" -> 123; non-numeric / longer sku -> null. */
export function scaleCodeOf(sku: string | null | undefined): number | null {
  const s = (sku ?? '').trim()
  return /^\d{1,5}$/.test(s) && Number(s) > 0 ? Number(s) : null
}

/** Fallback PLU: last 5 digits of a barcode (letters ignored); null when none / zero. */
export function barcodeScaleCode(barcode: string | null | undefined): number | null {
  const digits = (barcode ?? '').replace(/\D/g, '')
  if (!digits) return null
  const n = Number(digits.slice(-5))
  return n > 0 ? n : null
}

export interface ScaleCandidate {
  /** Variant (product_sizes) sku. */
  sku?: string | null
  /** Product sku. */
  productSku?: string | null
  /** Variant barcode(s). */
  barcode?: string | null
  barcodes?: string[]
  /** Product barcode. */
  productBarcode?: string | null
  /** Used to prefer an in-stock candidate. */
  stock?: number
}

/**
 * The item a scale code belongs to: variant sku, then product sku, then the
 * barcode fallback (only among items without a numeric sku of their own, so a
 * barcode can never shadow another product's sku). In-stock items first.
 */
export function findByScaleCode<T extends ScaleCandidate>(items: T[], code: number): T | undefined {
  const pick = (list: T[]) => list.find(i => (i.stock ?? 0) > 0) ?? list[0]
  const byVariant = items.filter(i => scaleCodeOf(i.sku) === code)
  if (byVariant.length) return pick(byVariant)
  const byProduct = items.filter(i => scaleCodeOf(i.productSku) === code)
  if (byProduct.length) return pick(byProduct)
  const noSku = items.filter(i => scaleCodeOf(i.sku) === null && scaleCodeOf(i.productSku) === null)
  const byProductBarcode = noSku.filter(i => barcodeScaleCode(i.productBarcode) === code)
  if (byProductBarcode.length) return pick(byProductBarcode)
  const byBarcode = noSku.filter(i => [i.barcode, ...(i.barcodes ?? [])].some(b => barcodeScaleCode(b) === code))
  return byBarcode.length ? pick(byBarcode) : undefined
}

/** The PLU to program into the scale for an item (sku first, else the barcode fallback). */
export function scaleCodeHint(item: ScaleCandidate): number | null {
  return scaleCodeOf(item.sku) ?? scaleCodeOf(item.productSku)
    ?? barcodeScaleCode(item.productBarcode) ?? barcodeScaleCode(item.barcode)
    ?? (item.barcodes ?? []).map(barcodeScaleCode).find((n): n is number => n !== null) ?? null
}

/**
 * Quantity a label means for a unit: kg / l / m -> grams / 1000 (3 decimals),
 * g / ml -> the number as is, piece goods -> null (not weighed).
 */
export function scaleQtyFor(unit: string, grams: number): number | null {
  if (unit === 'g' || unit === 'ml') return grams
  if (unit === 'kg' || unit === 'l' || unit === 'm') return Math.round(grams) / 1000
  return null
}
