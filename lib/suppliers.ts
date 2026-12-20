import type { createClient } from '@/lib/supabase/client'
import { getBaseCurrency, toBaseAmount } from '@/lib/currency/base'
import { fetchAllRows } from '@/lib/supabase/helpers'

type Supabase = ReturnType<typeof createClient>

export type SupplierPaymentMethod = 'cash' | 'card' | 'transfer'
export const SUPPLIER_PAYMENT_METHODS: SupplierPaymentMethod[] = ['cash', 'card', 'transfer']

export interface Supplier {
  id: string
  name: string
  phone: string
  companyName: string
  inn: string
  address: string
  note: string
  openingBalance: number
  isActive: boolean
  /** Purchase price list (Dilbah model, migration 20261124000003); null = none. */
  priceListId: string | null
  /** Supplier group / VAT payer (migration 20261124000005). */
  groupId: string | null
  vatPayer: boolean
}

export interface SupplierGroup { id: string; name: string; isActive: boolean }

/** Supplier groups; null when migration 20261124000005 is not applied. */
export async function fetchSupplierGroups(supabase: Supabase): Promise<SupplierGroup[] | null> {
  const { data, error } = await supabase.from('supplier_groups').select('id, name, is_active').order('name')
  if (error) return null
  return (data ?? []).map(g => ({ id: g.id, name: g.name, isActive: g.is_active }))
}

export interface SupplierWithBalance extends Supplier {
  purchases: number
  returned: number
  paid: number
  /** Sum of signed balance corrections (supplier_adjustments). */
  adjusted: number
  /** What we owe: opening + purchases − returned − paid + adjusted. Negative = prepaid. */
  balance: number
  entries: number
  lastPurchase: string | null
}

interface SupplierRow {
  id: string
  name: string
  phone: string | null
  company_name: string | null
  inn: string | null
  address: string | null
  note: string | null
  opening_balance: number | null
  is_active: boolean
  price_list_id?: string | null
  group_id?: string | null
  vat_payer?: boolean | null
}

/** Turn a supplier active / inactive. update_supplier rewrites the base fields,
 *  so they are sent as they are; price list, group and VAT keys are left out (kept). */
export async function setSupplierActive(supabase: Supabase, s: Supplier, isActive: boolean): Promise<string | null> {
  const { error } = await supabase.rpc('update_supplier', {
    p_id: s.id,
    p_data: {
      name: s.name, phone: s.phone, company_name: s.companyName, inn: s.inn, address: s.address, note: s.note,
      opening_balance: String(s.openingBalance), is_active: isActive,
    },
  })
  return error?.message ?? null
}

export function mapSupplier(r: SupplierRow): Supplier {
  return {
    id: r.id,
    name: r.name,
    phone: r.phone ?? '',
    companyName: r.company_name ?? '',
    inn: r.inn ?? '',
    address: r.address ?? '',
    note: r.note ?? '',
    openingBalance: Number(r.opening_balance ?? 0),
    isActive: r.is_active,
    priceListId: r.price_list_id ?? null,
    groupId: r.group_id ?? null,
    vatPayer: !!r.vat_payer,
  }
}

/** Product-level prices of a retail price list (product id -> price); empty when none / not available. */
export async function fetchListProductPrices(supabase: Supabase, priceListId: string): Promise<Map<string, number>> {
  const { data, error } = await fetchAllRows<{ product_id: string; price: number }>((from, to) => supabase
    .from('price_list_product_prices')
    .select('product_id, price')
    .eq('price_list_id', priceListId)
    .order('product_id').range(from, to))
  if (error) return new Map()
  return new Map(data.map(r => [r.product_id, Number(r.price)]))
}

/**
 * Product-level prices of a price list in so'm. A USD list is converted at the
 * latest USD rate on or before `onDate` (default today); with no rate the
 * prices cannot be used and `null` is returned so the caller does not take
 * dollar amounts as so'm.
 */
export async function fetchListProductPricesUzs(supabase: Supabase, priceListId: string, onDate?: string): Promise<Map<string, number> | null> {
  const { data: list } = await supabase.from('price_lists').select('currency').eq('id', priceListId).maybeSingle()
  const prices = await fetchListProductPrices(supabase, priceListId)
  const currency = ((list as { currency?: string | null } | null)?.currency ?? 'UZS').toUpperCase()
  const own = getBaseCurrency()
  if (currency === own) return prices
  let q = supabase.from('exchange_rates').select('rate').eq('currency', 'USD')
  if (onDate) q = q.lte('rate_date', onDate)
  const { data: rateRow } = await q.order('rate_date', { ascending: false }).limit(1).maybeSingle()
  const rate = Number((rateRow as { rate?: number } | null)?.rate)
  if (!(Number.isFinite(rate) && rate > 0)) return null
  return new Map([...prices].map(([k, v]) => [k, toBaseAmount(v, currency === 'USD' ? 'USD' : 'UZS', rate)]))
}

