'use client'

// Katta miqdorda kirim: one document, many products. A product is chosen once;
// its colour / size / quantity / price variants are "options" under it, each
// with its own prices. The supplier is set per product and applies to all of
// its options. Saving is unchanged: every option becomes one stock_in entry
// (product + colour + size + qty + prices + supplier) in a single stock_in call,
// so stock, supplier balances and reports work exactly as before. An optional
// barcode typed for an option is set afterwards with set_product_size_barcode
// (empty = the code stock_in gives the variant).
//
// Excel: same columns as before; rows of the same product (and supplier) are
// grouped under one product as options, each keeping its own prices.

import { getBaseCurrency } from '@/lib/currency/base'
import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { ArrowLeft, Copy, Download, FileSpreadsheet, Loader2, Merge, Plus, Save, Trash2, X } from 'lucide-react'
import { toast } from '@/lib/toast'
import { createClient } from '@/lib/supabase/client'
import { fetchAllRows } from '@/lib/supabase/helpers'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { useSettings } from '@/lib/useSettings'
import { effectiveSizeType, sizesEnabled } from '@/lib/retail-profile'
import { OptionCombo } from '@/components/kirim/OptionCombo'
import { NO_SIZE, getSizesForType, isCustomSizeType, resolveSize, uniqueSizes, type SizeType } from '@/lib/sizes'
import { resolveColor } from '@/lib/colors'
import { formatQty, roundQty } from '@/lib/qty'
import { normalizeUnit, unitLabel, type RetailUnit } from '@/lib/units'
import { formatPack, toTilePack, type TilePack } from '@/lib/tile'
import { fetchListProductPricesUzs } from '@/lib/suppliers'
import { localYmd } from '@/lib/utils/date'
import { useWarehouseScope } from '@/lib/branchStock'
import { branchAwareErrorKey } from '@/lib/branchStock'
import { SearchSelect } from '@/components/ui/SearchSelect'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { cn } from '@/lib/utils'
import { DateInput } from '@/components/ui/date-input'

interface Product { id: string; name: string; sku: string; category: string; colors: string[]; sizeType: SizeType | null; unit: RetailUnit; pack: TilePack | null }
interface Supplier { id: string; name: string; price_list_id?: string | null }
interface Warehouse { id: string; name: string; branch_id: string | null }
interface Opt {
  key: string
  color: string
  size: string
  qty: string
  buy: string
  sell: string
  barcode: string
}
interface Group {
  key: string
  productId: string
  supplierId: string
  options: Opt[]
  /** Text from the file that did not match (shown until fixed). */
  rawProduct?: string
  rawSupplier?: string
}
type Field = 'color' | 'size' | 'qty' | 'buy' | 'sell' | 'barcode'
type Focus = { kind: 'opt'; key: string; field: Field } | { kind: 'product'; key: string }
interface CopyAsk { sourceKey: string; targets: string[]; overwrite: number; noneSelected: boolean }

let seq = 0
const newKey = () => `k${Date.now().toString(36)}${(seq++).toString(36)}`
const norm = (s: unknown) => String(s ?? '').toLowerCase().replace(/\s+/g, ' ').trim()
const num = (v: string) => { const s = v.replace(/[\s  ]/g, '').replace(',', '.'); return s === '' ? NaN : Number(s) }
const money = (n: number) => (getBaseCurrency() === 'USD' ? Math.round(n * 100) / 100 : Math.round(n)).toLocaleString('ru-RU')
const cell = 'h-8 w-full rounded-md border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-2 text-[13px] text-gray-900 dark:text-gray-100 outline-none focus:border-gray-400 dark:focus:border-gray-500'
const badCell = 'border-red-400 dark:border-red-500/70 bg-red-50/60 dark:bg-red-500/10'
const checkbox = 'h-4 w-4 shrink-0 cursor-pointer rounded border-gray-300 dark:border-gray-600 accent-slate-900 dark:accent-gray-200'
const emptyOpt = (from?: Opt): Opt => ({ key: newKey(), color: from?.color ?? '', size: '', qty: '', buy: from?.buy ?? '', sell: from?.sell ?? '', barcode: '' })
const emptyGroup = (supplierId = ''): Group => ({ key: newKey(), productId: '', supplierId, options: [] })

