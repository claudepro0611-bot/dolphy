'use client'

// Distributsiya documents, laid out after the Sales Doctor "Накладные" templates
// Dobroe uses: Накладная (per order), Сводная накладная складчика (warehouse
// keeper), Загрузочный лист (per agent), Товарно-транспортная накладная and
// Реестр. Opened in a new tab as /distributsiya/chop?doc=&date=&ids=; prints
// as HTML (A4) and downloads as Excel (every [data-sheet] block is a sheet).

import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { Download, Loader2, Printer } from 'lucide-react'
import { createClient } from '@/lib/supabase/client'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import type { TranslationKey } from '@/lib/i18n/translations'
import {
  db, fetchBalances, fetchGroups, fetchPriceTypes, fetchRefs, fetchStaff, fetchWarehouses, tashkentToday, type DistOrderStatus, type DistOrderType,
} from '@/lib/distribution'
import { useOrdersDict, useUnitLabel } from '@/components/distribution/orders/strings'

export type DocKind = 'invoice' | 'warehouse' | 'loading' | 'ttn' | 'registry'
export const DOC_LABEL: Record<DocKind, TranslationKey> = {
  invoice: 'dist.sd.inv.invoice', warehouse: 'dist.sd.inv.warehouse', loading: 'dist.sd.inv.loading', ttn: 'dist.sd.inv.ttn', registry: 'dist.sd.inv.registry',
}
const LANDSCAPE: DocKind[] = ['loading', 'registry']

/** price = net unit price (sum = qty * price); base = list price, discount in %, bonus = free goods line. */
interface PLine {
  id: string; name: string; code: string; unit: string; weight: number; category: string; qty: number; price: number; sum: number
  base: number; discount: number; bonus: boolean
}
const hasDiscount = (lines: PLine[]) => lines.some(l => l.bonus || l.discount > 0)
const weightOf = (lines: PLine[]) => lines.reduce((a, l) => a + l.qty * l.weight, 0)
interface POrder {
  id: string; number: number; status: DistOrderStatus; type: DistOrderType; orderDate: string; shipDate: string | null; note: string
  client: string; legal: string; contact: string; phone: string; address: string; landmark: string; territory: string; balance: number
  agentId: string; agent: string; agentPhone: string; expeditor: string; expeditorPhone: string; vehicle: string
  warehouse: string; priceType: string; lines: PLine[]
}

const TZ = 'Asia/Tashkent'
const dmy = (ymd: string) => ymd.slice(0, 10).split('-').reverse().join('.')
const dmyOf = (iso: string) => new Date(iso).toLocaleDateString('ru-RU', { timeZone: TZ })
/** SD formatNumber(x, 2, ' ', ','): 1 234,50 */
const num = (n: number, digits = 2) => new Intl.NumberFormat('ru-RU', { minimumFractionDigits: digits, maximumFractionDigits: digits }).format(n || 0).replace(/ /g, ' ')
const qty = (n: number) => new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 3 }).format(n || 0).replace(/ /g, ' ')
const byName = (a: PLine, b: PLine) => a.name.localeCompare(b.name) || Number(a.bonus) - Number(b.bonus)
const byCategory = (a: PLine, b: PLine) => a.category.localeCompare(b.category) || a.name.localeCompare(b.name)

/**
 * Lines of many orders summed per product: bonus goods leave the warehouse too,
 * so their quantity is added to the product (their amount is 0).
 */
function aggregate(lines: PLine[]): PLine[] {
  const m = new Map<string, PLine>()
  for (const l of lines) {
    const e = m.get(l.id)
    if (e) {
      e.qty += l.qty; e.sum += l.sum
      if (e.bonus && !l.bonus) { e.price = l.price; e.base = l.base; e.discount = l.discount; e.bonus = false }
    } else m.set(l.id, { ...l })
  }
  return [...m.values()]
}
function groupBy<T>(list: T[], key: (x: T) => string): [string, T[]][] {
  const m = new Map<string, T[]>()
  for (const x of list) { const k = key(x); m.set(k, [...(m.get(k) ?? []), x]) }
  return [...m.entries()]
}
async function inChunks<T>(ids: string[], run: (part: string[]) => Promise<T[]>): Promise<T[]> {
  const out: T[] = []
  for (let i = 0; i < ids.length; i += 100) out.push(...await run(ids.slice(i, i + 100)))
  return out
}

// Table cells (borders, colours and sizes follow the SD templates; values carry
// data-t / data-v so the Excel copy gets real numbers).
const B = 'border border-black px-1.5 py-0.5 align-middle'
const N = ({ v, children, className = '' }: { v: number; children?: ReactNode; className?: string }) => (
  <td data-t="n" data-v={v} className={`${B} text-right tabular-nums ${className}`}>{children ?? num(v)}</td>
)

