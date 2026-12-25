'use client'

// Tezkor sotuv (Dilbah: Быстрая продажа) — a multi-line sale document built
// like the kirim document: date, warehouse, customer, product lines (qty and
// a price filled from the customer's price list, else the sale price), one
// payment method. Products already added leave the picker. Saves through
// create_manual_sale only (same stock / price-floor / nasiya rules as POS).

import { SellerSelect } from '@/components/sales/SellerSelect'
import { useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { ArrowLeft, Loader2, Plus, X } from 'lucide-react'
import { toast } from '@/lib/toast'
import { createClient } from '@/lib/supabase/client'
import { fetchAllRows } from '@/lib/supabase/helpers'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { useCurrency } from '@/lib/currency/CurrencyContext'
import { useProductUnits } from '@/lib/useProductUnits'
import { useFeatures } from '@/lib/features'
import { SupplierLines, supplierFields, supplierMissing, useSaleSuppliers, type LineSuppliers } from '@/components/sales/SupplierLines'
import { isFractionalUnit } from '@/lib/units'
import { cleanQtyInput, parseQty, roundQty } from '@/lib/qty'
import { localYmd } from '@/lib/utils/date'
import { cn } from '@/lib/utils'
import { untypedRpc } from '@/lib/approvals'
import { MANUAL_SALE_RPC, manualSaleError, parseManualSaleResult, type ManualSalePayload } from '@/lib/manual-sale'
import { computeListPrice, mapPriceList, type PriceList, type PriceListRow } from '@/lib/price-lists'
import { SearchSelect } from '@/components/ui/SearchSelect'
import { NumberInput } from '@/components/ui/NumberInput'
import { DateInput } from '@/components/ui/date-input'

const fieldCls = 'h-9 w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 text-sm text-gray-900 dark:text-gray-100 outline-none focus:border-gray-400 dark:focus:border-gray-500 transition-colors'
// Phone layout: tall fields with 16px text (no zoom on focus), full-width numbers.
const bigCls = 'h-11 text-base tabular-nums'
const labelCls = 'mb-1 block text-[13px] font-medium text-gray-700 dark:text-gray-300'
const cardCls = 'rounded-xl bg-white dark:bg-gray-900 border border-gray-100 dark:border-gray-800 shadow-sm'

/** One sellable variant row (product_sizes) in a warehouse. */
interface Variant {
  id: string; productId: string; name: string; category: string; size: string; color: string
  stock: number; selling: number; purchase: number; warehouseId: string | null
}
interface Line { variantId: string; qty: string; price: string; typed?: boolean }
type Method = 'cash' | 'card' | 'transfer' | 'debt'

const num = (v: string) => {
  const n = Number(v.replace(/\s/g, '').replace(',', '.'))
  return Number.isFinite(n) ? n : 0
}
const r2 = (n: number) => Math.round(n * 100) / 100

export default function QuickSalePage() {
  const { t } = useLanguage()
  const { formatPrice } = useCurrency()
  const router = useRouter()
  const { unitOf, labelOf } = useProductUnits()
  const { features } = useFeatures()

  const [variants, setVariants] = useState<Variant[]>([])
  const [warehouses, setWarehouses] = useState<{ id: string; name: string; branch_id: string | null }[]>([])
  const [customers, setCustomers] = useState<{ id: string; name: string; phone: string; priceListId: string | null }[]>([])
  const [lists, setLists] = useState<PriceList[]>([])
  const [overrides, setOverrides] = useState<Map<string, number>>(new Map())
  const [productPrices, setProductPrices] = useState<Map<string, number>>(new Map())
  const [date, setDate] = useState('')
  const [warehouseId, setWarehouseId] = useState('')
  // Walk-in and cash by default; nasiya needs a customer.
  const [customerId, setCustomerId] = useState('')
  const [method, setMethod] = useState<Method>('cash')
  const [note, setNote] = useState('')
  const [sellerId, setSellerId] = useState('')
  const saleSuppliers = useSaleSuppliers()
  const [lineSuppliers, setLineSuppliers] = useState<LineSuppliers>({})
  const [lines, setLines] = useState<Line[]>([])
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    setDate(localYmd())
    const supabase = createClient()
    Promise.all([
      fetchAllRows<{ id: string; product_id: string; size: string; color: string | null; stock: number; selling_price: number | null; purchase_price: number | null; warehouse_id: string | null }>((from, to) =>
        supabase.from('product_sizes').select('id, product_id, size, color, stock, selling_price, purchase_price, warehouse_id').gt('stock', 0).order('id').range(from, to)),
      fetchAllRows<{ id: string; name: string; category: string | null; price: number; status: string }>((from, to) =>
        supabase.from('products').select('id, name, category, price, status').order('name').order('id').range(from, to)),
      supabase.from('warehouses').select('id, name, branch_id').order('name'),
      fetchAllRows<{ id: string; full_name: string; phone: string | null; price_list_id: string | null }>((from, to) =>
        supabase.from('customers').select('id, full_name, phone, price_list_id').order('full_name').order('id').range(from, to)),
      supabase.from('price_lists').select('id, name, base, adjust_percent, rounding, is_active'),
      fetchAllRows<{ price_list_id: string; product_size_id: string; price: number }>((from, to) =>
        supabase.from('price_list_items').select('price_list_id, product_size_id, price').order('product_size_id').range(from, to)),
      fetchAllRows<{ price_list_id: string; product_id: string; price: number }>((from, to) =>
        supabase.from('price_list_product_prices').select('price_list_id, product_id, price').order('product_id').range(from, to)),
    ]).then(([ps, pr, wh, cu, pl, pli, ppp]) => {
      const prod = new Map(pr.data.map(p => [p.id, p]))
      setVariants(ps.data.flatMap(v => {
        const p = prod.get(v.product_id)
        if (!p || p.status !== 'active') return []
        return [{
          id: v.id, productId: v.product_id, name: p.name, category: p.category ?? '', size: v.size, color: v.color ?? '',
          stock: Number(v.stock), selling: Number(v.selling_price) > 0 ? Number(v.selling_price) : Number(p.price),
          purchase: Number(v.purchase_price ?? 0), warehouseId: v.warehouse_id,
        }]
      }))
      const whs = wh.data ?? []
      setWarehouses(whs)
      if (whs.length > 0) setWarehouseId(cur => cur || whs[0].id)
      setCustomers(cu.data.map(c => ({ id: c.id, name: c.full_name, phone: c.phone ?? '', priceListId: c.price_list_id })))
      setLists(((pl.data ?? []) as PriceListRow[]).map(mapPriceList))
      setOverrides(new Map(pli.data.map(i => [`${i.price_list_id}|${i.product_size_id}`, Number(i.price)])))
      setProductPrices(new Map(ppp.data.map(i => [`${i.price_list_id}|${i.product_id}`, Number(i.price)])))
      setLoading(false)
    })
  }, [])

  const customer = customers.find(c => c.id === customerId) ?? null
  const customerList = customer?.priceListId ? lists.find(l => l.id === customer.priceListId && l.isActive) ?? null : null

  /** Same order as price_list_price(): variant override -> product price -> base +- %; no list = sale price. */
  const priceOf = (v: Variant): number => (customerList
    ? computeListPrice(customerList, v.selling, v.purchase,
      overrides.get(`${customerList.id}|${v.id}`) ?? productPrices.get(`${customerList.id}|${v.productId}`))
    : v.selling)

  // A customer chosen later re-prices the lines still on the automatic price.
  const [pricedFor, setPricedFor] = useState('')
  useEffect(() => {
    if (pricedFor === customerId) return
    setLines(prev => prev.map(l => {
      const v = variants.find(x => x.id === l.variantId)
      return v && !l.typed && !features.buy_price ? { ...l, price: String(priceOf(v)) } : l
    }))
    setPricedFor(customerId)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [customerId])

  const used = useMemo(() => new Set(lines.map(l => l.variantId)), [lines])
  const here = useMemo(() => variants.filter(v => !warehouseId || v.warehouseId === warehouseId), [variants, warehouseId])
  const variantById = useMemo(() => new Map(variants.map(v => [v.id, v])), [variants])
  // Products already in the document leave the picker.
  const options = useMemo(() => here.filter(v => !used.has(v.id)).map(v => ({
    value: v.id,
    label: [v.name, v.size && v.size !== '-' ? v.size : '', v.color].filter(Boolean).join(' · '),
    // "Olish narxi bilan" firms type the sale price on the line: no stored price to show.
    sublabel: `${t('production.common.stockLeft')}: ${roundQty(v.stock)}${features.buy_price ? '' : ` · ${formatPrice(priceOf(v))}`}`,
  // eslint-disable-next-line react-hooks/exhaustive-deps
  })), [here, used, customerList, t, formatPrice, features.buy_price])

  function addVariant(id: string) {
    const v = variantById.get(id)
    if (v && !used.has(id)) setLines(prev => [...prev, { variantId: id, qty: '', price: features.buy_price ? '' : String(priceOf(v)) }])
  }
  const setLine = (id: string, patch: Partial<Line>) => setLines(prev => prev.map(l => (l.variantId === id ? { ...l, ...patch } : l)))

  const computed = lines.map(l => {
    const v = variantById.get(l.variantId)
    const qty = roundQty(parseQty(l.qty) || 0)
    const price = num(l.price)
    return { ...l, v, qtyNum: qty, priceNum: price, total: r2(qty * price), over: !!v && qty > v.stock }
  })
  const filled = computed.filter(c => c.qtyNum > 0)
  const total = r2(filled.reduce((s, c) => s + c.total, 0))
  const blocked = filled.some(c => c.over || !(c.priceNum >= 0) || (features.buy_price && !(c.priceNum > 0)))
  const needCustomer = method === 'debt' && !customerId
  const canSave = !!warehouseId && filled.length > 0 && !blocked && !needCustomer && !saving
    && !supplierMissing(lineSuppliers, filled.map(c => c.variantId))

  async function save() {
    if (!canSave) { toast.error(needCustomer ? t('prodDilbah.debtNeedsCustomer') : t('kirim.toasts.requiredError')); return }
    const wh = warehouses.find(w => w.id === warehouseId)
    const payment = { cash: 0, card: 0, transfer: 0, debt: 0, [method]: total }
    const payload: ManualSalePayload = {
      sale_date: new Date(`${date}T${new Date().toTimeString().slice(0, 5)}:00`).toISOString(),
      branch_id: wh?.branch_id ?? null,
      customer_id: customerId || null,
      items: filled.map(c => ({ product_size_id: c.variantId, quantity: c.qtyNum, price: r2(c.priceNum), discount_pct: 0, ...supplierFields(lineSuppliers[c.variantId]) })),
      discount_amount: 0,
      payment,
      note: note.trim() || null,
    }
    setSaving(true)
    const { data, error } = sellerId
      ? await untypedRpc(createClient(), 'create_manual_sale_for_seller', { p_data: payload, p_seller_id: sellerId })
      : await untypedRpc(createClient(), MANUAL_SALE_RPC, { p_data: payload })
    setSaving(false)
    if (error) {
      const e = manualSaleError(error)
      const name = e.productSizeId ? variantById.get(e.productSizeId)?.name : null
      toast.error(name ? `${t(e.key)}: ${name}` : t(e.key))
      return
    }
    const res = parseManualSaleResult(data)
    if (res.pending) toast.success(`${t('sidebar.saleSent')}: ${formatPrice(total)}`)
    else toast.success(`${t('prodDilbah.quickSaleSaved')}${res.number ? ` №${res.number}` : ''}: ${formatPrice(total)}`)
    router.push('/sotuvlar')
  }

  return (
    <div className="space-y-5">
      <Link href="/sotuvlar" data-app-hide className="inline-flex items-center gap-1.5 text-sm text-gray-600 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100 transition-colors">
        <ArrowLeft className="h-4 w-4" /> {t('sidebar.sales')}
      </Link>
      <h1 className="sr-only">{t('prodDilbah.quickSale')}</h1>

      <div className={cn(cardCls, 'grid grid-cols-1 gap-4 p-4 sm:grid-cols-2 sm:p-6')}>
        <label className="block">
          <span className={labelCls}>{t('production.common.date')}</span>
          <DateInput value={date} max={localYmd()} onChange={e => setDate(e.target.value)} className={fieldCls} />
        </label>
        <label className="block">
          <span className={labelCls}>{t('production.common.warehouse')} *</span>
          <select value={warehouseId} onChange={e => { setWarehouseId(e.target.value); setLines([]) }} className={fieldCls}>
            <option value="">{t('production.common.selectWarehouse')}</option>
            {warehouses.map(w => <option key={w.id} value={w.id}>{w.name}</option>)}
          </select>
        </label>
      </div>

      <div className={cn(cardCls, 'overflow-hidden')}>
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-gray-100 dark:border-gray-800 px-4 py-3">
          <h2 className="text-sm font-semibold text-gray-900 dark:text-gray-100">{t('production.receipts.items')} <span className="font-normal text-gray-400">({lines.length})</span></h2>
          <div className="w-full sm:w-96">
            {warehouseId
              ? <SearchSelect options={options} value="" onChange={addVariant} placeholder={loading ? '…' : t('production.receipts.addItem')} />
              : <p className="text-sm text-gray-400 dark:text-gray-500">{t('production.common.chooseWarehouseFirst')}</p>}
          </div>
        </div>
        {computed.length === 0 ? (
          <div className="flex h-32 items-center justify-center text-sm text-gray-400 dark:text-gray-500">
            {loading ? <Loader2 className="h-5 w-5 animate-spin text-gray-400" /> : t('production.receipts.noItems')}
          </div>
        ) : (
          <>
          {/* Phone: one card per line; the table needs a wide screen. */}
          <ul className="divide-y divide-gray-100 dark:divide-gray-800 sm:hidden">
            {computed.map(c => {
              const unit = c.v ? unitOf(c.v.productId) : 'dona'
              return (
                <li key={c.variantId} className="space-y-3 px-4 py-4">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="text-base font-semibold leading-snug text-gray-900 dark:text-gray-100">{c.v?.name ?? '—'}</p>
                      <p className="text-[13px] text-gray-500 dark:text-gray-400">
                        {[c.v?.category, c.v && c.v.size !== '-' ? c.v.size : '', c.v?.color].filter(Boolean).join(' · ')}
                      </p>
                      <p className={cn('mt-0.5 text-[13px] tabular-nums', c.over ? 'text-red-600 dark:text-red-400' : 'text-gray-500 dark:text-gray-400')}>
                        {t('production.common.stockLeft')}: {roundQty(c.v?.stock ?? 0)} {c.v ? labelOf(c.v.productId) : ''}
                      </p>
                    </div>
                    <button type="button" onClick={() => setLines(prev => prev.filter(l => l.variantId !== c.variantId))} aria-label={t('production.common.remove')}
                      className="-mr-2 flex h-10 w-10 shrink-0 items-center justify-center rounded-lg text-gray-400 hover:text-red-600 dark:hover:text-red-400">
                      <X className="h-5 w-5" />
                    </button>
                  </div>
                  <div className="grid grid-cols-[2fr_3fr] gap-3">
                    <label className="block">
                      <span className={labelCls}>{t('production.common.qty')}</span>
                      <NumberInput inputMode="decimal" value={c.qty} placeholder="0"
                        onChange={e => setLine(c.variantId, { qty: isFractionalUnit(unit) ? cleanQtyInput(e.target.value) : e.target.value.replace(/\D/g, '') })}
                        className={cn(fieldCls, bigCls, c.over && 'border-red-300 dark:border-red-800')} />
                    </label>
                    <label className="block">
                      <span className={labelCls}>{t('production.common.price')}</span>
                      <NumberInput inputMode="decimal" value={c.price} placeholder="0"
                        onChange={e => setLine(c.variantId, { price: e.target.value, typed: true })} className={cn(fieldCls, bigCls)} />
                    </label>
                  </div>
                  <div className="flex items-center justify-between gap-3">
                    <span className="text-[13px] text-gray-500 dark:text-gray-400">{t('production.common.total')}</span>
                    <span className="text-lg font-semibold tabular-nums text-gray-900 dark:text-gray-100">{formatPrice(c.total)}</span>
                  </div>
                </li>
              )
            })}
          </ul>
          <div className="hidden overflow-x-auto sm:block">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-gray-100 dark:border-gray-800 text-gray-500 dark:text-gray-400">
                  <th className="px-4 py-2.5 text-left font-medium">{t('production.common.item')}</th>
                  <th className="px-4 py-2.5 text-right font-medium">{t('production.common.stockLeft')}</th>
                  <th className="px-4 py-2.5 text-right font-medium w-36">{t('production.common.qty')}</th>
                  <th className="px-4 py-2.5 text-right font-medium w-40">{t('production.common.price')}</th>
                  <th className="px-4 py-2.5 text-right font-medium">{t('production.common.total')}</th>
                  <th className="w-10 px-4 py-2.5" />
                </tr>
              </thead>
              <tbody>
                {computed.map((c, i) => {
                  const unit = c.v ? unitOf(c.v.productId) : 'dona'
                  return (
                    <tr key={c.variantId} className="border-b border-gray-50 dark:border-gray-800/60 last:border-0">
                      <td className="px-4 py-2">
                        <p className="text-gray-900 dark:text-gray-100">{c.v?.name ?? '—'}</p>
                        <p className="text-[12px] text-gray-400 dark:text-gray-500">
                          {[c.v?.category, c.v && c.v.size !== '-' ? c.v.size : '', c.v?.color, c.v ? labelOf(c.v.productId) : ''].filter(Boolean).join(' · ')}
                        </p>
                      </td>
                      <td className={cn('px-4 py-2 text-right tabular-nums whitespace-nowrap', c.over ? 'text-red-600 dark:text-red-400' : 'text-gray-500 dark:text-gray-400')}>
                        {roundQty(c.v?.stock ?? 0)}
                      </td>
                      <td className="px-4 py-2">
                        <NumberInput
                          autoFocus={i === computed.length - 1 && c.qty === ''}
                          inputMode="decimal"
                          value={c.qty}
                          onChange={e => setLine(c.variantId, { qty: isFractionalUnit(unit) ? cleanQtyInput(e.target.value) : e.target.value.replace(/\D/g, '') })}
                          placeholder="0"
                          className={cn(fieldCls, 'h-8 text-right tabular-nums', c.over && 'border-red-300 dark:border-red-800')}
                        />
                      </td>
                      <td className="px-4 py-2">
                        <NumberInput inputMode="decimal" value={c.price} onChange={e => setLine(c.variantId, { price: e.target.value, typed: true })} placeholder="0"
                          className={cn(fieldCls, 'h-8 text-right tabular-nums')} />
                      </td>
                      <td className="px-4 py-2 text-right tabular-nums whitespace-nowrap font-medium text-gray-900 dark:text-gray-100">{formatPrice(c.total)}</td>
                      <td className="px-4 py-2">
                        <button type="button" onClick={() => setLines(prev => prev.filter(l => l.variantId !== c.variantId))} aria-label={t('production.common.remove')}
                          className="flex h-7 w-7 items-center justify-center rounded-lg text-gray-400 hover:text-red-600 dark:hover:text-red-400 transition-colors">
                          <X className="h-3.5 w-3.5" />
                        </button>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
          </>
        )}
      </div>

      {/* Payment type and customer: only for firms with sale approval (KAAF). */}
      {features.sale_approval && (
      <div className={cn(cardCls, 'grid grid-cols-1 gap-4 p-4 sm:grid-cols-2 sm:p-6')}>
        <div>
          <span className={labelCls}>{t('pos.payment')}</span>
          <div className="grid grid-cols-3 gap-1 rounded-xl bg-gray-100 p-1 dark:bg-gray-800">
            {([['cash', 'Naqd'], ['card', 'Karta'], ['debt', t('pos.split.debt')]] as const).map(([key, label]) => (
              <button key={key} type="button" onClick={() => setMethod(key)} aria-pressed={method === key}
                className={cn('rounded-lg px-3 py-2 text-sm font-medium transition-colors border', method === key
                  ? 'border-gray-100 bg-white text-gray-900 shadow-sm dark:border-gray-700 dark:bg-gray-900 dark:text-gray-100'
                  : 'border-transparent text-gray-600 dark:text-gray-400')}>
                {label}
              </button>
            ))}
          </div>
        </div>
        <div>
          <span className={labelCls}>{t('sales.manual.customer')}{method === 'debt' ? ' *' : ''}</span>
          <div className="flex gap-2">
            <div className="min-w-0 flex-1">
              <SearchSelect options={customers.map(c => ({ value: c.id, label: c.name, sublabel: c.phone }))} value={customerId} onChange={setCustomerId} placeholder={t('sales.manual.customerPlaceholder')} />
            </div>
            {customerId && (
              <button type="button" onClick={() => setCustomerId('')} className="shrink-0 rounded-lg border border-gray-200 px-3 text-sm text-gray-600 hover:text-gray-900 dark:border-gray-700 dark:text-gray-400">
                {t('sales.manual.clearCustomer')}
              </button>
            )}
          </div>
          {needCustomer && <p className="mt-1 text-xs text-red-600 dark:text-red-400">{t('prodDilbah.debtNeedsCustomer')}</p>}
        </div>
      </div>
      )}

      {saleSuppliers.length > 0 && (
        <div className={cn(cardCls, 'p-4 sm:p-6')}>
          <SupplierLines suppliers={saleSuppliers} value={lineSuppliers} onChange={setLineSuppliers}
            lines={computed.filter(c => c.v).map(c => ({ key: c.variantId, label: [c.v?.name, c.v?.color, c.v?.size === '-' ? '' : c.v?.size].filter(Boolean).join(' · ') }))} />
        </div>
      )}

      <SellerSelect value={sellerId} onChange={setSellerId} className="max-w-sm" />

      <label className={cn(cardCls, 'block p-4 sm:p-6')}>
        <span className={labelCls}>{t('production.common.note')}</span>
        <input value={note} onChange={e => setNote(e.target.value)} className={fieldCls} />
      </label>

      <div className={cn(cardCls, 'flex flex-wrap items-center justify-between gap-3 p-4 sm:p-6')}>
        <div>
          <p className="text-sm text-gray-500 dark:text-gray-400">{t('production.common.total')} · {filled.length} / {lines.length}</p>
          <p className="text-2xl sm:text-xl font-semibold tabular-nums text-gray-900 dark:text-gray-100">{formatPrice(total)}</p>
        </div>
        <div className="grid w-full grid-cols-[1fr_2fr] gap-2 sm:flex sm:w-auto sm:items-center">
          {(!warehouseId || filled.length === 0) && (
            <p className="col-span-2 text-xs text-amber-600 dark:text-amber-400">
              {t('ux.missing').replace('{list}', [!warehouseId && t('ux.mWarehouse'), filled.length === 0 && t('ux.mItems')].filter(Boolean).join(', '))}
            </p>
          )}
          <Link href="/sotuvlar" className="flex h-12 items-center justify-center sm:h-auto rounded-lg border border-gray-200 dark:border-gray-700 px-4 py-2 text-sm font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors">
            {t('common.cancel')}
          </Link>
          <button type="button" onClick={save} disabled={!canSave}
            className="inline-flex h-12 items-center justify-center gap-2 sm:h-auto rounded-lg bg-slate-900 hover:bg-slate-800 px-4 py-2 text-sm font-medium text-white transition-colors disabled:opacity-50">
            {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />} {t('common.save')}
          </button>
        </div>
      </div>
    </div>
  )
}
