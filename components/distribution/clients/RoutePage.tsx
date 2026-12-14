'use client'

// /distributsiya/marshrut — an agent's day route. Planned clients = active
// clients of the agent planned on the date (see isPlanned() in ./data for the
// visit_days + visit_period_weeks rule), ordered by a greedy nearest-neighbour
// tour from the first client. Each client shows that day's visit status
// (dist_visits) and orders (dist_orders.order_date = date).

import { useCallback, useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import { CheckCircle2, Footprints, Loader2, MapPin, Phone, Route, ShoppingCart, XCircle } from 'lucide-react'
import { cn } from '@/lib/utils'
import { createClient } from '@/lib/supabase/client'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { STATUS_LABEL, STATUS_PILL, WEEKDAY_SHORT, colorFor, fetchBalances, fetchClients, fmtMoney, tashkentToday, type DistClient } from '@/lib/distribution'
import { useDict } from '@/lib/dist/i18n'
import { Empty, Kpi, Page, PageHeader, Pill, Select, cardCls, inputCls, nameMap, useDistRefs, useDistRole, btnOutline, btnPrimary } from '@/components/distribution/kit'
import { DistMap, type MapPoint } from '@/components/distribution/Map'
import { S } from './strings'
import { VisitDialog } from './dialogs'
import { VISIT_TONE, distanceKm, fetchOrdersOn, fetchVisits, isPlanned, nearestOrder, weekdayOf, type ClientOrder, type DistVisit } from './data'
import { DateInput } from '@/components/ui/date-input'

type Stop = DistClient & { visits: DistVisit[]; orders: ClientOrder[]; planned: boolean }

export function RoutePage() {
  const d = useDict(S)
  const { t } = useLanguage()
  const { isAdmin, userId } = useDistRole()
  const { refs, loading: refsLoading } = useDistRefs(['staff', 'reasons'])
  const [date, setDate] = useState(tashkentToday())
  const [agent, setAgent] = useState('')
  const [clients, setClients] = useState<DistClient[]>([])
  const [balances, setBalances] = useState<Map<string, number>>(new Map())
  const [visits, setVisits] = useState<DistVisit[]>([])
  const [orders, setOrders] = useState<ClientOrder[]>([])
  const [loading, setLoading] = useState(true)
  const [visitFor, setVisitFor] = useState<{ client: DistClient; n: number } | null>(null)

  const agents = refs.staff.filter(s => s.isAgent)
  // Agents see only themselves; admins default to themselves when they are an agent, else the first agent.
  const effAgent = !isAdmin ? userId ?? '' : agent || (agents.some(a => a.userId === userId) ? userId ?? '' : agents[0]?.userId ?? '')

  useEffect(() => {
    void (async () => {
      const s = createClient()
      const [cs, bal] = await Promise.all([fetchClients(s), fetchBalances(s)])
      setClients(cs)
      setBalances(bal)
    })()
  }, [])

  const loadDay = useCallback(async (day: string) => {
    setLoading(true)
    const s = createClient()
    const [vs, os] = await Promise.all([fetchVisits(s, { from: day, to: day }), fetchOrdersOn(s, day)])
    setVisits(vs)
    setOrders(os)
    setLoading(false)
  }, [])
  useEffect(() => { void loadDay(date) }, [date, loadDay])

  const stops: Stop[] = (() => {
    if (!effAgent || !date) return []
    const mine = clients.filter(c => c.agentId === effAgent)
    const byClient = <T extends { clientId: string }>(rows: T[]) => {
      const m = new Map<string, T[]>()
      for (const r of rows) { if (!m.has(r.clientId)) m.set(r.clientId, []); m.get(r.clientId)!.push(r) }
      return m
    }
    const vMap = byClient(visits.filter(v => v.agentId === effAgent || mine.some(c => c.id === v.clientId)))
    const oMap = byClient(orders)
    const planned = mine.filter(c => isPlanned(c, date)).map(c => ({ ...c, visits: vMap.get(c.id) ?? [], orders: oMap.get(c.id) ?? [], planned: true }))
    // Clients visited / ordered that day although not planned (agent's own clients) are listed after the plan.
    const extra = mine.filter(c => !planned.some(p => p.id === c.id) && (vMap.has(c.id) || oMap.has(c.id)))
      .map(c => ({ ...c, visits: vMap.get(c.id) ?? [], orders: oMap.get(c.id) ?? [], planned: false }))
    return [...nearestOrder(planned), ...extra]
  })()

  const plannedStops = stops.filter(s => s.planned)
  const statusOf = (s: Stop): 'order' | 'no_order' | 'closed' | 'none' => {
    if (s.orders.length > 0 || s.visits.some(v => v.result === 'order')) return 'order'
    if (s.visits.some(v => v.result === 'no_order')) return 'no_order'
    if (s.visits.some(v => v.result === 'closed')) return 'closed'
    return 'none'
  }
  const kpi = plannedStops.reduce((a, s) => { a[statusOf(s)]++; return a }, { order: 0, no_order: 0, closed: 0, none: 0 })
  const reasonName = useMemo(() => nameMap(refs.reasons), [refs.reasons])

  let km = 0
  const located = plannedStops.filter(s => s.lat !== null && s.lng !== null) as (Stop & { lat: number; lng: number })[]
  for (let i = 1; i < located.length; i++) km += distanceKm(located[i - 1], located[i])

  const points: MapPoint[] = stops.map((s, i) => ({ s, i })).filter(({ s }) => s.lat !== null && s.lng !== null).map(({ s, i }) => {
    const st = statusOf(s)
    return {
      id: s.id, lat: s.lat!, lng: s.lng!, num: i + 1, label: s.name,
      color: st === 'order' ? '#16a34a' : st === 'no_order' ? '#d97706' : st === 'closed' ? '#dc2626' : s.planned ? colorFor(effAgent) : '#9ca3af',
      sub: [s.phone, s.address].filter(Boolean).join(' · '), href: `/distributsiya/mijozlar/${s.id}`, hrefLabel: d.openCard,
    }
  })
  const routePoints = points.filter(p => plannedStops.some(s => s.id === p.id))

  const resultLabel = { order: d.rOrder, no_order: d.rNoOrder, closed: d.rClosed }

  return (
    <Page>
      <PageHeader title={d.route} icon={Route}
        subtitle={<>{d.routeSub} · {t(WEEKDAY_SHORT[weekdayOf(date)])}</>}
        actions={<>
          <DateInput value={date} onChange={e => e.target.value && setDate(e.target.value)} className={cn(inputCls, 'w-40')} />
          {isAdmin && (
            <Select value={effAgent} onChange={setAgent} className="w-52" placeholder={agents.length ? undefined : d.noAgent}
              options={agents.map(a => ({ value: a.userId, label: a.fullName }))} />
          )}
        </>} />

      <div className="mb-4 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
        <Kpi label={d.planned} value={plannedStops.length} icon={Route} sub={km > 0 ? `≈ ${km.toFixed(1)} ${d.km}` : undefined} />
        <Kpi label={d.visited} value={kpi.order + kpi.no_order + kpi.closed} icon={Footprints} />
        <Kpi label={d.withOrder} value={kpi.order} icon={CheckCircle2} tone="green" />
        <Kpi label={d.withoutOrder} value={kpi.no_order + kpi.closed} icon={XCircle} tone="amber" />
        <Kpi label={d.notVisitedK} value={kpi.none} tone={kpi.none > 0 ? 'red' : undefined} />
      </div>

      {!effAgent && !refsLoading ? <div className={cardCls}><Empty text={d.noAgent} icon={Route} /></div> : (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
          <div className={cn(cardCls, 'overflow-hidden')}>
            {loading ? <div className="flex h-48 items-center justify-center"><Loader2 className="h-5 w-5 animate-spin text-gray-400" /></div>
              : stops.length === 0 ? <Empty text={d.noPlanned} icon={Route} /> : (
                <ul className="divide-y divide-gray-100 dark:divide-gray-800">
                  {stops.map((s, i) => {
                    const st = statusOf(s)
                    const bal = balances.get(s.id) ?? 0
                    return (
                      <li key={s.id} className="flex gap-3 p-3">
                        <span className={cn('flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-xs font-semibold',
                          st === 'order' ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300'
                            : st === 'no_order' ? 'bg-amber-100 text-amber-700 dark:bg-amber-950 dark:text-amber-300'
                              : st === 'closed' ? 'bg-red-100 text-red-700 dark:bg-red-950 dark:text-red-300'
                                : 'bg-gray-100 text-gray-600 dark:bg-gray-800 dark:text-gray-300')}>{i + 1}</span>
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <Link href={`/distributsiya/mijozlar/${s.id}`} className="font-medium text-gray-900 hover:underline dark:text-gray-100">{s.name}</Link>
                            {!s.planned && <Pill tone="blue">{d.offPlan}</Pill>}
                            {st === 'none' ? <Pill>{d.notVisited}</Pill> : <Pill tone={VISIT_TONE[st]}>{resultLabel[st]}</Pill>}
                            {bal > 0.005 && <span className="text-xs font-medium tabular-nums text-red-600 dark:text-red-400">{d.balance}: {fmtMoney(bal)}</span>}
                          </div>
                          <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-gray-500 dark:text-gray-400">
                            {s.phone && <a href={`tel:${s.phone}`} className="inline-flex items-center gap-1 hover:text-gray-900 dark:hover:text-gray-100"><Phone className="h-3 w-3" />{s.phone}</a>}
                            {s.address && <span className="inline-flex items-center gap-1"><MapPin className="h-3 w-3" />{s.address}</span>}
                          </div>
                          {s.visits.filter(v => v.result !== 'order').map(v => (
                            <p key={v.id} className="text-xs text-gray-500 dark:text-gray-400">
                              {resultLabel[v.result]}{v.reasonId ? `: ${reasonName.get(v.reasonId) ?? ''}` : ''}{v.note ? ` — ${v.note}` : ''}
                            </p>
                          ))}
                          {s.orders.length > 0 && (
                            <div className="flex flex-wrap gap-1.5">
                              {s.orders.map(o => (
                                <Link key={o.id} href={`/distributsiya/buyurtmalar/${o.id}`} className="inline-flex items-center gap-1.5 rounded-md border border-gray-100 dark:border-gray-800 px-1.5 py-0.5 text-xs hover:bg-gray-50 dark:hover:bg-gray-800">
                                  #{o.number}
                                  <span className={cn('rounded-full px-1.5 text-[11px]', STATUS_PILL[o.status])}>{t(STATUS_LABEL[o.status])}</span>
                                  <span className="tabular-nums text-gray-600 dark:text-gray-300">{fmtMoney(o.total)}</span>
                                </Link>
                              ))}
                            </div>
                          )}
                        </div>
                        <div className="flex shrink-0 flex-col gap-1.5 sm:flex-row sm:items-start">
                          <Link href={`/distributsiya/buyurtmalar/yangi?client=${s.id}&customer=${s.id}${isAdmin && effAgent ? `&agent=${effAgent}` : ''}`} className={cn(btnPrimary, 'h-8 px-2.5 text-xs')}>
                            <ShoppingCart className="h-3.5 w-3.5" />{d.orderBtn}
                          </Link>
                          <button type="button" className={cn(btnOutline, 'h-8 px-2.5 text-xs')} onClick={() => setVisitFor({ client: s, n: Date.now() })}>
                            <Footprints className="h-3.5 w-3.5" />{d.visit}
                          </button>
                        </div>
                      </li>
                    )
                  })}
                </ul>
              )}
          </div>
          <div className="space-y-2 lg:sticky lg:top-4 lg:self-start">
            <div className={cn(cardCls, 'overflow-hidden p-2')}>
              {points.length === 0 ? <Empty text={d.noCoords} icon={MapPin} /> : <DistMap points={points} route={routePoints.length > 1} height={480} />}
            </div>
            <p className="text-xs text-gray-400">{d.routeOrderHint}</p>
          </div>
        </div>
      )}

      {visitFor && (
        <VisitDialog key={visitFor.n} open clientId={visitFor.client.id} clientName={visitFor.client.name} reasons={refs.reasons}
          date={date} agentId={effAgent} onClose={() => setVisitFor(null)} onSaved={() => { setVisitFor(null); void loadDay(date) }} />
      )}
    </Page>
  )
}
