'use client'

// Exchange (almashtirish) of a receipt: pick lines to take back and goods to
// give, the server (exchange_sale, migration 20261201000003) does the return
// and the new sale in one transaction. The preview is the same RPC with
// dry_run (everything rolled back), so the amounts shown are the server's.

import { useEffect, useMemo, useRef, useState } from 'react'
import { Minus, Plus, Search, X, Loader2 } from 'lucide-react'
import { toast } from '@/lib/toast'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { QtyInput } from '@/components/ui/QtyInput'
import { createClient } from '@/lib/supabase/client'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { useCurrency } from '@/lib/currency/CurrencyContext'
import { branchAwareErrorKey } from '@/lib/branchStock'
import { formatQty, roundQty } from '@/lib/qty'
import { isFractionalUnit, normalizeUnit, unitLabel, type RetailUnit } from '@/lib/units'
import { cn } from '@/lib/utils'
import { retailErrorText } from '@/components/pos/posErrors'
import type { ReturnableItem } from '@/components/arxiv/ReturnModal'
import { formatPack, type TilePack } from '@/lib/tile'
import { boxStep, useProductPacks } from '@/lib/useProductPacks'

export interface ExchangeTarget {
  transactionId: string
  branchId: string | null
  /** A customer is attached: the difference may go to the debt. */
  hasCustomer: boolean
}

interface CatalogProduct { id: string; name: string; unit?: string | null; status: string; price?: number | string | null }
interface CatalogSize { id: string; product_id: string; size: string; color: string | null; stock: number; selling_price: number; barcode?: string | null }
interface Goods { id: string; productId: string; name: string; variant: string; stock: number; price: number; unit: RetailUnit; barcode: string }
interface NewLine { goods: Goods; quantity: number }

interface Preview {
  refund_total: number; credit: number; sale_total: number; debt_part: number
  money_part: number; difference: number; debt_change: number
}

const inputCls = 'h-9 w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 text-sm text-gray-900 dark:text-gray-100 placeholder:text-gray-400 dark:placeholder:text-gray-500 outline-none focus:border-gray-400 dark:focus:border-gray-500 transition-colors'
const stepBtn = 'flex h-6 w-6 items-center justify-center rounded-md border border-gray-200 dark:border-gray-700 text-gray-500 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors'
const qtyCls = 'h-6 w-16 rounded-md border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-1 text-center text-sm text-gray-900 dark:text-gray-100 tabular-nums outline-none focus:border-gray-400 dark:focus:border-gray-500'

