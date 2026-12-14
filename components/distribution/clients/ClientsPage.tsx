'use client'

// /distributsiya/mijozlar — standalone clients (dist_clients): list / map,
// filters, create / edit, Excel import / export, group processing (admin).

import { useCallback, useEffect, useMemo, useState } from 'react'
import { useRouter } from 'next/navigation'
import { FileSpreadsheet, List, Map as MapIcon, Plus, Settings2, Upload, Users } from 'lucide-react'
import { cn } from '@/lib/utils'
import { createClient } from '@/lib/supabase/client'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { WEEKDAYS, WEEKDAY_SHORT, colorFor, fetchBalances, fetchClients, fmtMoney, type DistClient } from '@/lib/distribution'
import { useDict } from '@/lib/dist/i18n'
import { Kpi, Page, PageHeader, Pill, Tabs, btnOutline, btnPrimary, cardCls, exportXlsx, nameMap, staffName, useDistRefs, useDistRole } from '@/components/distribution/kit'
import { DataTable, FilterSearchInput, RowActionButton, filterControlCls, toolbarExportCls, type DataTableColumn, type DataTableFilter } from '@/components/ui/data-table'
import { WeekdayChips } from '@/components/distribution/DayPicker'
import { DistMap, type MapPoint } from '@/components/distribution/Map'
import { S } from './strings'
import { ClientForm } from './ClientForm'
import { BulkDialog, ImportDialog } from './ClientsTools'

const checkboxCls = 'h-4 w-4 cursor-pointer rounded border-gray-300 dark:border-gray-600 accent-slate-900 dark:accent-gray-100 align-middle'

type Row = DistClient & { balance: number }
const EMPTY_FILTERS = { q: '', agent: '', territory: '', category: '', day: '', active: '', debt: false }