export default function BulkKirimPage() {
  const { t, language } = useLanguage()
  const router = useRouter()
  const { settings } = useSettings()
  const sizesOn = sizesEnabled(settings.retail)
  const colorsOn = settings.retail.colors
  const { scope, label: warehouseLabel } = useWarehouseScope()

  const [products, setProducts] = useState<Product[]>([])
  const [suppliers, setSuppliers] = useState<Supplier[]>([])
  const [warehouses, setWarehouses] = useState<Warehouse[]>([])
  const [variantSizes, setVariantSizes] = useState<Map<string, string[]>>(new Map())
  // product_groups.size_type by group name: the size set of a product that has none of its own.
  const [groupSizeTypes, setGroupSizeTypes] = useState<Map<string, SizeType>>(new Map())
  const [loading, setLoading] = useState(true)
  const [warehouseId, setWarehouseId] = useState('')
  const [date, setDate] = useState(localYmd())
  const [entryType, setEntryType] = useState<'purchase' | 'opening'>('purchase')
  // Opened from the "Boshlang'ich qoldiq" section: start in opening mode and go back there.
  const [fromOpening, setFromOpening] = useState(false)
  useEffect(() => {
    if (new URLSearchParams(window.location.search).get('type') === 'opening') { setEntryType('opening'); setFromOpening(true) }
  }, [])
  const [defaultSupplier, setDefaultSupplier] = useState('')
  const [groups, setGroups] = useState<Group[]>([emptyGroup()])
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [copyAsk, setCopyAsk] = useState<CopyAsk | null>(null)
  const [showErrors, setShowErrors] = useState(false)
  const [saving, setSaving] = useState(false)
  const [focus, setFocus] = useState<Focus | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const supabase = createClient()
    Promise.all([
      fetchAllRows<{ id: string; name: string; sku: string | null; category: string | null; colors: string[] | null; status: string; size_type?: string | null; unit?: string | null; box_m2?: number | string | null; box_pcs?: number | null }>((from, to) =>
        supabase.from('products').select('*').eq('status', 'active').order('name').order('id').range(from, to) as unknown as PromiseLike<{ data: { id: string; name: string; sku: string | null; category: string | null; colors: string[] | null; status: string; size_type?: string | null; unit?: string | null; box_m2?: number | string | null; box_pcs?: number | null }[] | null; error: unknown }>),
      supabase.from('suppliers').select('id, name, price_list_id').order('name'),
      supabase.from('warehouses').select('id, name, branch_id').order('created_at'),
      fetchAllRows<{ product_id: string; size: string }>((from, to) => supabase.from('product_sizes').select('product_id, size').order('id').range(from, to)),
      supabase.from('product_groups').select('name, size_type'),
    ]).then(([p, s, w, sz, pg]) => {
      setProducts(p.data.map(x => ({ id: x.id, name: x.name, sku: x.sku ?? '', category: x.category ?? '', colors: x.colors ?? [], sizeType: (x.size_type as SizeType | null) ?? null, unit: normalizeUnit(x.unit), pack: toTilePack(x.box_m2, x.box_pcs) })))
      setSuppliers(((s.data ?? []) as Supplier[]))
      const wl = scope((w.data ?? []) as Warehouse[])
      setWarehouses(wl)
      setWarehouseId(prev => prev || wl[0]?.id || '')
      const m = new Map<string, string[]>()
      for (const r of sz.data) {
        if (!r.size || r.size === NO_SIZE) continue
        const list = m.get(r.product_id) ?? []
        if (!list.includes(r.size)) list.push(r.size)
        m.set(r.product_id, list)
      }
      setVariantSizes(m)
      setGroupSizeTypes(new Map(((pg.data ?? []) as { name: string; size_type: string | null }[]).filter(x => x.size_type).map(x => [x.name, x.size_type as SizeType])))
      setLoading(false)
    })
  }, [scope])

  // Move the cursor after a row was added (the element exists only after render).
  useEffect(() => {
    if (!focus || !listRef.current) return
    if (focus.kind === 'opt') {
      const el = listRef.current.querySelector<HTMLInputElement>(`[data-f="${focus.key}-${focus.field}"]`)
      el?.focus()
      el?.select()
    } else {
      const btn = listRef.current.querySelector<HTMLButtonElement>(`[data-pick="${focus.key}"] button`)
      btn?.scrollIntoView({ block: 'nearest' })
      btn?.click()
    }
    setFocus(null)
  }, [focus, groups])

  const productById = useMemo(() => new Map(products.map(p => [p.id, p])), [products])
  const productOptions = useMemo(() => products.map(p => ({ value: p.id, label: p.name, sublabel: p.sku || p.category || undefined })), [products])
  const supplierOptions = useMemo(() => suppliers.map(s => ({ value: s.id, label: s.name })), [suppliers])

  // XXL / 2XL and 'qora' / 'Qora' are one size / colour: the spelling the product
  // already uses wins (no forked variants), else the canonical form (2XL).
  const sizeOf = (productId: string, raw: string) => resolveSize(raw, variantSizes.get(productId) ?? [])
  const colorOf = (productId: string, raw: string) => resolveColor(raw, productById.get(productId)?.colors ?? [])

  // A tile shop's piece goods (dona, not m2) have no tile format: the size may stay
  // empty (saved as NO_SIZE) unless the product already has sized variants.
  const sizeRequired = (productId: string) => {
    if (!sizesOn) return false
    const p = productById.get(productId)
    if (!p || p.unit === 'm2' || (variantSizes.get(productId) ?? []).length > 0) return true
    return effectiveSizeType(settings.retail, p.sizeType, groupSizeTypes.get(p.category) ?? null) !== 'tile'
  }

  // Dilbah model: an empty purchase price takes the supplier's price list
  // (so'm, USD lists at the document date's rate). Keyed by price list id.
  const [listPrices, setListPrices] = useState<Map<string, Map<string, number>>>(new Map())
  const listIds = useMemo(() => [...new Set(suppliers.map(x => x.price_list_id).filter((x): x is string => !!x))].sort().join(','), [suppliers])
  useEffect(() => {
    if (!listIds) { setListPrices(new Map()); return }
    let cancelled = false
    const supabase = createClient()
    Promise.all(listIds.split(',').map(async id => [id, (await fetchListProductPricesUzs(supabase, id, date || undefined)) ?? new Map<string, number>()] as const))
      .then(pairs => { if (!cancelled) setListPrices(new Map(pairs)) })
    return () => { cancelled = true }
  }, [listIds, date])
  const supplierListOf = useMemo(() => new Map(suppliers.map(x => [x.id, x.price_list_id ?? null])), [suppliers])
  const listBuyOf = (supplierId: string, productId: string): number | undefined => {
    if (entryType !== 'purchase' || !supplierId || !productId) return undefined
    const lid = supplierListOf.get(supplierId)
    const pr = lid ? listPrices.get(lid)?.get(productId) : undefined
    return pr !== undefined && pr > 0 ? pr : undefined
  }

  /** First field of a fresh option (colour is copied, so the size comes first). */
  const firstField = (copied: boolean): Field => (colorsOn && !copied ? 'color' : sizesOn ? 'size' : 'qty')

  const patchGroup = (gk: string, p: Partial<Group>) => setGroups(prev => prev.map(g => (g.key === gk ? { ...g, ...p } : g)))
  const patchOpt = (gk: string, ok: string, p: Partial<Opt>) =>
    setGroups(prev => prev.map(g => (g.key === gk ? { ...g, options: g.options.map(o => (o.key === ok ? { ...o, ...p } : o)) } : g)))

  function chooseProduct(gk: string, productId: string) {
    const g = groups.find(x => x.key === gk)
    if (!g) return
    if (g.options.length > 0) { patchGroup(gk, { productId, rawProduct: undefined }); return }
    const o = emptyOpt()
    patchGroup(gk, { productId, rawProduct: undefined, options: [o] })
    const first = firstField(false)
    setFocus({ kind: 'opt', key: o.key, field: first === 'size' && !sizeRequired(productId) ? 'qty' : first })
  }

  function addOption(gk: string) {
    const g = groups.find(x => x.key === gk)
    if (!g) return
    const last = g.options[g.options.length - 1]
    const o = emptyOpt(last)
    patchGroup(gk, { options: [...g.options, o] })
    setFocus({ kind: 'opt', key: o.key, field: firstField(!!last) })
  }

  function removeOption(gk: string, ok: string) {
    setGroups(prev => prev.map(g => (g.key === gk ? { ...g, options: g.options.filter(o => o.key !== ok) } : g)))
    setSelected(prev => { const n = new Set(prev); n.delete(ok); return n })
  }

  function removeGroup(gk: string) {
    const g = groups.find(x => x.key === gk)
    setGroups(prev => (prev.length > 1 ? prev.filter(x => x.key !== gk) : [emptyGroup(defaultSupplier)]))
    if (g) setSelected(prev => { const n = new Set(prev); g.options.forEach(o => n.delete(o.key)); return n })
  }

  function addGroup() {
    const g = emptyGroup(entryType === 'purchase' ? defaultSupplier : '')
    setGroups(prev => [...prev, g])
    setFocus({ kind: 'product', key: g.key })
  }

  const isBlank = (o: Opt) => (!sizesOn || !o.size.trim()) && !o.qty.trim()

  /** Enter: in an option with data -> next option; in an empty one -> new product. */
  function onOptEnter(e: React.KeyboardEvent<HTMLInputElement>, g: Group, o: Opt, field: Field) {
    if (e.key !== 'Enter' || e.nativeEvent.isComposing) return
    e.preventDefault()
    // A colour just typed is not an empty option yet (Enter moves on to the size).
    if (isBlank(o) && (field !== 'color' || !o.color.trim()) && !(field === 'size' && !sizeRequired(g.productId))) {
      if (g.options.length > 1) removeOption(g.key, o.key)
      addGroup()
      return
    }
    if (field === 'color' || field === 'size') {
      const next: Field = field === 'color' && sizeRequired(g.productId) ? 'size' : 'qty'
      setFocus({ kind: 'opt', key: o.key, field: next })
      return
    }
    addOption(g.key)
  }

  // ---- validation -------------------------------------------------------
  const dupKey = (productId: string, o: Opt) => `${colorsOn ? norm(colorOf(productId, o.color)) : ''}|${sizesOn ? norm(sizeOf(productId, o.size)) : ''}`
  const checked = groups.map(g => {
    const opts = g.options.map(o => {
      const qty = num(o.qty)
      const buy = o.buy.trim() === '' ? listBuyOf(g.supplierId, g.productId) ?? 0 : num(o.buy)
      const sell = o.sell.trim() === '' ? null : num(o.sell)
      const bad: Partial<Record<Field, string>> = {}
      if (sizeRequired(g.productId) && !o.size.trim()) bad.size = t('bulkKirim.err.size')
      if (!Number.isFinite(qty) || qty <= 0) bad.qty = t('bulkKirim.err.qty')
      if (!Number.isFinite(buy) || buy < 0) bad.buy = t('bulkKirim.err.buy')
      if (sell !== null && (!Number.isFinite(sell) || sell < 0)) bad.sell = t('bulkKirim.err.sell')
      return { o, qty, buy, sell, bad, blank: isBlank(o), dupOf: '' }
    })
    // Same colour + size twice in one product: the later ones point at the first.
    const firstByKey = new Map<string, string>()
    for (const c of opts) {
      if (c.blank) continue
      const k = dupKey(g.productId, c.o)
      const first = firstByKey.get(k)
      if (first) c.dupOf = first
      else firstByKey.set(k, c.o.key)
    }
    const live = opts.filter(c => !c.blank)
    const groupErr: string[] = []
    if (!g.productId) groupErr.push(t('bulkKirim.err.product'))
    if (g.productId && live.length === 0) groupErr.push(t('bulkKirim.err.noOptions'))
    if (entryType === 'purchase' && g.rawSupplier && !g.supplierId) groupErr.push(t('bulkKirim.err.supplier'))
    const used = !!g.productId || !!g.rawProduct || live.length > 0
    const qty = live.reduce((s, c) => s + (Number.isFinite(c.qty) ? c.qty : 0), 0)
    const sum = live.reduce((s, c) => s + (Number.isFinite(c.qty) && Number.isFinite(c.buy) ? c.qty * c.buy : 0), 0)
    return { g, opts, live, groupErr, used, qty, sum }
  })
  const used = checked.filter(c => c.used)

  /** Every error with where it is: "2-mahsulot, 3-opsiya: o'lcham yo'q". */
  const problems: { focus: Focus; text: string }[] = []
  checked.forEach((c, gi) => {
    if (!c.used) return
    if (c.groupErr.length) problems.push({ focus: { kind: 'product', key: c.g.key }, text: `${t('bulkKirim.at').replace('{p}', String(gi + 1))}: ${c.groupErr.join(', ')}` })
    c.opts.forEach((o, oi) => {
      if (o.blank) return
      const msgs = [...Object.values(o.bad), ...(o.dupOf ? [t('bulkKirim.err.dup')] : [])]
      if (!msgs.length) return
      const field = (Object.keys(o.bad)[0] as Field | undefined) ?? (sizesOn ? 'size' : 'qty')
      problems.push({ focus: { kind: 'opt', key: o.o.key, field }, text: `${t('bulkKirim.atOpt').replace('{p}', String(gi + 1)).replace('{o}', String(oi + 1))}: ${msgs.join(', ')}` })
    })
  })

  const totalOptions = used.reduce((s, c) => s + c.live.length, 0)
  const totalQty = used.reduce((s, c) => s + c.qty, 0)
  const totalSum = used.reduce((s, c) => s + c.sum, 0)
  // One unit for the whole document ("366 m²"); none when units are mixed.
  const usedUnits = [...new Set(used.map(c => productById.get(c.g.productId)?.unit).filter(Boolean))]
  const totalUnit = usedUnits.length === 1 && usedUnits[0] !== 'dona' ? unitLabel(usedUnits[0]!, language) : ''

  /** Cursor to an option field, or scroll to a product line and open its picker. */
  function goTo(f: Focus) {
    if (f.kind === 'opt') { setFocus(f); return }
    listRef.current?.querySelector(`[data-pick="${f.key}"]`)?.scrollIntoView({ block: 'center', behavior: 'smooth' })
  }

  // ---- selection + price copy ------------------------------------------
  function toggleOpt(ok: string) {
    setSelected(prev => { const n = new Set(prev); if (n.has(ok)) n.delete(ok); else n.add(ok); return n })
  }
  function toggleGroup(g: Group, on: boolean) {
    setSelected(prev => { const n = new Set(prev); g.options.forEach(o => (on ? n.add(o.key) : n.delete(o.key))); return n })
  }

  function askCopy(g: Group, src: Opt) {
    const allKeys = new Set(groups.flatMap(x => x.options.map(o => o.key)))
    const sel = [...selected].filter(k => allKeys.has(k) && k !== src.key)
    const noneSelected = sel.length === 0
    const targets = noneSelected ? g.options.filter(o => o.key !== src.key).map(o => o.key) : sel
    if (targets.length === 0) { toast.info(t('bulkKirim.copyNothing')); return }
    const byKey = new Map(groups.flatMap(x => x.options.map(o => [o.key, o] as const)))
    const overwrite = targets.filter(k => {
      const o = byKey.get(k)!
      return (o.buy.trim() !== '' && o.buy.trim() !== src.buy.trim()) || (o.sell.trim() !== '' && o.sell.trim() !== src.sell.trim())
    }).length
    if (!noneSelected && overwrite === 0) { applyCopy(src.key, targets); return }
    setCopyAsk({ sourceKey: src.key, targets, overwrite, noneSelected })
  }

  function applyCopy(sourceKey: string, targets: string[]) {
    const src = groups.flatMap(g => g.options).find(o => o.key === sourceKey)
    if (!src) return
    const set = new Set(targets)
    setGroups(prev => prev.map(g => ({ ...g, options: g.options.map(o => (set.has(o.key) ? { ...o, buy: src.buy, sell: src.sell } : o)) })))
    setSelected(new Set())
    setCopyAsk(null)
    toast.success(t('bulkKirim.copied').replace('{n}', String(targets.length)))
  }

  function mergeDup(g: Group, dupKeyOpt: string, intoKey: string) {
    const dup = g.options.find(o => o.key === dupKeyOpt)
    const into = g.options.find(o => o.key === intoKey)
    if (!dup || !into) return
    const a = num(into.qty), b = num(dup.qty)
    const qty = (Number.isFinite(a) ? a : 0) + (Number.isFinite(b) ? b : 0)
    setGroups(prev => prev.map(x => (x.key !== g.key ? x : {
      ...x,
      options: x.options
        .filter(o => o.key !== dupKeyOpt)
        .map(o => (o.key === intoKey ? { ...o, qty: String(Math.round(qty * 1000) / 1000), barcode: o.barcode || dup.barcode } : o)),
    })))
    setSelected(prev => { const n = new Set(prev); n.delete(dupKeyOpt); return n })
    toast.success(t('bulkKirim.merged'))
  }

  // ---- Excel --------------------------------------------------------------
  async function downloadTemplate() {
    const XLSX = await import('xlsx')
    const head = ['Mahsulot', 'Rang', "O'lcham", 'Miqdor', 'Olish narxi', 'Sotuv narxi', 'Shtrix kod', 'Yetkazib beruvchi']
    const p = products[0]
    const sample = p
      ? [
          [p.name, p.colors[0] ?? '', sizesOn ? 'S' : '', 5, 50000, 80000, '', suppliers[0]?.name ?? ''],
          [p.name, p.colors[0] ?? '', sizesOn ? 'M' : '', 7, 50000, 80000, '', suppliers[0]?.name ?? ''],
        ]
      : []
    const ws = XLSX.utils.aoa_to_sheet([head, ...sample])
    ws['!cols'] = [{ wch: 34 }, { wch: 12 }, { wch: 10 }, { wch: 10 }, { wch: 14 }, { wch: 14 }, { wch: 16 }, { wch: 24 }]
    const wb = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(wb, ws, 'Kirim')
    XLSX.writeFile(wb, 'katta_kirim_shablon.xlsx')
  }

  async function importExcel(f: File) {
    try {
      const XLSX = await import('xlsx')
      const wb = XLSX.read(await f.arrayBuffer(), { type: 'array' })
      const data = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[wb.SheetNames[0]], { header: 1, defval: '', raw: true })
      const h = data.findIndex(r => r.some(c => /mahsulot|tovar|товар|product/.test(norm(c))))
      const head = (h >= 0 ? data[h] : []).map(norm)
      const col = (re: RegExp, fb: number) => { const i = head.findIndex(c => re.test(c)); return i >= 0 ? i : fb }
      // Files made from the old template (no barcode column) still import.
      const hasBarcode = head.some(c => /shtrix|штрих|barcode/.test(c))
      const c = {
        product: col(/mahsulot|tovar|товар|product|nomi/, 0), color: col(/rang|цвет|color/, 1), size: col(/o.lcham|razmer|размер|size/, 2),
        qty: col(/miqdor|soni|кол|qty|quantity/, 3), buy: col(/olish|закуп|purchase|kirim narx/, 4), sell: col(/sotuv|продаж|sale|selling/, 5),
        barcode: hasBarcode ? col(/shtrix|штрих|barcode/, 6) : -1, supplier: col(/yetkaz|постав|supplier/, hasBarcode ? 7 : 6),
      }
      const byName = new Map(products.map(p => [norm(p.name), p.id]))
      const bySku = new Map(products.filter(p => p.sku).map(p => [norm(p.sku), p.id]))
      const supByName = new Map(suppliers.map(s => [norm(s.name), s.id]))
      // Rows of one product + supplier become options of one product line.
      const imported: Group[] = []
      const byGroup = new Map<string, Group>()
      let rowsRead = 0
      for (const r of data.slice(h + 1)) {
        if (!r.some(v => String(v ?? '').trim() !== '')) continue
        rowsRead++
        const rawProduct = String(r[c.product] ?? '').trim()
        const rawSupplier = String(r[c.supplier] ?? '').trim()
        const productId = byName.get(norm(rawProduct)) ?? bySku.get(norm(rawProduct)) ?? ''
        const supplierId = rawSupplier ? supByName.get(norm(rawSupplier)) ?? '' : defaultSupplier
        const gKey = `${productId || `?${norm(rawProduct)}`}|${supplierId || `?${norm(rawSupplier)}`}`
        let g = byGroup.get(gKey)
        if (!g) {
          g = {
            key: newKey(), productId, supplierId, options: [],
            rawProduct: productId ? undefined : rawProduct, rawSupplier: rawSupplier && !supplierId ? rawSupplier : undefined,
          }
          byGroup.set(gKey, g)
          imported.push(g)
        }
        g.options.push({
          key: newKey(), color: String(r[c.color] ?? '').trim(), size: String(r[c.size] ?? '').trim(),
          qty: String(r[c.qty] ?? '').trim(), buy: String(r[c.buy] ?? '').trim(), sell: String(r[c.sell] ?? '').trim(),
          barcode: c.barcode >= 0 ? String(r[c.barcode] ?? '').trim() : '',
        })
      }
      if (imported.length === 0) { toast.error(t('bulkKirim.emptyFile')); return }
      setGroups(prev => {
        // Keep what was typed; the empty placeholder line goes.
        const kept = prev.filter(g => g.productId || g.rawProduct || g.options.some(o => !isBlank(o)))
        const out = kept.map(g => ({ ...g, options: [...g.options] }))
        for (const g of imported) {
          const same = g.productId ? out.find(x => x.productId === g.productId && x.supplierId === g.supplierId && !x.rawSupplier) : undefined
          if (same && !g.rawSupplier) same.options = [...same.options.filter(o => !isBlank(o)), ...g.options]
          else out.push(g)
        }
        return out.length ? out : [emptyGroup(defaultSupplier)]
      })
      const missing = imported.filter(g => !g.productId).reduce((s, g) => s + g.options.length, 0)
      toast.success(`${t('bulkKirim.imported')}: ${rowsRead} · ${t('bulkKirim.products')}: ${imported.length}${missing ? ` · ${t('bulkKirim.notMatched')}: ${missing}` : ''}`)
    } catch {
      toast.error(t('prodDilbah.importError'))
    }
  }

  // ---- save -------------------------------------------------------------
  async function save() {
    if (!warehouseId) { toast.error(t('bulkKirim.err.warehouse')); return }
    if (used.length === 0) { toast.error(t('bulkKirim.err.empty')); return }
    if (problems.length > 0) {
      setShowErrors(true)
      const first = problems[0]
      toast.error(`${t('bulkKirim.err.rows')}: ${problems.length} · ${first.text}`)
      goTo(first.focus)
      return
    }
    const lines = used.flatMap(c => c.live.map(o => ({ g: c.g, ...o })))
    const entries = lines.map(({ g, o, qty, buy, sell }) => {
      const p = productById.get(g.productId)!
      const sup = suppliers.find(s => s.id === g.supplierId)
      return {
        product_id: p.id, product_name: p.name, category: p.category,
        size: (sizesOn && sizeOf(p.id, o.size)) || NO_SIZE, color: colorsOn ? colorOf(p.id, o.color) : '',
        quantity: Math.round(qty * 1000) / 1000, purchase_price: buy, selling_price: sell,
        warehouse_id: warehouseId,
        supplier: entryType === 'opening' ? '' : sup?.name ?? '',
        supplier_id: entryType === 'opening' ? null : g.supplierId || null,
        entry_type: entryType, date, note: t('bulkKirim.note'),
      }
    })
    setSaving(true)
    const supabase = createClient()
    const { error } = await supabase.rpc('stock_in', { p_entries: entries as never })
    if (error) { setSaving(false); toast.error(t(branchAwareErrorKey(error.message))); return }
    // Barcodes typed for options: set on the saved variant rows.
    const withBarcode = lines.filter(l => l.o.barcode.trim())
    let barcodeErrors = 0
    if (withBarcode.length) {
      const ids = [...new Set(withBarcode.map(l => l.g.productId))]
      const { data: sizeRows } = await supabase.from('product_sizes').select('id, product_id, size, color, barcode')
        .eq('warehouse_id', warehouseId).in('product_id', ids)
      for (const l of withBarcode) {
        const size = (sizesOn && sizeOf(l.g.productId, l.o.size)) || NO_SIZE
        const color = colorsOn ? colorOf(l.g.productId, l.o.color) : ''
        const ps = (sizeRows ?? []).find(x => x.product_id === l.g.productId && x.size === size && (x.color ?? '') === color)
        if (!ps || ps.barcode === l.o.barcode.trim()) { if (!ps) barcodeErrors++; continue }
        const { error: bErr } = await supabase.rpc('set_product_size_barcode', { p_id: ps.id, p_barcode: l.o.barcode.trim() })
        if (bErr) barcodeErrors++
      }
    }
    setSaving(false)
    toast.success(`${t('kirim.toasts.addSuccess')}: ${t('catalogAudit.savedLines').replace('{lines}', String(entries.length)).replace('{qty}', formatQty(entries.reduce((a, e) => a + e.quantity, 0))).replace(' {unit}', '')}`)
    if (barcodeErrors) toast.warning(`${t('bulkKirim.barcodeErrors')}: ${barcodeErrors}`)
    router.push(fromOpening ? '/boshlangich-qoldiq' : '/kirim')
  }

  if (loading) return <div className="flex h-48 items-center justify-center"><Loader2 className="h-5 w-5 animate-spin text-gray-400" /></div>

  const purchase = entryType === 'purchase'
  // Option grid columns (md and up); on phones each option is a small card.
  const optCols = [
    '28px',
    colorsOn ? 'minmax(90px,1fr)' : '',
    sizesOn ? 'minmax(70px,0.8fr)' : '',
    'minmax(70px,0.7fr)',
    'minmax(96px,1fr)',
    'minmax(130px,1.2fr)',
    'minmax(110px,1fr)',
    '32px',
  ].filter(Boolean).join(' ')
  const lbl = 'mb-0.5 block text-[11px] text-gray-400 dark:text-gray-500 md:hidden'
  const copyAskBuy = copyAsk ? groups.flatMap(g => g.options).find(o => o.key === copyAsk.sourceKey) : undefined

  return (
    <div className="space-y-4 pb-6">
      <div className="flex flex-wrap items-center gap-3">
        <Link href="/kirim" className="inline-flex items-center gap-1.5 text-sm text-gray-600 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100">
          <ArrowLeft className="h-4 w-4" /> {t('plDoc.back')}
        </Link>
        <h1 className="sr-only">{t('bulkKirim.title')}</h1>
      </div>

      <div className="rounded-xl border border-gray-100 dark:border-gray-800 bg-white dark:bg-gray-900 p-4 shadow-sm">
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <label className="block">
            <span className="mb-1 block text-[13px] font-medium text-gray-700 dark:text-gray-300">{t('bulkKirim.warehouse')} *</span>
            <select value={warehouseId} onChange={e => setWarehouseId(e.target.value)} className={cn(cell, 'h-9')}>
              {warehouses.length === 0 && <option value="">{t('bulkKirim.noWarehouse')}</option>}
              {warehouses.map(w => <option key={w.id} value={w.id}>{warehouseLabel(w)}</option>)}
            </select>
          </label>
          <label className="block">
            <span className="mb-1 block text-[13px] font-medium text-gray-700 dark:text-gray-300">{t('bulkKirim.date')}</span>
            <DateInput value={date} max={localYmd()} onChange={e => setDate(e.target.value)} className={cn(cell, 'h-9')} />
          </label>
          <div>
            <span className="mb-1 block text-[13px] font-medium text-gray-700 dark:text-gray-300">{t('kirimEntry.type')}</span>
            <div className="inline-flex rounded-lg border border-gray-200 dark:border-gray-700 p-0.5">
              {(['purchase', 'opening'] as const).map(k => (
                <button key={k} type="button" onClick={() => setEntryType(k)}
                  className={cn('h-8 rounded-md px-3 text-sm font-medium', entryType === k ? 'bg-blue-600 text-white' : 'text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-800')}>
                  {t(k === 'purchase' ? 'bulkKirim.purchase' : 'bulkKirim.opening')}
                </button>
              ))}
            </div>
          </div>
          {purchase && (
            <div>
              <span className="mb-1 block text-[13px] font-medium text-gray-700 dark:text-gray-300">{t('bulkKirim.defaultSupplier')}</span>
              <SearchSelect options={supplierOptions} value={defaultSupplier}
                onChange={v => { setDefaultSupplier(v); setGroups(prev => prev.map(g => (g.supplierId ? g : { ...g, supplierId: v, rawSupplier: undefined }))) }}
                placeholder={t('bulkKirim.supplierPh')} />
            </div>
          )}
        </div>

        <div className="mt-4 flex flex-wrap items-center gap-2">
          <button type="button" onClick={() => { void downloadTemplate() }}
            className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-gray-200 dark:border-gray-700 px-3 text-sm font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800">
            <Download className="h-4 w-4 text-gray-400" /> {t('bulkKirim.template')}
          </button>
          <button type="button" onClick={() => fileRef.current?.click()}
            className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-gray-200 dark:border-gray-700 px-3 text-sm font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800">
            <FileSpreadsheet className="h-4 w-4 text-gray-400" /> {t('bulkKirim.importBtn')}
          </button>
          <input ref={fileRef} type="file" accept=".xlsx,.xls,.csv" className="hidden" onChange={e => { const f = e.target.files?.[0]; if (f) void importExcel(f); e.target.value = '' }} />
          <span className="text-[12px] text-gray-400">{t('bulkKirim.templateHint')}</span>
        </div>
      </div>

      <div ref={listRef} className="rounded-xl border border-gray-100 dark:border-gray-800 bg-white dark:bg-gray-900 shadow-sm">
        {checked.map((c, gi) => {
          const { g } = c
          const p = productById.get(g.productId)
          // Offered sizes: the product's variants, the set of its size type (own, else group, else shop default) and,
          // unless it uses one of the firm's own sets, the firm's own sets too (so a freshly made set is always reachable).
          const sizeType = effectiveSizeType(settings.retail, p?.sizeType, groupSizeTypes.get(p?.category ?? '') ?? null)
          const sizeList = uniqueSizes([
            ...(variantSizes.get(g.productId) ?? []),
            ...getSizesForType(sizeType),
            ...(isCustomSizeType(sizeType) ? [] : settings.retail.customSizeSets.flatMap(cs => cs.sizes)),
          ])
          const colorList = p?.colors ?? []
          const selCount = g.options.filter(o => selected.has(o.key)).length
          const allSel = g.options.length > 0 && selCount === g.options.length
          const groupBad = showErrors && c.used && c.groupErr.length > 0
          return (
            <div key={g.key} className={cn('border-b border-gray-100 dark:border-gray-800 last:border-b-0 px-3 py-3', groupBad && 'bg-red-50/40 dark:bg-red-500/5')}>
              {/* product line */}
              <div className="flex flex-wrap items-start gap-2">
                <div className="flex h-9 items-center gap-2">
                  <input type="checkbox" className={checkbox} checked={allSel} disabled={g.options.length === 0}
                    ref={el => { if (el) el.indeterminate = selCount > 0 && !allSel }}
                    onChange={e => toggleGroup(g, e.target.checked)}
                    title={t('bulkKirim.selectAll')} aria-label={t('bulkKirim.selectAll')} />
                  <span className="w-5 text-right text-[13px] tabular-nums text-gray-400">{gi + 1}</span>
                </div>
                <div data-pick={g.key} className={cn('min-w-[200px] flex-1 basis-[240px] rounded-lg', showErrors && c.used && !g.productId && 'ring-2 ring-red-400/70')}>
                  <SearchSelect options={productOptions} value={g.productId} onChange={v => chooseProduct(g.key, v)} placeholder={t('bulkKirim.productPh')} />
                  {g.rawProduct && !g.productId && <p className="mt-0.5 text-[11.5px] text-red-600">{t('bulkKirim.notFound')}: «{g.rawProduct}»</p>}
                </div>
                {purchase && (
                  <div className="min-w-[180px] flex-1 basis-[200px] sm:max-w-[260px]">
                    <SearchSelect options={supplierOptions} value={g.supplierId} onChange={v => patchGroup(g.key, { supplierId: v, rawSupplier: undefined })} placeholder={t('bulkKirim.supplierPh')} />
                    {g.rawSupplier && !g.supplierId && <p className="mt-0.5 text-[11.5px] text-red-600">{t('bulkKirim.notFound')}: «{g.rawSupplier}»</p>}
                  </div>
                )}
                <div className="flex h-9 items-center gap-2 text-[12.5px] text-gray-500 dark:text-gray-400 tabular-nums">
                  {c.live.length > 0 && (
                    <span className="whitespace-nowrap">
                      {`${t('bulkKirim.optionsN').replace('{n}', String(c.live.length))} · ${c.qty.toLocaleString('ru-RU')} ${t('bulkKirim.pcs')} · ${money(c.sum)} ${getBaseCurrency() === 'USD' ? '$' : "so'm"}`}
                    </span>
                  )}
                </div>
                <div className="ml-auto flex h-9 items-center gap-1">
                  <button type="button" onClick={() => addOption(g.key)} disabled={!g.productId && !g.rawProduct}
                    className="inline-flex h-8 items-center gap-1 rounded-lg border border-gray-200 dark:border-gray-700 px-2.5 text-[13px] font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800 disabled:opacity-40">
                    <Plus className="h-3.5 w-3.5" /> {t('bulkKirim.addOption')}
                  </button>
                  <button type="button" onClick={() => removeGroup(g.key)} aria-label={t('plDoc.remove')} title={t('plDoc.remove')}
                    className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-red-500 hover:bg-red-50 dark:hover:bg-red-500/10">
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
              {groupBad && <p className="mt-1 pl-14 text-[11.5px] text-red-600">{c.groupErr.join(', ')}</p>}

              {/* options */}
              {g.options.length > 0 && (
                <div className="mt-2 ml-3 space-y-1.5 border-l-2 border-gray-200 dark:border-gray-700 pl-3 md:ml-10">
                  <div className="hidden gap-2 px-1 text-[11.5px] font-medium text-gray-400 dark:text-gray-500 md:grid" style={{ gridTemplateColumns: optCols }}>
                    <span />
                    {colorsOn && <span>{t('bulkKirim.col.color')}</span>}
                    {sizesOn && <span>{t('bulkKirim.col.size')}{groups.some(g => !g.productId || sizeRequired(g.productId)) ? ' *' : ''}</span>}
                    <span>{t('bulkKirim.col.qty')} *</span>
                    <span>{t('bulkKirim.col.buy')}</span>
                    <span>{t('bulkKirim.col.sell')}</span>
                    <span>{t('bulkKirim.col.barcode')}</span>
                    <span />
                  </div>
                  {c.opts.map(oc => {
                    const { o } = oc
                    const show = showErrors || (!oc.blank && (o.qty.trim() !== '' || o.size.trim() !== ''))
                    const err = (f: Field) => !oc.blank && show && !!oc.bad[f]
                    const dup = !oc.blank && !!oc.dupOf
                    const inp = (f: Field, extra?: string) => ({
                      'data-f': `${o.key}-${f}`,
                      value: o[f],
                      onChange: (e: React.ChangeEvent<HTMLInputElement>) => patchOpt(g.key, o.key, { [f]: e.target.value } as Partial<Opt>),
                      onKeyDown: (e: React.KeyboardEvent<HTMLInputElement>) => onOptEnter(e, g, o, f),
                      className: cn(cell, extra, err(f) && badCell, dup && (f === 'color' || f === 'size') && 'border-amber-400 dark:border-amber-500/70'),
                    })
                    return (
                      <Fragment key={o.key}>
                        <div className={cn('grid grid-cols-2 gap-2 rounded-lg p-1 sm:grid-cols-3 md:items-center md:[grid-template-columns:var(--opt-cols)]', selected.has(o.key) && 'bg-gray-50 dark:bg-gray-800/60')}
                          style={{ ['--opt-cols' as string]: optCols }}>
                          <div className="col-span-2 flex items-center justify-between sm:col-span-3 md:col-span-1 md:justify-center">
                            <input type="checkbox" className={checkbox} checked={selected.has(o.key)} onChange={() => toggleOpt(o.key)} aria-label={t('bulkKirim.selectOption')} />
                            <button type="button" onClick={() => removeOption(g.key, o.key)} aria-label={t('plDoc.remove')}
                              className="inline-flex h-7 w-7 items-center justify-center rounded-lg text-gray-400 hover:bg-red-50 hover:text-red-500 dark:hover:bg-red-500/10 md:hidden">
                              <X className="h-3.5 w-3.5" />
                            </button>
                          </div>
                          {colorsOn && (
                            <label className="block">
                              <span className={lbl}>{t('bulkKirim.col.color')}</span>
                              <OptionCombo options={colorList} onPick={v => patchOpt(g.key, o.key, { color: v })} {...inp('color')} />
                            </label>
                          )}
                          {sizesOn && (
                            <label className="block">
                              <span className={lbl}>{t('bulkKirim.col.size')}{sizeRequired(g.productId) ? ' *' : ''}</span>
                              <OptionCombo options={sizeList} onPick={v => patchOpt(g.key, o.key, { size: v })} {...inp('size')} />
                            </label>
                          )}
                          <label className="block">
                            <span className={lbl}>{t('bulkKirim.col.qty')} *</span>
                            <div className="flex items-center gap-1">
                              <input inputMode="decimal" enterKeyHint="next" {...inp('qty', 'text-right tabular-nums')} />
                              {p && p.unit !== 'dona' && <span className="shrink-0 text-[11.5px] text-gray-400">{unitLabel(p.unit, language)}</span>}
                            </div>
                            {p?.pack && (
                              <span className="mt-1 flex items-center gap-1 text-[11.5px] text-gray-400" title={t('settings.shop.tile.boxesHint')}>
                                <input inputMode="numeric" placeholder="0"
                                  value={(() => { const q = num(o.qty); const b = q / p.pack.boxM2; return Number.isFinite(b) && b > 0 && Math.abs(b - Math.round(b)) < 1e-6 ? String(Math.round(b)) : '' })()}
                                  onChange={e => { const b = Number(e.target.value.replace(/\D/g, '')); patchOpt(g.key, o.key, { qty: b > 0 ? String(roundQty(b * p.pack!.boxM2)) : '' }) }}
                                  className={cn(cell, 'h-6 w-14 text-right tabular-nums')} />
                                {t('settings.shop.tile.box')}
                              </span>
                            )}
                            {p?.pack && num(o.qty) > 0 && <span className="block text-[11px] text-gray-400 tabular-nums">{formatPack(num(o.qty), p.pack, { box: t('settings.shop.tile.box'), pcs: t('settings.shop.tile.pcs'), m2: unitLabel(p.unit, language) })}</span>}
                          </label>
                          <label className="block">
                            <span className={lbl}>{t('bulkKirim.col.buy')}</span>
                            <input inputMode="decimal" placeholder={listBuyOf(g.supplierId, g.productId)?.toString()} {...inp('buy', 'text-right tabular-nums')} />
                          </label>
                          <div>
                            <span className={lbl}>{t('bulkKirim.col.sell')}</span>
                            <div className="flex items-center gap-1">
                              <input inputMode="decimal" placeholder={t('bulkKirim.keep')} {...inp('sell', 'text-right tabular-nums')} />
                              <button type="button" onClick={() => askCopy(g, o)} title={t('bulkKirim.copyPrice')} aria-label={t('bulkKirim.copyPrice')}
                                className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-gray-200 dark:border-gray-700 text-gray-500 dark:text-gray-400 hover:bg-gray-50 hover:text-gray-900 dark:hover:bg-gray-800 dark:hover:text-gray-100">
                                <Copy className="h-3.5 w-3.5" />
                              </button>
                            </div>
                          </div>
                          <label className="block">
                            <span className={lbl}>{t('bulkKirim.col.barcode')}</span>
                            <input placeholder={t('bulkKirim.auto')} {...inp('barcode', 'tabular-nums')} />
                          </label>
                          <div className="hidden md:flex md:justify-center">
                            <button type="button" onClick={() => removeOption(g.key, o.key)} aria-label={t('plDoc.remove')} title={t('plDoc.remove')}
                              className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-gray-400 hover:bg-red-50 hover:text-red-500 dark:hover:bg-red-500/10">
                              <X className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        </div>
                        {(dup || (show && !oc.blank && Object.keys(oc.bad).length > 0)) && (
                          <div className="flex flex-wrap items-center gap-2 px-1 pb-1 text-[11.5px] md:pl-10">
                            {show && Object.keys(oc.bad).length > 0 && <span className="text-red-600">{Object.values(oc.bad).join(', ')}</span>}
                            {dup && (
                              <span className="inline-flex items-center gap-2 text-amber-700 dark:text-amber-400">
                                {t('bulkKirim.dupWarn')}
                                <button type="button" onClick={() => mergeDup(g, o.key, oc.dupOf)}
                                  className="inline-flex h-6 items-center gap-1 rounded-md border border-amber-300 dark:border-amber-500/50 px-2 font-medium hover:bg-amber-50 dark:hover:bg-amber-500/10">
                                  <Merge className="h-3 w-3" /> {t('bulkKirim.merge')}
                                </button>
                              </span>
                            )}
                          </div>
                        )}
                      </Fragment>
                    )
                  })}
                  <button type="button" onClick={() => addOption(g.key)}
                    className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-[12.5px] font-medium text-gray-500 dark:text-gray-400 hover:bg-gray-100 hover:text-gray-900 dark:hover:bg-gray-800 dark:hover:text-gray-100">
                    <Plus className="h-3.5 w-3.5" /> {t('bulkKirim.addOption')}
                  </button>
                </div>
              )}
            </div>
          )
        })}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-gray-100 dark:border-gray-800 p-2">
          <button type="button" onClick={addGroup}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg px-3 text-sm font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-800">
            <Plus className="h-4 w-4" /> {t('bulkKirim.addRow')}
          </button>
          <span className="hidden px-2 text-[12px] text-gray-400 md:inline">{t('bulkKirim.enterHint')}</span>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-gray-100 dark:border-gray-800 bg-white dark:bg-gray-900 px-4 py-3 shadow-sm">
        <p className="text-sm text-gray-600 dark:text-gray-400">
          {t('bulkKirim.products')}: <b className="tabular-nums text-gray-900 dark:text-gray-100">{used.length}</b>
          {' · '}{t('bulkKirim.options')}: <b className="tabular-nums text-gray-900 dark:text-gray-100">{totalOptions}</b>
          {' · '}{t('bulkKirim.col.qty')}: <b className="tabular-nums text-gray-900 dark:text-gray-100">{totalQty.toLocaleString('ru-RU')}{totalUnit ? ` ${totalUnit}` : ''}</b>
          {' · '}{t('bulkKirim.sum')}: <b className="tabular-nums text-gray-900 dark:text-gray-100">{money(totalSum)} {getBaseCurrency() === 'USD' ? '$' : "so'm"}</b>
          {showErrors && problems.length > 0 && <span className="ml-2 text-red-600">{t('bulkKirim.err.rows')}: {problems.length}</span>}
        </p>
        {(!warehouseId || used.length === 0) && (
          <p className="ml-auto text-xs text-amber-600 dark:text-amber-400">{t('ux.missing').replace('{list}', [!warehouseId && t('ux.mWarehouse'), used.length === 0 && t('ux.mProducts')].filter(Boolean).join(', '))}</p>
        )}
        <button type="button" onClick={() => { void save() }} disabled={saving || used.length === 0}
          className="inline-flex h-9 items-center gap-2 rounded-lg bg-slate-900 hover:bg-slate-800 px-5 text-sm font-medium text-white disabled:opacity-50">
          {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />} {t('common.save')}
        </button>
      </div>
      {showErrors && problems.length > 0 && (
        <div className="rounded-xl border border-red-200 dark:border-red-500/30 bg-red-50/60 dark:bg-red-500/5 px-4 py-2 text-[12.5px] text-red-700 dark:text-red-400">
          <ul className="space-y-0.5">
            {problems.slice(0, 8).map((pr, i) => (
              <li key={i}>
                <button type="button" className="text-left hover:underline" onClick={() => goTo(pr.focus)}>{pr.text}</button>
              </li>
            ))}
            {problems.length > 8 && <li>… +{problems.length - 8}</li>}
          </ul>
        </div>
      )}

      <Dialog open={!!copyAsk} onOpenChange={o => { if (!o) setCopyAsk(null) }}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{t('bulkKirim.copyTitle')}</DialogTitle>
          </DialogHeader>
          {copyAsk && (
            <div className="space-y-2 text-sm text-gray-600 dark:text-gray-300">
              <p>
                {t(copyAsk.noneSelected ? 'bulkKirim.copyToProduct' : 'bulkKirim.copyToSelected')
                  .replace('{buy}', copyAskBuy?.buy.trim() ? money(num(copyAskBuy.buy)) : '—')
                  .replace('{sell}', copyAskBuy?.sell.trim() ? money(num(copyAskBuy.sell)) : '—')
                  .replace('{n}', String(copyAsk.targets.length))}
              </p>
              {copyAsk.overwrite > 0 && <p className="text-amber-700 dark:text-amber-400">{t('bulkKirim.copyOverwrite').replace('{n}', String(copyAsk.overwrite))}</p>}
            </div>
          )}
          <DialogFooter>
            <button type="button" onClick={() => setCopyAsk(null)}
              className="inline-flex h-9 items-center rounded-lg border border-gray-200 dark:border-gray-700 px-4 text-sm font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800">
              {t('bulkKirim.cancel')}
            </button>
            <button type="button" autoFocus onClick={() => { if (copyAsk) applyCopy(copyAsk.sourceKey, copyAsk.targets) }}
              className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 px-4 text-sm font-medium text-white">
              <Copy className="h-3.5 w-3.5" /> {t('bulkKirim.copyApply')}
            </button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
