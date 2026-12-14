'use client'

// Plan / fact per agent for a month: dist_plans (amount + AKB targets) vs the
// month's posted sales and AKB (dist_sales_report). Editable for admins on
// /distributsiya/rejalar (dist_save_plan), read-only in hisobotlar.

import { useCallback, useEffect, useMemo, useState } from 'react'
import { Save, Target } from 'lucide-react'
import { toast } from '@/lib/toast'
import { createClient } from '@/lib/supabase/client'
import { useDict, useDistError } from '@/lib/dist/i18n'
import { db, fetchStaff, fmtMoney, type DistStaff } from '@/lib/distribution'
import { DataTable, type DataTableColumn } from '@/components/ui/data-table'
import { Kpi, NumField, btnPrimary, exportXlsx } from '@/components/distribution/kit'
import { ExcelButton, Progress, monthEnd, pctOf } from '@/components/distribution/finance/common'
import { factByAgent, loadPlans, loadSales, type AgentFact, type Plan } from './data'

const D = {
  uz: {
    agent: 'Agent', planSum: 'Reja (summa)', factSum: 'Fakt (sotuv)', pctSum: 'Bajarilish', planAkb: 'Reja AKB', factAkb: 'Fakt AKB', pctAkb: 'AKB %', returns: 'Qaytarish',
    save: 'Saqlash', saved: 'Rejalar saqlandi', empty: "Agentlar yo'q", sheet: 'Plan-fakt', totalPlan: 'Jami reja', totalFact: 'Jami fakt', total: 'Bajarilish', akb: 'AKB (jami)',
    hint: "Fakt = shu oyda jo'natilgan / yetkazilgan sotuv buyurtmalari. AKB = tovar olgan faol mijozlar soni.", noAgent: 'Agentsiz',
  },
  ru: {
    agent: 'Агент', planSum: 'План (сумма)', factSum: 'Факт (продажи)', pctSum: 'Выполнение', planAkb: 'План АКБ', factAkb: 'Факт АКБ', pctAkb: 'АКБ %', returns: 'Возвраты',
    save: 'Сохранить', saved: 'Планы сохранены', empty: 'Агентов нет', sheet: 'План-факт', totalPlan: 'План всего', totalFact: 'Факт всего', total: 'Выполнение', akb: 'АКБ (всего)',
    hint: 'Факт = отгруженные / доставленные заказы продажи за месяц. АКБ = число клиентов с отгрузкой.', noAgent: 'Без агента',
  },
  en: {
    agent: 'Agent', planSum: 'Plan (amount)', factSum: 'Fact (sales)', pctSum: 'Done', planAkb: 'Plan AKB', factAkb: 'Fact AKB', pctAkb: 'AKB %', returns: 'Returns',
    save: 'Save', saved: 'Plans saved', empty: 'No agents', sheet: 'Plan-fact', totalPlan: 'Total plan', totalFact: 'Total fact', total: 'Done', akb: 'AKB (total)',
    hint: 'Fact = sale orders shipped / delivered in the month. AKB = number of clients with a shipment.', noAgent: 'No agent',
  },
} as const

interface Row { agent: DistStaff; plan: Plan; fact: AgentFact }

