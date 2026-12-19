'use client'

// Seller commission: sales, returns and the commission of every seller for a
// period (seller_commission_report: owner / admin see all, a manager sees own
// sellers, a seller sees themselves).

import { useEffect, useState } from 'react'
import { Loader2 } from 'lucide-react'
import { createClient } from '@/lib/supabase/client'
import { toast } from '@/lib/toast'
import { localYmd } from '@/lib/utils/date'
import { useActiveBranchId } from '@/lib/session/useBranch'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { useCurrency } from '@/lib/currency/CurrencyContext'
import { cn } from '@/lib/utils'

interface Row {
  seller_id: string
  seller_name: string
  manager_name: string | null
  percent: number | null
  sales_count: number
  gross: number
  returned: number
  net: number
  commission: number
}

const dateCls = 'h-9 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 text-sm text-gray-900 dark:text-gray-100 outline-none focus:border-gray-400 dark:focus:border-gray-500'
const th = 'px-4 py-3 text-sm font-medium text-gray-500 dark:text-gray-400 whitespace-nowrap'
const td = 'px-4 py-3 text-sm tabular-nums whitespace-nowrap'

export default function SellerCommissionPage() {
  const { t } = useLanguage()
  const { formatPrice } = useCurrency()
  const branchId = useActiveBranchId()
  const [from, setFrom] = useState(localYmd())
  const [to, setTo] = useState(localYmd())
  const [rows, setRows] = useState<Row[]>([])
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    let alive = true
    setLoading(true)
    createClient().rpc('seller_commission_report', { p_from: from, p_to: to, p_branch_id: branchId ?? undefined })
      .then(({ data, error }) => {
        if (!alive) return
        if (error) toast.error(t('common.error'))
        setRows(((data ?? []) as unknown as Row[]).map(r => ({ ...r, sales_count: Number(r.sales_count), gross: Number(r.gross), returned: Number(r.returned), net: Number(r.net), commission: Number(r.commission) })))
        setLoading(false)
      })
    return () => { alive = false }
  }, [from, to, branchId, t])

  const total = rows.reduce((s, r) => ({ count: s.count + r.sales_count, gross: s.gross + r.gross, returned: s.returned + r.returned, net: s.net + r.net, commission: s.commission + r.commission }),
    { count: 0, gross: 0, returned: 0, net: 0, commission: 0 })

  return (
    <div className="space-y-4">
      <h1 className="sr-only">{t('sellers.reportTitle')}</h1>
      <div className="flex flex-wrap items-center gap-2">
        <input type="date" value={from} max={to} onChange={e => e.target.value && setFrom(e.target.value)} className={dateCls} />
        <span className="text-sm text-gray-400">—</span>
        <input type="date" value={to} min={from} onChange={e => e.target.value && setTo(e.target.value)} className={dateCls} />
      </div>

      <div className="rounded-xl bg-white dark:bg-gray-900 border border-gray-100 dark:border-gray-800 shadow-sm overflow-hidden">
        {loading ? (
          <div className="flex items-center justify-center gap-2 px-4 py-16 text-sm text-gray-400 dark:text-gray-500">
            <Loader2 className="h-4 w-4 animate-spin" />{t('common.loading')}
          </div>
        ) : rows.length === 0 ? (
          <p className="px-4 py-16 text-center text-sm text-gray-400 dark:text-gray-500">{t('sellers.empty')}</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full">
              <thead>
                <tr className="border-b border-gray-100 dark:border-gray-800">
                  <th className={cn(th, 'text-left')}>{t('sellers.seller')}</th>
                  <th className={cn(th, 'text-left')}>{t('sellers.manager')}</th>
                  <th className={cn(th, 'text-right')}>{t('sellers.salesCount')}</th>
                  <th className={cn(th, 'text-right')}>{t('sellers.gross')}</th>
                  <th className={cn(th, 'text-right')}>{t('sellers.returned')}</th>
                  <th className={cn(th, 'text-right')}>{t('sellers.net')}</th>
                  <th className={cn(th, 'text-right')}>%</th>
                  <th className={cn(th, 'text-right')}>{t('sellers.commission')}</th>
                </tr>
              </thead>
              <tbody>
                {rows.map(r => (
                  <tr key={r.seller_id} className="border-b border-gray-50 dark:border-gray-800">
                    <td className={cn(td, 'font-medium text-gray-900 dark:text-gray-100')}>{r.seller_name}</td>
                    <td className={cn(td, 'text-gray-500 dark:text-gray-400')}>{r.manager_name ?? '—'}</td>
                    <td className={cn(td, 'text-right text-gray-500 dark:text-gray-400')}>{r.sales_count}</td>
                    <td className={cn(td, 'text-right text-gray-900 dark:text-gray-100')}>{formatPrice(r.gross)}</td>
                    <td className={cn(td, 'text-right text-gray-500 dark:text-gray-400')}>{r.returned ? formatPrice(r.returned) : '—'}</td>
                    <td className={cn(td, 'text-right text-gray-900 dark:text-gray-100')}>{formatPrice(r.net)}</td>
                    <td className={cn(td, 'text-right text-gray-500 dark:text-gray-400')}>{r.percent != null ? `${Number(r.percent)}%` : '—'}</td>
                    <td className={cn(td, 'text-right font-semibold text-gray-900 dark:text-gray-100')}>{formatPrice(r.commission)}</td>
                  </tr>
                ))}
                <tr className="font-semibold">
                  <td className={cn(td, 'text-gray-900 dark:text-gray-100')} colSpan={2}>{t('sellers.total')}</td>
                  <td className={cn(td, 'text-right text-gray-900 dark:text-gray-100')}>{total.count}</td>
                  <td className={cn(td, 'text-right text-gray-900 dark:text-gray-100')}>{formatPrice(total.gross)}</td>
                  <td className={cn(td, 'text-right text-gray-900 dark:text-gray-100')}>{total.returned ? formatPrice(total.returned) : '—'}</td>
                  <td className={cn(td, 'text-right text-gray-900 dark:text-gray-100')}>{formatPrice(total.net)}</td>
                  <td />
                  <td className={cn(td, 'text-right text-gray-900 dark:text-gray-100')}>{formatPrice(total.commission)}</td>
                </tr>
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  )
}
