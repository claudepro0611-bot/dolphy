// Distributsiya module: shared types, loaders and helpers.
// Standalone section (migration 20261130000001_dist_standalone.sql): own catalog,
// warehouses, stock, clients, orders, client ledger, cash. Users (Jamoa) +
// dist_staff are the only entities shared with the rest of the app.

import type { SupabaseClient } from '@supabase/supabase-js'
import type { TranslationKey } from '@/lib/i18n/translations'

export type DistOrderStatus = 'new' | 'shipped' | 'delivered' | 'returned' | 'cancelled'
/** SD order statuses, in workflow order (Новый, Отгружен, Доставлен, Возврат, Отменён). */
export const DIST_STATUSES: DistOrderStatus[] = ['new', 'shipped', 'delivered', 'returned', 'cancelled']
/** Statuses that reserve stock (sale orders). */
export const RESERVING: DistOrderStatus[] = ['new', 'shipped']
/** SD status moves: what an order in a status can be switched to. */
export const STATUS_NEXT: Record<DistOrderStatus, DistOrderStatus[]> = {
  new: ['shipped', 'cancelled'],
  shipped: ['new', 'delivered', 'returned'],
  delivered: ['new'],
  returned: ['new'],
  cancelled: ['new'],
}
export type DistOrderType = 'sale' | 'shelf_return'

export const STATUS_LABEL: Record<DistOrderStatus, TranslationKey> = {
  new: 'dist.status.new',
  shipped: 'dist.status.shipped',
  delivered: 'dist.status.delivered',
  returned: 'dist.status.returned',
  cancelled: 'dist.status.cancelled',
}

/** SD chip colours (light-blue-darken-2, lime-darken-4, teal-lighten-1, red-darken-4, blue-grey-lighten-2), tonal like a Vuetify chip. */
export const STATUS_PILL: Record<DistOrderStatus, string> = {
  new: 'bg-[#0288D1]/12 text-[#0288D1] dark:bg-sky-400/15 dark:text-sky-300',
  shipped: 'bg-[#827717]/12 text-[#827717] dark:bg-lime-400/15 dark:text-lime-300',
  delivered: 'bg-[#26A69A]/12 text-[#26A69A] dark:bg-teal-400/15 dark:text-teal-300',
  returned: 'bg-[#B71C1C]/12 text-[#B71C1C] dark:bg-red-400/15 dark:text-red-300',
  cancelled: 'bg-[#90A4AE]/15 text-[#90A4AE] dark:bg-slate-400/15 dark:text-slate-300',
}
/** The status colour alone (menu items). */
export const STATUS_TEXT: Record<DistOrderStatus, string> = {
  new: 'text-[#0288D1] dark:text-sky-300',
  shipped: 'text-[#827717] dark:text-lime-300',
  delivered: 'text-[#26A69A] dark:text-teal-300',
  returned: 'text-[#B71C1C] dark:text-red-300',
  cancelled: 'text-[#90A4AE] dark:text-slate-300',
}

export const TYPE_LABEL: Record<DistOrderType, TranslationKey> = {
  sale: 'dist.type.sale',
  shelf_return: 'dist.type.shelfReturn',
}
/** Order type colours: the firm's navy for a sale (SD: teal-darken-4), SD deep-orange-accent-4 for a shelf return. */
export const TYPE_TEXT: Record<DistOrderType, string> = {
  sale: 'text-[#1B365D] dark:text-slate-200',
  shelf_return: 'text-[#DD2C00] dark:text-orange-400',
}

/** ISO weekday 1 = Monday ... 7 = Sunday. */
export const WEEKDAYS = [1, 2, 3, 4, 5, 6, 7] as const
export const WEEKDAY_SHORT: Record<number, TranslationKey> = {
  1: 'dist.days.mon', 2: 'dist.days.tue', 3: 'dist.days.wed', 4: 'dist.days.thu',
  5: 'dist.days.fri', 6: 'dist.days.sat', 7: 'dist.days.sun',
}