export function PrintDocs() {
  const { t } = useLanguage()
  const dict = useOrdersDict()
  const [doc, setDoc] = useState<DocKind>('invoice')
  const [date, setDate] = useState(tashkentToday())
  const [company, setCompany] = useState('')
  const [orders, setOrders] = useState<POrder[]>([])
  const [ready, setReady] = useState(false)

  useEffect(() => {
    void (async () => {
      const sp = new URLSearchParams(window.location.search)
      const d = sp.get('doc') ?? sp.get('mode') ?? 'invoice'
      setDoc(d === 'picking' ? 'warehouse' : (['invoice', 'warehouse', 'loading', 'ttn', 'registry'] as string[]).includes(d) ? d as DocKind : 'invoice')
      const dt = sp.get('date')
      if (dt && /^\d{4}-\d{2}-\d{2}$/.test(dt)) setDate(dt)
      const ids = (sp.get('ids') ?? '').split(',').filter(Boolean).slice(0, 1000)
      const s = createClient()
      type ORow = {
        id: string; number: number; status: DistOrderStatus; order_type: DistOrderType; order_date: string; ship_date: string | null; note: string | null
        client_id: string; agent_id: string | null; expeditor_id: string | null; warehouse_id: string; price_type_id: string | null
        client: { name: string; phone: string | null; address: string | null; legal_name: string | null; contact_person: string | null; landmark: string | null; territory_id: string | null } | null
      }
      type IRow = { id: string; order_id: string; product_id: string; qty: number; return_qty: number; price: number
        base_price: number | null; discount_pct: number | null; is_bonus: boolean | null
        product: { name: string; code: string | null; unit: string; weight_kg: number; group_id: string | null } | null }
      const [os, items, staff, co, pts, whs, ters, groups, bal] = await Promise.all([
        inChunks(ids, async part => ((await db(s).from('dist_orders').select('id, number, status, order_type, order_date, ship_date, note, client_id, agent_id, expeditor_id, warehouse_id, price_type_id, client:dist_clients(name, phone, address, legal_name, contact_person, landmark, territory_id)').in('id', part)).data ?? []) as ORow[]),
        inChunks(ids, async part => ((await db(s).from('dist_order_items').select('id, order_id, product_id, qty, return_qty, price, base_price, discount_pct, is_bonus, product:dist_products(name, code, unit, weight_kg, group_id)').in('order_id', part)).data ?? []) as IRow[]),
        fetchStaff(s),
        db(s).from('companies').select('name').maybeSingle(),
        fetchPriceTypes(s),
        fetchWarehouses(s),
        fetchRefs(s, 'dist_territories'),
        fetchGroups(s),
        fetchBalances(s),
      ])
      const staffOf = new Map(staff.map(x => [x.userId, x]))
      const whOf = new Map(whs.map(x => [x.id, x.name]))
      const terOf = new Map(ters.map(x => [x.id, x.name]))
      const groupOf = new Map(groups.map(x => [x.id, x.name]))
      const noCat = t('dist.sd.dlg.noCategory')
      const statusOf = new Map(os.map(o => [o.id, o.status]))
      const defaultType = pts.find(p => p.kind === 'sale' && p.isDefault)?.name ?? dict.defaultPrice
      const linesOf = new Map<string, PLine[]>()
      for (const i of items) {
        // What goes / went to the client: loaded minus the partial return (SD "count"); a fully returned order nothing.
        const st = statusOf.get(i.order_id)
        const eff = st === 'returned' || st === 'cancelled' ? 0 : Number(i.qty) - Number(i.return_qty)
        const line: PLine = {
          id: i.product_id, name: i.product?.name ?? '—', code: i.product?.code ?? '', unit: i.product?.unit ?? '', weight: Number(i.product?.weight_kg ?? 0),
          category: groupOf.get(i.product?.group_id ?? '') ?? noCat, qty: eff, price: Number(i.price), sum: Math.round(eff * Number(i.price) * 100) / 100,
          base: Number(i.base_price ?? i.price), discount: Number(i.discount_pct ?? 0), bonus: !!i.is_bonus,
        }
        if (line.qty > 0) linesOf.set(i.order_id, [...(linesOf.get(i.order_id) ?? []), line])
      }
      setOrders(os.map(o => {
        const c = o.client; const a = staffOf.get(o.agent_id ?? ''); const e = staffOf.get(o.expeditor_id ?? '')
        return {
          id: o.id, number: o.number, status: o.status, type: o.order_type, orderDate: o.order_date, shipDate: o.ship_date, note: o.note ?? '',
          client: c?.name || c?.legal_name || '', legal: c?.legal_name ?? '', contact: c?.contact_person ?? '', phone: c?.phone ?? '',
          address: c?.address ?? '', landmark: c?.landmark ?? '', territory: terOf.get(c?.territory_id ?? '') ?? '', balance: -(bal.get(o.client_id) ?? 0),
          agentId: o.agent_id ?? '', agent: a?.fullName ?? '', agentPhone: a?.phone ?? '', expeditor: e?.fullName ?? '', expeditorPhone: e?.phone ?? '', vehicle: e?.vehicle ?? '',
          warehouse: whOf.get(o.warehouse_id) ?? '', priceType: o.price_type_id ? pts.find(p => p.id === o.price_type_id)?.name ?? '' : defaultType,
          lines: (linesOf.get(o.id) ?? []).sort(byName),
        }
      }).sort((x, y) => x.number - y.number))
      setCompany((co.data as { name: string } | null)?.name ?? '')
      setReady(true)
    })()
    // eslint-disable-next-line react-hooks/exhaustive-deps -- loaded once per opened tab
  }, [])

  // Loading / delivery documents leave out cancelled and fully returned orders (SD: status 4, 5).
  const live = useMemo(() => orders.filter(o => o.status !== 'cancelled' && o.status !== 'returned'), [orders])
  const docDate = dmy(date)
  const title = t(DOC_LABEL[doc])

  async function downloadExcel() {
    const XLSX = await import('xlsx')
    const wb = XLSX.utils.book_new()
    const used = new Set<string>()
    const blocks = Array.from(document.querySelectorAll<HTMLElement>('[data-sheet]'))
    blocks.forEach((block, i) => {
      const tables = Array.from(block.querySelectorAll('table'))
      if (tables.length === 0) return
      // One sheet per block; several tables (one per order) stack with a blank row between them.
      const ws = XLSX.utils.table_to_sheet(tables[0], { raw: true })
      for (const table of tables.slice(1)) {
        const end = XLSX.utils.decode_range(ws['!ref'] ?? 'A1').e.r
        XLSX.utils.sheet_add_dom(ws, table, { origin: { r: end + 2, c: 0 }, raw: true })
      }
      const widths = (block.dataset.widths ?? '').split(',').filter(Boolean).map(Number)
      if (widths.length) ws['!cols'] = widths.map(wch => ({ wch }))
      let name = (block.dataset.sheet || `${i + 1}`).replace(/[\\/?*[\]:]/g, ' ').slice(0, 31) || `${i + 1}`
      while (used.has(name)) name = `${name.slice(0, 28)} ${i + 1}`
      used.add(name)
      XLSX.utils.book_append_sheet(wb, ws, name)
    })
    XLSX.writeFile(wb, `${title}_${date}.xlsx`)
  }

  if (!ready) return <div className="flex h-60 items-center justify-center"><Loader2 className="h-6 w-6 animate-spin text-gray-400" /></div>

  return (
    <div className="min-h-screen bg-white text-black">
      <style>{`
        @page { size: A4 ${LANDSCAPE.includes(doc) ? 'landscape' : 'portrait'}; margin: 8mm; }
        @media print { .no-print { display: none !important; } .sheet { padding: 0 !important; } }
        .sheet, .sheet * { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
        .sheet table { border-collapse: collapse; }
        .keep { break-inside: avoid; }
        .page-break { break-after: page; }
      `}</style>
      <div className="no-print sticky top-0 z-10 flex flex-wrap items-center gap-3 border-b border-gray-200 bg-white px-6 py-3">
        <button type="button" onClick={() => window.print()} className="inline-flex h-9 items-center gap-2 rounded bg-primary px-4 text-sm font-medium text-primary-foreground hover:bg-primary/90">
          <Printer className="h-4 w-4" />{t('dist.sd.print.print')}
        </button>
        <button type="button" onClick={() => { void downloadExcel() }} className="inline-flex h-9 items-center gap-2 rounded border border-gray-300 px-4 text-sm font-medium text-gray-700 hover:bg-gray-50">
          <Download className="h-4 w-4" />{t('dist.sd.print.excel')}
        </button>
        <span className="text-sm font-semibold">{title}</span>
        <span className="text-sm text-gray-500">{t('dist.sd.inv.docDate')}: {docDate} · {t('dist.sd.print.ordersCount').replace('{n}', String(orders.length))}</span>
      </div>
      <div className="sheet px-6 py-4 text-[12px] leading-snug" style={{ fontFamily: 'Calibri, Arial, sans-serif' }}>
        {orders.length === 0 && <p className="py-10 text-center text-gray-500">{t('dist.sd.print.empty')}</p>}
        {orders.length > 0 && doc === 'invoice' && <InvoiceDoc orders={orders} company={company} docDate={docDate} />}
        {orders.length > 0 && doc === 'warehouse' && <WarehouseDoc orders={live} docDate={docDate} />}
        {orders.length > 0 && doc === 'loading' && <LoadingDoc orders={live} />}
        {orders.length > 0 && doc === 'ttn' && <TtnDoc orders={live} docDate={docDate} />}
        {orders.length > 0 && doc === 'registry' && <RegistryDoc orders={live} docDate={docDate} />}
      </div>
    </div>
  )
}

