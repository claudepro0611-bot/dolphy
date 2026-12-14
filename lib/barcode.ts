// Client-generated retail barcodes: EAN-13 in the in-store range '200'
// (GS1 prefixes 200-299 are for internal use). Never '22...': that range is
// what scale labels use (POS parses 22 + PLU + weight), so a product barcode
// there would be misread as a weighed item. The server (stock_in) generates
// barcodes in the same '200' range.

export const INSTORE_PREFIX = '200'

/** EAN-13 check digit of 12 digits. */
export function ean13CheckDigit(base12: string): number {
  const sum = base12.split('').reduce((acc, d, i) => acc + Number(d) * (i % 2 === 0 ? 1 : 3), 0)
  return (10 - (sum % 10)) % 10
}

export function isValidEAN13(code: string): boolean {
  return /^\d{13}$/.test(code) && ean13CheckDigit(code.slice(0, 12)) === Number(code[12])
}

function withCheck(nineDigits: string): string {
  const base = `${INSTORE_PREFIX}${nineDigits}`
  return `${base}${ean13CheckDigit(base)}`
}

// FNV-1a 32-bit, folded to 9 decimal digits.
function hash9(s: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  // Second round mixes in more bits so 9 digits are well spread.
  let h2 = 0x01000193
  for (let i = s.length - 1; i >= 0; i--) {
    h2 ^= s.charCodeAt(i)
    h2 = Math.imul(h2, 0x811c9dc5) >>> 0
  }
  return String((h * 4096 + (h2 & 0xfff)) % 1_000_000_000).padStart(9, '0')
}

/**
 * Deterministic barcode of one variant (product + size + color): '200' +
 * 9 hash digits + check digit. Distinct variants (S/M/L, colors) get distinct
 * codes; a rare hash collision is caught by the caller's dupe check, which
 * then falls back to generateUniqueBarcode(). `companyPrefix` only salts the
 * hash (kept for the old call signature).
 */
export function generateEAN13(companyPrefix: string, productId: string, size: string, color = ''): string {
  return withCheck(hash9(`${companyPrefix}|${productId}|${size.trim()}|${color.trim()}`))
}

/** Random '200' barcode (time + random digits), for products and dupe fallbacks. */
export function generateUniqueBarcode(): string {
  const time = String(Date.now() % 1_000_000).padStart(6, '0')
  const rnd = String(Math.floor(Math.random() * 1000)).padStart(3, '0')
  return withCheck(`${time}${rnd}`)
}
