// Loaders of the catalog & stock pages. dist_prices / dist_stock have composite keys
// (no `id` column), so they are paged here by their own key columns instead of
// lib/distribution.fetchAll (which always adds `.order('id')`).

import type { SupabaseClient } from '@supabase/supabase-js'
import { db } from '@/lib/distribution'
import type { DocKind } from './shared'

async function pageAll<R>(s: SupabaseClient, table: string, columns: string, orders: string[], filter?: (q: any) => any): Promise<R[]> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const out: R[] = []
  for (let from = 0; ; from += 1000) {
    let q = db(s).from(table).select(columns)
    if (filter) q = filter(q)
    for (const o of orders) q = q.order(o)
    const { data, error } = await q.range(from, from + 999)
    if (error) throw error
    const rows = (data ?? []) as R[]
    out.push(...rows)
    if (rows.length < 1000) break
  }
  return out
}

/** priceTypeId -> productId -> price */
export async function loadPrices(s: SupabaseClient): Promise<Map<string, Map<string, number>>> {
  const rows = await pageAll<{ price_type_id: string; product_id: string; price: number }>(s, 'dist_prices', 'price_type_id, product_id, price', ['price_type_id', 'product_id'])
  const out = new Map<string, Map<string, number>>()
  for (const r of rows) {
    if (!out.has(r.price_type_id)) out.set(r.price_type_id, new Map())
    out.get(r.price_type_id)!.set(r.product_id, Number(r.price))
  }
  return out
}

export interface StockRow { warehouseId: string; productId: string; qty: number; avgCost: number }
export async function loadStock(s: SupabaseClient): Promise<StockRow[]> {
  const rows = await pageAll<{ warehouse_id: string; product_id: string; qty: number; avg_cost: number }>(s, 'dist_stock', 'warehouse_id, product_id, qty, avg_cost', ['warehouse_id', 'product_id'])
  return rows.map(r => ({ warehouseId: r.warehouse_id, productId: r.product_id, qty: Number(r.qty), avgCost: Number(r.avg_cost) }))
}

export interface StockDoc {
  id: string; number: number; kind: DocKind; docDate: string; warehouseId: string; toWarehouseId: string | null; supplierId: string | null
  total: number; note: string; status: 'posted' | 'cancelled'; createdBy: string | null; createdAt: string; cancelledBy: string | null; cancelledAt: string | null
}
type DocRow = {
  id: string; number: number; kind: DocKind; doc_date: string; warehouse_id: string; to_warehouse_id: string | null; supplier_id: string | null
  total: number; note: string | null; status: 'posted' | 'cancelled'; created_by: string | null; created_at: string; cancelled_by: string | null; cancelled_at: string | null
}
const DOC_COLS = 'id, number, kind, doc_date, warehouse_id, to_warehouse_id, supplier_id, total, note, status, created_by, created_at, cancelled_by, cancelled_at'
const mapDoc = (r: DocRow): StockDoc => ({
  id: r.id, number: r.number, kind: r.kind, docDate: r.doc_date, warehouseId: r.warehouse_id, toWarehouseId: r.to_warehouse_id, supplierId: r.supplier_id,
  total: Number(r.total), note: r.note ?? '', status: r.status, createdBy: r.created_by, createdAt: r.created_at, cancelledBy: r.cancelled_by, cancelledAt: r.cancelled_at,
})

export async function loadDocs(s: SupabaseClient, opts: { kind?: DocKind; from?: string; to?: string; supplierId?: string }): Promise<StockDoc[]> {
  const rows = await pageAll<DocRow>(s, 'dist_stock_docs', DOC_COLS, ['doc_date', 'number', 'id'], q => {
    let x = q
    if (opts.kind) x = x.eq('kind', opts.kind)
    if (opts.from) x = x.gte('doc_date', opts.from)
    if (opts.to) x = x.lte('doc_date', opts.to)
    if (opts.supplierId) x = x.eq('supplier_id', opts.supplierId)
    return x
  })
  return rows.map(mapDoc).reverse()
}