/** SD "Накладная": one block per order. */
function InvoiceDoc({ orders, company, docDate }: { orders: POrder[]; company: string; docDate: string }) {
  const { t } = useLanguage()
  const dict = useOrdersDict()
  const unitLabel = useUnitLabel()
  const side = 'border-x border-black px-1.5 py-0.5'
  const anyDisc = orders.some(o => hasDiscount(o.lines))
  return (
    <div data-sheet={t('dist.sd.inv.invoice')} data-widths={anyDisc ? '5,38,12,14,10,18' : '5,42,12,14,18'} className="space-y-6">
      {orders.map(o => {
        const items = o.lines
        // Orders with a discount or bonus goods get the list price and a "Discount %" column; price stays net in the sum.
        const disc = hasDiscount(items)
        const span = disc ? 6 : 5
        const discountSum = items.reduce((a, l) => a + (l.bonus ? 0 : Math.max(l.qty * l.base - l.sum, 0)), 0)
        const bonusSum = items.reduce((a, l) => a + (l.bonus ? l.qty * l.base : 0), 0)
        const head = (text: ReactNode, bold = false, top = false) => (
          <tr><td colSpan={span} className={`${side} ${bold ? 'font-bold' : ''} ${top ? 'border-t' : ''}`}>{text}</td></tr>
        )
        const address = [o.territory, o.address, o.landmark].filter(Boolean).join(', ')
        return (
          <table key={o.id} className="keep w-full max-w-[720px] text-[12px]">
            {disc
              ? <colgroup><col style={{ width: '5%' }} /><col style={{ width: '41%' }} /><col style={{ width: '12%' }} /><col style={{ width: '14%' }} /><col style={{ width: '10%' }} /><col style={{ width: '18%' }} /></colgroup>
              : <colgroup><col style={{ width: '5%' }} /><col style={{ width: '49%' }} /><col style={{ width: '13%' }} /><col style={{ width: '15%' }} /><col style={{ width: '18%' }} /></colgroup>}
            <tbody>
              {head(`${o.type === 'shelf_return' ? t('dist.sd.print.shelfReturn') : t('dist.sd.print.order')} ${t('dist.sd.print.numberDate').replace('{number}', String(o.number)).replace('{date}', docDate)}`, true, true)}
              {head(`${t('dist.sd.print.supplier')}: ${company}`)}
              {head(`${t('dist.sd.print.client')}: ${o.client}`, true)}
              {head(`${t('dist.sd.print.contact')}: ${o.contact}`)}
              {head(`${t('dist.sd.print.address')}: ${address}`)}
              {head(`${t('dist.sd.print.phone')}: ${o.phone}`)}
              {head(`${t('dist.sd.print.agent')}: ${o.agent}${o.agentPhone ? ` (${o.agentPhone})` : ''}`)}
              {head(`${t('dist.sd.print.expeditor')}: ${o.expeditor}${o.expeditorPhone ? ` (${o.expeditorPhone})` : ''}`)}
              {head(`${t('dist.sd.print.paymentType')}: ${o.priceType}`)}
              {head(`${t('dist.sd.print.balance')}: ${num(Math.round(o.balance), 0)}`, true)}
              <tr className="bg-[#d3d3d3] font-bold">
                <td className={`${B} text-center`}>№</td>
                <td className={B}>{t('dist.sd.print.name')}</td>
                <td className={`${B} text-right`}>{t('dist.sd.print.qty')}</td>
                <td className={`${B} text-right`}>{t('dist.sd.print.price')}</td>
                {disc && <td className={`${B} text-right`}>{dict.discountPct}</td>}
                <td className={`${B} text-right`}>{t('dist.sd.print.sum')}</td>
              </tr>
              {items.map((l, i) => (
                <tr key={`${l.id}${l.bonus ? ':b' : ''}`}>
                  <td className={`${B} text-center`}>{i + 1}</td>
                  <td className={B}>{l.name}{l.bonus ? <b> ({dict.bonus})</b> : null}</td>
                  <N v={l.qty}>{qty(l.qty)}{l.unit && l.unit !== 'dona' ? ` ${unitLabel(l.unit)}` : ''}</N>
                  <N v={disc ? l.base : l.price} />
                  {disc && (l.bonus
                    ? <td className={`${B} text-right font-bold`}>{dict.bonus}</td>
                    : <N v={l.discount}>{l.discount > 0 ? `${num(l.discount, l.discount % 1 ? 2 : 0)}%` : ''}</N>)}
                  <N v={l.sum} />
                </tr>
              ))}
              <tr className="bg-[#d3d3d3] font-bold">
                <td className={B} />
                <td className={B}>{t('dist.sd.print.total')}{weightOf(items) > 0 ? ` · ${dict.totalWeight.replace('{n}', qty(weightOf(items)))}` : ''}</td>
                <N v={items.reduce((a, l) => a + l.qty, 0)}>{qty(items.reduce((a, l) => a + l.qty, 0))}</N>
                <td className={B} />
                {disc && <td className={B} />}
                <N v={items.reduce((a, l) => a + l.sum, 0)} />
              </tr>
              {discountSum > 0.004 && head(`${dict.discount}: ${num(discountSum)}`)}
              {bonusSum > 0.004 && head(`${dict.bonusValue}: ${num(bonusSum)}`)}
              {o.note && <tr><td colSpan={span} className={`${side} pt-2 text-center font-bold`}>{o.note}</td></tr>}
              <tr><td colSpan={span} className={`${side} pt-2 text-center font-bold`}>{t('dist.sd.print.checkNote')}</td></tr>
              <tr>
                <td className="border-l border-black" />
                <td colSpan={2} className="px-1.5 pb-1 pt-5">{t('dist.sd.print.released')}</td>
                <td colSpan={span - 3} className="border-r border-black px-1.5 pb-1 pt-5">{t('dist.sd.print.received')}</td>
              </tr>
              <tr><td colSpan={span} className="h-1 border-x border-b border-black" /></tr>
            </tbody>
          </table>
        )
      })}
    </div>
  )
}

