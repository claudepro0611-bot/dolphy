'use client'

import { NumberInput } from '@/components/ui/NumberInput'
// Retail (do'kon) voice confirmation cards besides kirim (VoiceKirimCard):
// - RetailPayCard: customer payment, posted through record_customer_payment
//   (repay_nasiya fallback, lib/customer-payment.ts). Owner / admin / 'nasiya'.
// - RetailSaleCard: customer sale, posted through create_manual_sale with the
//   same payload as /sotuvlar/yangi (lib/manual-sale.ts): customer, lines
//   (size / colour pick, qty, price prefilled from the list price, editable),
//   payment split (default cash, nasiya when said). Owner / admin / 'pos';
//   the debt part needs 'nasiya'. Nothing is saved before "Tasdiqlash".

import { useCallback, useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import { Loader2, Plus, X } from 'lucide-react'
import type { SupabaseClient } from '@supabase/supabase-js'
import { toast } from '@/lib/toast'
import { createClient } from '@/lib/supabase/client'
import { fetchAllRows } from '@/lib/supabase/helpers'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { useCurrency } from '@/lib/currency/CurrencyContext'
import { useSession } from '@/lib/session/SessionContext'
import { useWriteBranchId } from '@/lib/session/useBranch'
import { eqBranch } from '@/lib/branchStock'
import { withDefaultPermissions, type Permissions } from '@/lib/permissions'
import { untypedRpc } from '@/lib/approvals'
import { cn } from '@/lib/utils'
import { fillText } from '@/lib/production-controls'
import { detectVariant } from '@/lib/voice-local'
import type { VoiceAction } from '@/lib/voice-command'
import {
  MANUAL_SALE_RPC, isManualSaleMissing, manualSaleError, numIn, paidSum, parseManualSaleResult, round2, splitItems,
  splitMatches, type ManualSalePayload, type PaymentSplit,
} from '@/lib/manual-sale'
import {
  PAY_METHOD_KEY, RETAIL_PAY_METHODS, customerPaymentErrorKey, parseAmount, recordCustomerPayment, type RetailPayMethod,
} from '@/lib/customer-payment'
import { useCanAcceptCustomerPayment, useDebtCustomers } from '@/components/customers/CustomerPaymentDialog'
import { SearchSelect } from '@/components/ui/SearchSelect'
import { Segmented, prodFieldCls, prodLabelCls, secondaryBtnCls } from '@/components/production/ProdKit'
import type { RetailVoiceCatalog } from '@/components/kirim/VoiceKirimCard'
import { isValidQty } from '@/lib/qty'

const primaryCls = 'inline-flex h-9 items-center justify-center gap-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 dark:bg-gray-100 dark:hover:bg-white px-4 text-sm font-medium text-white dark:text-gray-900 transition-colors disabled:opacity-50 disabled:cursor-not-allowed'
const iconBtnCls = 'flex h-7 w-7 items-center justify-center rounded-lg text-gray-400 hover:text-red-600 dark:hover:text-red-400 transition-colors'

type PayAction = Extract<VoiceAction, { action: 'create_customer_payment' }>
type SaleAction = Extract<VoiceAction, { action: 'create_sale' }>

function CardHead({ label, confidence, missing }: { label: string; confidence: number; missing: string[] }) {
  const { t } = useLanguage()
  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <span className="rounded-full bg-gray-100 dark:bg-gray-800 px-2 py-0.5 text-xs font-medium text-gray-700 dark:text-gray-300">{label}</span>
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
    </>
  )
}

// ---------------------------------------------------------------------------
// Customer payment