/** Today's ISO weekday in Tashkent. */
export function todayWeekday(): number {
  const d = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Tashkent' }))
  return d.getDay() === 0 ? 7 : d.getDay()
}

export interface DistStaff {
  userId: string
  fullName: string
  login: string
  phone: string
  role: string
  isAgent: boolean
  isExpeditor: boolean
  isSupervisor: boolean
  supervisorId: string | null
  agentType: 'agent' | 'van' | 'merchandiser'
  priceListIds: string[]
  code: string
  vehicle: string
  address: string
  status: string
}

export interface DistRef { id: string; name: string; isActive: boolean }

type Untyped = { from: (t: string) => any; rpc: (fn: string, args?: object) => any } // eslint-disable-line @typescript-eslint/no-explicit-any
export const db = (s: SupabaseClient) => s as unknown as Untyped

/** Company users with their distribution flags (users that are neither stay in the list for the settings page). */
export async function fetchStaff(s: SupabaseClient): Promise<DistStaff[]> {
  const [users, flags] = await Promise.all([
    db(s).from('users').select('id, full_name, login, phone, status, role').order('full_name'),
    db(s).from('dist_staff').select('user_id, is_agent, is_expeditor, is_supervisor, supervisor_id, agent_type, price_list_ids, code, vehicle, address'),
  ])
  type Flag = { user_id: string; is_agent: boolean; is_expeditor: boolean; is_supervisor: boolean | null; supervisor_id: string | null; agent_type: string | null; price_list_ids: string[] | null; code: string | null; vehicle: string | null; address: string | null }
  const byId = new Map<string, Flag>(((flags.data ?? []) as Flag[]).map(f => [f.user_id, f]))
  return ((users.data ?? []) as { id: string; full_name: string | null; login: string | null; phone: string | null; status: string; role: string }[]).map(u => {
    const f = byId.get(u.id)
    return {
      userId: u.id, fullName: u.full_name || u.login || '—', login: u.login ?? '', phone: u.phone ?? '', role: u.role, status: u.status,
      isAgent: !!f?.is_agent, isExpeditor: !!f?.is_expeditor, isSupervisor: !!f?.is_supervisor, supervisorId: f?.supervisor_id ?? null,
      agentType: (f?.agent_type as DistStaff['agentType']) ?? 'agent', priceListIds: f?.price_list_ids ?? [],
      code: f?.code ?? '', vehicle: f?.vehicle ?? '', address: f?.address ?? '',
    }
  })
}

export async function fetchRefs(s: SupabaseClient, table: 'dist_territories' | 'dist_reject_reasons' | 'dist_client_categories' | 'dist_extra_statuses' | 'dist_order_notes' | 'dist_product_groups'): Promise<DistRef[]> {
  const { data } = await db(s).from(table).select('id, name, is_active').order('name')
  return ((data ?? []) as { id: string; name: string; is_active: boolean }[]).map(r => ({ id: r.id, name: r.name, isActive: r.is_active }))
}

// ── Standalone data layer (migration 20261130000001_dist_standalone.sql) ─────────
// All writes go through dist_* RPCs; tables are read directly (RLS = own firm).

export type DistUnit = 'dona' | 'kg' | 'l' | 'm' | 'blok' | 'quti'
export const DIST_UNITS: DistUnit[] = ['dona', 'kg', 'l', 'm', 'blok', 'quti']

