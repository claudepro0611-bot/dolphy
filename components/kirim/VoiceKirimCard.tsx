'use client'

import { NumberInput } from '@/components/ui/NumberInput'
// Retail (do'kon) kirim by voice: the confirmation card of the voice
// assistant (components/production/VoiceAssistant.tsx) for retail firms.
// The catalog is loaded exactly like app/(dashboard)/kirim/page.tsx (products,
// product_groups.size_type, warehouses scoped to the active branch,
// product_sizes under the branch filter, suppliers) and the confirmed receipt
// is posted through the SAME RPC and payload as the kirim page:
// rpc('stock_in', { p_entries: [...] }) - one entry per product / size / color.
// stock_in overwrites the variant's selling price, so the card sends the
// current selling price of the variant (editable); empty = the purchase price,
// the kirim page's behaviour without a markup. Nothing is saved before
// "Tasdiqlash".

import { useCallback, useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import { Loader2, Plus, X } from 'lucide-react'
import { toast } from '@/lib/toast'
import { createClient } from '@/lib/supabase/client'
import { fetchAllRows } from '@/lib/supabase/helpers'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { useCurrency } from '@/lib/currency/CurrencyContext'
import { cn } from '@/lib/utils'
import { branchAwareErrorKey, useWarehouseScope } from '@/lib/branchStock'
import { useBranchFilter } from '@/lib/session/useBranch'
import { fetchSuppliers, type Supplier } from '@/lib/suppliers'
import { CLOTHING_SIZES, NO_SIZE, PER_ML_SIZE, PIECE_SIZE_TYPE, SHOE_SIZES, VOLUME_SIZES, getSizesForType, sortSizes, type SizeType } from '@/lib/sizes'
import type { WarehouseType } from '@/lib/warehouses'
import { fillText } from '@/lib/production-controls'
import { detectVariant, type LocalCatalog } from '@/lib/voice-local'
import { readAliases } from '@/lib/aliases'
import type { VoiceAction } from '@/lib/voice-command'
import { SearchSelect } from '@/components/ui/SearchSelect'
import { prodFieldCls, prodLabelCls, secondaryBtnCls } from '@/components/production/ProdKit'
import { isValidQty, roundQty } from '@/lib/qty'
import { useSettings } from '@/lib/useSettings'
import { effectiveSizeType } from '@/lib/retail-profile'

const primaryCls = 'inline-flex h-9 items-center justify-center gap-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 dark:bg-gray-100 dark:hover:bg-white px-4 text-sm font-medium text-white dark:text-gray-900 transition-colors disabled:opacity-50 disabled:cursor-not-allowed'
const iconBtnCls = 'flex h-7 w-7 items-center justify-center rounded-lg text-gray-400 hover:text-red-600 dark:hover:text-red-400 transition-colors'

type ReceiptAction = Extract<VoiceAction, { action: 'create_receipt' }>

// ---------------------------------------------------------------------------
// Catalog (same queries as the kirim page)

interface RetailProduct {
  id: string
  name: string
  sku: string
  barcode: string
  category: string
  colors: string[]
  warehouseId: string
  /** Voice synonyms (products.aliases); empty while the column does not exist. */
  aliases: string[]
}

interface ProductRow {
  id: string; name: string; sku: string | null; barcode?: string | null; category: string | null
  colors: string[] | null; warehouse_id: string | null
}

interface WarehouseRow { id: string; name: string; type: WarehouseType; branch_id: string | null }

interface SizeRow {
  id: string; product_id: string; size: string; color: string | null; barcode: string | null
  warehouse_id: string | null; selling_price: number | null; purchase_price: number | null
}

export interface RetailVoiceCatalog {
  loading: boolean
  products: RetailProduct[]
  productById: Map<string, RetailProduct>
  sizeTypeByCategory: Map<string, SizeType>
  warehouses: WarehouseRow[]
  /** Warehouses of the active branch, as the kirim page lists them. */
  branchWarehouses: WarehouseRow[]
  sizeRows: SizeRow[]
  suppliers: Supplier[]
  /** Customers of the header branch (voice sale / customer payment). */
  customers: { id: string; name: string }[]
  /** Input for parseVoiceLocal (lib/voice-local.ts); null while loading. */
  local: LocalCatalog | null
}

export function useRetailVoiceCatalog(enabled: boolean): RetailVoiceCatalog {
  const { t } = useLanguage()
  const applyBranch = useBranchFilter()
  const { scope, groupByBranch } = useWarehouseScope()
  const [loading, setLoading] = useState(true)
  const [products, setProducts] = useState<RetailProduct[]>([])
  const [sizeTypeByCategory, setSizeTypes] = useState<Map<string, SizeType>>(new Map())
  const [warehouses, setWarehouses] = useState<WarehouseRow[]>([])
  const [sizeRows, setSizeRows] = useState<SizeRow[]>([])
  const [suppliers, setSuppliers] = useState<Supplier[]>([])
  const [customers, setCustomers] = useState<{ id: string; name: string }[]>([])

  useEffect(() => {
    if (!enabled) return
    let alive = true
    const supabase = createClient()
    setLoading(true)
    Promise.all([
      fetchAllRows((from, to) => supabase.from('products').select('*').order('name').order('id').range(from, to)),
      supabase.from('product_groups').select('name, size_type'),
      supabase.from('warehouses').select('id, name, type, branch_id'),
      fetchAllRows<SizeRow>((from, to) =>
        applyBranch(supabase.from('product_sizes').select('id, product_id, size, color, barcode, warehouse_id, selling_price, purchase_price'))
          .order('id').range(from, to) as unknown as PromiseLike<{ data: SizeRow[] | null; error: unknown }>),
      fetchSuppliers(supabase),
      fetchAllRows<{ id: string; full_name: string }>((from, to) =>
        applyBranch(supabase.from('customers').select('id, full_name')).order('id').range(from, to)),
    ]).then(([prodRes, groupRes, whRes, sizeRes, sup, custRes]) => {
      if (!alive) return
      if (prodRes.error || whRes.error) toast.error(t('common.error'))
      setProducts(((prodRes.data ?? []) as unknown as ProductRow[]).map(r => ({
        id: r.id, name: r.name, sku: r.sku ?? '', barcode: r.barcode ?? '', category: r.category ?? '',
        colors: r.colors ?? [], warehouseId: r.warehouse_id ?? '', aliases: readAliases(r) ?? [],
      })))
      const map = new Map<string, SizeType>()
      for (const g of (groupRes.data ?? []) as { name: string; size_type: string | null }[]) map.set(g.name, (g.size_type as SizeType) ?? 'clothing')
      setSizeTypes(map)
      setWarehouses((whRes.data ?? []) as WarehouseRow[])
      setSizeRows(sizeRes.data)
      setSuppliers(sup)
      setCustomers(custRes.data.map(c => ({ id: c.id, name: c.full_name })))
      setLoading(false)
    }).catch(() => { if (alive) setLoading(false) })
    return () => { alive = false }
  }, [enabled, applyBranch, t])

  const branchWarehouses = useMemo(() => groupByBranch(scope(warehouses)), [warehouses, scope, groupByBranch])
  const productById = useMemo(() => new Map(products.map(p => [p.id, p])), [products])

  const local = useMemo<LocalCatalog | null>(() => {
    if (loading) return null
    const barcodes = new Map<string, string[]>()
    for (const r of sizeRows) if (r.barcode) barcodes.set(r.product_id, [...(barcodes.get(r.product_id) ?? []), r.barcode])
    const sizeWords = new Set<string>([...CLOTHING_SIZES, ...SHOE_SIZES, ...VOLUME_SIZES, 'XXXL', '2XL', '3XL'])
    for (const r of sizeRows) if (r.size) sizeWords.add(r.size)
    const colorWords = new Set<string>()
    for (const p of products) for (const c of p.colors) if (c) colorWords.add(c)
    return {
      items: products.map(p => ({ id: p.id, name: p.name, sku: p.sku, barcodes: [p.barcode, ...(barcodes.get(p.id) ?? [])], unit: 'pcs', aliases: p.aliases })),
      suppliers: suppliers.filter(s => s.isActive).map(s => ({ id: s.id, name: s.name })),
      customers,
      warehouses: branchWarehouses.map(w => ({ id: w.id, name: w.name })),
      sizeWords: [...sizeWords],
      colorWords: [...colorWords],
    }
  }, [loading, products, sizeRows, suppliers, customers, branchWarehouses])

  return { loading, products, productById, sizeTypeByCategory, warehouses, branchWarehouses, sizeRows, suppliers, customers, local }
}

// ---------------------------------------------------------------------------
// Card

interface Variant { key: string; size: string; color: string }
const variantKey = (size: string, color: string) => `${size}\u0001${color}`

interface Line { key: string; productId: string; heard: string; variant: string; qty: string; purchase: string; selling: string; sellingTouched: boolean }

let seq = 0
const nextKey = () => `k${++seq}`

function nowLocal(): string {
  const d = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

const numOf = (v: string) => {
  const s = v.replace(',', '.').replace(/\s/g, '')
  if (!s) return NaN
  const n = Number(s)
  return Number.isFinite(n) ? n : NaN
}

export function VoiceKirimCard({ command, missing, confidence, catalog, onCancel, onClose }: {
  command: ReceiptAction
  missing: string[]
  confidence: number
  catalog: RetailVoiceCatalog
  onCancel: () => void
  onClose: () => void
}) {
  const { t } = useLanguage()
  const { formatPrice } = useCurrency()
  const { label: warehouseLabel, multiBranch } = useWarehouseScope()
  const { branchWarehouses, warehouses, products, productById, sizeTypeByCategory, sizeRows, suppliers } = catalog
  const { settings: shopSettings } = useSettings()
  const retailCfg = shopSettings.retail

  const [warehouseId, setWarehouseId] = useState(() =>
    branchWarehouses.some(w => w.id === command.warehouse_id) ? command.warehouse_id as string : branchWarehouses[0]?.id ?? '')
  const [supplierId, setSupplierId] = useState(() =>
    suppliers.some(s => s.id === command.supplier_id && s.isActive) ? command.supplier_id as string : '')
  const [saving, setSaving] = useState(false)
  const [savedCount, setSavedCount] = useState<number | null>(null)
  const [lastPurchase, setLastPurchase] = useState<Map<string, { price: number; size: string; color: string }[]>>(new Map())

  const activeWarehouse = branchWarehouses.find(w => w.id === warehouseId)

  // Same product-per-warehouse rule as the kirim page.
  const warehouseProducts = useMemo(() => {
    if (!activeWarehouse) return []
    if (!multiBranch) return products.filter(p => !p.warehouseId || p.warehouseId === activeWarehouse.id)
    const typeById = new Map(warehouses.map(w => [w.id, w.type]))
    const stockedHere = new Set(sizeRows.filter(r => r.warehouse_id === activeWarehouse.id).map(r => r.product_id))
    return products.filter(p =>
      !p.warehouseId || p.warehouseId === activeWarehouse.id
      || typeById.get(p.warehouseId) === activeWarehouse.type || stockedHere.has(p.id))
  }, [products, activeWarehouse, multiBranch, warehouses, sizeRows])

  const variantsOf = useCallback((productId: string): Variant[] => {
    const p = productById.get(productId)
    if (!p) return []
    const sizeType = effectiveSizeType(retailCfg, undefined, sizeTypeByCategory.get(p.category))
    const sizes = sizeType === 'volume' ? [PER_ML_SIZE] : sizeType === PIECE_SIZE_TYPE ? [NO_SIZE] : getSizesForType(sizeType)
    const colors = p.colors.length ? p.colors : ['']
    const seen = new Map<string, Variant>()
    for (const c of colors) for (const s of sizes) seen.set(variantKey(s, c), { key: variantKey(s, c), size: s, color: c })
    if (sizeType !== 'volume') {
      for (const r of sizeRows) {
        if (r.product_id !== productId) continue
        const k = variantKey(r.size, r.color ?? '')
        if (!seen.has(k)) seen.set(k, { key: k, size: r.size, color: r.color ?? '' })
      }
    }
    const order = sortSizes([...new Set([...seen.values()].map(v => v.size))])
    return [...seen.values()].sort((a, b) => a.color.localeCompare(b.color) || order.indexOf(a.size) - order.indexOf(b.size))
  }, [productById, sizeTypeByCategory, sizeRows, retailCfg])

  /** Current prices of a variant: this warehouse first, then a sibling row. */
  const variantRow = useCallback((productId: string, vk: string, whId: string) => {
    const rows = sizeRows.filter(r => r.product_id === productId && variantKey(r.size, r.color ?? '') === vk)
    return rows.find(r => r.warehouse_id === whId) ?? rows[0] ?? null
  }, [sizeRows])

  const pickVariant = useCallback((productId: string, heard: string): string => {
    const vs = variantsOf(productId)
    if (vs.length === 1) return vs[0].key
    const p = productById.get(productId)
    const sizes = [...new Set(vs.map(v => v.size))]
    const { size, color } = detectVariant(heard, sizes, p?.colors ?? [])
    const colorsCount = new Set(vs.map(v => v.color)).size
    const hit = vs.filter(v => (!size || v.size === size) && (!color || v.color === color))
    if (size && (color || colorsCount === 1) && hit.length === 1) return hit[0].key
    if (sizes.length === 1 && color && hit.length === 1) return hit[0].key
    return ''
  }, [variantsOf, productById])

  const [lines, setLines] = useState<Line[]>(() => command.lines.map(l => {
    const productId = l.item_id && productById.has(l.item_id) ? l.item_id : ''
    const variant = productId ? pickVariant(productId, l.item_name_heard) : ''
    const row = productId && variant ? variantRow(productId, variant, warehouseId) : null
    const qty = l.qty !== null && l.qty > 0 ? String(l.qty) : ''
    return {
      key: nextKey(), productId, heard: l.item_name_heard, variant, qty,
      purchase: l.price !== null ? String(l.price) : '',
      selling: row?.selling_price ? String(row.selling_price) : '',
      sellingTouched: false,
    }
  }))

  function patch(key: string, p: Partial<Line>) {
    setLines(prev => prev.map(l => (l.key === key ? { ...l, ...p } : l)))
  }

  function setProduct(key: string, productId: string) {
    setLines(prev => prev.map(l => {
      if (l.key !== key) return l
      const variant = productId ? pickVariant(productId, l.heard) : ''
      const row = productId && variant ? variantRow(productId, variant, warehouseId) : null
      return { ...l, productId, variant, selling: l.sellingTouched ? l.selling : row?.selling_price ? String(row.selling_price) : '' }
    }))
  }

  function setVariant(key: string, variant: string) {
    setLines(prev => prev.map(l => {
      if (l.key !== key) return l
      const row = variant ? variantRow(l.productId, variant, warehouseId) : null
      return { ...l, variant, selling: l.sellingTouched ? l.selling : row?.selling_price ? String(row.selling_price) : '' }
    }))
  }

  // Last purchase price for products without a variant row yet (stock_in_entries).
  const productKey = [...new Set(lines.map(l => l.productId).filter(Boolean))].sort().join('|')
  useEffect(() => {
    const ids = productKey ? productKey.split('|').filter(id => !lastPurchase.has(id)) : []
    if (ids.length === 0) return
    let alive = true
    const supabase = createClient()
    Promise.all(ids.map(async id => {
      const { data } = await supabase.from('stock_in_entries')
        .select('purchase_price, size, color, date').eq('product_id', id)
        .order('date', { ascending: false }).limit(20)
      const rows = ((data ?? []) as { purchase_price: number | null; size: string | null; color: string | null }[])
        .filter(r => Number(r.purchase_price) > 0)
        .map(r => ({ price: Number(r.purchase_price), size: r.size ?? '', color: r.color ?? '' }))
      return [id, rows] as const
    })).then(pairs => {
      if (!alive) return
      setLastPurchase(prev => {
        const next = new Map(prev)
        for (const [id, rows] of pairs) next.set(id, rows)
        return next
      })
    }).catch(() => {})
    return () => { alive = false }
  }, [productKey]) // eslint-disable-line react-hooks/exhaustive-deps

  const supplierOptions = useMemo(() => [
    { value: '', label: t('voice.card.noSupplier') },
    ...suppliers.filter(s => s.isActive).map(s => ({ value: s.id, label: s.name })),
  ], [suppliers, t])
  const productOptions = useMemo(() => warehouseProducts.map(p => ({
    value: p.id, label: p.sku ? `${p.name} · ${p.sku}` : p.name, sublabel: p.category || undefined,
  })), [warehouseProducts])
  const heardSupplier = command.supplier_name_heard

  const computed = lines.map(l => {
    const product = productById.get(l.productId)
    const inWarehouse = !!product && warehouseProducts.some(p => p.id === product.id)
    const variants = product ? variantsOf(product.id) : []
    const variant = variants.find(v => v.key === l.variant) ?? null
    const qty = numOf(l.qty)
    const purchase = numOf(l.purchase)
    const sellingRaw = numOf(l.selling)
    const selling = l.selling.trim() === '' ? purchase : sellingRaw
    const row = product && variant ? variantRow(product.id, variant.key, warehouseId) : null
    const hist = product ? lastPurchase.get(product.id) ?? [] : []
    const last = row?.purchase_price && Number(row.purchase_price) > 0
      ? Number(row.purchase_price)
      : (hist.find(h => variant && h.size === variant.size && h.color === variant.color) ?? hist[0])?.price ?? null
    return { ...l, product, inWarehouse, variants, variantObj: variant, qtyNum: qty, purchaseNum: purchase, sellingNum: selling, row, last }
  })
  const total = computed.reduce((s, c) => s + (c.qtyNum > 0 && c.purchaseNum > 0 ? c.qtyNum * c.purchaseNum : 0), 0)
  const variantIds = computed.filter(c => c.product && c.variantObj).map(c => `${c.productId}\u0002${c.variant}`)
  const duplicate = new Set(variantIds).size !== variantIds.length

  const problems: string[] = []
  if (!activeWarehouse) problems.push(t('voice.need.warehouse'))
  if (computed.length === 0) problems.push(t('voice.need.lines'))
  if (computed.some(c => !c.product || !c.inWarehouse)) problems.push(t('voice.need.item'))
  if (computed.some(c => c.product && !c.variantObj)) problems.push(t('voice.retail.needVariant'))
  if (computed.some(c => !Number.isFinite(c.qtyNum) || c.qtyNum <= 0)) problems.push(t('voice.need.qty'))
  else if (computed.some(c => !isValidQty(c.qtyNum))) problems.push(t('voice.retail.needQtyInt'))
  if (computed.some(c => !(c.purchaseNum > 0))) problems.push(t('voice.retail.needPurchase'))
  if (computed.some(c => !(c.sellingNum >= 0))) problems.push(t('voice.need.price'))
  if (duplicate) problems.push(t('voice.need.duplicate'))
  const valid = problems.length === 0

  async function confirm() {
    if (!valid || saving || savedCount !== null || !activeWarehouse) return
    const supplier = suppliers.find(s => s.id === supplierId)
    const date = `${nowLocal()}:00`
    // Exactly the kirim page's stock_in entry shape.
    const entries = computed.map(c => ({
      product_id: c.product!.id,
      product_name: c.product!.name,
      category: c.product!.category,
      size: c.variantObj!.size,
      color: c.variantObj!.color,
      quantity: roundQty(c.qtyNum),
      purchase_price: Math.round(c.purchaseNum),
      selling_price: Math.round(c.sellingNum),
      warehouse_id: activeWarehouse.id,
      supplier: (supplier?.name ?? '').trim(),
      supplier_id: supplierId || null,
      date,
      note: '',
    }))
    setSaving(true)
    const { error } = await createClient().rpc('stock_in', { p_entries: entries })
    setSaving(false)
    if (error) { toast.error(t(branchAwareErrorKey(error.message))); return }
    toast.success(`${t('kirim.toasts.addSuccess')} (${entries.length})`)
    setSavedCount(entries.length)
  }

  if (savedCount !== null) {
    return (
      <div className="space-y-3">
        <p className="text-sm font-medium text-gray-900 dark:text-gray-100">{fillText(t('voice.retail.saved'), { count: savedCount })}</p>
        <div className="flex flex-wrap gap-2">
          <Link href="/kirim" onClick={onClose} className={primaryCls}>{t('voice.retail.openKirim')}</Link>
          <button type="button" onClick={onCancel} className={secondaryBtnCls}>{t('voice.again')}</button>
        </div>
      </div>
    )
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <span className="rounded-full bg-gray-100 dark:bg-gray-800 px-2 py-0.5 text-xs font-medium text-gray-700 dark:text-gray-300">{t('voice.actions.create_receipt')}</span>
        {confidence < 0.6 && (
          <span className="rounded-full bg-amber-100 dark:bg-amber-500/10 px-2 py-0.5 text-xs text-amber-700 dark:text-amber-400">{t('voice.card.confidenceLow')}</span>
        )}
      </div>

      {missing.length > 0 && (
        <div className="text-[13px] text-gray-700 dark:text-gray-300">
          <span className="text-gray-500 dark:text-gray-400">{t('voice.card.clarify')}: </span>
          {missing.join(' · ')}
        </div>
      )}

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <label className="block">
          <span className={prodLabelCls}>{t('voice.card.warehouse')}</span>
          <select value={activeWarehouse ? warehouseId : ''} onChange={e => setWarehouseId(e.target.value)} className={prodFieldCls}>
            <option value="">{t('voice.card.selectWarehouse')}</option>
            {branchWarehouses.map(w => <option key={w.id} value={w.id}>{warehouseLabel(w)}</option>)}
          </select>
        </label>
        <div>
          <span className={prodLabelCls}>{supplierId ? t('voice.card.supplier') : t('voice.card.supplierAsk')}</span>
          <SearchSelect options={supplierOptions} value={supplierId} onChange={setSupplierId} placeholder={t('voice.card.selectSupplier')} />
          {!supplierId && heardSupplier && (
            <p className="mt-1 text-[12px] text-amber-700 dark:text-amber-400">{fillText(t('voice.card.supplierNotFound'), { name: heardSupplier })}</p>
          )}
        </div>
      </div>

      <div className="rounded-xl border border-gray-100 dark:border-gray-800">
        <div className="hidden sm:grid grid-cols-[1fr_5rem_7rem_7rem_2rem] gap-2 border-b border-gray-100 dark:border-gray-800 px-3 py-2 text-[12px] font-medium text-gray-500 dark:text-gray-400">
          <span>{t('voice.card.item')}</span>
          <span className="text-right">{t('voice.card.qty')}</span>
          <span className="text-right">{t('voice.retail.purchasePrice')}</span>
          <span className="text-right">{t('voice.retail.sellingPrice')}</span>
          <span />
        </div>
        {computed.length === 0 && (
          <p className="px-3 py-4 text-center text-[13px] text-gray-400 dark:text-gray-500">{t('voice.need.lines')}</p>
        )}
        {computed.map(c => (
          <div key={c.key} className="grid grid-cols-1 sm:grid-cols-[1fr_5rem_7rem_7rem_2rem] items-start gap-2 border-b border-gray-50 dark:border-gray-800/60 last:border-0 px-3 py-2">
            <div className="min-w-0 space-y-1.5">
              <SearchSelect options={productOptions} value={c.inWarehouse ? c.productId : ''} onChange={v => setProduct(c.key, v)} placeholder={t('voice.card.selectItem')} />
              {(!c.product || !c.inWarehouse) && c.heard && (
                <p className="text-[12px] text-amber-700 dark:text-amber-400">{fillText(t('voice.card.notFound'), { name: c.heard })}</p>
              )}
              {c.product && c.inWarehouse && (
                <select
                  value={c.variantObj ? c.variant : ''}
                  onChange={e => setVariant(c.key, e.target.value)}
                  aria-label={t('voice.retail.variant')}
                  className={prodFieldCls}
                >
                  <option value="">{t('voice.retail.selectVariant')}</option>
                  {c.variants.map(v => (
                    <option key={v.key} value={v.key}>{v.size} · {v.color || t('kirim.matrix.defaultColor')}</option>
                  ))}
                </select>
              )}
            </div>
            <NumberInput inputMode="decimal" value={c.qty} onChange={e => patch(c.key, { qty: e.target.value })} placeholder="0" aria-label={t('voice.card.qty')} className={cn(prodFieldCls, 'text-right tabular-nums')} />
            <div>
              <NumberInput inputMode="numeric" value={c.purchase} onChange={e => patch(c.key, { purchase: e.target.value })} placeholder="0" aria-label={t('voice.retail.purchasePrice')} className={cn(prodFieldCls, 'text-right tabular-nums')} />
              {c.last != null && String(c.last) !== c.purchase && (
                <button
                  type="button"
                  onClick={() => patch(c.key, { purchase: String(c.last) })}
                  className="mt-1 block w-full text-right text-[12px] text-gray-600 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100 transition-colors"
                >
                  {t('voice.retail.lastPurchase')}: {formatPrice(c.last)}
                </button>
              )}
            </div>
            <div>
              <NumberInput
                inputMode="numeric"
                value={c.selling}
                onChange={e => patch(c.key, { selling: e.target.value, sellingTouched: true })}
                placeholder={t('voice.retail.sellingAuto')}
                aria-label={t('voice.retail.sellingPrice')}
                className={cn(prodFieldCls, 'text-right tabular-nums')}
              />
              {c.row?.selling_price != null && Number(c.row.selling_price) > 0 && String(c.row.selling_price) !== c.selling && (
                <button
                  type="button"
                  onClick={() => patch(c.key, { selling: String(c.row!.selling_price), sellingTouched: true })}
                  className="mt-1 block w-full text-right text-[12px] text-gray-600 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100 transition-colors"
                >
                  {t('voice.retail.currentPrice')}: {formatPrice(Number(c.row.selling_price))}
                </button>
              )}
            </div>
            <button type="button" onClick={() => setLines(prev => prev.filter(l => l.key !== c.key))} aria-label={t('voice.card.removeLine')} className={cn(iconBtnCls, 'mt-1')}>
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        ))}
        <div className="flex items-center justify-between gap-2 px-3 py-2">
          <button
            type="button"
            onClick={() => setLines(prev => [...prev, { key: nextKey(), productId: '', heard: '', variant: '', qty: '', purchase: '', selling: '', sellingTouched: false }])}
            className="inline-flex items-center gap-1 text-[13px] font-medium text-gray-600 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100 transition-colors"
          >
            <Plus className="h-3.5 w-3.5" /> {t('voice.card.addLine')}
          </button>
          {total > 0 && (
            <span className="text-sm">
              <span className="text-gray-500 dark:text-gray-400">{t('voice.card.total')}: </span>
              <span className="font-semibold tabular-nums text-gray-900 dark:text-gray-100">{formatPrice(total)}</span>
            </span>
          )}
        </div>
      </div>

      {!valid && <p role="status" className="text-[12px] text-amber-700 dark:text-amber-400">{problems.join(' · ')}</p>}

      <div className="flex flex-wrap items-center justify-end gap-2">
        <button type="button" onClick={onCancel} className={secondaryBtnCls}>{t('voice.card.cancel')}</button>
        <button type="button" onClick={() => void confirm()} disabled={!valid || saving} className={primaryCls}>
          {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
          {t('voice.card.confirm')}
        </button>
      </div>
    </div>
  )
}
