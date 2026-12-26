'use client'

import { SellerSelect } from '@/components/sales/SellerSelect'
import { SupplierCell, SupplierLines, supplierFields, supplierMissing, useSaleSuppliers, useSupplierText, type LineSuppliers } from '@/components/sales/SupplierLines'
import { NumberInput } from '@/components/ui/NumberInput'
import { sizeLabel } from '@/lib/sizes'
import { useProductUnits } from '@/lib/useProductUnits'
import { PayTypePicker, emptySplit, splitFor, type PayType, type SplitText } from '@/components/sales/PayTypePicker'
// Qo'lda sotuv: a retail sale entered from the back office without the POS
// (paper receipts, phone orders, backdated sales). Date + time (default now),
// branch (owner/admin on "All branches" in a multi-branch firm), customer with
// the current nasiya balance, lines (product search by name / barcode / SKU,
// size with the branch stock, qty, editable unit price prefilled from the list
// price or the customer's price list, line discount %) and a note at the
// bottom. No payment block: a sale to a customer goes to their nasiya (paid
// later through customer payments), a walk-in sale is cash.
// ?customer=<id> (customer drawer / sales history) preselects the customer.
// Saves through create_manual_sale only; the form is autosaved locally as a
// draft (useFormDraft) and reset after a successful save for the next entry.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { Info, Loader2, Trash2 } from 'lucide-react'
import type { SupabaseClient } from '@supabase/supabase-js'
import { toast } from '@/lib/toast'
import { createClient } from '@/lib/supabase/client'
import { fetchAllRows } from '@/lib/supabase/helpers'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { useCurrency } from '@/lib/currency/CurrencyContext'
import { useSession } from '@/lib/session/SessionContext'
import { useIsMultiBranch, useWriteBranchId } from '@/lib/session/useBranch'
import { eqBranch } from '@/lib/branchStock'
import { computeListPrice, mapPriceList, type PriceList, type PriceListRow } from '@/lib/price-lists'
import { localYmd } from '@/lib/utils/date'
import { formatPhone } from '@/lib/utils/formatters'
import { cn } from '@/lib/utils'
import { useFormDraft } from '@/lib/useFormDraft'
import { withDefaultPermissions, type Permissions } from '@/lib/permissions'
import { untypedRpc } from '@/lib/approvals'
import {
  MANUAL_SALE_MAX_LINES, MANUAL_SALE_RPC, saleBackdateDays, isManualSaleMissing, lineTotal, manualSaleError, numIn, splitMatches,
  parseManualSaleResult, round2, splitItems, type ManualSalePayload, type PaymentSplit,
} from '@/lib/manual-sale'
import { SearchSelect } from '@/components/ui/SearchSelect'
import { CustomerPaymentDialog, useCanAcceptCustomerPayment } from '@/components/customers/CustomerPaymentDialog'
import { BranchSelect } from '@/components/filiallar/BranchSelect'
import { DraftBanner } from '@/components/production/DraftBanner'
import { missingReason } from '@/components/production/PickerHints'
import { confirmAction } from '@/lib/confirm'
import { docEditErrorKey } from '@/lib/retailDocActions'
import {
  BackLink, FormFooter, NoteField, TotalsBox, prodCardCls, prodFieldCls, prodLabelCls, secondaryBtnCls,
  thCls, thRightCls, tdCls,
} from '@/components/production/ProdKit'

import { formatQty, isValidQty, roundQty } from '@/lib/qty'
import { useSettings } from '@/lib/useSettings'
import { useFeatures } from '@/lib/features'
import { SaleServiceButton, SaleServiceRows, servicesInvalid, servicesPayload, servicesTotal, useSaleServiceOptions, useServiceText, type SaleServicesValue } from '@/components/sales/SaleServices'
import { parseFatBatch } from '@/lib/fatBatch'
import { DateInput } from '@/components/ui/date-input'
type Client = SupabaseClient

// pos_catalog / pos_lookups aren't in the generated Database types.
async function callRpc<T>(supabase: Client, fn: string, args?: Record<string, unknown>): Promise<{ data: T | null; error: unknown }> {
  const { data, error } = await untypedRpc(supabase as never, fn, args)
  return { data: (data as T | null) ?? null, error }
}

interface CatalogProduct { id: string; name: string; sku: string | null; price: number; status: string }
interface CatalogSize {
  id: string; product_id: string; size: string; color: string | null; stock: number
  purchase_price: number; selling_price: number; sku: string | null
}

/** One sellable variant (product + size + color) of the branch; rows = its warehouse rows. */
interface Variant {
  id: string
  productId: string
  size: string
  color: string
  stock: number
  price: number
  purchasePrice: number
  sku: string
  rows: { id: string; stock: number }[]
}

interface ProductOption { id: string; name: string; sku: string; variants: Variant[]; stock: number }

interface CustomerLite { id: string; name: string; phone: string; priceListId: string | null }
interface CustomerDbRow { id: string; full_name: string; phone: string | null; price_list_id?: string | null }

interface Line {
  key: string
  productId: string
  /** Variant id ('' until a size is picked). */
  variantId: string
  qty: string
  price: string
  discount: string
  /** Fat-% module: price of 1 % fat per kg; price = batch fat % x this. */
  fatPrice?: string
}

/** Sale being edited (?edit=<id>). */
interface EditSale {
  tx: {
    id: string; number: number | null; customer_id: string | null; branch_id: string | null; created_at: string
    note: string | null; payment_method: string | null; payment_breakdown: Record<string, number | string> | null
    total_amount: number; status: string
  }
  items: { product_size_id: string | null; quantity: number; price: number; is_gift: boolean | null }[]
}

/** The edited sale keeps its way of payment: each part as it was, the largest absorbs the new total. */
function editPayment(tx: EditSale['tx'], total: number): PaymentSplit {
  const n = (v: unknown) => Number(v) || 0
  const bd = tx.payment_breakdown
  const parts: PaymentSplit = bd
    ? { cash: n(bd.cash), card: n(bd.card) + n(bd.click) + n(bd.payme), transfer: n(bd.transfer), debt: n(bd.debt) }
    : tx.payment_method === 'Nasiya' ? { cash: 0, card: 0, transfer: 0, debt: n(tx.total_amount) }
      : tx.payment_method === "O'tkazma" ? { cash: 0, card: 0, transfer: n(tx.total_amount), debt: 0 }
        : tx.payment_method && tx.payment_method !== 'Naqd' ? { cash: 0, card: n(tx.total_amount), transfer: 0, debt: 0 }
          : { cash: n(tx.total_amount), card: 0, transfer: 0, debt: 0 }
  const keys = ['cash', 'card', 'transfer', 'debt'] as const
  const big = keys.reduce((a, k) => (parts[k] > parts[a] ? k : a), 'cash' as typeof keys[number])
  const out = { ...parts }
  // Shrink the other parts first if the new total is smaller than them.
  let rest = total
  for (const k of keys) {
    if (k === big) continue
    out[k] = round2(Math.min(out[k], Math.max(0, rest)))
    rest = round2(rest - out[k])
  }
  out[big] = round2(Math.max(0, rest))
  return out
}

