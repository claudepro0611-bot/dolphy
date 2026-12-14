'use client'

// SD "Заказ #N" (viewOrder): copy / edit / delete / history buttons, the client,
// the order details table (created / changed by, dates, warehouse, price type,
// agent, status chip with its menu, expeditor, paid / unpaid), the group summary,
// group pills and the lines table (ordered, loaded, returned, delivered, price,
// amount; cost and profit for admins).

import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { ArrowLeft, Banknote, Building2, CalendarRange, Copy, CornerDownLeft, History, Loader2, Pencil, Trash2 } from 'lucide-react'
import { toast } from '@/lib/toast'
import { cn } from '@/lib/utils'
import { createClient } from '@/lib/supabase/client'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { useCurrency } from '@/lib/currency/CurrencyContext'
import { useDistError } from '@/lib/dist/i18n'
import { formatQty } from '@/lib/qty'
import { useDistRole } from '@/components/distribution/kit'
import {
  STATUS_LABEL, STATUS_NEXT, STATUS_TEXT, TYPE_LABEL, TYPE_TEXT, db, fetchGroups, fetchPriceTypes, fetchRefs, fetchStaff, fetchWarehouses,
  type DistOrderStatus, type DistOrderType, type DistPriceType, type DistRef, type DistStaff,
} from '@/lib/distribution'
import { CashInDialog, type CashInOrder } from './CashInDialog'
import { PRODUCT_EMBED, clientHref, dateTimeOf, deliveredOf, dmy, payable, priceTypeName, remainingOf, type LineProduct } from './data'
import { BonusPill, STATUS_ICON, StatusChip, SummaryTable, tableLinkCls, type MenuEntry, type SummaryRow } from './parts'
import { ConfirmDialog, ErrorsDialog, ExpeditorDialog, HistorySheet, QuickEditDialog, ShipDateDialog } from './dialogs'
import { useOrderActions } from './useOrderActions'
import { PartialReturnDialog, ReturnByOrderDialog } from './ReturnDialogs'
import { useOrdersDict, useUnitLabel } from './strings'

interface CardOrder {
  id: string; number: number; status: DistOrderStatus; order_type: DistOrderType
  order_date: string; ship_date: string | null; created_at: string; updated_at: string; created_by: string | null; updated_by: string | null
  client_id: string; agent_id: string | null; expeditor_id: string | null; warehouse_id: string; price_type_id: string | null
  note: string | null; note_id: string | null; extra_status_id: string | null; total: number; paid_amount: number; source_order_id: string | null
  cancel_reason: string | null; delivered_at: string | null
  client: { name: string; phone: string | null; legal_name: string | null; address: string | null } | null
}
interface CardItem {
  id: string; label: string; code: string; unit: string; category: string; weight: number
  ordered: number; qty: number; ret: number; price: number; cost: number
  /** List price before the discount; price is the net unit price. */
  base: number; discount: number; bonus: boolean
}
type Dlg = 'expeditor' | 'shipDate' | 'shipThenShip' | 'quick' | 'history' | 'partial' | 'byOrder' | 'delete' | null

const ORDER_COLS = 'id, number, status, order_type, order_date, ship_date, created_at, updated_at, created_by, updated_by, client_id, agent_id, expeditor_id, warehouse_id, price_type_id, note, note_id, extra_status_id, total, paid_amount, source_order_id, cancel_reason, delivered_at, client:dist_clients(name, phone, legal_name, address)'

