'use client'

// Multi-line kirim document (Dilbah model: one receipt, many lines): date,
// warehouse, supplier, then product lines with quantity, purchase price
// (filled from the supplier's price list) and selling price. Saved with ONE
// stock_in call, so the whole document posts or nothing does. Size-less
// products only (food profile); sized catalogs keep the size grid on /kirim.

import { toBaseAmount, useBaseCurrency } from '@/lib/currency/base'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { Trash2 } from 'lucide-react'
import { toast } from '@/lib/toast'
import { createClient } from '@/lib/supabase/client'
import { fetchAllRows } from '@/lib/supabase/helpers'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { useCurrency } from '@/lib/currency/CurrencyContext'
import { useSettings } from '@/lib/useSettings'
import { sizesEnabled } from '@/lib/retail-profile'
import { branchAwareErrorKey } from '@/lib/branchStock'
import { useProductUnits } from '@/lib/useProductUnits'
import { isFractionalUnit } from '@/lib/units'
import { NO_SIZE } from '@/lib/sizes'
import { cleanQtyInput, formatQty, parseQty, roundQty } from '@/lib/qty'
import { localYmd } from '@/lib/utils/date'
import { cn } from '@/lib/utils'
import { fetchListProductPricesUzs, fetchSuppliers, type Supplier } from '@/lib/suppliers'
import { SearchSelect } from '@/components/ui/SearchSelect'
import { NumberInput } from '@/components/ui/NumberInput'
import { missingReason } from '@/components/production/PickerHints'
import { BackLink, FormFooter, NoteField, PageHeader, TotalsBox, thCls, thRightCls, tdCls } from '@/components/production/ProdKit'
import { DateInput } from '@/components/ui/date-input'

const fieldCls = 'h-9 w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 text-sm text-gray-900 dark:text-gray-100 outline-none focus:border-gray-400 dark:focus:border-gray-500 transition-colors'
const labelCls = 'mb-1 block text-[13px] font-medium text-gray-700 dark:text-gray-300'
const cardCls = 'rounded-xl bg-white dark:bg-gray-900 border border-gray-100 dark:border-gray-800 shadow-sm'

interface ProductLite { id: string; name: string; category: string; price: number; status: string; warehouseId: string | null; sku: string; barcode: string }
interface Line { productId: string; qty: string; buy: string; sell: string }

const num = (v: string) => {
  const n = Number(v.replace(/\s/g, '').replace(',', '.'))
  return Number.isFinite(n) ? n : 0
}

