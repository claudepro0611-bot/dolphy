'use client'

// Distributsiya -> To'lovni tasdiqlash (SD «Подтверждение оплаты»): payments
// collected by agents / expeditors (dist_payments status 'pending'). An admin
// approves them into a cashbox (asked for when a payment has none) or rejects
// them, one by one or in bulk (dist_decide_payments).

import { useCallback, useEffect, useMemo, useState } from 'react'
import { Check, ClipboardCheck, X } from 'lucide-react'
import { toast } from '@/lib/toast'
import { createClient } from '@/lib/supabase/client'
import { useDict, useDistError } from '@/lib/dist/i18n'
import { fetchClients, fmtMoney, type DistClient } from '@/lib/distribution'
import { DataTable, filterControlCls, type DataTableFilter } from '@/components/ui/data-table'
import { DateRange, Kpi, Page, PageHeader, btnDanger, btnOutline, btnPrimary, exportXlsx, nameMap, staffName, useDistRefs, useDistRole } from '@/components/distribution/kit'
import { ConfirmModal, ExcelButton, PAY_METHODS, fetchPaged, fmtDate, useFin, type PayMethod } from '@/components/distribution/finance/common'
import { ApproveModal, PAY_COLS, decidePayments, fetchOrderNumbers, mapPay, selectColumn, usePayColumns, usePayDict, type Pay, type PayRow } from '@/components/distribution/finance/payments'

const D = {
  uz: {
    title: "To'lovni tasdiqlash", subtitle: "Agent va ekspeditorlar yig'gan, tasdiq kutayotgan to'lovlar", period: 'Davr',
    empty: "Tasdiq kutayotgan to'lov yo'q", pending: 'Kutilmoqda', count: 'ta', noBox: 'Kassasiz', approve: 'Tasdiqlash', reject: 'Rad etish',
    approveAll: 'Hammasini tasdiqlash', selected: 'Tanlangan', rejectConfirm: "Tanlangan to'lovlar rad etilsinmi? Mijoz qarzi o'zgarmaydi.",
    done: 'Bajarildi', sheet: 'Tasdiqlash', readOnly: "To'lovlarni faqat administrator tasdiqlaydi.",
  },
  ru: {
    title: 'Подтверждение оплаты', subtitle: 'Оплаты, собранные агентами и экспедиторами и ожидающие подтверждения', period: 'Период',
    empty: 'Нет оплат на подтверждение', pending: 'Ожидают', count: 'шт', noBox: 'Без кассы', approve: 'Подтвердить', reject: 'Отклонить',
    approveAll: 'Подтвердить все', selected: 'Выбрано', rejectConfirm: 'Отклонить выбранные оплаты? Долг клиента не изменится.',
    done: 'Выполнено', sheet: 'Подтверждение', readOnly: 'Оплаты подтверждает только администратор.',
  },
  en: {
    title: 'Payment approval', subtitle: 'Payments collected by agents and expeditors awaiting approval', period: 'Period',
    empty: 'No payments awaiting approval', pending: 'Pending', count: 'pcs', noBox: 'No cashbox', approve: 'Approve', reject: 'Reject',
    approveAll: 'Approve all', selected: 'Selected', rejectConfirm: "Reject the selected payments? The client's debt does not change.",
    done: 'Done', sheet: 'Approval', readOnly: 'Only an administrator approves payments.',
  },
} as const

/** Who collected the payment: the collector, else the user who entered it. */
const collectorOf = (x: Pay) => x.collectorId ?? x.createdBy ?? ''