export interface DistProduct {
  id: string; groupId: string | null; code: string; name: string; barcode: string; unit: DistUnit
  packQty: number; weightKg: number; minStock: number; sort: number; isActive: boolean
}
export interface DistGroup { id: string; name: string; sort: number; isActive: boolean }
export interface DistWarehouse { id: string; name: string; kind: 'main' | 'van'; staffId: string | null; isActive: boolean }
export interface DistPriceType { id: string; name: string; kind: 'sale' | 'purchase'; isDefault: boolean; isActive: boolean }
export interface DistCashbox { id: string; name: string; kind: 'cash' | 'card' | 'bank'; isActive: boolean }
export interface DistSupplier { id: string; name: string; phone: string; inn: string; address: string; note: string; isActive: boolean }
export interface DistClient {
  id: string; number: number; name: string; legalName: string; inn: string; phone: string; phone2: string
  address: string; landmark: string; contactPerson: string
  territoryId: string | null; categoryId: string | null; agentId: string | null; expeditorId: string | null; priceTypeId: string | null
  creditLimit: number | null; paymentDays: number | null; visitDays: number[]; visitPeriodWeeks: number
  lat: number | null; lng: number | null; note: string; isActive: boolean; createdAt: string
}

/** Reads every row of a table in 1000-row pages (PostgREST cap). */
/** order: one column (an 'id' tie-break is added) or the full list of columns for tables without id. */
export async function fetchAll<R>(s: SupabaseClient, table: string, columns: string, order: string | string[] = 'id'): Promise<R[]> {
  const out: R[] = []
  const cols = Array.isArray(order) ? order : order === 'id' ? ['id'] : [order, 'id']
  for (let from = 0; ; from += 1000) {
    let q = db(s).from(table).select(columns)
    for (const c of cols) q = q.order(c)
    const { data, error } = await q.range(from, from + 999)
    if (error) throw error
    const rows = (data ?? []) as R[]
    out.push(...rows)
    if (rows.length < 1000) break
  }
  return out
}

const num = (v: unknown) => (v === null || v === undefined ? 0 : Number(v))
const numOrNull = (v: unknown) => (v === null || v === undefined || v === '' ? null : Number(v))

export async function fetchProducts(s: SupabaseClient): Promise<DistProduct[]> {
  type R = { id: string; group_id: string | null; code: string | null; name: string; barcode: string | null; unit: DistUnit; pack_qty: number; weight_kg: number; min_stock: number; sort: number; is_active: boolean }
  const rows = await fetchAll<R>(s, 'dist_products', 'id, group_id, code, name, barcode, unit, pack_qty, weight_kg, min_stock, sort, is_active', 'name')
  return rows.map(r => ({ id: r.id, groupId: r.group_id, code: r.code ?? '', name: r.name, barcode: r.barcode ?? '', unit: r.unit,
    packQty: num(r.pack_qty), weightKg: num(r.weight_kg), minStock: num(r.min_stock), sort: r.sort, isActive: r.is_active }))
}

export async function fetchGroups(s: SupabaseClient): Promise<DistGroup[]> {
  const { data } = await db(s).from('dist_product_groups').select('id, name, sort, is_active').order('sort').order('name')
  return ((data ?? []) as { id: string; name: string; sort: number; is_active: boolean }[]).map(r => ({ id: r.id, name: r.name, sort: r.sort, isActive: r.is_active }))
}

export async function fetchWarehouses(s: SupabaseClient): Promise<DistWarehouse[]> {
  const { data } = await db(s).from('dist_warehouses').select('id, name, kind, staff_id, is_active').order('name')
  return ((data ?? []) as { id: string; name: string; kind: 'main' | 'van'; staff_id: string | null; is_active: boolean }[])
    .map(r => ({ id: r.id, name: r.name, kind: r.kind, staffId: r.staff_id, isActive: r.is_active }))
}

export async function fetchPriceTypes(s: SupabaseClient): Promise<DistPriceType[]> {
  const { data } = await db(s).from('dist_price_types').select('id, name, kind, is_default, is_active').order('name')
  return ((data ?? []) as { id: string; name: string; kind: 'sale' | 'purchase'; is_default: boolean; is_active: boolean }[])
    .map(r => ({ id: r.id, name: r.name, kind: r.kind, isDefault: r.is_default, isActive: r.is_active }))
}

