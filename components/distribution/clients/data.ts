// Clients & field work (Distributsiya): loaders and pure helpers shared by
// the clients list / card, the day route and the visits list.

import type { SupabaseClient } from '@supabase/supabase-js'
import { db, type DistClient, type DistOrderStatus, type DistOrderType } from '@/lib/distribution'

export type VisitResult = 'order' | 'no_order' | 'closed'
export const VISIT_RESULTS: VisitResult[] = ['order', 'no_order', 'closed']
export const VISIT_TONE: Record<VisitResult, 'green' | 'amber' | 'red'> = { order: 'green', no_order: 'amber', closed: 'red' }

export interface DistVisit {
  id: string; clientId: string; agentId: string | null; date: string; result: VisitResult
  reasonId: string | null; orderId: string | null; note: string; lat: number | null; lng: number | null
  createdBy: string | null; createdAt: string
}
type VisitRow = {
  id: string; client_id: string; agent_id: string | null; visit_date: string; result: VisitResult; reason_id: string | null
  order_id: string | null; note: string | null; lat: number | null; lng: number | null; created_by: string | null; created_at: string
}
const VISIT_COLS = 'id, client_id, agent_id, visit_date, result, reason_id, order_id, note, lat, lng, created_by, created_at'
const mapVisit = (r: VisitRow): DistVisit => ({
  id: r.id, clientId: r.client_id, agentId: r.agent_id, date: r.visit_date, result: r.result, reasonId: r.reason_id, orderId: r.order_id,
  note: r.note ?? '', lat: r.lat === null ? null : Number(r.lat), lng: r.lng === null ? null : Number(r.lng), createdBy: r.created_by, createdAt: r.created_at,
})

/** Visits in a date range (optionally one client), paged past the 1000-row cap. */
export async function fetchVisits(s: SupabaseClient, opts: { from?: string; to?: string; clientId?: string }): Promise<DistVisit[]> {
  const out: DistVisit[] = []
  for (let from = 0; ; from += 1000) {
    let q = db(s).from('dist_visits').select(VISIT_COLS)
    if (opts.from) q = q.gte('visit_date', opts.from)
    if (opts.to) q = q.lte('visit_date', opts.to)
    if (opts.clientId) q = q.eq('client_id', opts.clientId)
    const { data, error } = await q.order('visit_date', { ascending: false }).order('created_at', { ascending: false }).range(from, from + 999)
    if (error) throw error
    const rows = (data ?? []) as VisitRow[]
    out.push(...rows.map(mapVisit))
    if (rows.length < 1000) break
  }
  return out
}

export interface ClientOrder {
  id: string; number: number; orderType: DistOrderType; status: DistOrderStatus; clientId: string; agentId: string | null
  orderDate: string; shipDate: string | null; total: number; paid: number
}
type OrderRow = { id: string; number: number; order_type: DistOrderType; status: DistOrderStatus; client_id: string; agent_id: string | null; order_date: string; ship_date: string | null; total: number; paid_amount: number }
const ORDER_COLS = 'id, number, order_type, status, client_id, agent_id, order_date, ship_date, total, paid_amount'
const mapOrder = (r: OrderRow): ClientOrder => ({
  id: r.id, number: r.number, orderType: r.order_type, status: r.status, clientId: r.client_id, agentId: r.agent_id,
  orderDate: r.order_date, shipDate: r.ship_date, total: Number(r.total), paid: Number(r.paid_amount),
})

export async function fetchClientOrders(s: SupabaseClient, clientId: string): Promise<ClientOrder[]> {
  const { data } = await db(s).from('dist_orders').select(ORDER_COLS).eq('client_id', clientId).order('order_date', { ascending: false }).order('number', { ascending: false }).limit(1000)
  return ((data ?? []) as OrderRow[]).map(mapOrder)
}
export async function fetchOrdersOn(s: SupabaseClient, date: string): Promise<ClientOrder[]> {
  const { data } = await db(s).from('dist_orders').select(ORDER_COLS).eq('order_date', date).neq('status', 'cancelled').limit(5000)
  return ((data ?? []) as OrderRow[]).map(mapOrder)
}
/** Order id -> number (for linked orders in the visits list). */
export async function fetchOrderNumbers(s: SupabaseClient, ids: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>()
  const uniq = [...new Set(ids)]
  for (let i = 0; i < uniq.length; i += 200) {
    const { data } = await db(s).from('dist_orders').select('id, number').in('id', uniq.slice(i, i + 200))
    for (const r of (data ?? []) as { id: string; number: number }[]) out.set(r.id, r.number)
  }
  return out
}