export function OrderCard({ orderId }: { orderId: string }) {
  const { t } = useLanguage()
  const d = useOrdersDict()
  const err = useDistError()
  const unitLabel = useUnitLabel()
  const { formatPrice } = useCurrency()
  const { isAdmin } = useDistRole()
  const router = useRouter()
  const [order, setOrder] = useState<CardOrder | null>(null)
  const [items, setItems] = useState<CardItem[]>([])
  const [source, setSource] = useState<{ id: string; number: number } | null>(null)
  const [staff, setStaff] = useState<DistStaff[]>([])
  const [priceTypes, setPriceTypes] = useState<DistPriceType[]>([])
  const [warehouses, setWarehouses] = useState<Map<string, string>>(new Map())
  const [notes, setNotes] = useState<DistRef[]>([])
  const [extras, setExtras] = useState<DistRef[]>([])
  const [loading, setLoading] = useState(true)
  const [deleting, setDeleting] = useState(false)
  const [tab, setTab] = useState('__all')
  const [dlg, setDlg] = useState<Dlg>(null)
  const [cashIn, setCashIn] = useState<CashInOrder[] | null>(null)
  const noGroup = d.noGroup

  const load = useCallback(async () => {
    const s = createClient()
    const [{ data: o }, { data: it }, groups] = await Promise.all([
      db(s).from('dist_orders').select(ORDER_COLS).eq('id', orderId).maybeSingle(),
      db(s).from('dist_order_items').select(`id, product_id, qty, ordered_qty, return_qty, price, cost, base_price, discount_pct, is_bonus, ${PRODUCT_EMBED}`).eq('order_id', orderId),
      fetchGroups(s),
    ])
    const gName = new Map(groups.map(g => [g.id, g.name]))
    type Row = {
      id: string; product_id: string; qty: number; ordered_qty: number; return_qty: number; price: number; cost: number
      base_price: number | null; discount_pct: number | null; is_bonus: boolean | null; product: LineProduct | null
    }
    setItems(((it ?? []) as Row[]).map(r => ({
      id: r.id, label: r.product?.name ?? '—', code: r.product?.code ?? '', unit: r.product?.unit ?? '', weight: Number(r.product?.weight_kg ?? 0),
      category: gName.get(r.product?.group_id ?? '') ?? noGroup,
      ordered: Number(r.ordered_qty ?? r.qty), qty: Number(r.qty), ret: Number(r.return_qty), price: Number(r.price), cost: Number(r.cost),
      base: Number(r.base_price ?? r.price), discount: Number(r.discount_pct ?? 0), bonus: !!r.is_bonus,
    })).sort((a, b) => a.label.localeCompare(b.label) || Number(a.bonus) - Number(b.bonus)))
    const srcId = (o as CardOrder | null)?.source_order_id
    if (srcId) {
      const { data: so } = await db(s).from('dist_orders').select('id, number').eq('id', srcId).maybeSingle()
      setSource((so ?? null) as { id: string; number: number } | null)
    } else setSource(null)
    setOrder((o ?? null) as CardOrder | null)
    setLoading(false)
  }, [orderId, noGroup])

  useEffect(() => { void load() }, [load])
  useEffect(() => {
    const s = createClient()
    void Promise.all([fetchStaff(s), fetchPriceTypes(s), fetchWarehouses(s), fetchRefs(s, 'dist_order_notes'), fetchRefs(s, 'dist_extra_statuses')])
      .then(([st, pt, wh, nt, ex]) => {
        setStaff(st); setPriceTypes(pt); setNotes(nt); setExtras(ex)
        setWarehouses(new Map(wh.map(w => [w.id, w.name])))
      })
  }, [])

  const actions = useOrderActions(() => { void load() })
  const nameOf = useMemo(() => new Map(staff.map(s => [s.userId, s.fullName])), [staff])
  const expeditors = useMemo(() => staff.filter(s => s.isExpeditor && s.status === 'active'), [staff])

  const status = order?.status ?? 'new'
  const delivered = (i: CardItem) => deliveredOf(status, i.qty, i.ret)
  const backQty = (i: CardItem) => (status === 'returned' ? i.qty : Math.max(i.ret, 0))
  const extraQty = (i: CardItem) => Math.max(-i.ret, 0)
  const posted = status === 'shipped' || status === 'delivered'
  const summary: SummaryRow[] = useMemo(() => {
    const m = new Map<string, SummaryRow>()
    for (const i of items) {
      const q = deliveredOf(status, i.qty, i.ret)
      const row = m.get(i.category) ?? { name: i.category, qty: 0, sum: 0 }
      row.qty += q; row.sum += q * i.price
      m.set(i.category, row)
    }
    return [...m.values()].sort((a, b) => a.name.localeCompare(b.name))
  }, [items, status])

  if (loading) return <div className="flex h-60 items-center justify-center"><Loader2 className="h-6 w-6 animate-spin text-primary" /></div>
  if (!order) return <div className="py-16 text-center text-sm text-gray-500 dark:text-gray-400">{t('dist.sd.card.notFound')}</div>

  const isNew = order.status === 'new'
  const open = isNew || order.status === 'shipped'
  const isSale = order.order_type === 'sale'
  const canPartial = isSale && (order.status === 'shipped' || (order.status === 'delivered' && isAdmin))
  const canDelete = isAdmin && (order.status === 'new' || order.status === 'cancelled')
  const remaining = remainingOf(order)
  const editHref = `/distributsiya/buyurtmalar/${order.id}/tahrir`
  const ic = 'h-5 w-5 text-gray-600 dark:text-gray-300'
  const cashInOrders: CashInOrder[] = payable(order) && remaining > 0
    ? [{ id: order.id, number: order.number, clientId: order.client_id, clientName: order.client?.name ?? '', remaining, expeditorId: order.expeditor_id }] : []

  function changeStatus(next: DistOrderStatus) {
    if (!order) return
    if (next === 'shipped' && !order.ship_date) setDlg('shipThenShip')
    else void actions.runStatus([order.id], next)
  }
  async function remove() {
    if (!order) return
    setDeleting(true)
    const { error } = await db(createClient()).rpc('dist_delete_order', { p_id: order.id })
    setDeleting(false)
    if (error) { toast.error(err(error)); return }
    toast.success(d.deleted)
    router.push('/distributsiya/buyurtmalar')
  }
  const statusItems: MenuEntry[] = (() => {
    const list: MenuEntry[] = STATUS_NEXT[order.status].filter(s => !(order.status === 'delivered' && s === 'new' && !isAdmin)).map(s => {
      const Icon = STATUS_ICON[s]
      return { key: s, label: t(STATUS_LABEL[s]), icon: <Icon className="h-5 w-5" />, className: STATUS_TEXT[s], onClick: () => changeStatus(s) }
    })
    const extra: MenuEntry[] = []
    if (isNew) extra.push({ key: 'ship_date', label: t('dist.sd.menu.setShipDate'), icon: <CalendarRange className={ic} />, onClick: () => setDlg('shipDate') })
    if (isSale && isNew) extra.push({ key: 'quick', label: t('dist.sd.row.quickEdit'), icon: <Pencil className={ic} />, onClick: () => setDlg('quick') })
    if (isNew) extra.push({ key: 'edit', label: t('dist.sd.row.edit'), icon: <Pencil className={ic} />, onClick: () => router.push(editHref) })
    const red = 'text-red-600 dark:text-red-400'
    if (canPartial) extra.push({ key: 'partial', label: t('dist.sd.ret.partial'), icon: <CornerDownLeft className="h-5 w-5 text-red-600" />, className: red, onClick: () => setDlg('partial') })
    if (isSale && order.status === 'delivered') {
      extra.push({ key: 'byOrder', label: t('dist.sd.ret.byOrder'), icon: <CornerDownLeft className="h-5 w-5 text-red-600" />, className: red, onClick: () => setDlg('byOrder') })
    }
    if (cashInOrders.length > 0) extra.push({ key: 'cashIn', label: d.cashIn, icon: <Banknote className={ic} />, onClick: () => setCashIn(cashInOrders) })
    if (extra.length > 0) extra[0] = { ...extra[0], separatorBefore: true }
    return [...list, ...extra, { key: 'history', label: t('dist.sd.row.history'), icon: <History className={ic} />, separatorBefore: true, onClick: () => setDlg('history') }]
  })()

  const linkBtn = 'text-gray-900 dark:text-gray-100 underline underline-offset-2 hover:text-primary'
  const info: [string, ReactNode, string, ReactNode][] = [
    [t('dist.sd.card.createdBy'), nameOf.get(order.created_by ?? '') ?? '—', t('dist.sd.card.createdAt'), dateTimeOf(order.created_at)],
    [t('dist.sd.card.updatedBy'), nameOf.get(order.updated_by ?? order.created_by ?? '') ?? '—', t('dist.sd.card.updatedAt'), dateTimeOf(order.updated_at)],
    [t('dist.sd.card.orderDate'), dmy(order.order_date), t('dist.sd.card.shipDate'),
      isNew ? <button type="button" onClick={() => setDlg('shipDate')} className={linkBtn}>{order.ship_date ? dmy(order.ship_date) : t('dist.sd.card.set')}</button> : (order.ship_date ? dmy(order.ship_date) : '—')],
    [t('dist.sd.card.type'), <span key="type" className={TYPE_TEXT[order.order_type]}>{t(TYPE_LABEL[order.order_type])}</span>, t('dist.sd.card.warehouse'), warehouses.get(order.warehouse_id) ?? '—'],
    [t('dist.sd.card.priceType'), priceTypeName(priceTypes, order.price_type_id, d.defaultPrice), t('dist.sd.card.agent'), nameOf.get(order.agent_id ?? '') ?? '—'],
    [t('dist.sd.card.status'), <StatusChip key="status" status={order.status} label={t(STATUS_LABEL[order.status])} items={statusItems} />, t('dist.sd.card.expeditor'),
      open ? <button type="button" onClick={() => setDlg('expeditor')} className={linkBtn}>{nameOf.get(order.expeditor_id ?? '') ?? t('dist.sd.card.attach')}</button> : (nameOf.get(order.expeditor_id ?? '') ?? '—')],
    [t('dist.sd.card.comment'), order.note || '—', t('dist.sd.card.note'), notes.find(n => n.id === order.note_id)?.name ?? '—'],
  ]
  if (isSale) info.push([d.paid, formatPrice(Number(order.paid_amount)), d.remaining, payable(order) ? <span className={remaining > 0 ? 'text-red-600 dark:text-red-400' : ''}>{formatPrice(remaining)}</span> : '—'])
  if (order.extra_status_id || order.cancel_reason) info.push([d.histExtraStatus, extras.find(x => x.id === order.extra_status_id)?.name ?? '—', d.cancelReason, order.cancel_reason ?? '—'])
  if (source) info.push([t('dist.sd.card.source'), <Link key="src" href={`/distributsiya/buyurtmalar/${source.id}`} className={tableLinkCls}>№{source.number}</Link>, '', ''])
  const categories = [...new Set(items.map(i => i.category))].sort((a, b) => a.localeCompare(b))
  const shown = tab === '__all' ? items : items.filter(i => i.category === tab)
  const showBack = order.status === 'returned' || items.some(i => backQty(i) > 0)
  const showExtra = items.some(i => extraQty(i) > 0)
  const showOrdered = items.some(i => i.ordered !== i.qty)
  const showCost = isAdmin && posted && items.some(i => i.cost > 0)
  const sumOf = (get: (i: CardItem) => number) => shown.reduce((a, i) => a + get(i), 0)
  const weight = sumOf(i => delivered(i) * i.weight)
  // Discount / bonus of the whole order (not only the shown group).
  const discountSum = items.reduce((a, i) => a + (i.bonus ? 0 : delivered(i) * Math.max(i.base - i.price, 0)), 0)
  const bonusSum = items.reduce((a, i) => a + (i.bonus ? delivered(i) * i.base : 0), 0)
  const showDisc = items.some(i => i.bonus || i.discount > 0 || Math.abs(i.base - i.price) > 0.004)
  const cell = 'border border-gray-200 dark:border-gray-700 px-3 py-2'
  const num = cn(cell, 'whitespace-nowrap text-right tabular-nums')
  const outlineBtn = 'inline-flex h-9 items-center gap-2 rounded border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 text-sm font-medium text-gray-800 dark:text-gray-200 transition-colors hover:bg-gray-50 dark:hover:bg-gray-800'
  const pill = (on: boolean) => cn('rounded-full border px-3 py-1 text-xs font-medium transition-colors',
    on ? 'border-primary/30 bg-primary/10 text-primary' : 'border-gray-400 dark:border-gray-600 text-gray-800 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-800')

  return (
    <div className="space-y-5 rounded-xl border border-gray-100 dark:border-gray-800 bg-white dark:bg-gray-900 p-5">
      <div className="flex flex-wrap items-center gap-3 border-b border-gray-200 dark:border-gray-700 pb-3">
        <Link href="/distributsiya/buyurtmalar" aria-label={t('common.back')} className="flex h-9 w-9 items-center justify-center rounded border border-gray-300 dark:border-gray-700 text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800">
          <ArrowLeft className="h-4 w-4" />
        </Link>
        <h1 className="text-xl font-bold text-gray-900 dark:text-gray-100">{t('dist.sd.card.title')} <span className="text-gray-500 dark:text-gray-400">#{order.number}</span></h1>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          {cashInOrders.length > 0 && <button type="button" onClick={() => setCashIn(cashInOrders)} className={outlineBtn}><Banknote className="h-4 w-4" />{d.cashIn}</button>}
          {isSale && <Link href={`/distributsiya/buyurtmalar/yangi?copy=${order.id}`} className={outlineBtn}><Copy className="h-4 w-4" />{t('dist.sd.card.copy')}</Link>}
          {isNew
            ? <Link href={editHref} className={outlineBtn}><Pencil className="h-4 w-4" />{t('dist.sd.card.edit')}</Link>
            : <span title={d.newOnly} className={cn(outlineBtn, 'cursor-not-allowed opacity-50')}><Pencil className="h-4 w-4" />{t('dist.sd.card.edit')}</span>}
          {canDelete && (
            <button type="button" onClick={() => setDlg('delete')} className={cn(outlineBtn, 'text-red-600 dark:text-red-400')}><Trash2 className="h-4 w-4" />{d.delete}</button>
          )}
          <button type="button" onClick={() => setDlg('history')} aria-label={t('dist.sd.row.history')} title={t('dist.sd.row.history')} className={cn(outlineBtn, 'w-9 justify-center px-0')}><History className="h-4 w-4" /></button>
        </div>
      </div>

      <div className="flex items-start gap-3">
        <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded bg-gray-100 dark:bg-gray-800"><Building2 className="h-6 w-6 text-gray-500 dark:text-gray-400" /></div>
        <div className="min-w-0">
          <Link href={clientHref(order.client_id)} className={cn(tableLinkCls, 'break-words')}>{order.client?.name ?? '—'}</Link>
          {order.client?.legal_name && <p className="text-gray-500 dark:text-gray-400">{order.client.legal_name}</p>}
          <p className="text-gray-500 dark:text-gray-400">{t('dist.sd.form.phone')}: {order.client?.phone || t('dist.sd.form.none')}</p>
          {order.client?.address && <p className="text-gray-500 dark:text-gray-400">{order.client.address}</p>}
        </div>
      </div>

      <div className="grid gap-6 lg:grid-cols-12">
        <div className="overflow-x-auto lg:col-span-6">
          <table className="w-full border-collapse text-sm text-gray-800 dark:text-gray-200">
            <tbody>
              {info.map(([l1, v1, l2, v2], i) => (
                <tr key={i}>
                  <th className={cn(cell, 'w-[130px] text-left font-bold text-gray-900 dark:text-gray-100')}>{l1}</th>
                  <td className={cell}>{v1}</td>
                  <th className={cn(cell, 'w-[140px] text-left font-bold text-gray-900 dark:text-gray-100')}>{l2}</th>
                  <td className={cell}>{v2}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="lg:col-span-5 lg:col-start-8">
          <SummaryTable rows={summary} formatQty={formatQty} formatMoney={formatPrice}
            labels={{ category: d.group, qty: t('dist.sd.form.summaryQty'), sum: t('dist.sd.form.sum'), total: t('dist.sd.form.total') }} />
          {weight > 0 && <p className="mt-2 text-right text-sm text-gray-500 dark:text-gray-400">{d.totalWeight.replace('{n}', formatQty(weight))}</p>}
          {discountSum > 0.004 && <p className="mt-1 text-right text-sm text-gray-500 dark:text-gray-400">{d.discount}: <b className="text-gray-700 dark:text-gray-300">{formatPrice(discountSum)}</b></p>}
          {bonusSum > 0.004 && <p className="mt-1 text-right text-sm text-gray-500 dark:text-gray-400">{d.bonusValue}: <b className="text-gray-700 dark:text-gray-300">{formatPrice(bonusSum)}</b></p>}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <button type="button" onClick={() => setTab('__all')} className={pill(tab === '__all')}>{t('dist.sd.card.allProducts')}</button>
        {categories.map(c => <button key={c} type="button" onClick={() => setTab(c)} className={pill(tab === c)}>{c}</button>)}
      </div>

      <div className="overflow-x-auto">
        <table className="w-full border-collapse text-sm text-gray-800 dark:text-gray-200">
          <thead>
            <tr className="bg-gray-50 dark:bg-gray-800/60 font-bold text-gray-900 dark:text-gray-100">
              <th className={cn(cell, 'w-12 text-center')}>#</th>
              <th className={cell}>{t('dist.sd.form.product')}</th>
              <th className={cell}>{d.unit}</th>
              {showOrdered && <th className={cell}>{d.ordered}</th>}
              <th className={cell}>{isNew ? t('dist.sd.form.qty') : d.loaded}</th>
              {showBack && <th className={cell}>{d.returnQty}</th>}
              {showExtra && <th className={cell}>{t('dist.sd.card.extra')}</th>}
              {!isNew && <th className={cell}>{d.delivered}</th>}
              {showDisc && <th className={cell}>{d.basePrice}</th>}
              {showDisc && <th className={cell}>{d.discountPct}</th>}
              <th className={cell}>{showDisc ? d.netPrice : t('dist.sd.form.price')}</th>
              <th className={cell}>{t('dist.sd.form.sum')}</th>
              {showCost && <th className={cell}>{d.cost}</th>}
              {showCost && <th className={cell}>{d.profit}</th>}
            </tr>
          </thead>
          <tbody>
            {shown.map((i, n) => (
              <tr key={i.id} className="hover:bg-[#F2F2F2] dark:hover:bg-gray-800">
                <td className={cn(cell, 'text-center')}>{n + 1}</td>
                <td className={cell}>{i.label}{i.code && <span className="ml-2 text-xs text-gray-500 dark:text-gray-400">{i.code}</span>}{i.bonus && <BonusPill label={d.bonus} className="ml-2 align-middle" />}</td>
                <td className={cell}>{unitLabel(i.unit)}</td>
                {showOrdered && <td className={num}>{formatQty(i.ordered)}</td>}
                <td className={num}>{formatQty(i.qty)}</td>
                {showBack && <td className={cn(num, backQty(i) > 0 && 'text-red-600 dark:text-red-400')}>{formatQty(backQty(i))}</td>}
                {showExtra && <td className={cn(num, extraQty(i) > 0 && 'text-emerald-600 dark:text-emerald-400')}>{formatQty(extraQty(i))}</td>}
                {!isNew && <td className={num}>{formatQty(delivered(i))}</td>}
                {showDisc && <td className={num}>{formatPrice(i.base)}</td>}
                {showDisc && <td className={num}>{i.discount > 0 ? `${formatQty(i.discount)}%` : ''}</td>}
                <td className={num}>{formatPrice(i.price)}</td>
                <td className={num}>{formatPrice(delivered(i) * i.price)}</td>
                {showCost && <td className={num}>{formatPrice(delivered(i) * i.cost)}</td>}
                {showCost && <td className={num}>{formatPrice(delivered(i) * (i.price - i.cost))}</td>}
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr className="bg-gray-50 dark:bg-gray-800/60 font-bold text-gray-900 dark:text-gray-100">
              <td className={cell} colSpan={3}>{t('dist.sd.form.total')}</td>
              {showOrdered && <td className={num}>{formatQty(sumOf(i => i.ordered))}</td>}
              <td className={num}>{formatQty(sumOf(i => i.qty))}</td>
              {showBack && <td className={num}>{formatQty(sumOf(backQty))}</td>}
              {showExtra && <td className={num}>{formatQty(sumOf(extraQty))}</td>}
              {!isNew && <td className={num}>{formatQty(sumOf(delivered))}</td>}
              {showDisc && <td className={cell} />}
              {showDisc && <td className={cell} />}
              <td className={cell} />
              <td className={num}>{formatPrice(sumOf(i => delivered(i) * i.price))}</td>
              {showCost && <td className={num}>{formatPrice(sumOf(i => delivered(i) * i.cost))}</td>}
              {showCost && <td className={num}>{formatPrice(sumOf(i => delivered(i) * (i.price - i.cost)))}</td>}
            </tr>
          </tfoot>
        </table>
      </div>

      {actions.busy && <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/20"><Loader2 className="h-12 w-12 animate-spin text-primary" /></div>}
      <ExpeditorDialog open={dlg === 'expeditor'} expeditors={expeditors} current={order.expeditor_id} busy={actions.busy} onClose={() => setDlg(null)}
        onSave={(expeditorId, saveForClient) => { void actions.runGroup([order.id], 'expeditor', { expeditor_id: expeditorId, write_client: saveForClient }, t('dist.sd.msg.done')).then(() => setDlg(null)) }} />
      <ShipDateDialog open={dlg === 'shipDate' || dlg === 'shipThenShip'} min={order.order_date} current={order.ship_date} busy={actions.busy} onClose={() => setDlg(null)}
        onSave={date => {
          const run = dlg === 'shipThenShip'
            ? actions.runStatus([order.id], 'shipped', { ship_date: date })
            : actions.runGroup([order.id], 'ship_date', { ship_date: date }, t('dist.sd.msg.shipDateSet'))
          void run.then(() => setDlg(null))
        }} />
      <QuickEditDialog order={dlg === 'quick' ? order : null} onClose={() => setDlg(null)} onSaved={() => { toast.success(t('dist.sd.msg.done')); void load() }} />
      <HistorySheet order={dlg === 'history' ? order : null} staff={staff} onClose={() => setDlg(null)} />
      <PartialReturnDialog order={dlg === 'partial' ? order : null} onClose={() => setDlg(null)} onSaved={() => { toast.success(t('dist.sd.msg.done')); void load() }} />
      <ReturnByOrderDialog order={dlg === 'byOrder' ? order : null} onClose={() => setDlg(null)}
        onCreated={(id, number) => { setDlg(null); toast.success(`${t('dist.sd.ret.created')} №${number}`); router.push(`/distributsiya/buyurtmalar/${id}`) }} />
      <CashInDialog orders={cashIn} onClose={() => setCashIn(null)} onDone={() => { void load() }} />
      <ConfirmDialog open={dlg === 'delete'} title={d.deleteTitle} text={d.deleteText.replace('{n}', String(order.number))} confirmLabel={d.delete} busy={deleting}
        onClose={() => setDlg(null)} onConfirm={() => { void remove() }} />
      <ErrorsDialog title={actions.errors.title} items={actions.errors.items} onClose={actions.clearErrors} />
    </div>
  )
}
