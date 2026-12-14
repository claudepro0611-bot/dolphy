'use client'

// "Pul oqimi" (cash flow, prod_cash_flow, migration 20261110000021): every
// cash / bank account together by month / week / day: opening, inflows by
// source (customer payments, supply returns, cash orders, other), outflows by
// source and expense category (supplier payments, supply issues, cash
// orders), net and closing, a chart, export and print. Transfers between own
// accounts are left out of in / out. Route guard: proxy.ts ('prod_stock'
// parent prefix + '/zavod-hisobotlar/pul-oqimi' -> 'prod_cash'); the RPC
// re-checks 'prod_cash'.

import { Fragment, useEffect, useMemo, useState } from 'react'
import { ArrowDownCircle, ArrowUpCircle, Landmark, Wallet } from 'lucide-react'
import { Bar, CartesianGrid, ComposedChart, Line, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import { toast } from '@/lib/toast'
import { createClient } from '@/lib/supabase/client'
import { readPageCache, writePageCache } from '@/lib/pageCache'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import type { TranslationKey } from '@/lib/i18n/translations'
import { useCurrency } from '@/lib/currency/CurrencyContext'
import { localYmd } from '@/lib/utils/date'
import { cn } from '@/lib/utils'
import { DateRangeFilter } from '@/components/ui/date-range-filter'
import { BackLink, Segmented, TableCard, prodCardCls } from '@/components/production/ProdKit'
import { ExportButton, ProdKpiGrid } from '@/components/production/ReportKit'
import { PrintButton, PrintSheet, PrintTable } from '@/components/production/PrintKit'
import { ChartCard, ChartTooltip, LegendRow, useChartTheme } from '@/components/production/DashCharts'
import { NotAvailableNote } from '@/components/production/InventoryKit'
import { useHasPermission } from '@/components/production/MilkKit'
import { prodErrorText } from '@/lib/production-controls'
import { downloadXlsx, x2 } from '@/lib/production-reports'
import {
  CASH_FLOW_GROUPS, CASH_FLOW_MAX_PERIODS, categoryAmount, categoryUnion, fetchCashFlow, periodCount,
  type CashFlowGroup, type CashFlowPart, type CashFlowResult,
} from '@/lib/cash-flow'

const PRESETS = ['thisMonth', 'lastMonth', 'thisQuarter', 'thisYear', 'last12'] as const
type Preset = typeof PRESETS[number]
interface Range { from: string; to: string }

function presetRange(p: Preset, now = new Date()): Range {
  const y = now.getFullYear()
  const m = now.getMonth()
  const today = localYmd(now)
  switch (p) {
    case 'thisMonth': return { from: localYmd(new Date(y, m, 1)), to: today }
    case 'lastMonth': return { from: localYmd(new Date(y, m - 1, 1)), to: localYmd(new Date(y, m, 0)) }
    case 'thisQuarter': return { from: localYmd(new Date(y, m - (m % 3), 1)), to: today }
    case 'thisYear': return { from: localYmd(new Date(y, 0, 1)), to: today }
    case 'last12': return { from: localYmd(new Date(y, m - 11, 1)), to: today }
  }
}

const MONTH_KEYS: TranslationKey[] = [
  'dashboard.monthsShort.jan', 'dashboard.monthsShort.feb', 'dashboard.monthsShort.mar', 'dashboard.monthsShort.apr',
  'dashboard.monthsShort.may', 'dashboard.monthsShort.jun', 'dashboard.monthsShort.jul', 'dashboard.monthsShort.aug',
  'dashboard.monthsShort.sep', 'dashboard.monthsShort.oct', 'dashboard.monthsShort.nov', 'dashboard.monthsShort.dec',
]

/** One table row: a label and the value of a period / the total. */
interface FlowRow { key: string; label: string; value: (p: CashFlowPart) => number; kind?: 'head' | 'strong' | 'sub'; tone?: 'in' | 'out' }

export default function CashFlowReportPage() {
  const { t } = useLanguage()
  const { formatPrice, formatShortPrice } = useCurrency()
  const theme = useChartTheme()
  const allowed = useHasPermission('prod_cash')

  const [range, setRange] = useState<Range | null>(null)
  const [group, setGroup] = useState<CashFlowGroup>('month')
  const [data, setData] = useState<CashFlowResult | null>(null)
  const [missing, setMissing] = useState(false)
  const [loading, setLoading] = useState(true)

  // Client clock only (avoids a hydration mismatch).
  useEffect(() => { setRange(presetRange('thisMonth')) }, [])

  const fits = (g: CashFlowGroup) => !range || periodCount(range.from, range.to, g) <= CASH_FLOW_MAX_PERIODS
  const effGroup: CashFlowGroup = fits(group) ? group : fits('week') ? 'week' : 'month'

  useEffect(() => {
    if (!range || !allowed) return
    if (!fits(effGroup)) { toast.error(t('prodCashFlow.rangeTooLong')); return }
    let alive = true
    // Result per period + grouping: shown at once on return, refreshed in the background.
    const cacheKey = `zavod-hisobotlar/pul-oqimi|${range.from}|${range.to}|${effGroup}`
    const cached = readPageCache<CashFlowResult>(cacheKey)
    if (cached) { setData(cached); setLoading(false) } else setLoading(true)
    fetchCashFlow(createClient(), range.from, range.to, effGroup).then(res => {
      if (!alive) return
      if (res.status === 'missing') setMissing(true)
      else if (res.status === 'error') toast.error(prodErrorText(t, res.error))
      setData(res.status === 'ok' ? res.data : null)
      if (res.status === 'ok') writePageCache(cacheKey, res.data)
      setLoading(false)
    })
    return () => { alive = false }
  }, [range, effGroup, allowed, t]) // eslint-disable-line react-hooks/exhaustive-deps

  const preset = useMemo(() => {
    if (!range) return null
    return PRESETS.find(p => { const r = presetRange(p); return r.from === range.from && r.to === range.to }) ?? null
  }, [range])

  const periods = data?.periods ?? []
  const periodLabel = (p: { periodStart: string; periodEnd: string }) => {
    if (effGroup === 'month') return `${t(MONTH_KEYS[Number(p.periodStart.slice(5, 7)) - 1])} ${p.periodStart.slice(2, 4)}`
    if (effGroup === 'week') return `${p.periodStart.slice(8, 10)}.${p.periodStart.slice(5, 7)}–${p.periodEnd.slice(8, 10)}.${p.periodEnd.slice(5, 7)}`
    return `${p.periodStart.slice(8, 10)}.${p.periodStart.slice(5, 7)}`
  }

  const rows = useMemo<FlowRow[]>(() => {
    if (!data) return []
    const catIn = categoryUnion(data, 'in')
    const catOut = categoryUnion(data, 'out')
    const catLabel = (name: string, dir: 'in' | 'out') => name || t(dir === 'in' ? 'prodCashFlow.cashOrdersIn' : 'prodCashFlow.noCategory')
    const anyTransfers = data.transfersNet !== 0 || data.periods.some(p => p.transfersNet !== 0)
    return [
      { key: 'opening', label: t('prodCash.common.opening'), value: p => p.opening, kind: 'strong' },
      { key: 'in', label: t('prodCashFlow.inflows'), value: p => p.totalIn, kind: 'head', tone: 'in' },
      { key: 'in.payments', label: t('prodCashFlow.customerPayments'), value: p => p.inflows.payments, kind: 'sub' },
      { key: 'in.supply', label: t('prodCashFlow.supplyReturns'), value: p => p.inflows.supply, kind: 'sub' },
      ...catIn.map(c => ({ key: `in.c.${c.key}`, label: catLabel(c.name, 'in'), value: (p: CashFlowPart) => categoryAmount(p, 'in', c.key), kind: 'sub' as const })),
      { key: 'in.other', label: t('prodCashFlow.other'), value: p => p.inflows.other, kind: 'sub' },
      { key: 'out', label: t('prodCashFlow.outflows'), value: p => p.totalOut, kind: 'head', tone: 'out' },
      { key: 'out.payments', label: t('prodCashFlow.supplierPayments'), value: p => p.outflows.payments, kind: 'sub' },
      { key: 'out.supply', label: t('prodCashFlow.supplyIssues'), value: p => p.outflows.supply, kind: 'sub' },
      ...catOut.map(c => ({ key: `out.c.${c.key}`, label: catLabel(c.name, 'out'), value: (p: CashFlowPart) => categoryAmount(p, 'out', c.key), kind: 'sub' as const })),
      { key: 'out.other', label: t('prodCashFlow.other'), value: p => p.outflows.other, kind: 'sub' },
      { key: 'net', label: t('prodCashFlow.net'), value: p => p.net, kind: 'strong' },
      ...(anyTransfers ? [{ key: 'transfers', label: t('prodCashFlow.transfersNet'), value: (p: CashFlowPart) => p.transfersNet, kind: 'sub' as const }] : []),
      { key: 'closing', label: t('prodCash.common.closing'), value: p => p.closing, kind: 'strong' },
    ]
  }, [data, t])

  // The empty source rows are hidden (every period and the total are 0).
  const visible = rows.filter(r => r.kind !== 'sub' || (data && (r.value(data) !== 0 || periods.some(p => r.value(p) !== 0))))

  const chart = periods.map(p => ({ key: p.periodStart, label: periodLabel(p), in: p.totalIn, out: p.totalOut, closing: p.closing }))

  function exportXlsx() {
    if (!data) return
    downloadXlsx('pul_oqimi', [
      t('prodCashFlow.metric'), ...periods.map(periodLabel), `${t('prodCashFlow.total')} (UZS)`,
    ], visible.map(r => [r.kind === 'sub' ? `   ${r.label}` : r.label, ...periods.map(p => x2(r.value(p))), x2(r.value(data))]), t('prodCashFlow.title'))
  }

  const back = <BackLink href="/zavod-hisobotlar" label={t('prodReports.index.title')} />

  if (!allowed) return <div className="space-y-5">{back}<div className={cn(prodCardCls, 'p-6 text-sm text-gray-500 dark:text-gray-400')}>{t('prodCash.dashboard.noAccess')}</div></div>
  if (missing) return <div className="space-y-5">{back}<NotAvailableNote /></div>

  const money = (n: number, tone?: 'in' | 'out') => (
    <span className={cn(
      'tabular-nums whitespace-nowrap',
      !n ? 'text-gray-400 dark:text-gray-500'
        : tone === 'in' ? 'text-emerald-600 dark:text-emerald-400'
          : tone === 'out' ? 'text-red-600 dark:text-red-400'
            : n < 0 ? 'text-red-600 dark:text-red-400' : '',
    )}>{formatPrice(n)}</span>
  )
  const axis = { tick: theme.axisTick, axisLine: false, tickLine: false } as const
  const shortMoney = (v: number) => (v < 0 ? `-${formatShortPrice(-v)}` : formatShortPrice(v))

  return (
    <>
    <div className="space-y-5 print:hidden">
      {back}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="sr-only">{t('prodCashFlow.title')}</h1>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <PrintButton />
          <ExportButton onClick={exportXlsx} disabled={!data} />
        </div>
      </div>

      <div className={cn(prodCardCls, 'p-3 flex flex-wrap items-center gap-2')}>
        <Segmented<Preset | 'custom'>
          value={preset ?? 'custom'}
          onChange={v => { if (v !== 'custom') setRange(presetRange(v)) }}
          options={[
            ...PRESETS.map(p => ({ value: p, label: t(`prodAcct.pnl.presets.${p}`) })),
            ...(preset ? [] : [{ value: 'custom' as const, label: t('prodDash.custom') }]),
          ]}
        />
        <DateRangeFilter value={range} onChange={v => setRange(v ?? presetRange('thisMonth'))} />
        <Segmented<CashFlowGroup>
          className="ml-auto"
          value={effGroup}
          onChange={setGroup}
          options={CASH_FLOW_GROUPS.map(g => ({ value: g, label: t(`prodAcct.pnl.groups.${g}`), disabled: !fits(g) }))}
        />
      </div>

      {data && (
        <ProdKpiGrid items={[
          { label: t('prodCash.common.opening'), value: formatPrice(data.opening), icon: Wallet },
          { label: t('prodCashFlow.inflows'), value: formatPrice(data.totalIn), icon: ArrowDownCircle, tone: data.totalIn > 0 ? 'positive' : undefined },
          { label: t('prodCashFlow.outflows'), value: formatPrice(data.totalOut), icon: ArrowUpCircle, tone: data.totalOut > 0 ? 'negative' : undefined },
          {
            label: t('prodCash.common.closing'), value: formatPrice(data.closing), icon: Landmark,
            sub: `${t('prodCashFlow.net')}: ${formatPrice(data.net)}`, tone: data.closing < 0 ? 'negative' : undefined,
          },
        ]} />
      )}

      <div className="h-72">
        <ChartCard
          title={t('prodCashFlow.chartTitle')}
          action={<LegendRow items={[
            { label: t('prodCashFlow.inflows'), color: theme.primary },
            { label: t('prodCashFlow.outflows'), color: theme.soft },
            { label: t('prodCash.common.closing'), color: theme.accent },
          ]} />}
          loading={loading || !range}
          empty={chart.length === 0 || chart.every(c => !c.in && !c.out && !c.closing)}
          emptyText={t('prodReports.common.empty')}
        >
          <ResponsiveContainer width="100%" height="100%">
            <ComposedChart data={chart} margin={{ top: 4, right: 8, bottom: 0, left: 0 }}>
              <CartesianGrid {...theme.grid} />
              <XAxis dataKey="label" interval="preserveStartEnd" minTickGap={18} {...axis} />
              <YAxis tickFormatter={shortMoney} width={56} {...axis} />
              <Tooltip cursor={{ fill: theme.cursor }} content={<ChartTooltip
                names={{ in: t('prodCashFlow.inflows'), out: t('prodCashFlow.outflows'), closing: t('prodCash.common.closing') }}
                format={v => formatPrice(v)}
              />} />
              <Bar dataKey="in" fill={theme.primary} radius={[4, 4, 0, 0]} maxBarSize={28} />
              <Bar dataKey="out" fill={theme.soft} radius={[4, 4, 0, 0]} maxBarSize={28} />
              <Line type="monotone" dataKey="closing" stroke={theme.accent} strokeWidth={2} dot={false} />
            </ComposedChart>
          </ResponsiveContainer>
        </ChartCard>
      </div>

      <TableCard loading={loading || !range} empty={!data} emptyText={t('prodReports.common.empty')} emptyIcon={Landmark}>
        {data && (
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-gray-100 dark:border-gray-800 text-gray-500 dark:text-gray-400">
                <th className="px-4 py-3 text-left font-medium whitespace-nowrap min-w-56">{t('prodCashFlow.metric')}</th>
                {periods.map(p => <th key={p.periodStart} className="px-4 py-3 text-right font-medium whitespace-nowrap">{periodLabel(p)}</th>)}
                <th className="px-4 py-3 text-right font-medium whitespace-nowrap">{t('prodCashFlow.total')}</th>
              </tr>
            </thead>
            <tbody>
              {visible.map(r => (
                <Fragment key={r.key}>
                  <tr className={cn(
                    'border-b border-gray-50 dark:border-gray-800/60',
                    r.kind === 'strong' && 'bg-gray-50 dark:bg-gray-800/40 font-semibold',
                    r.kind === 'head' && 'font-medium',
                    r.kind === 'sub' && 'text-[13px]',
                  )}>
                    <td className={cn('py-2.5 pr-4', r.kind === 'sub' ? 'pl-9 text-gray-500 dark:text-gray-400' : 'pl-4 text-gray-900 dark:text-gray-100')}>{r.label}</td>
                    {periods.map(p => (
                      <td key={p.periodStart} className={cn('px-4 py-2.5 text-right', r.kind === 'sub' ? 'text-gray-500 dark:text-gray-400' : 'text-gray-900 dark:text-gray-100')}>
                        {money(r.value(p), r.kind === 'head' ? r.tone : undefined)}
                      </td>
                    ))}
                    <td className={cn('px-4 py-2.5 text-right font-medium', r.kind === 'sub' ? 'text-gray-500 dark:text-gray-400' : 'text-gray-900 dark:text-gray-100')}>
                      {r.key === 'opening' || r.key === 'closing' ? money(r.value(data)) : money(r.value(data), r.kind === 'head' ? r.tone : undefined)}
                    </td>
                  </tr>
                </Fragment>
              ))}
            </tbody>
          </table>
        )}
      </TableCard>
      <p className="-mt-3 text-[12px] text-gray-400 dark:text-gray-500">{t('prodCashFlow.note')}</p>
    </div>
    {data && range && (
      <PrintSheet title={t('prodCashFlow.title')}>
        <p className="text-center">{range.from.split('-').reverse().join('.')} – {range.to.split('-').reverse().join('.')}</p>
        <PrintTable
          columns={[{ label: t('prodCashFlow.metric') }, ...periods.map(p => ({ label: periodLabel(p), right: true })), { label: t('prodCashFlow.total'), right: true }]}
          rows={visible.map(r => [r.kind === 'sub' ? `   ${r.label}` : r.label, ...periods.map(p => formatPrice(r.value(p))), formatPrice(r.value(data))])}
        />
      </PrintSheet>
    )}
    </>
  )
}