/** priceTypeId -> productId -> price */
export async function fetchPrices(s: SupabaseClient): Promise<Map<string, Map<string, number>>> {
  const rows = await fetchAll<{ price_type_id: string; product_id: string; price: number }>(s, 'dist_prices', 'price_type_id, product_id, price', ['price_type_id', 'product_id'])
  const out = new Map<string, Map<string, number>>()
  for (const r of rows) {
    if (!out.has(r.price_type_id)) out.set(r.price_type_id, new Map())
    out.get(r.price_type_id)!.set(r.product_id, Number(r.price))
  }
  return out
}

/** Price of a product for a price type, falling back to the default sale price type (same rule as dist_price_of). */
export function priceFor(prices: Map<string, Map<string, number>>, types: DistPriceType[], priceTypeId: string | null, productId: string): number | null {
  const own = priceTypeId ? prices.get(priceTypeId)?.get(productId) : undefined
  if (own !== undefined) return own
  const def = types.find(t => t.kind === 'sale' && t.isDefault)
  const v = def ? prices.get(def.id)?.get(productId) : undefined
  return v === undefined ? null : v
}

export async function fetchCashboxes(s: SupabaseClient): Promise<DistCashbox[]> {
  const { data } = await db(s).from('dist_cashboxes').select('id, name, kind, is_active').order('name')
  return ((data ?? []) as { id: string; name: string; kind: 'cash' | 'card' | 'bank'; is_active: boolean }[]).map(r => ({ id: r.id, name: r.name, kind: r.kind, isActive: r.is_active }))
}

export async function fetchSuppliers(s: SupabaseClient): Promise<DistSupplier[]> {
  const { data } = await db(s).from('dist_suppliers').select('id, name, phone, inn, address, note, is_active').order('name')
  return ((data ?? []) as { id: string; name: string; phone: string | null; inn: string | null; address: string | null; note: string | null; is_active: boolean }[])
    .map(r => ({ id: r.id, name: r.name, phone: r.phone ?? '', inn: r.inn ?? '', address: r.address ?? '', note: r.note ?? '', isActive: r.is_active }))
}

const CLIENT_COLS = 'id, number, name, legal_name, inn, phone, phone2, address, landmark, contact_person, territory_id, category_id, agent_id, expeditor_id, price_type_id, credit_limit, payment_days, visit_days, visit_period_weeks, lat, lng, note, is_active, created_at'
type ClientRow = {
  id: string; number: number; name: string; legal_name: string | null; inn: string | null; phone: string | null; phone2: string | null
  address: string | null; landmark: string | null; contact_person: string | null; territory_id: string | null; category_id: string | null
  agent_id: string | null; expeditor_id: string | null; price_type_id: string | null; credit_limit: number | null; payment_days: number | null
  visit_days: number[] | null; visit_period_weeks: number; lat: number | null; lng: number | null; note: string | null; is_active: boolean; created_at: string
}
export function mapClient(r: ClientRow): DistClient {
  return {
    id: r.id, number: r.number, name: r.name, legalName: r.legal_name ?? '', inn: r.inn ?? '', phone: r.phone ?? '', phone2: r.phone2 ?? '',
    address: r.address ?? '', landmark: r.landmark ?? '', contactPerson: r.contact_person ?? '',
    territoryId: r.territory_id, categoryId: r.category_id, agentId: r.agent_id, expeditorId: r.expeditor_id, priceTypeId: r.price_type_id,
    creditLimit: numOrNull(r.credit_limit), paymentDays: r.payment_days, visitDays: r.visit_days ?? [], visitPeriodWeeks: r.visit_period_weeks ?? 1,
    lat: numOrNull(r.lat), lng: numOrNull(r.lng), note: r.note ?? '', isActive: r.is_active, createdAt: r.created_at,
  }
}
export async function fetchClients(s: SupabaseClient): Promise<DistClient[]> {
  return (await fetchAll<ClientRow>(s, 'dist_clients', CLIENT_COLS, 'name')).map(mapClient)
}
export async function fetchClient(s: SupabaseClient, id: string): Promise<DistClient | null> {
  const { data } = await db(s).from('dist_clients').select(CLIENT_COLS).eq('id', id).maybeSingle()
  return data ? mapClient(data as ClientRow) : null
}

