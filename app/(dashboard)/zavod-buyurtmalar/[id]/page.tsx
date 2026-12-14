'use client'

// Customer order view (migration 20261110000021): header, per line ordered /
// delivered / remaining (prod_order_lines_v), linked sales, totals, print
// (order form). Actions: edit (draft / confirmed, no posted sale linked),
// confirm, back to draft, cancel (prod_set_order_status) and "Nakladnoy
// yaratish" (confirmed / partial with something remaining) -> the sale form
// prefilled from the order (/zavod-sotuv/yangi?order=<id>). Route guard:
// proxy.ts ('/zavod-buyurtmalar' -> prod_sales).

import { useCallback, useEffect, useState } from 'react'
import Link from 'next/link'
import { useParams, useRouter } from 'next/navigation'
import { Ban, CheckCircle2, FilePlus2, Loader2, Pencil, Printer, Undo2 } from 'lucide-react'
import { toast } from '@/lib/toast'
import { createClient } from '@/lib/supabase/client'
import { readPageCache, writePageCache } from '@/lib/pageCache'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { useCurrency } from '@/lib/currency/CurrencyContext'
import { formatDate, formatDateTime } from '@/lib/utils/formatters'
import { localYmd } from '@/lib/utils/date'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import {
  BackLink, DocStatusBadge, InfoField, MoreFields, TotalsBox, prodCardCls, secondaryBtnCls,
} from '@/components/production/ProdKit'
import { useQtyFormat } from '@/components/production/RecipeKit'
import { useProdRefs } from '@/components/production/useProdRefs'
import { NotAvailableNote } from '@/components/production/InventoryKit'
import { OrderStatusBadge, useOrderErrorText, useOrdersAvailable } from '@/components/production/OrdersKit'
import { PrintFields, PrintSheet, PrintTable } from '@/components/production/PrintKit'
import { PROD_UNITS, formatQty, round3, sumByUnitGroup, unitKey, type ProdUnit } from '@/lib/production'
import { SALE_COLS, type SaleRow } from '@/lib/sales'
import { ORDER_COLS, ORDER_LINE_COLS, isOpenOrder, mapOrderLine, orderStatusKey, type OrderLine, type OrderRow } from '@/lib/orders'
import { confirmAction } from '@/lib/confirm'

interface CustomerInfo { id: string; name: string; legal_name: string | null; inn: string | null; phone: string | null; address: string | null }

const toProdUnit = (u: string | null | undefined): ProdUnit => ((PROD_UNITS as readonly string[]).includes(u ?? '') ? u as ProdUnit : 'pcs')
const linkCls = 'text-gray-900 dark:text-gray-100 hover:text-gray-600 dark:hover:text-gray-400 transition-colors'