export default function ApprovalPage() {
  const d = useDict(D)
  const p = usePayDict()
  const f = useFin()
  const err = useDistError()
  const { isAdmin } = useDistRole()
  const { refs } = useDistRefs(['staff', 'cashboxes', 'territories'])
  const [pays, setPays] = useState<Pay[]>([])
  const [clients, setClients] = useState<DistClient[]>([])
  const [orderNo, setOrderNo] = useState<Map<string, number>>(new Map())
  const [loading, setLoading] = useState(true)
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [collector, setCollector] = useState('')
  const [method, setMethod] = useState('')
  const [territory, setTerritory] = useState('')
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [approving, setApproving] = useState<string[] | null>(null)
  const [rejecting, setRejecting] = useState<string[] | null>(null)
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    const s = createClient()
    try {
      const [rows, cl] = await Promise.all([
        fetchPaged<PayRow>(s, 'dist_payments', PAY_COLS, q => q.eq('status', 'pending').order('pay_date', { ascending: false }).order('number', { ascending: false })),
        fetchClients(s),
      ])
      const list = rows.map(mapPay)
      setPays(list); setClients(cl); setOrderNo(await fetchOrderNumbers(s, list)); setSelected(new Set())
    } catch (e) {
      toast.error(err(e as { message?: string }))
    } finally {
      setLoading(false)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  useEffect(() => { void load() }, [load])

  const clientById = useMemo(() => new Map(clients.map(c => [c.id, c])), [clients])
  const terrName = useMemo(() => nameMap(refs.territories), [refs.territories])
  const C = usePayColumns({ clientById, orderNo, staff: refs.staff, cashboxes: refs.cashboxes, territories: refs.territories })
  const collectors = useMemo(() => {
    const ids = new Set(pays.map(x => x.collectorId ?? x.createdBy ?? '').filter(Boolean))
    return refs.staff.filter(s => ids.has(s.userId))
  }, [pays, refs.staff])

  const filtered = useMemo(() => pays.filter(x => (!from || x.payDate >= from) && (!to || x.payDate <= to)
    && (!collector || collectorOf(x) === collector) && (!method || x.method === method)
    && (!territory || clientById.get(x.clientId)?.territoryId === territory)), [pays, from, to, collector, method, territory, clientById])

  const sum = (list: Pay[]) => list.reduce((s, x) => s + x.amount, 0)
  const byMethod = (m: PayMethod) => sum(filtered.filter(x => x.method === m))
  const noBox = filtered.filter(x => !x.cashboxId)
  const selectedIds = filtered.filter(x => selected.has(x.id)).map(x => x.id)

  async function doReject() {
    if (!rejecting) return
    setBusy(true)
    const { data, error } = await decidePayments(rejecting, false, null)
    setBusy(false)
    if (error) { toast.error(err(error)); return }
    toast.success(`${d.done}: ${(data as { done: number }).done}`)
    setRejecting(null); void load()
  }

  function excel() {
    exportXlsx('tolov-tasdiqlash', [{
      name: d.sheet,
      rows: filtered.map(x => {
        const c = clientById.get(x.clientId)
        return {
          [p.number]: x.number, [p.date]: fmtDate(x.payDate), [p.collector]: collectorOf(x) ? staffName(refs.staff, collectorOf(x)) : '',
          [p.client]: c?.name ?? '', [p.territory]: terrName.get(c?.territoryId ?? '') ?? '', [p.agent]: x.agentId ? staffName(refs.staff, x.agentId) : '',
          [p.order]: orderNo.get(x.orderId ?? '') ?? null, [p.amount]: x.amount, [p.method]: f[x.method], [p.note]: x.note,
        }
      }),
    }])
  }

  const columns = [
    ...(isAdmin ? [selectColumn(filtered, selected, setSelected)] : []),
    C.date, { ...C.number, defaultVisible: false }, C.collector, C.client, C.territory, C.agent, { ...C.expeditor, defaultVisible: false },
    C.order, C.amount, C.method, C.cashbox, C.note,
  ]

  const sel = (value: string, set: (v: string) => void, opts: { value: string; label: string }[]) => (
    <select value={value} onChange={e => set(e.target.value)} className={filterControlCls}>
      <option value="">{f.all}</option>{opts.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
    </select>
  )
  const filters: DataTableFilter[] = [
    { id: 'period', label: d.period, wide: true, render: () => <DateRange from={from} to={to} onChange={(a, b) => { setFrom(a); setTo(b) }} /> },
    { id: 'collector', label: p.collector, render: () => sel(collector, setCollector, collectors.map(s => ({ value: s.userId, label: s.fullName }))) },
    { id: 'method', label: p.method, render: () => sel(method, setMethod, PAY_METHODS.map(m => ({ value: m, label: f[m] }))) },
    { id: 'territory', label: p.territory, render: () => sel(territory, setTerritory, refs.territories.map(t => ({ value: t.id, label: t.name }))) },
  ]

  return (
    <Page>
      <PageHeader title={d.title} subtitle={d.subtitle} icon={ClipboardCheck}
        actions={<>
          {isAdmin && <button type="button" className={btnPrimary} disabled={!filtered.length} onClick={() => setApproving(filtered.map(x => x.id))}><Check className="h-4 w-4" />{d.approveAll} ({filtered.length})</button>}
          <ExcelButton onClick={excel} disabled={!filtered.length} />
        </>} />

      <div className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-5">
        <Kpi label={d.pending} value={fmtMoney(sum(filtered))} sub={`${filtered.length} ${d.count}`} tone={filtered.length ? 'amber' : undefined} />
        {PAY_METHODS.map(m => <Kpi key={m} label={f[m]} value={fmtMoney(byMethod(m))} />)}
        <Kpi label={d.noBox} value={fmtMoney(sum(noBox))} sub={`${noBox.length} ${d.count}`} />
      </div>

      {!isAdmin && <p className="mb-3 text-sm text-gray-500 dark:text-gray-400">{d.readOnly}</p>}

      <DataTable
        tableId="dist-payment-approval" rows={filtered} columns={columns} getRowId={x => x.id} loading={loading} totals
        emptyIcon={ClipboardCheck} emptyText={d.empty} filters={filters}
        resetKey={`${from}|${to}|${collector}|${method}|${territory}`}
        filtersActive={!!(from || to || collector || method || territory)}
        onResetFilters={() => { setFrom(''); setTo(''); setCollector(''); setMethod(''); setTerritory('') }}
        actions={isAdmin ? x => (
          <div className="flex justify-end gap-1">
            <button type="button" title={d.approve} onClick={e => { e.stopPropagation(); setApproving([x.id]) }} className="rounded-md p-1.5 text-emerald-600 hover:bg-emerald-50 dark:text-emerald-400 dark:hover:bg-emerald-950"><Check className="h-4 w-4" /></button>
            <button type="button" title={d.reject} onClick={e => { e.stopPropagation(); setRejecting([x.id]) }} className="rounded-md p-1.5 text-red-600 hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-950"><X className="h-4 w-4" /></button>
          </div>
        ) : undefined}
        beforeTable={isAdmin && selectedIds.length > 0 ? (
          <div className="flex flex-wrap items-center gap-2 rounded-xl border border-gray-100 dark:border-gray-800 bg-white dark:bg-gray-900 px-3 py-2">
            <span className="text-sm text-gray-600 dark:text-gray-300">
              {d.selected}: <b>{selectedIds.length}</b> · <b className="tabular-nums">{fmtMoney(sum(filtered.filter(x => selected.has(x.id))))}</b>
            </span>
            <button type="button" className={btnPrimary} disabled={busy} onClick={() => setApproving(selectedIds)}><Check className="h-4 w-4" />{d.approve}</button>
            <button type="button" className={btnDanger} disabled={busy} onClick={() => setRejecting(selectedIds)}><X className="h-4 w-4" />{d.reject}</button>
            <button type="button" className={btnOutline} onClick={() => setSelected(new Set())}>{f.cancel}</button>
          </div>
        ) : undefined}
      />

      <ApproveModal ids={approving} pays={pays} cashboxes={refs.cashboxes} onClose={() => setApproving(null)} onDone={() => { void load() }} />
      <ConfirmModal open={!!rejecting} text={`${rejecting?.length ?? 0} ${d.count} — ${d.rejectConfirm}`} danger busy={busy}
        onClose={() => setRejecting(null)} onConfirm={() => { void doReject() }} />
    </Page>
  )
}