function newRef(): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`
}

export function ExchangeModal({ target, items, onOpenChange, onDone }: {
  target: ExchangeTarget | null
  items: ReturnableItem[]
  onOpenChange: (open: boolean) => void
  onDone: () => void
}) {
  const { t, language } = useLanguage()
  const { formatPrice } = useCurrency()
  const [backQty, setBackQty] = useState<Record<string, number>>({})
  const [lines, setLines] = useState<NewLine[]>([])
  const [goods, setGoods] = useState<Goods[]>([])
  const [goodsLoading, setGoodsLoading] = useState(false)
  const [query, setQuery] = useState('')
  const [method, setMethod] = useState<'cash' | 'card'>('cash')
  const [toDebt, setToDebt] = useState(false)
  const [reason, setReason] = useState('')
  const [preview, setPreview] = useState<Preview | null>(null)
  const [previewError, setPreviewError] = useState<string | null>(null)
  const [previewing, setPreviewing] = useState(false)
  const [saving, setSaving] = useState(false)
  const clientRef = useRef<string>('')
  const packById = useProductPacks()
  const goodsPack = (g: Goods): TilePack | null => (isFractionalUnit(g.unit) ? packById.get(g.productId) ?? null : null)
  const packText = (q: number, pk: TilePack | null | undefined, unit: string) => pk
    ? formatPack(q, pk, { box: t('settings.shop.tile.box'), pcs: t('settings.shop.tile.pcs'), m2: unit })
    : ''

  const open = !!target
  useEffect(() => {
    if (!target) return
    setBackQty({}); setLines([]); setQuery(''); setMethod('cash'); setToDebt(false); setReason('')
    setPreview(null); setPreviewError(null)
    clientRef.current = newRef()
    let alive = true
    setGoodsLoading(true)
    const supabase = createClient()
    const rpc = supabase.rpc.bind(supabase) as unknown as (fn: string, args: object) => PromiseLike<{ data: { products: CatalogProduct[]; sizes: CatalogSize[] } | null; error: unknown }>
    rpc('pos_catalog', { p_branch_id: target.branchId }).then(({ data }) => {
      if (!alive) return
      const byId = new Map((data?.products ?? []).map(p => [p.id, p]))
      setGoods((data?.sizes ?? []).filter(s => byId.has(s.product_id) && Number(s.stock) > 0).map(s => {
        const p = byId.get(s.product_id)!
        return {
          id: s.id, productId: s.product_id, name: p.name,
          variant: [s.color ?? '', s.size && s.size !== '-' ? s.size : ''].filter(Boolean).join(' / '),
          stock: Number(s.stock), price: Number(s.selling_price) || Number(p.price) || 0, unit: normalizeUnit(p.unit), barcode: s.barcode ?? '',
        }
      }).sort((a, b) => a.name.localeCompare(b.name)))
      setGoodsLoading(false)
    })
    return () => { alive = false }
  }, [target])

  const backLines = useMemo(() => items
    .map(i => ({ transaction_item_id: i.id, quantity: backQty[i.id] ?? 0 }))
    .filter(l => l.quantity > 0), [items, backQty])
  const newLines = useMemo(() => lines.map(l => ({ product_size_id: l.goods.id, quantity: l.quantity })), [lines])
  const ready = backLines.length > 0 && newLines.length > 0

  // Server preview (dry run), debounced.
  useEffect(() => {
    if (!target || !ready) { setPreview(null); setPreviewError(null); return }
    let alive = true
    const timer = setTimeout(async () => {
      setPreviewing(true)
      const supabase = createClient()
      const rpc = supabase.rpc.bind(supabase) as unknown as (fn: string, args: object) => PromiseLike<{ data: Preview | null; error: { message: string; details?: string } | null }>
      const { data, error } = await rpc('exchange_sale', {
        p_transaction_id: target.transactionId, p_return_items: backLines, p_new_items: newLines,
        p_payment: { method, difference_to_debt: toDebt, dry_run: true },
      })
      if (!alive) return
      setPreviewing(false)
      if (error || !data) { setPreview(null); setPreviewError(retailErrorText(t, error) ?? t(branchAwareErrorKey(error?.message ?? ''))); return }
      setPreview(data); setPreviewError(null)
    }, 400)
    return () => { alive = false; clearTimeout(timer) }
  }, [target, ready, backLines, newLines, method, toDebt, t])

  const shownGoods = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return []
    return goods.filter(g => g.name.toLowerCase().includes(q) || g.variant.toLowerCase().includes(q) || (q.length >= 4 && g.barcode.includes(q))).slice(0, 20)
  }, [goods, query])

  function setBack(item: ReturnableItem, next: number) {
    const remaining = roundQty(Number(item.quantity) - Number(item.returnedQuantity))
    const v = item.fractional === false ? Math.floor(next) : next
    setBackQty(prev => ({ ...prev, [item.id]: roundQty(Math.max(0, Math.min(remaining, v))) }))
  }
  function addGoods(g: Goods) {
    setQuery('')
    const step = goodsPack(g)?.boxM2 ?? 1
    setLines(prev => prev.some(l => l.goods.id === g.id)
      ? prev.map(l => l.goods.id === g.id ? { ...l, quantity: Math.min(g.stock, roundQty(l.quantity + step)) } : l)
      : [...prev, { goods: g, quantity: Math.min(g.stock, step) }])
  }
  function setNew(id: string, next: number) {
    setLines(prev => prev.map(l => {
      if (l.goods.id !== id) return l
      const v = isFractionalUnit(l.goods.unit) ? roundQty(next) : Math.floor(next)
      return { ...l, quantity: Math.max(0, Math.min(l.goods.stock, v)) }
    }).filter(l => l.quantity > 0))
  }

  async function submit() {
    if (!target || !ready) return
    setSaving(true)
    const supabase = createClient()
    const rpc = supabase.rpc.bind(supabase) as unknown as (fn: string, args: object) => PromiseLike<{ data: (Preview & { replay?: boolean; sale_number?: number | null }) | null; error: { message: string; details?: string } | null }>
    const { data, error } = await rpc('exchange_sale', {
      p_transaction_id: target.transactionId, p_return_items: backLines, p_new_items: newLines,
      p_payment: { method, difference_to_debt: toDebt, reason: reason.trim() || null, client_ref: clientRef.current },
    })
    setSaving(false)
    if (error || !data) {
      toast.error(retailErrorText(t, error) ?? t(branchAwareErrorKey(error?.message ?? '')))
      return
    }
    const diff = Number(data.difference ?? 0)
    toast.success(t('posAudit.exchange.done'), {
      description: data.replay ? undefined : diff > 0
        ? `${t('posAudit.exchange.customerPays')}: ${formatPrice(diff)}`
        : diff < 0 ? `${t('posAudit.exchange.customerGets')}: ${formatPrice(-diff)}` : Number(data.debt_change ?? 0) !== 0 ? t('posAudit.exchange.byDebt') : t('posAudit.exchange.even'),
      duration: 8000,
    })
    onOpenChange(false)
    onDone()
  }

  const methodLabel = (m: 'cash' | 'card') => (m === 'cash' ? t('pos.split.cash') : t('pos.split.card'))
  const diff = preview ? Number(preview.difference) : null

  return (
    <Dialog open={open} onOpenChange={o => { if (!saving) onOpenChange(o) }}>
      <DialogContent className="sm:max-w-4xl">
        <DialogHeader><DialogTitle>{t('posAudit.exchange.title')}</DialogTitle></DialogHeader>
        <div className="grid gap-4 sm:grid-cols-2 max-h-[60vh] overflow-y-auto pr-1">
          {/* Taken back */}
          <div className="min-w-0 space-y-2">
            <p className="text-[13px] font-medium text-gray-700 dark:text-gray-300">{t('posAudit.exchange.back')}</p>
            {items.map(item => {
              const remaining = roundQty(Number(item.quantity) - Number(item.returnedQuantity))
              const q = backQty[item.id] ?? 0
              const can = item.returnable && remaining > 0
              return (
                <div key={item.id} className={cn('flex items-center justify-between gap-2 rounded-lg border border-gray-200 dark:border-gray-700 px-3 py-2', !can && 'opacity-50')}>
                  <div className="min-w-0">
                    <p className="break-words text-sm text-gray-900 dark:text-gray-100">{item.productName}</p>
                    {item.variant && <p className="break-words text-xs font-medium text-gray-600 dark:text-gray-300">{item.variant}</p>}
                    <p className="text-xs text-gray-400 dark:text-gray-500 tabular-nums">{formatQty(remaining)}{item.unit ? ` ${item.unit}` : ''}{item.price !== undefined ? ` · ${formatPrice(item.price)}` : ''}</p>
                    {q > 0 && item.pack && <p className="text-xs font-medium text-blue-600 dark:text-blue-400 tabular-nums">{packText(q, item.pack, item.unit ?? '')}</p>}
                  </div>
                  {can && (
                    <div className="flex shrink-0 items-center gap-1">
                      <button type="button" className={stepBtn} onClick={() => setBack(item, item.pack ? boxStep(q, -1, item.pack, remaining) : q - 1)}><Minus className="h-3 w-3" /></button>
                      <QtyInput value={q} onValue={n => setBack(item, n)} aria-label={t('posAudit.exchange.back')} className={qtyCls} />
                      <button type="button" className={stepBtn} onClick={() => setBack(item, item.pack ? boxStep(q, 1, item.pack, remaining) : q + 1)}><Plus className="h-3 w-3" /></button>
                    </div>
                  )}
                </div>
              )
            })}
          </div>

          {/* Given */}
          <div className="min-w-0 space-y-2">
            <p className="text-[13px] font-medium text-gray-700 dark:text-gray-300">{t('posAudit.exchange.give')}</p>
            <div>
              <div className="relative">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-400" />
                <input value={query} onChange={e => setQuery(e.target.value)} placeholder={t('posAudit.exchange.search')} className={cn(inputCls, 'pl-8')} />
              </div>
              {query.trim() && (
                <div className="mt-1 max-h-56 overflow-y-auto rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 shadow-lg">
                  {goodsLoading ? (
                    <p className="flex items-center gap-2 px-3 py-2 text-sm text-gray-400"><Loader2 className="h-4 w-4 animate-spin" />{t('common.loading')}</p>
                  ) : shownGoods.length === 0 ? (
                    <p className="px-3 py-2 text-sm text-gray-400 dark:text-gray-500">{t('common.notFound')}</p>
                  ) : shownGoods.map(g => (
                    <button key={g.id} type="button" onClick={() => addGoods(g)}
                      className="flex w-full items-center justify-between gap-2 border-b border-gray-100 dark:border-gray-800 px-3 py-2 text-left last:border-0 hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors">
                      <span className="min-w-0">
                        <span className="block break-words text-sm text-gray-900 dark:text-gray-100">{g.name}</span>
                        {g.variant && <span className="block break-words text-xs font-medium text-gray-600 dark:text-gray-300">{g.variant}</span>}
                        <span className="block text-xs text-gray-400 dark:text-gray-500 tabular-nums">{formatQty(g.stock)} {unitLabel(g.unit, language)}</span>
                      </span>
                      <span className="shrink-0 text-sm tabular-nums text-gray-700 dark:text-gray-300">{formatPrice(g.price)}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
            {lines.map(l => (
              <div key={l.goods.id} className="flex items-center justify-between gap-2 rounded-lg border border-gray-200 dark:border-gray-700 px-3 py-2">
                <div className="min-w-0">
                  <p className="break-words text-sm text-gray-900 dark:text-gray-100">{l.goods.name}</p>
                  {l.goods.variant && <p className="break-words text-xs font-medium text-gray-600 dark:text-gray-300">{l.goods.variant}</p>}
                  <p className="text-xs text-gray-400 dark:text-gray-500 tabular-nums">{formatPrice(l.goods.price)} / {unitLabel(l.goods.unit, language)}</p>
                  {goodsPack(l.goods) && <p className="text-xs font-medium text-blue-600 dark:text-blue-400 tabular-nums">{packText(l.quantity, goodsPack(l.goods), unitLabel(l.goods.unit, language))}</p>}
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <button type="button" className={stepBtn} onClick={() => { const pk = goodsPack(l.goods); setNew(l.goods.id, pk ? boxStep(l.quantity, -1, pk, l.goods.stock) : l.quantity - 1) }}><Minus className="h-3 w-3" /></button>
                  <QtyInput value={l.quantity} max={l.goods.stock} onValue={n => setNew(l.goods.id, n)} aria-label={t('posAudit.exchange.give')} className={qtyCls} />
                  <button type="button" className={stepBtn} onClick={() => { const pk = goodsPack(l.goods); setNew(l.goods.id, pk ? boxStep(l.quantity, 1, pk, l.goods.stock) : l.quantity + 1) }}><Plus className="h-3 w-3" /></button>
                  <button type="button" onClick={() => setNew(l.goods.id, 0)} aria-label={t('common.delete')} className="ml-1 text-gray-400 hover:text-gray-600 dark:hover:text-gray-300"><X className="h-4 w-4" /></button>
                </div>
              </div>
            ))}
          </div>
        </div>

        {/* Settlement */}
        <div className="mt-3 space-y-3 border-t border-gray-100 dark:border-gray-800 pt-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[13px] text-gray-500 dark:text-gray-400">{t('posAudit.exchange.method')}</span>
            {(['cash', 'card'] as const).map(m => (
              <button key={m} type="button" onClick={() => setMethod(m)}
                className={cn('h-8 rounded-lg px-3 text-[12.5px] font-medium transition-colors',
                  method === m ? 'bg-white dark:bg-gray-900 shadow-sm border border-gray-100 dark:border-gray-700 text-gray-900 dark:text-gray-100' : 'border border-transparent text-gray-500 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-800')}>
                {methodLabel(m)}
              </button>
            ))}
            {target?.hasCustomer && (
              <label className="ml-auto flex items-center gap-1.5 text-[13px] text-gray-600 dark:text-gray-300">
                <input type="checkbox" checked={toDebt} onChange={e => setToDebt(e.target.checked)} className="h-4 w-4 rounded border-gray-300" />
                {t('posAudit.exchange.toDebt')}
              </label>
            )}
          </div>
          <input value={reason} onChange={e => setReason(e.target.value)} maxLength={500} placeholder={t('posAudit.exchange.reason')} className={inputCls} />
          <div className="rounded-xl bg-gray-50 dark:bg-gray-800/60 px-4 py-3 text-sm">
            {!ready ? (
              <p className="text-gray-400 dark:text-gray-500">{t('posAudit.exchange.pickBoth')}</p>
            ) : previewing && !preview ? (
              <p className="flex items-center gap-2 text-gray-400"><Loader2 className="h-4 w-4 animate-spin" />{t('common.loading')}</p>
            ) : previewError ? (
              <p className="text-red-500">{previewError}</p>
            ) : preview && diff !== null ? (
              <div className="space-y-1">
                <div className="flex justify-between text-gray-500 dark:text-gray-400"><span>{t('posAudit.exchange.refund')}</span><span className="tabular-nums">{formatPrice(Number(preview.refund_total))}</span></div>
                <div className="flex justify-between text-gray-500 dark:text-gray-400"><span>{t('posAudit.exchange.newTotal')}</span><span className="tabular-nums">{formatPrice(Number(preview.sale_total))}</span></div>
                {Number(preview.debt_change) !== 0 && (
                  <div className="flex justify-between text-gray-500 dark:text-gray-400"><span>{t('posAudit.exchange.debtChange')}</span><span className="tabular-nums">{Number(preview.debt_change) > 0 ? '+' : '−'}{formatPrice(Math.abs(Number(preview.debt_change)))}</span></div>
                )}
                <div className="flex justify-between border-t border-gray-200 dark:border-gray-700 pt-1 font-semibold text-gray-900 dark:text-gray-100">
                  <span>{diff > 0 ? `${t('posAudit.exchange.customerPays')} · ${methodLabel(method)}` : diff < 0 ? `${t('posAudit.exchange.customerGets')} · ${methodLabel(method)}` : Number(preview.debt_change) !== 0 ? t('posAudit.exchange.byDebt') : t('posAudit.exchange.even')}</span>
                  <span className="tabular-nums">{formatPrice(Math.abs(diff))}</span>
                </div>
              </div>
            ) : null}
          </div>
        </div>

        <DialogFooter className="mt-3">
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={saving}>{t('common.cancel')}</Button>
          <Button onClick={submit} disabled={!ready || saving || !!previewError || !preview} loading={saving} className="bg-slate-900 hover:bg-slate-800 text-white">
            {t('posAudit.exchange.submit')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
