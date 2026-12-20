// Barcode label layout, chosen by the shop in Sozlamalar › Yorliq.
// Stored in company_settings.settings.label (owner-writable jsonb).

import { getBaseCurrency } from '@/lib/currency/base'

export type LabelCurrency = 'UZS' | "so'm" | 'none'
export type LabelAlign = 'left' | 'center'

export interface LabelSettings {
  width: number        // mm
  height: number       // mm
  padding: number      // mm, inner margin
  offsetX: number      // mm, printer calibration (moves the content)
  offsetY: number      // mm
  align: LabelAlign
  showStore: boolean   // shop name as the first line
  showName: boolean
  showVariant: boolean
  showPrice: boolean
  showDigits: boolean  // numbers under the bars
  storeSize: number    // pt
  nameSize: number     // pt
  variantSize: number  // pt
  priceSize: number    // pt
  digitsSize: number   // pt
  barcodeHeight: number // mm
  nameUpper: boolean
  currency: LabelCurrency
}

export const DEFAULT_LABEL_SETTINGS: LabelSettings = {
  width: 50,
  height: 30,
  padding: 2,
  offsetX: 0,
  offsetY: 0,
  align: 'left',
  showStore: false,
  showName: true,
  showVariant: true,
  showPrice: true,
  showDigits: true,
  storeSize: 7,
  nameSize: 8.5,
  variantSize: 7,
  priceSize: 8.5,
  digitsSize: 7,
  barcodeHeight: 14,
  nameUpper: false,
  currency: "so'm",
}

export const LABEL_PRESETS: { w: number; h: number }[] = [
  { w: 30, h: 20 }, { w: 40, h: 25 }, { w: 40, h: 30 }, { w: 43, h: 25 },
  { w: 50, h: 30 }, { w: 58, h: 30 }, { w: 58, h: 40 }, { w: 60, h: 40 },
]

const num = (v: unknown, d: number, min: number, max: number) => {
  const n = typeof v === 'number' ? v : Number(v)
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d
}
const bool = (v: unknown, d: boolean) => (typeof v === 'boolean' ? v : d)

export function resolveLabelSettings(raw: unknown): LabelSettings {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const d = DEFAULT_LABEL_SETTINGS
  return {
    width: num(r.width, d.width, 15, 120),
    height: num(r.height, d.height, 10, 100),
    padding: num(r.padding, d.padding, 0, 8),
    offsetX: num(r.offsetX, d.offsetX, -10, 10),
    offsetY: num(r.offsetY, d.offsetY, -10, 10),
    align: r.align === 'center' ? 'center' : 'left',
    showStore: bool(r.showStore, d.showStore),
    showName: bool(r.showName, d.showName),
    showVariant: bool(r.showVariant, d.showVariant),
    showPrice: bool(r.showPrice, d.showPrice),
    showDigits: bool(r.showDigits, d.showDigits),
    storeSize: num(r.storeSize, d.storeSize, 4, 20),
    nameSize: num(r.nameSize, d.nameSize, 4, 20),
    variantSize: num(r.variantSize, d.variantSize, 4, 20),
    priceSize: num(r.priceSize, d.priceSize, 4, 24),
    digitsSize: num(r.digitsSize, d.digitsSize, 4, 16),
    barcodeHeight: num(r.barcodeHeight, d.barcodeHeight, 4, 80),
    nameUpper: bool(r.nameUpper, d.nameUpper),
    currency: r.currency === 'UZS' || r.currency === 'none' ? r.currency : "so'm",
  }
}

/** "650 000 UZS" — label price is always so'm, independent of the UI currency toggle. */
export function formatLabelPrice(price: number, currency: LabelCurrency): string {
  // A dollar firm's labels are in dollars, whatever so'm word is configured.
  if (getBaseCurrency() === 'USD') return currency === 'none' ? price.toFixed(2) : `$${price.toFixed(2)}`
  const n = Math.round(price).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ' ')
  return currency === 'none' ? n : `${n} ${currency}`
}