/** SD "Сводная накладная складчика": the products of all selected sale orders. */
function WarehouseDoc({ orders, docDate }: { orders: POrder[]; docDate: string }) {
  const { t } = useLanguage()
  const sales = orders.filter(o => o.type === 'sale')
  const agents = [...new Set(sales.map(o => o.agent).filter(Boolean))]
  const items = aggregate(sales.flatMap(o => o.lines)).sort(byCategory)
  const totalQty = items.reduce((a, l) => a + l.qty, 0)
  const totalSum = items.reduce((a, l) => a + l.sum, 0)
  return (
    <div data-sheet={t('dist.sd.inv.warehouse')} data-widths="5,46,14,18">
      <table className="w-full max-w-[720px] text-[12px]">
        <colgroup><col style={{ width: '6%' }} /><col style={{ width: '56%' }} /><col style={{ width: '17%' }} /><col style={{ width: '21%' }} /></colgroup>
        <tbody>
          <tr className="font-bold"><td colSpan={4} className="px-1.5 py-0.5 text-[13px]">{t('dist.sd.print.agents')}: {agents.join(', ')}</td></tr>
          <tr className="font-bold">
            <td colSpan={2} className="px-1.5 py-1 text-center text-[14px]">{t('dist.sd.print.summaryTitle').replace('{date}', docDate)}</td>
            <td className="px-1.5 py-1 text-right">{t('dist.sd.print.checkedBy')}</td>
            <td className="border-b border-black" />
          </tr>
          <tr><td colSpan={4} className="h-3" /></tr>
          <tr className="text-center font-bold">
            <td className={B}>№</td><td className={B}>{t('dist.sd.print.product')}</td><td className={B}>{t('dist.sd.print.qtyPcs')}</td><td className={B}>{t('dist.sd.print.sum')}</td>
          </tr>
          {items.map((l, i) => (
            <tr key={l.id}>
              <td className={`${B} text-center`}>{i + 1}</td>
              <td className={B}>{l.name}</td>
              <N v={l.qty}>{qty(l.qty)}</N>
              <N v={l.sum} />
            </tr>
          ))}
          <tr className="font-bold">
            <td colSpan={2} className={`${B} text-right`}>{t('dist.sd.print.grandTotal')}</td>
            <N v={totalQty}>{qty(totalQty)}</N>
            <N v={totalSum} />
          </tr>
        </tbody>
      </table>
    </div>
  )
}

