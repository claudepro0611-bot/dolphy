'use client'

// Distributsiya -> Buyurtmalar, built after the Sales Doctor "Заявки" list:
//  · top right: date kind (order date / ship date), period and "load"
//  · outlined multi-select filters with "reset" and the settings gear
//  · brand-coloured menus (add, invoices, group processing, reports), search, page size,
//    column settings and the Excel export
//  · bordered table: number and client links, status chip with its menu,
//    client balance, paid / unpaid, comment, pencil and "⋮" row menu
//  · floating totals of the selected orders.
// Standalone schema: dist_orders + dist_clients / dist_products / dist_warehouses /
// dist_price_types. Stock and client debt are posted at shipment (new -> shipped).

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import {
  ArrowDownWideNarrow, ArrowUpDown, ArrowUpNarrowWide, Banknote, CalendarRange, ChartNoAxesCombined, ChevronDown, ChevronLeft, ChevronRight, Columns3, Copy,
  CornerDownLeft, Download, EllipsisVertical, FilePlus2, FileText, FileWarning, History, ListChecks, Loader2, Paperclip, Pencil, Search, SlidersHorizontal, Trash2, X,
} from 'lucide-react'
import { toast } from '@/lib/toast'
import { cn } from '@/lib/utils'
import { createClient } from '@/lib/supabase/client'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { useCurrency } from '@/lib/currency/CurrencyContext'
import { useDict, useDistError } from '@/lib/dist/i18n'
import { formatQty } from '@/lib/qty'
import { downloadXlsx } from '@/lib/production-reports'
import { DateRangeFilter, type DateRangeValue } from '@/components/ui/date-range-filter'
import { TableSettingsDialog, useTableSettings } from '@/components/ui/data-table'
import { DropdownMenuItem, DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger } from '@/components/ui/dropdown-menu'
import { useDistRole } from '@/components/distribution/kit'
import { DOC_LABEL, type DocKind } from '@/components/distribution/print/PrintDocs'
import {
  DIST_STATUSES, STATUS_LABEL, STATUS_NEXT, STATUS_PILL, STATUS_TEXT, TYPE_LABEL, TYPE_TEXT, db, fetchBalances, fetchGroups, fetchPriceTypes, fetchProducts, fetchRefs,
  fetchStaff, fetchWarehouses, tashkentToday,
  type DistGroup, type DistOrderStatus, type DistOrderType, type DistPriceType, type DistProduct, type DistRef, type DistStaff, type DistWarehouse,
} from '@/lib/distribution'
import { CashInDialog, type CashInOrder } from './CashInDialog'
import { CLIENT_EMBED, clientHref, dateOf, dmy, hmOf, payable, priceTypeName, remainingOf, timeOf, type OrderClient } from './data'
import { FiltersDialog, type FilterValues } from './FiltersDialog'
import { PlainMenu, STATUS_ICON, StatusChip, useStored, BrandCheckbox, ToolbarMenu, outlineBtnCls, tableLinkCls, brandBtnCls, type FilterOption, type MenuEntry } from './parts'
import { CommentDialog, ConfirmDialog, ErrorsDialog, ExpeditorDialog, ExportDialog, HistorySheet, NoteDialog, QuickEditDialog, ShipDateDialog, StatusDialog } from './dialogs'
import { PartialReturnDialog, ReturnByOrderDialog } from './ReturnDialogs'
import { useOrderActions } from './useOrderActions'
import { useOrdersDict } from './strings'

interface OrderRow {
  id: string; number: number; status: DistOrderStatus; order_type: DistOrderType
  ship_date: string | null; order_date: string; created_at: string; updated_at: string; delivered_at: string | null; cancelled_at: string | null
  total: number; paid_amount: number; note: string | null; note_id: string | null
  client_id: string; agent_id: string | null; expeditor_id: string | null; warehouse_id: string; price_type_id: string | null
  created_by: string | null; source_order_id: string | null
  client: OrderClient | null
}
const SELECT = `id, number, status, order_type, ship_date, order_date, created_at, updated_at, delivered_at, cancelled_at, total, paid_amount, note, note_id, client_id, agent_id, expeditor_id, warehouse_id, price_type_id, created_by, source_order_id, ${CLIENT_EMBED}`

// Filter button + chips strings.
const FD = {
  uz: { filters: 'Filtrlar', clear: 'Tozalash', time: 'Vaqt' },
  ru: { filters: 'Фильтры', clear: 'Сбросить', time: 'Время' },
  en: { filters: 'Filters', clear: 'Clear', time: 'Time' },
} as const

type FilterKey = 'status' | 'type' | 'clientCategory' | 'territory' | 'supervisor' | 'agent' | 'expeditor' | 'priceType' | 'warehouse' | 'productCategory' | 'products' | 'note'
type Filters = Partial<Record<FilterKey, string[]>>
interface Column {
  id: string; label: string; defaultVisible?: boolean; hideable?: boolean; align?: 'right' | 'center'; wrap?: boolean
  sortValue?: (r: OrderRow) => string | number | null
  render: (r: OrderRow) => ReactNode
  exportValue: (r: OrderRow) => string | number
}
type Dlg =
  | { kind: 'status'; ids: string[] }
  | { kind: 'expeditor'; ids: string[]; current: string | null }
  | { kind: 'shipDate'; ids: string[]; min: string | null; current: string | null; thenShip: boolean }
  | { kind: 'comment'; order: OrderRow }
  | { kind: 'note'; order: OrderRow }
  | { kind: 'quick'; order: OrderRow }
  | { kind: 'history'; order: OrderRow }
  | { kind: 'partial'; order: OrderRow }
  | { kind: 'byOrder'; order: OrderRow }
  | { kind: 'delete'; order: OrderRow }
  | { kind: 'export' }
  | { kind: 'docDate' }
/** SD "Накладные" menu: document groups and their documents. */
const DOC_GROUPS: { key: string; label: 'dist.sd.inv.gInvoices' | 'dist.sd.inv.gWarehouse' | 'dist.sd.inv.gExpeditor' | 'dist.sd.inv.gRegistry'; docs: DocKind[] }[] = [
  { key: 'invoices', label: 'dist.sd.inv.gInvoices', docs: ['invoice'] },
  { key: 'warehouse', label: 'dist.sd.inv.gWarehouse', docs: ['warehouse'] },
  { key: 'expeditor', label: 'dist.sd.inv.gExpeditor', docs: ['loading', 'ttn'] },
  { key: 'registry', label: 'dist.sd.inv.gRegistry', docs: ['registry'] },
]
const PAGE_SIZES = [10, 20, 50, 100, 200, 500, 1000]

