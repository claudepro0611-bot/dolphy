'use client'

import { NumberInput } from '@/components/ui/NumberInput'
import { sizeLabel } from '@/lib/sizes'
import { useProductUnits } from '@/lib/useProductUnits'
// Qo'lda qaytarish: a retail return entered from the back office without a
// sale / receipt. Date + time (default now), branch (owner/admin on "All
// branches" in a multi-branch firm), optional customer with the current nasiya
// balance and the balance after the return (balance - total; may become an
// advance), refund method (cash / card / transfer) only without a customer,
// lines (product search by name / SKU, size / colour of the branch, integer
// qty, unit price prefilled from the selling price), reason and note.
// The branch catalog / customers are read like /sotuvlar/yangi (pos_catalog /
// pos_lookups with a table fallback); sold-out sizes can be returned too.
// ?customer=<id> preselects the customer. Saves through create_manual_return
// only (migration 20261113000006).

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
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
import { localYmd } from '@/lib/utils/date'
import { formatPhone } from '@/lib/utils/formatters'
import { cn } from '@/lib/utils'
import { withDefaultPermissions, type Permissions } from '@/lib/permissions'
import { untypedRpc } from '@/lib/approvals'
import { docEditErrorKey } from '@/lib/retailDocActions'
import { backdateDays, numIn, round2 } from '@/lib/manual-sale'
import {
  MANUAL_RETURN_MAX_LINES, MANUAL_RETURN_NOTE_MAX, MANUAL_RETURN_REASON_MAX, MANUAL_RETURN_RPC, REFUND_METHODS,
  isManualReturnMissing, manualReturnError, mergeLines, parseManualReturnResult,
  type ManualReturnPayload, type RefundMethod,
} from '@/lib/manual-return'
import { SearchSelect } from '@/components/ui/SearchSelect'
import { BranchSelect } from '@/components/filiallar/BranchSelect'
import { missingReason } from '@/components/production/PickerHints'
import { confirmAction } from '@/lib/confirm'
import {
  BackLink, FormFooter, NoteField, PageHeader, Segmented, TotalsBox, prodCardCls, prodFieldCls, prodLabelCls, secondaryBtnCls,
  thCls, thRightCls, tdCls,
} from '@/components/production/ProdKit'
import { isValidQty, roundQty } from '@/lib/qty'
import { DateInput } from '@/components/ui/date-input'

type Client = SupabaseClient

// pos_catalog / pos_lookups aren't in the generated Database types.
async function callRpc<T>(supabase: Client, fn: string, args?: Record<string, unknown>): Promise<{ data: T | null; error: unknown }> {
  const { data, error } = await untypedRpc(supabase as never, fn, args)
  return { data: (data as T | null) ?? null, error }
}

interface CatalogProduct { id: string; name: string; sku: string | null; price: number; status: string }
interface CatalogSize { id: string; product_id: string; size: string; color: string | null; stock: number; selling_price: number; sku: string | null }

/** One variant (product + size + colour) of the branch; id = its warehouse row with most stock. */
interface Variant { id: string; productId: string; size: string; color: string; stock: number; price: number; sku: string; rowIds?: string[] }
interface ProductOption { id: string; name: string; sku: string; variants: Variant[] }
interface CustomerLite { id: string; name: string; phone: string }
interface CustomerDbRow { id: string; full_name: string; phone: string | null }

interface Line { key: string; productId: string; variantId: string; qty: string; price: string }

const pad = (n: number) => String(n).padStart(2, '0')
const nowHm = () => { const d = new Date(); return `${pad(d.getHours())}:${pad(d.getMinutes())}` }
const toInput = (n: number) => (Number.isFinite(n) && n !== 0 ? String(round2(n)) : '')

function localIso(date: string, time: string): string {
  const d = new Date(`${date}T${time || '00:00'}:00`)
  return Number.isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString()
}

function addDaysYmd(ymd: string, days: number): string {
  const [y, m, d] = ymd.split('-').map(Number)
  const dt = new Date(y, m - 1, d + days)
  return `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}`
}

const variantLabel = (v: Variant) => [sizeLabel(v.size), v.color].filter(Boolean).join(' · ')
/** One variant with neither size nor colour (piece goods): nothing to choose. */
const isPlain = (vs: Variant[]) => vs.length === 1 && !variantLabel(vs[0])

let lineSeq = 0
const newKey = () => `r${Date.now().toString(36)}${(lineSeq++).toString(36)}`

