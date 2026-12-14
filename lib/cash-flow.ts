// Cash flow report of the production module (prod_cash_flow, migration
// 20261110000021): all cash / bank accounts together per day / week / month.
// Transfers between own accounts are left out of in / out (transfers_net is
// reported so that closing = opening + net + transfers_net = the ledger).

import type { createClient } from '@/lib/supabase/client'
import { isMissingRpc } from '@/lib/production-accounting'
import type { ProdRpcError } from '@/lib/production'

type Client = ReturnType<typeof createClient>

export const CASH_FLOW_GROUPS = ['month', 'week', 'day'] as const
export type CashFlowGroup = typeof CASH_FLOW_GROUPS[number]
/** prod_cash_flow refuses more than 400 periods. */
export const CASH_FLOW_MAX_PERIODS = 400

export interface CashFlowCategory { categoryId: string | null; categoryName: string; amount: number }

export interface CashFlowSide {
  /** customer_payments (in) / supplier_payments (out). */
  payments: number
  /** supply_returns (in) / supply_issues (out). */
  supply: number
  cashOrders: CashFlowCategory[]
  other: number
}

export interface CashFlowPart {
  opening: number; totalIn: number; totalOut: number; net: number; transfersNet: number; closing: number
  inflows: CashFlowSide; outflows: CashFlowSide
}

export interface CashFlowPeriod extends CashFlowPart { periodStart: string; periodEnd: string }

export interface CashFlowResult extends CashFlowPart { from: string; to: string; group: CashFlowGroup; periods: CashFlowPeriod[] }

export type CashFlowOutcome = { status: 'ok'; data: CashFlowResult } | { status: 'missing' } | { status: 'error'; error: ProdRpcError }

const n = (v: unknown) => {
  const x = Number(v ?? 0)
  return Number.isFinite(x) ? x : 0
}
const s = (v: unknown) => (v === null || v === undefined ? '' : String(v))

function side(v: unknown, dir: 'in' | 'out'): CashFlowSide {
  const o = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>
  const cats = Array.isArray(o.cash_orders) ? o.cash_orders as Record<string, unknown>[] : []
  return {
    payments: n(dir === 'in' ? o.customer_payments : o.supplier_payments),
    supply: n(dir === 'in' ? o.supply_returns : o.supply_issues),
    cashOrders: cats.map(c => ({ categoryId: c.category_id ? s(c.category_id) : null, categoryName: s(c.category_name), amount: n(c.amount) })),
    other: n(o.other),
  }
}

function part(o: Record<string, unknown>): CashFlowPart {
  return {
    opening: n(o.opening), totalIn: n(o.total_in), totalOut: n(o.total_out), net: n(o.net),
    transfersNet: n(o.transfers_net), closing: n(o.closing),
    inflows: side(o.inflows, 'in'), outflows: side(o.outflows, 'out'),
  }
}

export async function fetchCashFlow(supabase: Client, from: string, to: string, group: CashFlowGroup): Promise<CashFlowOutcome> {
  const { data, error } = await supabase.rpc('prod_cash_flow', { p_from: from, p_to: to, p_group: group })
  if (error) return isMissingRpc(error) ? { status: 'missing' } : { status: 'error', error }
  const o = (data ?? {}) as Record<string, unknown>
  const periods = (Array.isArray(o.periods) ? o.periods : []) as Record<string, unknown>[]
  return {
    status: 'ok',
    data: {
      ...part(o),
      from: s(o.from).slice(0, 10), to: s(o.to).slice(0, 10),
      group: (CASH_FLOW_GROUPS as readonly string[]).includes(s(o.group)) ? s(o.group) as CashFlowGroup : group,
      periods: periods.map(p => ({ ...part(p), periodStart: s(p.period_start).slice(0, 10), periodEnd: s(p.period_end).slice(0, 10) })),
    },
  }
}

/** Number of day / week (Monday) / month buckets covering [from, to]. */
export function periodCount(from: string, to: string, group: CashFlowGroup): number {
  const a = new Date(`${from}T00:00:00Z`)
  const b = new Date(`${to}T00:00:00Z`)
  if (Number.isNaN(a.getTime()) || Number.isNaN(b.getTime()) || b < a) return 0
  if (group === 'month') return (b.getUTCFullYear() - a.getUTCFullYear()) * 12 + b.getUTCMonth() - a.getUTCMonth() + 1
  const days = Math.round((b.getTime() - a.getTime()) / 86_400_000)
  if (group === 'day') return days + 1
  const mondayOffset = (a.getUTCDay() + 6) % 7
  return Math.floor((days + mondayOffset) / 7) + 1
}

/**
 * Cash order categories of one side over every period (union, by total
 * desc). Key = category id, or '' for rows without a category.
 */
export function categoryUnion(result: CashFlowResult, dir: 'in' | 'out'): { key: string; name: string }[] {
  const pick = (p: CashFlowPart) => (dir === 'in' ? p.inflows : p.outflows).cashOrders
  const totals = new Map<string, { key: string; name: string; amount: number }>()
  for (const c of pick(result)) {
    const key = c.categoryId ?? ''
    totals.set(key, { key, name: c.categoryName, amount: c.amount })
  }
  for (const p of result.periods) for (const c of pick(p)) {
    const key = c.categoryId ?? ''
    if (!totals.has(key)) totals.set(key, { key, name: c.categoryName, amount: 0 })
  }
  return [...totals.values()].sort((a, b) => b.amount - a.amount || a.name.localeCompare(b.name)).map(({ key, name }) => ({ key, name }))
}

export function categoryAmount(p: CashFlowPart, dir: 'in' | 'out', key: string): number {
  const list = (dir === 'in' ? p.inflows : p.outflows).cashOrders
  return list.filter(c => (c.categoryId ?? '') === key).reduce((a, c) => a + c.amount, 0)
}
