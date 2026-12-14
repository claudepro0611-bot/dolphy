'use client'

import { NumberInput } from '@/components/ui/NumberInput'
import { useEffect, useMemo, useState } from 'react'
import { useRouter } from 'next/navigation'
import { Plus, X } from 'lucide-react'
import { toast } from '@/lib/toast'
import { createClient } from '@/lib/supabase/client'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { useCurrency } from '@/lib/currency/CurrencyContext'
import { useSession } from '@/lib/session/SessionContext'
import { withDefaultPermissions, type Permissions } from '@/lib/permissions'
import { localYmd } from '@/lib/utils/date'
import { cn } from '@/lib/utils'
import { SearchSelect } from '@/components/ui/SearchSelect'
import {
  BackLink, DisabledSelect, FormFooter, NoteField, PageHeader, TotalsBox,
  prodCardCls, prodFieldCls, prodLabelCls, useRememberedDefault,
} from '@/components/production/ProdKit'
import { ControlHint, DocDateInput, useApprovalRetry, useControls, useProdErrorText } from '@/components/production/ControlKit'
import { Term } from '@/components/production/Term'
import { DraftBanner } from '@/components/production/DraftBanner'
import { useFormDraft } from '@/lib/useFormDraft'
import { useProdRefs, useWarehouseLots, useWarehouseStock } from '@/components/production/useProdRefs'
import { SupplierFormDialog, useProdSuppliers } from '@/components/production/SupplierKit'
import { usePriceLists } from '@/components/production/SalesKit'
import { WarehouseOptions, catalogItemOptions, missingReason } from '@/components/production/PickerHints'
import { VatRateInput, defaultVatRate, useAccounting } from '@/components/production/AccountingKit'
import {
  PROD_ITEM_TYPES, formatQty, itemTypeKey, localDateTimeToIso, nowHm, parseDecimal, round2, round3, unitKey, type ProdRpcError,
} from '@/lib/production'
import { acctErrorText, parseVatRate, vatSplit } from '@/lib/production-accounting'
import { DateInput } from '@/components/ui/date-input'

/**
 * expiry: optional "YYYY-MM-DD"; empty = the item's shelf life (server side).
 * vatRate: the line's VAT % as typed (migration 20261110000018).
 */
interface Line { itemId: string; qty: string; price: string; expiry: string; vatRate: string }

