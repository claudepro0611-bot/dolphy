'use client'

// Distributsiya -> Qarzlar: client debt aging on a date (dist_debt_aging, FIFO:
// payments / returns close the oldest debts first), advances in their own tab,
// overdue flag by the client's payment days, quick Akt sverka, and SD «Долги по
// агентам и экспедиторам»: debts summed by the client's agent / expeditor.

import { useCallback, useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import { AlertTriangle, FileText, ReceiptText, Users } from 'lucide-react'
import { toast } from '@/lib/toast'
import { createClient } from '@/lib/supabase/client'
import { useSession } from '@/lib/session/SessionContext'
import { useDict, useDistError } from '@/lib/dist/i18n'
import { db, fetchClients, fmtMoney, tashkentToday, type DistClient } from '@/lib/distribution'
import { DataTable, FilterSearchInput, filterControlCls, type DataTableColumn, type DataTableFilter } from '@/components/ui/data-table'
import { Kpi, Page, PageHeader, Pill, Tabs, exportXlsx, inputCls, nameMap, staffName, useDistRefs } from '@/components/distribution/kit'
import { ExcelButton, daysBetween, fmtDate, n, useFin } from '@/components/distribution/finance/common'
import { StatementModal } from '@/components/distribution/finance/StatementModal'
import { DateInput } from '@/components/ui/date-input'

const D = {
  uz: {
    title: 'Qarzlar', subtitle: 'Mijozlar qarzi muddatlar bo\'yicha', onDate: 'Sana', debts: 'Qarzdorlar', advances: 'Avanslar',
    client: 'Mijoz', territory: 'Hudud', agent: 'Agent', category: 'Kategoriya', balance: 'Qarz', advance: 'Avans',
    oldest: 'Eng eski qarz', days: 'kun', overdue: "Muddati o'tgan", payDays: 'Muddat', akt: 'Akt sverka', search: 'Mijoz, telefon',
    totalDebt: 'Jami qarz', totalAdvance: 'Jami avans', overdueSum: "Muddati o'tgan qarzdorlar", d90sum: '90 kundan eski', clients: 'mijoz',
    onlyOverdue: "Faqat muddati o'tganlar", empty: "Qarz yo'q", emptyAdv: "Avans yo'q", sheet: 'Qarzlar', sheetAdv: 'Avanslar',
    byStaff: "Agent / ekspeditor bo'yicha", expeditor: 'Ekspeditor', byAgent: "Agentlar bo'yicha", byExp: "Ekspeditorlar bo'yicha",
    debtors: 'Qarzdorlar', over30: '30 kundan eski', over90: '90 kundan eski', share: 'Ulush', unassigned: 'Biriktirilmagan', sheetAgents: 'Agentlar', sheetExp: 'Ekspeditorlar',
  },
  ru: {
    title: 'Долги', subtitle: 'Долги клиентов по срокам', onDate: 'Дата', debts: 'Должники', advances: 'Авансы',
    client: 'Клиент', territory: 'Территория', agent: 'Агент', category: 'Категория', balance: 'Долг', advance: 'Аванс',
    oldest: 'Самый старый долг', days: 'дн', overdue: 'Просрочен', payDays: 'Срок', akt: 'Акт сверки', search: 'Клиент, телефон',
    totalDebt: 'Общий долг', totalAdvance: 'Всего авансов', overdueSum: 'Просроченные должники', d90sum: 'Старше 90 дней', clients: 'клиентов',
    onlyOverdue: 'Только просроченные', empty: 'Долгов нет', emptyAdv: 'Авансов нет', sheet: 'Долги', sheetAdv: 'Авансы',
    byStaff: 'По агентам и экспедиторам', expeditor: 'Экспедитор', byAgent: 'По агентам', byExp: 'По экспедиторам',
    debtors: 'Должники', over30: 'Старше 30 дней', over90: 'Старше 90 дней', share: 'Доля', unassigned: 'Не закреплён', sheetAgents: 'Агенты', sheetExp: 'Экспедиторы',
  },
  en: {
    title: 'Debts', subtitle: 'Client debts by age', onDate: 'Date', debts: 'Debtors', advances: 'Advances',
    client: 'Client', territory: 'Territory', agent: 'Agent', category: 'Category', balance: 'Debt', advance: 'Advance',
    oldest: 'Oldest debt', days: 'd', overdue: 'Overdue', payDays: 'Terms', akt: 'Statement', search: 'Client, phone',
    totalDebt: 'Total debt', totalAdvance: 'Total advances', overdueSum: 'Overdue debtors', d90sum: 'Older than 90 days', clients: 'clients',
    onlyOverdue: 'Overdue only', empty: 'No debts', emptyAdv: 'No advances', sheet: 'Debts', sheetAdv: 'Advances',
    byStaff: 'By agent / expeditor', expeditor: 'Expeditor', byAgent: 'By agent', byExp: 'By expeditor',
    debtors: 'Debtors', over30: 'Older than 30 days', over90: 'Older than 90 days', share: 'Share', unassigned: 'Unassigned', sheetAgents: 'Agents', sheetExp: 'Expeditors',
  },
} as const

interface Aging { clientId: string; balance: number; b: [number, number, number, number, number, number]; oldest: string | null }
interface Row extends Aging { client: DistClient | undefined; age: number | null; overdue: boolean }
const BUCKETS = ['0–7', '8–15', '16–30', '31–60', '61–90', '90+']
interface StaffRow { id: string; name: string; count: number; debt: number; over30: number; over90: number }

export default function DebtsPage() {
  const d = useDict(D)
  const f = useFin()
  const err = useDistError()
  const companyName = useSession().company?.name ?? undefined
  const { refs } = useDistRefs(['staff', 'territories', 'categories'])
  const [date, setDate] = useState(tashkentToday())
  const [aging, setAging] = useState<Aging[]>([])
  const [clients, setClients] = useState<DistClient[]>([])
  const [loading, setLoading] = useState(true)
  const [tab, setTab] = useState<'debts' | 'advances' | 'staff'>('debts')
  const [staffBy, setStaffBy] = useState<'agent' | 'expeditor'>('agent')
  const [agent, setAgent] = useState('')
  const [expeditor, setExpeditor] = useState('')
  const [territory, setTerritory] = useState('')
  const [category, setCategory] = useState('')
  const [search, setSearch] = useState('')
  const [onlyOverdue, setOnlyOverdue] = useState(false)
  const [akt, setAkt] = useState<DistClient | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    const s = createClient()
    const [ag, cl] = await Promise.all([db(s).rpc('dist_debt_aging', { p_date: date }), fetchClients(s)])
    setLoading(false)
    if (ag.error) { toast.error(err(ag.error)); return }
    type R = { client_id: string; balance: number; d0_7: number; d8_15: number; d16_30: number; d31_60: number; d61_90: number; d90: number; oldest: string | null }
    setAging(((ag.data ?? []) as R[]).map(r => ({ clientId: r.client_id, balance: n(r.balance), b: [n(r.d0_7), n(r.d8_15), n(r.d16_30), n(r.d31_60), n(r.d61_90), n(r.d90)], oldest: r.oldest })))
    setClients(cl)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [date])
  useEffect(() => { void load() }, [load])

  const clientById = useMemo(() => new Map(clients.map(c => [c.id, c])), [clients])
  const terrName = useMemo(() => nameMap(refs.territories), [refs.territories])
  const catName = useMemo(() => nameMap(refs.categories), [refs.categories])

  const rows: Row[] = useMemo(() => aging.map(a => {
    const c = clientById.get(a.clientId)
    const age = a.oldest ? daysBetween(a.oldest, date) : null
    return { ...a, client: c, age, overdue: a.balance > 0 && age !== null && c?.paymentDays !== null && c?.paymentDays !== undefined && age > c.paymentDays }
  }), [aging, clientById, date])

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    return rows.filter(r => (tab === 'debts' ? r.balance > 0 : r.balance < 0)
      && (!agent || r.client?.agentId === agent) && (!expeditor || r.client?.expeditorId === expeditor) && (!territory || r.client?.territoryId === territory) && (!category || r.client?.categoryId === category)
      && (!onlyOverdue || r.overdue)
      && (!q || `${r.client?.name ?? ''} ${r.client?.number ?? ''} ${r.client?.phone ?? ''}`.toLowerCase().includes(q)))
      .sort((a, b) => Math.abs(b.balance) - Math.abs(a.balance))
  }, [rows, tab, agent, expeditor, territory, category, onlyOverdue, search])

  const debtors = rows.filter(r => r.balance > 0)
  const totalDebt = debtors.reduce((s, r) => s + r.balance, 0)
  const totalAdv = rows.filter(r => r.balance < 0).reduce((s, r) => s - r.balance, 0)
  const overdueRows = debtors.filter(r => r.overdue)
  const d90 = debtors.reduce((s, r) => s + r.b[5], 0)
  const agents = refs.staff.filter(s => s.isAgent)
  const expeditors = refs.staff.filter(s => s.isExpeditor)

  // SD «Долги по агентам и экспедиторам»: debtors grouped by the client's agent / expeditor.
  const staffRows = useMemo(() => {
    const group = (key: 'agentId' | 'expeditorId'): StaffRow[] => {
      const m = new Map<string, StaffRow>()
      for (const r of rows) {
        if (r.balance <= 0 || (territory && r.client?.territoryId !== territory) || (category && r.client?.categoryId !== category)) continue
        const id = r.client?.[key] ?? ''
        const x = m.get(id) ?? { id, name: id ? staffName(refs.staff, id) : d.unassigned, count: 0, debt: 0, over30: 0, over90: 0 }
        x.count++; x.debt += r.balance; x.over30 += r.b[3] + r.b[4] + r.b[5]; x.over90 += r.b[5]
        m.set(id, x)
      }
      return [...m.values()].sort((a, b) => b.debt - a.debt)
    }
    return { agent: group('agentId'), expeditor: group('expeditorId') }
  }, [rows, territory, category, refs.staff, d.unassigned])
  const staffList = staffRows[staffBy]
  const staffTotal = staffList.reduce((s, x) => s + x.debt, 0)
  const dash = <span className="text-gray-300 dark:text-gray-600">—</span>
  const staffColumns: DataTableColumn<StaffRow>[] = [
    { id: 'name', label: staffBy === 'agent' ? d.agent : d.expeditor, hideable: false, sortValue: x => x.name, render: x => <span className={x.id ? 'font-medium text-gray-900 dark:text-gray-100' : 'text-gray-400'}>{x.name}</span> },
    { id: 'count', label: d.debtors, align: 'right', sortValue: x => x.count, render: x => x.count, className: 'tabular-nums', sum: l => l.reduce((s, x) => s + x.count, 0) },
    { id: 'debt', label: d.totalDebt, align: 'right', hideable: false, sortValue: x => x.debt, render: x => <span className="font-semibold tabular-nums text-red-600 dark:text-red-400">{fmtMoney(x.debt)}</span>, sum: l => fmtMoney(l.reduce((s, x) => s + x.debt, 0)) },
    { id: 'over30', label: d.over30, align: 'right', sortValue: x => x.over30, render: x => (x.over30 ? <span className="tabular-nums text-amber-600 dark:text-amber-400">{fmtMoney(x.over30)}</span> : dash), sum: l => fmtMoney(l.reduce((s, x) => s + x.over30, 0)) },
    { id: 'over90', label: d.over90, align: 'right', sortValue: x => x.over90, render: x => (x.over90 ? <span className="tabular-nums text-red-600 dark:text-red-400">{fmtMoney(x.over90)}</span> : dash), sum: l => fmtMoney(l.reduce((s, x) => s + x.over90, 0)) },
    { id: 'share', label: d.share, align: 'right', sortValue: x => x.debt, render: x => <span className="tabular-nums text-gray-500 dark:text-gray-400">{staffTotal ? Math.round((x.debt / staffTotal) * 100) : 0}%</span> },
  ]

  function excel() {
    const base = (r: Row) => ({ [d.client]: r.client?.name ?? '', '№': r.client?.number ?? null, [d.territory]: terrName.get(r.client?.territoryId ?? '') ?? '', [d.agent]: r.client?.agentId ? staffName(refs.staff, r.client.agentId) : '' })
    exportXlsx(`qarzlar-${date}`, [
      { name: d.sheet, rows: rows.filter(r => r.balance > 0).map(r => ({ ...base(r), [d.balance]: r.balance, ...Object.fromEntries(BUCKETS.map((b, i) => [b, r.b[i]])), [d.oldest]: fmtDate(r.oldest), [d.payDays]: r.client?.paymentDays ?? null, [d.overdue]: r.overdue ? d.overdue : '' })) },
      { name: d.sheetAdv, rows: rows.filter(r => r.balance < 0).map(r => ({ ...base(r), [d.advance]: -r.balance })) },
      ...(['agent', 'expeditor'] as const).map(k => ({ name: k === 'agent' ? d.sheetAgents : d.sheetExp, rows: staffRows[k].map(x => ({ [k === 'agent' ? d.agent : d.expeditor]: x.name, [d.debtors]: x.count, [d.totalDebt]: x.debt, [d.over30]: x.over30, [d.over90]: x.over90 })) })),
    ])
  }

  const sumCol = (i: number) => (list: Row[]) => fmtMoney(list.reduce((s, r) => s + r.b[i], 0))
  const columns: DataTableColumn<Row>[] = [
    {
      id: 'client', label: d.client, hideable: false, maxWidth: 260, sortValue: r => r.client?.name ?? '',
      render: r => (
        <div className="flex items-center gap-1.5">
          <Link href={`/distributsiya/mijozlar/${r.clientId}`} onClick={e => e.stopPropagation()} className="font-medium text-gray-900 hover:underline dark:text-gray-100">{r.client?.name ?? '—'}</Link>
          {r.overdue && <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-red-500" aria-label={d.overdue} />}
        </div>
      ),
    },
    { id: 'territory', label: d.territory, render: r => terrName.get(r.client?.territoryId ?? '') ?? '—', sortValue: r => terrName.get(r.client?.territoryId ?? '') ?? '' },
    { id: 'category', label: d.category, render: r => catName.get(r.client?.categoryId ?? '') ?? '—', defaultVisible: false },
    { id: 'agent', label: d.agent, render: r => staffName(refs.staff, r.client?.agentId), sortValue: r => staffName(refs.staff, r.client?.agentId) },
    {
      id: 'balance', label: tab === 'debts' ? d.balance : d.advance, align: 'right', hideable: false, sortValue: r => Math.abs(r.balance),
      render: r => <span className={tab === 'debts' ? 'font-semibold tabular-nums text-red-600 dark:text-red-400' : 'font-semibold tabular-nums text-emerald-600 dark:text-emerald-400'}>{fmtMoney(Math.abs(r.balance))}</span>,
      sum: list => fmtMoney(list.reduce((s, r) => s + Math.abs(r.balance), 0)),
    },
    ...(tab === 'debts' ? [
      ...BUCKETS.map((b, i): DataTableColumn<Row> => ({
        id: `b${i}`, label: b, align: 'right', sortValue: r => r.b[i], sum: sumCol(i),
        render: r => (r.b[i] ? <span className={i >= 4 ? 'tabular-nums text-red-600 dark:text-red-400' : i >= 3 ? 'tabular-nums text-amber-600 dark:text-amber-400' : 'tabular-nums'}>{fmtMoney(r.b[i])}</span> : <span className="text-gray-300 dark:text-gray-600">—</span>),
      })),
      { id: 'oldest', label: d.oldest, sortValue: (r: Row) => r.oldest, render: (r: Row) => <span className="whitespace-nowrap">{fmtDate(r.oldest)}{r.age !== null && <span className="ml-1 text-xs text-gray-400">({r.age} {d.days})</span>}</span> },
      { id: 'terms', label: d.payDays, align: 'right' as const, sortValue: (r: Row) => r.client?.paymentDays ?? null, render: (r: Row) => (r.overdue ? <Pill tone="red">{r.client?.paymentDays} {d.days}</Pill> : r.client?.paymentDays !== null && r.client?.paymentDays !== undefined ? `${r.client.paymentDays} ${d.days}` : '—') },
    ] : []),
  ]

  const filters: DataTableFilter[] = [
    { id: 'date', label: d.onDate, render: () => <DateInput value={date} onChange={e => setDate(e.target.value || tashkentToday())} className={inputCls} /> },
    { id: 'agent', label: d.agent, render: () => <select value={agent} onChange={e => setAgent(e.target.value)} className={filterControlCls}><option value="">{f.all}</option>{agents.map(s => <option key={s.userId} value={s.userId}>{s.fullName}</option>)}</select> },
    { id: 'expeditor', label: d.expeditor, defaultVisible: false, render: () => <select value={expeditor} onChange={e => setExpeditor(e.target.value)} className={filterControlCls}><option value="">{f.all}</option>{expeditors.map(s => <option key={s.userId} value={s.userId}>{s.fullName}</option>)}</select> },
    { id: 'territory', label: d.territory, render: () => <select value={territory} onChange={e => setTerritory(e.target.value)} className={filterControlCls}><option value="">{f.all}</option>{refs.territories.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}</select> },
    { id: 'category', label: d.category, render: () => <select value={category} onChange={e => setCategory(e.target.value)} className={filterControlCls}><option value="">{f.all}</option>{refs.categories.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}</select> },
    { id: 'overdue', label: d.overdue, render: () => <label className="flex h-9 items-center gap-2 text-sm text-gray-700 dark:text-gray-300"><input type="checkbox" checked={onlyOverdue} onChange={e => setOnlyOverdue(e.target.checked)} className="h-4 w-4 accent-slate-900" />{d.onlyOverdue}</label> },
    { id: 'search', label: f.search, wide: true, render: () => <FilterSearchInput value={search} onChange={setSearch} placeholder={d.search} /> },
  ]

  return (
    <Page>
      <PageHeader title={d.title} subtitle={`${d.subtitle} · ${fmtDate(date)}`} icon={ReceiptText} actions={<ExcelButton onClick={excel} disabled={!rows.length} />} />

      <div className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Kpi label={d.totalDebt} value={fmtMoney(totalDebt)} sub={`${debtors.length} ${d.clients}`} tone={totalDebt > 0 ? 'red' : undefined} />
        <Kpi label={d.overdueSum} value={fmtMoney(overdueRows.reduce((s, r) => s + r.balance, 0))} sub={`${overdueRows.length} ${d.clients}`} tone={overdueRows.length ? 'amber' : undefined} />
        <Kpi label={d.d90sum} value={fmtMoney(d90)} tone={d90 > 0 ? 'red' : undefined} />
        <Kpi label={d.totalAdvance} value={fmtMoney(totalAdv)} tone="green" />
      </div>

      <div className="mb-3">
        <Tabs value={tab} onChange={setTab} items={[
          { key: 'debts', label: `${d.debts} (${debtors.length})` },
          { key: 'advances', label: `${d.advances} (${rows.length - debtors.length})` },
          { key: 'staff', label: d.byStaff },
        ]} />
      </div>

      {tab === 'staff' ? <>
        <div className="mb-3 flex flex-wrap items-center gap-3">
          <Tabs value={staffBy} onChange={setStaffBy} items={[{ key: 'agent', label: d.byAgent }, { key: 'expeditor', label: d.byExp }]} />
          <select value={territory} onChange={e => setTerritory(e.target.value)} className={`${filterControlCls} w-auto`}><option value="">{d.territory}: {f.all}</option>{refs.territories.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}</select>
          <select value={category} onChange={e => setCategory(e.target.value)} className={`${filterControlCls} w-auto`}><option value="">{d.category}: {f.all}</option>{refs.categories.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}</select>
        </div>
        <DataTable
          tableId={`dist-debts-by-${staffBy}`} rows={staffList} columns={staffColumns} getRowId={x => x.id || '-'} loading={loading} totals
          emptyIcon={Users} emptyText={d.empty} resetKey={`${staffBy}|${territory}|${category}|${date}`}
          onRowClick={x => {
            if (staffBy === 'agent') { setAgent(x.id); setExpeditor('') } else { setExpeditor(x.id); setAgent('') }
            setTab('debts')
          }}
          isRowClickable={x => !!x.id}
        />
      </> : <DataTable
        tableId={`dist-debts-${tab}`} rows={filtered} columns={columns} getRowId={r => r.clientId} loading={loading} totals
        emptyIcon={ReceiptText} emptyText={tab === 'debts' ? d.empty : d.emptyAdv} filters={filters}
        resetKey={`${tab}|${date}|${agent}|${expeditor}|${territory}|${category}|${search}|${onlyOverdue}`}
        filtersActive={!!(agent || expeditor || territory || category || search || onlyOverdue)}
        onResetFilters={() => { setAgent(''); setExpeditor(''); setTerritory(''); setCategory(''); setSearch(''); setOnlyOverdue(false); setDate(tashkentToday()) }}
        rowClassName={r => r.overdue && 'bg-red-50/40 dark:bg-red-950/20'}
        actions={r => r.client ? (
          <button type="button" title={d.akt} onClick={e => { e.stopPropagation(); setAkt(r.client ?? null) }} className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs text-gray-500 hover:bg-gray-100 hover:text-gray-900 dark:hover:bg-gray-800 dark:hover:text-gray-100">
            <FileText className="h-3.5 w-3.5" />{d.akt}
          </button>
        ) : null}
      />}

      <StatementModal client={akt} onClose={() => setAkt(null)} firmName={companyName} />
    </Page>
  )
}