interface ManualSaleDraft {
  date: string; time: string; branchId: string; customerId: string; lines: Line[]; note: string
}

const pad = (n: number) => String(n).padStart(2, '0')
const nowHm = () => { const d = new Date(); return `${pad(d.getHours())}:${pad(d.getMinutes())}` }
/** Empty money / percent fields count as 0. */
const toInput = (n: number) => (Number.isFinite(n) && n !== 0 ? String(round2(n)) : '')
const optNum = (v: string) => (v.trim() ? numIn(v) : 0)

function localIso(date: string, time: string): string {
  const d = new Date(`${date}T${time || '00:00'}:00`)
  return Number.isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString()
}

const variantLabel = (v: Variant) => [sizeLabel(v.size), v.color].filter(Boolean).join(' · ')
/** One variant with neither size nor colour (piece goods): nothing to choose. */
const isPlain = (vs: Variant[]) => vs.length === 1 && !variantLabel(vs[0])

function addDaysYmd(ymd: string, days: number): string {
  const [y, m, d] = ymd.split('-').map(Number)
  const dt = new Date(y, m - 1, d + days)
  return `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}`
}

let lineSeq = 0
const newKey = () => `l${Date.now().toString(36)}${(lineSeq++).toString(36)}`

export default function ManualSalePage() {
  const { t } = useLanguage()
  // Fat-% batches (Sozlamalar -> Do'kon turi): "Jir narxi" column, 1 kg price = batch % x jir narxi.
  const { settings: shopSettings } = useSettings()
  const { features } = useFeatures()
  const buyPriceOnly = !!features.buy_price
  const fatOn = shopSettings.retail.fatBatches
  const { formatPrice } = useCurrency()
  const router = useRouter()
  const { loading: sessionLoading, branches, canSeeAllBranches, activeBranchId, profile } = useSession()
  const multiBranch = useIsMultiBranch()
  const writeBranchId = useWriteBranchId()
  const activeBranches = branches.filter(b => b.isActive)
  const isOwnerAdmin = profile?.role === 'owner' || profile?.role === 'admin'
  // Mirrors create_manual_sale: owner/admin or 'pos' may sell; a debt part
  // needs owner/admin or 'nasiya' (the RPC re-checks both).
  const perms = withDefaultPermissions(profile?.permissions as Partial<Permissions> | null)
  const canSell = sessionLoading || isOwnerAdmin || perms.pos
  const canDebt = isOwnerAdmin || perms.nasiya

  // ─── Form state ──────────────────────────────────────────────────────────
  const [date, setDate] = useState('')
  const [time, setTime] = useState('')
  const [pickedBranchId, setPickedBranchId] = useState('')
  const [customerId, setCustomerId] = useState('')
  const [lines, setLines] = useState<Line[]>([])
  const [note, setNote] = useState('')
  const [sellerId, setSellerId] = useState('')
  const { labelOf: unitOfProduct } = useProductUnits()
  // Chosen payment type (firms with salePickSellerPay); '' = by the customer: credit, else cash.
  const [payChoice, setPayChoice] = useState<PayType | ''>('')
  const [split, setSplit] = useState<SplitText>(emptySplit)
  const [saving, setSaving] = useState(false)
  const [rpcMissing, setRpcMissing] = useState(false)
  const [paramsRead, setParamsRead] = useState(false)
  const [prefilled, setPrefilled] = useState(false)
  // ?edit=<transaction id>: the form edits that sale (update_sale, owner/admin).
  const [editId, setEditId] = useState<string | null>(null)
  const saleSuppliers = useSaleSuppliers()
  const supplierText = useSupplierText()
  const [lineSuppliers, setLineSuppliers] = useState<LineSuppliers>({})
  // "Olish narxi bilan" firms: supplier picked on each line, in place of the line discount.
  const supplierCol = buyPriceOnly && !editId && saleSuppliers.length > 0
  // Module "Sotuvda xizmat": Dostavka / O'rnatib berish lines, paid in cash and paid out to the executor.
  const serviceOptions = useSaleServiceOptions()
  const serviceText = useServiceText()
  const [services, setServices] = useState<SaleServicesValue>({})
  const serviceOn = !editId && serviceOptions.length > 0
  const servicesSum = serviceOn ? servicesTotal(services) : 0
  const [editSale, setEditSale] = useState<EditSale | null>(null)
  const [editLinesBuilt, setEditLinesBuilt] = useState(false)
  // "To'lov qabul qilish" from the saved-sale toast (customer of that sale).
  const canPay = useCanAcceptCustomerPayment()
  const [payFor, setPayFor] = useState<string | null>(null)

  // Branch picker only for owner/admin on "All branches" in a multi-branch firm.
  const showBranchPicker = multiBranch && canSeeAllBranches && activeBranchId === null
  const pickedValid = !!pickedBranchId && activeBranches.some(b => b.id === pickedBranchId)
  const branchId: string | null = showBranchPicker ? (pickedValid ? pickedBranchId : null) : writeBranchId

  // Client clock and ?customer=<id> only on the client.
  useEffect(() => {
    setDate(localYmd())
    setTime(nowHm())
    const c = new URLSearchParams(window.location.search).get('customer')
    if (c) { setCustomerId(c); setPrefilled(true) }
    const e = new URLSearchParams(window.location.search).get('edit')
    if (e) { setEditId(e); setPrefilled(true) }
    setParamsRead(true)
  }, [])

  // Edit mode: the sale header + lines; lines are built once the branch catalog is loaded.
  useEffect(() => {
    if (!editId) return
    let cancelled = false
    const supabase = createClient()
    Promise.all([
      supabase.from('transactions').select('id, number, customer_id, branch_id, created_at, note, payment_method, payment_breakdown, total_amount, status').eq('id', editId).maybeSingle(),
      supabase.from('transaction_items').select('product_size_id, quantity, price, is_gift').eq('transaction_id', editId),
    ]).then(([tx, items]) => {
      if (cancelled) return
      if (tx.error || !tx.data) { toast.error(t('docEdit.err.notFound')); return }
      const d = tx.data as unknown as EditSale['tx']
      const at = new Date(d.created_at)
      setDate(localYmd(at))
      setTime(`${pad(at.getHours())}:${pad(at.getMinutes())}`)
      setCustomerId(d.customer_id ?? '')
      setNote(d.note ?? '')
      if (d.branch_id) setPickedBranchId(d.branch_id)
      setEditSale({ tx: d, items: (items.data ?? []) as EditSale['items'] })
    })
    return () => { cancelled = true }
  }, [editId, t])

  // ─── Reference data: branch catalog, customers, price lists ─────────────
  const [variants, setVariants] = useState<Variant[]>([])
  const [products, setProducts] = useState<CatalogProduct[]>([])
  const [customers, setCustomers] = useState<CustomerLite[]>([])
  const [priceLists, setPriceLists] = useState<PriceList[]>([])
  const [plOverrides, setPlOverrides] = useState<Map<string, number>>(new Map())
  const [refsLoading, setRefsLoading] = useState(true)

  const loadRefs = useCallback(async (bid: string | null) => {
    const supabase = createClient() as unknown as Client
    type Catalog = { products: CatalogProduct[]; sizes: CatalogSize[] }
    type Lookups = {
      customers: CustomerDbRow[]
      price_lists: PriceListRow[]
      price_list_items: { price_list_id: string; product_size_id: string; price: number }[]
    }
    const [cat, look] = await Promise.all([
      callRpc<Catalog>(supabase, 'pos_catalog', { p_branch_id: bid }).then(async r =>
        (r.error || !r.data) && !multiBranch ? callRpc<Catalog>(supabase, 'pos_catalog') : r),
      callRpc<Lookups>(supabase, 'pos_lookups', { p_branch_id: bid }).then(async r =>
        (r.error || !r.data) && !multiBranch ? callRpc<Lookups>(supabase, 'pos_lookups') : r),
    ])

    let prodRows: CatalogProduct[] = cat.data?.products ?? []
    let sizeRows: CatalogSize[] = cat.data?.sizes ?? []
    if (cat.error || !cat.data) {
      const [p, s] = await Promise.all([
        fetchAllRows((from, to) => supabase.from('products').select('id, name, sku, price, status').eq('status', 'active').order('id').range(from, to)),
        fetchAllRows((from, to) => eqBranch(supabase.from('product_sizes').select('id, product_id, size, color, stock, purchase_price, selling_price, sku'), bid).order('id').range(from, to)),
      ])
      prodRows = p.data as CatalogProduct[]
      sizeRows = s.data as CatalogSize[]
    }

    let custRows: CustomerDbRow[] = look.data?.customers ?? []
    if (look.error || !look.data) {
      const [c, l, i] = await Promise.all([
        fetchAllRows((from, to) => eqBranch(supabase.from('customers').select('id, full_name, phone, price_list_id'), bid).order('id').range(from, to)),
        supabase.from('price_lists').select('id, name, base, adjust_percent, rounding, is_active'),
        fetchAllRows<{ price_list_id: string; product_size_id: string; price: number }>((from, to) =>
          supabase.from('price_list_items').select('price_list_id, product_size_id, price').order('product_size_id').range(from, to)),
      ])
      custRows = c.data as CustomerDbRow[]
      setPriceLists(((l.data ?? []) as PriceListRow[]).map(mapPriceList))
      setPlOverrides(new Map(i.data.map(x => [`${x.price_list_id}|${x.product_size_id}`, Number(x.price)])))
    } else {
      setPriceLists((look.data.price_lists ?? []).map(mapPriceList))
      setPlOverrides(new Map((look.data.price_list_items ?? []).map(x => [`${x.price_list_id}|${x.product_size_id}`, Number(x.price)])))
    }

    // Merge the warehouse rows of one variant (same product + size + color).
    const prodById = new Map(prodRows.map(p => [p.id, p]))
    const byVariant = new Map<string, CatalogSize[]>()
    for (const s of sizeRows) {
      if (!prodById.has(s.product_id)) continue
      const k = `${s.product_id}|${s.size}|${s.color ?? ''}`
      const list = byVariant.get(k)
      if (list) list.push(s)
      else byVariant.set(k, [s])
    }
    const next: Variant[] = []
    for (const group of byVariant.values()) {
      group.sort((a, b) => Number(b.stock) - Number(a.stock))
      const s = group[0]
      const p = prodById.get(s.product_id)!
      next.push({
        id: s.id,
        productId: p.id,
        size: s.size,
        color: s.color ?? '',
        stock: group.reduce((sum, g) => sum + Number(g.stock), 0),
        price: Number(s.selling_price) > 0 ? Number(s.selling_price) : Number(p.price),
        purchasePrice: Number(s.purchase_price),
        sku: s.sku ?? '',
        rows: group.map(g => ({ id: g.id, stock: Number(g.stock) })),
      })
    }
    next.sort((a, b) => a.size.localeCompare(b.size, undefined, { numeric: true }) || a.color.localeCompare(b.color))
    setProducts(prodRows)
    setVariants(next)
    setCustomers(custRows.map(c => ({ id: c.id, name: c.full_name, phone: c.phone ?? '', priceListId: c.price_list_id ?? null })))
  }, [multiBranch])

  useEffect(() => {
    if (sessionLoading) return
    if (showBranchPicker && !branchId) { setRefsLoading(false); setVariants([]); setCustomers([]); return }
    let cancelled = false
    setRefsLoading(true)
    loadRefs(branchId).catch(() => toast.error(t('common.error'))).finally(() => { if (!cancelled) setRefsLoading(false) })
    return () => { cancelled = true }
  }, [sessionLoading, showBranchPicker, branchId, loadRefs, t])

  const variantById = useMemo(() => new Map(variants.map(v => [v.id, v])), [variants])
  const productOptions = useMemo<ProductOption[]>(() => {
    const byProduct = new Map<string, Variant[]>()
    for (const v of variants) {
      const list = byProduct.get(v.productId)
      if (list) list.push(v)
      else byProduct.set(v.productId, [v])
    }
    return products
      .filter(p => byProduct.has(p.id))
      .map(p => {
        const vs = byProduct.get(p.id)!
        return { id: p.id, name: p.name, sku: p.sku ?? '', variants: vs, stock: vs.reduce((s, v) => s + v.stock, 0) }
      })
      .sort((a, b) => a.name.localeCompare(b.name))
  }, [products, variants])
  const productById = useMemo(() => new Map(productOptions.map(p => [p.id, p])), [productOptions])

  // ─── Customer + nasiya balance ───────────────────────────────────────────
  const customer = customers.find(c => c.id === customerId) ?? null
  const customerPriceList = customer?.priceListId ? priceLists.find(p => p.id === customer.priceListId && p.isActive) ?? null : null
  const [balance, setBalance] = useState<number | null>(null)
  const [balanceLoading, setBalanceLoading] = useState(false)
  useEffect(() => {
    if (!customerId) { setBalance(null); return }
    let cancelled = false
    setBalanceLoading(true)
    createClient().rpc('get_customer_nasiya_balance', { p_customer_id: customerId }).then(({ data, error }) => {
      if (cancelled) return
      setBalance(error ? null : Number(data ?? 0))
      setBalanceLoading(false)
    })
    return () => { cancelled = true }
  }, [customerId])

  /** List price of a variant for the current customer (price list when attached). */
  // "Olish narxi bilan" firms (KAAF) have no stored sale price: it is typed on the line.
  const listPrice = useCallback((v: Variant) => (buyPriceOnly ? 0 : customerPriceList
    ? computeListPrice(customerPriceList, v.price, v.purchasePrice, plOverrides.get(`${customerPriceList.id}|${v.id}`))
    : v.price), [customerPriceList, plOverrides, buyPriceOnly])

  // ─── Draft ───────────────────────────────────────────────────────────────
  // Set while a draft is restored: its typed prices are kept (see the re-price effect).
  const skipReprice = useRef(false)
  const draft = useFormDraft<ManualSaleDraft>('manual-sale', {
    date, time, branchId: pickedBranchId, customerId, lines, note,
  }, d => {
    skipReprice.current = true
    window.setTimeout(() => { skipReprice.current = false }, 0)
    setDate(d.date || localYmd()); setTime(d.time || nowHm()); setPickedBranchId(d.branchId ?? '')
    setCustomerId(d.customerId ?? ''); setLines(d.lines ?? []); setNote(d.note ?? '')
  }, {
    enabled: paramsRead && !prefilled,
    ready: paramsRead && !refsLoading,
    isEmpty: d => !d.customerId && (d.lines ?? []).length === 0 && !d.note,
  })

  // Quantities of the edited sale per variant: they come back to stock on save.
  const editQtyByVariant = useMemo(() => {
    const m = new Map<string, number>()
    if (!editSale) return m
    for (const it of editSale.items) {
      const v = variants.find(x => x.rows.some(r => r.id === it.product_size_id))
      if (v) m.set(v.id, (m.get(v.id) ?? 0) + Number(it.quantity))
    }
    return m
  }, [editSale, variants])
  useEffect(() => {
    if (!editSale || editLinesBuilt || refsLoading || variants.length === 0) return
    const next: Line[] = []
    for (const it of editSale.items) {
      const v = variants.find(x => x.rows.some(r => r.id === it.product_size_id))
      if (!v) continue
      // Rows of the same variant + price merge into one line.
      const price = toInput(Number(it.price)) || '0'
      const same = next.find(l => l.variantId === v.id && l.price === price)
      if (same) { same.qty = String(roundQty(numIn(same.qty) + Number(it.quantity))); continue }
      next.push({ key: newKey(), productId: v.productId, variantId: v.id, qty: String(roundQty(Number(it.quantity))), price, discount: '' })
    }
    skipReprice.current = true
    window.setTimeout(() => { skipReprice.current = false }, 0)
    setLines(next)
    setEditLinesBuilt(true)
  }, [editSale, editLinesBuilt, refsLoading, variants])

  // ─── Lines ───────────────────────────────────────────────────────────────
  const focusRef = useRef<string | null>(null)
  useEffect(() => {
    const sel = focusRef.current
    if (!sel) return
    focusRef.current = null
    document.querySelector<HTMLElement>(sel)?.focus()
  })

  function addProduct(p: ProductOption, variant?: Variant) {
    if (lines.length >= MANUAL_SALE_MAX_LINES) { toast.error(t('sales.manual.need.tooManyLines')); return }
    const inStock = p.variants.filter(v => v.stock > 0)
    const v = variant ?? (inStock.length === 1 ? inStock[0] : p.variants.length === 1 ? p.variants[0] : undefined)
    // Same variant already on the sale: one more piece instead of a new line.
    if (v) {
      const existing = lines.find(l => l.variantId === v.id)
      if (existing) {
        setLines(prev => prev.map(l => (l.key === existing.key ? { ...l, qty: String(roundQty((numIn(l.qty) || 0) + 1)) } : l)))
        focusRef.current = `[data-line-qty="${existing.key}"]`
        return
      }
    }
    const key = newKey()
    setLines(prev => [...prev, {
      key, productId: p.id, variantId: v?.id ?? '', qty: '1', price: v ? toInput(listPrice(v)) || '0' : '', discount: '',
    }])
    focusRef.current = v ? `[data-line-qty="${key}"]` : `[data-line-size="${key}"]`
  }

  function patchLine(key: string, patch: Partial<Line>) {
    setLines(prev => prev.map(l => (l.key === key ? { ...l, ...patch } : l)))
  }

  /** 1 kg price of a fat batch: fat % x jir narxi; null when not a batch or no jir narxi. */
  function fatKgPrice(variantId: string, fatPrice: string | undefined): number | null {
    const v = variantById.get(variantId)
    const fat = v ? parseFatBatch(v.size) : null
    const fp = numIn(fatPrice ?? '')
    return fat !== null && Number.isFinite(fp) && fp >= 0 && (fatPrice ?? '').trim() !== '' ? round2(fat * fp) : null
  }

  function changeFatPrice(key: string, fatPrice: string) {
    setLines(prev => prev.map(l => {
      if (l.key !== key) return l
      const kg = fatKgPrice(l.variantId, fatPrice)
      return { ...l, fatPrice, ...(kg !== null ? { price: toInput(kg) || '0' } : {}) }
    }))
  }

  function pickSize(key: string, variantId: string) {
    const v = variantById.get(variantId)
    const line = lines.find(l => l.key === key)
    const kg = fatOn ? fatKgPrice(variantId, line?.fatPrice) : null
    if (v) patchLine(key, { variantId, price: kg !== null ? toInput(kg) || '0' : toInput(listPrice(v)) || '0' })
    focusRef.current = `[data-line-qty="${key}"]`
  }

  // Another price list (customer change) re-prices the lines from it. A
  // restored draft keeps its typed prices (skipReprice).
  const priceListKey = customerPriceList?.id ?? ''
  const lastPriceList = useRef(priceListKey)
  useEffect(() => {
    if (lastPriceList.current === priceListKey) return
    lastPriceList.current = priceListKey
    if (skipReprice.current) { skipReprice.current = false; return }
    setLines(prev => prev.map(l => {
      const v = variantById.get(l.variantId)
      return v ? { ...l, price: toInput(listPrice(v)) || '0' } : l
    }))
  }, [priceListKey]) // eslint-disable-line react-hooks/exhaustive-deps

  async function changeBranch(id: string) {
    if (id === pickedBranchId) return
    if (lines.length > 0 && !await confirmAction(t('branchStock.switchConfirm'))) return
    setPickedBranchId(id)
    setLines([])
    setCustomerId('')
  }

  // ─── Computation ─────────────────────────────────────────────────────────
  const qtyByVariant = new Map<string, number>()
  for (const l of lines) {
    const q = numIn(l.qty)
    if (l.variantId && q > 0) qtyByVariant.set(l.variantId, (qtyByVariant.get(l.variantId) ?? 0) + q)
  }
  const computed = lines.map(l => {
    const v = variantById.get(l.variantId)
    const p = productById.get(l.productId)
    const qty = numIn(l.qty)
    const qtyValid = isValidQty(qty)
    const price = numIn(l.price)
    const priceValid = Number.isFinite(price) && (buyPriceOnly ? price > 0 : price >= 0)
    const disc = optNum(l.discount)
    const discValid = Number.isFinite(disc) && disc >= 0 && disc <= 100
    const gross = qtyValid && priceValid ? round2(qty * price) : 0
    const total = qtyValid && priceValid && discValid ? lineTotal(qty, price, disc) : 0
    const over = !!v && (qtyByVariant.get(v.id) ?? 0) > v.stock + (editQtyByVariant.get(v.id) ?? 0)
    return { ...l, qtyRaw: l.qty, priceRaw: l.price, v, p, qty, qtyValid, price, priceValid, disc, discValid, gross, total, over }
  })
  const subtotal = round2(computed.reduce((s, c) => s + c.gross, 0))
  const afterLines = round2(computed.reduce((s, c) => s + c.total, 0))
  const lineDiscounts = round2(subtotal - afterLines)
  const total = round2(Math.max(0, afterLines))
  // No payment block: a customer's sale goes to their nasiya (when allowed), else cash.
  const usesDebt = !!customer && canDebt
  const pickPay = !editId && !!shopSettings.retail.salePickSellerPay
  const creditAllowed = !!customer && canDebt
  const payType: PayType = payChoice && (payChoice !== 'debt' || creditAllowed) ? payChoice : usesDebt ? 'debt' : 'cash'
  const payNums: PaymentSplit = editSale
    ? editPayment(editSale.tx, total)
    : pickPay ? splitFor(payType, split, total) : usesDebt
      ? { cash: 0, card: 0, transfer: 0, debt: total }
      : { cash: total, card: 0, transfer: 0, debt: 0 }

  const today = date ? localYmd() : ''
  const minDate = today ? addDaysYmd(today, -saleBackdateDays(isOwnerAdmin)) : ''
  const isFuture = !!date && date > today
  const isTooOld = !!date && !!minDate && date < minDate
  const isBackdated = !!date && date < today && !isTooOld

  const valid = canSell && !rpcMissing && !refsLoading && (!editId || editLinesBuilt) && !!date && !!time && !isFuture && !isTooOld && !!branchId
    && computed.length > 0 && computed.length <= MANUAL_SALE_MAX_LINES
    && computed.every(c => !!c.v && c.qtyValid && !c.over && c.priceValid && c.discValid)
    && total > 0 && !(serviceOn && servicesInvalid(services))
    && (!pickPay || (splitMatches(payNums, total) && (payNums.debt <= 0 || creditAllowed)))
  const invalidReason = valid ? undefined : !canSell ? t('sales.manual.noPermission') : rpcMissing ? t('sales.manual.notAvailable') : missingReason(t, [
    (!date || !time) && t('sales.manual.need.date'),
    isFuture && t('sales.manual.need.futureDate'),
    isTooOld && t('sales.manual.need.tooOld'),
    !branchId && t('sales.manual.need.branch'),
    computed.length === 0 && t('sales.manual.need.lines'),
    pickPay && total > 0 && !splitMatches(payNums, total) && t('sales.manual.errors.paymentMismatch'),
    computed.length > MANUAL_SALE_MAX_LINES && t('sales.manual.need.tooManyLines'),
    computed.some(c => !c.v) && t('sales.manual.need.size'),
    computed.some(c => !c.qtyValid) && t('sales.manual.need.qty'),
    computed.some(c => c.over) && t('sales.manual.need.overStock'),
    computed.some(c => !c.priceValid) && t('sales.manual.need.price'),
    computed.some(c => !c.discValid) && t('sales.manual.need.discount'),
    computed.length > 0 && total <= 0 && t('sales.manual.need.total'),
    serviceOn && servicesInvalid(services) && serviceText.amountMissing,
  ])

  function resetForm() {
    setDate(localYmd()); setTime(nowHm()); setCustomerId(''); setLines([]); setNote(''); setServices({}); setPayChoice(''); setSplit(emptySplit)
    setPrefilled(false)
    focusRef.current = '[data-product-search] button'
  }

  // ─── Save ────────────────────────────────────────────────────────────────
  async function save() {
    if (!valid || saving) return
    if (!editId && supplierMissing(lineSuppliers, computed.map(c => c.v!.id))) { toast.error(supplierText.missing); return }
    const supplierByRow = new Map(computed.flatMap(c => [c.v!.id, ...c.v!.rows.map(r => r.id)].map(id => [id, lineSuppliers[c.v!.id]] as const)))
    setSaving(true)
    const payload: ManualSalePayload = {
      sale_date: localIso(date, time),
      branch_id: branchId,
      customer_id: customer?.id ?? null,
      customer_name: customer ? null : t('dashboard.recentSales.guestCustomer'),
      items: splitItems(computed.map(c => ({
        sizeId: c.v!.id, rows: c.v!.rows, quantity: c.qty, price: round2(c.price), discountPct: c.disc,
      }))).map(it => ({ ...it, ...(editId ? {} : supplierFields(supplierByRow.get(it.product_size_id))) })),
      discount_amount: 0,
      payment: {
        cash: round2(payNums.cash), card: round2(payNums.card), transfer: round2(payNums.transfer), debt: round2(payNums.debt),
      },
      note: note.trim() || null,
      ...(serviceOn && Object.keys(services).length > 0 ? { services: servicesPayload(services) } : {}),
    } as ManualSalePayload
    const { data, error } = editId
      ? await untypedRpc(createClient(), 'update_sale', { p_id: editId, p_data: payload })
      : sellerId
        ? await untypedRpc(createClient(), 'create_manual_sale_for_seller', { p_data: payload, p_seller_id: sellerId })
        : await untypedRpc(createClient(), MANUAL_SALE_RPC, { p_data: payload })
    setSaving(false)
    if (/service_executor_missing/.test(error?.message ?? '')) { toast.error(serviceText.executorMissing); return }
    if (/sale_has_services/.test(error?.message ?? '')) { toast.error(serviceText.hasServices); return }
    if (/supplier_sale_edit/.test(error?.message ?? '')) { toast.error("Yetkazuvchili sotuvni tahrirlab bo'lmaydi: o'chirib, qayta kiriting"); return }
    if (error && editId && /sale_has_returns|forbidden|period_locked|not_found/.test(error.message ?? '')) {
      toast.error(t(docEditErrorKey(error.message)))
      return
    }
    if (!error && editId) {
      toast.success(t('docEdit.saved'))
      router.push(`/sotuvlar?sale=${editId}`)
      return
    }
    if (error) {
      if (isManualSaleMissing(error)) { setRpcMissing(true); toast.error(t('sales.manual.notAvailable')); return }
      const e = manualSaleError(error)
      // insufficient_stock / wrong_branch / product_size_not_found name the row in details.
      const v = e.productSizeId ? variants.find(x => x.rows.some(r => r.id === e.productSizeId)) : undefined
      const p = v ? productById.get(v.productId) : undefined
      toast.error(t(e.key), p && v ? { description: `${p.name} (${variantLabel(v)})` } : undefined)
      // Stock may have moved meanwhile: re-read the branch catalog.
      if (error.message === 'insufficient_stock') void loadRefs(branchId)
      return
    }
    const res = parseManualSaleResult(data)
    const soldTo = customer?.id ?? null
    draft.clear()
    const debtText = res.debtAdded && res.debtAdded > 0 ? ` · ${t('sales.manual.debtAdded')}: ${formatPrice(res.debtAdded)}` : ''
    if (res.pending) {
      toast.success(`${t('sidebar.saleSent')}: ${formatPrice(res.total ?? total)}`)
      router.push('/sotuvlar')
      return
    }
    toast.success(t('sales.manual.saved'), {
      description: (
        <span>
          {formatPrice(res.total ?? total)}{debtText}
          {res.transactionId && (
            <>
              {' · '}
              <Link href={`/sotuvlar?sale=${res.transactionId}`} className="font-medium underline underline-offset-2 text-gray-900 dark:text-gray-100">
                {t('sales.manual.openSale')}
              </Link>
            </>
          )}
          {soldTo && canPay && (
            <>
              {' · '}
              <button type="button" onClick={() => setPayFor(soldTo)} className="font-medium underline underline-offset-2 text-gray-900 dark:text-gray-100">
                {t('custPay.title')}
              </button>
            </>
          )}
        </span>
      ),
      duration: 8000,
    })
    resetForm()
    void loadRefs(branchId)
  }

  // ─── Product picker (compact, as in the zavod sale) ──────────────────────
  // Barcodes are searchable keywords: a scanned code filters to its product, Enter adds it.
  const [barcodes, setBarcodes] = useState<Map<string, string>>(new Map())
  useEffect(() => {
    if (!branchId) return
    let cancelled = false
    const supabase = createClient()
    Promise.all([
      fetchAllRows<{ product_id: string; barcode: string | null }>((from, to) =>
        eqBranch(supabase.from('product_sizes').select('product_id, barcode').not('barcode', 'is', null), branchId).order('id').range(from, to)),
      fetchAllRows<{ id: string; barcode: string | null }>((from, to) =>
        supabase.from('products').select('id, barcode').not('barcode', 'is', null).order('id').range(from, to)),
    ]).then(([s, p]) => {
      if (cancelled) return
      const m = new Map<string, string>()
      const add = (id: string, code: string | null) => { if (code) m.set(id, `${m.get(id) ?? ''} ${code}`) }
      for (const r of s.data) add(r.product_id, r.barcode)
      for (const r of p.data) add(r.id, r.barcode)
      setBarcodes(m)
    })
    return () => { cancelled = true }
  }, [branchId])
  const pickerOptions = useMemo(() => productOptions.map(p => ({
    value: p.id,
    label: p.name,
    sublabel: p.stock > 0 ? `${formatQty(p.stock)} ${t('sales.manual.pcs')}` : t('sales.manual.outOfStock'),
    keywords: [p.sku, ...p.variants.map(v => v.sku), barcodes.get(p.id) ?? ''].filter(Boolean).join(' '),
  })), [productOptions, barcodes, t])
  function pickProduct(id: string) {
    const p = productById.get(id)
    if (p) addProduct(p)
  }

  // ─── Render ──────────────────────────────────────────────────────────────
  const customerOptions = customers.map(c => ({
    value: c.id,
    label: c.phone ? `${c.name} · ${formatPhone(c.phone)}` : c.name,
  }))
  const branchName = branches.find(b => b.id === branchId)?.name ?? ''
  const debtAfter = balance !== null && payNums.debt > 0 ? round2(balance + payNums.debt) : null

  return (
    <div className="space-y-3 pb-2">
      <div className="-mt-3 flex items-center gap-3">
        <BackLink href="/sotuvlar" label={t('sales.title')} />
        <h1 className="text-sm font-semibold text-gray-900 dark:text-gray-100">
          {editId ? `${t('docEdit.editSale')}${editSale?.tx.number ? ` #${editSale.tx.number}` : ''}` : t('sales.manual.title')}
        </h1>
      </div>
      <DraftBanner offer={draft.offer} onRestore={draft.restore} onDiscard={draft.discard} />

      {!canSell && (
        <div className={cn(prodCardCls, 'flex items-center gap-3 px-4 py-3 text-sm text-gray-600 dark:text-gray-400')} role="status">
          <Info className="h-4 w-4 shrink-0 text-gray-400" />
          {t('sales.manual.noPermission')}
        </div>
      )}

      {rpcMissing && (
        <div className={cn(prodCardCls, 'flex items-center gap-3 px-4 py-3 text-sm text-gray-600 dark:text-gray-400')} role="status">
          <Info className="h-4 w-4 shrink-0 text-gray-400" />
          {t('sales.manual.notAvailable')}
        </div>
      )}

      {/* Header fields */}
      <div className={cn(prodCardCls, 'p-3')}>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <label className="block" data-autofocus>
            <span className={prodLabelCls}>{t('sales.manual.date')}</span>
            <DateInput value={date} min={minDate || undefined} max={today || undefined} onChange={e => setDate(e.target.value)}
              className={cn(prodFieldCls, (isFuture || isTooOld) && 'border-red-300 dark:border-red-500/50')} />
          </label>
          <label className="block">
            <span className={prodLabelCls}>{t('sales.manual.time')}</span>
            <input type="time" value={time} onChange={e => setTime(e.target.value)} className={prodFieldCls} />
          </label>
          {showBranchPicker ? (
            <BranchSelect value={pickedBranchId} onChange={changeBranch} options={activeBranches} allBranches={branches} />
          ) : multiBranch ? (
            <div>
              <span className={prodLabelCls}>{t('branches.branchLabel')}</span>
              <div className={cn(prodFieldCls, 'flex items-center bg-gray-50 dark:bg-gray-800/60 text-gray-600 dark:text-gray-400')}>{branchName || '—'}</div>
            </div>
          ) : null}
          <div className={cn(!multiBranch && 'sm:col-span-2', multiBranch && 'lg:col-span-1')}>
            <span className={prodLabelCls}>{t('sales.manual.customer')}</span>
            <div className="flex items-center gap-2">
              <div className="min-w-0 flex-1">
                <SearchSelect options={customerOptions} value={customerId} onChange={setCustomerId} placeholder={t('sales.manual.customerPlaceholder')} />
              </div>
              {customerId && (
                <button type="button" onClick={() => setCustomerId('')} className={cn(secondaryBtnCls, 'px-2.5')} aria-label={t('sales.manual.clearCustomer')}>
                  {t('sales.manual.clearCustomer')}
                </button>
              )}
            </div>
            {customerId && (
              <span className="mt-1 block text-[12px] text-gray-500 dark:text-gray-400">
                {t('customers.karta.nasiyaBalance')}:{' '}
                {balanceLoading ? '…' : balance === null ? '—' : (
                  <span className={cn('tabular-nums font-medium', balance > 0 ? 'text-red-600 dark:text-red-400' : 'text-gray-900 dark:text-gray-100')}>{formatPrice(balance)}</span>
                )}
                {customerPriceList && <> · {t('pos.priceList')}: {customerPriceList.name}</>}
              </span>
            )}
          </div>
        </div>
        {isFuture ? (
          <p className="mt-2 text-[12px] text-red-600 dark:text-red-400">{t('sales.manual.futureNote')}</p>
        ) : isTooOld ? (
          <p className="mt-2 text-[12px] text-red-600 dark:text-red-400">{t(isOwnerAdmin ? 'sales.manual.tooOldAdmin' : 'sales.manual.tooOldNote')}</p>
        ) : isBackdated ? (
          <p className="mt-2 text-[12px] text-amber-700 dark:text-amber-400">{t(isOwnerAdmin ? 'sales.manual.backdateAdmin' : 'sales.manual.backdateNote')}</p>
        ) : (
          <p className="mt-1.5 text-[11.5px] text-gray-400 dark:text-gray-500">{t('sales.manual.backdateHint')}</p>
        )}
      </div>

      {/* Lines */}
      <div className={prodCardCls}>
        <div className="flex flex-wrap items-center gap-3 border-b border-gray-100 dark:border-gray-800 px-4 py-2.5">
          <h2 className="text-sm font-semibold text-gray-900 dark:text-gray-100">{t('sales.manual.lines')}</h2>
          {serviceOn && <div className="ml-auto"><SaleServiceButton options={serviceOptions} value={services} onChange={setServices} /></div>}
          <div className={cn('w-full sm:w-96', !serviceOn && 'ml-auto')} data-product-search>
            <SearchSelect
              options={pickerOptions}
              value=""
              onChange={pickProduct}
              placeholder={refsLoading ? '…' : !branchId ? t('branches.errors.branchRequired') : t('prodInventory.common.addItem')}
            />
          </div>
        </div>

        {refsLoading ? (
          <div className="flex items-center justify-center gap-2 px-4 py-12 text-sm text-gray-400 dark:text-gray-500">
            <Loader2 className="h-4 w-4 animate-spin" /> {t('common.loading')}
          </div>
        ) : !branchId ? (
          <p className="px-5 py-10 text-center text-sm text-gray-400 dark:text-gray-500">{t('branches.errors.branchRequired')}</p>
        ) : computed.length === 0 ? (
          <p className="px-5 py-10 text-center text-sm text-gray-400 dark:text-gray-500">{t('sales.manual.noLines')}</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-gray-100 dark:border-gray-800 text-gray-500 dark:text-gray-400">
                  <th className={thCls}>{t('sales.manual.product')}</th>
                  <th className={thCls}>{t('sales.manual.size')}</th>
                  <th className={thRightCls}>{t('sales.manual.qty')}</th>
                  {fatOn && <th className={thRightCls}>{t('fatKirim.fatPrice')}</th>}
                  <th className={thRightCls}>{t('sales.manual.price')}</th>
                  {supplierCol ? <th className={thCls}>{supplierText.column}</th> : !buyPriceOnly && <th className={thRightCls}>{t('sales.manual.lineDiscount')}</th>}
                  <th className={thRightCls}>{t('sales.manual.lineTotal')}</th>
                  <th className="w-10" />
                </tr>
              </thead>
              <tbody>
                {computed.map(c => (
                  <tr key={c.key} className="border-b border-gray-50 dark:border-gray-800/60 last:border-0 align-top">
                    <td className={cn(tdCls, 'min-w-[180px] pt-4 text-gray-900 dark:text-gray-100')}>{c.p?.name ?? '—'}</td>
                    <td className={cn(tdCls, buyPriceOnly ? 'w-[130px]' : 'min-w-[170px]')}>
                      {c.p && isPlain(c.p.variants) && c.v ? (
                        <span className="block pt-2 text-sm text-gray-700 dark:text-gray-300">{unitOfProduct(c.productId)}</span>
                      ) : <select
                        data-line-size={c.key}
                        value={c.variantId}
                        onChange={e => pickSize(c.key, e.target.value)}
                        className={cn(prodFieldCls, buyPriceOnly && 'h-8 px-1.5 text-[13px]', !c.v && 'border-amber-300 dark:border-amber-500/50')}
                      >
                        <option value="" disabled>{t('sales.manual.pickSize')}</option>
                        {(c.p?.variants ?? []).map(v => (
                          <option key={v.id} value={v.id} disabled={v.stock <= 0 && v.id !== c.variantId}>
                            {variantLabel(v) || unitOfProduct(c.productId)} — {v.stock > 0 ? `${formatQty(v.stock)} ${t('sales.manual.pcs')}` : t('sales.manual.outOfStock')}
                          </option>
                        ))}
                      </select>}
                      {c.over && c.v && (
                        <span className="mt-1 block text-[11px] text-red-600 dark:text-red-400">{t('sales.manual.available')}: {formatQty(c.v.stock)}</span>
                      )}
                    </td>
                    <td className={cn(tdCls, 'w-24')}>
                      <NumberInput
                        data-line-qty={c.key}
                        inputMode="decimal"
                        value={c.qtyRaw}
                        onChange={e => patchLine(c.key, { qty: e.target.value })}
                        className={cn(prodFieldCls, 'text-right tabular-nums', (!c.qtyValid || c.over) && 'border-red-300 dark:border-red-500/50')}
                      />
                    </td>
                    {fatOn && (
                      <td className={cn(tdCls, 'w-28')}>
                        <NumberInput
                          inputMode="decimal"
                          value={c.fatPrice ?? ''}
                          placeholder={c.v && parseFatBatch(c.v.size) !== null ? '1100' : '—'}
                          disabled={!c.v || parseFatBatch(c.v.size) === null}
                          onChange={e => changeFatPrice(c.key, e.target.value)}
                          className={cn(prodFieldCls, 'text-right tabular-nums disabled:opacity-40')}
                        />
                        {c.v && parseFatBatch(c.v.size) !== null && (c.fatPrice ?? '').trim() !== '' && (
                          <span className="mt-1 block text-right text-[11px] text-gray-400 dark:text-gray-500">{parseFatBatch(c.v.size)}% × {c.fatPrice}</span>
                        )}
                      </td>
                    )}
                    <td className={cn(tdCls, 'w-36')}>
                      <NumberInput
                        inputMode="decimal"
                        value={c.priceRaw}
                        onChange={e => patchLine(c.key, { price: e.target.value })}
                        className={cn(prodFieldCls, 'text-right tabular-nums', !c.priceValid && 'border-red-300 dark:border-red-500/50')}
                      />
                      {c.v && !buyPriceOnly && c.priceValid && round2(c.price) !== round2(listPrice(c.v)) && (
                        <span className="mt-1 block text-right text-[11px] text-gray-400 dark:text-gray-500">{t('sales.manual.listPrice')}: {formatPrice(listPrice(c.v))}</span>
                      )}
                    </td>
                    {supplierCol ? (
                      <td className={cn(tdCls, 'min-w-[260px]')}>
                        {c.v && <SupplierCell suppliers={saleSuppliers} value={lineSuppliers[c.v.id]}
                          onChange={next => setLineSuppliers(prev => ({ ...prev, [c.v!.id]: next }))} />}
                      </td>
                    ) : !buyPriceOnly && (
                      <td className={cn(tdCls, 'w-24')}>
                        <NumberInput
                          inputMode="decimal"
                          value={c.discount}
                          placeholder="0"
                          onChange={e => patchLine(c.key, { discount: e.target.value })}
                          className={cn(prodFieldCls, 'text-right tabular-nums', !c.discValid && 'border-red-300 dark:border-red-500/50')}
                        />
                      </td>
                    )}
                    <td className={cn(tdCls, 'pt-4 text-right font-medium tabular-nums whitespace-nowrap text-gray-900 dark:text-gray-100')}>{formatPrice(c.total)}</td>
                    <td className={cn(tdCls, 'pt-3')}>
                      <button
                        type="button"
                        onClick={() => setLines(prev => prev.filter(l => l.key !== c.key))}
                        className="flex h-8 w-8 items-center justify-center rounded-lg text-gray-400 hover:bg-gray-50 hover:text-gray-900 dark:hover:bg-gray-800 dark:hover:text-gray-100 transition-colors"
                        aria-label={t('sales.manual.removeLine')}
                        title={t('sales.manual.removeLine')}
                      >
                        <Trash2 className="h-4 w-4" />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {serviceOn && <SaleServiceRows options={serviceOptions} value={services} onChange={setServices} />}
      </div>

      {/* Note + totals */}
      <div className="grid gap-5 lg:grid-cols-[1fr_360px]">
        <div className={cn(prodCardCls, 'p-5')}>
          {!editId && <SellerSelect value={sellerId} onChange={setSellerId} className="mb-4" always={pickPay} />}
          {pickPay && (
            <div className="mb-4">
              <PayTypePicker type={payType} onType={setPayChoice} split={split} onSplit={setSplit} total={total} canDebt={creditAllowed} />
            </div>
          )}
          {!editId && saleSuppliers.length > 0 && !supplierCol && (
            <div className="mb-4">
              <SupplierLines suppliers={saleSuppliers} value={lineSuppliers} onChange={setLineSuppliers}
                lines={computed.filter(c => c.v).map(c => ({ key: c.v!.id, label: [c.p?.name, c.v!.color, c.v!.size === '-' ? '' : c.v!.size].filter(Boolean).join(' · ') }))} />
            </div>
          )}
          <NoteField value={note} onChange={setNote} />
        </div>
        <div className={cn(prodCardCls, 'p-5 space-y-3')}>
          <TotalsBox rows={[
            { label: t('sales.manual.subtotal'), value: formatPrice(subtotal) },
            ...(lineDiscounts > 0 ? [{ label: t('sales.manual.lineDiscounts'), value: `-${formatPrice(lineDiscounts)}` }] : []),
            ...(servicesSum > 0 ? [{ label: serviceText.title, value: formatPrice(servicesSum) }] : []),
            { label: t('sales.manual.total'), value: formatPrice(round2(total + servicesSum)), strong: true },
          ]} />
          {debtAfter !== null && total > 0 && (
            <p className="text-[12px] text-gray-500 dark:text-gray-400">
              {t('sales.manual.debtAfter')}: <span className="tabular-nums font-medium text-gray-900 dark:text-gray-100">{formatPrice(debtAfter)}</span>
            </p>
          )}
        </div>
      </div>

      <FormFooter
        onCancel={() => router.push('/sotuvlar')}
        onSave={save}
        saving={saving}
        disabled={!valid}
        disabledReason={invalidReason}
        total={{ label: t('sales.manual.total'), value: formatPrice(round2(total + servicesSum)) }}
      />
      <CustomerPaymentDialog open={payFor !== null} onOpenChange={o => { if (!o) setPayFor(null) }} customerId={payFor} />
    </div>
  )
}
