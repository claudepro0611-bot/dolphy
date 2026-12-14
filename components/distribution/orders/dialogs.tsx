'use client'

// Dialogs of the Distributsiya orders list (Sales Doctor "Заявки" parity):
// change status, attach expeditor, set ship date, comment, note, quick edit
// ("Детали заявки"), order history, error list, confirm and the Excel export choice.

import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { Folder, FolderOpen, Loader2, Minus, Plus, X } from 'lucide-react'
import { enUS, ru, uz } from '@daypicker/react/locale'
import { cn } from '@/lib/utils'
import { createClient } from '@/lib/supabase/client'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { useCurrency } from '@/lib/currency/CurrencyContext'
import { useDistError } from '@/lib/dist/i18n'
import { formatDate, formatDateTime } from '@/lib/utils/formatters'
import { formatQty } from '@/lib/qty'
import { localYmd } from '@/lib/utils/date'
import { Calendar } from '@/components/ui/calendar'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Sheet, SheetContent, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { useDistRole } from '@/components/distribution/kit'
import {
  DIST_STATUSES, STATUS_LABEL, db, fetchGroups, fetchRefs, fetchWarehouses,
  type DistOrderStatus, type DistRef, type DistStaff,
} from '@/lib/distribution'
import { PRODUCT_EMBED, lineKey, shortageLines, type LineProduct } from './data'
import { BonusPill, StatusBadge } from './parts'
import { useOrdersDict } from './strings'

const LOCALES = { uz, ru, en: enUS }
const cancelCls = 'rounded px-3 py-2 text-sm font-medium text-gray-600 dark:text-gray-300 transition-colors hover:bg-gray-100 dark:hover:bg-gray-800'
const saveCls = 'rounded px-3 py-2 text-sm font-semibold text-primary transition-colors hover:bg-primary/10 disabled:opacity-40 disabled:hover:bg-transparent'
const fieldCls = 'h-12 w-full rounded-t border-b border-gray-500 bg-gray-100 dark:bg-gray-800 px-3 text-sm text-gray-900 dark:text-gray-100 outline-none focus:border-primary'

