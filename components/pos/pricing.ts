// Client mirror of the pricing done by public.sell_cart (pass 1 + manual
// discount spread) and public.get_best_promotion_discount, so the POS screen
// shows exactly what the server will charge. Keep in sync with the live
// function bodies (pg_get_functiondef) when those change.
//
// Per line (one product_sizes row = one warehouse row):
//   list   = selling_price > 0 ? selling_price : products.price
//   price list (customer has an ACTIVE one) -> list = price_list_price(), final:
//            no promotion / VIP on top
//   gift   -> unit 0, gift_amount += list * qty
//   cashier-typed price (item.unit_price, migration 20261215000001) -> unit =
//            round(price, 2), final: no promotion / VIP / price list on top
//   else   -> d = max(best promotion for the row on the sale day, customer VIP %, 0)
//             unit = round(list * (1 - d/100), 2)
//   line total = round(price * qty, 0) — whole so'm (retail_line_total; 0.347 kg
//            x 12 345 = 4 284, not 4 283.72)
//   T = sum(round(unit * qty, 0))
// Manual discount M (0 <= M <= T, else 'discount_exceeds_total'):
//   every paid line except the "absorbing" one (non-gift, unit > 0, smallest
//   qty, ties -> later line) gets round(unit * (T-M)/T, 2); the absorbing line
//   gets max(0, min(unit, round(((T-M) - others) / qty, 2))), where others =
//   sum of the other lines' whole-so'm totals.
// The mobile app (dolphy-mobile) keeps a copy of this file — update both.

import { moneyDigits } from '@/lib/currency/base'
import type { Promotion } from '@/lib/types'

/** Postgres round(x, n) for positive/negative numerics, robust to float noise. */
export function roundTo(x: number, digits = 2): number {
  const f = 10 ** digits
  const scaled = Number((x * f).toPrecision(15))
  return (Math.sign(scaled) * Math.round(Math.abs(scaled))) / f
}
const money = (x: number) => roundTo(x, 5) // qty has 3 decimals, price 2

/** public.retail_line_total(): one line's money, whole so'm (cents for a dollar firm). */
export function lineTotalOf(price: number, qty: number): number {
  return roundTo(money(price * qty), moneyDigits())
}

export interface PromoRule {
  id: string
  name: string
  discountPercent: number
  scopeType: Promotion['scopeType']
  category: string | null
  startsOn: string | null
  endsOn: string | null
  isActive: boolean
  /** promotion_products.product_size_id for scope 'product'. */
  sizeIds: Set<string>
}

/** get_best_promotion_discount(): best active promotion covering the row on `day` (YYYY-MM-DD). */
export function bestPromotion(rules: PromoRule[], productSizeId: string, category: string, day: string): PromoRule | null {
  let best: PromoRule | null = null
  for (const r of rules) {
    if (!r.isActive) continue
    if (r.startsOn && r.startsOn > day) continue
    if (r.endsOn && r.endsOn < day) continue
    const covers = r.scopeType === 'store'
      || (r.scopeType === 'category' && r.category === category)
      || (r.scopeType === 'product' && r.sizeIds.has(productSizeId))
    if (covers && (!best || r.discountPercent > best.discountPercent)) best = r
  }
  return best
}

export interface PriceInput {
  productSizeId: string
  quantity: number
  isGift: boolean
  /** selling_price > 0 ? selling_price : products.price of THIS warehouse row. */
  retailPrice: number
  purchasePrice: number
  category: string
  /** price_list_price() for the customer's active list, or null. */
  priceListPrice: number | null
  /** Unit price typed by the cashier for this line (replaces every other price), or null. */
  customPrice?: number | null
}

export interface PricedLine extends PriceInput {
  listPrice: number
  effectiveDiscount: number
  /** 'promo' | 'vip' when a percent discount was applied. */
  discountSource: 'promo' | 'vip' | null
  promotion: PromoRule | null
  /** Price before the manual discount. */
  unitPrice: number
  /** Price actually charged (after the manual discount spread). */
  finalPrice: number
  lineTotal: number
}