export function PlanFact({ month, editable }: { month: string; editable?: boolean }) {
  const d = useDict(D)
  const err = useDistError()
  const [staff, setStaff] = useState<DistStaff[]>([])
  const [plans, setPlans] = useState<Map<string, Plan>>(new Map())
  const [facts, setFacts] = useState<Map<string, AgentFact>>(new Map())
  const [akbTotal, setAkbTotal] = useState(0)
  const [edits, setEdits] = useState<Map<string, Plan>>(new Map())
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    const s = createClient()
    try {
      const [st, pl, sales] = await Promise.all([fetchStaff(s), loadPlans(s, month), loadSales(s, month, monthEnd(month))])
      setStaff(st); setPlans(pl); setFacts(factByAgent(sales)); setEdits(new Map())
      setAkbTotal(new Set(sales.filter(r => r.orderType === 'sale').map(r => r.clientId)).size)
    } catch (e) {
      toast.error(err(e as { message?: string }))
    } finally {
      setLoading(false)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [month])
  useEffect(() => { void load() }, [load])

  const rows: Row[] = useMemo(() => {
    const zero: AgentFact = { sales: 0, returns: 0, akb: 0 }
    return staff.filter(s => s.isAgent && (s.status === 'active' || plans.has(s.userId) || facts.has(s.userId)))
      .map(a => ({ agent: a, plan: edits.get(a.userId) ?? plans.get(a.userId) ?? { amount: 0, akb: 0 }, fact: facts.get(a.userId) ?? zero }))
  }, [staff, plans, facts, edits])
  const noAgent = facts.get('')

  const setPlan = (id: string, patch: Partial<Plan>) => setEdits(prev => {
    const m = new Map(prev)
    const base = prev.get(id) ?? plans.get(id) ?? { amount: 0, akb: 0 }
    m.set(id, { ...base, ...patch })
    return m
  })

  async function save() {
    setSaving(true)
    const c = db(createClient())
    for (const [id, p] of edits) {
      const { error } = await c.rpc('dist_save_plan', { p_agent_id: id, p_month: month, p_amount: p.amount, p_akb: Math.round(p.akb) })
      if (error) { setSaving(false); toast.error(err(error)); return }
    }
    setSaving(false)
    toast.success(d.saved)
    void load()
  }

  const tPlan = rows.reduce((s, r) => s + r.plan.amount, 0)
  const tFact = rows.reduce((s, r) => s + r.fact.sales, 0) + (noAgent?.sales ?? 0)

  const columns: DataTableColumn<Row>[] = [
    { id: 'agent', label: d.agent, render: r => r.agent.fullName, sortValue: r => r.agent.fullName, hideable: false, className: 'font-medium text-gray-900 dark:text-gray-100' },
    {
      id: 'planSum', label: d.planSum, align: 'right', sortValue: r => r.plan.amount, sum: list => fmtMoney(list.reduce((s, r) => s + r.plan.amount, 0)),
      render: r => (editable ? <NumField value={r.plan.amount || null} onChange={v => setPlan(r.agent.userId, { amount: v ?? 0 })} placeholder="0" className="h-8 w-36 text-right" /> : <span className="tabular-nums">{fmtMoney(r.plan.amount)}</span>),
    },
    { id: 'factSum', label: d.factSum, align: 'right', render: r => fmtMoney(r.fact.sales), sortValue: r => r.fact.sales, className: 'tabular-nums', sum: list => fmtMoney(list.reduce((s, r) => s + r.fact.sales, 0)) },
    { id: 'pctSum', label: d.pctSum, render: r => <Progress pct={pctOf(r.fact.sales, r.plan.amount)} />, sortValue: r => pctOf(r.fact.sales, r.plan.amount) },
    {
      id: 'planAkb', label: d.planAkb, align: 'right', sortValue: r => r.plan.akb, sum: list => list.reduce((s, r) => s + r.plan.akb, 0),
      render: r => (editable ? <NumField value={r.plan.akb || null} onChange={v => setPlan(r.agent.userId, { akb: Math.max(0, Math.round(v ?? 0)) })} placeholder="0" className="h-8 w-20 text-right" /> : <span className="tabular-nums">{r.plan.akb}</span>),
    },
    { id: 'factAkb', label: d.factAkb, align: 'right', render: r => r.fact.akb, sortValue: r => r.fact.akb, className: 'tabular-nums' },
    { id: 'pctAkb', label: d.pctAkb, render: r => <Progress pct={pctOf(r.fact.akb, r.plan.akb)} />, sortValue: r => pctOf(r.fact.akb, r.plan.akb) },
    { id: 'returns', label: d.returns, align: 'right', render: r => (r.fact.returns ? fmtMoney(r.fact.returns) : '—'), sortValue: r => r.fact.returns, className: 'tabular-nums text-red-600 dark:text-red-400', defaultVisible: false },
  ]

  function excel() {
    exportXlsx(`plan-fakt-${month.slice(0, 7)}`, [{
      name: d.sheet,
      rows: rows.map(r => ({ [d.agent]: r.agent.fullName, [d.planSum]: r.plan.amount, [d.factSum]: r.fact.sales, [d.pctSum]: r.plan.amount ? Math.round((r.fact.sales / r.plan.amount) * 1000) / 10 : null,
        [d.planAkb]: r.plan.akb, [d.factAkb]: r.fact.akb, [d.pctAkb]: r.plan.akb ? Math.round((r.fact.akb / r.plan.akb) * 1000) / 10 : null, [d.returns]: r.fact.returns })),
    }])
  }

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Kpi label={d.totalPlan} value={fmtMoney(tPlan)} icon={Target} />
        <Kpi label={d.totalFact} value={fmtMoney(tFact)} sub={noAgent?.sales ? `${d.noAgent}: ${fmtMoney(noAgent.sales)}` : undefined} />
        <Kpi label={d.total} value={tPlan ? `${Math.round((tFact / tPlan) * 100)}%` : '—'} tone={tPlan && tFact >= tPlan ? 'green' : undefined} />
        <Kpi label={d.akb} value={akbTotal} />
      </div>
      <DataTable
        tableId={editable ? 'dist-plans-edit' : 'dist-rep-planfact'} rows={rows} columns={columns} getRowId={r => r.agent.userId} loading={loading} totals
        emptyIcon={Target} emptyText={d.empty} resetKey={month}
        toolbarLeft={<div className="flex flex-wrap items-center gap-2">
          {editable && <button type="button" className={btnPrimary} disabled={saving || edits.size === 0} onClick={() => { void save() }}><Save className="h-4 w-4" />{d.save}{edits.size ? ` (${edits.size})` : ''}</button>}
          <ExcelButton onClick={excel} disabled={!rows.length} />
        </div>}
        beforeTable={<p className="text-xs text-gray-500 dark:text-gray-400">{d.hint}</p>}
      />
    </div>
  )
}