export function ClientsPage() {
  const d = useDict(S)
  const { t } = useLanguage()
  const router = useRouter()
  const { isAdmin, userId } = useDistRole()
  const { refs, reload: reloadRefs } = useDistRefs(['staff', 'territories', 'categories', 'priceTypes'])
  const [clients, setClients] = useState<DistClient[]>([])
  const [balances, setBalances] = useState<Map<string, number>>(new Map())
  const [loading, setLoading] = useState(true)
  const [view, setView] = useState<'list' | 'map'>('list')
  const [f, setF] = useState(EMPTY_FILTERS)
  const [agentDefaulted, setAgentDefaulted] = useState(false)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [form, setForm] = useState<{ client: DistClient | null; n: number } | null>(null)
  const [dlg, setDlg] = useState<'bulk' | 'import' | null>(null)

  const load = useCallback(async () => {
    const s = createClient()
    const [cs, bal] = await Promise.all([fetchClients(s), fetchBalances(s)])
    setClients(cs)
    setBalances(bal)
    setLoading(false)
  }, [])
  useEffect(() => { void load() }, [load])

  // A field agent starts on his own clients (he can still clear the filter).
  if (!agentDefaulted && !isAdmin && userId && refs.staff.length > 0) {
    setAgentDefaulted(true)
    if (refs.staff.some(s => s.userId === userId && s.isAgent)) setF(p => ({ ...p, agent: userId }))
  }

  const terr = useMemo(() => nameMap(refs.territories), [refs.territories])
  const cats = useMemo(() => nameMap(refs.categories), [refs.categories])
  const prices = useMemo(() => nameMap(refs.priceTypes), [refs.priceTypes])
  const set = (p: Partial<typeof f>) => setF(prev => ({ ...prev, ...p }))

  const rows: Row[] = useMemo(() => {
    const q = f.q.trim().toLowerCase()
    const qDigits = q.replace(/\D/g, '')
    return clients.map(c => ({ ...c, balance: balances.get(c.id) ?? 0 })).filter(c => {
      if (q) {
        const hit = c.name.toLowerCase().includes(q) || c.legalName.toLowerCase().includes(q) || c.inn.includes(q) || String(c.number) === q
          || (qDigits.length >= 3 && (c.phone.replace(/\D/g, '').includes(qDigits) || c.phone2.replace(/\D/g, '').includes(qDigits)))
        if (!hit) return false
      }
      if (f.agent && (f.agent === '-' ? c.agentId !== null : c.agentId !== f.agent)) return false
      if (f.territory && c.territoryId !== f.territory) return false
      if (f.category && c.categoryId !== f.category) return false
      if (f.day && !c.visitDays.includes(Number(f.day))) return false
      if (f.active && String(c.isActive) !== f.active) return false
      if (f.debt && !(c.balance > 0.005)) return false
      return true
    })
  }, [clients, balances, f])

  const allOn = rows.length > 0 && rows.every(r => selected.has(r.id))
  const someOn = rows.some(r => selected.has(r.id))
  const pickedIds = rows.filter(r => selected.has(r.id)).map(r => r.id)
  function toggleAll() { setSelected(allOn ? new Set() : new Set(rows.map(r => r.id))) }
  function toggle(id: string) { setSelected(prev => { const n = new Set(prev); if (n.has(id)) n.delete(id); else n.add(id); return n }) }

  const columns: DataTableColumn<Row>[] = [
    ...(isAdmin ? [{
      id: 'sel', label: '', hideable: false,
      header: <input type="checkbox" className={checkboxCls} checked={allOn} ref={el => { if (el) el.indeterminate = someOn && !allOn }} onChange={toggleAll} aria-label={d.groupActions} />,
      render: (r: Row) => <span onClick={e => e.stopPropagation()}><input type="checkbox" className={checkboxCls} checked={selected.has(r.id)} onChange={() => toggle(r.id)} aria-label={r.name} /></span>,
    }] : []),
    { id: 'number', label: d.number, render: r => r.number, sortValue: r => r.number, className: 'tabular-nums text-gray-500 dark:text-gray-400' },
    { id: 'name', label: d.name, render: r => <span className="font-medium text-gray-900 dark:text-gray-100">{r.name}</span>, title: r => r.name, sortValue: r => r.name, maxWidth: 260, hideable: false },
    { id: 'legal', label: d.legalName, render: r => r.legalName || '—', sortValue: r => r.legalName, maxWidth: 200, defaultVisible: false },
    { id: 'inn', label: d.inn, render: r => r.inn || '—', defaultVisible: false },
    { id: 'phone', label: d.phone, render: r => r.phone || '—' },
    { id: 'address', label: d.address, render: r => r.address || '—', maxWidth: 220 },
    { id: 'territory', label: d.territory, render: r => (r.territoryId ? terr.get(r.territoryId) ?? '—' : '—'), sortValue: r => (r.territoryId ? terr.get(r.territoryId) : '') },
    { id: 'category', label: d.category, render: r => (r.categoryId ? cats.get(r.categoryId) ?? '—' : '—'), sortValue: r => (r.categoryId ? cats.get(r.categoryId) : '') },
    {
      id: 'agent', label: d.agent, sortValue: r => staffName(refs.staff, r.agentId),
      render: r => r.agentId ? <span className="inline-flex items-center gap-1.5"><span className="h-2 w-2 rounded-full" style={{ background: colorFor(r.agentId) }} />{staffName(refs.staff, r.agentId)}</span> : '—',
    },
    { id: 'expeditor', label: d.expeditor, render: r => staffName(refs.staff, r.expeditorId), sortValue: r => staffName(refs.staff, r.expeditorId), defaultVisible: false },
    { id: 'price', label: d.priceType, render: r => (r.priceTypeId ? prices.get(r.priceTypeId) ?? '—' : '—'), defaultVisible: false },
    { id: 'days', label: d.visitDays, render: r => <WeekdayChips days={r.visitDays} period={r.visitPeriodWeeks} /> },
    { id: 'limit', label: d.creditLimit, align: 'right', render: r => (r.creditLimit === null ? '—' : fmtMoney(r.creditLimit)), sortValue: r => r.creditLimit, className: 'tabular-nums', defaultVisible: false },
    {
      id: 'balance', label: d.balance, align: 'right', sortValue: r => r.balance,
      render: r => <span className={cn('tabular-nums', r.balance > 0.005 ? 'font-medium text-red-600 dark:text-red-400' : r.balance < -0.005 ? 'text-emerald-600 dark:text-emerald-400' : 'text-gray-400')}>{fmtMoney(r.balance)}</span>,
      sum: list => fmtMoney(list.reduce((a, r) => a + r.balance, 0)),
    },
    { id: 'active', label: d.status, render: r => <Pill tone={r.isActive ? 'green' : 'gray'}>{r.isActive ? d.active : d.inactive}</Pill>, sortValue: r => (r.isActive ? 1 : 0) },
  ]

  const agentOpts = refs.staff.filter(s => s.isAgent)
  const sel = (value: string, onChange: (v: string) => void, options: { value: string; label: string }[]) => (
    <select value={value} onChange={e => onChange(e.target.value)} className={filterControlCls}>
      <option value="">{d.all}</option>
      {options.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
    </select>
  )
  const filters: DataTableFilter[] = [
    { id: 'q', label: d.search, wide: true, render: () => <FilterSearchInput value={f.q} onChange={q => set({ q })} placeholder={d.searchPh} /> },
    { id: 'agent', label: d.agent, render: () => sel(f.agent, agent => set({ agent }), [...agentOpts.map(s => ({ value: s.userId, label: s.fullName })), { value: '-', label: d.none }]) },
    { id: 'territory', label: d.territory, render: () => sel(f.territory, territory => set({ territory }), refs.territories.map(r => ({ value: r.id, label: r.name }))) },
    { id: 'category', label: d.category, render: () => sel(f.category, category => set({ category }), refs.categories.map(r => ({ value: r.id, label: r.name }))) },
    { id: 'day', label: d.visitDays, render: () => sel(f.day, day => set({ day }), WEEKDAYS.map(n => ({ value: String(n), label: t(WEEKDAY_SHORT[n]) }))) },
    { id: 'active', label: d.status, render: () => sel(f.active, active => set({ active }), [{ value: 'true', label: d.active }, { value: 'false', label: d.inactive }]) },
    {
      id: 'debt', label: d.withDebt, render: () => (
        <label className="flex h-9 items-center gap-2 text-sm text-gray-700 dark:text-gray-300">
          <input type="checkbox" className={checkboxCls} checked={f.debt} onChange={e => set({ debt: e.target.checked })} />{d.withDebt}
        </label>
      ),
    },
  ]
  const filtersActive = JSON.stringify(f) !== JSON.stringify(EMPTY_FILTERS)

  function exportRows() {
    exportXlsx('mijozlar', [{
      name: d.clients,
      rows: rows.map(r => ({
        [d.number]: r.number, [d.name]: r.name, [d.legalName]: r.legalName, [d.inn]: r.inn, [d.phone]: r.phone, [d.phone2]: r.phone2,
        [d.address]: r.address, [d.landmark]: r.landmark, [d.contactPerson]: r.contactPerson,
        [d.territory]: r.territoryId ? terr.get(r.territoryId) ?? '' : '', [d.category]: r.categoryId ? cats.get(r.categoryId) ?? '' : '',
        [d.agent]: r.agentId ? staffName(refs.staff, r.agentId) : '', [d.expeditor]: r.expeditorId ? staffName(refs.staff, r.expeditorId) : '',
        [d.priceType]: r.priceTypeId ? prices.get(r.priceTypeId) ?? '' : '',
        [d.visitDays]: r.visitDays.map(n => t(WEEKDAY_SHORT[n])).join(' '), [d.visitPeriod]: r.visitPeriodWeeks,
        [d.creditLimit]: r.creditLimit, [d.paymentDays]: r.paymentDays, [d.balance]: Math.round(r.balance * 100) / 100,
        lat: r.lat, lng: r.lng, [d.status]: r.isActive ? d.active : d.inactive, [d.note]: r.note,
      })),
    }])
  }

  const points: MapPoint[] = rows.filter(r => r.lat !== null && r.lng !== null).map(r => ({
    id: r.id, lat: r.lat!, lng: r.lng!, label: `${r.number}. ${r.name}`, color: colorFor(r.agentId),
    sub: [r.phone, `${d.balance}: ${fmtMoney(r.balance)}`, r.agentId ? staffName(refs.staff, r.agentId) : ''].filter(Boolean).join(' · '),
    href: `/distributsiya/mijozlar/${r.id}`, hrefLabel: d.openCard,
  }))
  const mapAgents = [...new Set(rows.filter(r => r.lat !== null).map(r => r.agentId))]

  const debtSum = rows.reduce((a, r) => a + Math.max(0, r.balance), 0)
  const summary = (
    <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
      <Kpi label={d.total} value={rows.length} icon={Users} />
      <Kpi label={d.activeClients} value={rows.filter(r => r.isActive).length} />
      <Kpi label={d.debtors} value={rows.filter(r => r.balance > 0.005).length} tone="amber" />
      <Kpi label={d.debtTotal} value={fmtMoney(debtSum)} tone={debtSum > 0 ? 'red' : undefined} />
    </div>
  )

  const toolbarLeft = (
    <>
      <button type="button" className={btnPrimary} onClick={() => setForm({ client: null, n: Date.now() })}><Plus className="h-4 w-4" />{d.newClient}</button>
      {isAdmin && <button type="button" className={btnOutline} onClick={() => setDlg('import')}><Upload className="h-4 w-4" />{d.import}</button>}
      <button type="button" className={toolbarExportCls} onClick={exportRows} disabled={rows.length === 0}><FileSpreadsheet className="h-4 w-4" />{d.export}</button>
      {isAdmin && (
        <button type="button" className={btnOutline} disabled={pickedIds.length === 0} onClick={() => setDlg('bulk')}>
          <Settings2 className="h-4 w-4" />{d.groupActions}
          {pickedIds.length > 0 && <span className="rounded-full bg-primary px-1.5 text-[11px] font-semibold leading-5 text-primary-foreground">{pickedIds.length}</span>}
        </button>
      )}
    </>
  )

  return (
    <Page>
      <PageHeader title={d.clients} subtitle={d.clientsSub} icon={Users}
        actions={<Tabs value={view} onChange={setView} items={[
          { key: 'list', label: <span className="inline-flex items-center gap-1.5"><List className="h-4 w-4" />{d.list}</span> },
          { key: 'map', label: <span className="inline-flex items-center gap-1.5"><MapIcon className="h-4 w-4" />{d.map}</span> },
        ]} />} />

      {view === 'list' ? (
        <DataTable<Row>
          tableId="dist-clients-v2"
          rows={rows}
          columns={columns}
          getRowId={r => r.id}
          loading={loading}
          emptyIcon={Users}
          emptyText={d.noClients}
          onRowClick={r => router.push(`/distributsiya/mijozlar/${r.id}`)}
          totals
          actions={r => (isAdmin || r.agentId === userId) ? <RowActionButton kind="edit" label={d.edit} onClick={() => setForm({ client: r, n: Date.now() })} /> : null}
          resetKey={JSON.stringify(f)}
          toolbarLeft={toolbarLeft}
          filters={filters}
          onResetFilters={() => setF(EMPTY_FILTERS)}
          filtersActive={filtersActive}
          summary={summary}
        />
      ) : (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <FilterSearchInput value={f.q} onChange={q => set({ q })} placeholder={d.searchPh} />
            <select value={f.agent} onChange={e => set({ agent: e.target.value })} className={cn(filterControlCls, 'w-auto')}>
              <option value="">{d.agent}: {d.all}</option>
              {agentOpts.map(s => <option key={s.userId} value={s.userId}>{s.fullName}</option>)}
            </select>
            <span className="text-sm text-gray-500 dark:text-gray-400">{d.clientsOnMap.replace('{n}', String(points.length))}</span>
          </div>
          <div className={cn(cardCls, 'overflow-hidden p-2')}>
            {points.length === 0 && !loading
              ? <p className="py-16 text-center text-sm text-gray-400">{d.noCoords}</p>
              : <DistMap points={points} height={560} />}
          </div>
          {mapAgents.length > 0 && (
            <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-gray-600 dark:text-gray-400">
              {mapAgents.map(a => (
                <span key={a ?? '-'} className="inline-flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-full" style={{ background: colorFor(a) }} />{a ? staffName(refs.staff, a) : d.none}</span>
              ))}
            </div>
          )}
        </div>
      )}

      {form && (
        <ClientForm key={form.n} open client={form.client} refs={refs} isAdmin={isAdmin} userId={userId}
          onClose={() => setForm(null)}
          onSaved={() => { setForm(null); void load() }} />
      )}
      {dlg === 'bulk' && (
        <BulkDialog open ids={pickedIds} refs={refs} onClose={() => setDlg(null)} onDone={() => { setDlg(null); setSelected(new Set()); void load() }} />
      )}
      {dlg === 'import' && (
        <ImportDialog open onClose={() => setDlg(null)} onDone={() => { void load(); void reloadRefs() }} />
      )}
    </Page>
  )
}