export type PaymentStatus = 'pending' | 'approved' | 'rejected' | 'cancelled'
export const PAYMENT_TONE: Record<PaymentStatus, 'amber' | 'green' | 'red' | 'gray'> = { pending: 'amber', approved: 'green', rejected: 'red', cancelled: 'gray' }
export interface ClientPayment {
  id: string; number: number; orderId: string | null; cashboxId: string | null; amount: number; method: 'cash' | 'card' | 'transfer'
  date: string; collectorId: string | null; status: PaymentStatus; note: string
}
export async function fetchClientPayments(s: SupabaseClient, clientId: string): Promise<ClientPayment[]> {
  const { data } = await db(s).from('dist_payments').select('id, number, order_id, cashbox_id, amount, method, pay_date, collector_id, status, note')
    .eq('client_id', clientId).order('pay_date', { ascending: false }).order('number', { ascending: false }).limit(1000)
  type R = { id: string; number: number; order_id: string | null; cashbox_id: string | null; amount: number; method: ClientPayment['method']; pay_date: string; collector_id: string | null; status: PaymentStatus; note: string | null }
  return ((data ?? []) as R[]).map(r => ({ id: r.id, number: r.number, orderId: r.order_id, cashboxId: r.cashbox_id, amount: Number(r.amount), method: r.method, date: r.pay_date, collectorId: r.collector_id, status: r.status, note: r.note ?? '' }))
}

export interface StatementRow {
  date: string; kind: 'opening' | 'shipment' | 'return' | 'payment' | 'reversal' | 'adjust'; amount: number; note: string | null
  order_id: string | null; order_number: number | null; order_type: DistOrderType | null; payment_id: string | null; payment_number: number | null; method: string | null
}
export interface Statement { opening: number; rows: StatementRow[]; closing: number }


// ── Dates ─────────────────────────────────────────────────────────────────────────
/** ISO weekday (1 = Mon ... 7 = Sun) of a YYYY-MM-DD date. */
export function weekdayOf(ymd: string): number {
  const d = new Date(`${ymd}T12:00:00Z`).getUTCDay()
  return d === 0 ? 7 : d
}
/** Days since the epoch of a YYYY-MM-DD date (UTC noon, DST-free). */
const dayNo = (ymd: string) => Math.floor(Date.parse(`${ymd}T12:00:00Z`) / 86400000)
/** Monday-based week number since the epoch (1970-01-01 was a Thursday -> +3). */
const weekNo = (ymd: string) => Math.floor((dayNo(ymd) + 3) / 7)
/** Tashkent calendar date of a timestamp. */
export const tashkentDate = (ts: string) => new Date(ts).toLocaleDateString('en-CA', { timeZone: 'Asia/Tashkent' })

/**
 * Route planning rule.
 * A client is planned on `date` when it is active, its visit_days contain the
 * ISO weekday of `date`, and — for visit_period_weeks = N > 1 — the Monday-based
 * week of `date` is a whole multiple of N weeks away from the week the client
 * was created in (created_at, Tashkent time). N = 1 means every week; N = 2
 * means the creation week, then every second week after it (and before it).
 */
export function isPlanned(c: DistClient, date: string): boolean {
  if (!c.isActive || !c.visitDays.includes(weekdayOf(date))) return false
  const n = Math.max(1, c.visitPeriodWeeks || 1)
  if (n === 1) return true
  const diff = weekNo(date) - weekNo(tashkentDate(c.createdAt))
  return ((diff % n) + n) % n === 0
}

// ── Geo ───────────────────────────────────────────────────────────────────────────
export function distanceKm(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const R = 6371, rad = Math.PI / 180
  const dLat = (b.lat - a.lat) * rad, dLng = (b.lng - a.lng) * rad
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2
  return 2 * R * Math.asin(Math.sqrt(h))
}

/** Greedy nearest-neighbour tour starting from the first located item; items without coordinates go last in their order. */
export function nearestOrder<T extends { lat: number | null; lng: number | null }>(items: T[]): T[] {
  const located = items.filter(i => i.lat !== null && i.lng !== null)
  const rest = items.filter(i => i.lat === null || i.lng === null)
  if (located.length === 0) return items
  const out: T[] = [located[0]]
  const left = located.slice(1)
  while (left.length) {
    const cur = out[out.length - 1] as T & { lat: number; lng: number }
    let best = 0, bestD = Infinity
    left.forEach((p, i) => { const d = distanceKm(cur, p as T & { lat: number; lng: number }); if (d < bestD) { bestD = d; best = i } })
    out.push(left.splice(best, 1)[0])
  }
  return [...out, ...rest]
}

/** Current position (rounded to 6 decimals) or null when unavailable / denied. */
export function getPosition(timeout = 10000): Promise<{ lat: number; lng: number } | null> {
  return new Promise(resolve => {
    if (typeof navigator === 'undefined' || !navigator.geolocation) { resolve(null); return }
    navigator.geolocation.getCurrentPosition(
      p => resolve({ lat: Number(p.coords.latitude.toFixed(6)), lng: Number(p.coords.longitude.toFixed(6)) }),
      () => resolve(null),
      { enableHighAccuracy: true, timeout, maximumAge: 60000 },
    )
  })
}

/** "1", "1 234,5", "-300" -> number; anything else -> null. */
export function toNumber(v: unknown): number | null {
  if (v === null || v === undefined) return null
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  const s = String(v).replace(/\s/g, '').replace(',', '.')
  if (s === '') return null
  const n = Number(s)
  return Number.isFinite(n) ? n : null
}
