'use client'

// Distributsiya -> Rejalar: monthly plan (amount + AKB) per agent, with the
// month's fact and progress. Admins edit (dist_save_plan).

import { useState } from 'react'
import { ChevronLeft, ChevronRight, Target } from 'lucide-react'
import { useDict } from '@/lib/dist/i18n'
import { tashkentToday } from '@/lib/distribution'
import { Page, PageHeader, btnOutline, inputCls, useDistRole } from '@/components/distribution/kit'
import { addDays, monthEnd, monthStart } from '@/components/distribution/finance/common'
import { PlanFact } from '@/components/distribution/reports/PlanFact'

const D = {
  uz: { title: 'Rejalar', subtitle: "Agentlarning oylik savdo va AKB rejasi", readOnly: "Rejalarni faqat administrator o'zgartiradi" },
  ru: { title: 'Планы', subtitle: 'Месячный план продаж и АКБ агентов', readOnly: 'Планы меняет только администратор' },
  en: { title: 'Plans', subtitle: 'Monthly sales and AKB targets per agent', readOnly: 'Only an admin can change plans' },
} as const

export default function PlansPage() {
  const d = useDict(D)
  const { isAdmin } = useDistRole()
  const [month, setMonth] = useState(monthStart(tashkentToday()))
  const prev = () => setMonth(monthStart(addDays(month, -1)))
  const next = () => setMonth(addDays(monthEnd(month), 1))

  return (
    <Page>
      <PageHeader title={d.title} subtitle={isAdmin ? d.subtitle : `${d.subtitle} · ${d.readOnly}`} icon={Target}
        actions={<div className="flex items-center gap-1">
          <button type="button" className={btnOutline} onClick={prev} aria-label="prev"><ChevronLeft className="h-4 w-4" /></button>
          <input type="month" value={month.slice(0, 7)} onChange={e => e.target.value && setMonth(`${e.target.value}-01`)} className={`${inputCls} w-40`} />
          <button type="button" className={btnOutline} onClick={next} aria-label="next"><ChevronRight className="h-4 w-4" /></button>
        </div>} />
      <PlanFact month={month} editable={isAdmin} />
    </Page>
  )
}
