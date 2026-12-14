// Akt sverka of several retail customers in one Excel file (customers list,
// per-firm setting retail.customerAktBulk). Same row model as the customer
// card's statement (app/(dashboard)/customers/[id]/akt-sverka/page.tsx — keep
// the two in step): sale + "to'lov (sotuvda)" pair, debt payments, returns
// with "pul qaytarildi", other posted nasiya rows; cancelled nasiya rows left
// out. Every branch is included. Sales and returns are listed with their goods.

import type { createClient } from '@/lib/supabase/client'
import { fetchAllRows } from '@/lib/supabase/helpers'
import { localYmd } from '@/lib/utils/date'
import { formatDate } from '@/lib/utils/formatters'
import { PAY_METHOD_KEY, methodOf } from '@/lib/customer-payment'
import type { TranslationKey } from '@/lib/i18n/translations'

type Supabase = ReturnType<typeof createClient>
type T = (key: TranslationKey) => string
type Kind = 'sale' | 'salePay' | 'payment' | 'return' | 'refund' | 'nasiya'

interface Row {
  key: string; kind: Kind; number: string; at: string; seq: number
  debit: number; credit: number; note: string; saleId?: string; returnId?: string
}
interface SaleRow { id: string; customer_id: string | null; number: number | null; created_at: string; total_amount: number; status: string; payment_method: string | null }
interface NasiyaRow { id: string; customer_id: string | null; type: string; amount: number; status: string; created_at: string; note: string | null; payment_method: string | null; number: number | null; related_transaction_id: string | null; return_id: string | null }
interface ReturnRow { id: string; customer_id: string | null; number: number | null; created_at: string; reason: string | null; note: string | null; refund_method: string | null; transaction_id: string | null; return_items: { refund_amount: number }[]; transactions?: { customer_id: string | null } | null }
interface ItemLine { name: string; qty: number; price: number; sum: number }

const KIND_KEY: Record<Kind, TranslationKey> = {
  sale: 'customerAkt.typeSale', salePay: 'customerAkt.typeSalePayment', payment: 'customerAkt.typePayment',
  return: 'customerAkt.typeReturn', refund: 'customerAkt.typeRefund', nasiya: 'customerAkt.typeNasiya',
}
const EPS = 0.005
const dayOf = (iso: string) => localYmd(new Date(iso))
const r2 = (n: number) => Math.round(n * 100) / 100
const chunks = <X,>(a: X[], n = 150) => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, i * n + n))
const itemName = (name: string | null | undefined, size: string | null | undefined, color: string | null | undefined) =>
  [name ?? '', size && size !== '-' ? size : '', color ?? ''].filter(Boolean).join(' · ')

async function loadAll(supabase: Supabase, ids: string[]) {
  const sales: SaleRow[] = [], nasiya: NasiyaRow[] = [], returns: ReturnRow[] = []
  for (const part of chunks(ids)) {
    const [s, n, mr, pr] = await Promise.all([
      fetchAllRows<SaleRow>((from, to) => supabase.from('transactions')
        .select('id, customer_id, number, created_at, total_amount, status, payment_method')
        .in('customer_id', part).in('status', ['completed', 'cancelled']).order('id').range(from, to)),
      fetchAllRows<NasiyaRow>((from, to) => supabase.from('nasiya_transactions')
        .select('id, customer_id, type, amount, status, created_at, note, payment_method, number, related_transaction_id, return_id')
        .in('customer_id', part).order('id').range(from, to)),
      fetchAllRows((from, to) => supabase.from('returns')
        .select('id, customer_id, number, created_at, reason, note, refund_method, transaction_id, return_items(refund_amount)')
        .in('customer_id', part).order('id').range(from, to)),
      fetchAllRows((from, to) => supabase.from('returns')
        .select('id, customer_id, number, created_at, reason, note, refund_method, transaction_id, return_items(refund_amount), transactions!inner(customer_id)')
        .in('transactions.customer_id', part).order('id').range(from, to)),
    ])
    if (s.error || n.error || mr.error || pr.error) throw new Error('akt_load_failed')
    sales.push(...s.data); nasiya.push(...n.data)
    returns.push(...(mr.data as unknown as ReturnRow[]), ...(pr.data as unknown as ReturnRow[]))
  }
  return { sales, nasiya, returns }
}