/** Client debt: + the client owes us, - advance. */
export async function fetchBalances(s: SupabaseClient): Promise<Map<string, number>> {
  const { data } = await db(s).rpc('dist_client_balances')
  return new Map(((data ?? []) as { client_id: string; balance: number }[]).map(r => [r.client_id, Number(r.balance)]))
}

export interface DistAvail { productId: string; qty: number; reserved: number; available: number; avgCost: number }
/** Stock of a warehouse with the reserve of NEW orders. */
export async function fetchAvail(s: SupabaseClient, warehouseId: string): Promise<Map<string, DistAvail>> {
  const { data } = await db(s).rpc('dist_avail', { p_warehouse: warehouseId })
  return new Map(((data ?? []) as { product_id: string; qty: number; reserved: number; available: number; avg_cost: number }[])
    .map(r => [r.product_id, { productId: r.product_id, qty: Number(r.qty), reserved: Number(r.reserved), available: Number(r.available), avgCost: Number(r.avg_cost) }]))
}

/** "1 234 567" (no currency sign); quantities keep up to 3 decimals. */
export function fmtNum(v: number | null | undefined, maxFrac = 0): string {
  if (v === null || v === undefined || Number.isNaN(v)) return '—'
  if (Math.abs(v) < 0.005) v = 0 // no "-0"
  return new Intl.NumberFormat('ru-RU', { maximumFractionDigits: maxFrac, minimumFractionDigits: 0 }).format(v).replace(/ /g, ' ')
}
export const fmtQty = (v: number | null | undefined) => fmtNum(v, 3)
export const fmtMoney = (v: number | null | undefined) => fmtNum(v, 2)

/** RPC error -> translation key. */
export function distErrorKey(message: string): TranslationKey {
  const m = message || ''
  if (m.includes('insufficient_stock')) return 'dist.err.stock'
  if (m.includes('credit_limit')) return 'dist.err.credit'
  if (m.includes('ship_date_required')) return 'dist.sd.err.shipDateRequired'
  if (m.includes('ship_date_before_order')) return 'dist.sd.err.shipDateBeforeOrder'
  if (m.includes('order_paid')) return 'dist.sd.err.orderPaid'
  if (m.includes('sale_has_returns')) return 'dist.sd.err.hasReturns'
  if (m.includes('return_over_sold')) return 'dist.sd.err.overSold'
  if (m.includes('wrong_status')) return 'dist.sd.err.wrongStatus'
  if (m.includes('order_locked')) return 'dist.err.locked'
  if (m.includes('expeditor_required')) return 'dist.err.expeditor'
  if (m.includes('duplicate_name')) return 'dist.err.duplicate'
  if (m.includes('forbidden')) return 'dist.err.forbidden'
  if (m.includes('customer_wrong_branch') || m.includes('wrong_branch')) return 'dist.err.branch'
  if (m.includes('price_below_shelf')) return 'dist.err.price'
  if (m.includes('period_locked') || m.includes('date_out_of_range') || m.includes('backdate')) return 'dist.err.date'
  if (m.includes('Amount exceeds') || m.includes('exceeds_balance') || m.includes('advance')) return 'dist.err.advance'
  if (m.includes('invalid_input')) return 'dist.err.invalid'
  return 'dist.err.generic'
}

export function tashkentToday(offsetDays = 0): string {
  const d = new Date(Date.now() + offsetDays * 86400000)
  return d.toLocaleDateString('en-CA', { timeZone: 'Asia/Tashkent' })
}

/** Stable colour per id (agents on the customers map). */
export function colorFor(id: string | null | undefined): string {
  if (!id) return '#9ca3af'
  const palette = ['#2563eb', '#16a34a', '#dc2626', '#9333ea', '#ea580c', '#0891b2', '#ca8a04', '#db2777', '#4f46e5', '#059669']
  let h = 0
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0
  return palette[h % palette.length]
}
