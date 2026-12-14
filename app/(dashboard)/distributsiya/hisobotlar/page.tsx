'use client'

// Distributsiya -> Hisobotlar: sales, plan-fact, expeditors, cash, stock.

import { useState } from 'react'
import { FileBarChart } from 'lucide-react'
import { useDict } from '@/lib/dist/i18n'
import { tashkentToday } from '@/lib/distribution'
import { DateRange, Page, PageHeader, Tabs, inputCls } from '@/components/distribution/kit'
import { monthStart, thisMonth } from '@/components/distribution/finance/common'
import { SalesReport } from '@/components/distribution/reports/SalesReport'
import { PlanFact } from '@/components/distribution/reports/PlanFact'
import { ExpeditorReport } from '@/components/distribution/reports/ExpeditorReport'
import { CashReport } from '@/components/distribution/reports/CashReport'
import { StockReport } from '@/components/distribution/reports/StockReport'

const D = {
  uz: { title: 'Hisobotlar', subtitle: "Sotuv, ekspeditorlar, kassa va ombor bo'yicha", sales: 'Sotuvlar', plan: 'Plan-fakt', exp: 'Ekspeditorlar', cash: 'Kassa', stock: 'Ombor', month: 'Oy' },
  ru: { title: 'Отчёты', subtitle: 'Продажи, экспедиторы, касса и склад', sales: 'Продажи', plan: 'План-факт', exp: 'Экспедиторы', cash: 'Касса', stock: 'Склад', month: 'Месяц' },
  en: { title: 'Reports', subtitle: 'Sales, expeditors, cash and stock', sales: 'Sales', plan: 'Plan-fact', exp: 'Expeditors', cash: 'Cash', stock: 'Stock', month: 'Month' },
} as const

type Tab = 'sales' | 'plan' | 'exp' | 'cash' | 'stock'

export default function ReportsPage() {
  const d = useDict(D)
  const [tab, setTab] = useState<Tab>('sales')
  const [period, setPeriod] = useState(thisMonth)
  const [month, setMonth] = useState(monthStart(tashkentToday()))

  return (
    <Page>
      <PageHeader title={d.title} subtitle={d.subtitle} icon={FileBarChart}
        actions={tab === 'plan'
          ? <label className="flex items-center gap-2 text-sm text-gray-500 dark:text-gray-400">{d.month}
              <input type="month" value={month.slice(0, 7)} onChange={e => e.target.value && setMonth(`${e.target.value}-01`)} className={`${inputCls} w-40`} />
            </label>
          : <DateRange from={period.from} to={period.to} onChange={(a, b) => setPeriod({ from: a, to: b })} />} />
      <div className="mb-4 overflow-x-auto">
        <Tabs value={tab} onChange={setTab} items={[
          { key: 'sales', label: d.sales }, { key: 'exp', label: d.exp }, { key: 'cash', label: d.cash }, { key: 'stock', label: d.stock },
        ]} />
      </div>
      {period.from && period.to && <>
        {tab === 'sales' && <SalesReport from={period.from} to={period.to} />}
        {tab === 'plan' && <PlanFact month={month} />}
        {tab === 'exp' && <ExpeditorReport from={period.from} to={period.to} />}
        {tab === 'cash' && <CashReport from={period.from} to={period.to} />}
        {tab === 'stock' && <StockReport from={period.from} to={period.to} />}
      </>}
    </Page>
  )
}