function rowsFor(customerId: string, all: Awaited<ReturnType<typeof loadAll>>, t: T): Row[] {
  const methodText = (m: string | null) => { const pm = methodOf(m); return pm ? t(PAY_METHOD_KEY[pm]) : (m ?? '') }
  const returns = new Map<string, ReturnRow>()
  for (const r of all.returns) if ((r.customer_id ?? r.transactions?.customer_id) === customerId) returns.set(r.id, r)
  const returnedSales = new Set([...returns.values()].map(r => r.transaction_id).filter((x): x is string => !!x))
  const sales = all.sales.filter(s => s.customer_id === customerId && (s.status === 'completed' || returnedSales.has(s.id)))
  const saleIds = new Set(sales.map(s => s.id))
  const nasiya = all.nasiya.filter(n => n.customer_id === customerId && n.status !== 'cancelled')

  const givenBySale = new Map<string, number>()
  const creditByReturn = new Map<string, number>()
  for (const n of nasiya) {
    if (n.type === 'given' && n.related_transaction_id && saleIds.has(n.related_transaction_id)) givenBySale.set(n.related_transaction_id, (givenBySale.get(n.related_transaction_id) ?? 0) + Number(n.amount))
    else if (n.type === 'repaid' && n.return_id && returns.has(n.return_id)) creditByReturn.set(n.return_id, (creditByReturn.get(n.return_id) ?? 0) + Number(n.amount))
  }
  const list: Row[] = []
  for (const s of sales) {
    const total = Number(s.total_amount)
    const paid = total - (givenBySale.get(s.id) ?? 0)
    const num = s.number != null ? String(s.number) : s.id.slice(0, 8).toUpperCase()
    list.push({ key: `s:${s.id}`, kind: 'sale', number: num, at: s.created_at, seq: 0, debit: total, credit: 0, note: methodText(s.payment_method), saleId: s.id })
    if (Math.abs(paid) > EPS) list.push({
      key: `sp:${s.id}`, kind: paid > 0 ? 'salePay' : 'nasiya', number: num, at: s.created_at, seq: 1,
      debit: paid < 0 ? -paid : 0, credit: paid > 0 ? paid : 0, note: paid > 0 ? methodText(s.payment_method) : '',
    })
  }
  for (const r of returns.values()) {
    const total = r.return_items.reduce((sum, i) => sum + Number(i.refund_amount), 0)
    const refunded = total - (creditByReturn.get(r.id) ?? 0)
    const num = r.number != null ? String(r.number) : r.id.slice(0, 8).toUpperCase()
    list.push({ key: `r:${r.id}`, kind: 'return', number: num, at: r.created_at, seq: 2, debit: 0, credit: total, note: [r.reason, r.note].filter(Boolean).join(' · '), returnId: r.id })
    if (Math.abs(refunded) > EPS) list.push({
      key: `rf:${r.id}`, kind: refunded > 0 ? 'refund' : 'return', number: num, at: r.created_at, seq: 3,
      debit: refunded > 0 ? refunded : 0, credit: refunded < 0 ? -refunded : 0,
      note: refunded > 0 && r.refund_method && r.refund_method !== 'credit' ? methodText(r.refund_method) : '',
    })
  }
  for (const n of nasiya) {
    const amount = Number(n.amount)
    if (n.type === 'given') {
      if (n.related_transaction_id && saleIds.has(n.related_transaction_id)) continue
      list.push({ key: `n:${n.id}`, kind: 'nasiya', number: n.number != null ? String(n.number) : '', at: n.created_at, seq: 2, debit: amount, credit: 0, note: ['Nasiya', n.note].filter(Boolean).join(' · ') })
    } else if (n.type === 'repaid') {
      if (n.return_id && returns.has(n.return_id)) continue
      list.push({
        key: `n:${n.id}`, kind: n.return_id ? 'return' : 'payment', number: n.number != null ? String(n.number) : '', at: n.created_at, seq: 2,
        debit: 0, credit: amount, note: [n.return_id ? '' : methodText(n.payment_method), n.note].filter(Boolean).join(' · '),
      })
    }
  }
  return list.sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.seq - b.seq || a.key.localeCompare(b.key))
}

async function loadItems(supabase: Supabase, saleIds: string[], returnIds: string[]) {
  const sItems = new Map<string, ItemLine[]>()
  for (const ids of chunks(saleIds)) {
    const { data } = await supabase.from('transaction_items')
      .select('transaction_id, product_name, quantity, price, is_gift, product_sizes(size, color)').in('transaction_id', ids)
    for (const it of (data ?? []) as unknown as { transaction_id: string; product_name: string | null; quantity: number; price: number; is_gift: boolean | null; product_sizes: { size: string | null; color: string | null } | null }[]) {
      const qty = Number(it.quantity), price = it.is_gift ? 0 : Number(it.price)
      sItems.set(it.transaction_id, [...(sItems.get(it.transaction_id) ?? []), { name: itemName(it.product_name, it.product_sizes?.size, it.product_sizes?.color), qty, price, sum: r2(qty * price) }])
    }
  }
  const rItems = new Map<string, ItemLine[]>()
  for (const ids of chunks(returnIds)) {
    const { data } = await supabase.from('return_items')
      .select('return_id, quantity, refund_amount, transaction_items(product_name), product_sizes(size, color)').in('return_id', ids)
    for (const it of (data ?? []) as unknown as { return_id: string; quantity: number; refund_amount: number; transaction_items: { product_name: string | null } | null; product_sizes: { size: string | null; color: string | null } | null }[]) {
      const qty = Number(it.quantity), sum = Number(it.refund_amount)
      rItems.set(it.return_id, [...(rItems.get(it.return_id) ?? []), { name: itemName(it.transaction_items?.product_name, it.product_sizes?.size, it.product_sizes?.color), qty, price: qty ? r2(sum / qty) : sum, sum }])
    }
  }
  return { sItems, rItems }
}