/** Purchase value of a kirim entry — same rule as the kirim report. */
export function entryAmount(e: { total_amount: number | null; quantity: number; purchase_price: number | null; unit_price?: number | null }): number {
  const total = Number(e.total_amount ?? 0)
  return total > 0 ? total : Number(e.quantity) * Number(e.purchase_price ?? e.unit_price ?? 0)
}

/** Value credited back by the supplier for a return. */
export function returnValue(items: { quantity: number; price: number }[]): number {
  return items.reduce((s, i) => s + Number(i.quantity) * Number(i.price), 0)
}

/** Query builder for a table not yet in database.types.ts (supplier_adjustments, migration 20261115000002). */
interface LooseQuery extends PromiseLike<{ data: unknown[] | null; error: unknown }> {
  select(cols: string): LooseQuery
  eq(col: string, value: string): LooseQuery
  in(col: string, values: string[]): LooseQuery
  order(col: string, opts?: { ascending: boolean }): LooseQuery
  range(from: number, to: number): LooseQuery
}
function looseFrom(supabase: Supabase, table: string): LooseQuery {
  return (supabase as unknown as { from: (t: string) => LooseQuery }).from(table)
}

export async function fetchSuppliers(supabase: Supabase): Promise<Supplier[]> {
  const res = await fetchAllRows((from, to) => supabase
    .from('suppliers')
    .select('id, name, phone, company_name, inn, address, note, opening_balance, is_active, price_list_id, group_id, vat_payer')
    .order('name').order('id').range(from, to))
  if (!res.error) return (res.data as SupplierRow[]).map(mapSupplier)
  const mid = await fetchAllRows((from, to) => supabase
    .from('suppliers')
    .select('id, name, phone, company_name, inn, address, note, opening_balance, is_active, price_list_id')
    .order('name').order('id').range(from, to))
  if (!mid.error) return (mid.data as SupplierRow[]).map(mapSupplier)
  // price_list_id arrives with migration 20261124000003.
  const { data } = await fetchAllRows((from, to) => supabase
    .from('suppliers')
    .select('id, name, phone, company_name, inn, address, note, opening_balance, is_active')
    .order('name').order('id').range(from, to))
  return (data as SupplierRow[]).map(mapSupplier)
}

interface BalanceRpcRow { supplier_id: string; purchases: number | string; purchase_count: number; last_purchase: string | null; paid: number | string; returned: number | string; adjusted?: number | string }

/**
 * Supplier list with balances. Totals come from the retail_supplier_balances
 * RPC (one aggregated row per supplier, migration 20261115000001); until that
 * migration is applied it falls back to downloading the rows and summing here.
 */
export async function fetchSuppliersWithBalance(supabase: Supabase): Promise<SupplierWithBalance[]> {
  const [suppliers, rpc] = await Promise.all([
    fetchSuppliers(supabase),
    // One row per supplier, still capped at 1000 by PostgREST: paged.
    fetchAllRows<BalanceRpcRow>((from, to) =>
      (supabase.rpc as unknown as (fn: string) => { order: (c: string) => { range: (f: number, t: number) => PromiseLike<{ data: BalanceRpcRow[] | null; error: unknown }> } })
        .call(supabase, 'retail_supplier_balances').order('supplier_id').range(from, to)),
  ])
  if (!rpc.error && rpc.data) {
    const byId = new Map(rpc.data.map(r => [r.supplier_id, r]))
    return suppliers.map(s => {
      const r = byId.get(s.id)
      const purchases = Number(r?.purchases ?? 0)
      const returned = Number(r?.returned ?? 0)
      const paid = Number(r?.paid ?? 0)
      const adjusted = Number(r?.adjusted ?? 0)
      return {
        ...s, purchases, returned, paid, adjusted,
        balance: s.openingBalance + purchases - returned - paid + adjusted,
        entries: Number(r?.purchase_count ?? 0),
        lastPurchase: r?.last_purchase ?? null,
      }
    })
  }
  return fetchSuppliersWithBalanceLegacy(supabase, suppliers)
}

