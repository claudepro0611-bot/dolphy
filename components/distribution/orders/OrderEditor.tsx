'use client'

// New / edit / copy of a Distributsiya order, after the Sales Doctor
// "Новый заказ" form: client card with balance, order and ship dates,
// agent, price type, warehouse, the group summary, the items table with
// "Добавить из списка", inline product search and table settings, comment
// and note, "Сохранить и создать новый" / "Сохранить".
// Standalone schema: dist_clients, dist_products, dist_price_types / dist_prices,
// dist_warehouses + dist_avail. Saved through dist_save_order (editable while "new").

import { useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { ArrowLeft, Building2, ChevronDown, CircleX, Gift, ListPlus, Loader2, Minus, Plus, Search, Settings2, SquarePen, Wallet } from 'lucide-react'
import { toast } from '@/lib/toast'
import { cn } from '@/lib/utils'
import { createClient } from '@/lib/supabase/client'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import type { TranslationKey } from '@/lib/i18n/translations'
import { useCurrency } from '@/lib/currency/CurrencyContext'
import { useDistError } from '@/lib/dist/i18n'
import { formatQty } from '@/lib/qty'
import { SearchSelect } from '@/components/ui/SearchSelect'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { useDistRole } from '@/components/distribution/kit'
import {
  db, fetchAvail, fetchBalances, fetchClients, fetchGroups, fetchPriceTypes, fetchPrices, fetchProducts, fetchRefs, fetchStaff, fetchWarehouses,
  priceFor, tashkentToday,
  type DistAvail, type DistClient, type DistGroup, type DistOrderStatus, type DistOrderType, type DistPriceType, type DistProduct,
  type DistRef, type DistStaff, type DistWarehouse,
} from '@/lib/distribution'
import { AddProductsDialog, type PickProduct } from './AddProductsDialog'
import { dmy, lineKey, netPrice, shortageLines } from './data'
import { BonusPill, Field, SummaryTable, brandBtnCls, fieldCls, useStored, valueBoxCls, type SummaryRow } from './parts'
import { useOrdersDict, useUnitLabel } from './strings'
import { DateInput } from '@/components/ui/date-input'

export interface OrderEditorProps {
  mode: 'new' | 'edit'
  orderId?: string
  clientId?: string
  agentId?: string
  copyId?: string
  orderType?: DistOrderType
}

/** price = list (base) price; the net unit price is price less the discount (a bonus line is free). */
interface Line { key: string; productId: string; qty: string; price: number | null; discount: string; bonus: boolean }
interface Source {
  number: number; status: DistOrderStatus; order_type: DistOrderType; order_date: string; ship_date: string | null
  client_id: string; agent_id: string | null; warehouse_id: string; price_type_id: string | null; note: string | null; note_id: string | null
}
type ColKey = 'group' | 'code' | 'barcode' | 'weight'
const COL_LABEL: Record<Exclude<ColKey, 'weight'>, TranslationKey> = {
  group: 'dist.sd.form.showCategory', code: 'dist.sd.form.showCode', barcode: 'dist.sd.form.showBarcode',
}

function Toggle({ on }: { on: boolean }) {
  return (
    <span className={cn('relative h-5 w-9 shrink-0 rounded-full transition-colors', on ? 'bg-primary' : 'bg-gray-300 dark:bg-gray-600')}>
      <span className={cn('absolute top-0.5 h-4 w-4 rounded-full bg-white shadow transition-[left]', on ? 'left-[18px]' : 'left-0.5')} />
    </span>
  )
}

/** The user's own van warehouse, else the first active main one. */
function defaultWarehouse(list: DistWarehouse[], userId: string | null): string {
  const live = list.filter(w => w.isActive)
  return (live.find(w => w.kind === 'van' && w.staffId === userId) ?? live.find(w => w.kind === 'main') ?? live[0])?.id ?? ''
}

export function OrderEditor({ mode, orderId, clientId: clientProp, agentId: agentProp, copyId, orderType: typeProp }: OrderEditorProps) {
  const { t } = useLanguage()
  const d = useOrdersDict()
  const err = useDistError()
  const unitLabel = useUnitLabel()
  const { formatPrice } = useCurrency()
  const router = useRouter()
  const { userId, isAdmin } = useDistRole()

  const [loading, setLoading] = useState(true)
  const [notFound, setNotFound] = useState(false)
  const [clients, setClients] = useState<DistClient[]>([])
  const [balances, setBalances] = useState<Map<string, number>>(new Map())
  const [staff, setStaff] = useState<DistStaff[]>([])
  const [priceTypes, setPriceTypes] = useState<DistPriceType[]>([])
  const [prices, setPrices] = useState<Map<string, Map<string, number>>>(new Map())
  const [warehouses, setWarehouses] = useState<DistWarehouse[]>([])
  const [notes, setNotes] = useState<DistRef[]>([])
  const [products, setProducts] = useState<DistProduct[]>([])
  const [groups, setGroups] = useState<DistGroup[]>([])
  const [avail, setAvail] = useState<Map<string, DistAvail>>(new Map())
  // Quantity the edited (new) order already reserves per product (sold + bonus lines).
  const [origQty, setOrigQty] = useState<Map<string, number>>(new Map())
  const [availLoading, setAvailLoading] = useState(false)

  const [source, setSource] = useState<Source | null>(null)
  const [clientId, setClientId] = useState('')
  const [agentId, setAgentId] = useState('')
  const [priceTypeId, setPriceTypeId] = useState('')
  const [warehouseId, setWarehouseId] = useState('')
  const [orderDate, setOrderDate] = useState(tashkentToday())
  const [shipDate, setShipDate] = useState('')
  const [comment, setComment] = useState('')
  const [noteId, setNoteId] = useState('')
  const [orderType, setOrderType] = useState<DistOrderType>(typeProp ?? 'sale')
  const [lines, setLines] = useState<Line[]>([])
  const [tableSearch, setTableSearch] = useState('')
  const [addOpen, setAddOpen] = useState(false)
  const [clientOpen, setClientOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [errorLines, setErrorLines] = useState<string[]>([])
  const [cols, setCols] = useStored<Record<ColKey, boolean>>('dolphy-dist-order-form-cols2', { group: false, code: true, barcode: false, weight: false })

  // Reference data + the order being edited / copied.
  useEffect(() => {
    let alive = true
    void (async () => {
      const s = createClient()
      const [cs, bal, st, pts, pr, whs, nt, pds, grs] = await Promise.all([
        fetchClients(s), fetchBalances(s), fetchStaff(s), fetchPriceTypes(s), fetchPrices(s), fetchWarehouses(s),
        fetchRefs(s, 'dist_order_notes'), fetchProducts(s), fetchGroups(s),
      ])
      if (!alive) return
      setClients(cs); setBalances(bal); setStaff(st); setPriceTypes(pts); setPrices(pr); setWarehouses(whs); setNotes(nt); setProducts(pds); setGroups(grs)

      const srcId = mode === 'edit' ? orderId : copyId
      let src: Source | null = null
      let items: { product_id: string; qty: number; price: number; base: number; discount: number; bonus: boolean }[] = []
      if (srcId) {
        const [{ data: o }, { data: it }] = await Promise.all([
          db(s).from('dist_orders').select('number, status, order_type, order_date, ship_date, client_id, agent_id, warehouse_id, price_type_id, note, note_id').eq('id', srcId).maybeSingle(),
          db(s).from('dist_order_items').select('product_id, qty, return_qty, price, base_price, discount_pct, is_bonus').eq('order_id', srcId),
        ])
        if (!alive) return
        if (!o) { setNotFound(true); setLoading(false); return }
        src = o as Source
        // A copy takes what was delivered; an edited (new) order its own lines.
        type ItemRow = { product_id: string; qty: number; return_qty: number; price: number; base_price: number | null; discount_pct: number | null; is_bonus: boolean | null }
        items = ((it ?? []) as ItemRow[])
          .map(i => ({
            product_id: i.product_id, qty: mode === 'edit' ? Number(i.qty) : Number(i.qty) - Number(i.return_qty), price: Number(i.price),
            base: Number(i.base_price ?? i.price), discount: Number(i.discount_pct ?? 0), bonus: !!i.is_bonus,
          }))
          .filter(i => i.qty > 0)
          // Only admins may give a discount or a bonus: a copy by anyone else leaves the bonus lines out.
          .filter(i => mode === 'edit' || isAdmin || !i.bonus)
      }
      const client = cs.find(c => c.id === (src?.client_id ?? clientProp ?? '')) ?? null
      if (!client || (mode === 'new' && !client.isActive)) { setNotFound(true); setLoading(false); return }
      const agents = st.filter(x => x.isAgent)
      let agent = src?.agent_id ?? ''
      if (mode === 'new') {
        if (agentProp && agents.some(a => a.userId === agentProp)) agent = agentProp
        else if (src?.agent_id) agent = src.agent_id
        else if (client.agentId) agent = client.agentId
        else if (userId && agents.some(a => a.userId === userId)) agent = userId
      }
      const pt = src ? (src.price_type_id ?? '') : (client.priceTypeId ?? '')
      const srcWh = src && whs.some(w => w.id === src.warehouse_id && w.isActive) ? src.warehouse_id : ''
      setSource(mode === 'edit' ? src : null)
      setClientId(client.id); setAgentId(agent); setPriceTypeId(pt)
      setWarehouseId(srcWh || defaultWarehouse(whs, userId))
      if (mode === 'edit' && src) { setOrderDate(src.order_date); setShipDate(src.ship_date ?? '') }
      setComment(src?.note ?? ''); setNoteId(src?.note_id ?? '')
      setOrderType(src?.order_type ?? typeProp ?? 'sale')
      // A copy gets today's prices of its price type; an edited order keeps its own (admins may have changed them).
      // Discounts and bonus lines are kept (an admin's copy too); a non-admin's copy starts without discounts.
      const keepDisc = mode === 'edit' || isAdmin
      setLines(items.map(i => ({
        key: lineKey(i.product_id, i.bonus), productId: i.product_id, qty: String(i.qty),
        price: mode === 'edit' && isAdmin ? i.base : priceFor(pr, pts, pt || null, i.product_id) ?? (mode === 'edit' ? i.base : null),
        discount: keepDisc && !i.bonus && i.discount > 0 ? String(i.discount) : '', bonus: i.bonus,
      })))
      const orig = new Map<string, number>()
      if (mode === 'edit') for (const i of items) orig.set(i.product_id, (orig.get(i.product_id) ?? 0) + i.qty)
      setOrigQty(orig)
      setLoading(false)
    })()
    return () => { alive = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- userId / isAdmin only seed the defaults once
  }, [mode, orderId, copyId, clientProp, agentProp, typeProp])

  // Free stock of the chosen warehouse (stock minus NEW sale orders).
  useEffect(() => {
    if (!warehouseId) { setAvail(new Map()); setAvailLoading(false); return }
    let alive = true
    setAvailLoading(true)
    void fetchAvail(createClient(), warehouseId).then(m => { if (alive) { setAvail(m); setAvailLoading(false) } })
    return () => { alive = false }
  }, [warehouseId])

  const productById = useMemo(() => new Map(products.map(p => [p.id, p])), [products])
  const groupName = useMemo(() => new Map(groups.map(g => [g.id, g.name])), [groups])
  const client = clients.find(c => c.id === clientId) ?? null
  const balance = client ? -(balances.get(client.id) ?? 0) : 0
  const agents = staff.filter(s => s.isAgent && (s.status === 'active' || s.userId === agentId))
  const saleTypes = priceTypes.filter(p => p.kind === 'sale' && (p.isActive || p.id === priceTypeId))
  const defaultType = priceTypes.find(p => p.kind === 'sale' && p.isDefault)
  const activeWarehouses = warehouses.filter(w => w.isActive || w.id === warehouseId)
  const editable = mode === 'new' || source?.status === 'new'
  // An edited NEW sale order already reserves its own lines in its warehouse.
  const holdsStock = mode === 'edit' && source?.status === 'new' && source.order_type === 'sale' && source.warehouse_id === warehouseId
  const checksStock = orderType === 'sale' && editable
  const qtyOf = (l: Line) => Number(l.qty) || 0
  const discOf = (l: Line) => (l.bonus ? 100 : Number(l.discount) || 0)
  const netOf = (l: Line) => netPrice(l.price ?? 0, discOf(l), l.bonus)
  const amountOf = (l: Line) => Math.round(qtyOf(l) * netOf(l) * 100) / 100
  const badDisc = (l: Line) => !l.bonus && l.discount !== '' && !(Number(l.discount) >= 0 && Number(l.discount) <= 100)
  const priceOf = (productId: string, pt = priceTypeId) => priceFor(prices, priceTypes, pt || null, productId)
  const availableOf = (productId: string) => (avail.get(productId)?.available ?? 0) + (holdsStock ? origQty.get(productId) ?? 0 : 0)
  // The sold and the bonus line of one product draw on the same stock.
  const needOf = (productId: string) => lines.reduce((a, x) => a + (x.productId === productId ? qtyOf(x) : 0), 0)
  const over = (l: Line) => checksStock && needOf(l.productId) > availableOf(l.productId)
  const active = lines.filter(l => qtyOf(l) > 0)
  const totalQty = active.reduce((a, l) => a + qtyOf(l), 0)
  const total = active.reduce((a, l) => a + amountOf(l), 0)
  const discountTotal = active.reduce((a, l) => a + (l.bonus ? 0 : qtyOf(l) * (l.price ?? 0) - amountOf(l)), 0)
  const bonusTotal = active.reduce((a, l) => a + (l.bonus ? qtyOf(l) * (l.price ?? 0) : 0), 0)
  const hasDiscBonus = lines.some(l => l.bonus || discOf(l) > 0)
  const showDisc = isAdmin || hasDiscBonus
  const totalWeight = active.reduce((a, l) => a + qtyOf(l) * (productById.get(l.productId)?.weightKg ?? 0), 0)
  const groupOf = (productId: string) => groupName.get(productById.get(productId)?.groupId ?? '') ?? d.noGroup
  const summary: SummaryRow[] = useMemo(() => {
    const m = new Map<string, SummaryRow>()
    for (const l of lines) {
      const q = Number(l.qty) || 0
      if (q <= 0) continue
      const name = groupName.get(productById.get(l.productId)?.groupId ?? '') ?? d.noGroup
      const row = m.get(name) ?? { name, qty: 0, sum: 0 }
      row.qty += q; row.sum += Math.round(q * netPrice(l.price ?? 0, l.bonus ? 100 : Number(l.discount) || 0, l.bonus) * 100) / 100
      m.set(name, row)
    }
    return [...m.values()].sort((a, b) => a.name.localeCompare(b.name))
  }, [lines, productById, groupName, d.noGroup])
  const disabledReason = !editable ? d.newOnly
    : !warehouseId ? t('dist.sd.form.needWarehouse')
    : active.length === 0 ? t('dist.sd.form.needItems')
    : availLoading ? t('common.loading')
    : active.some(over) ? t('dist.sd.form.overStock')
    : !isAdmin && hasDiscBonus ? d.adminOnlyDiscount
    : active.some(badDisc) ? `${d.discountPct}: 0-100`
    : !isAdmin && active.some(l => l.price === null) ? t('dist.sd.form.noPrice')
    : shipDate && shipDate < orderDate ? t('dist.sd.err.shipDateBeforeOrder')
    : ''

  const pickable: PickProduct[] = useMemo(() => products.filter(p => p.isActive).map(p => ({
    id: p.id, label: p.name, groupId: p.groupId ?? '__none', group: groupName.get(p.groupId ?? '') ?? d.noGroup,
    code: p.code, barcode: p.barcode, unit: p.unit, packQty: p.packQty,
    available: avail.get(p.id)?.available ?? 0, price: priceFor(prices, priceTypes, priceTypeId || null, p.id),
  })), [products, groupName, d.noGroup, avail, prices, priceTypes, priceTypeId])

  function addProducts(add: { id: string; qty: number }[]) {
    setLines(prev => {
      const next = [...prev]
      for (const a of add) {
        const i = next.findIndex(l => l.productId === a.id && !l.bonus)
        if (i >= 0) next[i] = { ...next[i], qty: String(Math.round((qtyOf(next[i]) + a.qty) * 1000) / 1000) }
        else next.push({ key: lineKey(a.id, false), productId: a.id, qty: String(a.qty), price: priceOf(a.id), discount: '', bonus: false })
      }
      return next
    })
  }
  function changePriceType(pt: string) {
    setPriceTypeId(pt)
    setLines(prev => prev.map(l => ({ ...l, price: priceOf(l.productId, pt) })))
  }
  function changeClient(id: string) {
    const c = clients.find(x => x.id === id)
    if (!c) return
    setClientId(c.id)
    if (c.agentId) setAgentId(c.agentId)
    changePriceType(c.priceTypeId ?? '')
  }
  const setQty = (key: string, qty: string) => setLines(prev => prev.map(l => (l.key === key ? { ...l, qty } : l)))
  const setDiscount = (key: string, discount: string) => setLines(prev => prev.map(l => (l.key === key ? { ...l, discount } : l)))
  /** Admin "Bonus": the same product as a free line right below the sold one. */
  function addBonus(l: Line) {
    const key = lineKey(l.productId, true)
    setLines(prev => {
      if (prev.some(x => x.key === key)) return prev
      const i = prev.findIndex(x => x.key === l.key)
      const next = [...prev]
      next.splice(i + 1, 0, { key, productId: l.productId, qty: '1', price: l.price ?? priceOf(l.productId), discount: '', bonus: true })
      return next
    })
  }
  const step = (l: Line, dd: number) => setQty(l.key, String(Math.max(0, Math.round((qtyOf(l) + dd) * 1000) / 1000)))

  async function save(andNew: boolean) {
    if (disabledReason) { toast.error(disabledReason); return }
    setSaving(true); setErrorLines([])
    const payload: Record<string, unknown> = {
      client_id: clientId, warehouse_id: warehouseId, agent_id: agentId || null, price_type_id: priceTypeId || null,
      order_date: orderDate, ship_date: shipDate || null, note: comment, note_id: noteId || null, order_type: orderType,
      items: active.map(l => ({
        product_id: l.productId, qty: qtyOf(l),
        ...(isAdmin && l.price !== null ? { price: l.price } : {}),
        ...(isAdmin ? { discount_pct: l.bonus ? 100 : discOf(l), is_bonus: l.bonus } : {}),
      })),
    }
    const { data, error } = await db(createClient()).rpc('dist_save_order', { p_id: mode === 'edit' ? orderId : null, p_data: payload })
    setSaving(false)
    if (error) {
      const e = error as { message: string; details?: string }
      const short = e.message.includes('insufficient_stock') ? shortageLines(e.details, t('dist.sd.msg.short')) : []
      setErrorLines(short)
      toast.error(err(short.length ? e.message : e))
      return
    }
    const r = data as { id: string; number: number }
    toast.success(`${t('dist.sd.form.saved')} №${r.number}`)
    if (andNew) router.push(orderType === 'shelf_return' ? '/distributsiya/buyurtmalar/yangi?type=shelf_return' : '/distributsiya/buyurtmalar/yangi')
    else router.push(`/distributsiya/buyurtmalar/${r.id}`)
  }

  if (loading) return <div className="flex h-60 items-center justify-center"><Loader2 className="h-6 w-6 animate-spin text-primary" /></div>
  if (notFound || !client) return <div className="py-16 text-center text-sm text-gray-500 dark:text-gray-400">{t('dist.sd.card.notFound')}</div>

  const title = mode === 'edit' ? `${t('dist.sd.form.editOrder')} №${source?.number ?? ''}`
    : orderType === 'shelf_return' ? t('dist.sd.form.newReturn') : t('dist.sd.form.newOrder')
  const backHref = mode === 'edit' ? `/distributsiya/buyurtmalar/${orderId}` : `/distributsiya/buyurtmalar/yangi${orderType === 'shelf_return' ? '?type=shelf_return' : ''}`
  const q = tableSearch.trim().toLowerCase()
  const shown = q ? lines.filter(l => `${productById.get(l.productId)?.name ?? ''} ${productById.get(l.productId)?.code ?? ''}`.toLowerCase().includes(q)) : lines
  const lead = 2 + (cols.group ? 1 : 0) + (cols.code ? 1 : 0) + (cols.barcode ? 1 : 0)
  const bonusKeys = new Set(lines.filter(l => l.bonus).map(l => l.key))
  const cell = 'border border-gray-200 dark:border-gray-700 px-3 py-2'
  const head = cn(cell, 'whitespace-nowrap')

  return (
    <div className="space-y-5 rounded-xl border border-gray-100 dark:border-gray-800 bg-white dark:bg-gray-900 p-5">
      <div className="flex items-center gap-3 border-b border-gray-200 dark:border-gray-700 pb-3">
        <Link href={backHref} aria-label={t('common.back')} className="flex h-9 w-9 items-center justify-center rounded border border-gray-300 dark:border-gray-700 text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800">
          <ArrowLeft className="h-4 w-4" />
        </Link>
        <h1 className="text-xl font-bold text-gray-900 dark:text-gray-100">{title}</h1>
      </div>
      {!editable && <p className="rounded bg-amber-50 dark:bg-amber-500/10 px-4 py-2 text-sm text-amber-800 dark:text-amber-300">{d.newOnly}</p>}

      <div className="grid gap-6 lg:grid-cols-12">
        <div className="space-y-5 lg:col-span-6">
          <div className="flex items-start gap-3 rounded-lg bg-[#F5F5F5] dark:bg-gray-800/60 p-3">
            <div className="flex h-[60px] w-[60px] shrink-0 items-center justify-center rounded bg-gray-200 dark:bg-gray-700">
              <Building2 className="h-8 w-8 text-gray-500 dark:text-gray-400" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1">
                <span className="font-medium text-gray-900 dark:text-gray-100">{client.name}</span>
                {editable && (
                  <button type="button" onClick={() => setClientOpen(true)} title={t('dist.sd.form.changeClient')} aria-label={t('dist.sd.form.changeClient')}
                    className="rounded p-1 text-gray-600 dark:text-gray-300 hover:bg-black/5 dark:hover:bg-white/10">
                    <SquarePen className="h-4 w-4" />
                  </button>
                )}
              </div>
              {client.legalName && <p className="mt-1 break-words font-medium text-gray-500 dark:text-gray-400">{client.legalName}</p>}
              <p className="mt-1 font-medium text-gray-500 dark:text-gray-400">{t('dist.sd.form.phone')}: {client.phone || t('dist.sd.form.none')}</p>
              {client.address && <p className="mt-1 break-words text-gray-500 dark:text-gray-400">{client.address}</p>}
            </div>
            <div className="flex shrink-0 flex-col items-end gap-1 pl-2 text-gray-500 dark:text-gray-400">
              <span className="flex items-center gap-1">
                <Wallet className="h-4 w-4" />
                <span>{t('dist.sd.form.balance')}:</span>
                <b className={cn('whitespace-nowrap', balance < 0 ? 'text-red-600 dark:text-red-400' : balance > 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-gray-700 dark:text-gray-300')}>{formatPrice(balance)}</b>
              </span>
            </div>
          </div>

          <div className="grid gap-5 sm:grid-cols-2">
            <Field label={t('dist.sd.form.orderDate')} filled>
              {mode === 'edit'
                ? <input readOnly disabled value={dmy(orderDate)} className={fieldCls} />
                : <DateInput value={orderDate} onChange={e => setOrderDate(e.target.value || tashkentToday())} className={fieldCls} />}
            </Field>
            <Field label={t('dist.sd.form.shipDate')} filled>
              <DateInput min={orderDate} value={shipDate} disabled={!editable} onChange={e => setShipDate(e.target.value)} className={fieldCls} />
            </Field>
          </div>
          <div className="grid gap-5 sm:grid-cols-2">
            <Field label={t('dist.sd.form.agent')} filled={!!agentId}>
              <select value={agentId} onChange={e => setAgentId(e.target.value)} disabled={!editable} className={cn(fieldCls, !agentId && 'text-gray-500')}>
                <option value="">{t('dist.sd.form.agent')}</option>
                {agents.map(a => <option key={a.userId} value={a.userId}>{a.fullName}</option>)}
              </select>
            </Field>
            <Field label={t('dist.sd.form.priceType')} filled>
              <select value={priceTypeId} onChange={e => changePriceType(e.target.value)} disabled={!editable} className={fieldCls}>
                <option value="">{d.defaultPrice}{defaultType ? ` (${defaultType.name})` : ''}</option>
                {saleTypes.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </Field>
          </div>
          <div className="grid gap-5 sm:grid-cols-2">
            <Field label={t('dist.sd.form.warehouse')} filled={!!warehouseId}>
              <select value={warehouseId} onChange={e => setWarehouseId(e.target.value)} disabled={!editable} className={cn(fieldCls, !warehouseId && 'text-gray-500')}>
                <option value="">{t('dist.sd.form.warehouse')}</option>
                {activeWarehouses.map(w => <option key={w.id} value={w.id}>{w.name}</option>)}
              </select>
            </Field>
          </div>
        </div>
        <div className="lg:col-span-5 lg:col-start-8">
          <SummaryTable rows={summary} formatQty={formatQty} formatMoney={formatPrice}
            labels={{ category: d.group, qty: t('dist.sd.form.summaryQty'), sum: t('dist.sd.form.sum'), total: t('dist.sd.form.total') }} />
          {totalWeight > 0 && <p className="mt-2 text-right text-sm text-gray-500 dark:text-gray-400">{d.totalWeight.replace('{n}', formatQty(totalWeight))}</p>}
          {discountTotal > 0.004 && <p className="mt-1 text-right text-sm text-gray-500 dark:text-gray-400">{d.discount}: <b className="text-gray-700 dark:text-gray-300">{formatPrice(discountTotal)}</b></p>}
          {bonusTotal > 0.004 && <p className="mt-1 text-right text-sm text-gray-500 dark:text-gray-400">{d.bonusValue}: <b className="text-gray-700 dark:text-gray-300">{formatPrice(bonusTotal)}</b></p>}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2 border-t border-gray-200 dark:border-gray-700 pt-4">
        <button type="button" disabled={!editable || !warehouseId} onClick={() => setAddOpen(true)}
          className="inline-flex h-10 items-center gap-2 rounded bg-primary/10 px-4 text-sm font-medium text-primary transition-colors hover:bg-primary/15 disabled:opacity-50">
          <ListPlus className="h-4 w-4" />{t('dist.sd.form.addFromList')}
        </button>
        <div className="relative w-full sm:w-80">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-400" />
          <input value={tableSearch} onChange={e => setTableSearch(e.target.value)} placeholder={t('dist.sd.form.searchInTable')} disabled={lines.length === 0}
            className="h-10 w-full rounded border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-900 pl-9 pr-3 text-sm text-gray-900 dark:text-gray-100 outline-none placeholder:text-gray-400 focus:border-primary disabled:opacity-50" />
        </div>
        <div className="ml-auto">
          <DropdownMenu>
            <DropdownMenuTrigger className="inline-flex h-10 items-center gap-2 rounded border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 text-sm font-medium text-gray-700 dark:text-gray-300 outline-none hover:bg-gray-50 dark:hover:bg-gray-800">
              <Settings2 className="h-4 w-4" />{t('dist.sd.form.settings')}<ChevronDown className="h-4 w-4" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-auto min-w-64 rounded py-1">
              <DropdownMenuItem disabled={!editable} onClick={() => setLines([])} className="gap-3 px-3 py-2 text-sm">
                <CircleX className="h-5 w-5 text-red-700" />{t('dist.sd.form.clearTable')}
              </DropdownMenuItem>
              <DropdownMenuItem disabled={!editable} onClick={() => setLines(prev => prev.filter(l => availableOf(l.productId) > 0))} className="gap-3 px-3 py-2 text-sm">
                <Minus className="h-5 w-5 text-gray-500" />{t('dist.sd.form.removeNoStock')}
              </DropdownMenuItem>
              <DropdownMenuItem disabled={!editable} onClick={() => setLines(prev => prev.filter(l => (l.price ?? 0) > 0))} className="gap-3 px-3 py-2 text-sm">
                <Minus className="h-5 w-5 text-gray-500" />{t('dist.sd.form.removeNoPrice')}
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              {(Object.keys(COL_LABEL) as Exclude<ColKey, 'weight'>[]).map(k => (
                <DropdownMenuItem key={k} closeOnClick={false} onClick={() => setCols({ ...cols, [k]: !cols[k] })} className="gap-3 px-3 py-2 text-sm">
                  <Toggle on={cols[k]} />{k === 'group' ? d.group : t(COL_LABEL[k])}
                </DropdownMenuItem>
              ))}
              <DropdownMenuItem closeOnClick={false} onClick={() => setCols({ ...cols, weight: !cols.weight })} className="gap-3 px-3 py-2 text-sm">
                <Toggle on={cols.weight} />{d.weight}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>

      <div className="overflow-x-auto">
        <table className="w-full border-collapse text-sm text-gray-800 dark:text-gray-200">
          <thead>
            <tr className="bg-gray-50 dark:bg-gray-800/60 font-bold text-gray-900 dark:text-gray-100">
              <th className={cn(head, 'w-12 text-center')}>#</th>
              <th className={cn(head, 'text-left')}>{t('dist.sd.form.product')}</th>
              {cols.group && <th className={cn(head, 'text-left')}>{d.group}</th>}
              {cols.code && <th className={cn(head, 'text-left')}>{t('dist.sd.form.showCode')}</th>}
              {cols.barcode && <th className={cn(head, 'text-left')}>{t('dist.sd.form.showBarcode')}</th>}
              <th className={head}>{showDisc ? d.basePrice : t('dist.sd.form.price')}</th>
              {showDisc && <th className={head}>{d.discountPct}</th>}
              <th className={head}>{t('dist.sd.form.inStock')}</th>
              <th className={head}>{t('dist.sd.form.qty')}</th>
              {cols.weight && <th className={head}>{d.weight}</th>}
              <th className={head}>{t('dist.sd.form.sum')}</th>
              <th className={cn(head, 'w-14')} />
            </tr>
          </thead>
          <tbody>
            {shown.map((l, i) => {
              const p = productById.get(l.productId)
              const isOver = over(l)
              return (
                <tr key={l.key}>
                  <td className={cn(cell, 'text-center')}>{i + 1}</td>
                  <td className={cell}>
                    <div className="min-w-[200px] max-w-[400px] break-words">{p?.name ?? '—'}{l.bonus && <BonusPill label={d.bonus} className="ml-2 align-middle" />}</div>
                    {p && p.packQty > 1 && qtyOf(l) > 0 && (
                      <div className="text-xs text-gray-500 dark:text-gray-400">{formatQty(qtyOf(l) / p.packQty)} {d.blocks.toLowerCase()} · {d.blockHint.replace('{n}', `${formatQty(p.packQty)} ${unitLabel(p.unit)}`)}</div>
                    )}
                  </td>
                  {cols.group && <td className={cell}>{groupOf(l.productId)}</td>}
                  {cols.code && <td className={cell}>{p?.code ?? ''}</td>}
                  {cols.barcode && <td className={cell}>{p?.barcode ?? ''}</td>}
                  <td className={cell}>
                    {isAdmin && editable && !l.bonus ? (
                      <input type="number" min={0} step="any" value={l.price ?? ''} aria-label={t('dist.sd.form.price')}
                        onChange={e => setLines(prev => prev.map(x => (x.key === l.key ? { ...x, price: e.target.value === '' ? null : Number(e.target.value) } : x)))}
                        className={cn('h-9 w-32 rounded border bg-white dark:bg-gray-900 px-3 text-right tabular-nums outline-none focus:border-primary [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none',
                          l.price === null ? 'border-red-500' : 'border-gray-300 dark:border-gray-700')} />
                    ) : (
                      <div className={cn(valueBoxCls, 'min-w-[100px]', l.price === null && 'border-red-500 text-red-600')}>{l.price === null ? t('dist.sd.form.noPrice') : formatPrice(l.price)}</div>
                    )}
                  </td>
                  {showDisc && (
                    <td className={cell}>
                      {isAdmin && editable && !l.bonus ? (
                        <input type="number" min={0} max={100} step="any" value={l.discount} placeholder="0" aria-label={d.discountPct} onChange={e => setDiscount(l.key, e.target.value)}
                          className={cn('h-9 w-24 rounded border bg-white dark:bg-gray-900 px-3 text-right tabular-nums outline-none focus:border-primary [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none',
                            badDisc(l) ? 'border-red-500' : 'border-gray-300 dark:border-gray-700')} />
                      ) : (
                        <div className={cn(valueBoxCls, 'min-w-[72px]')}>{formatQty(discOf(l))}%</div>
                      )}
                      {discOf(l) > 0 && !l.bonus && l.price !== null && (
                        <div className="mt-1 whitespace-nowrap text-right text-xs text-gray-500 dark:text-gray-400">{d.netPrice}: {formatPrice(netOf(l))}</div>
                      )}
                    </td>
                  )}
                  <td className={cell}>
                    <div className={cn(valueBoxCls, 'min-w-[100px]', isOver && 'border-red-500 text-red-600 dark:border-red-500 dark:text-red-400')}>
                      {formatQty(availableOf(l.productId))} <span className="text-xs text-gray-500 dark:text-gray-400">{unitLabel(p?.unit)}</span>
                    </div>
                  </td>
                  <td className={cell}>
                    <div className={cn('flex h-9 w-36 items-stretch rounded border bg-white dark:bg-gray-900', isOver ? 'border-red-500' : 'border-gray-300 dark:border-gray-700')}>
                      <input type="number" min={0} step="any" value={l.qty} disabled={!editable} aria-label={t('dist.sd.form.qty')} onChange={e => setQty(l.key, e.target.value)}
                        className="min-w-0 flex-1 bg-transparent px-3 text-right tabular-nums outline-none [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none" />
                      {editable && (
                        <div className="flex w-6 flex-col border-l border-gray-200 dark:border-gray-700">
                          <button type="button" onClick={() => step(l, 1)} aria-label="+" className="flex flex-1 items-center justify-center text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-800"><Plus className="h-3 w-3" /></button>
                          <button type="button" onClick={() => step(l, -1)} aria-label="-" className="flex flex-1 items-center justify-center border-t border-gray-200 dark:border-gray-700 text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-800"><Minus className="h-3 w-3" /></button>
                        </div>
                      )}
                    </div>
                  </td>
                  {cols.weight && <td className={cn(cell, 'text-right tabular-nums')}>{formatQty(qtyOf(l) * (p?.weightKg ?? 0))}</td>}
                  <td className={cell}><div className={cn(valueBoxCls, 'min-w-[140px]')}>{formatPrice(amountOf(l))}</div></td>
                  <td className={cn(cell, 'text-center')}>
                    <div className="flex items-center justify-center gap-0.5">
                      {editable && isAdmin && !l.bonus && (
                        <button type="button" onClick={() => addBonus(l)} disabled={bonusKeys.has(lineKey(l.productId, true))} aria-label={d.addBonus} title={d.addBonus}
                          className="rounded-full p-1 text-emerald-700 dark:text-emerald-400 hover:bg-emerald-50 dark:hover:bg-emerald-500/10 disabled:opacity-30 disabled:hover:bg-transparent">
                          <Gift className="h-5 w-5" />
                        </button>
                      )}
                      {editable && (
                        <button type="button" onClick={() => setLines(prev => prev.filter(x => x.key !== l.key))} aria-label={t('common.delete')}
                          className="rounded-full p-1 text-red-700 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-500/10">
                          <CircleX className="h-5 w-5" />
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              )
            })}
            {editable && warehouseId && (
              <tr>
                <td className={cell} colSpan={lead}>
                  <SearchSelect value="" placeholder={t('dist.sd.form.searchProduct')} onChange={id => { if (id) addProducts([{ id, qty: 1 }]) }}
                    options={pickable.filter(p => !lines.some(l => l.productId === p.id && !l.bonus)).map(p => ({
                      value: p.id, label: p.label, sublabel: `${t('dist.sd.form.inStock')}: ${formatQty(p.available)} · ${p.price === null ? t('dist.sd.form.noPrice') : formatPrice(p.price)}`,
                      keywords: `${p.code} ${p.barcode} ${p.group}`,
                    }))} />
                </td>
                <td className={cell} />{showDisc && <td className={cell} />}<td className={cell} /><td className={cell} />{cols.weight && <td className={cell} />}<td className={cell} /><td className={cell} />
              </tr>
            )}
          </tbody>
          <tfoot>
            <tr className="bg-gray-50 dark:bg-gray-800/60 font-bold text-gray-900 dark:text-gray-100">
              <td className={cell} colSpan={lead}>{t('dist.sd.form.total')}</td>
              <td className={cell} />{showDisc && <td className={cell} />}<td className={cell} />
              <td className={cn(cell, 'text-right tabular-nums')}>{formatQty(totalQty)}</td>
              {cols.weight && <td className={cn(cell, 'text-right tabular-nums')}>{formatQty(totalWeight)}</td>}
              <td className={cn(cell, 'whitespace-nowrap text-right tabular-nums')}>{formatPrice(total)}</td>
              <td className={cell} />
            </tr>
          </tfoot>
        </table>
      </div>

      <div className="grid gap-5 border-t border-gray-200 dark:border-gray-700 pt-4 md:grid-cols-12">
        <div className="space-y-5 md:col-span-5">
          <Field label={t('dist.sd.form.comment')} filled={!!comment}>
            <textarea value={comment} onChange={e => setComment(e.target.value)} rows={2} maxLength={500} placeholder={t('dist.sd.form.comment')} disabled={!editable}
              className={cn(fieldCls, 'h-auto min-h-[64px] resize-y py-2 placeholder:text-gray-500')} />
          </Field>
          <Field label={t('dist.sd.form.note')} filled={!!noteId}>
            <select value={noteId} onChange={e => setNoteId(e.target.value)} disabled={!editable} className={cn(fieldCls, !noteId && 'text-gray-500')}>
              <option value="">{t('dist.sd.form.note')}</option>
              {notes.filter(n => n.isActive || n.id === noteId).map(n => <option key={n.id} value={n.id}>{n.name}</option>)}
            </select>
          </Field>
        </div>
      </div>

      {errorLines.length > 0 && (
        <div className="rounded bg-red-50 dark:bg-red-500/10 px-4 py-3 text-sm text-red-700 dark:text-red-300">{errorLines.map((x, i) => <p key={i}>{x}</p>)}</div>
      )}
      <div className="flex flex-wrap items-center justify-end gap-2 border-t border-gray-200 dark:border-gray-700 pt-4">
        {mode === 'new' && (
          <button type="button" onClick={() => { void save(true) }} disabled={saving || !!disabledReason} title={disabledReason || undefined}
            className="h-10 rounded bg-gray-100 dark:bg-gray-800 px-4 text-sm font-medium text-gray-700 dark:text-gray-200 transition-colors hover:bg-gray-200 dark:hover:bg-gray-700 disabled:opacity-50">
            {t('dist.sd.form.saveAndNew')}
          </button>
        )}
        <span title={disabledReason || undefined} className="inline-flex">
          <button type="button" onClick={() => { void save(false) }} disabled={saving || !!disabledReason} className={cn(brandBtnCls, 'h-10 px-5')}>
            {saving && <Loader2 className="h-4 w-4 animate-spin" />}{t('common.save')}
          </button>
        </span>
      </div>

      <AddProductsDialog open={addOpen} products={pickable} taken={new Set(lines.filter(l => !l.bonus).map(l => l.productId))} checkStock={checksStock && !holdsStock}
        onClose={() => setAddOpen(false)} onAdd={addProducts} />
      <ClientDialog open={clientOpen} clients={clients} balances={balances} current={clientId} onClose={() => setClientOpen(false)} onPick={changeClient} />
    </div>
  )
}

/** SD "Изменить клиента": pick another (active) client for this order. */
function ClientDialog({ open, clients, balances, current, onClose, onPick }: {
  open: boolean; clients: DistClient[]; balances: Map<string, number>; current: string; onClose: () => void; onPick: (id: string) => void
}) {
  const { t } = useLanguage()
  const { formatPrice } = useCurrency()
  const [value, setValue] = useState('')
  useEffect(() => { if (open) setValue('') }, [open])
  return (
    <Dialog open={open} onOpenChange={o => { if (!o) onClose() }}>
      <DialogContent className="gap-4 rounded p-5 sm:max-w-[500px]">
        <DialogHeader><DialogTitle className="text-lg font-medium">{t('dist.sd.form.changeClient')}</DialogTitle></DialogHeader>
        {open && (
          <SearchSelect value={value} onChange={setValue} placeholder={t('dist.sd.form.searchClient')}
            options={clients.filter(c => c.isActive && c.id !== current).map(c => ({
              value: c.id, label: c.name, sublabel: [c.phone, formatPrice(-(balances.get(c.id) ?? 0))].filter(Boolean).join(' · '), keywords: `${c.address} ${c.legalName} ${c.inn}`,
            }))} />
        )}
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className="h-9 rounded border border-gray-300 dark:border-gray-700 px-3 text-sm font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800">{t('common.cancel')}</button>
          <button type="button" disabled={!value} onClick={() => { onPick(value); onClose() }} className={brandBtnCls}>{t('dist.sd.form.change')}</button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
