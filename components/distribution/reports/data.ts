// Report loaders shared by the home page, hisobotlar and rejalar.

import type { SupabaseClient } from '@supabase/supabase-js'
import { db } from '@/lib/distribution'

const num = (v: unknown) => (v === null || v === undefined || v === '' ? 0 : Number(v))

/** One dist_sales_report row (posted = shipped / delivered orders, by ship date). */
export interface SalesRow {
  day: string; orderType: 'sale' | 'shelf_return'; agentId: string | null; expeditorId: string | null; clientId: string; productId: string
  orders: number; qty: number; amount: number; cost: number
}

export async function loadSales(s: SupabaseClient, from: string, to: string): Promise<SalesRow[]> {
  const { data, error } = await db(s).rpc('dist_sales_report', { p_from: from, p_to: to })
  if (error) throw error
  type R = { day: string; order_type: 'sale' | 'shelf_return'; agent_id: string | null; expeditor_id: string | null; client_id: string; product_id: string; orders: number; qty: number; amount: number; cost: number }
  return ((data ?? []) as R[]).map(r => ({
    day: r.day, orderType: r.order_type, agentId: r.agent_id, expeditorId: r.expeditor_id, clientId: r.client_id, productId: r.product_id,
    orders: num(r.orders), qty: num(r.qty), amount: num(r.amount), cost: num(r.cost),
  }))
}

/** Posted orders of a period (order counts per agent / expeditor / client / day: the RPC rows are per product). */
export interface PostedOrder { id: string; orderType: 'sale' | 'shelf_return'; agentId: string | null; expeditorId: string | null; clientId: string; shipDate: string }
export async function loadPostedOrders(s: SupabaseClient, from: string, to: string): Promise<PostedOrder[]> {
  const out: PostedOrder[] = []
  for (let i = 0; ; i += 1000) {
    const { data, error } = await db(s).from('dist_orders').select('id, order_type, agent_id, expeditor_id, client_id, ship_date')
      .in('status', ['shipped', 'delivered']).gte('ship_date', from).lte('ship_date', to).order('id').range(i, i + 999)
    if (error) throw error
    const rows = (data ?? []) as { id: string; order_type: 'sale' | 'shelf_return'; agent_id: string | null; expeditor_id: string | null; client_id: string; ship_date: string }[]
    out.push(...rows.map(r => ({ id: r.id, orderType: r.order_type, agentId: r.agent_id, expeditorId: r.expeditor_id, clientId: r.client_id, shipDate: r.ship_date })))
    if (rows.length < 1000) break
  }
  return out
}

export interface Plan { amount: number; akb: number }
/** dist_plans of a month (month = 'YYYY-MM-01'). */
export async function loadPlans(s: SupabaseClient, month: string): Promise<Map<string, Plan>> {
  const { data } = await db(s).from('dist_plans').select('agent_id, amount_target, akb_target').eq('month', month)
  return new Map(((data ?? []) as { agent_id: string; amount_target: number; akb_target: number }[]).map(r => [r.agent_id, { amount: num(r.amount_target), akb: num(r.akb_target) }]))
}

/** Fact per agent: sales (sale orders), returns, AKB (clients with a sale). */
export interface AgentFact { sales: number; returns: number; akb: number }
export function factByAgent(rows: SalesRow[]): Map<string, AgentFact> {
  const acc = new Map<string, { sales: number; returns: number; clients: Set<string> }>()
  for (const r of rows) {
    const k = r.agentId ?? ''
    if (!acc.has(k)) acc.set(k, { sales: 0, returns: 0, clients: new Set() })
    const a = acc.get(k)!
    if (r.orderType === 'sale') { a.sales += r.amount; a.clients.add(r.clientId) } else a.returns += r.amount
  }
  return new Map([...acc.entries()].map(([k, a]) => [k, { sales: a.sales, returns: a.returns, akb: a.clients.size }]))
}