/** Category block of the loading list / TTN: a category row with subtotals, then its products. */
function CategoryRows({ lines, withCode, bg, sumCol = true }: { lines: PLine[]; withCode: boolean; bg: string; sumCol?: boolean }) {
  return (
    <>
      {groupBy(aggregate(lines).sort(byCategory), l => l.category).map(([cat, list]) => {
        const q = list.reduce((a, l) => a + l.qty, 0)
        const s = list.reduce((a, l) => a + l.sum, 0)
        return (
          <FragmentRows key={cat}>
            <tr style={{ backgroundColor: bg }}>
              <td className={B} />
              {withCode && <td className={B} />}
              <td className={`${B} text-center text-[11px] font-bold`}>{cat}</td>
              <N v={q}>{qty(q)}</N>
              <td className={B} />
              {sumCol && <N v={s} />}
            </tr>
            {list.map((l, i) => (
              <tr key={l.id}>
                <td className={`${B} text-center`}>{i + 1}</td>
                {withCode && <td className={B}>{l.code}</td>}
                <td className={B}>{l.name}</td>
                <N v={l.qty}>{qty(l.qty)}</N>
                <N v={l.price} />
                {sumCol && <N v={l.sum} />}
              </tr>
            ))}
          </FragmentRows>
        )
      })}
    </>
  )
}
const FragmentRows = ({ children }: { children: ReactNode }) => <>{children}</>