export async function loadDoc(s: SupabaseClient, id: string): Promise<{ doc: StockDoc; items: DocItem[] } | null> {
  const [{ data: d }, { data: it }] = await Promise.all([
    db(s).from('dist_stock_docs').select(DOC_COLS).eq('id', id).maybeSingle(),
    db(s).from('dist_stock_doc_items').select('id, product_id, qty, book_qty, price, amount').eq('doc_id', id).order('id'),
  ])
  if (!d) return null
  const items = ((it ?? []) as { id: string; product_id: string; qty: number; book_qty: number | null; price: number; amount: number }[])
    .map(r => ({ id: r.id, productId: r.product_id, qty: Number(r.qty), bookQty: r.book_qty === null ? null : Number(r.book_qty), price: Number(r.price), amount: Number(r.amount) }))
  return { doc: mapDoc(d as DocRow), items }
}
export interface DocItem { id: string; productId: string; qty: number; bookQty: number | null; price: number; amount: number }

export interface StockMove { id: number; warehouseId: string; moveDate: string; qty: number; cost: number; kind: string; docType: string; docId: string | null; docNumber: number | null; createdAt: string }
export async function loadMoves(s: SupabaseClient, productId: string, from: string, to: string, warehouseId?: string | null): Promise<StockMove[]> {
  const rows = await pageAll<{ id: number; warehouse_id: string; move_date: string; qty: number; cost: number; kind: string; doc_type: string; doc_id: string | null; doc_number: number | null; created_at: string }>(
    s, 'dist_stock_moves', 'id, warehouse_id, move_date, qty, cost, kind, doc_type, doc_id, doc_number, created_at', ['move_date', 'id'],
    q => {
      let x = q.eq('product_id', productId).gte('move_date', from).lte('move_date', to)
      if (warehouseId) x = x.eq('warehouse_id', warehouseId)
      return x
    })
  return rows.map(r => ({ id: r.id, warehouseId: r.warehouse_id, moveDate: r.move_date, qty: Number(r.qty), cost: Number(r.cost), kind: r.kind,
    docType: r.doc_type, docId: r.doc_id, docNumber: r.doc_number, createdAt: r.created_at }))
}

export interface SupplierBalance { supplierId: string; received: number; returned: number; paid: number; balance: number }
export async function loadSupplierBalances(s: SupabaseClient): Promise<Map<string, SupplierBalance>> {
  const { data, error } = await db(s).rpc('dist_supplier_balances')
  if (error) throw error
  return new Map(((data ?? []) as { supplier_id: string; received: number; returned: number; paid: number; balance: number }[]).map(r => [r.supplier_id, {
    supplierId: r.supplier_id, received: Number(r.received), returned: Number(r.returned), paid: Number(r.paid), balance: Number(r.balance),
  }]))
}

export interface SupplierPayment { id: string; cashboxId: string; date: string; amount: number; isRefund: boolean; note: string; createdBy: string | null; createdAt: string }
export async function loadSupplierPayments(s: SupabaseClient, supplierId: string): Promise<SupplierPayment[]> {
  const rows = await pageAll<{ id: string; cashbox_id: string; move_date: string; amount: number; category: string | null; note: string | null; created_by: string | null; created_at: string }>(
    s, 'dist_cash_moves', 'id, cashbox_id, move_date, amount, category, note, created_by, created_at', ['move_date', 'id'],
    q => q.eq('supplier_id', supplierId).eq('kind', 'supplier_payment').eq('is_cancelled', false))
  return rows.map(r => ({ id: r.id, cashboxId: r.cashbox_id, date: r.move_date, amount: Number(r.amount), isRefund: Number(r.amount) > 0,
    note: r.note ?? '', createdBy: r.created_by, createdAt: r.created_at }))
}
