'use client'

// Comparative sales analysis (MyStore "Comparative Sales Analysis"): two
// periods side by side by product, category or customer. Sums come from the
// retail_compare RPC (migration 20261119000004): sale lines net of returned
// quantity, manual returns subtracted on their return day.
import { useEffect, useMemo, useState } from 'react'
import { ArrowDownRight, ArrowUpRight, Scale, TrendingUp, Wallet } from 'lucide-react'
import { createClient } from '@/lib/supabase/client'
import { fetchAllRows } from '@/lib/supabase/helpers'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { useCurrency } from '@/lib/currency/CurrencyContext'
import { useActiveBranchId } from '@/lib/session/useBranch'
import { formatQty } from '@/lib/qty'
import { cn } from '@/lib/utils'
import type { DateRangeValue } from '@/components/ui/date-range-filter'
import { KpiGrid, ReportHeader, ReportTable, downloadCsv, monthToDate, segBtnCls, type ReportColumn } from '@/components/reports/ReportKit'
import { DateInput } from '@/components/ui/date-input'

type Group = 'product' | 'category' | 'customer'
type Mode = 'prev' | 'year' | 'custom'

interface Row {
  key: string
  label: string
  a_qty: number
  a_revenue: number
  a_profit: number
  b_qty: number
  b_revenue: number
  b_profit: number
}

const DAY = 86_400_000
const ymd = (d: Date) => d.toISOString().slice(0, 10)
const parse = (s: string) => new Date(`${s}T00:00:00Z`)

/** Period B for a given period A. */
function comparePeriod(a: DateRangeValue, mode: Mode): DateRangeValue {
  const from = parse(a.from)
  const to = parse(a.to)
  if (mode === 'year') {
    const f = new Date(from); f.setUTCFullYear(f.getUTCFullYear() - 1)
    const t = new Date(to); t.setUTCFullYear(t.getUTCFullYear() - 1)
    return { from: ymd(f), to: ymd(t) }
  }
  const len = Math.round((to.getTime() - from.getTime()) / DAY) + 1
  const bTo = new Date(from.getTime() - DAY)
  const bFrom = new Date(bTo.getTime() - (len - 1) * DAY)
  return { from: ymd(bFrom), to: ymd(bTo) }
}

