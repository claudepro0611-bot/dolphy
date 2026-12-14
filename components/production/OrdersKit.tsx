'use client'

// Customer orders (migration 20261110000021): availability hook, status pill
// and the order-aware error text. Writes go through prod_save_order /
// prod_set_order_status only.

import { useCallback, useEffect, useState } from 'react'
import { createClient } from '@/lib/supabase/client'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { cn } from '@/lib/utils'
import { prodErrorText } from '@/lib/production-controls'
import type { ProdRpcError } from '@/lib/production'
import { orderErrorKey, orderStatusKey, probeOrders, toOrderStatus, type OrderStatus } from '@/lib/orders'

/** null while probing, then whether migration 20261110000021 is live. */
export function useOrdersAvailable(): boolean | null {
  const [ok, setOk] = useState<boolean | null>(null)
  useEffect(() => {
    let cancelled = false
    probeOrders(createClient()).then(v => { if (!cancelled) setOk(v) })
    return () => { cancelled = true }
  }, [])
  return ok
}

const TONE: Record<OrderStatus, string> = {
  draft: 'bg-gray-100 text-gray-500 dark:bg-gray-800 dark:text-gray-400',
  confirmed: 'bg-gray-200 text-gray-800 dark:bg-gray-700 dark:text-gray-100',
  partial: 'bg-amber-100 text-amber-700 dark:bg-amber-500/10 dark:text-amber-400',
  fulfilled: 'bg-green-100 text-green-700 dark:bg-green-500/10 dark:text-green-400',
  cancelled: 'bg-red-100 text-red-700 dark:bg-red-500/10 dark:text-red-400',
}

export function OrderStatusBadge({ status }: { status: string }) {
  const { t } = useLanguage()
  return (
    <span className={cn('inline-flex rounded-full px-2 py-0.5 text-xs font-medium whitespace-nowrap', TONE[toOrderStatus(status)])}>
      {t(orderStatusKey(status))}
    </span>
  )
}

/** prodErrorText plus the order-specific DETAILs (status / customer / item / range). */
export function useOrderErrorText() {
  const { t } = useLanguage()
  return useCallback((err: ProdRpcError) => {
    const k = orderErrorKey(err)
    return k ? t(k) : prodErrorText(t, err)
  }, [t])
}