export default function ManualReturnPage() {
  const { t } = useLanguage()
  const { formatPrice } = useCurrency()
  const router = useRouter()
  const { loading: sessionLoading, branches, canSeeAllBranches, activeBranchId, profile } = useSession()
  const multiBranch = useIsMultiBranch()
  const writeBranchId = useWriteBranchId()
  const activeBranches = branches.filter(b => b.isActive)
  const isOwnerAdmin = profile?.role === 'owner' || profile?.role === 'admin'
  // Mirrors create_manual_return: owner/admin or 'pos' may return; crediting a
  // customer needs owner/admin or 'nasiya' (the RPC re-checks both).
  const perms = withDefaultPermissions(profile?.permissions as Partial<Permissions> | null)
  const canReturn = sessionLoading || isOwnerAdmin || perms.pos
  const canCredit = isOwnerAdmin || perms.nasiya

  // ─── Form state ──────────────────────────────────────────────────────────
  const [date, setDate] = useState('')
  const [time, setTime] = useState('')
  const [pickedBranchId, setPickedBranchId] = useState('')
  const { labelOf: unitOfProduct } = useProductUnits()
  const [customerId, setCustomerId] = useState('')
  const [refundMethod, setRefundMethod] = useState<RefundMethod>('cash')
  const [lines, setLines] = useState<Line[]>([])
  const [reason, setReason] = useState('')
  const [note, setNote] = useState('')
  const [saving, setSaving] = useState(false)
  const [rpcMissing, setRpcMissing] = useState(false)
  // ?edit=<return id>: edit a manual return (update_return, owner/admin).
  const [editId, setEditId] = useState<string | null>(null)
  const [editNumber, setEditNumber] = useState<number | null>(null)
  const [editItems, setEditItems] = useState<{ product_size_id: string | null; quantity: number; refund_amount: number }[] | null>(null)
  const [editLinesBuilt, setEditLinesBuilt] = useState(false)

  const showBranchPicker = multiBranch && canSeeAllBranches && activeBranchId === null
  const pickedValid = !!pickedBranchId && activeBranches.some(b => b.id === pickedBranchId)
  const branchId: string | null = showBranchPicker ? (pickedValid ? pickedBranchId : null) : writeBranchId

  // Client clock and ?customer=<id> only on the client.
  useEffect(() => {
    setDate(localYmd())
    setTime(nowHm())
    const c = new URLSearchParams(window.location.search).get('customer')
    if (c) setCustomerId(c)
    const e = new URLSearchParams(window.location.search).get('edit')
    if (e) setEditId(e)
  }, [])

  // Edit mode: header + lines of the return (lines built once the catalog is loaded).
  useEffect(() => {
    if (!editId) return
    let cancelled = false
    const supabase = createClient()
    Promise.all([
      supabase.from('returns').select('id, number, created_at, branch_id, customer_id, reason, note, refund_method, transaction_id').eq('id', editId).maybeSingle(),
      supabase.from('return_items').select('product_size_id, quantity, refund_amount').eq('return_id', editId),
    ]).then(([r, items]) => {
      if (cancelled) return
      const d = r.data as { number: number | null; created_at: string; branch_id: string | null; customer_id: string | null; reason: string | null; note: string | null; refund_method: string | null; transaction_id: string | null } | null
      if (r.error || !d || d.transaction_id) { toast.error(t('docEdit.err.notFound')); return }
      const at = new Date(d.created_at)
      setDate(localYmd(at))
      setTime(`${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`)
      if (d.branch_id) setPickedBranchId(d.branch_id)
      setCustomerId(d.customer_id ?? '')
      setReason(d.reason ?? '')
      setNote(d.note ?? '')
      if (d.refund_method === 'cash' || d.refund_method === 'card' || d.refund_method === 'transfer') setRefundMethod(d.refund_method)
      setEditNumber(d.number)
      setEditItems((items.data ?? []) as { product_size_id: string | null; quantity: number; refund_amount: number }[])
    })
    return () => { cancelled = true }
  }, [editId, t])

  // ─── Reference data: branch catalog and customers ────────────────────────
  const [variants, setVariants] = useState<Variant[]>([])
  const [products, setProducts] = useState<CatalogProduct[]>([])
  const [customers, setCustomers] = useState<CustomerLite[]>([])
  const [refsLoading, setRefsLoading] = useState(true)

  const loadRefs = useCallback(async (bid: string | null) => {
    const supabase = createClient() as unknown as Client
    type Catalog = { products: CatalogProduct[]; sizes: CatalogSize[] }
    type Lookups = { customers: CustomerDbRow[] }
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
        fetchAllRows((from, to) => eqBranch(supabase.from('product_sizes').select('id, product_id, size, color, stock, selling_price, sku'), bid).order('id').range(from, to)),
      ])
      prodRows = p.data as CatalogProduct[]
      sizeRows = s.data as CatalogSize[]
    }
    let custRows: CustomerDbRow[] = look.data?.customers ?? []
    if (look.error || !look.data) {
      const c = await fetchAllRows((from, to) => eqBranch(supabase.from('customers').select('id, full_name, phone'), bid).order('id').range(from, to))
      custRows = c.data as CustomerDbRow[]
    }

    // Merge the warehouse rows of one variant (same product + size + colour);
    // the stock goes back to the row with most stock.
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
        rowIds: group.map(g => g.id),
        price: Number(s.selling_price) > 0 ? Number(s.selling_price) : Number(p.price),
        sku: s.sku ?? '',
      })
    }
    next.sort((a, b) => a.size.localeCompare(b.size, undefined, { numeric: true }) || a.color.localeCompare(b.color))
    setProducts(prodRows)
    setVariants(next)
    setCustomers(custRows.map(c => ({ id: c.id, name: c.full_name, phone: c.phone ?? '' })))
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
      .map(p => ({ id: p.id, name: p.name, sku: p.sku ?? '', variants: byProduct.get(p.id)! }))
      .sort((a, b) => a.name.localeCompare(b.name))
  }, [products, variants])
  const productById = useMemo(() => new Map(productOptions.map(p => [p.id, p])), [productOptions])

  // ─── Customer + nasiya balance ───────────────────────────────────────────
  const customer = customers.find(c => c.id === customerId) ?? null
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

  useEffect(() => {
    if (!editItems || editLinesBuilt || refsLoading || variants.length === 0) return
    const next: Line[] = []
    for (const it of editItems) {
      const v = it.product_size_id ? variantById.get(it.product_size_id) ?? variants.find(x => x.rowIds?.includes(it.product_size_id!)) : undefined
      if (!v) continue
      const qty = Number(it.quantity)
      const price = qty > 0 ? toInput(Number(it.refund_amount) / qty) || '0' : '0'
      next.push({ key: newKey(), productId: v.productId, variantId: v.id, qty: String(roundQty(qty)), price })
    }
    if (next.length < editItems.length) toast.error(t('docEdit.err.linesMissing'))
    setLines(next)
    setEditLinesBuilt(true)
  }, [editItems, editLinesBuilt, refsLoading, variants, variantById, t])

  // ─── Lines ───────────────────────────────────────────────────────────────
  const focusRef = useRef<string | null>(null)
  useEffect(() => {
    const sel = focusRef.current
    if (!sel) return
    focusRef.current = null
    document.querySelector<HTMLElement>(sel)?.focus()
  })

  function addProduct(p: ProductOption) {
    if (lines.length >= MANUAL_RETURN_MAX_LINES) { toast.error(t('sales.manual.need.tooManyLines')); return }
    const v = p.variants.length === 1 ? p.variants[0] : undefined
    if (v) {
      const existing = lines.find(l => l.variantId === v.id)
      if (existing) {
        setLines(prev => prev.map(l => (l.key === existing.key ? { ...l, qty: String(roundQty((numIn(l.qty) || 0) + 1)) } : l)))
        focusRef.current = `[data-line-qty="${existing.key}"]`
        return
      }
    }
    const key = newKey()
    setLines(prev => [...prev, { key, productId: p.id, variantId: v?.id ?? '', qty: '1', price: v ? toInput(v.price) || '0' : '' }])
    focusRef.current = v ? `[data-line-qty="${key}"]` : `[data-line-size="${key}"]`
  }

  function patchLine(key: string, patch: Partial<Line>) {
    setLines(prev => prev.map(l => (l.key === key ? { ...l, ...patch } : l)))
  }

  function pickSize(key: string, variantId: string) {
    const v = variantById.get(variantId)
    if (v) patchLine(key, { variantId, price: toInput(v.price) || '0' })
    focusRef.current = `[data-line-qty="${key}"]`
  }

  async function changeBranch(id: string) {
    if (id === pickedBranchId) return
    if (lines.length > 0 && !await confirmAction(t('branchStock.switchConfirm'))) return
    setPickedBranchId(id)
    setLines([])
    setCustomerId('')
  }

  // ─── Computation ─────────────────────────────────────────────────────────
  const computed = lines.map(l => {
    const v = variantById.get(l.variantId)
    const p = productById.get(l.productId)
    const qty = numIn(l.qty)
    const qtyValid = isValidQty(qty)
    const price = numIn(l.price)
    const priceValid = Number.isFinite(price) && price >= 0
    const total = qtyValid && priceValid ? round2(round2(price) * qty) : 0
    return { ...l, qtyRaw: l.qty, priceRaw: l.price, v, p, qty, qtyValid, price, priceValid, total }
  })
  const total = round2(computed.reduce((s, c) => s + c.total, 0))
  const totalQty = computed.reduce((s, c) => s + (c.qtyValid ? c.qty : 0), 0)
  const balanceAfter = customer && balance !== null ? round2(balance - total) : null

  const today = date ? localYmd() : ''
  const minDate = today ? addDaysYmd(today, -backdateDays(isOwnerAdmin)) : ''
  const isFuture = !!date && date > today
  const isTooOld = !!date && !!minDate && date < minDate
  const isBackdated = !!date && date < today && !isTooOld

  const valid = canReturn && !rpcMissing && !refsLoading && (!editId || editLinesBuilt) && !!date && !!time && !isFuture && !isTooOld && !!branchId
    && computed.length > 0 && computed.length <= MANUAL_RETURN_MAX_LINES
    && computed.every(c => !!c.v && c.qtyValid && c.priceValid)
    && (!customer || canCredit)
  const invalidReason = valid ? undefined : !canReturn ? t('returnsPage.manual.noPermission') : rpcMissing ? t('returnsPage.manual.notAvailable') : missingReason(t, [
    (!date || !time) && t('sales.manual.need.date'),
    isFuture && t('sales.manual.need.futureDate'),
    isTooOld && t('sales.manual.need.tooOld'),
    !branchId && t('sales.manual.need.branch'),
    computed.length === 0 && t('sales.manual.need.lines'),
    computed.length > MANUAL_RETURN_MAX_LINES && t('sales.manual.need.tooManyLines'),
    computed.some(c => !c.v) && t('sales.manual.need.size'),
    computed.some(c => !c.qtyValid) && t('sales.manual.need.qty'),
    computed.some(c => !c.priceValid) && t('sales.manual.need.price'),
    !!customer && !canCredit && t('returnsPage.manual.creditForbidden'),
  ])

  // ─── Save ────────────────────────────────────────────────────────────────
  async function save() {
    if (!valid || saving) return
    setSaving(true)
    const payload: ManualReturnPayload = {
      date: localIso(date, time),
      branch_id: branchId,
      customer_id: customer?.id ?? null,
      reason: reason.trim() || null,
      note: note.trim() || null,
      refund_method: customer ? null : refundMethod,
      lines: mergeLines(computed.map(c => ({ size_id: c.v!.id, quantity: c.qty, price: c.price }))),
    }
    const { data, error } = editId
      ? await untypedRpc(createClient(), 'update_return', { p_id: editId, p_data: payload })
      : await untypedRpc(createClient(), MANUAL_RETURN_RPC, { p_data: payload })
    setSaving(false)
    if (error && editId && /return_linked_to_sale|insufficient_stock|forbidden|period_locked|not_found/.test(error.message ?? '')) {
      toast.error(t(docEditErrorKey(error.message)))
      return
    }
    if (error) {
      if (isManualReturnMissing(error)) { setRpcMissing(true); toast.error(t('returnsPage.manual.notAvailable')); return }
      const e = manualReturnError(error)
      const v = e.productSizeId ? variantById.get(e.productSizeId) : undefined
      const p = v ? productById.get(v.productId) : undefined
      const description = p && v ? `${p.name} (${variantLabel(v)})` : e.fieldKey ? t(e.fieldKey) : undefined
      toast.error(t(e.key), description ? { description } : undefined)
      return
    }
    const res = parseManualReturnResult(data)
    toast.success(t('returnsPage.manual.saved'), {
      description: [
        res.number ? `#${res.number}` : '',
        formatPrice(res.total ?? total),
        res.balanceAfter !== null ? `${t('returnsPage.manual.balanceAfter')}: ${formatPrice(res.balanceAfter)}` : '',
      ].filter(Boolean).join(' · '),
      duration: 8000,
    })
    router.push('/qaytarishlar')
  }

  // ─── Product picker (compact, as in the zavod sale) ──────────────────────
  const pickerOptions = useMemo(() => productOptions.map(p => ({
    value: p.id,
    label: p.name,
    sublabel: p.sku || undefined,
    keywords: p.variants.map(v => v.sku).filter(Boolean).join(' '),
  })), [productOptions])
  function pickProduct(id: string) {
    const p = productById.get(id)
    if (p) addProduct(p)
  }

  // ─── Render ──────────────────────────────────────────────────────────────
  const customerOptions = customers.map(c => ({ value: c.id, label: c.phone ? `${c.name} · ${formatPhone(c.phone)}` : c.name }))
  const branchName = branches.find(b => b.id === branchId)?.name ?? ''

  return (
    <div className="space-y-5 pb-2">
      <BackLink href="/qaytarishlar" label={t('returnsPage.title')} />
      <PageHeader
        title={editId ? `${t('docEdit.editReturn')}${editNumber ? ` #${editNumber}` : ''}` : t('returnsPage.manual.title')}
        subtitle={editId ? t('docEdit.editReturnHint') : t('returnsPage.manual.subtitle')}
      />

      {(!canReturn || rpcMissing) && (
        <div className={cn(prodCardCls, 'flex items-center gap-3 px-4 py-3 text-sm text-gray-600 dark:text-gray-400')} role="status">
          <Info className="h-4 w-4 shrink-0 text-gray-400" />
          {!canReturn ? t('returnsPage.manual.noPermission') : t('returnsPage.manual.notAvailable')}
        </div>
      )}

      {/* Header fields */}
      <div className={cn(prodCardCls, 'p-5')}>
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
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
          <div className={cn(!multiBranch && 'sm:col-span-2')}>
            <span className={prodLabelCls}>{t('sales.manual.customer')}</span>
            <div className="flex items-center gap-2">
              <div className="min-w-0 flex-1">
                <SearchSelect options={customerOptions} value={customerId} onChange={setCustomerId} placeholder={t('returnsPage.manual.customerPlaceholder')} />
              </div>
              {customerId && (
                <button type="button" onClick={() => setCustomerId('')} className={cn(secondaryBtnCls, 'px-2.5')}>
                  {t('sales.manual.clearCustomer')}
                </button>
              )}
            </div>
            {customerId ? (
              <span className="mt-1 block text-[12px] text-gray-500 dark:text-gray-400">
                {t('customers.karta.nasiyaBalance')}:{' '}
                {balanceLoading ? '…' : balance === null ? '—' : (
                  <span className={cn('tabular-nums font-medium', balance > 0 ? 'text-red-600 dark:text-red-400' : 'text-gray-900 dark:text-gray-100')}>{formatPrice(balance)}</span>
                )}
                {balanceAfter !== null && total > 0 && (
                  <>
                    {' · '}{t('returnsPage.manual.balanceAfter')}:{' '}
                    <span className="tabular-nums font-medium text-gray-900 dark:text-gray-100">{formatPrice(balanceAfter)}</span>
                    {balanceAfter < 0 && <> ({t('returnsPage.manual.advance')})</>}
                  </>
                )}
              </span>
            ) : (
              <span className="mt-1 block text-[12px] text-gray-400 dark:text-gray-500">{t('returnsPage.manual.customerHint')}</span>
            )}
            {customer && !canCredit && <span className="mt-1 block text-[12px] text-red-600 dark:text-red-400">{t('returnsPage.manual.creditForbidden')}</span>}
          </div>
        </div>
        {isFuture ? (
          <p className="mt-2 text-[12px] text-red-600 dark:text-red-400">{t('returnsPage.manual.futureNote')}</p>
        ) : isTooOld ? (
          <p className="mt-2 text-[12px] text-red-600 dark:text-red-400">{t(isOwnerAdmin ? 'sales.manual.tooOldAdmin' : 'sales.manual.tooOldNote')}</p>
        ) : isBackdated ? (
          <p className="mt-2 text-[12px] text-amber-700 dark:text-amber-400">{t(isOwnerAdmin ? 'sales.manual.backdateAdmin' : 'sales.manual.backdateNote')}</p>
        ) : (
          <p className="mt-2 text-[12px] text-gray-400 dark:text-gray-500">{t('sales.manual.backdateHint')}</p>
        )}
      </div>

      {/* Lines */}
      <div className={prodCardCls}>
        <div className="flex flex-wrap items-center gap-3 border-b border-gray-100 dark:border-gray-800 px-5 py-4">
          <h2 className="text-sm font-semibold text-gray-900 dark:text-gray-100">{t('sales.manual.lines')}</h2>
          <div className="ml-auto w-full sm:w-96" data-product-search>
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
                  <th className={thRightCls}>{t('sales.manual.price')}</th>
                  <th className={thRightCls}>{t('sales.manual.lineTotal')}</th>
                  <th className="w-10" />
                </tr>
              </thead>
              <tbody>
                {computed.map(c => (
                  <tr key={c.key} className="border-b border-gray-50 dark:border-gray-800/60 last:border-0 align-top">
                    <td className={cn(tdCls, 'min-w-[180px] pt-4 text-gray-900 dark:text-gray-100')}>{c.p?.name ?? '—'}</td>
                    <td className={cn(tdCls, 'min-w-[170px]')}>
                      {c.p && isPlain(c.p.variants) && c.v ? (
                        <span className="block pt-2 text-sm text-gray-700 dark:text-gray-300">{unitOfProduct(c.productId)}</span>
                      ) : <select
                        data-line-size={c.key}
                        value={c.variantId}
                        onChange={e => pickSize(c.key, e.target.value)}
                        className={cn(prodFieldCls, !c.v && 'border-amber-300 dark:border-amber-500/50')}
                      >
                        <option value="" disabled>{t('sales.manual.pickSize')}</option>
                        {(c.p?.variants ?? []).map(v => (
                          <option key={v.id} value={v.id}>{variantLabel(v) || unitOfProduct(c.productId)}</option>
                        ))}
                      </select>}
                    </td>
                    <td className={cn(tdCls, 'w-24')}>
                      <NumberInput
                        data-line-qty={c.key}
                        inputMode="decimal"
                        value={c.qtyRaw}
                        onChange={e => patchLine(c.key, { qty: e.target.value })}
                        className={cn(prodFieldCls, 'text-right tabular-nums', !c.qtyValid && 'border-red-300 dark:border-red-500/50')}
                      />
                    </td>
                    <td className={cn(tdCls, 'w-36')}>
                      <NumberInput
                        inputMode="decimal"
                        value={c.priceRaw}
                        onChange={e => patchLine(c.key, { price: e.target.value })}
                        className={cn(prodFieldCls, 'text-right tabular-nums', !c.priceValid && 'border-red-300 dark:border-red-500/50')}
                      />
                    </td>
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
      </div>

      {/* Refund + totals */}
      <div className="grid gap-5 lg:grid-cols-[1fr_360px]">
        <div className={cn(prodCardCls, 'p-5 space-y-4')}>
          <div>
            <span className={prodLabelCls}>{t('returnsPage.manual.refundMethod')}</span>
            {customer ? (
              <p className="text-sm text-gray-700 dark:text-gray-300">{t('returnsPage.manual.credit')}</p>
            ) : (
              <Segmented
                options={REFUND_METHODS.map(m => ({ value: m, label: t(`sales.manual.pay.${m}`) }))}
                value={refundMethod}
                onChange={setRefundMethod}
              />
            )}
          </div>
          <label className="block">
            <span className={prodLabelCls}>{t('returnsPage.reason')}</span>
            <input value={reason} onChange={e => setReason(e.target.value.slice(0, MANUAL_RETURN_REASON_MAX))} placeholder={t('returnsPage.manual.reasonPlaceholder')} className={prodFieldCls} />
          </label>
          <NoteField value={note} onChange={v => setNote(v.slice(0, MANUAL_RETURN_NOTE_MAX))} />
        </div>
        <div>
          <TotalsBox rows={[
            { label: t('returnsPage.quantity'), value: String(totalQty) },
            { label: customer ? t('returnsPage.manual.credit') : t(`sales.manual.pay.${refundMethod}`), value: formatPrice(total) },
            { label: t('returnsPage.refund'), value: formatPrice(total), strong: true },
          ]} />
        </div>
      </div>

      <FormFooter
        onCancel={() => router.push('/qaytarishlar')}
        onSave={save}
        saving={saving}
        disabled={!valid}
        disabledReason={invalidReason}
        total={{ label: t('returnsPage.refund'), value: formatPrice(total) }}
      />
    </div>
  )
}
