// Shared helpers of the orders feature on the standalone schema
// (dist_orders / dist_order_items / dist_clients / dist_products).

import { formatQty } from '@/lib/qty'
import type { DistOrderStatus, DistOrderType, DistPriceType } from '@/lib/distribution'

/** Client card in the Distributsiya clients page. */
export const clientHref = (id: string) => `/distributsiya/mijozlar/${id}`
export const orderHref = (id: string) => `/distributsiya/buyurtmalar/${id}`

/** Embedded client of an order row (PostgREST: client:dist_clients(...)). */
export interface OrderClient {
  name: string; phone: string | null; address: string | null; legal_name: string | null; inn: string | null
  territory_id: string | null; category_id: string | null
}
export const CLIENT_EMBED = 'client:dist_clients(name, phone, address, legal_name, inn, territory_id, category_id)'

/** Embedded product of an order line. */
export interface LineProduct { name: string; code: string | null; unit: string; weight_kg: number; pack_qty: number; group_id: string | null }
export const PRODUCT_EMBED = 'product:dist_products(name, code, unit, weight_kg, pack_qty, group_id)'

/** Sale orders whose money can be collected (debt is posted at shipment). */
export const payable = (o: { order_type: DistOrderType; status: DistOrderStatus }) =>
  o.order_type === 'sale' && (o.status === 'shipped' || o.status === 'delivered')
/** total - paid_amount of a shipped / delivered sale, else 0. */
export const remainingOf = (o: { order_type: DistOrderType; status: DistOrderStatus; total: number; paid_amount: number }) =>
  (payable(o) ? Math.max(Math.round((Number(o.total) - Number(o.paid_amount)) * 100) / 100, 0) : 0)

/** Delivered quantity of a line in the order's status (fully returned = 0). */
export const deliveredOf = (status: DistOrderStatus, qty: number, ret: number) => (status === 'returned' || status === 'cancelled' ? 0 : qty - ret)

/** Name of the price type of an order; null = the default sale type. */
export function priceTypeName(types: DistPriceType[], id: string | null | undefined, fallback: string): string {
  if (id) return types.find(t => t.id === id)?.name ?? '—'
  return types.find(t => t.kind === 'sale' && t.isDefault)?.name ?? fallback
}

/**
 * "name: N short" lines out of an insufficient_stock DETAIL
 * ({name, available, need} or a list of them).
 */
export function shortageLines(details: string | null | undefined, tpl: string): string[] {
  try {
    const parsed = JSON.parse(details || '[]') as { name: string; available: number; need: number } | { name: string; available: number; need: number }[]
    const list = Array.isArray(parsed) ? parsed : [parsed]
    return list.filter(x => x && x.name).map(x => tpl.replace('{name}', x.name).replace('{count}', formatQty(Math.max(Number(x.need) - Number(x.available), 0))))
  } catch {
    return []
  }
}

export const TZ = 'Asia/Tashkent'
export const dmy = (ymd: string) => ymd.slice(0, 10).split('-').reverse().join('.')
export const dateOf = (iso: string) => new Date(iso).toLocaleDateString('ru-RU', { timeZone: TZ })
export const timeOf = (iso: string) => new Date(iso).toLocaleTimeString('ru-RU', { timeZone: TZ })
export const hmOf = (iso: string) => new Date(iso).toLocaleTimeString('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit' })
export const dateTimeOf = (iso: string) => `${dateOf(iso)}, ${timeOf(iso)}`

/** Line key: a product may be on an order twice, sold and as a free bonus. */
export const lineKey = (productId: string, bonus: boolean) => (bonus ? `${productId}:b` : productId)
/** Net unit price after a line discount (dist_save_order rounding); a bonus line is free. */
export const netPrice = (base: number, discountPct: number, bonus = false) =>
  (bonus ? 0 : Math.round(base * (100 - Math.min(Math.max(discountPct || 0, 0), 100))) / 100)
/** Normalise -0 / float dust to 0 before formatting money. */
export const zeroed = (v: number) => (Math.abs(v) < 0.005 ? 0 : v)