export default function KirimDocumentPage() {
  const { t } = useLanguage()
  const { formatPrice } = useCurrency()
  const router = useRouter()
  const { settings } = useSettings()
  const sizesOn = sizesEnabled(settings.retail)
  const { unitOf, labelOf } = useProductUnits()

  const [products, setProducts] = useState<ProductLite[]>([])
  const [warehouses, setWarehouses] = useState<{ id: string; name: string }[]>([])
  const [suppliers, setSuppliers] = useState<Supplier[]>([])
  const [date, setDate] = useState('')
  const [warehouseId, setWarehouseId] = useState('')
  const [supplierId, setSupplierId] = useState('')
  const [note, setNote] = useState('')
  const [lines, setLines] = useState<Line[]>([])
  const [listPrices, setListPrices] = useState<Map<string, number>>(new Map())
  const [fallbackBuy, setFallbackBuy] = useState<Map<string, number>>(new Map())
  const [sellPrices, setSellPrices] = useState<Map<string, number>>(new Map())
  const [saving, setSaving] = useState(false)
  // Document currency (Dilbah model): USD purchase prices convert to so'm at the
  // company USD rate of the document date; selling prices stay in so'm.
  const base = useBaseCurrency()
  const [pickedCurrency, setCurrency] = useState<'UZS' | 'USD' | null>(null)
  const currency = pickedCurrency ?? base
  const [docRate, setDocRate] = useState<number | null>(null)
  useEffect(() => {
    if (!date) return
    let cancelled = false
    createClient().from('exchange_rates').select('rate').eq('currency', 'USD').lte('rate_date', date)
      .order('rate_date', { ascending: false }).limit(1).maybeSingle()
      .then(({ data }) => {
        if (cancelled) return
        const r = Number(data?.rate)
        setDocRate(Number.isFinite(r) && r > 0 ? r : null)
      })
    return () => { cancelled = true }
  }, [date])
  // The document is in the firm's other currency: its prices are converted.
  const isFx = currency !== base
  const r2 = (v: number) => Math.round(v * 100) / 100
  /** A stored (firm-currency) price shown in the document currency. */
  const inDoc = (v: number) => (isFx && docRate ? r2(base === 'USD' ? v * docRate : v / docRate) : v)
  function changeCurrency(next: 'UZS' | 'USD') {
    if (next === currency) return
    if (next !== base && !docRate) { toast.error(t('prodDilbah.noUsdRate')); return }
    setLines(prev => prev.map(l => (l.buy.trim() === '' || !docRate ? l
      : { ...l, buy: String(r2(next === 'USD' ? num(l.buy) / docRate : num(l.buy) * docRate)) })))
    setCurrency(next)
  }

  useEffect(() => {
    setDate(localYmd())
    const supabase = createClient()
    Promise.all([
      fetchAllRows<{ id: string; name: string; category: string | null; price: number; status: string; warehouse_id: string | null; sku: string | null; barcode: string | null }>((from, to) =>
        supabase.from('products').select('*').order('name').order('id').range(from, to)),
      supabase.from('warehouses').select('id, name').order('name'),
      fetchSuppliers(supabase),
      fetchAllRows<{ product_id: string; purchase_price: number | null; updated_at: string | null }>((from, to) =>
        supabase.from('product_sizes').select('product_id, purchase_price, updated_at').gt('purchase_price', 0).order('id').range(from, to)),
      supabase.from('price_lists').select('id, name, base').eq('is_active', true),
    ]).then(async ([p, w, s, ps, pl]) => {
      // Selling prices: the sale list ("Sotuv", else the first selling-based list) — no picker, no markup.
      const allLists = pl.data ?? []
      const sale = allLists.find(l => l.name.trim().toLowerCase() === 'sotuv') ?? allLists.find(l => l.base === 'selling')
      if (sale) setSellPrices((await fetchListProductPricesUzs(supabase, sale.id)) ?? new Map())
      // Fallback purchase prices: purchase-based lists, then the latest purchase price wins.
      const fb = new Map<string, number>()
      for (const l of allLists.filter(x => x.base === 'purchase')) {
        const m = (await fetchListProductPricesUzs(supabase, l.id)) ?? new Map<string, number>()
        for (const [k, v] of m) if (!fb.has(k)) fb.set(k, v)
      }
      const latest = new Map<string, { at: string; price: number }>()
      for (const r of ps.data) {
        const cur = latest.get(r.product_id)
        if (!cur || (r.updated_at ?? '') > cur.at) latest.set(r.product_id, { at: r.updated_at ?? '', price: Number(r.purchase_price) })
      }
      for (const [k, v] of latest) fb.set(k, v.price)
      // Nothing bought yet: the price typed when the product was created.
      for (const r of p.data as unknown as { id: string; purchase_price: number | null }[]) {
        if (!fb.has(r.id) && Number(r.purchase_price) > 0) fb.set(r.id, Number(r.purchase_price))
      }
      setFallbackBuy(fb)
      setProducts(p.data.map(r => ({ id: r.id, name: r.name, category: r.category ?? '', price: Number(r.price), status: r.status, warehouseId: r.warehouse_id, sku: r.sku ?? '', barcode: r.barcode ?? '' })))
      const whs = w.data ?? []
      setWarehouses(whs)
      if (whs.length === 1) setWarehouseId(whs[0].id)
      setSuppliers(s.filter(x => x.isActive))
    })
  }, [])

  const supplier = suppliers.find(s => s.id === supplierId) ?? null
  useEffect(() => {
    if (!supplier?.priceListId) { setListPrices(new Map()); return }
    let cancelled = false
    // List prices in so'm (a USD list converted at the document date's rate).
    fetchListProductPricesUzs(createClient(), supplier.priceListId, date || undefined).then(res => {
      if (cancelled) return
      if (!res) { setListPrices(new Map()); toast.error(t('prodDilbah.noUsdRate')); return }
      const m = res
      setListPrices(m)
      // Choosing the supplier puts its list price on lines that are empty or
      // still carry the fallback (last purchase) price.
      let n = 0
      setLines(prev => prev.map(l => {
        const fb = fallbackBuy.get(l.productId)
        const untouched = l.buy.trim() === '' || (fb !== undefined && num(l.buy) === inDoc(fb))
        if (!untouched || !m.has(l.productId)) return l
        n++
        return { ...l, buy: String(inDoc(m.get(l.productId)!)) }
      }))
      if (n > 0) toast.success(`${t('prodDilbah.pricesFilled')}: ${n}`)
    })
    return () => { cancelled = true }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [supplier?.priceListId])

  const pickable = useMemo(() => products.filter(p => p.status === 'active' && (!p.warehouseId || !warehouseId || p.warehouseId === warehouseId)), [products, warehouseId])
  const used = useMemo(() => new Set(lines.map(l => l.productId)), [lines])
  const productById = useMemo(() => new Map(products.map(p => [p.id, p])), [products])
  // Purchase price is never left empty: supplier's list -> last purchase
  // price of the product -> any purchase-based price list.
  // (Declared before productOptions: a const used earlier crashes the render.)
  const buyOf = (id: string): number | undefined => listPrices.get(id) ?? fallbackBuy.get(id)
  const focusQty = useRef<string | null>(null)
  useEffect(() => {
    const id = focusQty.current
    if (!id) return
    focusQty.current = null
    document.querySelector<HTMLInputElement>(`[data-line-qty="${id}"]`)?.focus()
  })

  const newLine = (p: ProductLite): Line => {
    const b = buyOf(p.id)
    const sl = sellPrices.get(p.id)
    return {
      productId: p.id, qty: '', buy: b !== undefined && b > 0 ? String(inDoc(b)) : '',
      sell: sl !== undefined && sl > 0 ? String(sl) : p.price > 0 ? String(p.price) : '',
    }
  }
  function addProduct(id: string) {
    const p = productById.get(id)
    if (p && !used.has(id)) setLines(prev => [...prev, newLine(p)])
  }
  // Compact picker (as in the zavod sale): products already added leave the list.
  const pickerOptions = pickable.filter(p => !used.has(p.id)).map(p => ({
    value: p.id,
    label: p.name,
    sublabel: buyOf(p.id) ? formatPrice(buyOf(p.id)!) : p.category,
    keywords: [p.sku, p.barcode, p.category].filter(Boolean).join(' '),
  }))
  function pickProduct(id: string) {
    addProduct(id)
    focusQty.current = id
  }
  function addAll(kind: string) {
    if (!kind) return
    const pick = pickable.filter(p => !used.has(p.id) && (kind === 'list' ? listPrices.has(p.id) : kind === 'all' ? true : p.category === kind))
    if (pick.length === 0) { toast.error(t('prodUx.picker.emptyFiltered')); return }
    setLines(prev => [...prev, ...pick.map(newLine)])
    toast.success(`${t('prodDilbah.linesAdded')}: ${pick.length}`)
  }
  const setLine = (id: string, patch: Partial<Line>) => setLines(prev => prev.map(l => (l.productId === id ? { ...l, ...patch } : l)))
  const categories = useMemo(() => [...new Set(pickable.map(p => p.category).filter(Boolean))].sort(), [pickable])

  const computed = lines.map(l => {
    const qty = roundQty(parseQty(l.qty) || 0)
    const buy = isFx && docRate ? toBaseAmount(num(l.buy), currency, docRate) : num(l.buy)
    return { ...l, qtyNum: qty, buyNum: buy, sellNum: num(l.sell), total: Math.round(qty * buy * 100) / 100 }
  })
  const filled = computed.filter(c => c.qtyNum > 0)
  const total = filled.reduce((s, c) => s + c.total, 0)
  const bad = filled.filter(c => !(c.buyNum > 0))
  const canSave = !!warehouseId && filled.length > 0 && bad.length === 0 && !saving && (!isFx || !!docRate)
  const invalidReason = canSave ? undefined : missingReason(t, [
    !warehouseId && t('production.common.warehouse'),
    filled.length === 0 && t('production.receipts.items'),
    bad.length > 0 && t('kirim.pricing.purchasePrice'),
    isFx && !docRate && t('prodDilbah.noUsdRate'),
  ])
  const totalQty = roundQty(filled.reduce((s, c) => s + c.qtyNum, 0))

  async function save() {
    if (!canSave) { toast.error(t('kirim.toasts.requiredError')); return }
    const entries = filled.map(c => {
      const p = productById.get(c.productId)!
      return {
        product_id: p.id,
        product_name: p.name,
        category: p.category,
        size: NO_SIZE,
        color: '',
        quantity: c.qtyNum,
        purchase_price: c.buyNum,
        // No selling price on the receipt: the product keeps its card price.
        selling_price: c.sellNum > 0 ? c.sellNum : (p.price > 0 ? p.price : c.buyNum),
        warehouse_id: warehouseId,
        supplier: supplier?.name ?? '',
        // Supplier is optional (as in the clothing kirim); stock_in accepts null.
        supplier_id: supplierId || null,
        entry_type: 'purchase',
        date,
        note: [note.trim(), isFx && docRate ? `${currency} · 1 $ = ${docRate}` : ''].filter(Boolean).join(' · '),
      }
    })
    setSaving(true)
    const { error } = await createClient().rpc('stock_in', { p_entries: entries })
    setSaving(false)
    if (error) { toast.error(t(branchAwareErrorKey(error.message))); return }
    toast.success(`${t('kirim.toasts.addSuccess')} (${entries.length})`)
    router.push('/kirim')
  }

  return (
    <div className="space-y-5 pb-2">
      <BackLink href="/kirim" label={t('kirim.title')} />
      <PageHeader title={t('prodDilbah.kirimDoc')} />

      {sizesOn && (
        <p className="rounded-lg border border-amber-200 dark:border-amber-900/50 bg-amber-50 dark:bg-amber-500/5 px-4 py-3 text-sm text-amber-800 dark:text-amber-300">{t('prodDilbah.kirimDocSized')}</p>
      )}

      <div className={cn(cardCls, 'grid grid-cols-1 gap-4 p-4 sm:grid-cols-2 sm:p-6 lg:grid-cols-4')}>
        <label className="block" data-autofocus>
          <span className={labelCls}>{t('production.common.date')}</span>
          <DateInput value={date} max={localYmd()} onChange={e => setDate(e.target.value)} className={fieldCls} />
        </label>
        <label className="block">
          <span className={labelCls}>{t('production.common.warehouse')} *</span>
          <select value={warehouseId} onChange={e => setWarehouseId(e.target.value)} className={fieldCls}>
            <option value="">{t('production.common.selectWarehouse')}</option>
            {warehouses.map(w => <option key={w.id} value={w.id}>{w.name}</option>)}
          </select>
        </label>
        <div className="sm:col-span-2">
          <span className={labelCls}>{t('production.suppliers.supplier')}</span>
          <SearchSelect
            options={suppliers.map(s => ({ value: s.id, label: s.name, sublabel: s.priceListId ? t('prodDilbah.priceList') : undefined }))}
            value={supplierId}
            onChange={setSupplierId}
            placeholder={t('production.suppliers.selectSupplier')}
          />
        </div>
        <div className="sm:col-span-2 lg:col-span-4">
          <span className={labelCls}>{t('prodDilbah.currency')}</span>
          <div className="flex flex-wrap items-center gap-3">
            <div className="inline-flex rounded-lg bg-gray-100 dark:bg-gray-800 p-1">
              {(['UZS', 'USD'] as const).map(c => (
                <button key={c} type="button" onClick={() => changeCurrency(c)}
                  className={cn('rounded-md px-4 py-1 text-sm font-medium transition-colors', currency === c
                    ? 'bg-blue-600 dark:bg-blue-500 shadow-sm border border-blue-600 dark:border-blue-500 text-white dark:text-white'
                    : 'border border-transparent text-gray-500 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100')}>
                  {c}
                </button>
              ))}
            </div>
            {isFx && (
              <span className={cn('text-[12px]', docRate ? 'text-gray-500 dark:text-gray-400' : 'text-red-600 dark:text-red-400')}>
                {docRate ? `1 $ = ${docRate.toLocaleString('ru-RU')} so'm${base === 'UZS' ? ` · ${t('prodDilbah.usdHint')}` : ''}` : t('prodDilbah.noUsdRate')}
              </span>
            )}
          </div>
        </div>
      </div>

      <div className={cn(cardCls, 'overflow-hidden')}>
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-gray-100 dark:border-gray-800 px-4 py-3">
          <h2 className="text-sm font-semibold text-gray-900 dark:text-gray-100">{t('production.receipts.items')} <span className="font-normal text-gray-400">({lines.length})</span></h2>
          <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
            <select value="" onChange={e => addAll(e.target.value)} className={cn(fieldCls, 'w-full sm:w-52')} aria-label={t('prodDilbah.addAllLines')}>
              <option value="">{t('prodDilbah.addAllLines')}</option>
              {listPrices.size > 0 && <option value="list">{t('prodDilbah.addAllFromList')}</option>}
              <option value="all">{t('prodDilbah.addAllItems')}</option>
              {categories.map(c => <option key={c} value={c}>{c}</option>)}
            </select>
            <div className="w-full sm:w-96">
              <SearchSelect options={pickerOptions} value="" onChange={pickProduct} placeholder={t('prodInventory.common.addItem')} />
            </div>
          </div>
        </div>
        {computed.length === 0 ? (
          <div className="flex h-32 items-center justify-center text-sm text-gray-400 dark:text-gray-500">{t('production.receipts.noItems')}</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-gray-100 dark:border-gray-800 text-gray-500 dark:text-gray-400">
                  <th className={cn(thCls, 'w-10')}>№</th>
                  <th className={thCls}>{t('production.common.item')}</th>
                  <th className={cn(thRightCls, 'w-36')}>{t('production.common.qty')}</th>
                  <th className={cn(thRightCls, 'w-40')}>{t('kirim.pricing.purchasePrice')}{isFx ? `, ${currency}` : ''}</th>
                  <th className={cn(thRightCls, 'w-40')}>{t('prodInventory.items.salePrice')}</th>
                  <th className={thRightCls}>{t('production.common.total')}</th>
                  <th className="w-10" />
                </tr>
              </thead>
              <tbody>
                {computed.map((c, i) => {
                  const p = productById.get(c.productId)
                  const unit = unitOf(c.productId)
                  return (
                    <tr key={c.productId} className="border-b border-gray-50 dark:border-gray-800/60 last:border-0">
                      <td className={cn(tdCls, 'text-[12px] text-gray-400 dark:text-gray-500')}>{i + 1}</td>
                      <td className={tdCls}>
                        <p className="text-gray-900 dark:text-gray-100">{p?.name ?? '—'}</p>
                        <p className="text-[12px] text-gray-400 dark:text-gray-500">{[p?.category, labelOf(c.productId)].filter(Boolean).join(' · ')}</p>
                      </td>
                      <td className="px-4 py-2">
                        <NumberInput
                          data-line-qty={c.productId}
                          inputMode="decimal"
                          value={c.qty}
                          onChange={e => setLine(c.productId, { qty: isFractionalUnit(unit) ? cleanQtyInput(e.target.value) : e.target.value.replace(/\D/g, '') })}
                          placeholder="0"
                          className={cn(fieldCls, 'h-8 text-right tabular-nums')}
                        />
                      </td>
                      <td className="px-4 py-2">
                        <NumberInput inputMode="decimal" value={c.buy} onChange={e => setLine(c.productId, { buy: e.target.value })} placeholder="0"
                          className={cn(fieldCls, 'h-8 text-right tabular-nums', c.qtyNum > 0 && !(c.buyNum > 0) && 'border-red-300 dark:border-red-800')} />
                        {isFx && c.buyNum > 0 && (
                          <p className="mt-0.5 text-right text-[11px] tabular-nums text-gray-400 dark:text-gray-500">≈ {formatPrice(c.buyNum)}</p>
                        )}
                      </td>
                      <td className="px-4 py-2">
                        <NumberInput inputMode="decimal" value={c.sell} onChange={e => setLine(c.productId, { sell: e.target.value })} placeholder="0"
                          className={cn(fieldCls, 'h-8 text-right tabular-nums')} />
                      </td>
                      <td className="px-4 py-2 text-right tabular-nums whitespace-nowrap font-medium text-gray-900 dark:text-gray-100">{formatPrice(c.total)}</td>
                      <td className="px-4 py-2">
                        <button
                          type="button"
                          onClick={() => setLines(prev => prev.filter(l => l.productId !== c.productId))}
                          aria-label={t('production.common.remove')}
                          className="flex h-8 w-8 items-center justify-center rounded-lg text-gray-400 hover:bg-gray-50 hover:text-gray-900 dark:hover:bg-gray-800 dark:hover:text-gray-100 transition-colors"
                        >
                          <Trash2 className="h-4 w-4" />
                        </button>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Note + totals */}
      <div className="grid gap-5 lg:grid-cols-[1fr_360px]">
        <div className={cn(cardCls, 'p-5')}>
          <NoteField value={note} onChange={setNote} />
        </div>
        <div className={cn(cardCls, 'p-5')}>
          <TotalsBox rows={[
            { label: t('production.receipts.items'), value: `${filled.length} / ${lines.length}` },
            { label: t('production.common.qty'), value: formatQty(totalQty) },
            { label: t('production.common.total'), value: formatPrice(total), strong: true },
          ]} />
        </div>
      </div>

      <FormFooter
        onCancel={() => router.push('/kirim')}
        onSave={save}
        saving={saving}
        disabled={!canSave}
        disabledReason={invalidReason}
        total={{ label: t('production.common.total'), value: formatPrice(total) }}
      />
    </div>
  )
}
