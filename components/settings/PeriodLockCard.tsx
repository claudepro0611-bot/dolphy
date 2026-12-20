'use client'

// Period lock (davrni yopish, as MyStore's "Max Update Date"): retail
// documents dated on or before the chosen day can no longer be added,
// changed or deleted. Enforced in the database by row triggers
// (migration 20261119000004); the owner sets or clears it here.
import { useEffect, useState } from 'react'
import { Lock, LockOpen } from 'lucide-react'
import { createClient } from '@/lib/supabase/client'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { toast } from '@/lib/toast'
import { localYmd } from '@/lib/utils/date'
import { cn } from '@/lib/utils'
import { DateInput } from '@/components/ui/date-input'
import { SettingRow } from '@/components/settings/SettingRow'

const inputCls = 'w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 py-2 text-sm text-gray-900 dark:text-gray-100 focus:border-gray-400 dark:focus:border-gray-500 outline-none'

export function PeriodLockCard() {
  const { t } = useLanguage()
  const [current, setCurrent] = useState<string | null>(null)
  const [value, setValue] = useState('')
  const [loaded, setLoaded] = useState(false)
  const [saving, setSaving] = useState(false)
  const [today, setToday] = useState('')

  useEffect(() => {
    setToday(localYmd(new Date()))
    const supabase = createClient()
    ;(supabase.from('companies') as unknown as { select: (c: string) => { maybeSingle: () => PromiseLike<{ data: { retail_locked_until: string | null } | null }> } })
      .select('retail_locked_until').maybeSingle()
      .then(({ data }) => {
        const v = data?.retail_locked_until ?? null
        setCurrent(v)
        setValue(v ?? '')
        setLoaded(true)
      })
  }, [])

  async function save(next: string | null) {
    if (next && today && next >= today) { toast.error(t('settings.periodLock.mustBePast')); return }
    setSaving(true)
    const supabase = createClient()
    const rpc = supabase.rpc.bind(supabase) as unknown as (fn: string, args: object) => PromiseLike<{ error: { message: string } | null }>
    const { error } = await rpc('set_retail_period_lock', { p_until: next })
    setSaving(false)
    if (error) { toast.error(error.message.includes('forbidden') ? t('settings.periodLock.ownerOnly') : t('common.error')); return }
    setCurrent(next)
    setValue(next ?? '')
    toast.success(next ? t('settings.periodLock.saved') : t('settings.periodLock.cleared'))
  }

  const fmt = (d: string) => d.split('-').reverse().join('.')

  return (
    <SettingRow title={t('settings.periodLock.title')} description={t('settings.periodLock.description')}>
      <div className={cn('rounded-lg px-3 py-2 text-[13px]',
        current ? 'bg-amber-50 text-amber-800 dark:bg-amber-500/10 dark:text-amber-300' : 'bg-gray-50 text-gray-600 dark:bg-gray-800 dark:text-gray-400')}>
        {current ? <Lock className="mr-1.5 inline h-3.5 w-3.5" /> : <LockOpen className="mr-1.5 inline h-3.5 w-3.5" />}
        {!loaded ? '…' : current ? `${t('settings.periodLock.lockedUntil')}: ${fmt(current)}` : t('settings.periodLock.open')}
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-[1fr_auto_auto] gap-2 items-end">
        <div>
          <label htmlFor="period-lock-date" className="block text-[13px] font-medium text-gray-700 dark:text-gray-300 mb-1.5">{t('settings.periodLock.dateLabel')}</label>
          <DateInput id="period-lock-date" className={inputCls} value={value} max={today || undefined} onChange={e => setValue(e.target.value)} />
        </div>
        <button type="button" disabled={saving || !value || value === current} onClick={() => save(value)}
          className="rounded-lg bg-slate-900 hover:bg-slate-800 text-white px-4 py-2 text-sm font-medium disabled:opacity-50 transition-colors">
          {t('settings.periodLock.lock')}
        </button>
        <button type="button" disabled={saving || !current} onClick={() => save(null)}
          className="rounded-lg border border-gray-200 dark:border-gray-700 px-4 py-2 text-sm font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800 disabled:opacity-50 transition-colors">
          {t('settings.periodLock.unlock')}
        </button>
      </div>
      <p className="text-[12px] text-gray-400 dark:text-gray-500">{t('settings.periodLock.hint')}</p>
    </SettingRow>
  )
}
