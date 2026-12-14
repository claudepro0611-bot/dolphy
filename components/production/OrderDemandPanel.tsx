'use client'

// "Buyurtmalar bo'yicha talab" on the production task page (/zavod-reja):
// prod_order_demand (migration 20261110000021) for a delivery date range:
// per item the remaining qty of confirmed / partial orders in the range, the
// overdue remainder (delivery before the range), free stock (free lots, not
// expired) and the shortage. "Topshiriqqa qo'shish" hands the shortage lines
// to the page, which adds them to the plan (saved with prod_save_plan).
// Shows the "available after update" note while the RPC is missing.

import { useEffect, useState } from 'react'
import { ClipboardList, Plus } from 'lucide-react'
import { createClient } from '@/lib/supabase/client'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { prodCardCls, prodFieldCls, tdCls, thCls, thRightCls, trCls } from '@/components/production/ProdKit'
import { NotAvailableNote } from '@/components/production/InventoryKit'
import { useOrderErrorText } from '@/components/production/OrdersKit'
import { addDaysYmd } from '@/lib/production-controls'
import { formatQty, unitKey } from '@/lib/production'
import { fetchOrderDemand, type DemandRow } from '@/lib/orders'
import { DateInput } from '@/components/ui/date-input'

const pill = 'inline-flex rounded-full px-2 py-0.5 text-xs font-medium whitespace-nowrap'

/** Items the production task can plan (prod_save_plan: finished / semi only). */
export const isPlannableType = (type: string) => type === 'finished' || type === 'semi'