async function fetchSuppliersWithBalanceLegacy(supabase: Supabase, suppliers: Supplier[]): Promise<SupplierWithBalance[]> {
  const [entriesRes, paymentsRes, returnsRes, adjustmentsRes] = await Promise.all([
    fetchAllRows<{ supplier_id: string; total_amount: number | null; quantity: number; purchase_price: number | null; date: string }>((from, to) =>
      supabase.from('stock_in_entries')
        .select('supplier_id, total_amount, quantity, purchase_price, date')
        .eq('entry_type', 'purchase')
        .not('supplier_id', 'is', null)
        .order('id').range(from, to) as unknown as PromiseLike<{ data: { supplier_id: string; total_amount: number | null; quantity: number; purchase_price: number | null; date: string }[] | null; error: unknown }>),
    fetchAllRows<{ supplier_id: string; amount: number }>((from, to) =>
      supabase.from('supplier_payments').select('supplier_id, amount').order('id').range(from, to)),
    fetchAllRows<{ supplier_id: string; supplier_return_items: { quantity: number; price: number }[] }>((from, to) =>
      supabase.from('supplier_returns').select('supplier_id, supplier_return_items(quantity, price)').order('id').range(from, to)),
    // Empty (error ignored) until migration 20261115000002 is applied.
    fetchAllRows<{ supplier_id: string; amount: number }>((from, to) =>
      looseFrom(supabase, 'supplier_adjustments')
        .select('supplier_id, amount').order('id').range(from, to) as unknown as PromiseLike<{ data: { supplier_id: string; amount: number }[] | null; error: unknown }>),
  ])

  const purchases = new Map<string, { sum: number; count: number; last: string | null }>()
  for (const e of entriesRes.data) {
    const p = purchases.get(e.supplier_id) ?? { sum: 0, count: 0, last: null }
    p.sum += entryAmount(e)
    p.count += 1
    if (!p.last || e.date > p.last) p.last = e.date
    purchases.set(e.supplier_id, p)
  }
  const paid = new Map<string, number>()
  for (const p of paymentsRes.data) paid.set(p.supplier_id, (paid.get(p.supplier_id) ?? 0) + Number(p.amount))

  const adjusted = new Map<string, number>()
  for (const a of adjustmentsRes.data) adjusted.set(a.supplier_id, (adjusted.get(a.supplier_id) ?? 0) + Number(a.amount))

  const returned = new Map<string, number>()
  for (const r of returnsRes.data) returned.set(r.supplier_id, (returned.get(r.supplier_id) ?? 0) + returnValue(r.supplier_return_items))

  return suppliers.map(s => {
    const pur = purchases.get(s.id)
    const pd = paid.get(s.id) ?? 0
    const ret = returned.get(s.id) ?? 0
    const sum = pur?.sum ?? 0
    const adj = adjusted.get(s.id) ?? 0
    return {
      ...s,
      purchases: sum,
      returned: ret,
      paid: pd,
      adjusted: adj,
      balance: s.openingBalance + sum - ret - pd + adj,
      entries: pur?.count ?? 0,
      lastPurchase: pur?.last ?? null,
    }
  })
}

/** Maps an RPC error from the supplier functions to a translation key. */
export function supplierErrorKey(message: string): 'common.forbidden' | 'common.dateOutOfRange' | 'suppliersPage.duplicateName' | 'suppliersPage.hasHistory' | 'suppliersPage.nameRequired' | 'suppliersPage.invalidAmount' | 'supplierAdjustment.noteRequired' | 'common.error' {
  if (message.includes('date_out_of_range')) return 'common.dateOutOfRange'
  if (message.includes('forbidden')) return 'common.forbidden'
  if (message.includes('suppliers_company_name_key') || message.includes('duplicate key')) return 'suppliersPage.duplicateName'
  if (message.includes('has history')) return 'suppliersPage.hasHistory'
  if (message.includes('name is required')) return 'suppliersPage.nameRequired'
  if (message.includes('Invalid amount')) return 'suppliersPage.invalidAmount'
  if (message.includes('adjustment_note_required')) return 'supplierAdjustment.noteRequired'
  return 'common.error'
}

export interface SupplierAdjustment {
  id: string
  supplierId: string
  /** + raises what we owe, − lowers it. */
  amount: number
  date: string
  note: string
  createdByName: string
  createdAt: string
}

interface AdjustmentRow { id: string; supplier_id: string; amount: number | string; date: string; note: string | null; created_by_name: string | null; created_at: string }

/** A supplier's balance corrections, newest first; [] while migration 20261115000002 is not applied. */
export async function fetchSupplierAdjustments(supabase: Supabase, supplierId: string): Promise<SupplierAdjustment[]> {
  const result = await fetchAllRows<AdjustmentRow>((from, to) => looseFrom(supabase, 'supplier_adjustments')
    .select('id, supplier_id, amount, date, note, created_by_name, created_at')
    .eq('supplier_id', supplierId).order('date', { ascending: false }).range(from, to) as unknown as PromiseLike<{ data: AdjustmentRow[] | null; error: unknown }> )
  if (result.error) return []
  return result.data.map(r => ({
    id: r.id,
    supplierId: r.supplier_id,
    amount: Number(r.amount),
    date: r.date,
    note: r.note ?? '',
    createdByName: r.created_by_name ?? '',
    createdAt: r.created_at,
  }))
}

/** Multi-supplier variant for combined reconciliation exports. */
export async function fetchSupplierAdjustmentsForIds(supabase: Supabase, supplierIds: string[]): Promise<SupplierAdjustment[]> {
  if (!supplierIds.length) return []
  const result = await fetchAllRows<AdjustmentRow>((from, to) => looseFrom(supabase, 'supplier_adjustments')
    .select('id, supplier_id, amount, date, note, created_by_name, created_at')
    .in('supplier_id', supplierIds).order('date').order('id').range(from, to) as unknown as PromiseLike<{ data: AdjustmentRow[] | null; error: unknown }> )
  if (result.error) return []
  return result.data.map(r => ({
    id: r.id,
    supplierId: r.supplier_id,
    amount: Number(r.amount),
    date: r.date,
    note: r.note ?? '',
    createdByName: r.created_by_name ?? '',
    createdAt: r.created_at,
  }))
}
