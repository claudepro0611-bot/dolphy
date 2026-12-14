'use client'

// "Qo'lda sotuv" link to /sotuvlar/yangi (optionally ?customer=<id>). Shown
// only to users the proxy guard lets in: 'arxiv' (/sotuvlar) and 'pos'
// (/sotuvlar/yangi) via has_permission(), which bypasses only the owner.

import Link from 'next/link'
import { Plus } from 'lucide-react'
import { cn } from '@/lib/utils'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { useSession } from '@/lib/session/SessionContext'
import { withDefaultPermissions, type Permissions } from '@/lib/permissions'

const primaryCls = 'inline-flex items-center gap-2 rounded-lg bg-slate-900 hover:bg-slate-800 dark:bg-gray-100 dark:hover:bg-white dark:text-gray-900 px-4 py-2 text-sm font-medium text-white transition-colors'
const secondaryCls = 'inline-flex items-center justify-center gap-1.5 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 py-2 text-[13px] font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors'

export function useCanManualSale(): boolean {
  const { profile } = useSession()
  if (!profile) return false
  if (profile.role === 'owner') return true
  const perms = withDefaultPermissions(profile.permissions as Partial<Permissions> | null)
  return perms.arxiv && perms.pos
}

export function ManualSaleButton({ customerId, variant = 'primary', className }: {
  customerId?: string
  variant?: 'primary' | 'secondary'
  className?: string
}) {
  const { t } = useLanguage()
  const allowed = useCanManualSale()
  if (!allowed) return null
  const href = customerId ? `/sotuvlar/yangi?customer=${encodeURIComponent(customerId)}` : '/sotuvlar/yangi'
  return (
    <Link href={href} className={cn(variant === 'primary' ? primaryCls : secondaryCls, className)}>
      <Plus className="h-4 w-4" />
      {t('sales.manual.button')}
    </Link>
  )
}

/**
 * "Yangi qaytarish" link to /qaytarishlar/yangi (create_manual_return). Same
 * gate as the manual sale: 'arxiv' (/qaytarishlar) and 'pos' (/qaytarishlar/yangi).
 */
export function ManualReturnButton({ className }: { className?: string }) {
  const { t } = useLanguage()
  const allowed = useCanManualSale()
  if (!allowed) return null
  return (
    <Link href="/qaytarishlar/yangi" className={cn(primaryCls, className)}>
      <Plus className="h-4 w-4" />
      {t('returnsPage.manual.button')}
    </Link>
  )
}