export function OrderDemandPanel({ date, onAdd, disabled }: {
  /** Plan date: the range starts here (to = the next day) until the user changes it. */
  date: string
  onAdd: (rows: DemandRow[]) => void
  disabled?: boolean
}) {
  const { t } = useLanguage()
  const errorText = useOrderErrorText()
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [rows, setRows] = useState<DemandRow[]>([])
  const [state, setState] = useState<'loading' | 'ok' | 'missing' | 'error'>('loading')
  const [error, setError] = useState('')

  useEffect(() => {
    if (!date) return
    setFrom(date)
    setTo(addDaysYmd(date, 1))
  }, [date])

  useEffect(() => {
    if (!from || !to || to < from) return
    let alive = true
    setState('loading')
    fetchOrderDemand(createClient(), from, to).then(res => {
      if (!alive) return
      if (res.status === 'ok') { setRows(res.rows); setState('ok') }
      else if (res.status === 'missing') setState('missing')
      else { setError(errorText(res.error)); setState('error') }
    })
    return () => { alive = false }
  }, [from, to, errorText])

  const shortageRows = rows.filter(r => r.shortage > 0 && isPlannableType(r.itemType))
  const shortCount = rows.filter(r => r.shortage > 0).length
  const unit = (u: string) => t(unitKey(u))

  return (
    <section className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold text-gray-900 dark:text-gray-100">{t('prodOrders.demand.title')}</h2>
          <p className="text-[12px] text-gray-500 dark:text-gray-400">{t('prodOrders.demand.subtitle')}</p>
        </div>
        {state !== 'missing' && (
          <div className="flex flex-wrap items-center gap-2">
            <label className="flex items-center gap-1.5 text-[13px] text-gray-500 dark:text-gray-400">
              {t('prodOrders.demand.from')}
              <DateInput value={from} onChange={e => { if (e.target.value) setFrom(e.target.value) }} className={cn(prodFieldCls, 'w-40')} />
            </label>
            <label className="flex items-center gap-1.5 text-[13px] text-gray-500 dark:text-gray-400">
              {t('prodOrders.demand.to')}
              <DateInput value={to} min={from || undefined} onChange={e => { if (e.target.value) setTo(e.target.value) }} className={cn(prodFieldCls, 'w-40')} />
            </label>
            <span title={shortageRows.length === 0 ? t('prodOrders.demand.nothingToAdd') : undefined}>
              <Button variant="outline" onClick={() => onAdd(shortageRows)} disabled={disabled || state !== 'ok' || shortageRows.length === 0}>
                <Plus className="h-4 w-4" /> {t('prodOrders.demand.addToPlan')}
              </Button>
            </span>
          </div>
        )}
      </div>

      {state === 'missing' ? <NotAvailableNote /> : (
        <div className={cn(prodCardCls, 'overflow-x-auto')}>
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-gray-100 text-gray-500 dark:border-gray-800 dark:text-gray-400">
                <th className={thCls}>{t('production.common.item')}</th>
                <th className={thRightCls}>{t('prodOrders.demand.overdue')}</th>
                <th className={thRightCls}>{t('prodOrders.demand.demand')}</th>
                <th className={thRightCls}>{t('prodOrders.demand.total')}</th>
                <th className={thRightCls}>{t('prodOrders.demand.freeStock')}</th>
                <th className={thRightCls}>
                  <span className="inline-flex items-center gap-1.5">
                    {t('prodOrders.demand.shortage')}
                    {shortCount > 0 && <span className={cn(pill, 'bg-red-100 text-red-700 dark:bg-red-500/10 dark:text-red-400')}>{shortCount}</span>}
                  </span>
                </th>
              </tr>
            </thead>
            <tbody>
              {state === 'loading' ? (
                <tr><td colSpan={6} className="px-4 py-8 text-center text-gray-400">{t('prodHome.common.loading')}</td></tr>
              ) : state === 'error' ? (
                <tr><td colSpan={6} className="px-4 py-8 text-center text-red-600 dark:text-red-400">{error}</td></tr>
              ) : rows.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-4 py-8 text-center text-gray-400 dark:text-gray-500">
                    <span className="inline-flex items-center gap-2"><ClipboardList className="h-4 w-4" /> {t('prodOrders.demand.empty')}</span>
                  </td>
                </tr>
              ) : rows.map(r => {
                const short = r.shortage > 0
                return (
                  <tr key={r.itemId} className={trCls}>
                    <td className={tdCls}>
                      <span className={short ? 'font-medium text-red-600 dark:text-red-400' : 'text-gray-900 dark:text-gray-100'}>{r.itemName}</span>
                      {r.byDate.length > 0 && (
                        <p className="text-[11px] text-gray-400 dark:text-gray-500">
                          {r.byDate.map(d => `${d.deliveryDate.slice(8, 10)}.${d.deliveryDate.slice(5, 7)}: ${formatQty(d.qty)} (${d.orders})`).join(' · ')}
                        </p>
                      )}
                      {short && !isPlannableType(r.itemType) && <p className="text-[11px] text-gray-400 dark:text-gray-500">{t('prodOrders.demand.notPlannable')}</p>}
                    </td>
                    <td className={cn(tdCls, 'text-right tabular-nums whitespace-nowrap', r.overdueQty > 0 ? 'text-red-600 dark:text-red-400' : 'text-gray-400 dark:text-gray-500')}>
                      {r.overdueQty > 0 ? `${formatQty(r.overdueQty)} ${unit(r.unit)}` : '—'}
                    </td>
                    <td className={cn(tdCls, 'text-right tabular-nums whitespace-nowrap')}>{r.demandQty > 0 ? `${formatQty(r.demandQty)} ${unit(r.unit)}` : '—'}</td>
                    <td className={cn(tdCls, 'text-right tabular-nums whitespace-nowrap font-medium text-gray-900 dark:text-gray-100')}>{formatQty(r.totalQty)} {unit(r.unit)}</td>
                    <td className={cn(tdCls, 'text-right tabular-nums whitespace-nowrap text-gray-600 dark:text-gray-400')}>{formatQty(r.freeStock)} {unit(r.unit)}</td>
                    <td className={cn(tdCls, 'text-right tabular-nums whitespace-nowrap', short ? 'font-semibold text-red-600 dark:text-red-400' : 'text-gray-400 dark:text-gray-500')}>
                      {short ? `${formatQty(r.shortage)} ${unit(r.unit)}` : '—'}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  )
}