export interface PricedCart {
  lines: PricedLine[]
  /** Paid total before the manual discount (gift limit is measured on this). */
  totalBeforeDiscount: number
  total: number
  giftAmount: number
  manualDiscount: number
  discountExceedsTotal: boolean
}

export function priceCart(
  inputs: PriceInput[],
  opts: { vipPercent: number; promotions: PromoRule[]; day: string; manualDiscount: number },
): PricedCart {
  const vip = Math.max(0, opts.vipPercent || 0)
  const M = roundTo(Math.max(0, opts.manualDiscount || 0), 2)
  let T = 0
  let gift = 0
  let absorbIdx: number | null = null
  let absorbQty: number | null = null

  const lines: PricedLine[] = inputs.map((it, idx) => {
    const listPrice = it.priceListPrice ?? it.retailPrice
    let effectiveDiscount = 0
    let unitPrice: number
    let discountSource: PricedLine['discountSource'] = null
    let promotion: PromoRule | null = null
    if (it.isGift) {
      effectiveDiscount = 100
      unitPrice = 0
      gift = money(gift + listPrice * it.quantity)
    } else if (it.customPrice != null && it.customPrice > 0) {
      unitPrice = roundTo(it.customPrice, 2)
      if (listPrice > 0 && unitPrice < listPrice) effectiveDiscount = roundTo((1 - unitPrice / listPrice) * 100, 2)
    } else if (it.priceListPrice !== null) {
      unitPrice = roundTo(listPrice, 2)
    } else {
      promotion = bestPromotion(opts.promotions, it.productSizeId, it.category, opts.day)
      const promo = promotion?.discountPercent ?? 0
      effectiveDiscount = Math.max(promo, vip, 0)
      if (effectiveDiscount > 0) discountSource = promo >= vip ? 'promo' : 'vip'
      if (discountSource !== 'promo') promotion = null
      unitPrice = roundTo(listPrice * (1 - effectiveDiscount / 100), 2)
    }
    T = money(T + lineTotalOf(unitPrice, it.quantity))
    if (!it.isGift && unitPrice > 0 && (absorbQty === null || it.quantity <= absorbQty)) {
      absorbIdx = idx
      absorbQty = it.quantity
    }
    return { ...it, listPrice, effectiveDiscount, discountSource, promotion, unitPrice, finalPrice: unitPrice, lineTotal: 0 }
  })

  const exceeds = M > T
  if (M > 0 && !exceeds && absorbIdx !== null && absorbQty !== null) {
    let others = 0
    lines.forEach((l, idx) => {
      if (!l.isGift && idx !== absorbIdx) others = money(others + lineTotalOf(roundTo(l.unitPrice * (T - M) / T, 2), l.quantity))
    })
    const a = lines[absorbIdx]
    const absorbPrice = Math.max(0, Math.min(a.unitPrice, roundTo(((T - M) - others) / absorbQty, 2)))
    lines.forEach((l, idx) => {
      if (l.isGift) l.finalPrice = 0
      else if (idx === absorbIdx) l.finalPrice = absorbPrice
      else l.finalPrice = roundTo(l.unitPrice * (T - M) / T, 2)
    })
  }
  let total = 0
  for (const l of lines) {
    if (l.isGift) l.finalPrice = 0
    l.lineTotal = lineTotalOf(l.finalPrice, l.quantity)
    total = money(total + l.lineTotal)
  }
  // transactions.total_amount / gift_amount are stored with 2 decimals.
  return { lines, totalBeforeDiscount: T, total: roundTo(total, 2), giftAmount: roundTo(gift, 2), manualDiscount: M, discountExceedsTotal: exceeds }
}

/** Gift limit check of sell_cart: gift <= round(T * max% / 100, 2). */
export function giftLimitFor(totalBeforeDiscount: number, maxPercent: number): number {
  return roundTo(totalBeforeDiscount * (maxPercent || 0) / 100, 2)
}

// Scale (weight) labels live in lib/scaleLabel.ts (shared with the inventory page).
export { DEFAULT_SCALE_PREFIX, ean13CheckDigit, parseScaleBarcode, scaleCodeOf } from '@/lib/scaleLabel'