export default function NewReceiptPage() {
  const { t } = useLanguage()
  const approval = useApprovalRetry()
  const controls = useControls()
  const controlErrorText = useProdErrorText()
  const accounting = useAccounting()
  // VAT fields only once the accounting migration is applied.
  const vatOn = accounting.available
  const errorText = (err: ProdRpcError) => (vatOn ? acctErrorText(t, err) : controlErrorText(err))
  const { formatPrice } = useCurrency()
  const router = useRouter()
  const { items, warehouses, itemById } = useProdRefs()
  const { suppliers, reload: reloadSuppliers } = useProdSuppliers()
  const { lists: priceLists } = usePriceLists()
  const { profile } = useSession()
  // Quick-create needs the prod_suppliers permission (the RPC re-checks).
  const canCreateSupplier = profile?.role === 'owner'
    || withDefaultPermissions(profile?.permissions as Partial<Permissions> | null).prod_suppliers

  const [date, setDate] = useState('')
  const [time, setTime] = useState('')
  const [warehouseId, setWarehouseId] = useState('')
  const [supplierId, setSupplierId] = useState('')
  const [supplierFormOpen, setSupplierFormOpen] = useState(false)
  const [lines, setLines] = useState<Line[]>([])
  const [pricesIncludeVat, setPricesIncludeVat] = useState(false)
  const [note, setNote] = useState('')
  const [saving, setSaving] = useState(false)
  const [currency, setCurrency] = useState<'UZS' | 'USD'>('UZS')
  // USD rate of the document date (exchange_rates, latest rate_date <= date).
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

  // Local draft (useFormDraft): autosaved 2 s after a change, offered when the form opens.
  const draftState = { date, time, warehouseId, supplierId, lines, pricesIncludeVat, note, currency }
  const draft = useFormDraft('receipt', draftState, (d: typeof draftState) => {
    setDate(d.date); setTime(d.time); setWarehouseId(d.warehouseId); setSupplierId(d.supplierId); setLines(d.lines); setPricesIncludeVat(d.pricesIncludeVat); setNote(d.note)
    setCurrency(d.currency === 'USD' ? 'USD' : 'UZS')
  }, { isEmpty: d => !d.supplierId && d.lines.length === 0 && !d.note })

  // Current stock is shown next to each line for context only.
  const { stock } = useWarehouseStock(warehouseId)
  // Lots (and so per-line expiry) only exist once the lots migration is applied.
  const { available: lotsAvailable } = useWarehouseLots(warehouseId)

  // Client clock only (avoids a server/client hydration mismatch).
  useEffect(() => { setDate(localYmd()); setTime(nowHm()) }, [])

  const activeWarehouses = warehouses.filter(w => w.isActive)
  // Last used warehouse / supplier of this user.
  const rememberWarehouse = useRememberedDefault('receipt-warehouse', activeWarehouses.map(w => w.id), warehouseId, setWarehouseId)
  const rememberSupplier = useRememberedDefault('receipt-supplier', suppliers.filter(s => s.isActive).map(s => s.id), supplierId, setSupplierId)

  const supplierOptions = useMemo(() => [
    { value: '', label: t('production.suppliers.noSupplier') },
    ...suppliers
      .filter(s => s.isActive)
      .map(s => ({ value: s.id, label: s.name, sublabel: `${t('production.suppliers.debt')}: ${formatPrice(s.debt)}` })),
    // Inactive suppliers stay listed (disabled) so they do not just vanish.
    ...suppliers
      .filter(s => !s.isActive)
      .map(s => ({ value: s.id, label: s.name, sublabel: t('prodUx.picker.inactiveSupplier'), disabled: true })),
  ], [suppliers, t, formatPrice])

  // Items already on the receipt leave the picker; inactive ones stay listed (disabled) with the reason.
  const itemOptions = useMemo(() => catalogItemOptions({
    // Raw materials and packaging first: that is what usually arrives.
    items: items
      .filter(i => !lines.some(l => l.itemId === i.id))
      .sort((a, b) => Number(b.itemType === 'raw' || b.itemType === 'packaging') - Number(a.itemType === 'raw' || a.itemType === 'packaging')),
    t,
    used: () => false,
    sublabel: i => t(unitKey(i.unit)),
  }), [items, lines, t])

  // Receipt currency (Dilbah model): USD prices are converted to so'm at the
  // company USD rate of the document date; stock, payables and cost stay in so'm.
  const isUsd = currency === 'USD'
  const rateOk = !isUsd || (docRate !== null && docRate > 0)
  const toUzs = (v: number) => (isUsd && docRate ? round2(v * docRate) : v)

  const computed = lines.map(l => {
    const q = parseDecimal(l.qty)
    const p = toUzs(parseDecimal(l.price))
    const rate = vatOn ? parseVatRate(l.vatRate) : 0
    const split = vatSplit(q, p, rate ?? 0, pricesIncludeVat)
    return { ...l, qtyNum: q, priceNum: p, rate, rateBad: rate === null, ...split, total: split.gross }
  })
  const total = round2(computed.reduce((s, c) => s + c.total, 0))
  const totalVat = round2(computed.reduce((s, c) => s + c.vat, 0))
  const totalNet = round2(total - totalVat)
  const totalQtyLines = computed.length

  // A receipt always needs a supplier: without one the stock arrives with no
  // payable and no cash outflow (audit 16.11.2026). Enforced server-side too.
  const valid = !!warehouseId && !!supplierId && rateOk && computed.length > 0 && computed.every(c => c.qtyNum > 0 && !c.rateBad)
  const invalidReason = valid ? undefined : missingReason(t, [
    !rateOk && t('prodDilbah.noUsdRate'),
    !supplierId && t('prodUx.picker.need.supplier'),
    !warehouseId && t('prodUx.picker.need.warehouse'),
    computed.length === 0 && t('prodUx.picker.need.lines'),
    computed.some(c => !(c.qtyNum > 0)) && t('prodUx.picker.need.qty'),
    computed.some(c => c.rateBad) && t('prodUx.picker.need.vat'),
  ])
  // Controls (migration 20261110000017): raw-item lines with price 0 or a raw
  // receipt without a supplier need owner / admin approval (warned, not blocked).
  const hasRaw = computed.some(c => itemById.get(c.itemId)?.itemType === 'raw')
  const rawZeroPrice = computed.some(c => itemById.get(c.itemId)?.itemType === 'raw' && c.qtyNum > 0 && !(c.priceNum > 0))
  const rawNoSupplier = hasRaw && !supplierId

  // Dilbah model (migration 20261124000001): the supplier's price list fills
  // purchase prices — new lines get it, and choosing a supplier fills empty prices.
  const supplierList = useMemo(() => {
    const listId = suppliers.find(s => s.id === supplierId)?.priceListId
    return listId ? priceLists.find(l => l.id === listId && l.isActive) ?? null : null
  }, [suppliers, supplierId, priceLists])
  /** The supplier list price in the receipt currency ('' = none). */
  function listPrice(itemId: string): string {
    if (!supplierList) return ''
    if (isUsd) {
      if (supplierList.currency === 'USD') {
        const raw = supplierList.rawPrices.get(itemId)
        return raw === undefined ? '' : String(raw)
      }
      const uzs = supplierList.prices.get(itemId)
      return uzs === undefined || !docRate ? '' : String(round2(uzs / docRate))
    }
    const p = supplierList.prices.get(itemId)
    return p === undefined ? '' : String(p)
  }
  useEffect(() => {
    if (!supplierList) return
    let n = 0
    setLines(prev => prev.map(l => {
      if (l.price.trim() !== '') return l
      const p = listPrice(l.itemId)
      if (p === '') return l
      n++
      return { ...l, price: p }
    }))
    if (n > 0) toast.success(`${t('prodDilbah.pricesFilled')}: ${n}`)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [supplierList])

  // Switching the currency converts the typed prices at the document rate.
  function changeCurrency(next: 'UZS' | 'USD') {
    if (next === currency) return
    if (next === 'USD' && !docRate) { toast.error(t('prodDilbah.noUsdRate')); return }
    setLines(prev => prev.map(l => {
      const v = parseDecimal(l.price)
      if (l.price.trim() === '' || !docRate) return l
      return { ...l, price: String(round2(next === 'USD' ? v / docRate : v * docRate)) }
    }))
    setCurrency(next)
  }

  // "Barchasini qo'shish" (Dilbah: Добавить все продукты): every item of the
  // supplier's price list, or every active item of a type, not yet in the list.
  function addAll(kind: string) {
    if (!kind) return
    const used = new Set(lines.map(l => l.itemId))
    const pick = items.filter(i => i.isActive && !used.has(i.id) && (
      kind === 'list' ? !!supplierList?.rawPrices.has(i.id) : kind === 'all' ? true : i.itemType === kind
    ))
    if (pick.length === 0) { toast.error(t('prodUx.picker.emptyFiltered')); return }
    const vat = String(defaultVatRate(accounting.settings.vatPayer))
    setLines(prev => [...prev, ...pick.map(i => ({ itemId: i.id, qty: '', price: listPrice(i.id), expiry: '', vatRate: vat }))])
    toast.success(`${t('prodDilbah.linesAdded')}: ${pick.length}`)
  }

  function setLine(itemId: string, patch: Partial<Line>) {
    setLines(prev => prev.map(l => (l.itemId === itemId ? { ...l, ...patch } : l)))
  }

  async function save() {
    if (!valid) { toast.error(t('productionErrors.invalid_input')); return }
    setSaving(true)
    const res = await approval.run(ctl => createClient().rpc('prod_create_receipt', {
      p_data: {
        ...ctl,
        doc_date: localDateTimeToIso(date, time),
        warehouse_id: warehouseId,
        supplier_id: supplierId || null,
        supplier_name: null,
        note: [note.trim(), isUsd && docRate ? `USD · 1 $ = ${docRate}` : ''].filter(Boolean).join(' · ') || null,
        ...(vatOn ? { prices_include_vat: pricesIncludeVat } : {}),
        items: computed.map(c => ({
          item_id: c.itemId,
          qty: round3(c.qtyNum),
          price: round2(c.priceNum),
          ...(lotsAvailable && c.expiry ? { expiry_date: c.expiry } : {}),
          ...(vatOn ? { vat_rate: c.rate ?? 0 } : {}),
        })),
      },
    }))
    setSaving(false)
    if (!res) return
    const { data, error } = res
    if (error) { toast.error(errorText(error)); return }
    rememberWarehouse(warehouseId)
    rememberSupplier(supplierId)
    const id = (data as { id?: string } | null)?.id
    draft.clear()
    toast.success(t('production.common.saved'))
    router.push(id ? `/xom-ashyo-kirim/${id}` : '/xom-ashyo-kirim')
  }

  return (
    <div className="space-y-5">
      <BackLink href="/xom-ashyo-kirim" label={t('production.receipts.title')} />
      <PageHeader title={t('production.receipts.newTitle')} />
      <DraftBanner offer={draft.offer} onRestore={draft.restore} onDiscard={draft.discard} />

      <div className={cn(prodCardCls, 'p-4 sm:p-6 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4')}>
        <label className="block">
          <span className={prodLabelCls}>{t('production.common.date')}</span>
          <DocDateInput value={date} onChange={setDate} />
        </label>
        <label className="block">
          <span className={prodLabelCls}>{t('production.common.time')}</span>
          <input type="time" value={time} onChange={e => setTime(e.target.value)} className={prodFieldCls} />
        </label>
        <label className="block">
          <span className={prodLabelCls}>{t('production.common.warehouse')}</span>
          <select value={warehouseId} onChange={e => setWarehouseId(e.target.value)} className={prodFieldCls}>
            <option value="">{t('production.common.selectWarehouse')}</option>
            <WarehouseOptions warehouses={warehouses} allowed={activeWarehouses} />
          </select>
        </label>
        <div data-autofocus>
          <span className={prodLabelCls}>{t('production.suppliers.supplier')}</span>
          <div className="flex items-center gap-2">
            <div className="min-w-0 flex-1">
              <SearchSelect options={supplierOptions} value={supplierId} onChange={setSupplierId} placeholder={t('production.suppliers.selectSupplier')} />
            </div>
            {canCreateSupplier && (
              <button
                type="button"
                onClick={() => setSupplierFormOpen(true)}
                title={t('production.suppliers.new')}
                className="inline-flex h-9 shrink-0 items-center gap-1 rounded-lg border border-gray-200 dark:border-gray-700 px-2.5 text-sm font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors"
              >
                <Plus className="h-3.5 w-3.5" /> {t('production.suppliers.quickNew')}
              </button>
            )}
          </div>
        </div>
        <div className="sm:col-span-2 lg:col-span-4">
          <span className={prodLabelCls}>{t('prodDilbah.currency')}</span>
          <div className="flex flex-wrap items-center gap-3">
            <div className="inline-flex rounded-lg bg-gray-100 dark:bg-gray-800 p-1">
              {(['UZS', 'USD'] as const).map(c => (
                <button
                  key={c}
                  type="button"
                  onClick={() => changeCurrency(c)}
                  className={cn('rounded-md px-4 py-1 text-sm font-medium transition-colors', currency === c
                    ? 'bg-blue-600 dark:bg-blue-500 shadow-sm border border-blue-600 dark:border-blue-500 text-white dark:text-white'
                    : 'border border-transparent text-gray-500 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100')}
                >
                  {c}
                </button>
              ))}
            </div>
            {isUsd && (
              <span className={cn('text-[12px]', docRate ? 'text-gray-500 dark:text-gray-400' : 'text-red-600 dark:text-red-400')}>
                {docRate ? `1 $ = ${formatPrice(docRate)} · ${t('prodDilbah.usdHint')}` : t('prodDilbah.noUsdRate')}
              </span>
            )}
          </div>
        </div>
      </div>

      <div className={cn(prodCardCls, 'overflow-hidden')}>
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-gray-100 dark:border-gray-800 px-4 py-3">
          <div className="flex flex-wrap items-center gap-4">
            <h2 className="text-sm font-semibold text-gray-900 dark:text-gray-100"><Term k="partiya">{t('production.receipts.items')}</Term></h2>
            {vatOn && (
              <label className="inline-flex cursor-pointer items-center gap-2 text-[13px] text-gray-700 dark:text-gray-300" title={t('prodAcct.vat.pricesIncludeHint')}>
                <input
                  type="checkbox"
                  checked={pricesIncludeVat}
                  onChange={e => setPricesIncludeVat(e.target.checked)}
                  className="h-3.5 w-3.5 accent-slate-900 dark:accent-gray-100"
                />
                {t('prodAcct.vat.pricesInclude')}
              </label>
            )}
          </div>
          <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
            {warehouseId && (
              <select value="" onChange={e => addAll(e.target.value)} className={cn(prodFieldCls, 'w-full sm:w-52')} aria-label={t('prodDilbah.addAllLines')}>
                <option value="">{t('prodDilbah.addAllLines')}</option>
                {supplierList && <option value="list">{t('prodDilbah.addAllFromList')}: {supplierList.name}</option>}
                <option value="all">{t('prodDilbah.addAllItems')}</option>
                {PROD_ITEM_TYPES.map(x => <option key={x} value={x}>{t(itemTypeKey(x))}</option>)}
              </select>
            )}
          <div className="w-full sm:w-80">
            {warehouseId ? (
              <SearchSelect
                options={itemOptions}
                value=""
                onChange={id => setLines(prev => [...prev, { itemId: id, qty: '', price: listPrice(id), expiry: '', vatRate: String(defaultVatRate(accounting.settings.vatPayer)) }])}
                placeholder={t('production.receipts.addItem')}
              />
            ) : (
              <DisabledSelect placeholder={t('production.common.chooseWarehouseFirst')} />
            )}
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
                  <th className="px-4 py-2.5 text-left font-medium">{t('production.common.item')}</th>
                  <th className="px-4 py-2.5 text-right font-medium">{t('production.common.stockLeft')}</th>
                  <th className="px-4 py-2.5 text-right font-medium w-40">{t('production.common.qty')}</th>
                  <th className="px-4 py-2.5 text-right font-medium w-44">{t('production.common.price')}{isUsd ? ', USD' : ''}</th>
                  {lotsAvailable && <th className="px-4 py-2.5 text-left font-medium w-44">{t('production.receipts.expiry')}</th>}
                  {vatOn && <th className="px-4 py-2.5 text-left font-medium w-36">{t('prodAcct.vat.rate')}</th>}
                  <th className="px-4 py-2.5 text-right font-medium">{vatOn ? t('prodAcct.vat.gross') : t('production.common.total')}</th>
                  <th className="px-4 py-2.5 w-10" />
                </tr>
              </thead>
              <tbody>
                {computed.map((c, i) => {
                  const item = itemById.get(c.itemId)
                  const unit = item ? t(unitKey(item.unit)) : ''
                  return (
                    <tr key={c.itemId} className="border-b border-gray-50 dark:border-gray-800/60 last:border-0">
                      <td className="px-4 py-2 text-gray-900 dark:text-gray-100">{item?.name ?? '—'}</td>
                      <td className="px-4 py-2 text-right tabular-nums whitespace-nowrap text-gray-500 dark:text-gray-400">{formatQty(stock.get(c.itemId)?.qty ?? 0)} {unit}</td>
                      <td className="px-4 py-2">
                        <NumberInput autoFocus={i === computed.length - 1 && c.qty === ''} inputMode="decimal" value={c.qty} onChange={e => setLine(c.itemId, { qty: e.target.value })} placeholder="0" className={cn(prodFieldCls, 'h-8 text-right tabular-nums')} />
                      </td>
                      <td className="px-4 py-2">
                        <NumberInput inputMode="decimal" value={c.price} onChange={e => setLine(c.itemId, { price: e.target.value })} placeholder="0" className={cn(prodFieldCls, 'h-8 text-right tabular-nums')} />
                        {isUsd && c.priceNum > 0 && (
                          <p className="mt-0.5 text-right text-[11px] tabular-nums text-gray-400 dark:text-gray-500">≈ {formatPrice(c.priceNum)}</p>
                        )}
                      </td>
                      {lotsAvailable && (
                        <td className="px-4 py-2">
                          <DateInput
                            value={c.expiry}
                            onChange={e => setLine(c.itemId, { expiry: e.target.value })}
                            min={date || undefined}
                            title={t('production.receipts.expiryHint')}
                            className={cn(prodFieldCls, 'h-8 tabular-nums')}
                          />
                          {!c.expiry && item?.shelfLifeDays != null && (
                            <p className="mt-0.5 text-[11px] text-gray-400 dark:text-gray-500">{t('production.receipts.expiryAuto')}: {item.shelfLifeDays} {t('production.receipts.days')}</p>
                          )}
                        </td>
                      )}
                      {vatOn && (
                        <td className="px-4 py-2">
                          <VatRateInput value={c.vatRate} onChange={v => setLine(c.itemId, { vatRate: v })} invalid={c.rateBad} />
                        </td>
                      )}
                      <td className="px-4 py-2 text-right tabular-nums whitespace-nowrap font-medium text-gray-900 dark:text-gray-100">
                        {formatPrice(c.total)}
                        {vatOn && c.vat > 0 && (
                          <p className="text-[11px] font-normal text-gray-400 dark:text-gray-500">
                            {t('prodAcct.vat.net')} {formatPrice(c.net)} · {t('prodAcct.vat.vat')} {formatPrice(c.vat)}
                          </p>
                        )}
                      </td>
                      <td className="px-4 py-2">
                        <button
                          type="button"
                          onClick={() => setLines(prev => prev.filter(l => l.itemId !== c.itemId))}
                          aria-label={t('production.common.remove')}
                          className="flex h-7 w-7 items-center justify-center rounded-lg text-gray-400 hover:text-red-600 dark:hover:text-red-400 transition-colors"
                        >
                          <X className="h-3.5 w-3.5" />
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

      {controls.available && (rawZeroPrice || rawNoSupplier) && (
        <div className="space-y-2">
          {rawNoSupplier && <ControlHint>{t('prodControls.hints.receiptNoSupplier')}</ControlHint>}
          {rawZeroPrice && <ControlHint>{t('prodControls.hints.receiptZeroPrice')}</ControlHint>}
        </div>
      )}

      <div className="lg:ml-auto lg:w-full lg:max-w-md">
        <TotalsBox rows={[
          { label: t('production.receipts.lines'), value: String(totalQtyLines) },
          ...(vatOn ? [
            { label: t('prodAcct.vat.totalNet'), value: formatPrice(totalNet) },
            { label: t('prodAcct.vat.totalVat'), value: formatPrice(totalVat) },
          ] : []),
          { label: vatOn ? t('prodAcct.vat.totalGross') : t('production.common.total'), value: formatPrice(total), strong: true },
        ]} />
        {vatOn && totalVat > 0 && (
          <p className="mt-1.5 px-1 text-[11px] text-gray-400 dark:text-gray-500">
            {t(accounting.settings.vatPayer ? 'prodAcct.vat.deductible' : 'prodAcct.vat.notDeductible')}
          </p>
        )}
      </div>

      <div className={cn(prodCardCls, 'p-4 sm:p-6')}>
        <NoteField value={note} onChange={setNote} />
      </div>

      <FormFooter
        onCancel={() => router.push('/xom-ashyo-kirim')}
        onSave={save}
        saving={saving}
        disabled={!valid}
        disabledReason={invalidReason}
        total={{ label: t('production.common.total'), value: formatPrice(total) }}
      />

      <SupplierFormDialog
        open={supplierFormOpen}
        onOpenChange={setSupplierFormOpen}
        supplier={null}
        onSaved={async newId => {
          setSupplierFormOpen(false)
          await reloadSuppliers()
          if (newId) setSupplierId(newId)
        }}
      />
      {approval.dialog}
    </div>
  )
}