/** SD "Загрузочный лист": one sheet per agent. */
function LoadingDoc({ orders }: { orders: POrder[] }) {
  const { t } = useLanguage()
  const byAgent = groupBy(orders, o => o.agentId || '-').sort((a, b) => (a[1][0].agent || '').localeCompare(b[1][0].agent || ''))
  return (
    <div className="space-y-8">
      {byAgent.map(([agentId, list], idx) => {
        const agent = list[0].agent || t('dist.sd.print.noAgent')
        const sales = list.filter(o => o.type === 'sale').flatMap(o => o.lines)
        const backs = list.filter(o => o.type === 'shelf_return').flatMap(o => o.lines)
        const shipDate = list.map(o => o.shipDate).find(Boolean)
        const territories = [...new Set(list.map(o => o.territory).filter(Boolean))].join(', ')
        const expeditors = [...new Set(list.map(o => o.expeditor).filter(Boolean))].join(', ')
        const head = (label: string, value: string, big = true) => (
          <tr>
            <td colSpan={3} className={B}>{label}</td>
            <td colSpan={3} className={`${B} ${big ? 'text-[13px] font-bold' : ''}`}>{value}</td>
          </tr>
        )
        const totalRow = (label: string, lines: PLine[]) => {
          const q = lines.reduce((a, l) => a + l.qty, 0)
          const s = lines.reduce((a, l) => a + l.sum, 0)
          return (
            <tr className="text-center text-[14px] font-bold">
              <td className={`${B} bg-[#00FF00]`} />
              <td colSpan={2} className={B}>{label}{weightOf(lines) > 0 ? ` (${qty(weightOf(lines))} kg)` : ''}</td>
              <N v={q} className="bg-[#00FF00] text-center">{qty(q)}</N>
              <N v={s} className="bg-[#00FF00] text-center" />
              <td className={`${B} bg-[#00FF00]`} />
            </tr>
          )
        }
        const section = (label: string) => (
          <tr className="bg-[#BBCCCC] text-[#FF0000]">
            <td className={B} /><td className={B} />
            <td className={`${B} text-center text-[14px] font-bold`}>{label}</td>
            <td className={B} /><td className={B} /><td className={B} />
          </tr>
        )
        return (
          <div key={agentId} data-sheet={agent} data-widths="5,12,44,12,14,16" className={idx < byAgent.length - 1 ? 'page-break' : ''}>
            <table className="w-full text-[12px]">
              <colgroup><col style={{ width: '5%' }} /><col style={{ width: '12%' }} /><col style={{ width: '43%' }} /><col style={{ width: '12%' }} /><col style={{ width: '13%' }} /><col style={{ width: '15%' }} /></colgroup>
              <tbody>
                <tr><td colSpan={6} className={`${B} text-center text-[16px] font-bold`}>{t('dist.sd.print.loadingTitle')}</td></tr>
                <tr>
                  <td colSpan={3} className={B}>{t('dist.sd.print.orderDate')}: {list[0] ? dmyOf(list[0].orderDate) : ''}</td>
                  <td colSpan={3} className={`${B} text-[13px] font-bold`}>{t('dist.sd.print.shipDate')}: {shipDate ? dmy(shipDate) : ''}</td>
                </tr>
                {head(`${t('dist.sd.print.agent')}:`, agent)}
                {head(`${t('dist.sd.print.territories')}:`, territories)}
                {head(`${t('dist.sd.print.agentPhone')}:`, list[0].agentPhone)}
                {head(`${t('dist.sd.print.expeditor')}:`, expeditors)}
                <tr><td colSpan={6} className={B} /></tr>
                <tr className="text-center text-[14px] font-bold">
                  <td className={B}>№</td><td className={B}>{t('dist.sd.print.code')}</td><td className={B}>{t('dist.sd.print.products')}</td>
                  <td className={B}>{t('dist.sd.print.qty')}</td><td className={B}>{t('dist.sd.print.price')}</td><td className={B}>{t('dist.sd.print.sum')}</td>
                </tr>
                {sales.length > 0 && <CategoryRows lines={sales} withCode bg="#CCCCFF" />}
                {sales.length > 0 && totalRow(t('dist.sd.print.totalOut'), sales)}
                {backs.length > 0 && section(t('dist.sd.print.shelfReturns'))}
                {backs.length > 0 && <CategoryRows lines={backs} withCode bg="#CCCCFF" />}
                {backs.length > 0 && totalRow(t('dist.sd.print.totalBack'), backs)}
              </tbody>
            </table>
          </div>
        )
      })}
    </div>
  )
}

