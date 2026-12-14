'use client'

// Distributsiya home: four key numbers (dist_dashboard), sales by day, sales by agent. Kept short on purpose.

import { useCallback, useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import { BarChart3, ClipboardList, HandCoins, LayoutDashboard, ReceiptText } from 'lucide-react'
import { AreaChart, Area, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import { toast } from '@/lib/toast'
import { cn } from '@/lib/utils'
import { createClient } from '@/lib/supabase/client'
import { useDict, useDistError } from '@/lib/dist/i18n'
import { db, fmtMoney, fmtNum } from '@/lib/distribution'
import { DateRange, Empty, Kpi, Page, PageHeader, cardCls, staffName, tdCls, thCls, useDistRefs } from '@/components/distribution/kit'
import { dayList, fmtDate, n, thisMonth, useIsDark } from '@/components/distribution/finance/common'

const D = {
  uz: {
    title: 'Bosh sahifa', subtitle: "Asosiy ko'rsatkichlar", sales: 'Sotuv', returns: 'Qaytarish', profit: 'Yalpi foyda', orders: 'Buyurtmalar',
    akb: 'AKB', akbSub: 'tovar olgan mijozlar', of: 'dan', newOrders: 'Yangi buyurtmalar', pending: "Tasdiq kutayotgan to'lovlar", debt: 'Umumiy qarz', cash: 'Kassada',
    stock: 'Ombor qiymati', visits: 'Tashriflar', payments: "To'lovlar (davr)", margin: 'marja', count: 'ta', shippedNow: "yo'lda",
    byDay: "Kunlik sotuv", byAgent: 'Agentlar', agent: 'Agent', plan: 'Reja', fact: 'Fakt', planAkb: 'AKB reja', noAgent: 'Agentsiz', empty: "Davrda sotuv yo'q",
    planMonth: 'Reja oyi', links: 'Tezkor havolalar', lOrders: 'Buyurtmalar', lClients: 'Mijozlar', lRoute: 'Kirim', lPay: "To'lovlar", lCash: 'Kassa', lDebts: 'Qarzlar',
    lStock: 'Qoldiq', lProducts: 'Mahsulotlar', lReports: 'Hisobotlar', lPlans: 'Klientlar balansi', lTeam: 'Agentlar',
  },
  ru: {
    title: 'Главная', subtitle: 'Основные показатели', sales: 'Продажи', returns: 'Возвраты', profit: 'Валовая прибыль', orders: 'Заказы',
    akb: 'АКБ', akbSub: 'клиентов с отгрузкой', of: 'из', newOrders: 'Новые заказы', pending: 'Оплаты на подтверждении', debt: 'Общий долг', cash: 'В кассе',
    stock: 'Стоимость склада', visits: 'Визиты', payments: 'Оплаты (период)', margin: 'маржа', count: 'шт', shippedNow: 'в пути',
    byDay: 'Продажи по дням', byAgent: 'Агенты', agent: 'Агент', plan: 'План', fact: 'Факт', planAkb: 'План АКБ', noAgent: 'Без агента', empty: 'Продаж за период нет',
    planMonth: 'Месяц плана', links: 'Быстрые ссылки', lOrders: 'Заказы', lClients: 'Клиенты', lRoute: 'Поступления', lPay: 'Оплаты', lCash: 'Касса', lDebts: 'Долги',
    lStock: 'Остатки', lProducts: 'Товары', lReports: 'Отчёты', lPlans: 'Балансы клиентов', lTeam: 'Агенты',
  },
  en: {
    title: 'Home', subtitle: 'Key numbers', sales: 'Sales', returns: 'Returns', profit: 'Gross profit', orders: 'Orders',
    akb: 'AKB', akbSub: 'clients with shipments', of: 'of', newOrders: 'New orders', pending: 'Payments awaiting approval', debt: 'Total debt', cash: 'Cash on hand',
    stock: 'Stock value', visits: 'Visits', payments: 'Payments (period)', margin: 'margin', count: 'pcs', shippedNow: 'on the way',
    byDay: 'Sales by day', byAgent: 'Agents', agent: 'Agent', plan: 'Plan', fact: 'Fact', planAkb: 'AKB plan', noAgent: 'No agent', empty: 'No sales in the period',
    planMonth: 'Plan month', links: 'Quick links', lOrders: 'Orders', lClients: 'Clients', lRoute: 'Receipts', lPay: 'Payments', lCash: 'Cash', lDebts: 'Debts',
    lStock: 'Stock', lProducts: 'Products', lReports: 'Reports', lPlans: 'Client balances', lTeam: 'Agents',
  },
} as const

interface Dash {
  sales: number; returns: number; cost: number; orders: number; new_orders: number; new_orders_sum: number; shipped_orders: number
  payments: number; pending_payments: number; pending_count: number; debt: number; akb: number; clients: number; visits: number; cash: number; stock_value: number
  by_day: { day: string; amount: number }[]; by_agent: { agent_id: string | null; amount: number; orders: number; akb: number }[]
}

function LinkKpi({ href, children }: { href: string; children: React.ReactNode }) {
  return <Link href={href} className="block rounded-xl transition-shadow hover:shadow-md">{children}</Link>
}

export default function DistHome() {
  const d = useDict(D)
  const err = useDistError()
  const dark = useIsDark()
  const { refs } = useDistRefs(['staff'])
  const [period, setPeriod] = useState(thisMonth)
  const [dash, setDash] = useState<Dash | null>(null)
  const [loading, setLoading] = useState(true)

  const load = useCallback(async () => {
    setLoading(true)
    const s = createClient()
    const r = await db(s).rpc('dist_dashboard', { p_from: period.from, p_to: period.to })
    setLoading(false)
    if (r.error) { toast.error(err(r.error)); return }
    const x = r.data as Record<string, unknown>
    const num = (k: string) => n(x[k])
    setDash({
      sales: num('sales'), returns: num('returns'), cost: num('cost'), orders: num('orders'), new_orders: num('new_orders'), new_orders_sum: num('new_orders_sum'),
      shipped_orders: num('shipped_orders'), payments: num('payments'), pending_payments: num('pending_payments'), pending_count: num('pending_count'), debt: num('debt'),
      akb: num('akb'), clients: num('clients'), visits: num('visits'), cash: num('cash'), stock_value: num('stock_value'),
      by_day: ((x.by_day ?? []) as { day: string; amount: number }[]).map(v => ({ day: v.day, amount: n(v.amount) })),
      by_agent: ((x.by_agent ?? []) as { agent_id: string | null; amount: number; orders: number; akb: number }[]).map(v => ({ agent_id: v.agent_id, amount: n(v.amount), orders: n(v.orders), akb: n(v.akb) })),
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [period])
  useEffect(() => { void load() }, [load])

  const chart = useMemo(() => {
    const m = new Map((dash?.by_day ?? []).map(v => [v.day, v.amount]))
    return dayList(period.from, period.to).map(day => ({ day, label: fmtDate(day).slice(0, 5), amount: m.get(day) ?? 0 }))
  }, [dash, period])

  const agents = useMemo(() => {
    const fact = new Map((dash?.by_agent ?? []).map(a => [a.agent_id ?? '', a]))
    const ids = new Set<string>([...fact.keys(), ...refs.staff.filter(s => s.isAgent && s.status === 'active').map(s => s.userId)])
    return [...ids].map(id => ({ id, name: id ? staffName(refs.staff, id) : d.noAgent, sales: fact.get(id)?.amount ?? 0, orders: fact.get(id)?.orders ?? 0, akb: fact.get(id)?.akb ?? 0 }))
      .filter(a => a.id || a.sales).sort((a, b) => b.sales - a.sales)
  }, [dash, refs.staff, d.noAgent])

  const stroke = dark ? '#E4E4E7' : '#111827'
  const axisTick = { fill: dark ? '#A1A1AA' : '#637A98', fontSize: 11 }

  return (
    <Page>
      <PageHeader title={d.title} subtitle={d.subtitle} icon={LayoutDashboard}
        actions={<DateRange from={period.from} to={period.to} onChange={(a, b) => setPeriod({ from: a, to: b })} />} />

      <div className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Kpi label={d.sales} value={fmtMoney(dash?.sales ?? 0)} sub={dash?.returns ? `${d.returns}: ${fmtMoney(dash.returns)}` : undefined} icon={BarChart3} />
        <LinkKpi href="/distributsiya/tolovlar"><Kpi label={d.payments} value={fmtMoney(dash?.payments ?? 0)} sub={dash?.pending_count ? `${d.pending}: ${dash.pending_count} ${d.count}` : undefined} icon={HandCoins} tone="green" /></LinkKpi>
        <LinkKpi href="/distributsiya/balanslar"><Kpi label={d.debt} value={fmtMoney(dash?.debt ?? 0)} icon={ReceiptText} tone={dash && dash.debt > 0 ? 'red' : undefined} /></LinkKpi>
        <LinkKpi href="/distributsiya/buyurtmalar"><Kpi label={d.newOrders} value={fmtNum(dash?.new_orders ?? 0)} sub={dash?.new_orders ? fmtMoney(dash.new_orders_sum) : undefined} icon={ClipboardList} tone={dash?.new_orders ? 'amber' : undefined} /></LinkKpi>
      </div>

      <div className="mb-4">
        <div className={cn(cardCls, 'p-4')}>
          <h3 className="mb-3 text-sm font-semibold text-gray-900 dark:text-gray-100">{d.byDay}</h3>
          <div className="h-64">
            {!loading && !chart.some(c => c.amount) ? <Empty text={d.empty} icon={BarChart3} /> : (
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart data={chart} margin={{ top: 4, right: 4, bottom: 0, left: 4 }}>
                  <defs>
                    <linearGradient id="distSales" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor={stroke} stopOpacity={0.18} /><stop offset="100%" stopColor={stroke} stopOpacity={0} />
                    </linearGradient>
                  </defs>
                  <CartesianGrid strokeDasharray="3 3" stroke={dark ? 'rgba(255,255,255,0.08)' : '#DDE6EF'} vertical={false} />
                  <XAxis dataKey="label" tick={axisTick} axisLine={false} tickLine={false} minTickGap={16} />
                  <YAxis tick={axisTick} axisLine={false} tickLine={false} width={60} tickFormatter={v => new Intl.NumberFormat('ru-RU', { notation: 'compact', maximumFractionDigits: 1 }).format(Number(v))} />
                  <Tooltip
                    contentStyle={{ background: dark ? '#18181B' : '#fff', border: `1px solid ${dark ? '#27272A' : '#E5E7EB'}`, borderRadius: 8, fontSize: 12 }}
                    labelFormatter={(_, p) => fmtDate((p?.[0]?.payload as { day?: string } | undefined)?.day)} formatter={v => [fmtMoney(Number(v)), d.sales]} />
                  <Area type="monotone" dataKey="amount" stroke={stroke} strokeWidth={2} fill="url(#distSales)" dot={false} />
                </AreaChart>
              </ResponsiveContainer>
            )}
          </div>
        </div>
      </div>

      <div className={cn(cardCls, 'overflow-hidden')}>
        <div className="flex flex-wrap items-center justify-between gap-2 px-4 pt-3">
          <h3 className="text-sm font-semibold text-gray-900 dark:text-gray-100">{d.byAgent}</h3>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[480px]">
            <thead><tr>
              <th className={thCls}>{d.agent}</th><th className={`${thCls} text-right`}>{d.sales}</th>
              <th className={`${thCls} text-right`}>{d.orders}</th><th className={`${thCls} text-right`}>{d.akb}</th>
            </tr></thead>
            <tbody>
              {agents.length === 0 && <tr><td colSpan={4} className={`${tdCls} text-center text-gray-400`}>{d.empty}</td></tr>}
              {agents.map(a => (
                <tr key={a.id || '_'}>
                  <td className={`${tdCls} font-medium`}>{a.name}</td>
                  <td className={`${tdCls} text-right tabular-nums`}>{fmtMoney(a.sales)}</td>
                  <td className={`${tdCls} text-right tabular-nums`}>{a.orders}</td>
                  <td className={`${tdCls} text-right tabular-nums`}>{a.akb}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </Page>
  )
}