export default function CompareReportPage() {
  const { t } = useLanguage()
  const { formatPrice } = useCurrency()
  const activeBranchId = useActiveBranchId()

  const [range, setRange] = useState<DateRangeValue | null>(monthToDate)
  const [mode, setMode] = useState<Mode>('prev')
  const [custom, setCustom] = useState<DateRangeValue>({ from: '', to: '' })
  const [group, setGroup] = useState<Group>('product')
  const [rows, setRows] = useState<Row[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(false)

  const periodA = range
  const periodB = useMemo<DateRangeValue | null>(() => {
    if (!periodA) return null
    if (mode === 'custom') return custom.from && custom.to && custom.from <= custom.to ? custom : null
    return comparePeriod(periodA, mode)
  }, [periodA, mode, custom])

  useEffect(() => {
    if (!periodA || !periodB) { setRows([]); setLoading(false); return }
    let cancelled = false
    setLoading(true)
    setError(false)
    const supabase = createClient()
    const rpc = supabase.rpc.bind(supabase) as unknown as (fn: string, args: object) => {
      order: (c: string) => { range: (f: number, t: number) => PromiseLike<{ data: Row[] | null; error: unknown }> }
    }
    fetchAllRows<Row>((from, to) => rpc('retail_compare', {
      p_a_start: periodA.from, p_a_end: periodA.to, p_b_start: periodB.from, p_b_end: periodB.to,
      p_group: group, p_branch_id: activeBranchId,
    }).order('key').range(from, to)).then(res => {
      if (cancelled) return
      if (res.error) { setError(true); setRows([]) }
      else setRows(res.data.map(r => ({
        ...r,
        a_qty: Number(r.a_qty), a_revenue: Number(r.a_revenue), a_profit: Number(r.a_profit),
        b_qty: Number(r.b_qty), b_revenue: Number(r.b_revenue), b_profit: Number(r.b_profit),
      })).filter(r => r.a_qty !== 0 || r.a_revenue !== 0 || r.b_qty !== 0 || r.b_revenue !== 0))
      setLoading(false)
    })
    return () => { cancelled = true }
  }, [periodA, periodB, group, activeBranchId])

  const totals = useMemo(() => {
    const a = rows.reduce((s, r) => s + r.a_revenue, 0)
    const b = rows.reduce((s, r) => s + r.b_revenue, 0)
    return {
      a, b, diff: a - b, pct: b !== 0 ? ((a - b) / Math.abs(b)) * 100 : null,
      profit: rows.reduce((s, r) => s + r.a_profit, 0),
      grew: rows.filter(r => r.a_revenue > r.b_revenue).length,
      fell: rows.filter(r => r.a_revenue < r.b_revenue).length,
    }
  }, [rows])

  const pctOf = (r: Row) => (r.b_revenue !== 0 ? ((r.a_revenue - r.b_revenue) / Math.abs(r.b_revenue)) * 100 : null)
  const fmtPct = (n: number | null) => (n === null ? t('compareReport.newItem') : `${n > 0 ? '+' : ''}${n.toFixed(1).replace(/\.0$/, '')}%`)
  const groupLabel: Record<Group, string> = {
    product: t('compareReport.product'), category: t('compareReport.category'), customer: t('compareReport.customer'),
  }

  const columns: ReportColumn<Row>[] = [
    { key: 'label', label: groupLabel[group], render: r => <span className="text-gray-900 dark:text-gray-100">{r.label}</span>, sortValue: r => r.label, footer: t('reportsKit.total') },
    { key: 'a_qty', label: t('compareReport.qtyA'), align: 'right', render: r => formatQty(r.a_qty), sortValue: r => r.a_qty },
    { key: 'b_qty', label: t('compareReport.qtyB'), align: 'right', render: r => <span className="text-gray-500 dark:text-gray-400">{formatQty(r.b_qty)}</span>, sortValue: r => r.b_qty },
    { key: 'a_revenue', label: t('compareReport.revenueA'), align: 'right', render: r => <span className="font-medium text-gray-900 dark:text-gray-100">{formatPrice(r.a_revenue)}</span>, sortValue: r => r.a_revenue, footer: formatPrice(totals.a) },
    { key: 'b_revenue', label: t('compareReport.revenueB'), align: 'right', render: r => <span className="text-gray-500 dark:text-gray-400">{formatPrice(r.b_revenue)}</span>, sortValue: r => r.b_revenue, footer: formatPrice(totals.b) },
    {
      key: 'diff', label: t('compareReport.diff'), align: 'right',
      render: r => {
        const d = r.a_revenue - r.b_revenue
        return <span className={cn('font-medium', d > 0 ? 'text-emerald-600 dark:text-emerald-400' : d < 0 ? 'text-red-600 dark:text-red-400' : 'text-gray-500')}>{d > 0 ? '+' : ''}{formatPrice(d)}</span>
      },
      sortValue: r => r.a_revenue - r.b_revenue, footer: formatPrice(totals.diff),
    },
    {
      key: 'pct', label: t('compareReport.diffPct'), align: 'right',
      render: r => {
        const p = pctOf(r)
        return <span className={cn('rounded-full px-2 py-0.5 text-xs', p === null ? 'bg-blue-50 text-blue-700 dark:bg-blue-500/10 dark:text-blue-300' : p > 0 ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-500/10 dark:text-emerald-300' : p < 0 ? 'bg-red-50 text-red-700 dark:bg-red-500/10 dark:text-red-300' : 'bg-gray-100 text-gray-600 dark:bg-gray-800 dark:text-gray-400')}>{fmtPct(p)}</span>
      },
      sortValue: r => pctOf(r) ?? Number.MAX_SAFE_INTEGER,
    },
    { key: 'a_profit', label: t('compareReport.profitA'), align: 'right', render: r => formatPrice(r.a_profit), sortValue: r => r.a_profit, footer: formatPrice(totals.profit) },
  ]

  function exportCsv() {
    downloadCsv(`qiyosiy_${group}`,
      [groupLabel[group], t('compareReport.qtyA'), t('compareReport.qtyB'), t('compareReport.revenueA'), t('compareReport.revenueB'), t('compareReport.diff'), t('compareReport.diffPct'), t('compareReport.profitA')],
      [...rows].sort((a, b) => b.a_revenue - a.a_revenue).map(r => [
        r.label, r.a_qty, r.b_qty, Math.round(r.a_revenue), Math.round(r.b_revenue), Math.round(r.a_revenue - r.b_revenue),
        pctOf(r) === null ? '' : (pctOf(r) as number).toFixed(1), Math.round(r.a_profit),
      ]))
  }

  const inputCls = 'rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-2.5 py-1.5 text-sm text-gray-900 dark:text-gray-100 focus:border-gray-400 dark:focus:border-gray-500 outline-none'

  return (
    <div className="space-y-6">
      <ReportHeader title={t('compareReport.title')} subtitle={t('compareReport.subtitle')} range={range} onRangeChange={setRange} onExport={exportCsv} exportLabel={t('reportsKit.export')} showBranch>
        <div className="ml-auto inline-flex flex-wrap rounded-lg bg-gray-100 dark:bg-gray-800 p-0.5">
          {(['product', 'category', 'customer'] as const).map(g => (
            <button key={g} onClick={() => setGroup(g)} className={segBtnCls(group === g)}>{groupLabel[g]}</button>
          ))}
        </div>
      </ReportHeader>

      <div className="flex flex-wrap items-center gap-3 rounded-xl bg-white dark:bg-gray-900 border border-gray-100 dark:border-gray-800 shadow-sm px-4 py-3">
        <span className="text-[13px] font-medium text-gray-700 dark:text-gray-300">{t('compareReport.periodB')}:</span>
        <div className="inline-flex flex-wrap rounded-lg bg-gray-100 dark:bg-gray-800 p-0.5">
          {(['prev', 'year', 'custom'] as const).map(m => (
            <button key={m} onClick={() => setMode(m)} className={segBtnCls(mode === m)}>
              {m === 'prev' ? t('compareReport.prevPeriod') : m === 'year' ? t('compareReport.lastYear') : t('compareReport.custom')}
            </button>
          ))}
        </div>
        {mode === 'custom' ? (
          <div className="flex flex-wrap items-center gap-2">
            <label className="flex items-center gap-1.5 text-sm text-gray-500 dark:text-gray-400">{t('compareReport.from')}
              <DateInput id="cmp-from" className={inputCls} value={custom.from} onChange={e => setCustom(c => ({ ...c, from: e.target.value }))} />
            </label>
            <label className="flex items-center gap-1.5 text-sm text-gray-500 dark:text-gray-400">{t('compareReport.to')}
              <DateInput id="cmp-to" className={inputCls} value={custom.to} onChange={e => setCustom(c => ({ ...c, to: e.target.value }))} />
            </label>
          </div>
        ) : periodB ? (
          <span className="text-sm text-gray-500 dark:text-gray-400 tabular-nums">{periodB.from.split('-').reverse().join('.')} – {periodB.to.split('-').reverse().join('.')}</span>
        ) : null}
      </div>

      <KpiGrid items={[
        { label: t('compareReport.revenueA'), value: formatPrice(totals.a), icon: Wallet },
        { label: t('compareReport.revenueB'), value: formatPrice(totals.b), icon: Scale },
        { label: t('compareReport.diff'), value: `${totals.diff > 0 ? '+' : ''}${formatPrice(totals.diff)}${totals.pct === null ? '' : ` (${fmtPct(totals.pct)})`}`, icon: totals.diff >= 0 ? ArrowUpRight : ArrowDownRight, tone: totals.diff > 0 ? 'positive' : totals.diff < 0 ? 'negative' : undefined },
        { label: `${t('compareReport.grew')} / ${t('compareReport.fell')}`, value: `${totals.grew} / ${totals.fell}`, icon: TrendingUp },
      ]} />

      {error ? (
        <div className="rounded-xl border border-red-100 dark:border-red-900/40 bg-red-50 dark:bg-red-950/30 px-4 py-3 text-sm text-red-700 dark:text-red-300">{t('common.error')}</div>
      ) : (
        <ReportTable
          key={group}
          rows={rows}
          columns={columns}
          rowKey={r => r.key}
          loading={loading}
          emptyText={t('reportsKit.empty')}
          initialSort={{ key: 'a_revenue', dir: 'desc' }}
        />
      )}
      <p className="text-xs text-gray-400 dark:text-gray-500">{t('compareReport.note')}</p>
    </div>
  )
}