/** SD dialog frame: title, body and the "Отменить / Сохранить" text buttons. */
export function Frame({ open, onClose, title, children, onSave, saveDisabled, busy, saveLabel, wide, danger }: {
  open: boolean; onClose: () => void; title: string; children: ReactNode
  onSave?: () => void; saveDisabled?: boolean; busy?: boolean; saveLabel?: string; wide?: boolean; danger?: boolean
}) {
  const { t } = useLanguage()
  return (
    <Dialog open={open} onOpenChange={o => { if (!o) onClose() }}>
      <DialogContent showCloseButton={false} className={cn('gap-3 rounded p-5', wide ? 'sm:max-w-xl' : 'sm:max-w-[500px]')}>
        <DialogHeader><DialogTitle className="text-lg font-medium text-gray-900 dark:text-gray-100">{title}</DialogTitle></DialogHeader>
        {open && children}
        <div className="flex justify-end gap-1">
          <button type="button" onClick={onClose} className={cancelCls}>{onSave ? t('common.cancel') : t('dist.sd.dlg.close')}</button>
          {onSave && (
            <button type="button" onClick={onSave} disabled={saveDisabled || busy}
              className={danger ? 'rounded px-3 py-2 text-sm font-semibold text-red-600 dark:text-red-400 transition-colors hover:bg-red-50 dark:hover:bg-red-500/10 disabled:opacity-40' : saveCls}>
              {busy && <Loader2 className="mr-1 inline h-3.5 w-3.5 animate-spin" />}{saveLabel ?? t('common.save')}
            </button>
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}

/** Yes / no question (delete order). */
export function ConfirmDialog({ open, title, text, confirmLabel, busy, onClose, onConfirm }: {
  open: boolean; title: string; text: string; confirmLabel: string; busy: boolean; onClose: () => void; onConfirm: () => void
}) {
  return (
    <Frame open={open} onClose={onClose} title={title} onSave={onConfirm} busy={busy} saveLabel={confirmLabel} danger>
      <p className="text-sm text-gray-600 dark:text-gray-300">{text}</p>
    </Frame>
  )
}

/** "Выберите новый статус". */
export function StatusDialog({ open, onClose, onSave, busy }: { open: boolean; onClose: () => void; onSave: (status: DistOrderStatus) => void; busy: boolean }) {
  const { t } = useLanguage()
  const [status, setStatus] = useState('')
  useEffect(() => { if (open) setStatus('') }, [open])
  return (
    <Frame open={open} onClose={onClose} title={t('dist.sd.dlg.pickStatus')} busy={busy} saveDisabled={!status} onSave={() => onSave(status as DistOrderStatus)}>
      <select value={status} onChange={e => setStatus(e.target.value)} className={fieldCls} autoFocus>
        <option value="" />
        {DIST_STATUSES.map(s => <option key={s} value={s}>{t(STATUS_LABEL[s])}</option>)}
      </select>
    </Frame>
  )
}

/** "Выберите экспедитора" (+ "Открепить экспедитора", "Записать клиенту"). */
export function ExpeditorDialog({ open, expeditors, current, onClose, onSave, busy }: {
  open: boolean; expeditors: DistStaff[]; current: string | null; onClose: () => void
  onSave: (expeditorId: string | null, saveForClient: boolean) => void; busy: boolean
}) {
  const { t } = useLanguage()
  const [value, setValue] = useState('')
  const [forClient, setForClient] = useState(false)
  useEffect(() => { if (open) { setValue(current ?? ''); setForClient(false) } }, [open, current])
  return (
    <Frame open={open} onClose={onClose} title={t('dist.sd.dlg.pickExpeditor')} busy={busy} saveDisabled={!value}
      onSave={() => onSave(value === '__detach' ? null : value, forClient)}>
      <select value={value} onChange={e => setValue(e.target.value)} className={fieldCls} autoFocus>
        <option value="" />
        <option value="__detach" style={{ color: '#BF360C' }}>{t('dist.sd.dlg.detachExpeditor')}</option>
        {expeditors.map(e => <option key={e.userId} value={e.userId}>{e.fullName}{e.vehicle ? ` · ${e.vehicle}` : ''}</option>)}
      </select>
      <label className="flex cursor-pointer items-center gap-3 py-1 text-sm text-gray-700 dark:text-gray-300">
        <input type="checkbox" checked={forClient} onChange={e => setForClient(e.target.checked)} className="h-[18px] w-[18px] accent-primary" />
        {t('dist.sd.dlg.saveForClient')}
      </label>
    </Frame>
  )
}

/** "Выберите дату отгрузки": inline calendar under a brand-coloured header. */
export function ShipDateDialog({ open, min, current, onClose, onSave, busy, title }: {
  open: boolean; min?: string | null; current?: string | null; onClose: () => void; onSave: (date: string) => void; busy: boolean
  /** Header text; defaults to "Yuklash sanasini tanlang". */
  title?: string
}) {
  const { t, language } = useLanguage()
  const [date, setDate] = useState<Date | undefined>()
  useEffect(() => { if (open) setDate(current ? new Date(`${current}T00:00:00`) : new Date()) }, [open, current])
  const minDate = min ? new Date(`${min.slice(0, 10)}T00:00:00`) : undefined
  return (
    <Dialog open={open} onOpenChange={o => { if (!o) onClose() }}>
      <DialogContent showCloseButton={false} className="w-auto gap-0 overflow-hidden rounded p-0 sm:max-w-fit">
        <DialogHeader className="bg-primary px-4 py-4"><DialogTitle className="text-lg font-medium text-primary-foreground">{title ?? t('dist.sd.dlg.pickShipDate')}</DialogTitle></DialogHeader>
        <div className="flex justify-center px-5 pt-4">
          {open && (
            <Calendar mode="single" selected={date} onSelect={d => { if (d) setDate(d) }} defaultMonth={date ?? new Date()}
              disabled={minDate ? { before: minDate } : undefined} locale={LOCALES[language]} weekStartsOn={1}
              className="rounded border border-gray-200 dark:border-gray-700" />
          )}
        </div>
        <div className="flex justify-end gap-1 px-3 py-3">
          <button type="button" onClick={onClose} className={cancelCls}>{t('common.cancel')}</button>
          <button type="button" onClick={() => { if (date) onSave(localYmd(date)) }} disabled={!date || busy} className={saveCls}>
            {busy && <Loader2 className="mr-1 inline h-3.5 w-3.5 animate-spin" />}{t('common.save')}
          </button>
        </div>
      </DialogContent>
    </Dialog>
  )
}

/** "Введите текст" (order comment). */
export function CommentDialog({ open, initial, onClose, onSave, busy }: { open: boolean; initial: string; onClose: () => void; onSave: (text: string) => void; busy: boolean }) {
  const { t } = useLanguage()
  const [text, setText] = useState('')
  useEffect(() => { if (open) setText(initial) }, [open, initial])
  return (
    <Frame open={open} onClose={onClose} title={t('dist.sd.dlg.enterText')} busy={busy} onSave={() => onSave(text)}>
      <textarea value={text} onChange={e => setText(e.target.value)} maxLength={500} rows={4} autoFocus
        className="w-full rounded border border-gray-400 dark:border-gray-600 bg-white dark:bg-gray-900 px-3 py-2 text-sm text-gray-900 dark:text-gray-100 outline-none focus:border-primary" />
    </Frame>
  )
}

/** "Примечание": one of the predefined notes. */
export function NoteDialog({ open, notes, current, onClose, onSave, busy }: {
  open: boolean; notes: DistRef[]; current: string | null; onClose: () => void; onSave: (noteId: string | null) => void; busy: boolean
}) {
  const { t } = useLanguage()
  const [value, setValue] = useState('')
  useEffect(() => { if (open) setValue(current ?? '') }, [open, current])
  const list = notes.filter(n => n.isActive || n.id === current)
  return (
    <Frame open={open} onClose={onClose} title={t('dist.sd.dlg.note')} busy={busy} onSave={() => onSave(value || null)}>
      <label className="block">
        <span className="mb-1 block text-xs text-gray-500 dark:text-gray-400">{t('dist.sd.dlg.pickNote')}</span>
        <select value={value} onChange={e => setValue(e.target.value)} className={fieldCls} autoFocus>
          <option value="">{t('dist.sd.f.noNote')}</option>
          {list.map(n => <option key={n.id} value={n.id}>{n.name}</option>)}
        </select>
      </label>
      {list.length === 0 && <p className="text-xs text-gray-500 dark:text-gray-400">{t('dist.sd.dlg.noNotes')}</p>}
    </Frame>
  )
}

/** List of failed orders / shortages. */
export function ErrorsDialog({ title, items, onClose }: { title: string; items: string[]; onClose: () => void }) {
  return (
    <Frame open={items.length > 0} onClose={onClose} title={title} wide>
      <div className="max-h-80 space-y-1.5 overflow-y-auto text-sm text-gray-800 dark:text-gray-200">
        {items.map((x, i) => <p key={i}>{x}</p>)}
      </div>
    </Frame>
  )
}

/** "Экспорт в Excel": all rows or the selected ones. */
export function ExportDialog({ open, hasSelection, onClose, onDownload }: { open: boolean; hasSelection: boolean; onClose: () => void; onDownload: (scope: 'all' | 'selected') => void }) {
  const { t } = useLanguage()
  const [scope, setScope] = useState<'all' | 'selected'>('all')
  useEffect(() => { if (open) setScope(hasSelection ? 'selected' : 'all') }, [open, hasSelection])
  return (
    <Frame open={open} onClose={onClose} title={t('dist.sd.dlg.exportTitle')} onSave={() => onDownload(scope)} saveLabel={t('dist.sd.dlg.download')}>
      <div className="space-y-2 py-1 text-sm text-gray-800 dark:text-gray-200">
        {(['all', 'selected'] as const).map(x => (
          <label key={x} className={cn('flex items-center gap-3', x === 'selected' && !hasSelection ? 'opacity-40' : 'cursor-pointer')}>
            <input type="radio" name="dist-export-scope" checked={scope === x} disabled={x === 'selected' && !hasSelection} onChange={() => setScope(x)} className="h-[18px] w-[18px] accent-primary" />
            {t(x === 'all' ? 'dist.sd.dlg.exportAll' : 'dist.sd.dlg.exportSelected')}
          </label>
        ))}
      </div>
    </Frame>
  )
}

/** price = net unit price; base / discount / bonus are sent back unchanged (admins). */
interface QuickLine { key: string; productId: string; name: string; category: string; ordered: number; qty: number; next: string; price: number; base: number; discount: number; bonus: boolean }

/**
 * "Детали заявки - №" (Быстрое редактирование) of a NEW order: quantities per line,
 * grouped by product group. Saved through dist_save_order (lines set to 0 are dropped).
 */
export function QuickEditDialog({ order, onClose, onSaved }: { order: { id: string; number: number } | null; onClose: () => void; onSaved: () => void }) {
  const { t } = useLanguage()
  const d = useOrdersDict()
  const err = useDistError()
  const { isAdmin } = useDistRole()
  const { formatPrice } = useCurrency()
  const [lines, setLines] = useState<QuickLine[]>([])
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
      const s = createClient()
      const [{ data: items }, groups] = await Promise.all([
        db(s).from('dist_order_items').select(`product_id, qty, ordered_qty, price, base_price, discount_pct, is_bonus, ${PRODUCT_EMBED}`).eq('order_id', orderId),
        fetchGroups(s),
      ])
      if (!alive) return
      const gName = new Map(groups.map(g => [g.id, g.name]))
      const rows = (items ?? []) as {
        product_id: string; qty: number; ordered_qty: number; price: number; base_price: number | null; discount_pct: number | null; is_bonus: boolean | null; product: LineProduct | null
      }[]
      const list = rows.map(r => ({
        key: lineKey(r.product_id, !!r.is_bonus), productId: r.product_id, name: r.product?.name ?? '—', category: gName.get(r.product?.group_id ?? '') ?? noGroup,
        ordered: Number(r.ordered_qty ?? r.qty), qty: Number(r.qty), next: String(Number(r.qty)), price: Number(r.price),
        base: Number(r.base_price ?? r.price), discount: Number(r.discount_pct ?? 0), bonus: !!r.is_bonus,
      })).sort((a, b) => a.name.localeCompare(b.name) || Number(a.bonus) - Number(b.bonus))
      setLines(list)
      setTab([...new Set(list.map(l => l.category))].sort((a, b) => a.localeCompare(b))[0] ?? '')
      setLoading(false)
    })()
    return () => { alive = false }
  }, [orderId, noGroup])

  const tabs = useMemo(() => [...new Set(lines.map(l => l.category))].sort((a, b) => a.localeCompare(b)), [lines])
  const setNext = (key: string, next: string) => setLines(prev => prev.map(l => (l.key === key ? { ...l, next } : l)))
  const step = (l: QuickLine, dd: number) => setNext(l.key, String(Math.max(0, Math.round(((Number(l.next) || 0) + dd) * 1000) / 1000)))

  async function save() {
    if (!orderId) return
    const changed = lines.some(l => (Number(l.next) || 0) !== l.qty)
    if (!changed) { onClose(); return }
    const keep = lines.filter(l => (Number(l.next) || 0) > 0)
    if (keep.length === 0) { setErrors([t('dist.sd.form.needItems')]); return }
    // Discounts / bonus lines are admin-only in dist_save_order: anyone else would lose or be refused them.
    if (!isAdmin && lines.some(l => l.bonus || l.discount > 0)) { setErrors([d.adminOnlyDiscount]); return }
    setSaving(true); setErrors([])
    const { error } = await db(createClient()).rpc('dist_save_order', {
      p_id: orderId,
      p_data: {
        items: keep.map(l => ({
          product_id: l.productId, qty: Number(l.next) || 0,
          ...(isAdmin ? { price: l.base, discount_pct: l.bonus ? 100 : l.discount, is_bonus: l.bonus } : {}),
        })),
      },
    })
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
      <DialogContent showCloseButton={false}
        className="left-0 top-0 flex h-dvh max-h-dvh w-screen max-w-none translate-x-0 translate-y-0 flex-col gap-0 rounded-none p-0 sm:max-w-none">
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
                {tab === c ? <FolderOpen className="h-4 w-4 shrink-0 text-[#F57F17]" /> : <Folder className="h-4 w-4 shrink-0 text-[#F57F17]" />}
                <span className="truncate uppercase">{c}</span>
              </button>
            ))}
          </div>
          <div className="min-w-0 flex-1 overflow-auto p-5">
            <table className="w-full border-collapse border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 text-sm">
              <thead>
                <tr className="h-[52px] bg-gray-50 dark:bg-gray-800/60 font-bold text-gray-900 dark:text-gray-100">
                  <th className="w-16 border-b border-gray-200 dark:border-gray-700 px-4 text-left">#</th>
                  <th className="border-b border-l border-gray-200 dark:border-gray-700 px-4 text-left">{t('dist.sd.dlg.product')}</th>
                  <th className="w-28 border-b border-l border-gray-200 dark:border-gray-700 px-4 text-center">{t('dist.sd.dlg.ordered')}</th>
                  <th className="w-56 border-b border-l border-gray-200 dark:border-gray-700 px-4 text-center">{t('dist.sd.dlg.toShip')}</th>
                  <th className="w-32 border-b border-l border-gray-200 dark:border-gray-700 px-4 text-center">{t('dist.sd.dlg.price')}</th>
                  <th className="w-36 border-b border-l border-gray-200 dark:border-gray-700 px-4 text-center">{t('dist.sd.dlg.sum')}</th>
                </tr>
              </thead>
              <tbody>
                {lines.filter(l => l.category === tab).map((l, i) => (
                  <tr key={l.key} className="h-14 text-gray-800 dark:text-gray-200">
                    <td className="border-b border-gray-200 dark:border-gray-700 px-4 text-center">{i + 1}</td>
                    <td className="border-b border-l border-gray-200 dark:border-gray-700 px-4">{l.name}{l.bonus && <BonusPill label={d.bonus} className="ml-2 align-middle" />}{!l.bonus && l.discount > 0 && <span className="ml-2 text-xs text-gray-500 dark:text-gray-400">-{formatQty(l.discount)}%</span>}</td>
                    <td className="border-b border-l border-gray-200 dark:border-gray-700 px-4 text-right tabular-nums">{formatQty(l.ordered)}</td>
                    <td className="border-b border-l border-gray-200 dark:border-gray-700 px-4">
                      <div className="mx-auto flex h-10 w-48 items-stretch border border-gray-200 dark:border-gray-700">
                        <input type="number" min={0} step="any" value={l.next} onChange={e => setNext(l.key, e.target.value)}
                          className="min-w-0 flex-1 bg-transparent px-3 text-sm tabular-nums outline-none [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none" />
                        <div className="flex w-6 flex-col border-l border-gray-200 dark:border-gray-700">
                          <button type="button" onClick={() => step(l, 1)} aria-label="+" className="flex flex-1 items-center justify-center text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-800"><Plus className="h-3 w-3" /></button>
                          <button type="button" onClick={() => step(l, -1)} aria-label="-" className="flex flex-1 items-center justify-center border-t border-gray-200 dark:border-gray-700 text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-800"><Minus className="h-3 w-3" /></button>
                        </div>
                      </div>
                    </td>
                    <td className="border-b border-l border-gray-200 dark:border-gray-700 px-4 text-right tabular-nums whitespace-nowrap">{formatPrice(l.price)}</td>
                    <td className="border-b border-l border-gray-200 dark:border-gray-700 px-4 text-right tabular-nums whitespace-nowrap">{formatPrice(l.price * (Number(l.next) || 0))}</td>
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
            <button type="button" onClick={onClose} className={cancelCls}>{t('common.cancel')}</button>
            <button type="button" onClick={() => { void save() }} disabled={saving || loading}
              className="inline-flex h-9 items-center gap-1.5 rounded bg-primary px-4 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50">
              {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}{t('common.save')}
            </button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}

interface HistoryRow { id: string; action: string; details: Record<string, unknown>; created_at: string; user_id: string | null }

/** "История заявки" (dist_order_history): who changed what, newest first. */
export function HistorySheet({ order, staff, onClose }: { order: { id: string; number: number } | null; staff: DistStaff[]; onClose: () => void }) {
  const { t } = useLanguage()
  const d = useOrdersDict()
  const { formatPrice } = useCurrency()
  const [rows, setRows] = useState<HistoryRow[]>([])
  const [names, setNames] = useState<Map<string, string>>(new Map())
  const [loading, setLoading] = useState(false)
  const orderId = order?.id ?? null
  const nameOf = useMemo(() => new Map(staff.map(s => [s.userId, s.fullName])), [staff])

  useEffect(() => {
    if (!orderId) return
    let alive = true
    setLoading(true); setRows([])
    void (async () => {
      const s = createClient()
      const [{ data }, { data: items }, whs, notes, extras] = await Promise.all([
        db(s).from('dist_order_history').select('id, action, details, created_at, user_id').eq('order_id', orderId).order('created_at', { ascending: false }),
        db(s).from('dist_order_items').select('id, product:dist_products(name)').eq('order_id', orderId),
        fetchWarehouses(s), fetchRefs(s, 'dist_order_notes'), fetchRefs(s, 'dist_extra_statuses'),
      ])
      if (!alive) return
      const m = new Map<string, string>()
      for (const it of (items ?? []) as { id: string; product: { name: string } | null }[]) m.set(it.id, it.product?.name ?? '—')
      for (const x of [...whs, ...notes, ...extras]) m.set(x.id, x.name)
      setNames(m)
      setRows((data ?? []) as HistoryRow[]); setLoading(false)
    })()
    return () => { alive = false }
  }, [orderId])

  const dash = '—'
  const statusBadge = (v: unknown) => (DIST_STATUSES.includes(v as DistOrderStatus)
    ? <StatusBadge status={v as DistOrderStatus} label={t(STATUS_LABEL[v as DistOrderStatus])} />
    : <span>{String(v ?? dash)}</span>)
  const arrow = <span className="text-gray-400">→</span>
  const ref = (v: unknown) => (v ? names.get(String(v)) ?? nameOf.get(String(v)) ?? dash : dash)

  const LABEL: Record<string, string> = {
    created: d.histCreated, edited: d.histEdited, status: d.histStatus, expeditor: d.histExpeditor, ship_date: d.histShipDate,
    note: d.histNote, extra_status: d.histExtraStatus, agent: d.histAgent, warehouse: d.histWarehouse,
    partial_return: d.histPartial, return_by_order: d.histReturnByOrder,
  }

  function body(r: HistoryRow): ReactNode {
    const x = r.details ?? {}
    switch (r.action) {
      case 'status': return <span className="flex flex-wrap items-center gap-2">{statusBadge(x.from)}{arrow}{statusBadge(x.to)}</span>
      case 'expeditor': return <span>{ref(x.expeditor_id)}{x.write_client ? ` · ${d.histToClient}` : ''}</span>
      case 'agent': return <span>{ref(x.agent_id)}</span>
      case 'warehouse': return <span>{ref(x.warehouse_id)}</span>
      case 'extra_status': return <span>{ref(x.extra_status_id)}</span>
      case 'ship_date': return <span>{x.ship_date ? formatDate(String(x.ship_date)) : dash}</span>
      case 'note': return <span className="block">{x.note_id ? <span className="block">{ref(x.note_id)}</span> : null}{typeof x.note === 'string' && x.note ? <span className="block">{x.note}</span> : null}</span>
      case 'partial_return': {
        // Signed: positive = came back, negative = extra load.
        const items = (Array.isArray(x.items) ? x.items : []) as { item_id: string; return_qty: number }[]
        const fmt = (v: number) => (v < 0 ? `+${formatQty(-v)} ${t('dist.sd.ret.extra').toLowerCase()}` : `${formatQty(v)} ${t('dist.sd.ret.return').toLowerCase()}`)
        return <span className="block space-y-0.5">{items.filter(i => Number(i.return_qty) !== 0).map((i, n) => <span key={n} className="block">{names.get(i.item_id) ?? dash}: <b>{fmt(Number(i.return_qty))}</b></span>)}</span>
      }
      case 'return_by_order': return <span>{d.histReturn.replace('{n}', String(x.return ?? ''))}</span>
      case 'created':
      case 'edited':
        return <span>{x.total !== undefined ? formatPrice(Number(x.total)) : ''}{x.source !== undefined ? ` · ${d.histSource.replace('{n}', String(x.source))}` : ''}</span>
      default: return null
    }
  }

  return (
    <Sheet open={!!order} onOpenChange={o => { if (!o) onClose() }}>
      <SheetContent side="right" className="gap-0 data-[side=right]:w-full data-[side=right]:sm:max-w-md">
        <SheetHeader className="border-b border-gray-200 dark:border-gray-700"><SheetTitle>{t('dist.sd.row.history')} №{order?.number ?? ''}</SheetTitle></SheetHeader>
        <div className="flex-1 overflow-y-auto p-4">
          {loading && <div className="flex justify-center py-10"><Loader2 className="h-5 w-5 animate-spin text-gray-400" /></div>}
          {!loading && rows.length === 0 && <p className="py-10 text-center text-sm text-gray-400">{t('dist.sd.hist.empty')}</p>}
          <ol className="space-y-4">
            {rows.map(r => (
              <li key={r.id} className="relative border-l-2 border-primary/30 pl-4">
                <span className="absolute -left-[5px] top-1.5 h-2 w-2 rounded-full bg-primary" />
                <p className="text-xs text-gray-500 dark:text-gray-400">{formatDateTime(r.created_at)} · {nameOf.get(r.user_id ?? '') ?? dash}</p>
                <p className="text-sm font-medium text-gray-900 dark:text-gray-100">{LABEL[r.action] ?? r.action}</p>
                <div className="mt-1 text-sm text-gray-700 dark:text-gray-300">{body(r)}</div>
              </li>
            ))}
          </ol>
        </div>
      </SheetContent>
    </Sheet>
  )
}
