// Customer orders of the production module (migration
// 20261110000021_production_orders.sql). Orders move neither stock nor money:
// the invoice is the sale (prod_create_sale with order_id / order_item_id).
// Reads go to the RLS-scoped tables / prod_order_lines_v; writes only through
// prod_save_order / prod_set_order_status. Every read degrades gracefully
// while the migration is not applied (probeOrders() = false -> the pages show
// the "available after update" note). No distribution (routes / drivers).

import type { createClient } from '@/lib/supabase/client'
import type { TranslationKey } from '@/lib/i18n/translations'
import { isMissingRpc } from '@/lib/production-accounting'
import { round3, type ProdRpcError } from '@/lib/production'

type Client = ReturnType<typeof createClient>

let probe: Promise<boolean> | null = null

/** Whether migration 20261110000021 is live (prod_sales_orders is readable). Cached; a failed probe is retried. */
export function probeOrders(supabase: Client): Promise<boolean> {
  if (!probe) {
    probe = Promise.resolve(supabase.from('prod_sales_orders').select('id').limit(1))
      .then(({ error }) => !error)
      .catch(() => false)
      .then(ok => {
        if (!ok) probe = null
        return ok
      })
  }
  return probe
}

/** prod_save_order accepts 1..500 lines. */
export const ORDER_MAX_LINES = 500
/** delivery_date <= order_date + 366 (CHECK in the migration). */
export const ORDER_MAX_DELIVERY_DAYS = 366

export const ORDER_STATUSES = ['draft', 'confirmed', 'partial', 'fulfilled', 'cancelled'] as const
export type OrderStatus = typeof ORDER_STATUSES[number]

export function toOrderStatus(v: unknown): OrderStatus {
  return (ORDER_STATUSES as readonly string[]).includes(String(v)) ? v as OrderStatus : 'draft'
}

export function orderStatusKey(s: string): TranslationKey {
  return `prodOrders.status.${toOrderStatus(s)}` as TranslationKey
}

/** Confirmed / partly delivered: still owed to the customer (demand, "Nakladnoy yaratish"). */
export const isOpenOrder = (s: string) => s === 'confirmed' || s === 'partial'

export interface OrderRow {
  id: string; number: number; order_date: string; delivery_date: string; customer_id: string; customer_name: string
  warehouse_id: string | null; price_list_id: string | null; vat_rate: number; subtotal: number; vat_amount: number; total: number
  note: string | null; status: string; created_by_name: string | null; created_at: string; updated_at: string
  confirmed_at: string | null; cancelled_at: string | null
}

export const ORDER_COLS = 'id, number, order_date, delivery_date, customer_id, customer_name, warehouse_id, price_list_id, vat_rate, subtotal, vat_amount, total, note, status, created_by_name, created_at, updated_at, confirmed_at, cancelled_at'

/** One row of prod_order_lines_v (numbers already converted). */
export interface OrderLine {
  orderId: string; orderNumber: number; orderDate: string; deliveryDate: string; orderStatus: string
  customerId: string; customerName: string; warehouseId: string | null
  orderItemId: string; sortOrder: number; itemId: string; itemName: string; unit: string; itemType: string
  qty: number; price: number; priceSource: string; discountPct: number; amount: number; vatAmount: number; total: number
  deliveredQty: number; remainingQty: number; overQty: number
}

export const ORDER_LINE_COLS = 'order_id, order_number, order_date, delivery_date, order_status, customer_id, customer_name, warehouse_id, order_item_id, sort_order, item_id, item_name, unit, item_type, qty, price, price_source, discount_pct, amount, vat_amount, total, delivered_qty, remaining_qty, over_qty'

const n = (v: unknown) => {
  const x = Number(v ?? 0)
  return Number.isFinite(x) ? x : 0
}
const s = (v: unknown) => (v === null || v === undefined ? '' : String(v))

