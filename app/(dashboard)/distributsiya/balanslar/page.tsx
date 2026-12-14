'use client'

// Distributsiya -> Klientlar balansi (SD «Балансы клиентов»): every client with
// its current balance (dist_client_balances: + debt, - advance) and the last
// shipment / payment dates, KPI totals over the filtered list, «To'lash» opens
// the payment form for the client.

import { useCallback, useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import { HandCoins, Scale } from 'lucide-react'
import { toast } from '@/lib/toast'
import { cn } from '@/lib/utils'
import { createClient } from '@/lib/supabase/client'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { useDict, useDistError } from '@/lib/dist/i18n'
import { WEEKDAYS, WEEKDAY_SHORT, db, fetchClients, fmtMoney, type DistClient } from '@/lib/distribution'
import { DataTable, FilterSearchInput, filterControlCls, type DataTableColumn, type DataTableFilter } from '@/components/ui/data-table'
import { Kpi, Page, PageHeader, exportXlsx, nameMap, staffName, useDistRefs, useDistRole } from '@/components/distribution/kit'
import { ExcelButton, fmtDate, n, useFin } from '@/components/distribution/finance/common'
import { PaymentModal } from '@/components/distribution/finance/PaymentModal'

const D = {
  uz: {
    title: 'Klientlar balansi', subtitle: "Mijozlarning joriy qarzi va avansi", number: '№', client: 'Mijoz', legal: 'Yuridik nomi',
    territory: 'Hudud', category: 'Kategoriya', visitDays: 'Tashrif kunlari', address: 'Manzil', phone: 'Telefon', agent: 'Agent', expeditor: 'Ekspeditor',
    balance: 'Balans', lastShip: "Oxirgi jo'natish", lastPay: "Oxirgi to'lov", pay: "To'lash",
    totalDebt: 'Jami qarz', totalAdv: 'Jami avans', net: 'Sof balans', debtors: 'Qarzdorlar', clients: 'mijoz',
    balanceKind: 'Balans', debt: 'Qarz', advance: 'Avans', zero: 'Nol', all: 'Hammasi', weekday: 'Tashrif kuni',
    activity: 'Holat', active: 'Faol', inactive: 'Nofaol', search: 'Mijoz, №, telefon, INN', empty: "Mijozlar yo'q", sheet: 'Balanslar',
  },
  ru: {
    title: 'Балансы клиентов', subtitle: 'Текущие долги и авансы клиентов', number: '№', client: 'Клиент', legal: 'Юр. название',
    territory: 'Территория', category: 'Категория', visitDays: 'Дни визита', address: 'Адрес', phone: 'Телефон', agent: 'Агент', expeditor: 'Экспедитор',
    balance: 'Баланс', lastShip: 'Последняя отгрузка', lastPay: 'Последняя оплата', pay: 'Оплатить',
    totalDebt: 'Общий долг', totalAdv: 'Всего авансов', net: 'Чистый баланс', debtors: 'Должники', clients: 'клиентов',
    balanceKind: 'Баланс', debt: 'Долг', advance: 'Предоплата', zero: 'Ноль', all: 'Все', weekday: 'День визита',
    activity: 'Активность', active: 'Активные', inactive: 'Неактивные', search: 'Клиент, №, телефон, ИНН', empty: 'Клиентов нет', sheet: 'Балансы',
  },
  en: {
    title: 'Client balances', subtitle: 'Current client debts and advances', number: 'No.', client: 'Client', legal: 'Legal name',
    territory: 'Territory', category: 'Category', visitDays: 'Visit days', address: 'Address', phone: 'Phone', agent: 'Agent', expeditor: 'Expeditor',
    balance: 'Balance', lastShip: 'Last shipment', lastPay: 'Last payment', pay: 'Pay',
    totalDebt: 'Total debt', totalAdv: 'Total advances', net: 'Net balance', debtors: 'Debtors', clients: 'clients',
    balanceKind: 'Balance', debt: 'Debt', advance: 'Advance', zero: 'Zero', all: 'All', weekday: 'Visit day',
    activity: 'Activity', active: 'Active', inactive: 'Inactive', search: 'Client, no., phone, INN', empty: 'No clients', sheet: 'Balances',
  },
} as const

interface Bal { balance: number; lastShipment: string | null; lastPayment: string | null }
interface Row { client: DistClient; balance: number; lastShipment: string | null; lastPayment: string | null }

export default function BalancesPage() {
  const d = useDict(D)
  const f = useFin()
  const { t } = useLanguage()
  const err = useDistError()
  const { isAdmin } = useDistRole()
  const { refs, reload: reloadRefs } = useDistRefs(['staff', 'cashboxes', 'territories', 'categories'])
  const [clients, setClients] = useState<DistClient[]>([])
  const [bal, setBal] = useState<Map<string, Bal>>(new Map())
  const [loading, setLoading] = useState(true)
  const [agent, setAgent] = useState('')
  const [expeditor, setExpeditor] = useState('')
  const [territory, setTerritory] = useState('')
  const [category, setCategory] = useState('')
  const [kind, setKind] = useState<'' | 'debt' | 'advance' | 'zero'>('')
  const [weekday, setWeekday] = useState('')
  const [activity, setActivity] = useState<'' | 'active' | 'inactive'>('active')
  const [search, setSearch] = useState('')
  const [paying, setPaying] = useState<string | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    const s = createClient()
    const [cl, b] = await Promise.all([fetchClients(s), db(s).rpc('dist_client_balances')])
    setLoading(false)
    if (b.error) toast.error(err(b.error))
    type R = { client_id: string; balance: number; last_shipment: string | null; last_payment: string | null }
    setClients(cl)
    setBal(new Map(((b.data ?? []) as R[]).map(r => [r.client_id, { balance: n(r.balance), lastShipment: r.last_shipment, lastPayment: r.last_payment }])))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  useEffect(() => { void load() }, [load])

  const terrName = useMemo(() => nameMap(refs.territories), [refs.territories])
  const catName = useMemo(() => nameMap(refs.categories), [refs.categories])
  const balances = useMemo(() => new Map([...bal.entries()].map(([k, v]) => [k, v.balance])), [bal])

  const rows: Row[] = useMemo(() => clients.map(c => {
    const b = bal.get(c.id)
    return { client: c, balance: b?.balance ?? 0, lastShipment: b?.lastShipment ?? null, lastPayment: b?.lastPayment ?? null }
  }), [clients, bal])

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    const wd = weekday ? Number(weekday) : 0
    return rows.filter(({ client: c, balance }) => (!agent || c.agentId === agent) && (!expeditor || c.expeditorId === expeditor)
      && (!territory || c.territoryId === territory) && (!category || c.categoryId === category)
      && (!kind || (kind === 'debt' ? balance > 0.005 : kind === 'advance' ? balance < -0.005 : Math.abs(balance) <= 0.005))
      && (!wd || c.visitDays.includes(wd))
      && (!activity || (activity === 'active' ? c.isActive : !c.isActive))
      && (!q || `${c.number} ${c.name} ${c.legalName} ${c.phone} ${c.phone2} ${c.inn}`.toLowerCase().includes(q)))
      .sort((a, b) => b.balance - a.balance)
  }, [rows, agent, expeditor, territory, category, kind, weekday, activity, search])

  const debtRows = filtered.filter(r => r.balance > 0.005)
  const totalDebt = debtRows.reduce((s, r) => s + r.balance, 0)
  const totalAdv = filtered.filter(r => r.balance < -0.005).reduce((s, r) => s - r.balance, 0)
  const days = useCallback((c: DistClient) => [...c.visitDays].sort((a, b) => a - b).map(x => t(WEEKDAY_SHORT[x])).join(', '), [t])

  function excel() {
    exportXlsx('klientlar-balansi', [{
      name: d.sheet,
      rows: filtered.map(({ client: c, balance, lastShipment, lastPayment }) => ({
        [d.number]: c.number, [d.client]: c.name, [d.legal]: c.legalName, [d.territory]: terrName.get(c.territoryId ?? '') ?? '',
        [d.category]: catName.get(c.categoryId ?? '') ?? '', [d.visitDays]: days(c), [d.address]: c.address, [d.phone]: c.phone,
        [d.agent]: c.agentId ? staffName(refs.staff, c.agentId) : '', [d.expeditor]: c.expeditorId ? staffName(refs.staff, c.expeditorId) : '',
        [d.balance]: balance, [d.lastShip]: fmtDate(lastShipment), [d.lastPay]: fmtDate(lastPayment),
      })),
    }])
  }

  const columns: DataTableColumn<Row>[] = [
    { id: 'number', label: d.number, render: r => r.client.number, sortValue: r => r.client.number, className: 'tabular-nums text-gray-500 dark:text-gray-400' },
    {
      id: 'client', label: d.client, hideable: false, maxWidth: 260, sortValue: r => r.client.name,
      render: r => <Link href={`/distributsiya/mijozlar/${r.client.id}`} onClick={e => e.stopPropagation()} className={cn('font-medium hover:underline', r.client.isActive ? 'text-gray-900 dark:text-gray-100' : 'text-gray-400')}>{r.client.name}</Link>,
    },
    { id: 'legal', label: d.legal, render: r => r.client.legalName || '—', maxWidth: 200, sortValue: r => r.client.legalName },
    { id: 'territory', label: d.territory, render: r => terrName.get(r.client.territoryId ?? '') ?? '—', sortValue: r => terrName.get(r.client.territoryId ?? '') ?? '' },
    { id: 'category', label: d.category, render: r => catName.get(r.client.categoryId ?? '') ?? '—', defaultVisible: false },
    { id: 'days', label: d.visitDays, render: r => days(r.client) || '—', className: 'whitespace-nowrap' },
    { id: 'address', label: d.address, render: r => r.client.address || '—', maxWidth: 220, className: 'text-gray-500 dark:text-gray-400' },
    { id: 'phone', label: d.phone, render: r => r.client.phone || '—', className: 'whitespace-nowrap tabular-nums' },
    { id: 'agent', label: d.agent, render: r => staffName(refs.staff, r.client.agentId), sortValue: r => staffName(refs.staff, r.client.agentId) },
    { id: 'expeditor', label: d.expeditor, render: r => staffName(refs.staff, r.client.expeditorId), defaultVisible: false },
    {
      id: 'balance', label: d.balance, align: 'right', hideable: false, sortValue: r => r.balance,
      render: r => <span className={cn('font-semibold tabular-nums', r.balance > 0.005 ? 'text-red-600 dark:text-red-400' : r.balance < -0.005 ? 'text-emerald-600 dark:text-emerald-400' : 'text-gray-400')}>{fmtMoney(r.balance)}</span>,
      sum: list => fmtMoney(list.reduce((s, r) => s + r.balance, 0)),
    },
    { id: 'lastShip', label: d.lastShip, render: r => fmtDate(r.lastShipment), sortValue: r => r.lastShipment, className: 'whitespace-nowrap' },
    { id: 'lastPay', label: d.lastPay, render: r => fmtDate(r.lastPayment), sortValue: r => r.lastPayment, className: 'whitespace-nowrap' },
  ]

  const sel = (value: string, set: (v: string) => void, opts: { value: string; label: string }[], all: string = f.all) => (
    <select value={value} onChange={e => set(e.target.value)} className={filterControlCls}>
      <option value="">{all}</option>{opts.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
    </select>
  )
  const filters: DataTableFilter[] = [
    { id: 'agent', label: d.agent, render: () => sel(agent, setAgent, refs.staff.filter(s => s.isAgent).map(s => ({ value: s.userId, label: s.fullName }))) },
    { id: 'expeditor', label: d.expeditor, render: () => sel(expeditor, setExpeditor, refs.staff.filter(s => s.isExpeditor).map(s => ({ value: s.userId, label: s.fullName }))) },
    { id: 'territory', label: d.territory, render: () => sel(territory, setTerritory, refs.territories.map(x => ({ value: x.id, label: x.name }))) },
    { id: 'category', label: d.category, render: () => sel(category, setCategory, refs.categories.map(x => ({ value: x.id, label: x.name }))) },
    { id: 'kind', label: d.balanceKind, render: () => sel(kind, v => setKind(v as typeof kind), [{ value: 'debt', label: d.debt }, { value: 'advance', label: d.advance }, { value: 'zero', label: d.zero }], d.all) },
    { id: 'weekday', label: d.weekday, render: () => sel(weekday, setWeekday, WEEKDAYS.map(w => ({ value: String(w), label: t(WEEKDAY_SHORT[w]) }))) },
    { id: 'activity', label: d.activity, render: () => sel(activity, v => setActivity(v as typeof activity), [{ value: 'active', label: d.active }, { value: 'inactive', label: d.inactive }], d.all) },
    { id: 'search', label: f.search, wide: true, render: () => <FilterSearchInput value={search} onChange={setSearch} placeholder={d.search} /> },
  ]
  const active = !!(agent || expeditor || territory || category || kind || weekday || activity !== 'active' || search)

  return (
    <Page>
      <PageHeader title={d.title} subtitle={d.subtitle} icon={Scale} actions={<ExcelButton onClick={excel} disabled={!filtered.length} />} />

      <div className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Kpi label={d.totalDebt} value={fmtMoney(totalDebt)} tone={totalDebt > 0 ? 'red' : undefined} />
        <Kpi label={d.totalAdv} value={fmtMoney(totalAdv)} tone={totalAdv > 0 ? 'green' : undefined} />
        <Kpi label={d.net} value={fmtMoney(totalDebt - totalAdv)} sub={`${filtered.length} ${d.clients}`} />
        <Kpi label={d.debtors} value={debtRows.length} sub={`${d.clients}`} tone={debtRows.length ? 'amber' : undefined} />
      </div>

      <DataTable
        tableId="dist-client-balances" rows={filtered} columns={columns} getRowId={r => r.client.id} loading={loading} totals
        emptyIcon={Scale} emptyText={d.empty} filters={filters}
        resetKey={`${agent}|${expeditor}|${territory}|${category}|${kind}|${weekday}|${activity}|${search}`}
        filtersActive={active}
        onResetFilters={() => { setAgent(''); setExpeditor(''); setTerritory(''); setCategory(''); setKind(''); setWeekday(''); setActivity('active'); setSearch('') }}
        actions={r => (
          <button type="button" onClick={e => { e.stopPropagation(); void reloadRefs(); setPaying(r.client.id) }}
            className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-gray-600 hover:bg-gray-100 hover:text-gray-900 dark:text-gray-400 dark:hover:bg-gray-800 dark:hover:text-gray-100">
            <HandCoins className="h-3.5 w-3.5" />{d.pay}
          </button>
        )}
      />

      <PaymentModal open={!!paying} clientId={paying ?? undefined} onClose={() => setPaying(null)} onSaved={() => { void load() }}
        clients={clients} staff={refs.staff} cashboxes={refs.cashboxes} balances={balances} isAdmin={isAdmin} />
    </Page>
  )
}