/** Excel sheet name: max 31 chars, no []:*?/\, unique inside the book. */
export function sheetName(name: string, used: Set<string>): string {
  const base = (name.replace(/[[\]:*?/\\]/g, ' ').trim() || 'Varaq').slice(0, 31)
  let out = base
  for (let i = 2; used.has(out.toLowerCase()); i++) out = `${base.slice(0, 31 - String(i).length - 1)} ${i}`
  used.add(out.toLowerCase())
  return out
}

/**
 * One Excel book, one sheet per customer in the customer card's detailed
 * format: header, opening balance, every line (sales / returns with goods),
 * "Jami" with period debit, credit and closing balance.
 */
export async function exportCustomerStatements(supabase: Supabase, customers: { id: string; name: string }[], range: { from: string; to: string }, t: T) {
  const all = await loadAll(supabase, customers.map(c => c.id))
  const perCustomer = customers.map(c => ({ c, rows: rowsFor(c.id, all, t) }))
  const inRange = (r: Row) => { const d = dayOf(r.at); return d >= range.from && d <= range.to }
  const docs = perCustomer.flatMap(p => p.rows.filter(inRange))
  const { sItems, rItems } = await loadItems(supabase,
    [...new Set(docs.filter(r => r.kind === 'sale' && r.saleId).map(r => r.saleId!))],
    [...new Set(docs.filter(r => r.key.startsWith('r:') && r.returnId).map(r => r.returnId!))])

  const head = [t('customerAkt.dateTime'), t('customerAkt.type'), t('customerAkt.number'), t('customerAkt.item'), t('customerAkt.qty'), t('customerAkt.price'), t('customerAkt.debit'), t('customerAkt.credit'), t('customerAkt.runningBalance')]
  const XLSX = await import('xlsx')
  const wb = XLSX.utils.book_new()
  const used = new Set<string>()
  for (const { c, rows } of perCustomer) {
    let balance = rows.filter(r => dayOf(r.at) < range.from).reduce((b, r) => b + r.debit - r.credit, 0)
    const data: (string | number)[][] = [head, ['', t('customerAkt.openingBalance'), '', '', '', '', '', '', r2(balance)]]
    let debit = 0, credit = 0
    for (const r of rows.filter(inRange)) {
      balance += r.debit - r.credit
      debit += r.debit; credit += r.credit
      const items = r.kind === 'sale' && r.saleId ? sItems.get(r.saleId) : r.key.startsWith('r:') && r.returnId ? rItems.get(r.returnId) : undefined
      const base = [formatDate(dayOf(r.at)), t(KIND_KEY[r.kind]), r.number ? `#${r.number}` : '']
      if (items && items.length) {
        const isDebit = r.debit > 0
        const lines = items.map(it => [...base, it.name, it.qty, r2(it.price), isDebit ? it.sum : '', isDebit ? '' : it.sum, ''] as (string | number)[])
        const diff = r2((r.debit || r.credit) - items.reduce((s, it) => s + it.sum, 0))
        if (Math.abs(diff) > EPS) lines.push([...base, t('customerAkt.discountLine'), '', '', isDebit ? diff : '', isDebit ? '' : diff, ''])
        lines[lines.length - 1][8] = r2(balance)
        data.push(...lines)
      } else {
        data.push([...base, r.note || '—', 1, r2(r.debit || r.credit), r.debit ? r2(r.debit) : '', r.credit ? r2(r.credit) : '', r2(balance)])
      }
    }
    data.push([t('customerAkt.total'), '', '', '', '', '', r2(debit), r2(credit), r2(balance)])
    const ws = XLSX.utils.aoa_to_sheet(data)
    ws['!cols'] = [{ wch: 14 }, { wch: 20 }, { wch: 10 }, { wch: 36 }, { wch: 10 }, { wch: 14 }, { wch: 16 }, { wch: 16 }, { wch: 16 }]
    XLSX.utils.book_append_sheet(wb, ws, sheetName(c.name, used))
  }
  XLSX.writeFile(wb, `mijozlar_akt_sverka_${range.from}_${range.to}.xlsx`)
}
