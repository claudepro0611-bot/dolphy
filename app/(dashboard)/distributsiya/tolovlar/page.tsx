'use client'

// Distributsiya -> Mijoz to'lovlari (SD «Оплаты клиентов»): every client payment
// and debt write-off of the period (+ every pending one), with agent /
// expeditor, filters, approve / reject (dist_decide_payments), cancel of an
// approved payment (dist_cancel_payment) and Excel. Pending payments also have
// their own page: /distributsiya/tasdiqlash.

import { useCallback, useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import { Ban, Check, HandCoins, Plus, X } from 'lucide-react'
import { toast } from '@/lib/toast'
import { createClient } from '@/lib/supabase/client'
import { useDict, useDistError } from '@/lib/dist/i18n'
import { db, fetchBalances, fetchClients, fmtMoney, type DistClient } from '@/lib/distribution'
import { DataTable, FilterSearchInput, filterControlCls, type DataTableFilter } from '@/components/ui/data-table'
import { DateRange, Kpi, Page, PageHeader, btnDanger, btnOutline, btnPrimary, exportXlsx, nameMap, staffName, useDistRefs, useDistRole } from '@/components/distribution/kit'
import { ConfirmModal, ExcelButton, PAY_KINDS, PAY_METHODS, PAY_STATUSES, fetchPaged, fmtDate, thisMonth, useFin, type PayMethod, type PayStatus } from '@/components/distribution/finance/common'
import { ApproveModal, PAY_COLS, decidePayments, fetchOrderNumbers, mapPay, selectColumn, usePayColumns, usePayDict, type Pay, type PayRow } from '@/components/distribution/finance/payments'
import { PaymentModal } from '@/components/distribution/finance/PaymentModal'

const D = {
  uz: {
    title: "Mijoz to'lovlari", subtitle: "Mijozlardan tushgan to'lovlar va hisobdan chiqarilgan qarzlar", add: "To'lov qo'shish",
    period: 'Davr', search: 'Mijoz, №, izoh', empty: "To'lovlar yo'q",
    pendingKpi: 'Tasdiq kutmoqda', approvedKpi: "To'langan (davr)", writeoffKpi: 'Hisobdan chiqarilgan (davr)', count: 'ta', toApprove: "Tasdiqlashga o'tish",
    approve: 'Tasdiqlash', reject: 'Rad etish', cancelPay: 'Bekor qilish', selected: 'Tanlangan',
    rejectConfirm: "Tanlangan kutilayotgan to'lovlar rad etilsinmi?", cancelConfirm: "To'lov bekor qilinsinmi? Mijoz qarzi (va kassa qoldig'i) qaytariladi.",
    done: 'Bajarildi', onlyPending: "Faqat «Kutilmoqda» to'lovlarni tanlang", sheet: "To'lovlar",
  },
  ru: {
    title: 'Оплаты клиентов', subtitle: 'Оплаты клиентов и списания долга', add: 'Добавить оплату',
    period: 'Период', search: 'Клиент, №, комментарий', empty: 'Оплат нет',
    pendingKpi: 'Ожидают подтверждения', approvedKpi: 'Оплачено (период)', writeoffKpi: 'Списано (период)', count: 'шт', toApprove: 'К подтверждению',
    approve: 'Подтвердить', reject: 'Отклонить', cancelPay: 'Отменить', selected: 'Выбрано',
    rejectConfirm: 'Отклонить выбранные ожидающие оплаты?', cancelConfirm: 'Отменить оплату? Долг клиента (и остаток кассы) будут восстановлены.',
    done: 'Выполнено', onlyPending: 'Выберите оплаты в статусе «Ожидает»', sheet: 'Оплаты',
  },
  en: {
    title: 'Client payments', subtitle: 'Client payments and debt write-offs', add: 'Add payment',
    period: 'Period', search: 'Client, no., note', empty: 'No payments',
    pendingKpi: 'Awaiting approval', approvedKpi: 'Paid (period)', writeoffKpi: 'Written off (period)', count: 'pcs', toApprove: 'Go to approval',
    approve: 'Approve', reject: 'Reject', cancelPay: 'Cancel', selected: 'Selected',
    rejectConfirm: 'Reject the selected pending payments?', cancelConfirm: "Cancel the payment? The client's debt (and the cashbox balance) are restored.",
    done: 'Done', onlyPending: 'Select payments in "Pending" status', sheet: 'Payments',
  },
} as const

export default function PaymentsPage() {
  const d = useDict(D)
  const p = usePayDict()
  const f = useFin()
  const err = useDistError()
  const { isAdmin } = useDistRole()
  const { refs, reload: reloadRefs } = useDistRefs(['staff', 'cashboxes', 'territories'])
  const [period, setPeriod] = useState(thisMonth)
  const [pays, setPays] = useState<Pay[]>([])
  const [clients, setClients] = useState<DistClient[]>([])
  const [balances, setBalances] = useState<Map<string, number>>(new Map())
  const [orderNo, setOrderNo] = useState<Map<string, number>>(new Map())
  const [loading, setLoading] = useState(true)
  const [status, setStatus] = useState<'' | PayStatus>('')
  const [kind, setKind] = useState('')
  const [agent, setAgent] = useState('')
  const [expeditor, setExpeditor] = useState('')
  const [collector, setCollector] = useState('')
  const [method, setMethod] = useState('')
  const [box, setBox] = useState('')
  const [search, setSearch] = useState('')
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [adding, setAdding] = useState(false)
  const [approving, setApproving] = useState<string[] | null>(null)
  const [rejecting, setRejecting] = useState<string[] | null>(null)
  const [cancelling, setCancelling] = useState<Pay | null>(null)
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    const s = createClient()
    try {
      // Payments of the period + every pending one (whatever its date).
      const [inPeriod, pending, cl, bal] = await Promise.all([
        fetchPaged<PayRow>(s, 'dist_payments', PAY_COLS, q => q.gte('pay_date', period.from).lte('pay_date', period.to).order('pay_date', { ascending: false }).order('number', { ascending: false })),
        fetchPaged<PayRow>(s, 'dist_payments', PAY_COLS, q => q.eq('status', 'pending').order('pay_date', { ascending: false }).order('number', { ascending: false })),
        fetchClients(s), fetchBalances(s),
      ])
      const byId = new Map<string, Pay>()
      for (const r of [...pending, ...inPeriod]) byId.set(r.id, mapPay(r))
      const list = [...byId.values()]
      setPays(list); setClients(cl); setBalances(bal); setOrderNo(await fetchOrderNumbers(s, list)); setSelected(new Set())
    } catch (e) {
      toast.error(err(e as { message?: string }))
    } finally {
      setLoading(false)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [period])
  useEffect(() => { void load() }, [load])

  const clientById = useMemo(() => new Map(clients.map(c => [c.id, c])), [clients])
  const boxName = useMemo(() => nameMap(refs.cashboxes), [refs.cashboxes])
  const C = usePayColumns({ clientById, orderNo, staff: refs.staff, cashboxes: refs.cashboxes, territories: refs.territories })
  const agents = useMemo(() => refs.staff.filter(s => s.isAgent || pays.some(x => x.agentId === s.userId)), [refs.staff, pays])
  const expeditors = useMemo(() => refs.staff.filter(s => s.isExpeditor || pays.some(x => x.expeditorId === s.userId)), [refs.staff, pays])
  const collectors = useMemo(() => {
    const ids = new Set(pays.map(x => x.collectorId).filter(Boolean) as string[])
    return refs.staff.filter(s => ids.has(s.userId))
  }, [pays, refs.staff])

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    const rank: Record<PayStatus, number> = { pending: 0, approved: 1, rejected: 2, cancelled: 3 }
    return pays.filter(x => (!status || x.status === status) && (!kind || x.kind === kind) && (!agent || x.agentId === agent)
      && (!expeditor || x.expeditorId === expeditor) && (!collector || x.collectorId === collector)
      && (!method || (x.kind === 'payment' && x.method === method)) && (!box || x.cashboxId === box)
      && (!q || `${x.number} ${clientById.get(x.clientId)?.name ?? ''} ${x.note} ${orderNo.get(x.orderId ?? '') ?? ''}`.toLowerCase().includes(q)))
      .sort((a, b) => rank[a.status] - rank[b.status] || b.payDate.localeCompare(a.payDate) || b.number - a.number)
  }, [pays, status, kind, agent, expeditor, collector, method, box, search, clientById, orderNo])

  const inPeriod = (x: Pay) => x.payDate >= period.from && x.payDate <= period.to
  const pendingAll = pays.filter(x => x.status === 'pending')
  const paidPeriod = pays.filter(x => x.status === 'approved' && x.kind === 'payment' && inPeriod(x))
  const writeoffPeriod = pays.filter(x => x.status === 'approved' && x.kind === 'writeoff' && inPeriod(x))
  const sum = (list: Pay[]) => list.reduce((s, x) => s + x.amount, 0)
  const byMethod = (m: PayMethod) => sum(paidPeriod.filter(x => x.method === m))
  const selectedPending = pays.filter(x => selected.has(x.id) && x.status === 'pending').map(x => x.id)

  async function doReject() {
    if (!rejecting) return
    setBusy(true)
    const { data, error } = await decidePayments(rejecting, false, null)
    setBusy(false)
    if (error) { toast.error(err(error)); return }
    toast.success(`${d.done}: ${(data as { done: number }).done}`)
    setRejecting(null); void load()
  }
  async function doCancel() {
    if (!cancelling) return
    setBusy(true)
    const { error } = await db(createClient()).rpc('dist_cancel_payment', { p_id: cancelling.id })
    setBusy(false)
    if (error) { toast.error(err(error)); return }
    toast.success(d.done)
    setCancelling(null); void load()
  }

  function excel() {
    exportXlsx(`tolovlar-${period.from}-${period.to}`, [{
      name: d.sheet,
      rows: filtered.map(x => {
        const c = clientById.get(x.clientId)
        return {
          [p.number]: x.number, [p.date]: fmtDate(x.payDate), [p.kind]: f[x.kind], [p.client]: c?.name ?? '',
          [p.territory]: refs.territories.find(t => t.id === c?.territoryId)?.name ?? '',
          [p.agent]: x.agentId ? staffName(refs.staff, x.agentId) : '', [p.expeditor]: x.expeditorId ? staffName(refs.staff, x.expeditorId) : '',
          [p.order]: orderNo.get(x.orderId ?? '') ?? null, [p.amount]: x.amount, [p.method]: x.kind === 'writeoff' ? '' : f[x.method],
          [p.cashbox]: boxName.get(x.cashboxId ?? '') ?? '', [p.collector]: x.collectorId ? staffName(refs.staff, x.collectorId) : '',
          [p.status]: f[x.status], [p.note]: x.note,
        }
      }),
    }])
  }

  const columns = [
    ...(isAdmin ? [selectColumn(filtered, selected, setSelected)] : []),
    { ...C.number, hideable: false }, C.date, C.kind, C.client, { ...C.territory, defaultVisible: false }, C.agent, C.expeditor, C.order,
    C.amount, C.method, C.cashbox, { ...C.collector, defaultVisible: false }, C.status, C.note,
  ]

  const sel = (value: string, set: (v: string) => void, opts: { value: string; label: string }[]) => (
    <select value={value} onChange={e => set(e.target.value)} className={filterControlCls}>
      <option value="">{f.all}</option>{opts.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
    </select>
  )
  const filters: DataTableFilter[] = [
    { id: 'period', label: d.period, wide: true, render: () => <DateRange from={period.from} to={period.to} onChange={(a, b) => setPeriod({ from: a, to: b })} /> },
    { id: 'agent', label: p.agent, render: () => sel(agent, setAgent, agents.map(s => ({ value: s.userId, label: s.fullName }))) },
    { id: 'expeditor', label: p.expeditor, render: () => sel(expeditor, setExpeditor, expeditors.map(s => ({ value: s.userId, label: s.fullName }))) },
    { id: 'kind', label: p.kind, render: () => sel(kind, setKind, PAY_KINDS.map(k => ({ value: k, label: f[k] }))) },
    { id: 'cashbox', label: p.cashbox, render: () => sel(box, setBox, refs.cashboxes.map(b => ({ value: b.id, label: b.name }))) },
    { id: 'method', label: p.method, render: () => sel(method, setMethod, PAY_METHODS.map(m => ({ value: m, label: f[m] }))) },
    { id: 'status', label: p.status, render: () => sel(status, v => setStatus(v as PayStatus | ''), PAY_STATUSES.map(s => ({ value: s, label: f[s] }))) },
    { id: 'collector', label: p.collector, defaultVisible: false, render: () => sel(collector, setCollector, collectors.map(s => ({ value: s.userId, label: s.fullName }))) },
    { id: 'search', label: f.search, wide: true, render: () => <FilterSearchInput value={search} onChange={setSearch} placeholder={d.search} /> },
  ]
  const active = !!(status || kind || agent || expeditor || collector || method || box || search)

  return (
    <Page>
      <PageHeader title={d.title} subtitle={d.subtitle} icon={HandCoins}
        actions={<>
          <button type="button" className={btnPrimary} onClick={() => { void reloadRefs(); setAdding(true) }}><Plus className="h-4 w-4" />{d.add}</button>
          <ExcelButton onClick={excel} disabled={!filtered.length} />
        </>} />

      <div className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-6">
        <Link href="/distributsiya/tasdiqlash" className="block rounded-xl transition-all duration-200 hover:shadow-md">
          <Kpi label={d.pendingKpi} value={fmtMoney(sum(pendingAll))} sub={`${pendingAll.length} ${d.count} · ${d.toApprove}`} tone={pendingAll.length ? 'amber' : undefined} />
        </Link>
        <Kpi label={d.approvedKpi} value={fmtMoney(sum(paidPeriod))} sub={`${paidPeriod.length} ${d.count}`} tone="green" />
        {PAY_METHODS.map(m => <Kpi key={m} label={f[m]} value={fmtMoney(byMethod(m))} />)}
        <Kpi label={d.writeoffKpi} value={fmtMoney(sum(writeoffPeriod))} sub={`${writeoffPeriod.length} ${d.count}`} />
      </div>

      <DataTable
        tableId="dist-payments-v2" rows={filtered} columns={columns} getRowId={x => x.id} loading={loading} totals
        emptyIcon={HandCoins} emptyText={d.empty} filters={filters}
        resetKey={`${period.from}|${period.to}|${status}|${kind}|${agent}|${expeditor}|${collector}|${method}|${box}|${search}`}
        filtersActive={active}
        onResetFilters={() => { setStatus(''); setKind(''); setAgent(''); setExpeditor(''); setCollector(''); setMethod(''); setBox(''); setSearch(''); setPeriod(thisMonth()) }}
        rowClassName={x => (x.status === 'cancelled' || x.status === 'rejected') && 'opacity-60'}
        actions={isAdmin ? x => (
          <div className="flex justify-end gap-1">
            {x.status === 'pending' && <>
              <button type="button" title={d.approve} onClick={e => { e.stopPropagation(); setApproving([x.id]) }} className="rounded-md p-1.5 text-emerald-600 hover:bg-emerald-50 dark:text-emerald-400 dark:hover:bg-emerald-950"><Check className="h-4 w-4" /></button>
              <button type="button" title={d.reject} onClick={e => { e.stopPropagation(); setRejecting([x.id]) }} className="rounded-md p-1.5 text-red-600 hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-950"><X className="h-4 w-4" /></button>
            </>}
            {x.status === 'approved' && <button type="button" title={d.cancelPay} onClick={e => { e.stopPropagation(); setCancelling(x) }} className="rounded-md p-1.5 text-gray-400 hover:bg-gray-100 hover:text-red-600 dark:hover:bg-gray-800 dark:hover:text-red-400"><Ban className="h-4 w-4" /></button>}
          </div>
        ) : undefined}
        beforeTable={isAdmin && selected.size > 0 ? (
          <div className="flex flex-wrap items-center gap-2 rounded-xl border border-gray-100 dark:border-gray-800 bg-white dark:bg-gray-900 px-3 py-2">
            <span className="text-sm text-gray-600 dark:text-gray-300">{d.selected}: <b>{selected.size}</b></span>
            <button type="button" className={btnPrimary} disabled={busy} onClick={() => { if (!selectedPending.length) toast.error(d.onlyPending); else setApproving(selectedPending) }}><Check className="h-4 w-4" />{d.approve} ({selectedPending.length})</button>
            <button type="button" className={btnDanger} disabled={busy} onClick={() => { if (!selectedPending.length) toast.error(d.onlyPending); else setRejecting(selectedPending) }}><X className="h-4 w-4" />{d.reject}</button>
            <button type="button" className={btnOutline} onClick={() => setSelected(new Set())}>{f.cancel}</button>
          </div>
        ) : undefined}
      />

      <PaymentModal open={adding} onClose={() => setAdding(false)} onSaved={() => { void load() }}
        clients={clients} staff={refs.staff} cashboxes={refs.cashboxes} balances={balances} isAdmin={isAdmin} />
      <ApproveModal ids={approving} pays={pays} cashboxes={refs.cashboxes} onClose={() => setApproving(null)} onDone={() => { void load() }} />
      <ConfirmModal open={!!rejecting} text={d.rejectConfirm} danger busy={busy} onClose={() => setRejecting(null)} onConfirm={() => { void doReject() }} />
      <ConfirmModal open={!!cancelling} text={`#${cancelling?.number ?? ''} · ${fmtMoney(cancelling?.amount ?? 0)} — ${d.cancelConfirm}`} danger busy={busy}
        onClose={() => setCancelling(null)} onConfirm={() => { void doCancel() }} />
    </Page>
  )
}