/** SD "Товарно-транспортная накладная": everything the expeditors take, by category, plus totals per payment type. */
function TtnDoc({ orders, docDate }: { orders: POrder[]; docDate: string }) {
  const { t } = useLanguage()
  const vehicles = [...new Set(orders.map(o => o.vehicle).filter(Boolean))].join(', ')
  const expeditors = [...new Set(orders.map(o => o.expeditor).filter(Boolean))].join(', ')
  const phones = [...new Set(orders.map(o => o.expeditorPhone).filter(Boolean))].join(', ')
  const sections: { type: DistOrderType; label: string | null }[] = [{ type: 'sale', label: null }, { type: 'shelf_return', label: t('dist.sd.print.shelfReturns') }]
  const sales = orders.filter(o => o.type === 'sale')
  const totalCells = (q: number, s: number) => (<><N v={q}>{qty(q)}</N><N v={Math.round(s)} /><td className={B} /></>)
  return (
    <div data-sheet={t('dist.sd.inv.ttn')} data-widths="5,42,14,18,14">
      <table className="w-full max-w-[720px] text-[12px]">
        <colgroup><col style={{ width: '5%' }} /><col style={{ width: '50%' }} /><col style={{ width: '13%' }} /><col style={{ width: '17%' }} /><col style={{ width: '15%' }} /></colgroup>
        <tbody>
          <tr className="text-[14px] font-bold"><td colSpan={4} className="px-1.5 py-0.5">{t('dist.sd.print.ttnTitle')}:</td><td className="px-1.5 py-0.5 text-right">{docDate}</td></tr>
          <tr><td colSpan={5} className="px-1.5 py-0.5">{t('dist.sd.print.vehicle')}: {vehicles}</td></tr>
          <tr><td colSpan={3} className="px-1.5 py-0.5">{t('dist.sd.print.expeditor')}: {expeditors}</td><td colSpan={2} className="px-1.5 py-0.5">{t('dist.sd.print.phone')}: {phones}</td></tr>
          <tr className="bg-[#d3d3d3] text-center font-bold">
            <td className={B}>№</td><td className={B}>{t('dist.sd.print.name')}</td><td className={B}>{t('dist.sd.print.qty')}</td><td className={B}>{t('dist.sd.print.sum')}</td><td className={B}>{t('dist.sd.print.returnsCol')}</td>
          </tr>
          {sections.map(sec => {
            const list = orders.filter(o => o.type === sec.type)
            const lines = list.flatMap(o => o.lines)
            if (lines.length === 0) return null
            return (
              <FragmentRows key={sec.type}>
                {sec.label && (
                  <tr className="bg-[#d3d3d3] font-bold"><td className={B} /><td className={`${B} text-center`}>{sec.label}</td><td className={B} /><td className={B} /><td className={B} /></tr>
                )}
                {groupBy(aggregate(lines).sort(byCategory), l => l.category).map(([cat, catLines]) => {
                  const q = catLines.reduce((a, l) => a + l.qty, 0)
                  const s = catLines.reduce((a, l) => a + l.sum, 0)
                  return (
                    <FragmentRows key={cat}>
                      <tr className="bg-[#D3CCCD]"><td className={B} /><td className={B}>{cat}</td><td className={B} /><td className={B} /><td className={B} /></tr>
                      {catLines.map((l, i) => (
                        <tr key={l.id}>
                          <td className={`${B} text-center`}>{i + 1}</td>
                          <td className={B}>{l.name}</td>
                          <N v={l.qty}>{qty(l.qty)}</N>
                          <N v={Math.round(l.sum)} />
                          <td className={B} />
                        </tr>
                      ))}
                      <tr className="bg-[#BBCCCC] text-right"><td className={B} /><td className={B}>{t('dist.sd.print.total')}</td>{totalCells(q, s)}</tr>
                    </FragmentRows>
                  )
                })}
                {groupBy(list, o => o.priceType).map(([pt, ptOrders]) => {
                  const ls = ptOrders.flatMap(o => o.lines)
                  return (
                    <tr key={pt} className="bg-[#d3d3d3] text-right font-bold">
                      <td colSpan={2} className={B}>{t('dist.sd.print.totalOf').replace('{name}', pt)}</td>
                      {totalCells(ls.reduce((a, l) => a + l.qty, 0), ls.reduce((a, l) => a + l.sum, 0))}
                    </tr>
                  )
                })}
                <tr className="bg-[#d3d3d3] text-right font-bold">
                  <td colSpan={2} className={B}>{t('dist.sd.print.overall')}</td>
                  {totalCells(lines.reduce((a, l) => a + l.qty, 0), lines.reduce((a, l) => a + l.sum, 0))}
                </tr>
                <tr><td colSpan={5} className="h-3" /></tr>
              </FragmentRows>
            )
          })}
          {sales.length > 0 && (
            <>
              <tr className="bg-[#d3d3d3] text-center font-bold">
                <td colSpan={2} className={`${B} text-right`}>{t('dist.sd.print.payTotal')}</td>
                <td colSpan={2} className={B}>{t('dist.sd.print.sum')}</td>
                <td className={B}>{t('dist.sd.print.toPay')}</td>
              </tr>
              {groupBy(sales, o => o.priceType).map(([pt, ptOrders]) => {
                const s = Math.round(ptOrders.flatMap(o => o.lines).reduce((a, l) => a + l.sum, 0))
                return (
                  <tr key={pt}>
                    <td colSpan={2} className={`${B} text-right`}>{pt}</td>
                    <td colSpan={2} data-t="n" data-v={s} className={`${B} text-right tabular-nums`}>{num(s)}</td>
                    <N v={s} />
                  </tr>
                )
              })}
            </>
          )}
          <tr><td colSpan={5} className="h-4" /></tr>
          <tr><td colSpan={3} className="px-1.5 py-1">{t('dist.sd.print.whGave')}</td><td colSpan={2} className="px-1.5 py-1">{t('dist.sd.print.expReceived')}</td></tr>
          <tr><td colSpan={3} className="px-1.5 py-1">{t('dist.sd.print.whReceived')}</td><td colSpan={2} className="px-1.5 py-1">{t('dist.sd.print.expGave')}</td></tr>
          <tr><td colSpan={5} className="h-3" /></tr>
          <tr><td colSpan={5} className="px-1.5 text-[13px] font-bold">{t('dist.sd.print.priceTypes')}</td></tr>
          <tr><td colSpan={5} className="px-1.5">{[...new Set(orders.map(o => o.priceType))].join(', ')}</td></tr>
          <tr><td colSpan={5} className="px-1.5 pt-2 text-[13px] font-bold">{t('dist.sd.print.agentsList')}</td></tr>
          <tr><td colSpan={5} className="px-1.5">{[...new Set(orders.map(o => o.agent).filter(Boolean))].join(', ')}</td></tr>
          <tr><td colSpan={5} className="px-1.5 pt-2 text-[13px] font-bold">{t('dist.sd.print.ordersList')}</td></tr>
          <tr><td colSpan={5} className="px-1.5">{orders.map(o => o.number).join(', ')}</td></tr>
        </tbody>
      </table>
    </div>
  )
}