export default function OrderViewPage() {
  const { id } = useParams<{ id: string }>()
  const { t } = useLanguage()
  const { formatPrice } = useCurrency()
  const router = useRouter()
  const { groups } = useQtyFormat()
  const available = useOrdersAvailable()
  const errorText = useOrderErrorText()
  const { warehouseById } = useProdRefs()

  const [doc, setDoc] = useState<OrderRow | null>(null)
  const [lines, setLines] = useState<OrderLine[]>([])
  const [sales, setSales] = useState<SaleRow[]>([])
  const [customer, setCustomer] = useState<CustomerInfo | null>(null)
  const [priceListName, setPriceListName] = useState('')
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState<string | null>(null)

  const load = useCallback(async () => {
    // Last view of this order: shown at once on return, refreshed in the background.
    const cacheKey = `zavod-buyurtmalar/[id]|${id}`
    const cached = readPageCache<{ doc: OrderRow | null; lines: OrderLine[]; sales: SaleRow[]; customer: CustomerInfo | null; priceListName: string }>(cacheKey)
    if (cached) {
      setDoc(cached.doc)
      setLines(cached.lines)
      setSales(cached.sales)
      if (cached.doc) { setCustomer(cached.customer); setPriceListName(cached.priceListName) }
      setLoading(false)
    }
    const supabase = createClient()
    const [oRes, lRes, sRes] = await Promise.all([
      supabase.from('prod_sales_orders').select(ORDER_COLS).eq('id', id).maybeSingle(),
      supabase.from('prod_order_lines_v').select(ORDER_LINE_COLS).eq('order_id', id).order('sort_order').order('order_item_id'),
      supabase.from('prod_sales').select(SALE_COLS).eq('order_id', id).order('number'),
    ])
    const d = (oRes.data as OrderRow | null) ?? null
    const ls = (lRes.data ?? []).map(r => mapOrderLine(r as Record<string, unknown>))
    const ss = (sRes.data ?? []) as SaleRow[]
    setDoc(d)
    setLines(ls)
    setSales(ss)
    let ok = !oRes.error && !lRes.error && !sRes.error
    let cust: CustomerInfo | null = null
    let plName = ''
    if (d) {
      const [cRes, plRes] = await Promise.all([
        supabase.from('prod_customers').select('id, name, legal_name, inn, phone, address').eq('id', d.customer_id).maybeSingle(),
        d.price_list_id ? supabase.from('prod_price_lists').select('name').eq('id', d.price_list_id).maybeSingle() : Promise.resolve({ data: null, error: null }),
      ])
      cust = (cRes.data as CustomerInfo | null) ?? null
      plName = (plRes.data as { name?: string } | null)?.name ?? ''
      setCustomer(cust)
      setPriceListName(plName)
      ok = ok && !cRes.error && !plRes.error
    }
    if (ok) writePageCache(cacheKey, { doc: d, lines: ls, sales: ss, customer: cust, priceListName: plName })
    setLoading(false)
  }, [id])

  useEffect(() => { if (available) load() }, [available, load])

  async function setStatus(status: 'confirmed' | 'draft' | 'cancelled') {
    if (!doc) return
    const confirmText = status === 'cancelled' ? t('prodOrders.confirmCancel') : status === 'draft' ? t('prodOrders.confirmBackToDraft') : null
    if (confirmText && !await confirmAction(confirmText)) return
    setBusy(status)
    const { error } = await createClient().rpc('prod_set_order_status', { p_id: doc.id, p_status: status })
    setBusy(null)
    if (error) { toast.error(errorText(error)); return }
    toast.success(t(status === 'cancelled' ? 'prodOrders.cancelledToast' : status === 'draft' ? 'prodOrders.backToDraftToast' : 'prodOrders.confirmedToast'))
    load()
  }

  const back = <BackLink href="/zavod-buyurtmalar" label={t('prodOrders.title')} />

  if (available === false) return <div className="space-y-5">{back}<NotAvailableNote /></div>
  if (loading || available === null) {
    return <div className="flex h-64 items-center justify-center"><Loader2 className="h-5 w-5 animate-spin text-gray-400" /></div>
  }
  if (!doc) return <div className="space-y-5">{back}<p className="text-sm text-gray-500 dark:text-gray-400">{t('productionErrors.not_found')}</p></div>

  const postedSales = sales.filter(s => s.status === 'posted')
  const hasPosted = postedSales.length > 0
  const editable = (doc.status === 'draft' || doc.status === 'confirmed') && !hasPosted
  const remaining = round3(lines.reduce((a, l) => a + l.remainingQty, 0))
  const canInvoice = isOpenOrder(doc.status) && remaining > 0
  const overdue = isOpenOrder(doc.status) && doc.delivery_date < localYmd()
  const vatRate = Number(doc.vat_rate)
  const warehouseName = doc.warehouse_id ? warehouseById.get(doc.warehouse_id)?.name ?? '—' : '—'
  const unitOf = (l: OrderLine) => toProdUnit(l.unit)
  const totalQty = sumByUnitGroup(lines.map(l => ({ qty: l.qty, unit: unitOf(l) })))
  const deliveredQty = sumByUnitGroup(lines.map(l => ({ qty: l.deliveredQty, unit: unitOf(l) })))
  const remainingQty = sumByUnitGroup(lines.map(l => ({ qty: l.remainingQty, unit: unitOf(l) })))
  const qty = (n: number, l: OrderLine) => `${formatQty(n)} ${t(unitKey(l.unit))}`
  const buyer = customer ? (customer.legal_name || customer.name) : doc.customer_name

  return (
    <>
    <div className="space-y-5 print:hidden">
      {back}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-center gap-3">
          <h1 className="text-xl font-semibold text-gray-900 dark:text-gray-100">{t('prodOrders.docTitle')} #{doc.number}</h1>
          <OrderStatusBadge status={doc.status} />
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" onClick={() => window.print()} className={secondaryBtnCls}>
            <Printer className="h-3.5 w-3.5" /> {t('prodOrders.actions.print')}
          </button>
          {editable && (
            <Button variant="outline" onClick={() => router.push(`/zavod-buyurtmalar/${doc.id}/tahrir`)}>
              <Pencil className="h-3.5 w-3.5" /> {t('prodOrders.actions.edit')}
            </Button>
          )}
          {doc.status === 'confirmed' && !hasPosted && (
            <Button variant="outline" onClick={() => setStatus('draft')} loading={busy === 'draft'} disabled={busy !== null}>
              <Undo2 className="h-3.5 w-3.5" /> {t('prodOrders.actions.backToDraft')}
            </Button>
          )}
          {(doc.status === 'draft' || doc.status === 'confirmed') && !hasPosted && (
            <Button variant="outline" onClick={() => setStatus('cancelled')} loading={busy === 'cancelled'} disabled={busy !== null}>
              <Ban className="h-3.5 w-3.5" /> {t('prodOrders.actions.cancelOrder')}
            </Button>
          )}
          {doc.status === 'draft' && (
            <Button onClick={() => setStatus('confirmed')} loading={busy === 'confirmed'} disabled={busy !== null || lines.length === 0}>
              <CheckCircle2 className="h-3.5 w-3.5" /> {t('prodOrders.actions.confirm')}
            </Button>
          )}
          {canInvoice && (
            <Button onClick={() => router.push(`/zavod-sotuv/yangi?order=${encodeURIComponent(doc.id)}`)}>
              <FilePlus2 className="h-3.5 w-3.5" /> {t('prodOrders.actions.createInvoice')}
            </Button>
          )}
        </div>
      </div>
      {(doc.status === 'partial' || doc.status === 'confirmed') && hasPosted && (
        <p className="-mt-2 text-[12px] text-gray-500 dark:text-gray-400">{t('prodOrders.lockedHint')}</p>
      )}

      <div className={cn(prodCardCls, 'p-6 grid grid-cols-2 lg:grid-cols-4 gap-4')}>
        <InfoField label={t('prodSales.common.customer')}>
          <Link href={`/zavod-mijozlar/${doc.customer_id}`} className={linkCls}>{customer?.name ?? doc.customer_name}</Link>
          {customer?.inn && <p className="text-[12px] font-normal tabular-nums text-gray-500 dark:text-gray-400">{t('prodSales.common.inn')} {customer.inn}</p>}
        </InfoField>
        <InfoField label={t('prodOrders.common.orderDate')}>{formatDate(doc.order_date)}</InfoField>
        <InfoField label={t('prodOrders.common.deliveryDate')}>
          <span className={cn(overdue && 'text-red-600 dark:text-red-400')}>{formatDate(doc.delivery_date)}</span>
          {overdue && <span className="ml-1.5 text-[12px] font-normal text-red-600 dark:text-red-400">{t('prodOrders.overdue')}</span>}
        </InfoField>
        <InfoField label={t('prodOrders.common.preferredWarehouse')}>{warehouseName}</InfoField>
        <MoreFields className="col-span-2 lg:col-span-4" label={t('prodUx.details')} active={!!doc.cancelled_at}>
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
            <InfoField label={t('prodSales.common.priceList')}>{priceListName || t('prodSales.sales.autoList')}</InfoField>
            <InfoField label={t('prodSales.common.vatRate')}>{vatRate}%</InfoField>
            <InfoField label={t('production.common.author')}>{doc.created_by_name ?? '—'}</InfoField>
            <InfoField label={t('production.common.createdAt')}>{formatDateTime(doc.created_at)}</InfoField>
            {doc.confirmed_at && <InfoField label={t('prodOrders.common.confirmedAt')}>{formatDateTime(doc.confirmed_at)}</InfoField>}
            {doc.cancelled_at && <InfoField label={t('production.common.cancelledAt')}>{formatDateTime(doc.cancelled_at)}</InfoField>}
          </div>
        </MoreFields>
      </div>

      <div className={cn(prodCardCls, 'overflow-hidden')}>
        <h2 className="border-b border-gray-100 dark:border-gray-800 px-4 py-3 text-sm font-semibold text-gray-900 dark:text-gray-100">{t('prodSales.sales.lines')}</h2>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-gray-100 dark:border-gray-800 text-gray-500 dark:text-gray-400">
                <th className="px-4 py-2.5 text-left font-medium">{t('production.common.item')}</th>
                <th className="px-4 py-2.5 text-right font-medium">{t('prodOrders.common.ordered')}</th>
                <th className="px-4 py-2.5 text-right font-medium">{t('prodOrders.common.delivered')}</th>
                <th className="px-4 py-2.5 text-right font-medium">{t('prodOrders.common.remaining')}</th>
                <th className="px-4 py-2.5 text-right font-medium">{t('prodSales.common.priceNoVat')}</th>
                <th className="px-4 py-2.5 text-right font-medium">{t('prodSales.common.discount')}</th>
                <th className="px-4 py-2.5 text-right font-medium">{t('prodSales.common.amount')}</th>
                <th className="px-4 py-2.5 text-right font-medium">{t('prodSales.common.totalWithVat')}</th>
              </tr>
            </thead>
            <tbody>
              {lines.map(l => (
                <tr key={l.orderItemId} className="border-b border-gray-50 dark:border-gray-800/60 last:border-0">
                  <td className="px-4 py-2 text-gray-900 dark:text-gray-100">{l.itemName || '—'}</td>
                  <td className="px-4 py-2 text-right tabular-nums whitespace-nowrap">{qty(l.qty, l)}</td>
                  <td className="px-4 py-2 text-right tabular-nums whitespace-nowrap text-gray-700 dark:text-gray-300">
                    {l.deliveredQty ? qty(l.deliveredQty, l) : '—'}
                    {l.overQty > 0 && <p className="text-[11px] text-amber-700 dark:text-amber-400">{t('prodOrders.common.over')}: {qty(l.overQty, l)}</p>}
                  </td>
                  <td className={cn('px-4 py-2 text-right tabular-nums whitespace-nowrap', l.remainingQty > 0 && doc.status !== 'cancelled' ? 'font-medium text-gray-900 dark:text-gray-100' : 'text-gray-400 dark:text-gray-500')}>
                    {l.remainingQty ? qty(l.remainingQty, l) : '—'}
                  </td>
                  <td className="px-4 py-2 text-right tabular-nums whitespace-nowrap text-gray-700 dark:text-gray-300">{formatPrice(l.price)}</td>
                  <td className="px-4 py-2 text-right tabular-nums whitespace-nowrap text-gray-500 dark:text-gray-400">{l.discountPct ? `${l.discountPct}%` : '—'}</td>
                  <td className="px-4 py-2 text-right tabular-nums whitespace-nowrap text-gray-900 dark:text-gray-100">{formatPrice(l.amount)}</td>
                  <td className="px-4 py-2 text-right tabular-nums whitespace-nowrap font-medium text-gray-900 dark:text-gray-100">{formatPrice(l.total)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <div className={cn(prodCardCls, 'overflow-hidden')}>
        <h2 className="border-b border-gray-100 dark:border-gray-800 px-4 py-3 text-sm font-semibold text-gray-900 dark:text-gray-100">{t('prodOrders.common.linkedSales')}</h2>
        {sales.length === 0 ? (
          <p className="px-4 py-6 text-center text-sm text-gray-400 dark:text-gray-500">{t('prodOrders.common.noLinkedSales')}</p>
        ) : (
          <table className="w-full text-sm">
            <tbody>
              {sales.map(s => (
                <tr key={s.id} className={cn('border-b border-gray-50 dark:border-gray-800/60 last:border-0', s.status === 'cancelled' && 'opacity-60')}>
                  <td className="px-4 py-2"><Link href={`/zavod-sotuv/${s.id}`} className={cn(linkCls, 'font-medium')}>#{s.number}</Link></td>
                  <td className="px-4 py-2 whitespace-nowrap text-gray-500 dark:text-gray-400">{formatDateTime(s.doc_date)}</td>
                  <td className="px-4 py-2 text-gray-500 dark:text-gray-400">{warehouseById.get(s.warehouse_id)?.name ?? ''}</td>
                  <td className="px-4 py-2 text-right tabular-nums whitespace-nowrap font-medium text-gray-900 dark:text-gray-100">{formatPrice(Number(s.total))}</td>
                  <td className="px-4 py-2 text-right"><DocStatusBadge status={s.status} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5 items-start">
        {doc.note ? (
          <div className={cn(prodCardCls, 'p-6')}>
            <p className="text-[12px] text-gray-500 dark:text-gray-400">{t('production.common.note')}</p>
            <p className="mt-1 text-sm text-gray-900 dark:text-gray-100 whitespace-pre-wrap">{doc.note}</p>
          </div>
        ) : <div className="hidden lg:block" />}
        <div>
          <TotalsBox rows={[
            { label: t('prodInventory.common.itemsCount'), value: String(lines.length) },
            { label: t('prodOrders.common.ordered'), value: groups(totalQty) },
            { label: t('prodOrders.common.delivered'), value: groups(deliveredQty) },
            { label: t('prodOrders.common.remaining'), value: groups(remainingQty) },
            { label: t('prodSales.common.subtotal'), value: formatPrice(Number(doc.subtotal)) },
            { label: `${t('prodSales.common.vat')} ${vatRate}%`, value: formatPrice(Number(doc.vat_amount)) },
            { label: t('prodSales.common.totalWithVat'), value: formatPrice(Number(doc.total)), strong: true },
          ]} />
          <p className="mt-1.5 text-[12px] text-gray-400 dark:text-gray-500">{t('prodOrders.estimateHint')}</p>
        </div>
      </div>
    </div>

    <PrintSheet
      title={t('prodOrders.print.title')}
      number={doc.number}
      signatures={[t('prodOrders.print.accepted'), t('prodSales.print.buyer')]}
    >
      <PrintFields rows={[
        { label: t('prodSales.print.buyer'), value: buyer },
        { label: t('prodSales.common.inn'), value: customer?.inn || '—' },
        { label: t('prodOrders.common.orderDate'), value: formatDate(doc.order_date) },
        { label: t('prodOrders.common.deliveryDate'), value: formatDate(doc.delivery_date) },
        { label: t('production.suppliers.address'), value: customer?.address || '—' },
        { label: t('production.suppliers.phone'), value: customer?.phone || '—' },
        { label: t('production.common.status'), value: t(orderStatusKey(doc.status)) },
      ]} />
      <PrintTable
        columns={[
          { label: t('production.common.item') }, { label: t('prodOrders.common.ordered'), right: true }, { label: t('production.common.unit') },
          { label: t('prodSales.common.priceNoVat'), right: true }, { label: t('prodSales.common.discount'), right: true },
          { label: t('prodSales.common.amount'), right: true }, { label: t('prodSales.common.totalWithVat'), right: true },
        ]}
        rows={lines.map(l => [
          l.itemName || '—', formatQty(l.qty), t(unitKey(l.unit)), formatPrice(l.price), l.discountPct ? `${l.discountPct}%` : '',
          formatPrice(l.amount), formatPrice(l.total),
        ])}
        total={[t('production.common.total'), groups(totalQty), '', '', '', formatPrice(Number(doc.subtotal)), formatPrice(Number(doc.total))]}
      />
      <p>{t('prodSales.common.vat')} {vatRate}%: {formatPrice(Number(doc.vat_amount))}</p>
      <p>{t('prodOrders.estimateHint')}</p>
      {doc.note && <p>{t('production.common.note')}: {doc.note}</p>}
    </PrintSheet>
    </>
  )
}
