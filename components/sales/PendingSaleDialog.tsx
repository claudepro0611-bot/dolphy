'use client'

// A sale waiting for the owner / admin (module "Sotuvni tasdiqlash"), opened
// from its row in Sotuvlar. Everything can be corrected before it is saved:
// lines, quantities, prices, customer, discount, supplier and payment type.
// Not in stock, cash or reports until saved.

import { useEffect, useState } from 'react'
import { Trash2 } from 'lucide-react'
import type { SupabaseClient } from '@supabase/supabase-js'
import { toast } from '@/lib/toast'
import { createClient } from '@/lib/supabase/client'
import { fetchAllRows } from '@/lib/supabase/helpers'
import { untypedRpc } from '@/lib/approvals'
import { useCurrency } from '@/lib/currency/CurrencyContext'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { useSession } from '@/lib/session/SessionContext'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { SearchSelect } from '@/components/ui/SearchSelect'
import { SupplierLines, supplierFields, supplierMissing, useSaleSuppliers, type LineSuppliers } from '@/components/sales/SupplierLines'

interface Line { i: number; name: string; size: string | null; color: string | null; unit: string | null; qty: number; price: number; is_gift: boolean }
interface RequestItem { product_size_id: string; discount_pct?: number; supplier_id?: string; supplier_price?: number }
export interface SaleRequest {
  id: string; status: 'pending' | 'approved' | 'rejected'; lines: Line[]; total: number; discount: number
  payment_method: string | null; customer_name: string | null; seller_name: string | null; requested_name: string | null
  created_at: string; decided_name: string | null; reason: string | null; branch_id?: string | null
  data?: { customer_id?: string | null; items?: RequestItem[] }
}

interface EditLine { key: string; sizeId: string; name: string; sub: string; unit: string; qty: string; price: string; gift: boolean; discountPct: number }
type PayType = 'cash' | 'card' | 'debt' | 'mixed'
interface Variant { id: string; label: string; stock: number }
interface Found { productId: string; sizeId: string; name: string; sub: string; unit: string; price: number; stock: number }

const DICT = {
  uz: { variant: 'O\'lcham / rang', title: 'Sotuvni tasdiqlash', seller: 'Sotuvchi', customer: 'Mijoz', walkIn: 'Mehmon', qty: 'Miqdor', price: 'Narx', add: "Mahsulot qo'shish: nomini yozing", discount: 'Chegirma', total: 'Jami', payment: "To'lov turi", cash: 'Naqd', card: 'Karta', debt: 'Nasiya', mixed: 'Aralash', rest: 'Qoldi', save: 'Saqlash', reject: 'Rad etish', reason: 'Rad etish sababi', confirmReject: 'Rad etishni tasdiqlash', cancel: 'Bekor qilish', done: 'Sotuv saqlandi', rejectedDone: 'Sotuv rad etildi', gift: "Sovg'a", remove: "O'chirish", empty: 'Mahsulot qolmadi', bad: "Miqdor va narxni to'g'ri kiriting", needCustomer: 'Nasiya uchun mijoz tanlang', split: "To'lov summasi jamiga teng emas" },
  ru: { variant: 'Размер / цвет', title: 'Подтверждение продажи', seller: 'Продавец', customer: 'Клиент', walkIn: 'Гость', qty: 'Кол-во', price: 'Цена', add: 'Добавить товар: введите название', discount: 'Скидка', total: 'Итого', payment: 'Тип оплаты', cash: 'Наличные', card: 'Карта', debt: 'В долг', mixed: 'Смешанная', rest: 'Остаток', save: 'Сохранить', reject: 'Отклонить', reason: 'Причина отклонения', confirmReject: 'Подтвердить отклонение', cancel: 'Отмена', done: 'Продажа сохранена', rejectedDone: 'Продажа отклонена', gift: 'Подарок', remove: 'Удалить', empty: 'Нет товаров', bad: 'Укажите количество и цену', needCustomer: 'Выберите клиента для долга', split: 'Сумма оплаты не равна итогу' },
  en: { variant: 'Size / colour', title: 'Sale approval', seller: 'Seller', customer: 'Customer', walkIn: 'Walk-in', qty: 'Qty', price: 'Price', add: 'Add a product: type its name', discount: 'Discount', total: 'Total', payment: 'Payment', cash: 'Cash', card: 'Card', debt: 'Credit', mixed: 'Mixed', rest: 'Left', save: 'Save', reject: 'Reject', reason: 'Reason', confirmReject: 'Confirm rejection', cancel: 'Cancel', done: 'Sale saved', rejectedDone: 'Sale rejected', gift: 'Gift', remove: 'Remove', empty: 'No products', bad: 'Enter a valid quantity and price', needCustomer: 'Choose a customer for credit', split: 'Payments do not add up to the total' },
}

