'use client'

// /distributsiya/mijozlar/[id] — client card: header (requisites, limit use,
// balance), actions (new order, payment, visit, edit, opening balance) and tabs:
// orders, payments, visits, map. The reconciliation act is its own page (/distributsiya/akt-sverka), like SD.

import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import Link from 'next/link'
import { ArrowLeft, Banknote, FileSpreadsheet, Footprints, Loader2, MapPin, Pencil, Phone, Scale, ShoppingCart, User } from 'lucide-react'
import { cn } from '@/lib/utils'
import { createClient } from '@/lib/supabase/client'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import {
  STATUS_LABEL, STATUS_PILL, TYPE_LABEL, colorFor, db, fetchBalances, fetchClient, fmtMoney, type DistClient,
} from '@/lib/distribution'
import { useDict } from '@/lib/dist/i18n'
import {
  Empty, Page, Pill, Tabs, btnOutline, btnPrimary, cardCls, nameMap, staffName, tdCls, thCls, useDistRefs, useDistRole,
} from '@/components/distribution/kit'
import { WeekdayChips } from '@/components/distribution/DayPicker'
import { DistMap } from '@/components/distribution/Map'
import { S } from './strings'
import { ClientForm } from './ClientForm'
import { OpeningDialog, PaymentDialog, VisitDialog } from './dialogs'
import {
  PAYMENT_TONE, VISIT_TONE, fetchClientOrders, fetchClientPayments, fetchVisits,
  type ClientOrder, type ClientPayment, type DistVisit,
} from './data'

type Tab = 'orders' | 'payments' | 'visits' | 'map'
type Dlg = 'edit' | 'payment' | 'visit' | 'opening' | null

