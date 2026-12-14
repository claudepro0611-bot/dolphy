'use client'

// Spisaniya hujjati: a full-page, multi-line write-off document (like the
// stock count and the sale document). Kind (brak / tester, when the tester
// module is on), date and warehouse first, then product lines picked by name /
// SKU / barcode from the warehouse stock (qty, cost price, loss), the reason
// at the bottom. Saved with ONE stock_out call, so the whole document posts
// or nothing does.

import { useEffect, useMemo, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { Loader2, Trash2 } from 'lucide-react'
import { toast } from '@/lib/toast'
import { createClient } from '@/lib/supabase/client'
import { fetchAllRows } from '@/lib/supabase/helpers'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { useCurrency } from '@/lib/currency/CurrencyContext'
import { useSettings } from '@/lib/useSettings'
import { useColumnProbe } from '@/lib/useColumnProbe'
import { useProductUnits } from '@/lib/useProductUnits'
import { isFractionalUnit } from '@/lib/units'
import { useProductPacks } from '@/lib/useProductPacks'
import { formatPack, piecesToM2, pieceM2 } from '@/lib/tile'
import { branchAwareErrorKey, useWarehouseScope } from '@/lib/branchStock'
import { useLocalStorage } from '@/hooks/useLocalStorage'
import { sizeLabel as plainSizeLabel } from '@/lib/sizes'
import { cleanQtyInput, formatQty, parseQty, roundQty } from '@/lib/qty'
import { localYmd } from '@/lib/utils/date'
import { cn } from '@/lib/utils'
import { NumberInput } from '@/components/ui/NumberInput'
import { SearchSelect } from '@/components/ui/SearchSelect'
import { missingReason } from '@/components/production/PickerHints'
import {
  BackLink, FormFooter, NoteField, PageHeader, TotalsBox, prodCardCls, prodFieldCls, prodLabelCls,
  thCls, thRightCls, tdCls,
} from '@/components/production/ProdKit'
import type { WarehouseType } from '@/lib/warehouses'
import { DateInput } from '@/components/ui/date-input'

type WriteoffKind = 'brak' | 'tester'

interface WarehouseRow { id: string; name: string; type: WarehouseType; branch_id: string | null }

/** One product_sizes row of the warehouse with stock. */
interface StockRow {
  id: string
  productId: string
  name: string
  category: string
  sku: string
  barcode: string
  size: string
  color: string
  stock: number
  cost: number
}

interface Line { rowId: string; qty: string }

const variantText = (r: StockRow) => [r.color, plainSizeLabel(r.size)].filter(Boolean).join(' / ')

export default function BrakDocumentPage() {
  const { t } = useLanguage()
  const { formatPrice } = useCurrency()
  const router = useRouter()
  const { settings } = useSettings()
  const kindColumn = useColumnProbe('stock_out_entries', 'writeoff_kind', false)
  const testersOn = settings.retail.testers && kindColumn
  const { unitOf, labelOf } = useProductUnits()
  const packById = useProductPacks()
  const packOf = (productId?: string) => (productId && isFractionalUnit(unitOf(productId)) ? packById.get(productId) ?? null : null)
  const packText = (q: number, productId?: string) => {
    const pk = packOf(productId)
    return pk ? formatPack(q, pk, { box: t('settings.shop.tile.box'), pcs: t('settings.shop.tile.pcs'), m2: labelOf(productId) }) : ''
  }
  const { scope: scopeWarehouses, groupByBranch, label: warehouseLabel } = useWarehouseScope()

  const [warehouses, setWarehouses] = useState<WarehouseRow[]>([])
  const [rememberedWarehouse, setRememberedWarehouse] = useLocalStorage<string>('stylepro-active-warehouse-id', '')
  const [warehouseId, setWarehouseId] = useState('')
  const [date, setDate] = useState('')
  const [kind, setKind] = useState<WriteoffKind>('brak')
  const [note, setNote] = useState('')
  const [lines, setLines] = useState<Line[]>([])
  const [rows, setRows] = useState<StockRow[]>([])
  const [rowsLoading, setRowsLoading] = useState(false)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    setDate(localYmd())
    createClient().from('warehouses').select('id, name, type, branch_id').order('name')
      .then(({ data, error }) => {
        if (error) { toast.error(t('common.error')); return }
        setWarehouses((data ?? []) as WarehouseRow[])
      })
  }, [t])

  const branchWarehouses = useMemo(() => groupByBranch(scopeWarehouses(warehouses)), [warehouses, scopeWarehouses, groupByBranch])
  // Default: the warehouse used last time (or the only one).
  useEffect(() => {
    if (warehouseId || branchWarehouses.length === 0) return
    const remembered = branchWarehouses.find(w => w.id === rememberedWarehouse)
    if (remembered) setWarehouseId(remembered.id)
    else if (branchWarehouses.length === 1) setWarehouseId(branchWarehouses[0].id)
  }, [branchWarehouses, rememberedWarehouse, warehouseId])

  // Stock of the chosen warehouse.
  const loadRows = useRef(0)
  useEffect(() => {
    if (!warehouseId) { setRows([]); return }
    const seq = ++loadRows.current
    setRowsLoading(true)
    const supabase = createClient()
    type Raw = {
      id: string; product_id: string; size: string | null; color: string | null; stock: number
      purchase_price: number | null; sku: string | null; barcode: string | null
      products: { name: string; category: string | null; sku: string | null; barcode: string | null } | null
    }
    fetchAllRows<Raw>((from, to) => supabase.from('product_sizes')
      .select('id, product_id, size, color, stock, purchase_price, sku, barcode, products(name, category, sku, barcode)')
      .eq('warehouse_id', warehouseId).gt('stock', 0).order('id').range(from, to))
      .then(({ data, error }) => {
        if (seq !== loadRows.current) return
        setRowsLoading(false)
        if (error) { toast.error(t('common.error')); return }
        setRows(data.filter(r => r.products).map(r => ({
          id: r.id,
          productId: r.product_id,
          name: r.products!.name,
          category: r.products!.category ?? '',
          sku: r.sku || r.products!.sku || '',
          barcode: r.barcode || r.products!.barcode || '',
          size: r.size ?? '',
          color: r.color ?? '',
          stock: Number(r.stock),
          cost: Number(r.purchase_price ?? 0),
        })).sort((a, b) => a.name.localeCompare(b.name) || a.size.localeCompare(b.size, undefined, { numeric: true })))
      })
  }, [warehouseId, t])

  function changeWarehouse(id: string) {
    if (id === warehouseId) return
    // Lines belong to the warehouse stock: switching the warehouse starts over.
    setLines([])
    setWarehouseId(id)
    if (id) setRememberedWarehouse(id)
  }

  const rowById = useMemo(() => new Map(rows.map(r => [r.id, r])), [rows])
  const used = useMemo(() => new Set(lines.map(l => l.rowId)), [lines])

  // Compact picker (as in the zavod sale): products already added leave the list.
  const pickerOptions = useMemo(() => rows.filter(r => !used.has(r.id)).map(r => ({
    value: r.id,
    label: variantText(r) ? `${r.name} · ${variantText(r)}` : r.name,
    sublabel: `${formatQty(r.stock)} ${labelOf(r.productId)}`,
    keywords: [r.sku, r.barcode, r.category].filter(Boolean).join(' '),
  })), [rows, used, labelOf])

  const focusQty = useRef<string | null>(null)
  useEffect(() => {
    const id = focusQty.current
    if (!id) return
    focusQty.current = null
    document.querySelector<HTMLInputElement>(`[data-line-qty="${id}"]`)?.focus()
  })

  function pick(id: string) {
    if (!rowById.has(id) || used.has(id)) return
    setLines(prev => [...prev, { rowId: id, qty: '' }])
    focusQty.current = id
  }

  // ─── Totals / validation ─────────────────────────────────────────────────
  const computed = lines.map(l => {
    const r = rowById.get(l.rowId)
    const qty = roundQty(parseQty(l.qty) || 0)
    const cost = r?.cost ?? 0
    return { ...l, r, qtyNum: qty, cost, total: Math.round(qty * cost * 100) / 100, over: !!r && qty > r.stock }
  })
  const filled = computed.filter(c => c.qtyNum > 0)
  const totalQty = roundQty(filled.reduce((s, c) => s + c.qtyNum, 0))
  const totalSum = filled.reduce((s, c) => s + c.total, 0)
  // A variant without a purchase price (cost 0) can still be written off: the
  // server values it at its last kirim price, or 0 when there is none.
  const over = filled.some(c => c.over)
  const valid = !!warehouseId && !!date && filled.length > 0 && !over && !saving
  const invalidReason = valid ? undefined : missingReason(t, [
    !warehouseId && t('production.common.warehouse'),
    filled.length === 0 && t('brak.toasts.requiredError'),
    over && t('sales.manual.need.overStock'),
  ])

  async function save() {
    if (!valid) return
    setSaving(true)
    const { error } = await createClient().rpc('stock_out', {
      p_entries: filled.map(c => ({
        product_size_id: c.r!.id,
        product_id: c.r!.productId,
        product_name: c.r!.name,
        category: c.r!.category,
        size: c.r!.size,
        quantity: c.qtyNum,
        sell_price: c.cost,
        customer_id: null,
        customer_name: '',
        payment_method: '',
        date,
        note: note.trim(),
        writeoff_kind: testersOn ? kind : 'brak',
      })),
      p_entry_type: 'brak',
    })
    setSaving(false)
    if (error) {
      toast.error(error.message.includes('Insufficient stock') ? `${t('common.error')} — ${t('sales.manual.need.overStock')}` : t(branchAwareErrorKey(error.message)))
      return
    }
    toast.success(`${t('brak.toasts.addSuccess')} (${filled.length})`)
    router.push('/brak')
  }

  return (
    <div className="space-y-5 pb-2">
      <BackLink href="/brak" label={t('brak.title')} />
      <PageHeader title={t('brak.addEntry')} />

      {/* Header fields */}
      <div className={cn(prodCardCls, 'grid grid-cols-1 gap-4 p-5 sm:grid-cols-2 lg:grid-cols-4')}>
        <label className="block">
          <span className={prodLabelCls}>{t('production.common.date')}</span>
          <DateInput value={date} max={localYmd()} onChange={e => setDate(e.target.value)} className={prodFieldCls} />
        </label>
        <label className="block" data-autofocus>
          <span className={prodLabelCls}>{t('production.common.warehouse')} *</span>
          <select value={warehouseId} onChange={e => changeWarehouse(e.target.value)} className={prodFieldCls}>
            <option value="">{t('production.common.selectWarehouse')}</option>
            {branchWarehouses.map(w => <option key={w.id} value={w.id}>{warehouseLabel(w)}</option>)}
          </select>
        </label>
        {testersOn && (
          <div>
            <span className={prodLabelCls}>{t('perfume.kind')}</span>
            <div className="grid grid-cols-2 gap-0.5 rounded-lg bg-gray-100 dark:bg-gray-800 p-1">
              {(['brak', 'tester'] as const).map(k => (
                <button
                  key={k}
                  type="button"
                  onClick={() => setKind(k)}
                  className={cn(
                    'h-7 rounded-md border text-[13px] font-medium transition-colors',
                    kind === k
                      ? 'bg-blue-600 dark:bg-blue-500 shadow-sm border-blue-600 dark:border-blue-500 text-white dark:text-white'
                      : 'border-transparent text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-200',
                  )}
                >
                  {t(k === 'brak' ? 'perfume.kindBrak' : 'perfume.kindTester')}
                </button>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Lines */}
      <div className={prodCardCls}>
        <div className="flex flex-wrap items-center gap-3 border-b border-gray-100 dark:border-gray-800 px-5 py-4">
          <h2 className="text-sm font-semibold text-gray-900 dark:text-gray-100">
            {t('production.receipts.items')} <span className="font-normal text-gray-400">({lines.length})</span>
          </h2>
          <div className="ml-auto w-full sm:w-96">
            <SearchSelect
              options={pickerOptions}
              value=""
              onChange={pick}
              placeholder={!warehouseId ? t('production.common.chooseWarehouseFirst') : rowsLoading ? '…' : t('prodInventory.common.addItem')}
            />
          </div>
        </div>

        {rowsLoading ? (
          <div className="flex items-center justify-center gap-2 px-4 py-12 text-sm text-gray-400 dark:text-gray-500">
            <Loader2 className="h-4 w-4 animate-spin" /> {t('common.loading')}
          </div>
        ) : !warehouseId ? (
          <p className="px-5 py-10 text-center text-sm text-gray-400 dark:text-gray-500">{t('production.common.selectWarehouse')}</p>
        ) : computed.length === 0 ? (
          <p className="px-5 py-10 text-center text-sm text-gray-400 dark:text-gray-500">{t('production.receipts.noItems')}</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-gray-100 dark:border-gray-800 text-gray-500 dark:text-gray-400">
                  <th className={cn(thCls, 'w-10')}>№</th>
                  <th className={thCls}>{t('brak.table.productName')}</th>
                  <th className={thRightCls}>{t('brak.available')}</th>
                  <th className={cn(thRightCls, 'w-36')}>{t('brak.table.quantity')}</th>
                  <th className={thRightCls}>{t('kirim.pricing.purchasePrice')}</th>
                  <th className={thRightCls}>{t('brak.table.total')}</th>
                  <th className="w-10" />
                </tr>
              </thead>
              <tbody>
                {computed.map((c, i) => (
                  <tr key={c.rowId} className="border-b border-gray-50 dark:border-gray-800/60 last:border-0">
                    <td className={cn(tdCls, 'text-[12px] text-gray-400 dark:text-gray-500')}>{i + 1}</td>
                    <td className={tdCls}>
                      <p className="text-gray-900 dark:text-gray-100">{c.r?.name ?? '—'}</p>
                      <p className="text-[12px] text-gray-400 dark:text-gray-500">
                        {[c.r ? variantText(c.r) : '', c.r?.category, labelOf(c.r?.productId)].filter(Boolean).join(' · ')}
                      </p>
                    </td>
                    <td className={cn(tdCls, 'text-right tabular-nums whitespace-nowrap text-gray-500 dark:text-gray-400')}>
                      {c.r ? formatQty(c.r.stock) : '—'}
                      {c.r && packText(c.r.stock, c.r.productId) && <p className="text-[11px] text-gray-400 dark:text-gray-500">{packText(c.r.stock, c.r.productId)}</p>}
                    </td>
                    <td className={tdCls}>
                      <NumberInput
                        data-line-qty={c.rowId}
                        inputMode="decimal"
                        value={c.qty}
                        placeholder="0"
                        onChange={e => {
                          const v = isFractionalUnit(unitOf(c.r?.productId)) ? cleanQtyInput(e.target.value) : e.target.value.replace(/\D/g, '')
                          setLines(prev => prev.map(l => (l.rowId === c.rowId ? { ...l, qty: v } : l)))
                        }}
                        className={cn(prodFieldCls, 'h-8 text-right tabular-nums', c.over && 'border-red-300 dark:border-red-500/50')}
                      />
                      {(() => {
                        // Kafel: broken tiles are counted in pieces -> m² for the user.
                        const pk = packOf(c.r?.productId)
                        if (!pk || !pieceM2(pk)) return null
                        const pcs = c.qtyNum > 0 ? Math.round(c.qtyNum / pieceM2(pk)!) : ''
                        return (
                          <label className="mt-1 flex items-center justify-end gap-1 text-[11px] text-gray-400 dark:text-gray-500">
                            {t('settings.shop.tile.pcsEntry')}
                            <input type="text" inputMode="numeric" value={pcs}
                              onChange={e => {
                                const n = Number(e.target.value.replace(/\D/g, ''))
                                const m2 = n > 0 ? piecesToM2(n, pk) : 0
                                setLines(prev => prev.map(l => (l.rowId === c.rowId ? { ...l, qty: m2 ? String(m2) : '' } : l)))
                              }}
                              className="h-6 w-14 rounded-md border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-1 text-right tabular-nums text-gray-900 dark:text-gray-100 outline-none" />
                          </label>
                        )
                      })()}
                    </td>
                    <td className={cn(tdCls, 'text-right tabular-nums whitespace-nowrap', c.cost > 0 ? 'text-gray-700 dark:text-gray-300' : 'text-amber-600 dark:text-amber-400')}>
                      {c.cost > 0 ? formatPrice(c.cost) : <span title={t('reportsAudit.brakNoCostHint')}>{t('reportsAudit.brakNoCost')}</span>}
                    </td>
                    <td className={cn(tdCls, 'text-right font-medium tabular-nums whitespace-nowrap text-red-600 dark:text-red-400')}>{formatPrice(c.total)}</td>
                    <td className={tdCls}>
                      <button
                        type="button"
                        onClick={() => setLines(prev => prev.filter(l => l.rowId !== c.rowId))}
                        aria-label={t('production.common.remove')}
                        className="flex h-8 w-8 items-center justify-center rounded-lg text-gray-400 hover:bg-gray-50 hover:text-gray-900 dark:hover:bg-gray-800 dark:hover:text-gray-100 transition-colors"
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

      {/* Reason + totals */}
      <div className="grid gap-5 lg:grid-cols-[1fr_360px]">
        <div className={cn(prodCardCls, 'p-5')}>
          <NoteField value={note} onChange={setNote} label={t('brak.modal.reason')} />
        </div>
        <div className={cn(prodCardCls, 'p-5')}>
          <TotalsBox rows={[
            { label: t('brak.table.quantity'), value: formatQty(totalQty) },
            { label: t('brak.table.total'), value: formatPrice(totalSum), strong: true, tone: totalSum > 0 ? 'negative' : undefined },
          ]} />
        </div>
      </div>

      <FormFooter
        onCancel={() => router.push('/brak')}
        onSave={save}
        saving={saving}
        disabled={!valid}
        disabledReason={invalidReason}
        total={{ label: t('brak.table.total'), value: formatPrice(totalSum) }}
      />
    </div>
  )
}