const num = (s: string) => Number(s) || 0
const clean = (s: string) => s.replace(',', '.').replace(/[^\d.]/g, '')
const r2 = (n: number) => Math.round(n * 100) / 100
const inputCls = 'rounded-lg border border-gray-200 bg-white px-2 py-1.5 text-right text-sm tabular-nums outline-none focus:border-gray-400 dark:border-gray-700 dark:bg-gray-900 dark:focus:border-gray-500'

function errorText(message: string): string {
  if (/already_decided/.test(message)) return "Bu sotuv bo'yicha qaror allaqachon qabul qilingan"
  if (/Insufficient stock|insufficient_stock/.test(message)) return 'Omborda qoldiq yetarli emas'
  if (/price_required/.test(message)) return 'Narx kiritilmagan'
  if (/period_locked/.test(message)) return 'Davr yopilgan'
  return message
}

const startType = (method: string | null): PayType =>
  method === 'Nasiya' ? 'debt' : method === 'Aralash' ? 'mixed' : method === 'Naqd' || !method ? 'cash' : 'card'

export function PendingSaleDialog({ request, onClose, onDone }: { request: SaleRequest | null; onClose: () => void; onDone: () => void }) {
  if (!request) return null
  // Keyed: the fields start fresh for every request.
  return <Editor key={request.id} request={request} onClose={onClose} onDone={onDone} />
}