export function RetailPayCard({ command, missing, confidence, onCancel, onClose }: {
  command: PayAction
  missing: string[]
  confidence: number
  onCancel: () => void
  onClose: () => void
}) {
  const { t } = useLanguage()
  const { formatPrice } = useCurrency()
  const canPay = useCanAcceptCustomerPayment()
  const { customers, loading } = useDebtCustomers(true)
  const [customerId, setCustomerId] = useState(command.customer_id ?? '')
  const [amount, setAmount] = useState(command.amount !== null ? String(command.amount) : '')
  const [method, setMethod] = useState<RetailPayMethod>(command.method ?? 'cash')
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState<{ amount: number; customerId: string; legacy: boolean } | null>(null)

  const customer = customers.find(c => c.id === customerId) ?? null
  const value = parseAmount(amount)
  const amountOk = Number.isFinite(value) && value > 0
  const debt = customer?.debt ?? 0
  const exceeds = amountOk && !!customer && value > Math.max(0, debt) + 0.004

  const problems: string[] = []
  if (!customer) problems.push(t('voiceExtra.pay.customerNeed'))
  else if (debt <= 0) problems.push(t('custPay.need.noDebt'))
  if (!amountOk) problems.push(t('voiceExtra.pay.amountNeed'))
  if (exceeds) problems.push(t('custPay.errors.exceeds'))
  const valid = canPay && problems.length === 0

  const options = useMemo(() => customers.map(c => ({
    value: c.id,
    label: c.name,
    sublabel: c.debt > 0 ? `${t('custPay.debt')}: ${formatPrice(c.debt)}` : c.debt < 0 ? `${t('custPay.advance')}: ${formatPrice(-c.debt)}` : t('custPay.noDebt'),
  })), [customers, formatPrice, t])

  async function confirm() {
    if (!valid || saving || saved) return
    setSaving(true)
    const { result, error } = await recordCustomerPayment(createClient(), {
      customer_id: customerId, amount: round2(value), method, pay_date: new Date().toISOString(), note: null,
    }, { allowLegacy: true })
    setSaving(false)
    if (error || !result) { toast.error(t(customerPaymentErrorKey(error))); return }
    toast.success(t('custPay.saved'))
    setSaved({ amount: result.amount ?? value, customerId, legacy: result.legacy })
  }

  if (!canPay) return <p className="text-[13px] text-amber-700 dark:text-amber-400">{t('custPay.noPermission')}</p>

  if (saved) {
    return (
      <div className="space-y-3">
        <p className="text-sm font-medium text-gray-900 dark:text-gray-100">{fillText(t('voiceExtra.pay.saved'), { amount: formatPrice(saved.amount) })}</p>
        <div className="flex flex-wrap gap-2">
          <Link href={`/customers/${saved.customerId}/qarzdorlik-tarixi`} onClick={onClose} className={primaryCls}>{t('voiceExtra.pay.openHistory')}</Link>
          <Link href="/tolovlar" onClick={onClose} className={secondaryBtnCls}>{t('voiceExtra.pay.openPayments')}</Link>
          <button type="button" onClick={onCancel} className={secondaryBtnCls}>{t('voice.again')}</button>
        </div>
      </div>
    )
  }

  return (
    <div className="space-y-4">
      <CardHead label={t('voiceExtra.actions.create_customer_payment')} confidence={confidence} missing={missing} />
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div>
          <span className={prodLabelCls}>{t('custPay.customer')}</span>
          <SearchSelect options={options} value={customerId} onChange={setCustomerId} placeholder={loading ? t('common.loading') : t('custPay.selectCustomer')} />
          {!customerId && command.customer_name_heard && (
            <p className="mt-1 text-[12px] text-amber-700 dark:text-amber-400">{fillText(t('voice.card.customerNotFound'), { name: command.customer_name_heard })}</p>
          )}
          {customer && (
            <p className="mt-1 text-[12px] text-gray-500 dark:text-gray-400">
              {t('custPay.debt')}: <span className={cn('tabular-nums font-medium', debt > 0 ? 'text-red-600 dark:text-red-400' : 'text-gray-900 dark:text-gray-100')}>{formatPrice(Math.max(0, debt))}</span>
            </p>
          )}
        </div>
        <label className="block">
          <span className={prodLabelCls}>{t('custPay.amount')}</span>
          <div className="flex items-center gap-2">
            <NumberInput inputMode="decimal" value={amount} onChange={e => setAmount(e.target.value)} placeholder="0" className={cn(prodFieldCls, 'text-right tabular-nums', exceeds && 'border-red-300 dark:border-red-500/50')} />
            <button type="button" onClick={() => setAmount(debt > 0 ? String(debt) : '')} disabled={!customer || debt <= 0} className={cn(secondaryBtnCls, 'shrink-0 disabled:opacity-50')}>
              {t('custPay.all')}
            </button>
          </div>
        </label>
      </div>
      <div>
        <span className={prodLabelCls}>{t('custPay.methodLabel')}</span>
        <Segmented options={RETAIL_PAY_METHODS.map(m => ({ value: m, label: t(PAY_METHOD_KEY[m]) }))} value={method} onChange={setMethod} />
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

// ---------------------------------------------------------------------------
// Customer sale (create_manual_sale)

interface CatalogProduct { id: string; name: string; sku: string | null; price: number; status?: string }
interface CatalogSize { id: string; product_id: string; size: string; color: string | null; stock: number; selling_price: number; purchase_price: number }

interface Variant { id: string; productId: string; size: string; color: string; stock: number; price: number; rows: { id: string; stock: number }[] }

/** The branch's sellable variants, merged per product + size + colour (same as /sotuvlar/yangi). */
function useBranchVariants(branchId: string | null) {
  const [variants, setVariants] = useState<Variant[]>([])
  const [products, setProducts] = useState<CatalogProduct[]>([])
  const [loading, setLoading] = useState(true)

  const load = useCallback(async () => {
    if (!branchId) { setVariants([]); setProducts([]); setLoading(false); return }
    const supabase = createClient() as unknown as SupabaseClient
    const cat = await untypedRpc(supabase as never, 'pos_catalog', { p_branch_id: branchId })
    let prodRows = ((cat.data as { products?: CatalogProduct[] } | null)?.products ?? []) as CatalogProduct[]
    let sizeRows = ((cat.data as { sizes?: CatalogSize[] } | null)?.sizes ?? []) as CatalogSize[]
    if (cat.error || !cat.data) {
      const [p, s] = await Promise.all([
        fetchAllRows((from, to) => supabase.from('products').select('id, name, sku, price, status').eq('status', 'active').order('id').range(from, to)),
        fetchAllRows((from, to) => eqBranch(supabase.from('product_sizes').select('id, product_id, size, color, stock, purchase_price, selling_price'), branchId).order('id').range(from, to)),
      ])
      prodRows = p.data as CatalogProduct[]
      sizeRows = s.data as CatalogSize[]
    }
    const prodById = new Map(prodRows.map(p => [p.id, p]))
    const groups = new Map<string, CatalogSize[]>()
    for (const r of sizeRows) {
      if (!prodById.has(r.product_id)) continue
      const k = `${r.product_id}|${r.size}|${r.color ?? ''}`
      const list = groups.get(k)
      if (list) list.push(r)
      else groups.set(k, [r])
    }
    const next: Variant[] = []
    for (const g of groups.values()) {
      g.sort((a, b) => Number(b.stock) - Number(a.stock))
      const r = g[0]
      const p = prodById.get(r.product_id)
      if (!p) continue
      next.push({
        id: r.id, productId: p.id, size: r.size, color: r.color ?? '',
        stock: g.reduce((sum, x) => sum + Number(x.stock), 0),
        price: Number(r.selling_price) > 0 ? Number(r.selling_price) : Number(p?.price) > 0 ? Number(p.price) : 0,
        rows: g.map(x => ({ id: x.id, stock: Number(x.stock) })),
      })
    }
    next.sort((a, b) => a.size.localeCompare(b.size, undefined, { numeric: true }) || a.color.localeCompare(b.color))
    setProducts(prodRows)
    setVariants(next)
    setLoading(false)
  }, [branchId])

  useEffect(() => { setLoading(true); load().catch(() => setLoading(false)) }, [load])
  return { variants, products, loading, reload: load }
}

type PayMode = 'cash' | 'card' | 'transfer' | 'debt' | 'split'
const PAY_KEYS = ['cash', 'card', 'transfer', 'debt'] as const
type PayInput = Record<typeof PAY_KEYS[number], string>

interface SaleLine { key: string; productId: string; heard: string; variantId: string; qty: string; price: string }

let seq = 0
const nextKey = () => `s${++seq}`
const variantLabel = (v: Variant) => [v.size, v.color].filter(Boolean).join(' · ')
const optNum = (v: string) => (v.trim() ? numIn(v) : 0)

export function RetailSaleCard({ command, missing, confidence, catalog, onCancel, onClose }: {
  command: SaleAction
  missing: string[]
  confidence: number
  catalog: RetailVoiceCatalog
  onCancel: () => void
  onClose: () => void
}) {
  const { t } = useLanguage()
  const { formatPrice } = useCurrency()
  const { profile } = useSession()
  const branchId = useWriteBranchId()
  const isOwnerAdmin = profile?.role === 'owner' || profile?.role === 'admin'
  const perms = withDefaultPermissions(profile?.permissions as Partial<Permissions> | null)
  const canSell = isOwnerAdmin || perms.pos
  const canDebt = isOwnerAdmin || perms.nasiya
  const { variants, products, loading } = useBranchVariants(branchId)

  const [customerId, setCustomerId] = useState(() => (catalog.customers.some(c => c.id === command.customer_id) ? command.customer_id as string : ''))
  const [payMode, setPayMode] = useState<PayMode>(command.payment ?? 'cash')
  const [split, setSplit] = useState<PayInput>({ cash: '', card: '', transfer: '', debt: '' })
  const [lines, setLines] = useState<SaleLine[]>(() => command.lines.map(l => ({
    key: nextKey(), productId: l.item_id ?? '', heard: l.item_name_heard, variantId: '',
    qty: l.qty !== null && l.qty > 0 ? String(l.qty) : '', price: l.price !== null ? String(l.price) : '',
  })))
  const [saving, setSaving] = useState(false)
  const [rpcMissing, setRpcMissing] = useState(false)
  const [saved, setSaved] = useState<{ id: string | null; total: number } | null>(null)

  const variantsByProduct = useMemo(() => {
    const m = new Map<string, Variant[]>()
    for (const v of variants) {
      const list = m.get(v.productId)
      if (list) list.push(v)
      else m.set(v.productId, [v])
    }
    return m
  }, [variants])
  const variantById = useMemo(() => new Map(variants.map(v => [v.id, v])), [variants])

  const pickVariant = useCallback((productId: string, heard: string): Variant | undefined => {
    const vs = variantsByProduct.get(productId) ?? []
    const inStock = vs.filter(v => v.stock > 0)
    if (inStock.length === 1) return inStock[0]
    if (vs.length === 1) return vs[0]
    const sizes = [...new Set(vs.map(v => v.size))]
    const colors = [...new Set(vs.map(v => v.color).filter(Boolean))]
    const { size, color } = detectVariant(heard, sizes, colors)
    const hit = vs.filter(v => (!size || v.size === size) && (!color || v.color === color))
    if ((size || color) && hit.length === 1) return hit[0]
    const stocked = hit.filter(v => v.stock > 0)
    if ((size || color) && stocked.length === 1) return stocked[0]
    return undefined
  }, [variantsByProduct])

  // Once the branch catalog is in: pick the heard size / colour and the list price.
  const [prefilled, setPrefilled] = useState(false)
  useEffect(() => {
    if (loading || prefilled) return
    setPrefilled(true)
    setLines(prev => prev.map(l => {
      if (!l.productId || !variantsByProduct.has(l.productId)) return { ...l, productId: '' }
      const v = pickVariant(l.productId, l.heard)
      return v ? { ...l, variantId: v.id, price: l.price || String(v.price) } : l
    }))
  }, [loading, prefilled, pickVariant, variantsByProduct])

  function patch(key: string, p: Partial<SaleLine>) {
    setLines(prev => prev.map(l => (l.key === key ? { ...l, ...p } : l)))
  }
  function setProduct(key: string, productId: string) {
    const l = lines.find(x => x.key === key)
    const v = productId ? pickVariant(productId, l?.heard ?? '') : undefined
    patch(key, { productId, variantId: v?.id ?? '', price: v ? String(v.price) : '' })
  }
  function setVariant(key: string, variantId: string) {
    const v = variantById.get(variantId)
    patch(key, { variantId, ...(v ? { price: String(v.price) } : {}) })
  }

  const qtyByVariant = new Map<string, number>()
  for (const l of lines) {
    const q = numIn(l.qty)
    if (l.variantId && q > 0) qtyByVariant.set(l.variantId, (qtyByVariant.get(l.variantId) ?? 0) + q)
  }
  const computed = lines.map(l => {
    const v = variantById.get(l.variantId)
    const qty = numIn(l.qty)
    const qtyValid = isValidQty(qty)
    const price = numIn(l.price)
    const priceValid = Number.isFinite(price) && price >= 0
    const over = !!v && (qtyByVariant.get(v.id) ?? 0) > v.stock
    return { ...l, qtyRaw: l.qty, priceRaw: l.price, v, qty, qtyValid, price, priceValid, over, total: qtyValid && priceValid ? round2(qty * round2(price)) : 0 }
  })
  const total = round2(computed.reduce((s, c) => s + c.total, 0))
  const payment: PaymentSplit = payMode === 'split'
    ? { cash: optNum(split.cash), card: optNum(split.card), transfer: optNum(split.transfer), debt: optNum(split.debt) }
    : { cash: 0, card: 0, transfer: 0, debt: 0, [payMode]: total }
  const payValid = PAY_KEYS.every(k => Number.isFinite(payment[k]) && payment[k] >= 0)
  const usesDebt = payValid && payment.debt > 0
  const customer = catalog.customers.find(c => c.id === customerId) ?? null

  const problems: string[] = []
  if (!branchId) problems.push(t('branches.errors.branchRequired'))
  if (computed.length === 0) problems.push(t('voice.need.lines'))
  if (computed.some(c => !c.productId)) problems.push(t('voice.need.item'))
  if (computed.some(c => c.productId && !c.v)) problems.push(t('voiceExtra.sale.needVariant'))
  if (computed.some(c => !c.qtyValid)) problems.push(numIn(computed.find(c => !c.qtyValid)?.qtyRaw ?? '') > 0 ? t('voiceExtra.sale.needQtyInt') : t('voice.need.qty'))
  if (computed.some(c => !c.priceValid)) problems.push(t('voice.need.price'))
  if (computed.some(c => c.over)) problems.push(t('voice.need.overStock'))
  if (computed.length > 0 && total <= 0) problems.push(t('sales.manual.need.total'))
  if (total > 0 && (!payValid || !splitMatches(payment, total))) problems.push(t('voiceExtra.sale.needSplit'))
  if (usesDebt && !customer) problems.push(t('voiceExtra.sale.needCustomerForDebt'))
  if (usesDebt && !canDebt) problems.push(t('voiceExtra.sale.debtForbidden'))
  const valid = canSell && !rpcMissing && !loading && problems.length === 0

  async function confirm() {
    if (!valid || saving || saved) return
    setSaving(true)
    const payload: ManualSalePayload = {
      sale_date: new Date().toISOString(),
      branch_id: branchId,
      customer_id: customer?.id ?? null,
      customer_name: customer ? null : t('dashboard.recentSales.guestCustomer'),
      items: splitItems(computed.map(c => ({ sizeId: c.v!.id, rows: c.v!.rows, quantity: c.qty, price: round2(c.price), discountPct: 0 }))),
      discount_amount: 0,
      payment: { cash: round2(payment.cash), card: round2(payment.card), transfer: round2(payment.transfer), debt: round2(payment.debt) },
      note: null,
    }
    const { data, error } = await untypedRpc(createClient(), MANUAL_SALE_RPC, { p_data: payload })
    setSaving(false)
    if (error) {
      if (isManualSaleMissing(error)) { setRpcMissing(true); toast.error(t('sales.manual.notAvailable')); return }
      toast.error(t(manualSaleError(error).key))
      return
    }
    const res = parseManualSaleResult(data)
    toast.success(t('sales.manual.saved'))
    setSaved({ id: res.transactionId, total: res.total ?? total })
  }

  if (!canSell) return <p className="text-[13px] text-amber-700 dark:text-amber-400">{t('voiceExtra.sale.noPos')}</p>

  if (saved) {
    return (
      <div className="space-y-3">
        <p className="text-sm font-medium text-gray-900 dark:text-gray-100">{fillText(t('voiceExtra.sale.saved'), { amount: formatPrice(saved.total) })}</p>
        <div className="flex flex-wrap gap-2">
          {saved.id && <Link href={`/sotuvlar?sale=${saved.id}`} onClick={onClose} className={primaryCls}>{t('voiceExtra.sale.openSale')}</Link>}
          <button type="button" onClick={onCancel} className={secondaryBtnCls}>{t('voice.again')}</button>
        </div>
      </div>
    )
  }

  const customerOptions = [{ value: '', label: t('voiceExtra.sale.guest') }, ...catalog.customers.map(c => ({ value: c.id, label: c.name }))]
  const productOptions = products.filter(p => variantsByProduct.has(p.id)).map(p => {
    const stock = (variantsByProduct.get(p.id) ?? []).reduce((s, v) => s + v.stock, 0)
    return { value: p.id, label: p.sku ? `${p.name} · ${p.sku}` : p.name, sublabel: `${stock} ${t('sales.manual.pcs')}` }
  })
  const payOptions: { value: PayMode; label: string; disabled?: boolean }[] = [
    { value: 'cash', label: t('sales.manual.pay.cash') },
    { value: 'card', label: t('sales.manual.pay.card') },
    { value: 'transfer', label: t('sales.manual.pay.transfer') },
    { value: 'debt', label: t('sales.manual.pay.debt'), disabled: !canDebt },
    { value: 'split', label: t('voiceExtra.sale.payment') + ' +' },
  ]

  return (
    <div className="space-y-4">
      <CardHead label={t('voice.actions.create_sale')} confidence={confidence} missing={missing} />
      {rpcMissing && <p className="text-[13px] text-gray-600 dark:text-gray-400">{t('sales.manual.notAvailable')}</p>}

      <div>
        <span className={prodLabelCls}>{customerId ? t('voice.card.customer') : t('voice.card.customerAsk')}</span>
        <SearchSelect options={customerOptions} value={customerId} onChange={setCustomerId} placeholder={t('voice.card.selectCustomer')} />
        {!customerId && command.customer_name_heard && (
          <p className="mt-1 text-[12px] text-amber-700 dark:text-amber-400">{fillText(t('voice.card.customerNotFound'), { name: command.customer_name_heard })}</p>
        )}
      </div>

      <div className="rounded-xl border border-gray-100 dark:border-gray-800">
        <div className="hidden sm:grid grid-cols-[1fr_5rem_8rem_2rem] gap-2 border-b border-gray-100 dark:border-gray-800 px-3 py-2 text-[12px] font-medium text-gray-500 dark:text-gray-400">
          <span>{t('voice.card.item')}</span>
          <span className="text-right">{t('voice.card.qty')}</span>
          <span className="text-right">{t('voice.card.price')}</span>
          <span />
        </div>
        {loading ? (
          <p className="flex items-center justify-center gap-2 px-3 py-4 text-[13px] text-gray-500 dark:text-gray-400"><Loader2 className="h-3.5 w-3.5 animate-spin" /> {t('voice.retail.loading')}</p>
        ) : computed.length === 0 ? (
          <p className="px-3 py-4 text-center text-[13px] text-gray-400 dark:text-gray-500">{t('voice.need.lines')}</p>
        ) : computed.map(c => {
          const vs = variantsByProduct.get(c.productId) ?? []
          return (
            <div key={c.key} className="grid grid-cols-1 sm:grid-cols-[1fr_5rem_8rem_2rem] items-start gap-2 border-b border-gray-50 dark:border-gray-800/60 last:border-0 px-3 py-2">
              <div className="min-w-0 space-y-1.5">
                <SearchSelect options={productOptions} value={c.productId} onChange={v => setProduct(c.key, v)} placeholder={t('voice.card.selectItem')} />
                {!c.productId && c.heard && (
                  <p className="text-[12px] text-amber-700 dark:text-amber-400">{fillText(t('voice.card.notFound'), { name: c.heard })}</p>
                )}
                {c.productId && (
                  <select value={c.v ? c.variantId : ''} onChange={e => setVariant(c.key, e.target.value)} aria-label={t('voice.retail.variant')} className={prodFieldCls}>
                    <option value="">{t('voice.retail.selectVariant')}</option>
                    {vs.map(v => (
                      <option key={v.id} value={v.id} disabled={v.stock <= 0 && v.id !== c.variantId}>
                        {variantLabel(v) || '—'} — {v.stock > 0 ? `${v.stock} ${t('sales.manual.pcs')}` : t('sales.manual.outOfStock')}
                      </option>
                    ))}
                  </select>
                )}
                {c.over && c.v && <p className="text-[12px] text-red-600 dark:text-red-400">{t('sales.manual.available')}: {c.v.stock}</p>}
              </div>
              <NumberInput inputMode="decimal" value={c.qtyRaw} onChange={e => patch(c.key, { qty: e.target.value })} placeholder="0" aria-label={t('voice.card.qty')}
                className={cn(prodFieldCls, 'text-right tabular-nums', (c.over || (c.qtyRaw.trim() !== '' && !c.qtyValid)) && 'border-red-300 dark:border-red-500/50')} />
              <div>
                <NumberInput inputMode="decimal" value={c.priceRaw} onChange={e => patch(c.key, { price: e.target.value })} placeholder="0" aria-label={t('voice.card.price')} className={cn(prodFieldCls, 'text-right tabular-nums')} />
                {c.v && c.priceValid && round2(c.price) !== round2(c.v.price) && (
                  <button type="button" onClick={() => patch(c.key, { price: String(c.v!.price) })}
                    className="mt-1 block w-full text-right text-[12px] text-gray-600 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100 transition-colors">
                    {t('sales.manual.listPrice')}: {formatPrice(c.v.price)}
                  </button>
                )}
              </div>
              <button type="button" onClick={() => setLines(prev => prev.filter(l => l.key !== c.key))} aria-label={t('voice.card.removeLine')} className={cn(iconBtnCls, 'mt-1')}>
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )
        })}
        <div className="flex items-center justify-between gap-2 px-3 py-2">
          <button type="button" onClick={() => setLines(prev => [...prev, { key: nextKey(), productId: '', heard: '', variantId: '', qty: '1', price: '' }])}
            className="inline-flex items-center gap-1 text-[13px] font-medium text-gray-600 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100 transition-colors">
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

      <div className="space-y-2">
        <span className={prodLabelCls}>{t('voiceExtra.sale.payment')}</span>
        <Segmented options={payOptions} value={payMode} onChange={setPayMode} />
        {payMode === 'split' && (
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {PAY_KEYS.map(k => (
              <label key={k} className="block">
                <span className="mb-1 block text-[12px] text-gray-500 dark:text-gray-400">{t(`sales.manual.pay.${k}`)}</span>
                <NumberInput inputMode="decimal" value={split[k]} placeholder="0" disabled={k === 'debt' && !canDebt}
                  onChange={e => setSplit(prev => ({ ...prev, [k]: e.target.value }))} className={cn(prodFieldCls, 'text-right tabular-nums')} />
              </label>
            ))}
          </div>
        )}
        {payMode === 'split' && total > 0 && payValid && !splitMatches(payment, total) && (
          <p className="text-[12px] text-amber-700 dark:text-amber-400">
            {total - paidSum(payment) > 0 ? t('sales.manual.underpaid') : t('sales.manual.overpaid')}: <span className="tabular-nums font-medium">{formatPrice(Math.abs(round2(total - paidSum(payment))))}</span>
          </p>
        )}
      </div>

      {!valid && problems.length > 0 && <p role="status" className="text-[12px] text-amber-700 dark:text-amber-400">{problems.join(' · ')}</p>}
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