/** SD "Реестр": sale orders per client and agent, amounts per payment type, a mark column. */
function RegistryDoc({ orders, docDate }: { orders: POrder[]; docDate: string }) {
  const { t } = useLanguage()
  const sales = orders.filter(o => o.type === 'sale')
  const priceTypes = [...new Set(sales.map(o => o.priceType))].sort((a, b) => a.localeCompare(b))
  const rows = groupBy(sales, o => `${o.client}|${o.agentId}`).map(([key, list]) => {
    const amounts = new Map<string, number>()
    for (const o of list) amounts.set(o.priceType, (amounts.get(o.priceType) ?? 0) + o.lines.reduce((a, l) => a + l.sum, 0))
    return { key, first: list[0], ship: list.map(o => o.shipDate).find(Boolean) ?? null, amounts }
  })
  const totals = new Map<string, number>()
  for (const r of rows) for (const [pt, v] of r.amounts) totals.set(pt, (totals.get(pt) ?? 0) + v)
  return (
    <div data-sheet={t('dist.sd.inv.registry')} data-widths={['5', '12', '32', '32', '16', '18', '16', ...priceTypes.map(() => '14'), '14'].join(',')}>
      <table className="w-full text-[12px]">
        <tbody>
          <tr className="bg-[#d3d3d3] text-center font-bold">
            <td className={B}>№</td>
            <td className={B}>{t('dist.sd.print.shipDate')}</td>
            <td className={B}>{t('dist.sd.print.outlet')}</td>
            <td className={B}>{t('dist.sd.print.address')}</td>
            <td className={B}>{t('dist.sd.print.clientNumber')}</td>
            <td className={B}>{t('dist.sd.print.rep')}</td>
            <td className={B}>{t('dist.sd.print.balance')}</td>
            {priceTypes.map(pt => <td key={pt} className={B}>{pt}</td>)}
            <td className={B}>{t('dist.sd.print.mark')}</td>
          </tr>
          {rows.map((r, i) => (
            <tr key={r.key}>
              <td className={`${B} text-right`}>{i + 1}</td>
              <td className={`${B} text-center`}>{r.ship ? dmy(r.ship) : docDate}</td>
              <td className={B}>{r.first.client}</td>
              <td className={B}>{r.first.address}{r.first.landmark ? ` (${r.first.landmark})` : ''}</td>
              <td className={B}>{r.first.phone}</td>
              <td className={B}>{r.first.agent}</td>
              <N v={r.first.balance} />
              {priceTypes.map(pt => (r.amounts.has(pt) ? <N key={pt} v={r.amounts.get(pt)!} /> : <td key={pt} className={B} />))}
              <td className={B} />
            </tr>
          ))}
          <tr className="bg-[#d3d3d3] text-right font-bold">
            <td className={B} />
            <td className={B}>{t('dist.sd.print.total')}</td>
            <td className={B} /><td className={B} /><td className={B} /><td className={B} /><td className={B} />
            {priceTypes.map(pt => <N key={pt} v={totals.get(pt) ?? 0} />)}
            <td className={B} />
          </tr>
        </tbody>
      </table>
    </div>
  )
}