function Editor({ request: r, onClose, onDone }: { request: SaleRequest; onClose: () => void; onDone: () => void }) {
  const { language } = useLanguage()
  const tx = DICT[language] ?? DICT.uz
  const { formatPrice } = useCurrency()
  const role = useSession().profile?.role
  const canDecide = role === 'owner' || role === 'admin'
  const suppliers = useSaleSuppliers()

  const [lines, setLines] = useState<EditLine[]>(() => r.lines.map(l => ({
    key: String(l.i), sizeId: r.data?.items?.[l.i]?.product_size_id ?? '', name: l.name,
    sub: [l.color, l.size === '-' ? '' : l.size].filter(Boolean).join(' · '), unit: l.unit ?? '',
    qty: String(l.qty), price: String(l.price), gift: l.is_gift, discountPct: Number(r.data?.items?.[l.i]?.discount_pct ?? 0),
  })))
  const [lineSuppliers, setLineSuppliers] = useState<LineSuppliers>(() => Object.fromEntries(
    r.lines.flatMap(l => {
      const it = r.data?.items?.[l.i]
      return it?.supplier_id ? [[String(l.i), { id: it.supplier_id, price: String(it.supplier_price ?? '') }]] : []
    })))
  const [customers, setCustomers] = useState<{ id: string; full_name: string; phone: string | null }[]>([])
  const [customerId, setCustomerId] = useState(r.data?.customer_id ?? '')
  const [discount, setDiscount] = useState(Number(r.discount) > 0 ? String(r.discount) : '')
  const [type, setType] = useState<PayType>(() => startType(r.payment_method))
  const [split, setSplit] = useState({ cash: '', card: '', debt: '' })
  const [query, setQuery] = useState('')
  // Product of every line (by line key) and the variants (colour / size) of each product in this branch.
  const [prodOf, setProdOf] = useState<Record<string, string>>({})
  const [variants, setVariants] = useState<Record<string, Variant[]>>({})
  const [found, setFound] = useState<Found[]>([])
  const [reason, setReason] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let alive = true
    void (async () => {
      const supabase = createClient()
      const res = await fetchAllRows<{ id: string; full_name: string; phone: string | null }>((from, to) =>
        supabase.from('customers').select('id, full_name, phone').order('full_name').order('id').range(from, to))
      if (alive) setCustomers(res.data)
    })()
    return () => { alive = false }
  }, [])

  // Variants of the products on the sale, so the approver can switch colour / size.
  const sizeKey = lines.map(l => `${l.key}:${l.sizeId}`).join('|')
  useEffect(() => {
    let alive = true
    void (async () => {
      const ids = [...new Set(lines.map(l => l.sizeId).filter(Boolean))]
      if (ids.length === 0) return
      const supabase = createClient() as unknown as SupabaseClient
      const { data: cur } = await supabase.from('product_sizes').select('id, product_id').in('id', ids)
      const pid = new Map(((cur ?? []) as { id: string; product_id: string }[]).map(x => [x.id, x.product_id]))
      const map: Record<string, string> = {}
      for (const l of lines) { const p = pid.get(l.sizeId); if (p) map[l.key] = p }
      const products = [...new Set(Object.values(map))]
      let q = supabase.from('product_sizes').select('id, product_id, size, color, stock').in('product_id', products).limit(500)
      if (r.branch_id) q = q.eq('branch_id', r.branch_id)
      const { data } = await q
      if (!alive) return
      const by: Record<string, Variant[]> = {}
      for (const v of (data ?? []) as { id: string; product_id: string; size: string; color: string | null; stock: number }[]) {
        (by[v.product_id] ??= []).push({ id: v.id, label: [v.color, v.size === '-' ? '' : v.size].filter(Boolean).join(' · ') || '-', stock: Number(v.stock) })
      }
      setProdOf(map)
      setVariants(by)
    })()
    return () => { alive = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sizeKey, r.branch_id])

  // Product search for adding a line: by name, variants that are in stock.
  useEffect(() => {
    const q = query.trim()
    let alive = true
    const timer = setTimeout(() => {
      void (async () => {
        if (q.length < 2) { if (alive) setFound([]); return }
        const supabase = createClient() as unknown as SupabaseClient
        const { data: products } = await supabase.from('products').select('id, name, unit, price')
          .ilike('name', `%${q.replace(/[%_\\]/g, '\\$&')}%`).limit(6)
        const list = (products ?? []) as { id: string; name: string; unit: string | null; price: number }[]
        let sizes = supabase.from('product_sizes').select('id, product_id, size, color, stock, selling_price')
          .in('product_id', list.map(p => p.id)).gt('stock', 0).limit(40)
        if (r.branch_id) sizes = sizes.eq('branch_id', r.branch_id)
        const { data } = await sizes
        if (!alive) return
        setFound(((data ?? []) as { id: string; product_id: string; size: string; color: string | null; stock: number; selling_price: number | null }[]).map(s => {
          const p = list.find(x => x.id === s.product_id)!
          return { productId: p.id, sizeId: s.id, name: p.name, sub: [s.color, s.size === '-' ? '' : s.size].filter(Boolean).join(' · '), unit: p.unit ?? '', price: Number(s.selling_price) || Number(p.price) || 0, stock: Number(s.stock) }
        }))
      })()
    }, 300)
    return () => { alive = false; clearTimeout(timer) }
  }, [query, r.branch_id])

  const patch = (key: string, p: Partial<EditLine>) => setLines(prev => prev.map(l => (l.key === key ? { ...l, ...p } : l)))
  const lineTotal = (l: EditLine) => (l.gift ? 0 : r2(num(l.qty) * num(l.price) * (1 - l.discountPct / 100)))
  const total = r2(lines.reduce((s, l) => s + lineTotal(l), 0) - num(discount))
  const rest = r2(total - num(split.cash) - num(split.card) - num(split.debt))

  function add(f: Found) {
    setLines(prev => [...prev, { key: `new-${f.sizeId}-${prev.length}`, sizeId: f.sizeId, name: f.name, sub: f.sub, unit: f.unit, qty: '1', price: f.price > 0 ? String(f.price) : '', gift: false, discountPct: 0 }])
    setQuery('')
    setFound([])
  }

  async function decide(fn: 'approve_sale_request' | 'reject_sale_request', args: Record<string, unknown>, done: string) {
    setBusy(true)
    const { error } = await untypedRpc(createClient(), fn, args)
    setBusy(false)
    if (error) toast.error(errorText(error.message ?? ''))
    else { toast.success(done); onClose() }
    onDone()
  }

  function save() {
    if (lines.length === 0) { toast.error(tx.empty); return }
    if (lines.some(l => !(num(l.qty) > 0) || (!l.gift && !(num(l.price) > 0)))) { toast.error(tx.bad); return }
    if (!customerId && (type === 'debt' || (type === 'mixed' && num(split.debt) > 0))) { toast.error(tx.needCustomer); return }
    if (type === 'mixed' && Math.abs(rest) >= 0.01) { toast.error(tx.split); return }
    if (supplierMissing(lineSuppliers, lines.filter(l => !l.gift).map(l => l.key))) return
    void decide('approve_sale_request', {
      p_id: r.id,
      p_edit: {
        items: lines.map(l => ({ product_size_id: l.sizeId, quantity: num(l.qty), price: num(l.price), is_gift: l.gift, discount_pct: l.discountPct, ...(l.gift ? {} : supplierFields(lineSuppliers[l.key])) })),
        customer_id: customerId || null,
        discount: num(discount),
        payment: { type, cash: num(split.cash), card: num(split.card), debt: num(split.debt) },
      },
    }, tx.done)
  }

  const label = 'mb-1 block text-[13px] font-medium text-gray-700 dark:text-gray-300'

  return (
    <Dialog open onOpenChange={open => { if (!open) onClose() }}>
      <DialogContent className="max-h-[92vh] overflow-y-auto sm:max-w-xl">
        <DialogHeader><DialogTitle>{tx.title}</DialogTitle></DialogHeader>
        <p className="text-xs text-gray-500 dark:text-gray-400">
          {tx.seller}: {r.seller_name ?? r.requested_name ?? '—'}{canDecide ? '' : ` · ${tx.customer}: ${r.customer_name || tx.walkIn} · ${r.payment_method}`}
        </p>

        <div className="divide-y divide-gray-100 dark:divide-gray-800">
          {lines.map(l => (
            <div key={l.key} className="flex items-center gap-2 py-2">
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm text-gray-900 dark:text-gray-100">{l.name}{l.gift ? ` (${tx.gift})` : ''}</p>
                {canDecide && (variants[prodOf[l.key]] ?? []).length > 1 ? (
                  <select aria-label={tx.variant} value={l.sizeId}
                    onChange={e => { const v = (variants[prodOf[l.key]] ?? []).find(x => x.id === e.target.value); if (v) patch(l.key, { sizeId: v.id, sub: v.label === '-' ? '' : v.label }) }}
                    className="mt-1 max-w-full rounded-md border border-gray-200 bg-white px-2 py-1 text-xs text-gray-700 focus:border-gray-400 focus:outline-none dark:border-gray-700 dark:bg-gray-900 dark:text-gray-300 dark:focus:border-gray-500">
                    {(variants[prodOf[l.key]] ?? []).map(v => <option key={v.id} value={v.id}>{v.label} ({v.stock}{l.unit ? ` ${l.unit}` : ''})</option>)}
                  </select>
                ) : <p className="text-xs text-gray-500 dark:text-gray-400">{[l.sub, l.unit].filter(Boolean).join(' · ')}</p>}
              </div>
              {canDecide ? (
                <>
                  <input inputMode="decimal" aria-label={tx.qty} placeholder={tx.qty} value={l.qty} onChange={e => patch(l.key, { qty: clean(e.target.value) })} className={`w-16 ${inputCls}`} />
                  <span className="text-gray-400">×</span>
                  <input inputMode="decimal" aria-label={tx.price} placeholder={tx.price} value={l.gift ? '0' : l.price} disabled={l.gift} onChange={e => patch(l.key, { price: clean(e.target.value) })} className={`w-20 ${inputCls}`} />
                  <button type="button" onClick={() => setLines(prev => prev.filter(x => x.key !== l.key))} aria-label={tx.remove} className="p-1.5 text-gray-400 hover:text-red-600">
                    <Trash2 className="h-4 w-4" />
                  </button>
                </>
              ) : <span className="text-sm tabular-nums text-gray-700 dark:text-gray-300">{l.qty} × {formatPrice(num(l.price))}</span>}
            </div>
          ))}
        </div>

        {canDecide && (
          <>
            <div>
              <input value={query} onChange={e => setQuery(e.target.value)} placeholder={tx.add} className={`w-full !text-left ${inputCls} py-2`} />
              {found.length > 0 && (
                <div className="mt-1 max-h-44 overflow-y-auto rounded-lg border border-gray-100 dark:border-gray-800">
                  {found.map(f => (
                    <button key={f.sizeId} type="button" onClick={() => add(f)} className="flex w-full justify-between gap-2 px-3 py-2 text-left text-sm hover:bg-gray-50 dark:hover:bg-gray-800">
                      <span className="truncate">{f.name}{f.sub ? ` · ${f.sub}` : ''}</span>
                      <span className="shrink-0 text-xs text-gray-500">{f.stock} {f.unit}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>

            <SupplierLines suppliers={suppliers} value={lineSuppliers} onChange={setLineSuppliers}
              lines={lines.filter(l => !l.gift).map(l => ({ key: l.key, label: [l.name, l.sub].filter(Boolean).join(' · ') }))} />

            <div className="grid grid-cols-[1fr_8rem] gap-3">
              <div>
                <span className={label}>{tx.customer}</span>
                <SearchSelect value={customerId} onChange={setCustomerId} placeholder={tx.walkIn}
                  options={[{ value: '', label: tx.walkIn }, ...customers.map(c => ({ value: c.id, label: c.full_name, sublabel: c.phone ?? '' }))]} />
              </div>
              <label>
                <span className={label}>{tx.discount}</span>
                <input inputMode="decimal" value={discount} onChange={e => setDiscount(clean(e.target.value))} placeholder="0" className={`w-full ${inputCls}`} />
              </label>
            </div>

            <div>
              <span className={label}>{tx.payment}</span>
              <div className="grid grid-cols-4 gap-1 rounded-xl bg-gray-100 p-1 dark:bg-gray-800">
                {(['cash', 'card', 'debt', 'mixed'] as const).map(k => (
                  <button key={k} type="button" onClick={() => setType(k)} aria-pressed={type === k}
                    className={`rounded-lg border px-2 py-2 text-sm font-medium transition-colors ${type === k ? 'border-gray-100 bg-white text-gray-900 shadow-sm dark:border-gray-700 dark:bg-gray-900 dark:text-gray-100' : 'border-transparent text-gray-600 dark:text-gray-400'}`}>
                    {tx[k]}
                  </button>
                ))}
              </div>
              {type === 'mixed' && (
                <div className="mt-2 space-y-1.5">
                  {(['cash', 'card', 'debt'] as const).map(k => (
                    <label key={k} className="flex items-center justify-between gap-2 text-sm text-gray-500 dark:text-gray-400">
                      {tx[k]}
                      <input inputMode="decimal" value={split[k]} onChange={e => setSplit(p => ({ ...p, [k]: clean(e.target.value) }))} placeholder="0" className={`w-32 ${inputCls}`} />
                    </label>
                  ))}
                  <p className={`text-right text-xs ${Math.abs(rest) >= 0.01 ? 'text-red-600 dark:text-red-400' : 'text-gray-400'}`}>{tx.rest}: {formatPrice(rest)}</p>
                </div>
              )}
            </div>
          </>
        )}

        <div className="flex justify-end border-t border-gray-100 pt-3 dark:border-gray-800">
          <span className="text-base font-semibold tabular-nums text-gray-900 dark:text-gray-100">{tx.total}: {formatPrice(canDecide ? total : Number(r.total))}</span>
        </div>

        {canDecide && (reason !== null ? (
          <div className="space-y-2">
            <input autoFocus placeholder={tx.reason} value={reason} onChange={e => setReason(e.target.value)} className={`w-full !text-left ${inputCls} py-2`} />
            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={() => setReason(null)}>{tx.cancel}</Button>
              <Button variant="destructive" disabled={busy} onClick={() => { void decide('reject_sale_request', { p_id: r.id, p_reason: reason }, tx.rejectedDone) }}>{tx.confirmReject}</Button>
            </div>
          </div>
        ) : (
          <div className="flex justify-between gap-2">
            <Button variant="outline" onClick={() => setReason('')} disabled={busy}>{tx.reject}</Button>
            <Button onClick={save} loading={busy} className="bg-slate-900 px-8 text-white hover:bg-slate-800">{tx.save}</Button>
          </div>
        ))}
      </DialogContent>
    </Dialog>
  )
}
