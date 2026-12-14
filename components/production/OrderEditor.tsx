'use client'

import { NumberInput } from '@/components/ui/NumberInput'
// Customer order editor (migration 20261110000021): customer with balance
// summary, order date, delivery date (required), preferred warehouse, price
// list, VAT, lines (item, qty, price auto from the list, discount), totals.
// Create: "Tasdiqlash" (status confirmed) or "Qoralama sifatida saqlash";
// edit: allowed while the order is draft / confirmed and no posted sale is
// linked (the server re-checks: DETAIL order_locked). Saves through
// prod_save_order (+ prod_set_order_status when a draft is confirmed). A new
// order is autosaved as a local draft (useFormDraft). Orders move neither
// stock nor money.

import { useEffect, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { Loader2, Lock, RotateCcw, X } from 'lucide-react'
import { toast } from '@/lib/toast'
import { createClient } from '@/lib/supabase/client'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { useCurrency } from '@/lib/currency/CurrencyContext'
import { localYmd } from '@/lib/utils/date'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { SearchSelect } from '@/components/ui/SearchSelect'
import {
  BackLink, FieldError, FormFooter, MoreFields, NoteField, PageHeader, Segmented, TotalsBox,
  prodCardCls, prodFieldCls, prodLabelCls,
} from '@/components/production/ProdKit'
import { DocDateInput, useApprovalRetry } from '@/components/production/ControlKit'
import { useAccounting } from '@/components/production/AccountingKit'
import { UnitQtyInput, entryToBase } from '@/components/production/RecipeKit'
import { useProdRefs } from '@/components/production/useProdRefs'
import { NotAvailableNote } from '@/components/production/InventoryKit'
import { CustomerSummary, usePriceLists, useProdCustomers } from '@/components/production/SalesKit'
import { DraftBanner } from '@/components/production/DraftBanner'
import { WarehouseOptions, catalogItemOptions, missingReason } from '@/components/production/PickerHints'
import { Term } from '@/components/production/Term'
import { useOrderErrorText, useOrdersAvailable } from '@/components/production/OrdersKit'
import { useFormDraft } from '@/lib/useFormDraft'
import { addDaysYmd, fillText } from '@/lib/production-controls'
import { round2, round3, toInputString, unitKey, warehousesFor, PROD_STORAGE_TYPES, type EntryUnit } from '@/lib/production'
import { VAT_PRESETS, lineAmount, resolvePrice, saleTotals, vatOf } from '@/lib/sales'
import { ORDER_COLS, ORDER_MAX_DELIVERY_DAYS, ORDER_MAX_LINES, type OrderRow } from '@/lib/orders'
import { DateInput } from '@/components/ui/date-input'

interface Line {
  key: string
  /** Existing order line id (update in place); absent = new line. */
  id?: string
  itemId: string
  value: string
  unit: EntryUnit
  /** null = auto from the price list (not sent); a string once the user typed a price. */
  price: string | null
  discount: string
}

type VatMode = '0' | '12' | 'custom'

interface OrderDraft {
  orderDate: string; deliveryDate: string; customerId: string; warehouseId: string; priceListId: string
  vatMode: VatMode; vatCustom: string; lines: Line[]; note: string
}

const numIn = (v: string) => {
  const n = Number(v.replace(',', '.').replace(/\s/g, ''))
  return Number.isFinite(n) ? n : NaN
}

let seq = 0
const nextKey = () => `o${Date.now().toString(36)}${++seq}`

const vatModeOf = (rate: number): { mode: VatMode; custom: string } =>
  rate === 0 ? { mode: '0', custom: '' } : rate === 12 ? { mode: '12', custom: '' } : { mode: 'custom', custom: String(rate) }

export function OrderEditor({ orderId }: { orderId?: string }) {
  const { t } = useLanguage()
  const approval = useApprovalRetry()
  const errorText = useOrderErrorText()
  const { formatPrice } = useCurrency()
  const router = useRouter()
  const available = useOrdersAvailable()
  const { items, warehouses, itemById } = useProdRefs()
  const { customers, ageing, loading: customersLoading } = useProdCustomers()
  const { lists } = usePriceLists()
  const editing = !!orderId

  const [orderDate, setOrderDate] = useState('')
  const [deliveryDate, setDeliveryDate] = useState('')
  const [customerId, setCustomerId] = useState('')
  const [warehouseId, setWarehouseId] = useState('')
  const [priceListId, setPriceListId] = useState('')
  const [vatMode, setVatMode] = useState<VatMode>('0')
  const [vatCustom, setVatCustom] = useState('')
  const [lines, setLines] = useState<Line[]>([])
  const [note, setNote] = useState('')
  const [saving, setSaving] = useState<'draft' | 'confirm' | null>(null)
  const [existing, setExisting] = useState<OrderRow | null>(null)
  const [locked, setLocked] = useState(false)
  const [loadingOrder, setLoadingOrder] = useState(editing)
  // A restored draft / loaded order keeps its price list and VAT (the customer effect would reset them).
  const skipCustomerReset = useRef(false)

  // Client clock only (avoids a hydration mismatch).
  useEffect(() => {
    if (editing) return
    const today = localYmd()
    setOrderDate(today)
    setDeliveryDate(addDaysYmd(today, 1))
    const c = new URLSearchParams(window.location.search).get('customer')
    if (c) setCustomerId(c)
  }, [editing])

  // Edit: load the order and its lines.
  useEffect(() => {
    if (!orderId || !available) return
    let alive = true
    const supabase = createClient()
    ;(async () => {
      const [oRes, lRes, sRes] = await Promise.all([
        supabase.from('prod_sales_orders').select(ORDER_COLS).eq('id', orderId).maybeSingle(),
        supabase.from('prod_sales_order_items').select('id, sort_order, item_id, unit, qty, price, price_source, discount_pct').eq('order_id', orderId).order('sort_order').order('id'),
        supabase.from('prod_sales').select('id', { count: 'exact', head: true }).eq('order_id', orderId).eq('status', 'posted'),
      ])
      if (!alive) return
      const o = (oRes.data as OrderRow | null) ?? null
      setExisting(o)
      if (o) {
        skipCustomerReset.current = true
        setOrderDate(o.order_date.slice(0, 10))
        setDeliveryDate(o.delivery_date.slice(0, 10))
        setCustomerId(o.customer_id)
        setWarehouseId(o.warehouse_id ?? '')
        setPriceListId(o.price_list_id ?? '')
        const v = vatModeOf(Number(o.vat_rate))
        setVatMode(v.mode)
        setVatCustom(v.custom)
        setNote(o.note ?? '')
        setLines((lRes.data ?? []).map(l => ({
          key: l.id, id: l.id, itemId: l.item_id, value: toInputString(Number(l.qty)), unit: (l.unit || 'pcs') as EntryUnit,
          price: l.price_source === 'manual' ? (toInputString(Number(l.price)) || '0') : null,
          discount: toInputString(Number(l.discount_pct)),
        })))
        setLocked(!(o.status === 'draft' || o.status === 'confirmed') || (sRes.count ?? 0) > 0)
      }
      setLoadingOrder(false)
    })()
    return () => { alive = false }
  }, [orderId, available])

  const draft = useFormDraft<OrderDraft>('order', {
    orderDate, deliveryDate, customerId, warehouseId, priceListId, vatMode, vatCustom, lines, note,
  }, d => {
    skipCustomerReset.current = true
    setOrderDate(d.orderDate); setDeliveryDate(d.deliveryDate); setCustomerId(d.customerId); setWarehouseId(d.warehouseId)
    setPriceListId(d.priceListId); setVatMode(d.vatMode); setVatCustom(d.vatCustom); setLines(d.lines ?? []); setNote(d.note)
  }, {
    enabled: !editing,
    ready: !customersLoading,
    isEmpty: d => !d.customerId && (d.lines ?? []).length === 0 && !d.note,
  })

  const customer = customers.find(c => c.id === customerId)
  const accounting = useAccounting()
  const firmNoVat = accounting.available && !accounting.settings.vatPayer
  // A new customer resets the list to "automatic" and VAT to 12% for VAT payers (as in the sale form).
  useEffect(() => {
    if (!customer) return
    if (skipCustomerReset.current) { skipCustomerReset.current = false; return }
    setPriceListId('')
    setVatMode(customer.vatPayer && !firmNoVat ? '12' : '0')
  }, [customer]) // eslint-disable-line react-hooks/exhaustive-deps
  // A non-VAT-payer firm never charges VAT (the server refuses vat_rate > 0).
  useEffect(() => {
    if (firmNoVat && vatMode !== '0') setVatMode('0')
  }, [firmNoVat, vatMode])

  const saleWarehouses = warehousesFor(warehouses, [...PROD_STORAGE_TYPES]) // any active warehouse, raw included (owner request)

  const vatRate = vatMode === 'custom' ? numIn(vatCustom) : Number(vatMode)
  const vatOk = Number.isFinite(vatRate) && vatRate >= 0 && vatRate <= 100
  const customerListId = customer?.priceListId ?? null
  const priceOf = (itemId: string) => resolvePrice(itemId, { lists, saleListId: priceListId || null, customerListId, item: itemById.get(itemId) })

  const computed = lines.map(l => {
    const item = itemById.get(l.itemId)
    const base = item?.unit ?? 'pcs'
    const qty = round3(entryToBase(l.value, base, l.unit))
    const auto = priceOf(l.itemId)
    const priceNum = l.price === null ? auto : numIn(l.price)
    const priceValid = priceNum !== null && Number.isFinite(priceNum) && priceNum >= 0
    const unitPrice = priceValid ? round2(priceNum as number) : 0
    const discNum = l.discount.trim() ? numIn(l.discount) : 0
    const discValid = Number.isFinite(discNum) && discNum >= 0 && discNum <= 100
    const discount = discValid ? discNum : 0
    const amount = lineAmount(qty, unitPrice, discount)
    return { ...l, item, base, qty, auto, unitPrice, priceValid, discount, discValid, amount, cost: 0, vat: vatOk ? vatOf(amount, vatRate) : 0 }
  })
  const totals = saleTotals(computed, vatOk ? vatRate : 0)

  const maxDelivery = orderDate ? addDaysYmd(orderDate, ORDER_MAX_DELIVERY_DAYS) : undefined
  const deliveryOk = !!deliveryDate && !!orderDate && deliveryDate >= orderDate && (!maxDelivery || deliveryDate <= maxDelivery)

  const valid = !locked && !!customer && !!orderDate && deliveryOk && vatOk && computed.length > 0 && computed.length <= ORDER_MAX_LINES
    && computed.every(c => c.qty > 0 && c.priceValid && c.discValid)
  const invalidReason = valid || locked ? undefined : missingReason(t, [
    !customer && t('prodUx.picker.need.customer'),
    !deliveryDate && t('prodOrders.need.deliveryDate'),
    !!deliveryDate && !deliveryOk && t('prodOrders.need.deliveryRange'),
    computed.length === 0 && t('prodUx.picker.need.lines'),
    computed.length > ORDER_MAX_LINES && fillText(t('prodUx.picker.need.tooManyLines'), { n: ORDER_MAX_LINES }),
    computed.some(c => !(c.qty > 0)) && t('prodUx.picker.need.qty'),
    computed.some(c => !c.priceValid) && t('prodUx.picker.need.price'),
    computed.some(c => !c.discValid) && t('prodUx.picker.need.discount'),
    !vatOk && t('prodUx.picker.need.vat'),
  ])

  function patchLine(key: string, patch: Partial<Line>) {
    setLines(prev => prev.map(l => (l.key === key ? { ...l, ...patch } : l)))
  }

  async function save(mode: 'draft' | 'confirm') {
    if (!valid) { toast.error(t('productionErrors.invalid_input')); return }
    setSaving(mode)
    const supabase = createClient()
    const data = {
      customer_id: customerId,
      order_date: orderDate,
      delivery_date: deliveryDate,
      warehouse_id: warehouseId || null,
      price_list_id: priceListId || null,
      vat_rate: vatRate,
      note: note.trim() || null,
      // Create: the chosen status; update: the status stays (prod_set_order_status changes it).
      ...(editing ? {} : { status: mode === 'confirm' ? 'confirmed' : 'draft' }),
      items: computed.map(c => ({
        ...(c.id ? { id: c.id } : {}),
        item_id: c.itemId,
        qty: c.qty,
        // Omitted = the server resolves it from the price lists on every save; a typed price is manual.
        ...(c.price !== null ? { price: c.unitPrice } : {}),
        discount_pct: c.discount,
      })),
    }
    const res = await approval.run(ctl => supabase.rpc('prod_save_order', { p_id: orderId ?? null, p_data: { ...ctl, ...data } }))
    if (!res) { setSaving(null); return }
    if (res.error) { setSaving(null); toast.error(errorText(res.error)); return }
    const id = (res.data as { id?: string } | null)?.id ?? orderId ?? ''
    // Editing a draft with "Saqlash va tasdiqlash": confirm after the save.
    if (editing && mode === 'confirm' && existing?.status === 'draft' && id) {
      const st = await supabase.rpc('prod_set_order_status', { p_id: id, p_status: 'confirmed' })
      if (st.error) toast.error(errorText(st.error))
    }
    setSaving(null)
    draft.clear()
    toast.success(t('production.common.saved'))
    router.push(id ? `/zavod-buyurtmalar/${id}` : '/zavod-buyurtmalar')
  }

  const backHref = orderId ? `/zavod-buyurtmalar/${orderId}` : '/zavod-buyurtmalar'
  const back = <BackLink href={backHref} label={orderId && existing ? `${t('prodOrders.docTitle')} #${existing.number}` : t('prodOrders.title')} />

  if (available === false) return <div className="space-y-5">{back}<NotAvailableNote /></div>
  if (available === null || loadingOrder) {
    return <div className="flex h-64 items-center justify-center"><Loader2 className="h-5 w-5 animate-spin text-gray-400" /></div>
  }
  if (editing && !existing) {
    return <div className="space-y-5">{back}<p className="text-sm text-gray-500 dark:text-gray-400">{t('productionErrors.not_found')}</p></div>
  }

  const customerOptions = [
    ...customers
      .filter(c => c.isActive || c.id === customerId)
      .map(c => ({ value: c.id, label: c.name, sublabel: [c.legalName, c.inn].filter(Boolean).join(' · ') || undefined })),
    ...customers
      .filter(c => !c.isActive && c.id !== customerId)
      .map(c => ({ value: c.id, label: c.name, sublabel: t('prodUx.picker.inactiveCustomer'), disabled: true })),
  ]
  const activeLists = lists.filter(l => l.isActive || l.id === priceListId)
  const autoListName = (customer?.priceListId && lists.find(l => l.id === customer.priceListId && l.isActive)?.name)
    || lists.find(l => l.isDefault && l.isActive)?.name
  // Packaging is not sold; inactive / already added items stay listed (disabled) with the reason.
  const itemOptions = catalogItemOptions({
    items, t,
    include: i => i.itemType !== 'packaging',
    used: id => lines.some(l => l.itemId === id),
    sublabel: i => {
      const p = resolvePrice(i.id, { lists, saleListId: priceListId || null, customerListId, item: i })
      return p !== null ? formatPrice(p) : t('prodSales.sales.noPrice')
    },
  })

  const isDraft = !editing || existing?.status === 'draft'
  const saveLabel = !editing ? t('prodOrders.actions.confirm') : isDraft ? t('prodOrders.actions.saveAndConfirm') : t('production.common.save')

  return (
    <div className="space-y-5">
      {back}
      <PageHeader showTitle={editing} title={editing ? `${t('prodOrders.editTitle')} #${existing?.number ?? ''}` : t('prodOrders.newTitle')} subtitle={t('prodOrders.editorHint')} />
      {!editing && <DraftBanner offer={draft.offer} onRestore={draft.restore} onDiscard={draft.discard} />}
      {locked && (
        <div className="flex items-start gap-2.5 rounded-xl border border-amber-200 dark:border-amber-500/30 bg-amber-50 dark:bg-amber-500/10 px-4 py-3 text-sm text-amber-800 dark:text-amber-300">
          <Lock className="mt-0.5 h-4 w-4 shrink-0" /> {t('prodOrders.locked')}
        </div>
      )}

      <fieldset disabled={locked} className="space-y-5">
        <div className={cn(prodCardCls, 'p-4 sm:p-6 grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4')}>
          <div className="md:col-span-2" data-autofocus>
            <span className={prodLabelCls}>{t('prodSales.common.customer')}</span>
            {customersLoading ? (
              <div className="flex h-9 items-center"><Loader2 className="h-4 w-4 animate-spin text-gray-400" /></div>
            ) : (
              <SearchSelect options={customerOptions} value={customerId} onChange={setCustomerId} placeholder={t('prodSales.common.selectCustomer')} />
            )}
            {customer && <CustomerSummary customer={customer} ageing={ageing?.get(customer.id)} />}
            {!customer && lines.length > 0 && <FieldError>{t('prodUx.required')}</FieldError>}
          </div>
          <label className="block">
            <span className={prodLabelCls}>{t('prodOrders.common.orderDate')}</span>
            <DocDateInput value={orderDate} onChange={setOrderDate} />
          </label>
          <label className="block">
            <span className={prodLabelCls}>{t('prodOrders.common.deliveryDate')}</span>
            <DateInput
              value={deliveryDate}
              min={orderDate || undefined}
              max={maxDelivery}
              onChange={e => setDeliveryDate(e.target.value)}
              className={cn(prodFieldCls, !!deliveryDate && !deliveryOk && 'border-red-300 dark:border-red-500/50')}
            />
            {!deliveryDate ? <FieldError>{t('prodUx.required')}</FieldError>
              : !deliveryOk ? <FieldError>{t('prodOrders.need.deliveryRange')}</FieldError> : null}
          </label>
          <label className="block">
            <span className={prodLabelCls}>{t('prodOrders.common.preferredWarehouse')}</span>
            <select value={warehouseId} onChange={e => setWarehouseId(e.target.value)} className={prodFieldCls}>
              <option value="">{t('prodOrders.common.noWarehouse')}</option>
              <WarehouseOptions warehouses={warehouses} allowed={saleWarehouses} types={[...PROD_STORAGE_TYPES]} />
            </select>
          </label>
          <label className="block">
            <span className={prodLabelCls}>{t('prodSales.common.priceList')}</span>
            <select value={priceListId} onChange={e => setPriceListId(e.target.value)} className={prodFieldCls}>
              <option value="">{autoListName ? `${t('prodSales.sales.autoList')}: ${autoListName}` : t('prodSales.common.defaultPriceList')}</option>
              {activeLists.map(l => <option key={l.id} value={l.id}>{l.name}</option>)}
            </select>
          </label>
          <div className="md:col-span-2">
            <span className={prodLabelCls}><Term k="qqs">{t('prodSales.common.vatRate')}</Term></span>
            <div className="flex items-center gap-2">
              <Segmented
                options={[
                  ...(firmNoVat ? [0] : VAT_PRESETS).map(v => ({ value: String(v) as VatMode, label: `${v}%` })),
                  ...(firmNoVat ? [] : [{ value: 'custom' as const, label: t('prodSales.sales.vatCustom') }]),
                ]}
                value={vatMode}
                onChange={setVatMode}
              />
              {vatMode === 'custom' && (
                <NumberInput
                  inputMode="decimal"
                  value={vatCustom}
                  onChange={e => setVatCustom(e.target.value.replace(/[^\d.,]/g, '').slice(0, 6))}
                  placeholder="%"
                  className={cn(prodFieldCls, 'w-20 tabular-nums', !vatOk && 'border-red-300 dark:border-red-800')}
                />
              )}
            </div>
          </div>
          <MoreFields className="md:col-span-2 lg:col-span-4" active={!!note}>
            <NoteField value={note} onChange={setNote} />
          </MoreFields>
        </div>

        <div className={cn(prodCardCls, 'overflow-hidden')}>
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-gray-100 dark:border-gray-800 px-4 py-3">
            <h2 className="text-sm font-semibold text-gray-900 dark:text-gray-100">{t('prodSales.sales.lines')}</h2>
            <div className="w-full sm:w-96">
              <SearchSelect
                options={itemOptions}
                value=""
                onChange={id => {
                  if (lines.length >= ORDER_MAX_LINES) return
                  const base = itemById.get(id)?.unit ?? 'pcs'
                  setLines(prev => [...prev, { key: nextKey(), itemId: id, value: '', unit: base, price: null, discount: '' }])
                }}
                placeholder={t('prodInventory.common.addItem')}
              />
            </div>
          </div>
          {computed.length === 0 ? (
            <div className="flex h-32 items-center justify-center text-sm text-gray-400 dark:text-gray-500">{t('prodInventory.common.noItems')}</div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-gray-100 dark:border-gray-800 text-gray-500 dark:text-gray-400">
                    <th className="px-4 py-2.5 text-left font-medium">{t('production.common.item')}</th>
                    <th className="px-4 py-2.5 text-right font-medium w-56">{t('production.common.qty')}</th>
                    <th className="px-4 py-2.5 text-right font-medium w-40">{t('prodSales.common.priceNoVat')}</th>
                    <th className="px-4 py-2.5 text-right font-medium w-24">{t('prodSales.common.discount')}</th>
                    <th className="px-4 py-2.5 text-right font-medium">{t('prodSales.common.amount')}</th>
                    <th className="px-4 py-2.5 w-10" />
                  </tr>
                </thead>
                <tbody>
                  {computed.map(c => (
                    <tr key={c.key} className="border-b border-gray-50 dark:border-gray-800/60 last:border-0 align-top">
                      <td className="px-4 py-2 text-gray-900 dark:text-gray-100">{c.item?.name ?? '—'}</td>
                      <td className="px-4 py-2">
                        <UnitQtyInput
                          value={c.value}
                          onChange={v => patchLine(c.key, { value: v })}
                          base={c.base}
                          unit={c.unit}
                          onUnitChange={(u, v) => patchLine(c.key, { unit: u, value: v })}
                        />
                      </td>
                      <td className="px-4 py-2">
                        <div className="flex items-center gap-1">
                          <NumberInput
                            inputMode="decimal"
                            value={c.price === null ? (c.auto === null ? '' : toInputString(c.auto) || '0') : c.price}
                            onChange={e => patchLine(c.key, { price: e.target.value })}
                            placeholder="—"
                            className={cn(prodFieldCls, 'text-right tabular-nums', !c.priceValid && 'border-red-300 dark:border-red-800')}
                          />
                          {c.price !== null && c.auto !== null && (
                            <button
                              type="button"
                              onClick={() => patchLine(c.key, { price: null })}
                              aria-label={t('prodSales.sales.resetPrice')}
                              title={`${t('prodSales.sales.resetPrice')}: ${formatPrice(c.auto)}`}
                              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-gray-400 hover:text-gray-900 dark:hover:text-gray-100 transition-colors"
                            >
                              <RotateCcw className="h-3.5 w-3.5" />
                            </button>
                          )}
                        </div>
                        {c.price === null && c.auto === null && <p className="mt-0.5 text-right text-[11px] text-red-600 dark:text-red-400">{t('prodSales.sales.noPrice')}</p>}
                        {c.item && <p className="mt-0.5 text-right text-[11px] text-gray-400 dark:text-gray-500">/ {t(unitKey(c.base))}</p>}
                      </td>
                      <td className="px-4 py-2">
                        <NumberInput
                          inputMode="decimal"
                          value={c.discount}
                          onChange={e => patchLine(c.key, { discount: e.target.value.replace(/[^\d.,]/g, '').slice(0, 6) })}
                          placeholder="0"
                          className={cn(prodFieldCls, 'text-right tabular-nums', !c.discValid && 'border-red-300 dark:border-red-800')}
                        />
                      </td>
                      <td className="px-4 py-2 text-right tabular-nums whitespace-nowrap font-medium text-gray-900 dark:text-gray-100">{formatPrice(c.amount)}</td>
                      <td className="px-4 py-2">
                        <button
                          type="button"
                          onClick={() => setLines(prev => prev.filter(l => l.key !== c.key))}
                          aria-label={t('production.common.remove')}
                          className="flex h-7 w-7 items-center justify-center rounded-lg text-gray-400 hover:text-red-600 dark:hover:text-red-400 transition-colors"
                        >
                          <X className="h-3.5 w-3.5" />
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </fieldset>

      <div className="lg:ml-auto lg:max-w-md">
        <TotalsBox rows={[
          { label: t('prodInventory.common.itemsCount'), value: String(computed.length) },
          { label: t('prodSales.common.subtotal'), value: formatPrice(totals.subtotal) },
          { label: `${t('prodSales.common.vat')} ${vatOk ? `${vatRate}%` : ''}`, value: formatPrice(totals.vat) },
          { label: t('prodSales.common.totalWithVat'), value: formatPrice(totals.total), strong: true },
        ]} />
        <p className="mt-1.5 text-[12px] text-gray-400 dark:text-gray-500">{t('prodOrders.estimateHint')}</p>
      </div>

      <FormFooter
        onCancel={() => router.push(backHref)}
        onSave={() => save('confirm')}
        saving={saving === 'confirm'}
        disabled={!valid || saving === 'draft'}
        disabledReason={locked ? t('prodOrders.locked') : invalidReason}
        saveLabel={saveLabel}
        extraActions={isDraft ? (
          <Button variant="outline" onClick={() => save('draft')} disabled={saving !== null || !valid} loading={saving === 'draft'}>
            {t('prodOrders.actions.saveDraft')}
          </Button>
        ) : undefined}
        total={{ label: t('prodSales.common.totalWithVat'), value: formatPrice(totals.total) }}
      />
      {approval.dialog}
    </div>
  )
}
