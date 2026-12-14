'use client'

// /distributsiya/rad-etishlar (menu "Tashriflar") — dist_visits over a period:
// filters, KPIs by result, top reasons, delete (admin or own), Excel.

import { useCallback, useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import { CheckCircle2, FileSpreadsheet, Footprints, Lock, XCircle } from 'lucide-react'
import { toast } from '@/lib/toast'
import { createClient } from '@/lib/supabase/client'
import { db, fetchClients, tashkentToday, type DistClient } from '@/lib/distribution'
import { useDict, useDistError } from '@/lib/dist/i18n'
import { DateRange, Kpi, Page, PageHeader, Pill, cardCls, exportXlsx, nameMap, staffName, useDistRefs, useDistRole } from '@/components/distribution/kit'
import { DataTable, RowActionButton, filterControlCls, toolbarExportCls, type DataTableColumn, type DataTableFilter } from '@/components/ui/data-table'
import { S } from './strings'
import { VISIT_RESULTS, VISIT_TONE, fetchOrderNumbers, fetchVisits, type DistVisit } from './data'

type Row = DistVisit & { client: DistClient | undefined }
const EMPTY = { agent: '', result: '', reason: '', territory: '' }

export function VisitsPage() {
  const d = useDict(S)
  const err = useDistError()
  const { isAdmin, userId } = useDistRole()
  const { refs } = useDistRefs(['staff', 'reasons', 'territories'])
  const [range, setRange] = useState({ from: tashkentToday(-6), to: tashkentToday() })
  const [visits, setVisits] = useState<DistVisit[]>([])
  const [clients, setClients] = useState<Map<string, DistClient>>(new Map())
  const [orderNo, setOrderNo] = useState<Map<string, number>>(new Map())
  const [loading, setLoading] = useState(true)
  const [f, setF] = useState(EMPTY)

  useEffect(() => { void fetchClients(createClient()).then(cs => setClients(new Map(cs.map(c => [c.id, c])))) }, [])

  const load = useCallback(async (from: string, to: string) => {
    if (!from || !to) return
    setLoading(true)
    const s = createClient()
    const vs = await fetchVisits(s, { from, to })
    setVisits(vs)
    setOrderNo(await fetchOrderNumbers(s, vs.map(v => v.orderId).filter((x): x is string => !!x)))
    setLoading(false)
  }, [])
  useEffect(() => { void load(range.from, range.to) }, [range.from, range.to, load])

  const reasons = useMemo(() => nameMap(refs.reasons), [refs.reasons])
  const terr = useMemo(() => nameMap(refs.territories), [refs.territories])
  const resultLabel = { order: d.rOrder, no_order: d.rNoOrder, closed: d.rClosed }
  const set = (p: Partial<typeof f>) => setF(prev => ({ ...prev, ...p }))

  const rows: Row[] = useMemo(() => visits.map(v => ({ ...v, client: clients.get(v.clientId) })).filter(v => {
    if (f.agent && v.agentId !== f.agent) return false
    if (f.result && v.result !== f.result) return false
    if (f.reason && (f.reason === '-' ? v.reasonId !== null : v.reasonId !== f.reason)) return false
    if (f.territory && v.client?.territoryId !== f.territory) return false
    return true
  }), [visits, clients, f])

  async function remove(v: Row) {
    if (!window.confirm(d.confirmDelete)) return
    const { error } = await db(createClient()).rpc('dist_delete_visit', { p_id: v.id })
    if (error) { toast.error(err(error)); return }
    toast.success(d.deleted)
    setVisits(prev => prev.filter(x => x.id !== v.id))
  }

  const columns: DataTableColumn<Row>[] = [
    { id: 'date', label: d.date, render: r => r.date, sortValue: r => r.date, className: 'tabular-nums' },
    { id: 'agent', label: d.agent, render: r => staffName(refs.staff, r.agentId), sortValue: r => staffName(refs.staff, r.agentId) },
    {
      id: 'client', label: d.name, hideable: false, maxWidth: 260, sortValue: r => r.client?.name ?? '', title: r => r.client?.name,
      render: r => r.client
        ? <Link href={`/distributsiya/mijozlar/${r.clientId}`} onClick={e => e.stopPropagation()} className="font-medium text-gray-900 hover:underline dark:text-gray-100">{r.client.name}</Link>
        : '—',
    },
    { id: 'territory', label: d.territory, render: r => (r.client?.territoryId ? terr.get(r.client.territoryId) ?? '—' : '—'), defaultVisible: false },
    { id: 'result', label: d.result, render: r => <Pill tone={VISIT_TONE[r.result]}>{resultLabel[r.result]}</Pill>, sortValue: r => r.result },
    { id: 'reason', label: d.reason, render: r => (r.reasonId ? reasons.get(r.reasonId) ?? '—' : '—'), sortValue: r => (r.reasonId ? reasons.get(r.reasonId) : '') },
    { id: 'note', label: d.note, render: r => r.note || '—', maxWidth: 260 },
    {
      id: 'order', label: d.linkedOrder,
      render: r => r.orderId ? <Link href={`/distributsiya/buyurtmalar/${r.orderId}`} onClick={e => e.stopPropagation()} className="hover:underline">#{orderNo.get(r.orderId) ?? '…'}</Link> : '—',
    },
    { id: 'gps', label: 'GPS', render: r => (r.lat !== null && r.lng !== null ? <a href={`https://www.google.com/maps?q=${r.lat},${r.lng}`} target="_blank" rel="noreferrer" className="text-xs hover:underline">{r.lat.toFixed(4)}, {r.lng.toFixed(4)}</a> : '—'), defaultVisible: false },
  ]

  const sel = (value: string, onChange: (v: string) => void, options: { value: string; label: string }[]) => (
    <select value={value} onChange={e => onChange(e.target.value)} className={filterControlCls}>
      <option value="">{d.all}</option>
      {options.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
    </select>
  )
  const filters: DataTableFilter[] = [
    { id: 'agent', label: d.agent, render: () => sel(f.agent, agent => set({ agent }), refs.staff.filter(s => s.isAgent).map(s => ({ value: s.userId, label: s.fullName }))) },
    { id: 'result', label: d.result, render: () => sel(f.result, result => set({ result }), VISIT_RESULTS.map(r => ({ value: r, label: resultLabel[r] }))) },
    { id: 'reason', label: d.reason, render: () => sel(f.reason, reason => set({ reason }), [...refs.reasons.map(r => ({ value: r.id, label: r.name })), { value: '-', label: d.none }]) },
    { id: 'territory', label: d.territory, render: () => sel(f.territory, territory => set({ territory }), refs.territories.map(r => ({ value: r.id, label: r.name }))) },
  ]

  const count = (r: string) => rows.filter(v => v.result === r).length
  const top = (() => {
    const m = new Map<string, number>()
    for (const v of rows) if (v.result !== 'order' && v.reasonId) m.set(v.reasonId, (m.get(v.reasonId) ?? 0) + 1)
    return [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5)
  })()
  const topMax = top[0]?.[1] ?? 1
  const summary = (
    <div className="grid grid-cols-1 gap-3 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Kpi label={d.allVisits} value={rows.length} icon={Footprints} />
        <Kpi label={d.rOrder} value={count('order')} icon={CheckCircle2} tone="green" />
        <Kpi label={d.rNoOrder} value={count('no_order')} icon={XCircle} tone="amber" />
        <Kpi label={d.rClosed} value={count('closed')} icon={Lock} tone="red" />
      </div>
      <div className={`${cardCls} p-4`}>
        <p className="mb-2 text-xs font-medium text-gray-500 dark:text-gray-400">{d.topReasons}</p>
        {top.length === 0 ? <p className="text-sm text-gray-400">—</p> : (
          <ul className="space-y-1.5">
            {top.map(([id, n]) => (
              <li key={id} className="text-sm">
                <div className="flex justify-between gap-2"><span className="truncate text-gray-700 dark:text-gray-300">{reasons.get(id) ?? '—'}</span><span className="tabular-nums text-gray-500 dark:text-gray-400">{n}</span></div>
                <div className="mt-0.5 h-1.5 overflow-hidden rounded-full bg-gray-100 dark:bg-gray-800"><div className="h-full rounded-full bg-amber-500" style={{ width: `${(n / topMax) * 100}%` }} /></div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  )

  function exportRows() {
    exportXlsx(`tashriflar_${range.from}_${range.to}`, [{
      name: d.visits,
      rows: rows.map(r => ({
        [d.date]: r.date, [d.agent]: staffName(refs.staff, r.agentId), [d.number]: r.client?.number ?? null, [d.name]: r.client?.name ?? '',
        [d.territory]: r.client?.territoryId ? terr.get(r.client.territoryId) ?? '' : '', [d.result]: resultLabel[r.result],
        [d.reason]: r.reasonId ? reasons.get(r.reasonId) ?? '' : '', [d.note]: r.note, [d.linkedOrder]: r.orderId ? orderNo.get(r.orderId) ?? '' : '',
        lat: r.lat, lng: r.lng,
      })),
    }])
  }

  return (
    <Page>
      <PageHeader title={d.visits} subtitle={d.visitsSub} icon={Footprints} />
      <DataTable<Row>
        tableId="dist-visits-v2"
        rows={rows}
        columns={columns}
        getRowId={r => r.id}
        loading={loading}
        emptyIcon={Footprints}
        emptyText={d.noVisits}
        resetKey={JSON.stringify([f, range])}
        toolbarLeft={<><DateRange from={range.from} to={range.to} onChange={(from, to) => setRange({ from, to })} /><button type="button" className={toolbarExportCls} onClick={exportRows} disabled={rows.length === 0}><FileSpreadsheet className="h-4 w-4" />{d.export}</button></>}
        filters={filters}
        onResetFilters={() => setF(EMPTY)}
        filtersActive={JSON.stringify(f) !== JSON.stringify(EMPTY)}
        summary={summary}
        actions={r => (isAdmin || r.createdBy === userId) ? <RowActionButton kind="delete" label={d.delete} onClick={() => void remove(r)} /> : null}
      />
    </Page>
  )
}