export default function OrdersPage() {
  const { t } = useLanguage()
  const d = useOrdersDict()
  const err = useDistError()
  const { formatPrice } = useCurrency()
  const { isAdmin } = useDistRole()
  const router = useRouter()

  const [rows, setRows] = useState<OrderRow[]>([])
  const [qtyByOrder, setQtyByOrder] = useState<Map<string, number>>(new Map())
  const [retByOrder, setRetByOrder] = useState<Map<string, number>>(new Map())
  const [effByOrder, setEffByOrder] = useState<Map<string, { p: string; q: number }[]>>(new Map())
  const [srcNumber, setSrcNumber] = useState<Map<string, number>>(new Map())
  const [productsByOrder, setProductsByOrder] = useState<Map<string, Set<string>>>(new Map())
  const [balances, setBalances] = useState<Map<string, number>>(new Map())
  const [staff, setStaff] = useState<DistStaff[]>([])
  const [territories, setTerritories] = useState<DistRef[]>([])
  const [categories, setCategories] = useState<DistRef[]>([])
  const [notes, setNotes] = useState<DistRef[]>([])
  const [priceTypes, setPriceTypes] = useState<DistPriceType[]>([])
  const [warehouses, setWarehouses] = useState<DistWarehouse[]>([])
  const [products, setProducts] = useState<DistProduct[]>([])
  const [groups, setGroups] = useState<DistGroup[]>([])
  const [loading, setLoading] = useState(true)
  const [deleting, setDeleting] = useState(false)

  // Date kind + period are applied by the "load" button, as in SD.
  const [dateField, setDateField] = useState<'order' | 'ship'>('order')
  const [range, setRange] = useState<DateRangeValue>(() => ({ from: tashkentToday(), to: tashkentToday() }))
  const [applied, setApplied] = useState(() => ({ field: 'order' as 'order' | 'ship', from: tashkentToday(), to: tashkentToday(), n: 0 }))

  const fd = useDict(FD)
  const [filtersOpen, setFiltersOpen] = useState(false)
  const [f, setF] = useState<Filters>({})
  const [time, setTime] = useState({ from: '', to: '' })
  const [search, setSearch] = useState('')
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [sort, setSort] = useState<{ id: string; dir: 'asc' | 'desc' }>({ id: 'number', dir: 'desc' })
  const [pageSize, setPageSize] = useStored('dolphy-dist-orders-page-size', 50)
  const [showTotals, setShowTotals] = useStored('dolphy-dist-orders-totals', true)
  const [pageState, setPageState] = useState({ key: '', page: 1 })
  const [dlg, setDlg] = useState<Dlg | null>(null)
  const [cashIn, setCashIn] = useState<CashInOrder[] | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)
  // SD "Дата накладной": the date printed on the documents (today unless changed).
  const [docDate, setDocDate] = useState(() => tashkentToday())

  // The table is its own scroll area (both ways) sized to what is left of the screen, so the
  // horizontal scrollbar stays in view however many rows and columns are shown. The app hides
  // scrollbars globally; this grid opts back in (.show-scrollbar) to be pannable with a mouse.
  const gridRef = useRef<HTMLDivElement>(null)
  const totalsRef = useRef<HTMLDivElement>(null)
  const [gridMax, setGridMax] = useState<number | null>(null)
  useEffect(() => {
    const el = gridRef.current
    const main = el?.closest('[data-app-main]') as HTMLElement | null
    if (!el || !main) return
    const fit = () => {
      const top = el.getBoundingClientRect().top - main.getBoundingClientRect().top + main.scrollTop
      // below the table: pagination row, page padding and the totals bar when it is shown
      const below = 84 + (totalsRef.current?.offsetHeight ?? 0)
      setGridMax(Math.max(320, Math.round(main.clientHeight - top - below)))
    }
    fit()
    const observer = new ResizeObserver(fit)
    observer.observe(main)
    if (el.parentElement) observer.observe(el.parentElement)
    return () => observer.disconnect()
  }, [])

  // Delivered weight per order (weight_kg x qty), once the catalog is loaded.
  const weightByOrder = useMemo(() => {
    const kg = new Map(products.map(p => [p.id, p.weightKg]))
    return new Map([...effByOrder.entries()].map(([id, list]) => [id, list.reduce((a, x) => a + x.q * (kg.get(x.p) ?? 0), 0)]))
  }, [products, effByOrder])

  const load = useCallback(async () => {
    setLoading(true)
    const s = createClient()
    const col = applied.field === 'ship' ? 'ship_date' : 'order_date'
    const out: OrderRow[] = []
    for (let from = 0; ; from += 1000) {
      const { data, error } = await db(s).from('dist_orders').select(SELECT).gte(col, applied.from).lte(col, applied.to).order('number', { ascending: false }).range(from, from + 999)
      if (error) { toast.error(err(error)); break }
      out.push(...((data ?? []) as OrderRow[]))
      if ((data ?? []).length < 1000) break
    }
    const ids = out.map(o => o.id)
    const statusOf = new Map(out.map(o => [o.id, o.status]))
    const qty = new Map<string, number>(), ret = new Map<string, number>(), prods = new Map<string, Set<string>>(), wt = new Map<string, { p: string; q: number }[]>()
    for (let i = 0; i < ids.length; i += 200) {
      const { data } = await db(s).from('dist_order_items').select('order_id, product_id, qty, return_qty').in('order_id', ids.slice(i, i + 200))
      for (const it of (data ?? []) as { order_id: string; product_id: string; qty: number; return_qty: number }[]) {
        qty.set(it.order_id, (qty.get(it.order_id) ?? 0) + Number(it.qty))
        if (Number(it.return_qty) !== 0) ret.set(it.order_id, (ret.get(it.order_id) ?? 0) + Number(it.return_qty))
        prods.set(it.order_id, (prods.get(it.order_id) ?? new Set()).add(it.product_id))
        const eff = statusOf.get(it.order_id) === 'returned' ? 0 : Number(it.qty) - Number(it.return_qty)
        wt.set(it.order_id, [...(wt.get(it.order_id) ?? []), { p: it.product_id, q: eff }])
      }
    }
    // Numbers of the base orders (SD "Заявка-основание"), also when they are outside the period.
    const nums = new Map(out.map(o => [o.id, o.number]))
    const missing = [...new Set(out.map(o => o.source_order_id).filter((x): x is string => !!x && !nums.has(x)))]
    for (let i = 0; i < missing.length; i += 200) {
      const { data } = await db(s).from('dist_orders').select('id, number').in('id', missing.slice(i, i + 200))
      for (const r of (data ?? []) as { id: string; number: number }[]) nums.set(r.id, r.number)
    }
    const bal = await fetchBalances(s)
    setRows(out); setQtyByOrder(qty); setRetByOrder(ret); setSrcNumber(nums); setProductsByOrder(prods); setBalances(bal)
    setEffByOrder(wt)
    setSelected(prev => { const live = new Set(ids); return new Set([...prev].filter(id => live.has(id))) })
    setLoading(false)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- err is a fresh closure per render
  }, [applied])
  useEffect(() => { void load() }, [load])

  useEffect(() => {
    const s = createClient()
    void Promise.all([
      fetchStaff(s), fetchRefs(s, 'dist_territories'), fetchRefs(s, 'dist_client_categories'), fetchRefs(s, 'dist_order_notes'),
      fetchPriceTypes(s), fetchWarehouses(s), fetchProducts(s), fetchGroups(s),
    ]).then(([st, tr, cat, nt, pt, wh, pd, gr]) => {
      setStaff(st); setTerritories(tr); setCategories(cat); setNotes(nt); setPriceTypes(pt); setWarehouses(wh); setProducts(pd); setGroups(gr)
    })
  }, [])

  const actions = useOrderActions(() => { void load() })
  const busy = actions.busy || deleting

  const nameOf = useMemo(() => new Map(staff.map(s => [s.userId, s.fullName])), [staff])
  const supOf = useMemo(() => new Map(staff.map(s => [s.userId, s.supervisorId ?? ''])), [staff])
  const terOf = useMemo(() => new Map(territories.map(x => [x.id, x.name])), [territories])
  const catOf = useMemo(() => new Map(categories.map(x => [x.id, x.name])), [categories])
  const noteOf = useMemo(() => new Map(notes.map(x => [x.id, x.name])), [notes])
  const whOf = useMemo(() => new Map(warehouses.map(x => [x.id, x.name])), [warehouses])
  const prodGroup = useMemo(() => new Map(products.map(p => [p.id, p.groupId ?? '__none'])), [products])
  const expeditors = useMemo(() => staff.filter(s => s.isExpeditor && s.status === 'active'), [staff])

  const ptName = (r: OrderRow) => priceTypeName(priceTypes, r.price_type_id, d.defaultPrice)
  // Never show "-0": tiny / negative-zero balances are normalised to 0.
  const balanceOf = (r: OrderRow) => { const v = -(balances.get(r.client_id) ?? 0); return Math.abs(v) < 0.005 ? 0 : v }

  // ── Filters ────────────────────────────────────────────────────────────
  const opt = (list: { id: string; name: string }[]): FilterOption[] => list.map(o => ({ value: o.id, label: o.name }))
  const filterOptions: Record<FilterKey, FilterOption[]> = {
    status: DIST_STATUSES.map(s => ({ value: s, label: t(STATUS_LABEL[s]) })),
    type: (['sale', 'shelf_return'] as DistOrderType[]).map(x => ({ value: x, label: t(TYPE_LABEL[x]) })),
    clientCategory: opt(categories.filter(x => x.isActive)),
    territory: opt(territories.filter(x => x.isActive)),
    supervisor: staff.filter(s => s.isSupervisor).map(s => ({ value: s.userId, label: s.fullName })),
    agent: staff.filter(s => s.isAgent).map(s => ({ value: s.userId, label: s.fullName })),
    expeditor: [{ value: '__none', label: t('dist.sd.f.noExpeditor') }, ...staff.filter(s => s.isExpeditor).map(s => ({ value: s.userId, label: s.fullName }))],
    priceType: [{ value: '__none', label: priceTypeName(priceTypes, null, d.defaultPrice) }, ...opt(priceTypes.filter(p => p.kind === 'sale'))],
    warehouse: opt(warehouses),
    productCategory: [...opt(groups), { value: '__none', label: d.noGroup }],
    products: opt(products),
    note: [{ value: '__none', label: t('dist.sd.f.noNote') }, ...opt(notes)],
  }
  const filterDefs: { id: 'time' | FilterKey; label: string; defaultVisible?: boolean }[] = [
    { id: 'time', label: t('dist.sd.f.time') },
    { id: 'status', label: t('dist.sd.f.status') },
    { id: 'type', label: t('dist.sd.f.type') },
    { id: 'clientCategory', label: t('dist.sd.f.clientCategory') },
    { id: 'territory', label: t('dist.sd.f.territory') },
    { id: 'supervisor', label: t('dist.sd.f.supervisor') },
    { id: 'agent', label: t('dist.sd.f.agent') },
    { id: 'expeditor', label: t('dist.sd.f.expeditor') },
    { id: 'priceType', label: t('dist.sd.f.priceType') },
    { id: 'warehouse', label: t('dist.sd.f.warehouse') },
    { id: 'productCategory', label: t('dist.sd.f.productCategory') },
    { id: 'products', label: t('dist.sd.f.products') },
    { id: 'note', label: t('dist.sd.f.note'), defaultVisible: false },
  ]

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    const pick = (k: FilterKey, v: string | null | undefined) => { const sel = f[k]; return !sel?.length || sel.includes(v || '__none') }
    return rows.filter(r => {
      if (!pick('status', r.status) || !pick('type', r.order_type) || !pick('agent', r.agent_id) || !pick('expeditor', r.expeditor_id)) return false
      if (!pick('priceType', r.price_type_id) || !pick('warehouse', r.warehouse_id) || !pick('note', r.note_id)) return false
      if (!pick('clientCategory', r.client?.category_id) || !pick('territory', r.client?.territory_id)) return false
      if (!pick('supervisor', supOf.get(r.agent_id ?? ''))) return false
      const prods = productsByOrder.get(r.id)
      if (f.products?.length && !f.products.some(id => prods?.has(id))) return false
      if (f.productCategory?.length && ![...(prods ?? [])].some(id => f.productCategory!.includes(prodGroup.get(id) ?? '__none'))) return false
      if (time.from || time.to) {
        const hm = hmOf(r.created_at)
        if ((time.from && hm < time.from) || (time.to && hm > time.to)) return false
      }
      return !q || `${r.number} ${r.client?.name ?? ''} ${r.client?.phone ?? ''} ${r.client?.legal_name ?? ''} ${r.note ?? ''} ${nameOf.get(r.agent_id ?? '') ?? ''} ${nameOf.get(r.expeditor_id ?? '') ?? ''}`.toLowerCase().includes(q)
    })
  }, [rows, f, time, search, supOf, productsByOrder, prodGroup, nameOf])
  const filtersActive = Object.values(f).some(v => v && v.length > 0) || !!time.from || !!time.to
  const activeCount = (Object.values(f).filter(v => v && v.length > 0).length) + (time.from || time.to ? 1 : 0)
  const chips: { key: string; label: string; clear: () => void }[] = [
    ...(time.from || time.to ? [{ key: 'time', label: `${fd.time}: ${time.from || '…'} – ${time.to || '…'}`, clear: () => setTime({ from: '', to: '' }) }] : []),
    ...(Object.entries(f) as [FilterKey, string[] | undefined][]).filter(([, v]) => v && v.length).map(([k, v]) => {
      const names = (v ?? []).map(id => filterOptions[k].find(o => o.value === id)?.label ?? id)
      const label = filterDefs.find(x => x.id === k)?.label ?? k
      return { key: k, label: `${label}: ${names.slice(0, 2).join(', ')}${names.length > 2 ? ` +${names.length - 2}` : ''}`, clear: () => setF(prev => ({ ...prev, [k]: [] })) }
    }),
  ]

  // ── Actions ────────────────────────────────────────────────────────────
  const closeAfter = (p: Promise<void>) => { void p.then(() => setDlg(null)) }
  /** SD: shipping an order without a ship date asks for the date first. */
  function changeStatus(r: OrderRow, next: DistOrderStatus) {
    if (next === 'shipped' && !r.ship_date) setDlg({ kind: 'shipDate', ids: [r.id], min: r.order_date, current: null, thenShip: true })
    else void actions.runStatus([r.id], next)
  }
  function withSelection(run: (ids: string[]) => void) {
    const ids = [...selected]
    if (ids.length === 0) { toast.error(t('dist.sd.msg.selectOne')); return }
    run(ids)
  }
  function print(doc: DocKind) {
    withSelection(ids => { window.open(`/distributsiya/chop?doc=${doc}&date=${docDate}&ids=${ids.join(',')}`, '_blank') })
  }
  const toCashIn = (list: OrderRow[]): CashInOrder[] => list.filter(r => payable(r) && remainingOf(r) > 0).map(r => ({
    id: r.id, number: r.number, clientId: r.client_id, clientName: r.client?.name ?? '', remaining: remainingOf(r), expeditorId: r.expeditor_id,
  }))
  async function removeOrder(r: OrderRow) {
    setDeleting(true)
    const { error } = await db(createClient()).rpc('dist_delete_order', { p_id: r.id })
    setDeleting(false); setDlg(null)
    if (error) { toast.error(err(error)); return }
    toast.success(d.deleted)
    void load()
  }
  const cardHref = (r: OrderRow) => `/distributsiya/buyurtmalar/${r.id}`
  const editHref = (r: OrderRow) => `/distributsiya/buyurtmalar/${r.id}/tahrir`
  const editable = (r: OrderRow) => r.status === 'new'
  const open = (r: OrderRow) => r.status === 'new' || r.status === 'shipped'
  // SD "Частичный возврат": shipped (anyone) or delivered (owner / admin) sales.
  const canPartial = (r: OrderRow) => r.order_type === 'sale' && (r.status === 'shipped' || (r.status === 'delivered' && isAdmin))
  const canDelete = (r: OrderRow) => isAdmin && (r.status === 'new' || r.status === 'cancelled')
  const ic = 'h-5 w-5 text-gray-600 dark:text-gray-300'
  const red = 'text-red-600 dark:text-red-400'
  const partialItem = (r: OrderRow): MenuEntry => ({ key: 'partial', label: t('dist.sd.ret.partial'), icon: <CornerDownLeft className="h-5 w-5 text-red-600" />, className: red, onClick: () => setDlg({ kind: 'partial', order: r }) })

  function statusItems(r: OrderRow): MenuEntry[] {
    const items: MenuEntry[] = STATUS_NEXT[r.status].filter(s => !(r.status === 'delivered' && s === 'new' && !isAdmin)).map(s => {
      const Icon = STATUS_ICON[s]
      return { key: s, label: t(STATUS_LABEL[s]), icon: <Icon className="h-5 w-5" />, className: STATUS_TEXT[s], onClick: () => changeStatus(r, s) }
    })
    const extra: MenuEntry[] = []
    if (editable(r)) extra.push({ key: 'ship_date', label: t('dist.sd.menu.setShipDate'), icon: <CalendarRange className={ic} />, onClick: () => setDlg({ kind: 'shipDate', ids: [r.id], min: r.order_date, current: r.ship_date, thenShip: false }) })
    if (r.order_type === 'sale' && editable(r)) extra.push({ key: 'quick', label: t('dist.sd.row.quickEdit'), icon: <Pencil className={ic} />, onClick: () => setDlg({ kind: 'quick', order: r }) })
    if (editable(r)) extra.push({ key: 'edit', label: t('dist.sd.row.edit'), icon: <Pencil className={ic} />, onClick: () => router.push(editHref(r)) })
    if (canPartial(r)) extra.push(partialItem(r))
    if (extra.length > 0) extra[0] = { ...extra[0], separatorBefore: true }
    return [...items, ...extra, { key: 'history', label: t('dist.sd.row.history'), icon: <History className={ic} />, separatorBefore: true, onClick: () => setDlg({ kind: 'history', order: r }) }]
  }
  function rowItems(r: OrderRow): MenuEntry[] {
    const items: MenuEntry[] = [
      { key: 'expeditor', label: t('dist.sd.menu.attachExpeditor'), icon: <Paperclip className={ic} />, disabled: !open(r), onClick: () => setDlg({ kind: 'expeditor', ids: [r.id], current: r.expeditor_id }) },
      { key: 'ship_date', label: t('dist.sd.menu.setShipDate'), icon: <CalendarRange className={ic} />, disabled: !editable(r), onClick: () => setDlg({ kind: 'shipDate', ids: [r.id], min: r.order_date, current: r.ship_date, thenShip: false }) },
      { key: 'note', label: t('dist.sd.row.changeNote'), icon: <Pencil className={ic} />, onClick: () => setDlg({ kind: 'note', order: r }) },
      { key: 'comment', label: t('dist.sd.row.changeComment'), icon: <Pencil className={ic} />, onClick: () => setDlg({ kind: 'comment', order: r }) },
    ]
    if (r.order_type === 'sale' && editable(r)) items.push({ key: 'quick', label: t('dist.sd.row.quickEdit'), icon: <Pencil className={ic} />, onClick: () => setDlg({ kind: 'quick', order: r }) })
    if (editable(r)) items.push({ key: 'edit', label: t('dist.sd.row.edit'), icon: <Pencil className={ic} />, onClick: () => router.push(editHref(r)) })
    if (payable(r) && remainingOf(r) > 0) items.push({ key: 'cashIn', label: d.cashIn, icon: <Banknote className={ic} />, onClick: () => setCashIn(toCashIn([r])) })
    if (canPartial(r)) items.push(partialItem(r))
    if (r.order_type === 'sale' && r.status === 'delivered') items.push({ key: 'byOrder', label: t('dist.sd.ret.byOrder'), icon: <CornerDownLeft className="h-5 w-5 text-red-600" />, className: red, onClick: () => setDlg({ kind: 'byOrder', order: r }) })
    if (r.order_type === 'sale') items.push({ key: 'clone', label: t('dist.sd.row.clone'), icon: <Copy className={ic} />, onClick: () => router.push(`/distributsiya/buyurtmalar/yangi?copy=${r.id}`) })
    if (canDelete(r)) items.push({ key: 'delete', label: d.delete, icon: <Trash2 className="h-5 w-5 text-red-600" />, className: red, separatorBefore: true, onClick: () => setDlg({ kind: 'delete', order: r }) })
    return items
  }

  // ── Columns (SD default set first, the rest hidden until switched on) ────
  const money = (n: number) => formatPrice(n)
  const columns: Column[] = [
    { id: 'number', label: t('dist.sd.col.number'), hideable: false, sortValue: r => r.number, exportValue: r => r.number,
      render: r => <Link href={cardHref(r)} className={tableLinkCls}>{r.number}</Link> },
    { id: 'source', label: t('dist.sd.col.source'), sortValue: r => (r.source_order_id ? srcNumber.get(r.source_order_id) ?? 0 : 0), exportValue: r => (r.source_order_id ? srcNumber.get(r.source_order_id) ?? '' : ''),
      render: r => (r.source_order_id ? <Link href={`/distributsiya/buyurtmalar/${r.source_order_id}`} className={tableLinkCls}>{srcNumber.get(r.source_order_id) ?? '—'}</Link> : '') },
    { id: 'type', label: t('dist.sd.col.type'), sortValue: r => r.order_type, exportValue: r => t(TYPE_LABEL[r.order_type]),
      render: r => <span className={TYPE_TEXT[r.order_type]}>{t(TYPE_LABEL[r.order_type])}</span> },
    { id: 'status', label: t('dist.sd.col.status'), sortValue: r => DIST_STATUSES.indexOf(r.status), exportValue: r => t(STATUS_LABEL[r.status]),
      render: r => <StatusChip status={r.status} label={t(STATUS_LABEL[r.status])} items={statusItems(r)} /> },
    { id: 'agent', label: t('dist.sd.col.agent'), sortValue: r => nameOf.get(r.agent_id ?? '') ?? '', exportValue: r => nameOf.get(r.agent_id ?? '') ?? '',
      render: r => nameOf.get(r.agent_id ?? '') ?? '' },
    { id: 'client', label: t('dist.sd.col.client'), hideable: false, sortValue: r => r.client?.name ?? '', exportValue: r => r.client?.name ?? '',
      render: r => <Link href={clientHref(r.client_id)} title={r.client?.name ?? undefined} className={cn(tableLinkCls, 'block max-w-[220px] truncate whitespace-nowrap')}>{r.client?.name ?? '—'}</Link> },
    { id: 'balance', label: t('dist.sd.col.balance'), align: 'right', sortValue: balanceOf, exportValue: balanceOf,
      render: r => { const b = balanceOf(r); return <span className={b < 0 ? 'text-red-600 dark:text-red-400' : ''}>{money(b)}</span> } },
    { id: 'sum', label: t('dist.sd.col.sum'), align: 'right', sortValue: r => Number(r.total), exportValue: r => Number(r.total), render: r => money(Number(r.total)) },
    { id: 'paid', label: d.paid, align: 'right', sortValue: r => Number(r.paid_amount), exportValue: r => Number(r.paid_amount),
      render: r => (r.order_type === 'sale' && Number(r.paid_amount) > 0 ? money(Number(r.paid_amount)) : '') },
    { id: 'debt', label: d.remaining, align: 'right', sortValue: remainingOf, exportValue: remainingOf,
      render: r => { const v = remainingOf(r); return v > 0 ? <span className="text-red-600 dark:text-red-400">{money(v)}</span> : '' } },
    { id: 'orderDate', label: t('dist.sd.col.orderDate'), align: 'center', sortValue: r => `${r.order_date}|${r.created_at}`, exportValue: r => `${dmy(r.order_date)} ${timeOf(r.created_at)}`,
      render: r => <>{dmy(r.order_date)}<br /><span className="text-xs text-gray-500 dark:text-gray-400">{timeOf(r.created_at)}</span></> },
    { id: 'shipDate', label: t('dist.sd.col.shipDate'), align: 'center', sortValue: r => r.ship_date ?? '', exportValue: r => (r.ship_date ? dmy(r.ship_date) : ''),
      render: r => (r.ship_date ? dmy(r.ship_date) : '') },
    { id: 'expeditor', label: t('dist.sd.col.expeditor'), sortValue: r => nameOf.get(r.expeditor_id ?? '') ?? '', exportValue: r => nameOf.get(r.expeditor_id ?? '') ?? '',
      render: r => nameOf.get(r.expeditor_id ?? '') ?? '' },
    { id: 'warehouse', label: t('dist.sd.col.warehouse'), wrap: true, sortValue: r => whOf.get(r.warehouse_id) ?? '', exportValue: r => whOf.get(r.warehouse_id) ?? '',
      render: r => whOf.get(r.warehouse_id) ?? '' },
    { id: 'qty', label: t('dist.sd.col.qty'), align: 'right', sortValue: r => qtyByOrder.get(r.id) ?? 0, exportValue: r => qtyByOrder.get(r.id) ?? 0,
      render: r => formatQty(qtyByOrder.get(r.id) ?? 0) },
    { id: 'weight', label: d.weight, defaultVisible: false, align: 'right', sortValue: r => weightByOrder.get(r.id) ?? 0, exportValue: r => Math.round((weightByOrder.get(r.id) ?? 0) * 1000) / 1000,
      render: r => formatQty(weightByOrder.get(r.id) ?? 0) },
    { id: 'comment', label: t('dist.sd.col.comment'), wrap: true, sortValue: r => r.note ?? '', exportValue: r => r.note ?? '',
      render: r => (r.note
        ? <span className="inline-flex items-start gap-1"><span className="max-w-[220px] break-words">{r.note}</span>
            <button type="button" onClick={() => setDlg({ kind: 'comment', order: r })} aria-label={t('dist.sd.row.changeComment')} className="mt-0.5 text-gray-500 hover:text-gray-900 dark:hover:text-gray-100"><Pencil className="h-3.5 w-3.5" /></button></span>
        : <button type="button" onClick={() => setDlg({ kind: 'comment', order: r })} className="inline-flex items-center gap-1.5 font-medium text-[#00539b] dark:text-sky-400 hover:underline"><Pencil className="h-3.5 w-3.5" />{t('dist.sd.row.write')}</button>) },
    { id: 'note', label: t('dist.sd.col.note'), defaultVisible: false, sortValue: r => noteOf.get(r.note_id ?? '') ?? '', exportValue: r => noteOf.get(r.note_id ?? '') ?? '', render: r => noteOf.get(r.note_id ?? '') ?? '' },
    { id: 'priceType', label: t('dist.sd.col.priceType'), defaultVisible: false, sortValue: ptName, exportValue: ptName, render: ptName },
    { id: 'territory', label: t('dist.sd.col.territory'), defaultVisible: false, sortValue: r => terOf.get(r.client?.territory_id ?? '') ?? '', exportValue: r => terOf.get(r.client?.territory_id ?? '') ?? '', render: r => terOf.get(r.client?.territory_id ?? '') ?? '' },
    { id: 'clientCategory', label: t('dist.sd.col.clientCategory'), defaultVisible: false, sortValue: r => catOf.get(r.client?.category_id ?? '') ?? '', exportValue: r => catOf.get(r.client?.category_id ?? '') ?? '', render: r => catOf.get(r.client?.category_id ?? '') ?? '' },
    { id: 'phone', label: t('dist.sd.col.phone'), defaultVisible: false, sortValue: r => r.client?.phone ?? '', exportValue: r => r.client?.phone ?? '',
      render: r => (r.client?.phone ? <a href={`tel:${r.client.phone}`} className={tableLinkCls}>{r.client.phone}</a> : '') },
    { id: 'address', label: t('dist.sd.col.address'), defaultVisible: false, wrap: true, sortValue: r => r.client?.address ?? '', exportValue: r => r.client?.address ?? '', render: r => <span className="inline-block max-w-[240px] break-words">{r.client?.address ?? ''}</span> },
    { id: 'legalName', label: t('dist.sd.col.legalName'), defaultVisible: false, wrap: true, sortValue: r => r.client?.legal_name ?? '', exportValue: r => r.client?.legal_name ?? '', render: r => r.client?.legal_name ?? '' },
    { id: 'inn', label: t('dist.sd.col.inn'), defaultVisible: false, sortValue: r => r.client?.inn ?? '', exportValue: r => r.client?.inn ?? '', render: r => r.client?.inn ?? '' },
    { id: 'deliveredAt', label: t('dist.sd.col.deliveredAt'), defaultVisible: false, align: 'center', sortValue: r => r.delivered_at ?? '', exportValue: r => (r.delivered_at ? dateOf(r.delivered_at) : ''), render: r => (r.delivered_at ? dateOf(r.delivered_at) : '') },
    { id: 'cancelledAt', label: t('dist.sd.col.cancelledAt'), defaultVisible: false, align: 'center', sortValue: r => r.cancelled_at ?? '', exportValue: r => (r.cancelled_at ? dateOf(r.cancelled_at) : ''), render: r => (r.cancelled_at ? dateOf(r.cancelled_at) : '') },
    { id: 'createdBy', label: t('dist.sd.col.createdBy'), defaultVisible: false, sortValue: r => nameOf.get(r.created_by ?? '') ?? '', exportValue: r => nameOf.get(r.created_by ?? '') ?? '', render: r => nameOf.get(r.created_by ?? '') ?? '' },
    { id: 'updatedAt', label: t('dist.sd.col.updatedAt'), defaultVisible: false, align: 'center', sortValue: r => r.updated_at, exportValue: r => `${dateOf(r.updated_at)} ${timeOf(r.updated_at)}`, render: r => <>{dateOf(r.updated_at)}<br />{timeOf(r.updated_at)}</> },
    { id: 'partial', label: t('dist.sd.col.partial'), defaultVisible: false, align: 'right', sortValue: r => retByOrder.get(r.id) ?? 0, exportValue: r => -(retByOrder.get(r.id) ?? 0),
      render: r => {
        const v = retByOrder.get(r.id) ?? 0
        return v > 0 ? <b className="text-red-600 dark:text-red-400">{formatQty(-v)}</b> : v < 0 ? <b className="text-emerald-600 dark:text-emerald-400">+{formatQty(-v)}</b> : ''
      } },
  ]

  const settings = useTableSettings('dist-orders-sd2', columns, filterDefs)
  const colById = new Map(columns.map(c => [c.id, c]))
  const cols = settings.columns.filter(e => e.visible).map(e => colById.get(e.id)).filter((c): c is Column => !!c)

  const sorted = useMemo(() => {
    const get = columns.find(c => c.id === sort.id)?.sortValue
    if (!get) return filtered
    const dir = sort.dir === 'asc' ? 1 : -1
    return [...filtered].sort((a, b) => {
      const va = get(a), vb = get(b)
      if (typeof va === 'number' && typeof vb === 'number') return (va - vb) * dir
      return String(va ?? '').localeCompare(String(vb ?? ''), undefined, { numeric: true }) * dir
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps -- column getters follow the data they read
  }, [filtered, sort, balances, qtyByOrder, retByOrder, weightByOrder, srcNumber, nameOf, whOf, priceTypes])

  const pageKey = `${applied.n}|${JSON.stringify(f)}|${time.from}|${time.to}|${search}|${pageSize}|${sort.id}|${sort.dir}`
  const totalPages = Math.max(1, Math.ceil(sorted.length / pageSize))
  const page = Math.min(pageState.key === pageKey ? pageState.page : 1, totalPages)
  const setPage = (p: number) => setPageState({ key: pageKey, page: p })
  const paged = sorted.slice((page - 1) * pageSize, page * pageSize)

  const allOn = filtered.length > 0 && filtered.every(r => selected.has(r.id))
  const someOn = filtered.some(r => selected.has(r.id))
  const toggle = (id: string) => setSelected(prev => { const n = new Set(prev); if (n.has(id)) n.delete(id); else n.add(id); return n })

  const picked = rows.filter(r => selected.has(r.id))
  const sumOf = (type: DistOrderType, get: (r: OrderRow) => number) => picked.filter(r => r.order_type === type).reduce((a, r) => a + get(r), 0)
  const pickedWeight = picked.reduce((a, r) => a + (r.order_type === 'sale' ? weightByOrder.get(r.id) ?? 0 : 0), 0)
  const pickedDebt = picked.reduce((a, r) => a + remainingOf(r), 0)
  const totals = [
    { title: t('dist.sd.sum.selected'), value: String(picked.length), show: true },
    { title: t('dist.sd.sum.salesSum'), value: money(sumOf('sale', r => Number(r.total))), show: true },
    { title: t('dist.sd.sum.returnsSum'), value: money(sumOf('shelf_return', r => Number(r.total))), show: sumOf('shelf_return', r => Number(r.total)) !== 0 },
    { title: t('dist.sd.sum.salesQty'), value: formatQty(sumOf('sale', r => qtyByOrder.get(r.id) ?? 0)), show: true },
    { title: t('dist.sd.sum.returnsQty'), value: formatQty(sumOf('shelf_return', r => qtyByOrder.get(r.id) ?? 0)), show: sumOf('shelf_return', r => qtyByOrder.get(r.id) ?? 0) !== 0 },
    { title: d.weight, value: formatQty(pickedWeight), show: pickedWeight > 0 },
    { title: d.remaining, value: money(pickedDebt), show: pickedDebt > 0 },
  ].filter(x => x.show)

  function exportRows(scope: 'all' | 'selected') {
    const list = scope === 'selected' ? sorted.filter(r => selected.has(r.id)) : sorted
    void downloadXlsx('buyurtmalar', cols.map(c => c.label), list.map(r => cols.map(c => c.exportValue(r))), t('dist.sd.title'))
    setDlg(null)
  }

  const border = 'border-gray-200 dark:border-gray-800'
  const from = sorted.length === 0 ? 0 : (page - 1) * pageSize + 1
  const to = Math.min(page * pageSize, sorted.length)
  const pageNumbers = (() => {
    const start = Math.max(1, Math.min(page - 2, totalPages - 4))
    return Array.from({ length: Math.min(5, totalPages) }, (_, i) => start + i)
  })()

  return (
    <div className="space-y-4">
      {/* Title, date kind, period, load, filters */}
      <div className="flex flex-wrap items-center gap-2">
        <h1 className="sr-only">{t('dist.sd.title')}</h1>
        <select value={dateField} onChange={e => setDateField(e.target.value as 'order' | 'ship')}
          className="h-10 rounded border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 text-sm text-gray-900 dark:text-gray-100 outline-none focus:border-primary">
          <option value="order">{t('dist.sd.byOrderDate')}</option>
          <option value="ship">{t('dist.sd.byShipDate')}</option>
        </select>
        <DateRangeFilter value={range} onChange={v => { if (v) setRange(v) }} className="h-10 rounded border-gray-300 dark:border-gray-700" />
        <button type="button" onClick={() => setApplied(prev => ({ field: dateField, from: range.from, to: range.to, n: prev.n + 1 }))} disabled={loading} className={cn(brandBtnCls, 'h-10')}>
          {loading && <Loader2 className="h-4 w-4 animate-spin" />}{t('dist.sd.load')}
        </button>
        <button type="button" onClick={() => setFiltersOpen(true)} className={cn(outlineBtnCls, 'h-10 shadow-none', activeCount > 0 && 'border-primary text-primary')}>
          <SlidersHorizontal className="h-4 w-4" />{fd.filters}
          {activeCount > 0 && <span className="rounded-full bg-primary px-1.5 text-xs font-semibold leading-5 text-primary-foreground">{activeCount}</span>}
        </button>
      </div>
      {filtersOpen && (
        <FiltersDialog open onClose={() => setFiltersOpen(false)}
          defs={filterDefs.map(x => ({ id: x.id, label: x.label }))}
          options={filterOptions as Record<string, FilterOption[]>}
          value={f as FilterValues} time={time}
          onApply={(v, tm) => { setF(v as Filters); setTime(tm) }}
          toneOf={(id, v) => (id === 'status' ? STATUS_PILL[v as DistOrderStatus] : undefined)} />
      )}

      {/* Active filters as removable chips */}
      {filtersActive && (
        <div className="flex flex-wrap items-center gap-1.5">
          {chips.map(c => (
            <span key={c.key} className="inline-flex items-center gap-1 rounded-full bg-primary/10 py-1 pl-3 pr-1 text-xs font-medium text-primary">
              <span className="max-w-[260px] truncate">{c.label}</span>
              <button type="button" onClick={c.clear} aria-label={`${fd.clear}: ${c.label}`} className="flex h-5 w-5 items-center justify-center rounded-full hover:bg-primary/15">
                <X className="h-3.5 w-3.5" />
              </button>
            </span>
          ))}
          <button type="button" onClick={() => { setF({}); setTime({ from: '', to: '' }) }} className="px-1 text-xs text-gray-500 underline underline-offset-2 hover:text-gray-900 dark:text-gray-400 dark:hover:text-gray-100">
            {fd.clear}
          </button>
        </div>
      )}

      {/* Toolbar */}
      <div className="flex flex-wrap items-center gap-2">
        <ToolbarMenu label={t('dist.sd.menu.add')} icon={<FilePlus2 className="h-4 w-4" />} items={[
          { key: 'new', label: t('dist.sd.menu.newOrder'), onClick: () => router.push('/distributsiya/buyurtmalar/yangi') },
          { key: 'ret', label: t('dist.sd.menu.shelfReturn'), onClick: () => router.push('/distributsiya/buyurtmalar/yangi?type=shelf_return') },
        ]} />
        <ToolbarMenu label={t('dist.sd.menu.invoices')} icon={<FileText className="h-4 w-4" />}>
          {DOC_GROUPS.map(g => (
            <DropdownMenuSub key={g.key}>
              <DropdownMenuSubTrigger className="min-h-10 gap-3 px-3 py-2 text-sm">{t(g.label)}</DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="min-w-64 rounded py-2">
                {g.docs.map(doc => (
                  <DropdownMenuItem key={doc} onClick={() => print(doc)} className="min-h-10 px-3 py-2 text-sm">{t(DOC_LABEL[doc])}</DropdownMenuItem>
                ))}
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          ))}
          <DropdownMenuSeparator />
          <DropdownMenuItem onClick={() => setDlg({ kind: 'docDate' })} className="min-h-10 flex-col items-start gap-0 px-3 py-2 text-sm">
            <span className="text-primary">{t('dist.sd.inv.docDate')}</span>
            <span className="text-xs text-gray-500 dark:text-gray-400">{dmy(docDate)}</span>
          </DropdownMenuItem>
        </ToolbarMenu>
        <ToolbarMenu label={t('dist.sd.menu.group')} icon={<ListChecks className="h-4 w-4" />} disabled={busy} items={[
          { key: 'status', label: t('dist.sd.menu.changeStatus'), iconRight: <Pencil className={ic} />, onClick: () => withSelection(ids => setDlg({ kind: 'status', ids })) },
          { key: 'expeditor', label: t('dist.sd.menu.attachExpeditor'), iconRight: <Paperclip className={ic} />, onClick: () => withSelection(ids => setDlg({ kind: 'expeditor', ids, current: null })) },
          { key: 'ship_date', label: t('dist.sd.menu.setShipDate'), iconRight: <CalendarRange className={ic} />, onClick: () => withSelection(ids => setDlg({ kind: 'shipDate', ids, min: null, current: null, thenShip: false })) },
          { key: 'cashIn', label: d.cashIn, iconRight: <Banknote className={ic} />, onClick: () => withSelection(ids => setCashIn(toCashIn(rows.filter(r => ids.includes(r.id))))) },
        ]} />
        <ToolbarMenu label={t('dist.sd.menu.reports')} icon={<ChartNoAxesCombined className="h-4 w-4" />}>
          <DropdownMenuItem onClick={() => setShowTotals(!showTotals)} closeOnClick={false} className="min-h-10 cursor-pointer gap-3 px-3 py-2 text-sm">
            <input type="checkbox" readOnly checked={showTotals} className="pointer-events-none h-[18px] w-[18px] accent-primary" />
            <span className="whitespace-nowrap">{t('dist.sd.menu.showTotals')}</span>
          </DropdownMenuItem>
        </ToolbarMenu>

        <div className="relative ml-auto w-full max-w-[300px]">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-500" />
          <input value={search} onChange={e => setSearch(e.target.value)} placeholder={t('dist.sd.f.search')}
            className="h-9 w-full rounded border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-900 pl-9 pr-3 text-sm text-gray-900 dark:text-gray-100 outline-none placeholder:text-gray-400 focus:border-primary" />
        </div>
        <div className="flex">
          <PlainMenu align="end" triggerClassName={cn(outlineBtnCls, 'rounded-r-none')}
            trigger={<>{t('dist.sd.page.showBy').replace('{n}', String(pageSize))}<ChevronDown className="h-4 w-4" /></>}
            items={PAGE_SIZES.map(n => ({ key: String(n), label: String(n), className: n === pageSize ? 'font-semibold text-primary' : '', onClick: () => setPageSize(n) }))} />
          <button type="button" onClick={() => setSettingsOpen(true)} aria-label={t('dist.sd.f.columns')} title={t('dist.sd.f.columns')} className={cn(outlineBtnCls, '-ml-px w-10 justify-center rounded-l-none px-0')}>
            <Columns3 className="h-5 w-5" />
          </button>
        </div>
        <button type="button" onClick={() => setDlg({ kind: 'export' })} className={outlineBtnCls}>Excel <Download className="h-4 w-4" /></button>
      </div>

      {/* Table */}
      <div ref={gridRef} style={gridMax ? { maxHeight: gridMax } : undefined} className={cn('show-scrollbar overflow-auto border bg-white dark:bg-gray-900', border)}>
        {/* separate borders: collapsed ones do not travel with the sticky header and actions cells */}
        <table className="w-full border-separate border-spacing-0 text-sm text-gray-800 dark:text-gray-200">
          <thead>
            <tr className="h-[56px] text-gray-900 dark:text-gray-100">
              <th className={cn('sticky top-0 z-20 w-11 border-b bg-gray-50 px-2 text-center dark:bg-gray-800', border)}>
                <BrandCheckbox label={t('dist.list.selectAll')} checked={allOn} indeterminate={someOn} onChange={() => setSelected(allOn ? new Set() : new Set(filtered.map(r => r.id)))} />
              </th>
              {cols.map(c => {
                const active = sort.id === c.id
                const SortIcon = !active ? ArrowUpDown : sort.dir === 'asc' ? ArrowUpNarrowWide : ArrowDownWideNarrow
                return (
                  <th key={c.id} onClick={c.sortValue ? () => setSort(prev => ({ id: c.id, dir: prev.id === c.id && prev.dir === 'asc' ? 'desc' : 'asc' })) : undefined}
                    className={cn('sticky top-0 z-20 border-b border-l bg-gray-50 px-4 py-2 text-left align-middle font-bold dark:bg-gray-800', border, c.sortValue && 'cursor-pointer select-none')}>
                    <span className="flex items-center gap-2">
                      <span className="leading-tight">{c.label}</span>
                      {c.sortValue && <SortIcon className={cn('h-4 w-4 shrink-0', active ? 'text-gray-900 dark:text-gray-100' : 'text-[#BABABA]')} />}
                    </span>
                  </th>
                )
              })}
              <th className={cn('sticky right-0 top-0 z-30 w-[88px] border-b border-l bg-gray-50 dark:bg-gray-800', border)}><span className="sr-only">{t('dist.sd.col.actions')}</span></th>
            </tr>
          </thead>
          <tbody>
            {!loading && paged.map(r => {
              const on = selected.has(r.id)
              return (
                <tr key={r.id} className={cn('group h-[56px]', on ? 'bg-[#E6EFF5] dark:bg-[#1e2538]' : 'hover:bg-[#F2F2F2] dark:hover:bg-gray-800')}>
                  <td className={cn('border-b px-2 text-center', border)}>
                    <BrandCheckbox label={t('dataTable.selectRow')} checked={on} onChange={() => toggle(r.id)} />
                  </td>
                  {cols.map(c => (
                    <td key={c.id} className={cn('border-b border-l px-4 py-2 align-middle', border, !c.wrap && 'whitespace-nowrap', c.align === 'right' && 'text-right tabular-nums', c.align === 'center' && 'text-center tabular-nums')}>
                      {c.render(r)}
                    </td>
                  ))}
                  <td className={cn('sticky right-0 z-10 border-b border-l px-2', border, on ? 'bg-[#E6EFF5] dark:bg-[#1e2538]' : 'bg-white dark:bg-gray-900 group-hover:bg-[#F2F2F2] dark:group-hover:bg-gray-800')}>
                    <div className="flex items-center justify-center gap-1">
                      {editable(r) && (
                        <Link href={editHref(r)} aria-label={t('dist.sd.row.edit')} title={t('dist.sd.row.edit')} className="flex h-8 w-8 items-center justify-center rounded-full text-primary hover:bg-black/5 dark:hover:bg-white/10">
                          <Pencil className="h-4 w-4" />
                        </Link>
                      )}
                      <PlainMenu ariaLabel={t('dist.sd.col.actions')} items={rowItems(r)}
                        triggerClassName="flex h-8 w-8 items-center justify-center rounded-full text-gray-800 dark:text-gray-200 hover:bg-black/5 dark:hover:bg-white/10"
                        trigger={<EllipsisVertical className="h-5 w-5" />} />
                    </div>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
        {loading && <div className="flex h-40 items-center justify-center"><Loader2 className="h-6 w-6 animate-spin text-primary" /></div>}
        {!loading && sorted.length === 0 && (
          <div className="flex h-40 items-center justify-center gap-2 text-gray-500 dark:text-gray-400"><FileWarning className="h-5 w-5" />{t('dist.sd.f.noData')}</div>
        )}
      </div>

      {/* Pagination */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="text-xs text-gray-600 dark:text-gray-400">
          <p>{t('dist.sd.page.showing').replace('{from}', String(from)).replace('{to}', String(to)).replace('{total}', String(sorted.length))}</p>
          {selected.size > 0 && <p>{t('dist.sd.page.selectedN').replace('{n}', String(selected.size))}</p>}
        </div>
        {totalPages > 1 && (
          <div className="flex items-center gap-1">
            <button type="button" disabled={page === 1} onClick={() => setPage(page - 1)} aria-label="prev" className="flex h-8 w-8 items-center justify-center rounded-full text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-800 disabled:opacity-30"><ChevronLeft className="h-4 w-4" /></button>
            {pageNumbers.map(p => (
              <button key={p} type="button" onClick={() => setPage(p)}
                className={cn('flex h-8 min-w-8 items-center justify-center rounded-full px-2 text-sm tabular-nums', p === page ? 'bg-gray-200 dark:bg-gray-700 font-semibold text-gray-900 dark:text-gray-100' : 'text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-800')}>{p}</button>
            ))}
            <button type="button" disabled={page === totalPages} onClick={() => setPage(page + 1)} aria-label="next" className="flex h-8 w-8 items-center justify-center rounded-full text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-800 disabled:opacity-30"><ChevronRight className="h-4 w-4" /></button>
          </div>
        )}
      </div>

      {/* Floating totals of the selection (SD "Показать общий итог") */}
      {showTotals && picked.length > 0 && (
        <div ref={totalsRef} className="pointer-events-none sticky bottom-0 z-30 flex justify-center">
          <div className="pointer-events-auto flex gap-6 overflow-x-auto bg-[#212121] px-8 py-3">
            {totals.map(x => (
              <div key={x.title}>
                <p className="whitespace-nowrap text-xl font-bold leading-7 text-white tabular-nums">{x.value}</p>
                <p className="whitespace-nowrap text-sm font-bold text-[#FF5252]">{x.title}</p>
              </div>
            ))}
          </div>
        </div>
      )}

      {busy && <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/20"><Loader2 className="h-12 w-12 animate-spin text-primary" /></div>}

      <StatusDialog open={dlg?.kind === 'status'} busy={busy} onClose={() => setDlg(null)}
        onSave={status => { if (dlg?.kind === 'status') closeAfter(actions.runStatus(dlg.ids, status)) }} />
      <ExpeditorDialog open={dlg?.kind === 'expeditor'} expeditors={expeditors} current={dlg?.kind === 'expeditor' ? dlg.current : null} busy={busy} onClose={() => setDlg(null)}
        onSave={(expeditorId, saveForClient) => { if (dlg?.kind === 'expeditor') closeAfter(actions.runGroup(dlg.ids, 'expeditor', { expeditor_id: expeditorId, write_client: saveForClient }, t('dist.sd.msg.done'))) }} />
      <ShipDateDialog open={dlg?.kind === 'shipDate'} min={dlg?.kind === 'shipDate' ? dlg.min : null} current={dlg?.kind === 'shipDate' ? dlg.current : null} busy={busy} onClose={() => setDlg(null)}
        onSave={date => {
          if (dlg?.kind !== 'shipDate') return
          if (dlg.thenShip) closeAfter(actions.runStatus(dlg.ids, 'shipped', { ship_date: date }))
          else closeAfter(actions.runGroup(dlg.ids, 'ship_date', { ship_date: date }, t('dist.sd.msg.shipDateSet')))
        }} />
      <CommentDialog open={dlg?.kind === 'comment'} initial={dlg?.kind === 'comment' ? dlg.order.note ?? '' : ''} busy={busy} onClose={() => setDlg(null)}
        onSave={text => { if (dlg?.kind === 'comment') closeAfter(actions.runGroup([dlg.order.id], 'note', { note_id: dlg.order.note_id, note: text }, t('dist.sd.msg.done'))) }} />
      <NoteDialog open={dlg?.kind === 'note'} notes={notes} current={dlg?.kind === 'note' ? dlg.order.note_id : null} busy={busy} onClose={() => setDlg(null)}
        onSave={noteId => { if (dlg?.kind === 'note') closeAfter(actions.runGroup([dlg.order.id], 'note', { note_id: noteId }, t('dist.sd.msg.done'))) }} />
      <QuickEditDialog order={dlg?.kind === 'quick' ? dlg.order : null} onClose={() => setDlg(null)} onSaved={() => { toast.success(t('dist.sd.msg.done')); void load() }} />
      <HistorySheet order={dlg?.kind === 'history' ? dlg.order : null} staff={staff} onClose={() => setDlg(null)} />
      <PartialReturnDialog order={dlg?.kind === 'partial' ? dlg.order : null} onClose={() => setDlg(null)} onSaved={() => { toast.success(t('dist.sd.msg.done')); void load() }} />
      <ReturnByOrderDialog order={dlg?.kind === 'byOrder' ? dlg.order : null} onClose={() => setDlg(null)}
        onCreated={(id, number) => { setDlg(null); toast.success(`${t('dist.sd.ret.created')} №${number}`); router.push(`/distributsiya/buyurtmalar/${id}`) }} />
      <ConfirmDialog open={dlg?.kind === 'delete'} title={d.deleteTitle} text={dlg?.kind === 'delete' ? d.deleteText.replace('{n}', String(dlg.order.number)) : ''}
        confirmLabel={d.delete} busy={deleting} onClose={() => setDlg(null)} onConfirm={() => { if (dlg?.kind === 'delete') void removeOrder(dlg.order) }} />
      <CashInDialog orders={cashIn} onClose={() => setCashIn(null)} onDone={() => { void load() }} />
      <ShipDateDialog open={dlg?.kind === 'docDate'} title={t('dist.sd.inv.pickDocDate')} current={docDate} busy={false} onClose={() => setDlg(null)}
        onSave={date => { setDocDate(date); setDlg(null) }} />
      <ExportDialog open={dlg?.kind === 'export'} hasSelection={selected.size > 0} onClose={() => setDlg(null)} onDownload={exportRows} />
      <ErrorsDialog title={actions.errors.title} items={actions.errors.items} onClose={actions.clearErrors} />
      <TableSettingsDialog open={settingsOpen} onOpenChange={setSettingsOpen} settings={settings}
        columns={columns.map(c => ({ id: c.id, label: c.label, locked: c.hideable === false }))}
        filters={filterDefs.map(x => ({ id: x.id, label: x.label }))} />
    </div>
  )
}
