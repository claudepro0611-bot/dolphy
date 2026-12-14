'use client'

// SD "Частичный возврат" (what came back / extra load per line of a shipped or
// delivered order) and SD "Возврат на основании заказа" (a shelf-return order
// based on a delivered sale, at the sold prices).

import { useEffect, useMemo, useState } from 'react'
import { Folder, FolderOpen, Loader2, X } from 'lucide-react'
import { cn } from '@/lib/utils'
import { createClient } from '@/lib/supabase/client'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { useCurrency } from '@/lib/currency/CurrencyContext'
import { useDistError } from '@/lib/dist/i18n'
import { formatQty } from '@/lib/qty'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { db, fetchGroups, fetchPriceTypes, fetchStaff, tashkentToday } from '@/lib/distribution'
import { PRODUCT_EMBED, priceTypeName, shortageLines, type LineProduct } from './data'
import { BonusPill, brandBtnCls, fieldCls, Field } from './parts'
import { useOrdersDict } from './strings'
import { DateInput } from '@/components/ui/date-input'

interface Named { id: string; productId: string; name: string; code: string; category: string; is_bonus?: boolean | null }
type ItemRow = { id: string; product_id: string; qty: number; return_qty: number; price: number; is_bonus?: boolean | null; product: LineProduct | null }

/** Lines of an order with product names, codes and groups. */
async function loadLines(orderId: string, noGroup: string): Promise<(ItemRow & Named)[]> {
  const s = createClient()
  const [{ data }, groups] = await Promise.all([
    db(s).from('dist_order_items').select(`id, product_id, qty, return_qty, price, is_bonus, ${PRODUCT_EMBED}`).eq('order_id', orderId),
    fetchGroups(s),
  ])
  const gName = new Map(groups.map(g => [g.id, g.name]))
  return ((data ?? []) as ItemRow[]).map(r => ({
    ...r, productId: r.product_id, name: r.product?.name ?? '—', code: r.product?.code ?? '', category: gName.get(r.product?.group_id ?? '') ?? noGroup,
  })).sort((a, b) => a.name.localeCompare(b.name))
}

const th = 'border-b border-l border-gray-200 dark:border-gray-700 px-4 text-center'
const td = 'border-b border-l border-gray-200 dark:border-gray-700 px-4'
const numInput = 'h-10 w-28 rounded border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 text-right tabular-nums outline-none focus:border-primary placeholder:text-gray-400 [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none'

interface PLine extends Named { qty: number; price: number; ret: number; next: number }

