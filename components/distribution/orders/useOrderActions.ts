'use client'

// Status and group actions shared by the orders list and the order card:
// one RPC per action (dist_set_status / dist_order_group), per-order failures
// collected into a readable list (wrong status, missing ship date, stock shortage...).

import { useCallback, useState } from 'react'
import { toast } from '@/lib/toast'
import { createClient } from '@/lib/supabase/client'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { useDistError } from '@/lib/dist/i18n'
import { DIST_STATUSES, STATUS_LABEL, db, type DistOrderStatus } from '@/lib/distribution'
import { shortageLines } from './data'
import { useOrdersDict } from './strings'

interface Failed { id: string; number: number; error: string; details?: string | null }
export type GroupAction = 'expeditor' | 'ship_date' | 'note' | 'extra_status' | 'agent' | 'warehouse'

export function useOrderActions(onChanged: () => void) {
  const { t } = useLanguage()
  const d = useOrdersDict()
  const err = useDistError()
  const [busy, setBusy] = useState(false)
  const [errors, setErrors] = useState<{ title: string; items: string[] }>({ title: '', items: [] })

  const failText = useCallback((fl: Failed) => {
    const base = err({ message: fl.error, details: fl.error === 'insufficient_stock' ? null : fl.details })
    if (fl.error === 'wrong_status' && DIST_STATUSES.includes(fl.details as DistOrderStatus)) return `${base} (${t(STATUS_LABEL[fl.details as DistOrderStatus])})`
    if (fl.error === 'insufficient_stock') return [base, ...shortageLines(fl.details, t('dist.sd.msg.short'))].join('; ')
    return base
  }, [err, t])

  const runStatus = useCallback(async (ids: string[], status: DistOrderStatus, data: object = {}) => {
    setBusy(true)
    const { data: res, error } = await db(createClient()).rpc('dist_set_status', { p_ids: ids, p_status: status, p_data: data })
    setBusy(false)
    if (error) { toast.error(err(error)); return }
    const r = (res ?? {}) as { done: number; failed: Failed[] }
    const failed = r.failed ?? []
    if (failed.length === 0) toast.success(t('dist.sd.msg.statusSet'))
    else if (ids.length === 1) {
      const lines = failed[0].error === 'insufficient_stock' ? shortageLines(failed[0].details, t('dist.sd.msg.short')) : []
      if (lines.length > 0) setErrors({ title: err('insufficient_stock'), items: lines })
      else toast.error(failText(failed[0]))
    } else setErrors({ title: t('dist.sd.dlg.errorsTitle'), items: failed.map(fl => `№${fl.number}: ${failText(fl)}`) })
    if ((r.done ?? 0) > 0) onChanged()
  }, [err, failText, onChanged, t])

  const runGroup = useCallback(async (ids: string[], action: GroupAction, data: object, okMsg: string) => {
    setBusy(true)
    const { data: res, error } = await db(createClient()).rpc('dist_order_group', { p_ids: ids, p_action: action, p_data: data })
    setBusy(false)
    if (error) { toast.error(err(error)); return }
    const r = (res ?? {}) as { done: number; skipped: number }
    if ((r.skipped ?? 0) > 0) toast.error(d.skipped.replace('{n}', String(r.skipped)))
    if ((r.done ?? 0) > 0) { toast.success(okMsg); onChanged() }
  }, [d, err, onChanged])

  const clearErrors = useCallback(() => setErrors({ title: '', items: [] }), [])

  return { busy, errors, clearErrors, runStatus, runGroup }
}
