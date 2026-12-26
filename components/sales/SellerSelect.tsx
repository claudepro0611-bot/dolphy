'use client'

// "Sotuvchi" picker for owner / admin / manager: whose sale is this (for the
// commission). Shown only when the firm has set at least one seller percent;
// a seller's own sales need no picker.

import { useEffect, useState } from 'react'
import { createClient } from '@/lib/supabase/client'
import { useSession } from '@/lib/session/SessionContext'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { cn } from '@/lib/utils'

interface Seller { id: string; name: string; percent: number | null }

export function SellerSelect({ value, onChange, className, always }: {
  /** '' = the person ringing the sale up. */
  value: string
  onChange: (id: string) => void
  className?: string
  /** Show even when no seller has a percent. */
  always?: boolean
}) {
  const { t } = useLanguage()
  const { profile } = useSession()
  const canChoose = profile?.role === 'owner' || profile?.role === 'admin' || profile?.role === 'manager'
  const [sellers, setSellers] = useState<Seller[]>([])
  const [myId, setMyId] = useState('')

  useEffect(() => {
    if (!canChoose) return
    let alive = true
    // RLS returns the caller's company only.
    const supabase = createClient()
    supabase.auth.getSession().then(({ data }) => { if (alive) setMyId(data.session?.user.id ?? '') })
    // users.login is missing from the generated types.
    ;(supabase.from('users').select('id, full_name, login, seller_percent').eq('status', 'active').order('full_name') as unknown as PromiseLike<{ data: { id: string; full_name: string | null; login: string | null; seller_percent: number | null }[] | null }>)
      .then(({ data }) => {
        if (alive) setSellers((data ?? []).map(u => ({ id: u.id, name: u.full_name || u.login || '', percent: u.seller_percent })))
      })
    return () => { alive = false }
  }, [canChoose])

  if (!canChoose || !(always ? sellers.length : sellers.some(s => s.percent != null))) return null

  return (
    <div className={className}>
      <label className="mb-1 block text-[13px] font-medium text-gray-700 dark:text-gray-300">{t('sellers.seller')}</label>
      <select
        value={value}
        onChange={e => onChange(e.target.value)}
        className={cn('h-9 w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 text-sm text-gray-900 dark:text-gray-100 outline-none focus:border-gray-400 dark:focus:border-gray-500')}
      >
        <option value="">{t('sellers.myself')}</option>
        {sellers.filter(s => s.id !== myId).map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
      </select>
    </div>
  )
}