export function ClientCard({ id }: { id: string }) {
  const d = useDict(S)
  const { t } = useLanguage()
  const { isAdmin, userId } = useDistRole()
  const { refs } = useDistRefs(['staff', 'territories', 'categories', 'priceTypes', 'cashboxes', 'reasons'])
  const [client, setClient] = useState<DistClient | null>(null)
  const [balance, setBalance] = useState(0)
  const [orders, setOrders] = useState<ClientOrder[]>([])
  const [payments, setPayments] = useState<ClientPayment[]>([])
  const [visits, setVisits] = useState<DistVisit[]>([])
  const [loading, setLoading] = useState(true)
  const [tab, setTab] = useState<Tab>('orders')
  const [dlg, setDlg] = useState<Dlg>(null)
  const [dlgKey, setDlgKey] = useState(0)
  const [opening, setOpening] = useState<{ amount: number; date: string } | null>(null)

  const load = useCallback(async () => {
    const s = createClient()
    const [c, bal, os, ps, vs, op] = await Promise.all([
      fetchClient(s, id), fetchBalances(s), fetchClientOrders(s, id), fetchClientPayments(s, id), fetchVisits(s, { clientId: id }),
      db(s).from('dist_client_ledger').select('amount, entry_date').eq('client_id', id).eq('kind', 'opening').maybeSingle(),
    ])
    setClient(c)
    setBalance(bal.get(id) ?? 0)
    setOrders(os)
    setPayments(ps)
    setVisits(vs)
    const o = op.data as { amount: number; entry_date: string } | null
    setOpening(o ? { amount: Number(o.amount), date: o.entry_date } : null)
    setLoading(false)
  }, [id])

  useEffect(() => { void load() }, [load])

  const refresh = () => { setDlg(null); void load() }
  const openDlg = (k: Dlg) => { setDlgKey(n => n + 1); setDlg(k) }

  const terr = useMemo(() => nameMap(refs.territories), [refs.territories])
  const cats = useMemo(() => nameMap(refs.categories), [refs.categories])
  const prices = useMemo(() => nameMap(refs.priceTypes), [refs.priceTypes])
  const boxes = useMemo(() => nameMap(refs.cashboxes), [refs.cashboxes])
  const reasons = useMemo(() => nameMap(refs.reasons), [refs.reasons])
  const orderNo = useMemo(() => new Map(orders.map(o => [o.id, o.number])), [orders])

  if (loading) return <Page><div className="flex h-48 items-center justify-center"><Loader2 className="h-5 w-5 animate-spin text-gray-400" /></div></Page>
  if (!client) return <Page><BackLink label={d.back} /><Empty text={d.notFound} /></Page>

  const canEdit = isAdmin || client.agentId === userId
  const limitPct = client.creditLimit && client.creditLimit > 0 ? Math.max(0, Math.min(100, (Math.max(0, balance) / client.creditLimit) * 100)) : null

  const methodLabel = (m: string) => (m === 'card' ? d.cardM : m === 'transfer' ? d.transfer : d.cash)
  const payStatus = { pending: d.pPending, approved: d.pApproved, rejected: d.pRejected, cancelled: d.pCancelled }
  const resultLabel = { order: d.rOrder, no_order: d.rNoOrder, closed: d.rClosed }

  return (
    <Page>
      <BackLink label={d.back} />

      {/* Header */}
      <div className={cn(cardCls, 'mb-4 p-4 sm:p-5')}>
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0 space-y-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-xl font-semibold text-gray-900 dark:text-gray-100">{client.name}</h1>
              <span className="text-sm tabular-nums text-gray-400">№{client.number}</span>
              {!client.isActive && <Pill>{d.inactive}</Pill>}
            </div>
            {client.legalName && <p className="text-sm text-gray-500 dark:text-gray-400">{client.legalName}{client.inn ? ` · ${d.inn} ${client.inn}` : ''}</p>}
            <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm text-gray-600 dark:text-gray-400">
              {client.phone && <a href={`tel:${client.phone}`} className="inline-flex items-center gap-1 hover:text-gray-900 dark:hover:text-gray-100"><Phone className="h-3.5 w-3.5 text-gray-400" />{client.phone}{client.phone2 ? `, ${client.phone2}` : ''}</a>}
              {client.address && <span className="inline-flex items-center gap-1"><MapPin className="h-3.5 w-3.5 text-gray-400" />{client.address}{client.landmark ? ` (${client.landmark})` : ''}</span>}
              {client.contactPerson && <span className="inline-flex items-center gap-1"><User className="h-3.5 w-3.5 text-gray-400" />{client.contactPerson}</span>}
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            <Link href={`/distributsiya/buyurtmalar/yangi?client=${client.id}&customer=${client.id}`} className={btnPrimary}><ShoppingCart className="h-4 w-4" />{d.newOrder}</Link>
            <button type="button" className={btnOutline} onClick={() => openDlg('payment')}><Banknote className="h-4 w-4" />{d.takePayment}</button>
            <Link href={`/distributsiya/akt-sverka?client=${client.id}`} className={btnOutline}><FileSpreadsheet className="h-4 w-4" />{d.tabStatement}</Link>
            <button type="button" className={btnOutline} onClick={() => openDlg('visit')}><Footprints className="h-4 w-4" />{d.visit}</button>
            {canEdit && <button type="button" className={btnOutline} onClick={() => openDlg('edit')}><Pencil className="h-4 w-4" />{d.edit}</button>}
            {isAdmin && <button type="button" className={btnOutline} onClick={() => openDlg('opening')}><Scale className="h-4 w-4" />{d.setOpening}</button>}
          </div>
        </div>

        <div className="mt-4 grid grid-cols-2 gap-x-6 gap-y-3 border-t border-gray-100 dark:border-gray-800 pt-4 sm:grid-cols-3 lg:grid-cols-6">
          <Info label={d.territory}>{client.territoryId ? terr.get(client.territoryId) ?? '—' : '—'}</Info>
          <Info label={d.category}>{client.categoryId ? cats.get(client.categoryId) ?? '—' : '—'}</Info>
          <Info label={d.agent}>
            {client.agentId ? <span className="inline-flex items-center gap-1.5"><span className="h-2 w-2 rounded-full" style={{ background: colorFor(client.agentId) }} />{staffName(refs.staff, client.agentId)}</span> : '—'}
          </Info>
          <Info label={d.expeditor}>{staffName(refs.staff, client.expeditorId)}</Info>
          <Info label={d.priceType}>{client.priceTypeId ? prices.get(client.priceTypeId) ?? '—' : '—'}</Info>
          <Info label={d.visitDays}><WeekdayChips days={client.visitDays} period={client.visitPeriodWeeks} /></Info>
          <Info label={d.balance}>
            <span className={cn('text-base font-semibold tabular-nums', balance > 0.005 ? 'text-red-600 dark:text-red-400' : balance < -0.005 ? 'text-emerald-600 dark:text-emerald-400' : 'text-gray-900 dark:text-gray-100')}>{fmtMoney(balance)}</span>
          </Info>
          <Info label={d.creditLimit}>{client.creditLimit === null ? d.noLimit : fmtMoney(client.creditLimit)}</Info>
          <Info label={d.paymentDays}>{client.paymentDays ?? '—'}</Info>
          <Info label={d.limitUsed} className="col-span-2">
            {limitPct === null ? '—' : (
              <div className="flex items-center gap-2">
                <div className="h-2 flex-1 overflow-hidden rounded-full bg-gray-100 dark:bg-gray-800">
                  <div className={cn('h-full rounded-full', limitPct >= 100 ? 'bg-red-500' : limitPct >= 80 ? 'bg-amber-500' : 'bg-emerald-500')} style={{ width: `${limitPct}%` }} />
                </div>
                <span className="text-xs tabular-nums text-gray-500 dark:text-gray-400">{Math.round(limitPct)}%</span>
              </div>
            )}
          </Info>
        </div>
        {client.note && <p className="mt-3 text-sm text-gray-500 dark:text-gray-400">{client.note}</p>}
      </div>

      <div className="mb-3 overflow-x-auto">
        <Tabs value={tab} onChange={setTab} items={[
          { key: 'orders', label: `${d.tabOrders} (${orders.length})` },
          { key: 'payments', label: `${d.tabPayments} (${payments.length})` },
          { key: 'visits', label: `${d.tabVisits} (${visits.length})` },
          { key: 'map', label: d.tabMap },
        ]} />
      </div>

      {tab === 'orders' && (
        <SimpleTable empty={d.noRows} head={[d.number, d.orderDate, d.shipDate, d.type, d.status, d.sum, d.paid]} right={[5, 6]}
          rows={orders.map(o => ({
            key: o.id,
            cells: [
              <Link key="n" href={`/distributsiya/buyurtmalar/${o.id}`} className="font-medium text-gray-900 hover:underline dark:text-gray-100">#{o.number}</Link>,
              o.orderDate, o.shipDate ?? '—', t(TYPE_LABEL[o.orderType]),
              <span key="s" className={cn('inline-flex rounded-full px-2 py-0.5 text-xs font-medium', STATUS_PILL[o.status])}>{t(STATUS_LABEL[o.status])}</span>,
              fmtMoney(o.total), fmtMoney(o.paid),
            ],
          }))} />
      )}

      {tab === 'payments' && (
        <SimpleTable empty={d.noRows} head={[d.number, d.date, d.amount, d.method, d.cashbox, d.order, d.collector, d.status, d.note]} right={[2]}
          rows={payments.map(p => ({
            key: p.id,
            cells: [
              `#${p.number}`, p.date, fmtMoney(p.amount), methodLabel(p.method), p.cashboxId ? boxes.get(p.cashboxId) ?? '—' : '—',
              p.orderId ? <Link key="o" href={`/distributsiya/buyurtmalar/${p.orderId}`} className="hover:underline">#{orderNo.get(p.orderId) ?? '…'}</Link> : '—',
              staffName(refs.staff, p.collectorId), <Pill key="s" tone={PAYMENT_TONE[p.status]}>{payStatus[p.status]}</Pill>, p.note || '—',
            ],
          }))} />
      )}

      {tab === 'visits' && (
        <SimpleTable empty={d.noVisits} head={[d.date, d.agent, d.result, d.rejectReason, d.linkedOrder, d.note]}
          rows={visits.map(v => ({
            key: v.id,
            cells: [
              v.date, staffName(refs.staff, v.agentId), <Pill key="r" tone={VISIT_TONE[v.result]}>{resultLabel[v.result]}</Pill>,
              v.reasonId ? reasons.get(v.reasonId) ?? '—' : '—',
              v.orderId ? <Link key="o" href={`/distributsiya/buyurtmalar/${v.orderId}`} className="hover:underline">#{orderNo.get(v.orderId) ?? '…'}</Link> : '—',
              v.note || '—',
            ],
          }))} />
      )}

      {tab === 'map' && (
        <div className={cn(cardCls, 'p-2')}>
          {client.lat !== null && client.lng !== null
            ? <DistMap value={{ lat: client.lat, lng: client.lng }} height={420} />
            : <Empty text={d.noLocation} icon={MapPin} />}
          {client.lat !== null && client.lng !== null && (
            <p className="px-2 pt-2 text-xs text-gray-500 dark:text-gray-400">
              {client.lat}, {client.lng} · <a className="hover:underline" href={`https://www.google.com/maps?q=${client.lat},${client.lng}`} target="_blank" rel="noreferrer">Google Maps</a>
              {' · '}<a className="hover:underline" href={`https://yandex.uz/maps/?pt=${client.lng},${client.lat}&z=17&l=map`} target="_blank" rel="noreferrer">Yandex</a>
            </p>
          )}
        </div>
      )}

      {dlg === 'edit' && (
        <ClientForm key={dlgKey} open client={client} refs={refs} isAdmin={isAdmin} userId={userId} onClose={() => setDlg(null)} onSaved={refresh} />
      )}
      {dlg === 'payment' && (
        <PaymentDialog key={dlgKey} open clientId={client.id} clientName={client.name} isAdmin={isAdmin} cashboxes={refs.cashboxes} orders={orders} onClose={() => setDlg(null)} onSaved={refresh} />
      )}
      {dlg === 'visit' && (
        <VisitDialog key={dlgKey} open clientId={client.id} clientName={client.name} reasons={refs.reasons} agentId={client.agentId} onClose={() => setDlg(null)} onSaved={refresh} />
      )}
      {dlg === 'opening' && (
        <OpeningDialog key={dlgKey} open clientId={client.id} clientName={client.name} current={opening} onClose={() => setDlg(null)} onSaved={refresh} />
      )}
    </Page>
  )
}