/** SD "Частичный возврат": loaded / returned / extra load / delivered per line. */
export function PartialReturnDialog({ order, onClose, onSaved }: { order: { id: string; number: number } | null; onClose: () => void; onSaved: () => void }) {
  const { t } = useLanguage()
  const d = useOrdersDict()
  const err = useDistError()
  const { formatPrice } = useCurrency()
  const [lines, setLines] = useState<PLine[]>([])
  const [tab, setTab] = useState('')
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [errors, setErrors] = useState<string[]>([])
  const orderId = order?.id ?? null
  const noGroup = d.noGroup

  useEffect(() => {
    if (!orderId) return
    let alive = true
    setLoading(true); setErrors([]); setLines([])
    void (async () => {
      const named = await loadLines(orderId, noGroup)
      if (!alive) return
      const list = named.map(r => ({ ...r, qty: Number(r.qty), price: Number(r.price), ret: Number(r.return_qty), next: Number(r.return_qty) }))
      setLines(list)
      setTab([...new Set(list.map(l => l.category))].sort((a, b) => a.localeCompare(b))[0] ?? '')
      setLoading(false)
    })()
    return () => { alive = false }
  }, [orderId, noGroup])

  const tabs = useMemo(() => [...new Set(lines.map(l => l.category))].sort((a, b) => a.localeCompare(b)), [lines])
  const setNext = (id: string, next: number) => setLines(prev => prev.map(l => (l.id === id ? { ...l, next } : l)))
  const bad = lines.filter(l => l.next > l.qty)

  async function save() {
    if (!orderId) return
    if (bad.length > 0) { setErrors([t('dist.sd.ret.overLoaded')]); return }
    const changed = lines.filter(l => l.next !== l.ret)
    if (changed.length === 0) { onClose(); return }
    setSaving(true); setErrors([])
    const { error } = await db(createClient()).rpc('dist_partial_return', { p_id: orderId, p_items: lines.map(l => ({ item_id: l.id, return_qty: l.next })) })
    setSaving(false)
    if (error) {
      const e = error as { message: string; details?: string }
      const short = e.message.includes('insufficient_stock') ? shortageLines(e.details, t('dist.sd.msg.short')) : []
      setErrors([err(short.length ? e.message : e), ...short])
      return
    }
    onSaved()
    onClose()
  }

  return (
    <Dialog open={!!order} onOpenChange={o => { if (!o && !saving) onClose() }}>
      <DialogContent showCloseButton={false} className="left-0 top-0 flex h-dvh max-h-dvh w-screen max-w-none translate-x-0 translate-y-0 flex-col gap-0 rounded-none p-0 sm:max-w-none">
        <DialogHeader className="flex-row items-center justify-between border-b border-gray-200 dark:border-gray-700 px-4 py-3">
          <DialogTitle className="text-lg font-medium text-gray-900 dark:text-gray-100">{t('dist.sd.dlg.details')} - №{order?.number ?? ''}</DialogTitle>
          <button type="button" onClick={onClose} aria-label={t('dist.sd.dlg.close')} className="flex h-8 w-8 items-center justify-center rounded-full text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-800"><X className="h-5 w-5" /></button>
        </DialogHeader>
        {loading && <div className="h-1 w-full animate-pulse bg-primary" />}
        <div className="flex min-h-0 flex-1">
          <div className="w-64 shrink-0 space-y-1.5 overflow-y-auto border-r border-gray-200 dark:border-gray-700 p-3">
            {tabs.map(c => (
              <button key={c} type="button" onClick={() => setTab(c)} title={c}
                className={cn('flex w-full items-center gap-2 rounded border px-3 py-2 text-left text-sm font-medium transition-colors',
                  tab === c ? 'border-primary/30 bg-primary/10 text-primary' : 'border-gray-200 dark:border-gray-700 text-gray-800 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-800')}>
                {tab === c ? <FolderOpen className="h-4 w-4 shrink-0 text-amber-600" /> : <Folder className="h-4 w-4 shrink-0 text-amber-600" />}
                <span className="truncate uppercase">{c}</span>
              </button>
            ))}
          </div>
          <div className="min-w-0 flex-1 overflow-auto p-5">
            <table className="w-full border-collapse border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 text-sm text-gray-800 dark:text-gray-200">
              <thead>
                <tr className="h-[52px] bg-gray-50 dark:bg-gray-800/60 font-bold text-gray-900 dark:text-gray-100">
                  <th className={cn(th, 'w-16 border-l-0')}>#</th>
                  <th className={cn(th, 'text-left')}>{t('dist.sd.dlg.product')}</th>
                  <th className={cn(th, 'w-28')}>{t('dist.sd.ret.loaded')}</th>
                  <th className={cn(th, 'w-36')}>{t('dist.sd.ret.return')}</th>
                  <th className={cn(th, 'w-36')}>{t('dist.sd.ret.extra')}</th>
                  <th className={cn(th, 'w-28')}>{t('dist.sd.ret.delivered')}</th>
                  <th className={cn(th, 'w-32')}>{t('dist.sd.dlg.price')}</th>
                  <th className={cn(th, 'w-36')}>{t('dist.sd.dlg.sum')}</th>
                </tr>
              </thead>
              <tbody>
                {lines.filter(l => l.category === tab).map((l, i) => (
                  <tr key={l.id} className="h-14">
                    <td className={cn(td, 'border-l-0 text-center')}>{i + 1}</td>
                    <td className={td}>{l.name}{l.is_bonus && <BonusPill label={d.bonus} className="ml-2 align-middle" />}</td>
                    <td className={cn(td, 'text-right tabular-nums')}>{formatQty(l.qty)}</td>
                    <td className={cn(td, 'text-center')}>
                      <input type="number" min={0} step="any" placeholder="0" value={l.next > 0 ? l.next : ''} aria-label={t('dist.sd.ret.return')}
                        onChange={e => setNext(l.id, Math.max(0, Number(e.target.value) || 0))}
                        className={cn(numInput, l.next > l.qty && 'border-red-500 text-red-600')} />
                    </td>
                    <td className={cn(td, 'text-center')}>
                      <input type="number" min={0} step="any" placeholder="0" value={l.next < 0 ? -l.next : ''} aria-label={t('dist.sd.ret.extra')}
                        onChange={e => setNext(l.id, -Math.max(0, Number(e.target.value) || 0))} className={numInput} />
                    </td>
                    <td className={cn(td, 'text-right tabular-nums')}>{formatQty(l.qty - l.next)}</td>
                    <td className={cn(td, 'whitespace-nowrap text-right tabular-nums')}>{formatPrice(l.price)}</td>
                    <td className={cn(td, 'whitespace-nowrap text-right tabular-nums')}>{formatPrice(l.price * Math.max(0, l.qty - l.next))}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
        <div className="border-t border-gray-200 dark:border-gray-700 px-4 py-3 shadow-[0_-2px_4px_-1px_rgba(0,0,0,0.1)]">
          {errors.length > 0 && (
            <div className="mb-3 rounded bg-amber-100 dark:bg-amber-500/10 px-4 py-3 text-sm text-amber-900 dark:text-amber-200">
              {errors.map((x, i) => <p key={i} className={i === 0 ? 'font-semibold' : ''}>{x}</p>)}
            </div>
          )}
          <div className="flex justify-end gap-2">
            <button type="button" onClick={onClose} className="rounded px-3 py-2 text-sm font-medium text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-800">{t('common.cancel')}</button>
            <button type="button" onClick={() => { void save() }} disabled={saving || loading} className={cn(brandBtnCls, 'px-4')}>
              {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}{t('common.save')}
            </button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}

interface RLine extends Named { price: number; left: number; qty: string }
interface Head { client: string; agent: string; warehouse: string; priceType: string }

/** SD "Возврат на основании заказа №": products of a delivered sale and how many of each come back. */
export function ReturnByOrderDialog({ order, onClose, onCreated }: { order: { id: string; number: number } | null; onClose: () => void; onCreated: (id: string, number: number) => void }) {
  const { t } = useLanguage()
  const d = useOrdersDict()
  const err = useDistError()
  const { formatPrice } = useCurrency()
  const [lines, setLines] = useState<RLine[]>([])
  const [head, setHead] = useState<Head | null>(null)
  const [date, setDate] = useState(tashkentToday())
  const [comment, setComment] = useState('')
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [confirm, setConfirm] = useState(false)
  const [errors, setErrors] = useState<string[]>([])
  const orderId = order?.id ?? null
  const noGroup = d.noGroup
  const defaultPrice = d.defaultPrice

  useEffect(() => {
    if (!orderId) return
    let alive = true
    setLoading(true); setErrors([]); setLines([]); setHead(null); setComment(''); setDate(tashkentToday()); setConfirm(false)
    void (async () => {
      const s = createClient()
      const [{ data: o }, named, { data: kids }, staff, pts] = await Promise.all([
        db(s).from('dist_orders').select('agent_id, price_type_id, client:dist_clients(name), warehouse:dist_warehouses(name)').eq('id', orderId).maybeSingle(),
        loadLines(orderId, noGroup),
        db(s).from('dist_orders').select('id').eq('source_order_id', orderId).neq('status', 'cancelled'),
        fetchStaff(s), fetchPriceTypes(s),
      ])
      const kidIds = ((kids ?? []) as { id: string }[]).map(k => k.id)
      const taken = new Map<string, number>()
      if (kidIds.length > 0) {
        const { data: ki } = await db(s).from('dist_order_items').select('product_id, qty').in('order_id', kidIds)
        for (const r of (ki ?? []) as { product_id: string; qty: number }[]) taken.set(r.product_id, (taken.get(r.product_id) ?? 0) + Number(r.qty))
      }
      if (!alive) return
      const oo = o as { agent_id: string | null; price_type_id: string | null; client: { name: string } | null; warehouse: { name: string } | null } | null
      setHead({
        client: oo?.client?.name ?? '', agent: staff.find(x => x.userId === oo?.agent_id)?.fullName ?? '',
        warehouse: oo?.warehouse?.name ?? '', priceType: priceTypeName(pts, oo?.price_type_id, defaultPrice),
      })
      // Delivered per product, minus what earlier (not cancelled) returns of this order already took.
      setLines(named.map(r => ({
        ...r, price: Number(r.price), left: Math.max(0, Number(r.qty) - Number(r.return_qty) - (taken.get(r.productId) ?? 0)), qty: '',
      })).filter(l => l.left > 0))
      setLoading(false)
    })()
    return () => { alive = false }
  }, [orderId, noGroup, defaultPrice])

  const qtyOf = (l: RLine) => Number(l.qty) || 0
  const active = lines.filter(l => qtyOf(l) > 0)
  const over = lines.filter(l => qtyOf(l) > l.left)
  const total = active.reduce((a, l) => a + qtyOf(l) * l.price, 0)

  async function create() {
    if (!orderId) return
    setSaving(true); setErrors([])
    const { data, error } = await db(createClient()).rpc('dist_return_by_order', {
      p_id: orderId, p_data: { date, note: comment, items: active.map(l => ({ product_id: l.productId, qty: qtyOf(l) })) },
    })
    setSaving(false); setConfirm(false)
    if (error) {
      setErrors([err(error as { message: string; details?: string })])
      return
    }
    const r = data as { id: string; number: number }
    onCreated(r.id, r.number)
  }
  function askCreate() {
    if (active.length === 0) { setErrors([t('dist.sd.ret.needQty')]); return }
    if (over.length > 0) { setErrors([t('dist.sd.err.overSold')]); return }
    setErrors([]); setConfirm(true)
  }

  const ro = cn(fieldCls, 'cursor-default bg-gray-50 dark:bg-gray-800/60 text-gray-600 dark:text-gray-300')
  return (
    <Dialog open={!!order} onOpenChange={o => { if (!o && !saving) onClose() }}>
      <DialogContent showCloseButton={false} className="left-0 top-0 flex h-dvh max-h-dvh w-screen max-w-none translate-x-0 translate-y-0 flex-col gap-0 rounded-none p-0 sm:max-w-none">
        <DialogHeader className="flex-row items-center justify-between border-b border-gray-200 dark:border-gray-700 px-4 py-3">
          <DialogTitle className="text-lg font-medium text-gray-900 dark:text-gray-100">{t('dist.sd.ret.byOrderTitle')} №{order?.number ?? ''}</DialogTitle>
          <button type="button" onClick={onClose} aria-label={t('dist.sd.dlg.close')} className="flex h-8 w-8 items-center justify-center rounded-full text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-800"><X className="h-5 w-5" /></button>
        </DialogHeader>
        {loading && <div className="h-1 w-full animate-pulse bg-primary" />}
        <div className="flex min-h-0 flex-1">
          <div className="w-80 shrink-0 space-y-4 overflow-y-auto border-r border-gray-200 dark:border-gray-700 p-5">
            <Field label={t('dist.sd.ret.client')} filled><input readOnly value={head?.client ?? ''} className={ro} /></Field>
            <Field label={t('dist.sd.form.agent')} filled><input readOnly value={head?.agent ?? ''} className={ro} /></Field>
            <Field label={t('dist.sd.form.warehouse')} filled><input readOnly value={head?.warehouse ?? ''} className={ro} /></Field>
            <Field label={t('dist.sd.form.priceType')} filled><input readOnly value={head?.priceType ?? ''} className={ro} /></Field>
            <div className="border-t border-gray-200 dark:border-gray-700" />
            <Field label={t('dist.sd.ret.date')} filled><DateInput value={date} onChange={e => setDate(e.target.value)} className={fieldCls} /></Field>
            <Field label={t('dist.sd.ret.comment')} filled={!!comment}>
              <textarea value={comment} onChange={e => setComment(e.target.value)} rows={4} maxLength={500} placeholder={t('dist.sd.ret.comment')}
                className={cn(fieldCls, 'h-auto resize-y py-2 placeholder:text-gray-500')} />
            </Field>
          </div>
          <div className="min-w-0 flex-1 overflow-auto p-5">
            <table className="w-full border-collapse border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 text-sm text-gray-800 dark:text-gray-200">
              <thead>
                <tr className="h-[52px] bg-gray-50 dark:bg-gray-800/60 font-bold text-gray-900 dark:text-gray-100">
                  <th className={cn(th, 'w-14 border-l-0')}>#</th>
                  <th className={cn(th, 'text-left')}>{t('dist.sd.ret.name')}</th>
                  <th className={cn(th, 'w-32 text-left')}>{t('dist.sd.ret.code')}</th>
                  <th className={cn(th, 'w-32')}>{t('dist.sd.dlg.price')}</th>
                  <th className={cn(th, 'w-32')}>{t('dist.sd.ret.left')}</th>
                  <th className={cn(th, 'w-36')}>{t('dist.sd.ret.qty')}</th>
                  <th className={cn(th, 'w-36')}>{t('dist.sd.dlg.sum')}</th>
                </tr>
              </thead>
              <tbody>
                {lines.map((l, i) => (
                  <tr key={l.id} className="h-14">
                    <td className={cn(td, 'border-l-0 text-center')}>{i + 1}</td>
                    <td className={td}>{l.name}{l.is_bonus && <BonusPill label={d.bonus} className="ml-2 align-middle" />}</td>
                    <td className={cn(td, 'text-gray-600 dark:text-gray-400')}>{l.code}</td>
                    <td className={cn(td, 'whitespace-nowrap text-right tabular-nums')}>{formatPrice(l.price)}</td>
                    <td className={cn(td, 'text-right tabular-nums')}>{formatQty(l.left)}</td>
                    <td className={cn(td, 'text-center')}>
                      <input type="number" min={0} max={l.left} step="any" placeholder="0" value={l.qty} aria-label={t('dist.sd.ret.qty')}
                        onChange={e => setLines(prev => prev.map(x => (x.id === l.id ? { ...x, qty: e.target.value } : x)))}
                        className={cn(numInput, qtyOf(l) > l.left && 'border-red-500 text-red-600')} />
                    </td>
                    <td className={cn(td, 'whitespace-nowrap text-right tabular-nums')}>{formatPrice(qtyOf(l) * l.price)}</td>
                  </tr>
                ))}
                {!loading && lines.length === 0 && <tr><td colSpan={7} className="py-10 text-center text-gray-500 dark:text-gray-400">{t('dist.sd.ret.nothingLeft')}</td></tr>}
              </tbody>
              <tfoot>
                <tr className="bg-gray-50 dark:bg-gray-800/60 font-bold text-gray-900 dark:text-gray-100">
                  <td colSpan={5} className="border-t border-gray-200 dark:border-gray-700 px-4 py-2">{t('dist.sd.form.total')}</td>
                  <td className="border-l border-t border-gray-200 dark:border-gray-700 px-4 py-2 text-right tabular-nums">{formatQty(active.reduce((a, l) => a + qtyOf(l), 0))}</td>
                  <td className="border-l border-t border-gray-200 dark:border-gray-700 px-4 py-2 text-right tabular-nums whitespace-nowrap">{formatPrice(total)}</td>
                </tr>
              </tfoot>
            </table>
          </div>
        </div>
        <div className="border-t border-gray-200 dark:border-gray-700 px-4 py-3 shadow-[0_-2px_4px_-1px_rgba(0,0,0,0.1)]">
          {errors.length > 0 && (
            <div className="mb-3 rounded bg-amber-100 dark:bg-amber-500/10 px-4 py-3 text-sm text-amber-900 dark:text-amber-200">
              {errors.map((x, i) => <p key={i} className={i === 0 ? 'font-semibold' : ''}>{x}</p>)}
            </div>
          )}
          <div className="flex justify-end gap-2">
            <button type="button" onClick={onClose} className="rounded px-3 py-2 text-sm font-medium text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-800">{t('common.cancel')}</button>
            <button type="button" onClick={askCreate} disabled={saving || loading || lines.length === 0} className={cn(brandBtnCls, 'px-4')}>{t('common.save')}</button>
          </div>
        </div>
        <Dialog open={confirm} onOpenChange={o => { if (!o && !saving) setConfirm(false) }}>
          <DialogContent showCloseButton={false} className="gap-3 rounded p-5 sm:max-w-[460px]">
            <DialogHeader><DialogTitle className="text-lg font-medium">{t('dist.sd.ret.confirmTitle')}</DialogTitle></DialogHeader>
            <p className="text-sm text-gray-600 dark:text-gray-300">{t('dist.sd.ret.confirmText')}</p>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setConfirm(false)} className="h-9 rounded border border-gray-300 dark:border-gray-700 px-3 text-sm font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800">{t('common.cancel')}</button>
              <button type="button" onClick={() => { void create() }} disabled={saving} className={brandBtnCls}>
                {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}{t('dist.sd.ret.confirm')}
              </button>
            </div>
          </DialogContent>
        </Dialog>
      </DialogContent>
    </Dialog>
  )
}
