'use client'

// Customer Aktiv / Noaktiv status. public.customers has no active flag yet
// (status is the VIP / Regular / New tier), so the column is probed: reads ask
// for is_active and, while that column does not exist, retry without it and
// every customer counts as active. The probe result is cached per page load.

import { useLanguage } from '@/lib/i18n/LanguageContext'
import { isMissingColumn } from '@/lib/customer-payment'

// No migration adds customers.is_active yet, so skip the probe (it cost a
// failing request on every page load). Set to null to probe again once a
// migration adds the column.
let hasIsActive: boolean | null = true

type RpcError = { message?: string | null; details?: string | null; code?: string | null; hint?: string | null } | null

/** Runs `run(cols + ', is_active')`, falling back to `run(cols)` when is_active is missing. */
export async function fetchCustomers<T>(cols: string, run: (cols: string) => PromiseLike<{ data: T[] | null; error: unknown }>): Promise<T[]> {
  if (hasIsActive !== false) {
    const res = await run(`${cols}, is_active`)
    if (!res.error) { hasIsActive = true; return res.data ?? [] }
    if (!isMissingColumn(res.error as RpcError, 'is_active')) return res.data ?? []
    hasIsActive = false
  }
  const res = await run(cols)
  return res.data ?? []
}

export function CustomerActivePill({ active }: { active: boolean }) {
  const { t } = useLanguage()
  return active
    ? <span className="rounded-full px-2 py-0.5 text-xs bg-green-100 text-green-700 dark:bg-green-950/40 dark:text-green-400">{t('customerCard.active')}</span>
    : <span className="rounded-full px-2 py-0.5 text-xs bg-gray-100 text-gray-600 dark:bg-gray-800 dark:text-gray-400">{t('customerCard.inactive')}</span>
}