function BackLink({ label }: { label: string }) {
  return (
    <Link href="/distributsiya/mijozlar" className="mb-3 inline-flex items-center gap-1 text-sm text-gray-600 hover:text-gray-900 dark:text-gray-400 dark:hover:text-gray-100">
      <ArrowLeft className="h-4 w-4" />{label}
    </Link>
  )
}

function Info({ label, children, className }: { label: string; children: ReactNode; className?: string }) {
  return (
    <div className={cn('min-w-0', className)}>
      <p className="text-xs text-gray-500 dark:text-gray-400">{label}</p>
      <div className="mt-0.5 truncate text-sm text-gray-900 dark:text-gray-100">{children}</div>
    </div>
  )
}

function SimpleTable({ head, rows, right = [], empty }: { head: string[]; rows: { key: string; cells: ReactNode[] }[]; right?: number[]; empty: string }) {
  return (
    <div className={cn(cardCls, 'overflow-hidden')}>
      {rows.length === 0 ? <Empty text={empty} /> : (
        <div className="overflow-x-auto">
          <table className="w-full">
            <thead><tr>{head.map((h, i) => <th key={i} className={cn(thCls, right.includes(i) && 'text-right')}>{h}</th>)}</tr></thead>
            <tbody>
              {rows.map(r => (
                <tr key={r.key} className="hover:bg-gray-50 dark:hover:bg-gray-800/40">
                  {r.cells.map((c, i) => <td key={i} className={cn(tdCls, 'whitespace-nowrap', right.includes(i) && 'text-right tabular-nums')}>{c}</td>)}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}