export function mapOrderLine(r: Record<string, unknown>): OrderLine {
  return {
    orderId: s(r.order_id), orderNumber: n(r.order_number), orderDate: s(r.order_date).slice(0, 10), deliveryDate: s(r.delivery_date).slice(0, 10),
    orderStatus: s(r.order_status), customerId: s(r.customer_id), customerName: s(r.customer_name), warehouseId: r.warehouse_id ? s(r.warehouse_id) : null,
    orderItemId: s(r.order_item_id), sortOrder: n(r.sort_order), itemId: s(r.item_id), itemName: s(r.item_name), unit: s(r.unit) || 'pcs', itemType: s(r.item_type),
    qty: n(r.qty), price: n(r.price), priceSource: s(r.price_source), discountPct: n(r.discount_pct), amount: n(r.amount), vatAmount: n(r.vat_amount), total: n(r.total),
    deliveredQty: n(r.delivered_qty), remainingQty: n(r.remaining_qty), overQty: n(r.over_qty),
  }
}

/** Delivered share of an order (capped per line, 0..1; null without lines). */
export function deliveredShare(lines: Pick<OrderLine, 'qty' | 'deliveredQty'>[]): number | null {
  const ordered = lines.reduce((a, l) => a + l.qty, 0)
  if (ordered <= 0) return null
  return Math.min(1, lines.reduce((a, l) => a + Math.min(l.deliveredQty, l.qty), 0) / ordered)
}

/** Lines of THIS sale delivered beyond the ordered qty (prod_create_sale `order_over`; a warning only). */
export interface OrderOver { orderItemId: string; itemId: string; qty: number; deliveredQty: number; overQty: number }

export function parseOrderOver(v: unknown): OrderOver[] {
  if (!Array.isArray(v)) return []
  return v.filter(x => x && typeof x === 'object').map(x => {
    const o = x as Record<string, unknown>
    return { orderItemId: s(o.order_item_id), itemId: s(o.item_id), qty: n(o.qty), deliveredQty: n(o.delivered_qty), overQty: round3(n(o.over_qty)) }
  }).filter(o => o.overQty > 0)
}

/** Order-specific invalid_input DETAILs that the shared mapping leaves generic. */
export function orderErrorKey(err: ProdRpcError): TranslationKey | null {
  if (!err || typeof err === 'string') return null
  const msg = err.message ?? ''
  if (!msg.includes('invalid_input')) return null
  switch (err.details ?? '') {
    case 'status': return 'prodOrders.errors.status'
    case 'customer': return 'prodOrders.errors.customer'
    case 'item': return 'prodOrders.errors.item'
    case 'range': return 'prodOrders.errors.range'
    default: return null
  }
}

// ---------------------------------------------------------------------------
// Demand for production planning (prod_order_demand)

export interface DemandByDate { deliveryDate: string; qty: number; orders: number }

export interface DemandRow {
  itemId: string; itemName: string; unit: string; itemType: string
  overdueQty: number; demandQty: number; totalQty: number; freeStock: number; shortage: number
  byDate: DemandByDate[]
}

export type DemandOutcome = { status: 'ok'; rows: DemandRow[] } | { status: 'missing' } | { status: 'error'; error: ProdRpcError }

export async function fetchOrderDemand(supabase: Client, from: string, to: string): Promise<DemandOutcome> {
  const { data, error } = await supabase.rpc('prod_order_demand', { p_from: from, p_to: to })
  if (error) return isMissingRpc(error) ? { status: 'missing' } : { status: 'error', error }
  const items = (data as { items?: unknown } | null)?.items
  const rows = (Array.isArray(items) ? items : []) as Record<string, unknown>[]
  return {
    status: 'ok',
    rows: rows.filter(r => r.item_id).map(r => ({
      itemId: s(r.item_id), itemName: s(r.item_name), unit: s(r.unit) || 'pcs', itemType: s(r.item_type),
      overdueQty: n(r.overdue_qty), demandQty: n(r.demand_qty), totalQty: n(r.total_qty), freeStock: n(r.free_stock), shortage: n(r.shortage),
      byDate: (Array.isArray(r.by_date) ? r.by_date as Record<string, unknown>[] : []).map(d => ({
        deliveryDate: s(d.delivery_date).slice(0, 10), qty: n(d.qty), orders: n(d.orders),
      })),
    })),
  }
}
