'use client'

// Role-based start page of production users (also the "Zavod" tab of retail
// firms with the production add-on). Owner / admin get the director
// dashboard (its onboarding checklist is one of the dashboard's blocks);
// operators get their desk, or "Mening ishlarim" with all their desks as
// compact sections. The start page itself is chosen only in
// /sozlamalar/interfeys (prefs.home); 'auto' keeps the role logic of useHomePref.

import { useLanguage } from '@/lib/i18n/LanguageContext'
import type { TranslationKey } from '@/lib/i18n/translations'
import { cn } from '@/lib/utils'
import { Skeleton } from '@/components/ui/skeleton'
import { ProductionDashboard } from '@/components/production/ProductionDashboard'
import { useHomePref } from './useHomePref'
import { LabDesk, MilkDesk } from './MilkDesks'
import { StockDesk } from './StockDesk'
import { SalesDesk } from './SalesDesk'
import { CashDesk } from './CashDesk'
import type { DeskKind } from './homeApi'

const DESK_TITLE_KEYS: Record<DeskKind, TranslationKey> = {
  milk: 'prodHome.desks.milk',
  lab: 'prodHome.desks.lab',
  stock: 'prodHome.desks.stock',
  sales: 'prodHome.desks.sales',
  cash: 'prodHome.desks.cash',
}

function Desk({ kind, compact }: { kind: DeskKind; compact?: boolean }) {
  switch (kind) {
    case 'milk': return <MilkDesk compact={compact} />
    case 'lab': return <LabDesk compact={compact} />
    case 'stock': return <StockDesk compact={compact} />
    case 'sales': return <SalesDesk compact={compact} />
    case 'cash': return <CashDesk compact={compact} />
  }
}

export function ProductionHome() {
  const { t } = useLanguage()
  const { loading, resolved } = useHomePref()

  if (loading) {
    return (
      <div className="space-y-4">
        <Skeleton className="h-7 w-48" />
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          {[0, 1, 2, 3].map(i => <Skeleton key={i} className="h-[110px] rounded-xl" />)}
        </div>
      </div>
    )
  }

  if (resolved.kind === 'dashboard') return <ProductionDashboard />

  const title = resolved.kind === 'desk' ? t(DESK_TITLE_KEYS[resolved.desk]) : t('prodHome.desks.mine')
  const desks = resolved.kind === 'mine' ? resolved.desks : []
  return (
    <div className="min-w-0 space-y-4">
      <h1 className="sr-only">{title}</h1>
      {resolved.kind === 'desk'
        ? <Desk kind={resolved.desk} />
        : (
          // Two desks per row; an odd last desk takes the whole row instead of leaving a hole.
          <div className="grid gap-4 xl:grid-cols-2">
            {desks.map((d, i) => (
              <div key={d} className={cn('min-w-0', desks.length % 2 === 1 && i === desks.length - 1 && 'xl:col-span-2')}>
                <Desk kind={d} compact />
              </div>
            ))}
          </div>
        )}
    </div>
  )
}
