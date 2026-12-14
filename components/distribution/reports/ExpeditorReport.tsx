'use client'

// Hisobotlar -> Ekspeditorlar: per expeditor, sale orders of the period (by
// ship date) still shipped / delivered / returned, and the approved payments
// they collected.

import { useEffect, useMemo, useState } from 'react'
import { Truck } from 'lucide-react'
import { toast } from '@/lib/toast'
import { createClient } from '@/lib/supabase/client'
import { useDict, useDistError } from '@/lib/dist/i18n'
import { fmtMoney } from '@/lib/distribution'
import { DataTable, type DataTableColumn } from '@/components/ui/data-table'
import { exportXlsx, staffName, useDistRefs } from '@/components/distribution/kit'
import { ExcelButton, fetchPaged, n } from '@/components/distribution/finance/common'

const D = {
  uz: {
    expeditor: 'Ekspeditor', shipped: "Yo'lda", delivered: 'Yetkazilgan', returned: 'Qaytarilgan', count: 'soni', sum: 'summa',
    collected: "Yig'ilgan to'lov", payCount: "To'lovlar", none: '— belgilanmagan', empty: "Ma'lumot yo'q", sheet: 'Ekspeditorlar',
    hint: "Sotuv buyurtmalari jo'natish sanasi bo'yicha; yig'ilgan to'lov = davrdagi tasdiqlangan to'lovlar (yig'uvchi = ekspeditor).",
  },
  ru: {
    expeditor: 'Экспедитор', shipped: 'В пути', delivered: 'Доставлено', returned: 'Возврат', count: 'кол-во', sum: 'сумма',
    collected: 'Собрано оплат', payCount: 'Оплаты', none: '— не указан', empty: 'Нет данных', sheet: 'Экспедиторы',
    hint: 'Заказы продажи по дате отгрузки; собрано = подтверждённые оплаты периода (сборщик = экспедитор).',
  },
  en: {
    expeditor: 'Expeditor', shipped: 'On the way', delivered: 'Delivered', returned: 'Returned', count: 'count', sum: 'amount',
    collected: 'Collected', payCount: 'Payments', none: '— not set', empty: 'No data', sheet: 'Expeditors',
    hint: 'Sale orders by ship date; collected = approved payments of the period (collector = expeditor).',
  },
} as const

interface Agg { id: string; shippedN: number; shippedSum: number; deliveredN: number; deliveredSum: number; returnedN: number; returnedSum: number; payN: number; paySum: number }

export function ExpeditorReport({ from, to }: { from: string; to: string }) {
  const d = useDict(D)
  const err = useDistError()
  const { refs } = useDistRefs(['staff'])
  const [orders, setOrders] = useState<{ expeditor_id: string | null; status: string; total: number }[]>([])
  const [pays, setPays] = useState<{ collector_id: string | null; amount: number }[]>([])
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    let alive = true
    setLoading(true)
    const s = createClient()
    Promise.all([
      fetchPaged<{ expeditor_id: string | null; status: string; total: number }>(s, 'dist_orders', 'expeditor_id, status, total',
        q => q.eq('order_type', 'sale').in('status', ['shipped', 'delivered', 'returned']).gte('ship_date', from).lte('ship_date', to).order('id')),
      fetchPaged<{ collector_id: string | null; amount: number }>(s, 'dist_payments', 'collector_id, amount',
        q => q.eq('status', 'approved').not('collector_id', 'is', null).gte('pay_date', from).lte('pay_date', to).order('id')),
    ]).then(([o, p]) => { if (alive) { setOrders(o); setPays(p) } })
      .catch(e => toast.error(err(e)))
      .finally(() => { if (alive) setLoading(false) })
    return () => { alive = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [from, to])

  const expIds = useMemo(() => new Set(refs.staff.filter(s => s.isExpeditor).map(s => s.userId)), [refs.staff])
  const data: Agg[] = useMemo(() => {
    const m = new Map<string, Agg>()
    const get = (id: string) => { if (!m.has(id)) m.set(id, { id, shippedN: 0, shippedSum: 0, deliveredN: 0, deliveredSum: 0, returnedN: 0, returnedSum: 0, payN: 0, paySum: 0 }); return m.get(id)! }
    for (const o of orders) {
      const a = get(o.expeditor_id ?? '')
      if (o.status === 'shipped') { a.shippedN++; a.shippedSum += n(o.total) } else if (o.status === 'delivered') { a.deliveredN++; a.deliveredSum += n(o.total) } else { a.returnedN++; a.returnedSum += n(o.total) }
    }
    for (const p of pays) if (p.collector_id && expIds.has(p.collector_id)) { const a = get(p.collector_id); a.payN++; a.paySum += n(p.amount) }
    return [...m.values()].sort((x, y) => (y.deliveredSum + y.shippedSum) - (x.deliveredSum + x.shippedSum))
  }, [orders, pays, expIds])

  const nameOf = (id: string) => (id ? staffName(refs.staff, id) : d.none)
  const sumN = (get: (r: Agg) => number) => (list: Agg[]) => list.reduce((s, r) => s + get(r), 0)
  const sumM = (get: (r: Agg) => number) => (list: Agg[]) => fmtMoney(list.reduce((s, r) => s + get(r), 0))
  const columns: DataTableColumn<Agg>[] = [
    { id: 'exp', label: d.expeditor, render: r => nameOf(r.id), sortValue: r => nameOf(r.id), hideable: false, className: 'font-medium text-gray-900 dark:text-gray-100' },
    { id: 'sn', label: `${d.shipped} (${d.count})`, align: 'right', render: r => r.shippedN, sortValue: r => r.shippedN, className: 'tabular-nums', sum: sumN(r => r.shippedN) },
    { id: 'ss', label: `${d.shipped} (${d.sum})`, align: 'right', render: r => fmtMoney(r.shippedSum), sortValue: r => r.shippedSum, className: 'tabular-nums', sum: sumM(r => r.shippedSum) },
    { id: 'dn', label: `${d.delivered} (${d.count})`, align: 'right', render: r => r.deliveredN, sortValue: r => r.deliveredN, className: 'tabular-nums', sum: sumN(r => r.deliveredN) },
    { id: 'ds', label: `${d.delivered} (${d.sum})`, align: 'right', render: r => fmtMoney(r.deliveredSum), sortValue: r => r.deliveredSum, className: 'tabular-nums', sum: sumM(r => r.deliveredSum) },
    { id: 'rn', label: `${d.returned} (${d.count})`, align: 'right', render: r => r.returnedN, sortValue: r => r.returnedN, className: 'tabular-nums text-red-600 dark:text-red-400', sum: sumN(r => r.returnedN) },
    { id: 'rs', label: `${d.returned} (${d.sum})`, align: 'right', render: r => fmtMoney(r.returnedSum), sortValue: r => r.returnedSum, className: 'tabular-nums text-red-600 dark:text-red-400', sum: sumM(r => r.returnedSum) },
    { id: 'pn', label: d.payCount, align: 'right', render: r => r.payN, sortValue: r => r.payN, className: 'tabular-nums', sum: sumN(r => r.payN) },
    { id: 'ps', label: d.collected, align: 'right', render: r => fmtMoney(r.paySum), sortValue: r => r.paySum, className: 'tabular-nums font-medium text-emerald-700 dark:text-emerald-400', sum: sumM(r => r.paySum) },
  ]

  function excel() {
    exportXlsx(`ekspeditorlar-${from}-${to}`, [{
      name: d.sheet,
      rows: data.map(r => ({ [d.expeditor]: nameOf(r.id), [`${d.shipped} (${d.count})`]: r.shippedN, [`${d.shipped} (${d.sum})`]: r.shippedSum, [`${d.delivered} (${d.count})`]: r.deliveredN,
        [`${d.delivered} (${d.sum})`]: r.deliveredSum, [`${d.returned} (${d.count})`]: r.returnedN, [`${d.returned} (${d.sum})`]: r.returnedSum, [d.payCount]: r.payN, [d.collected]: r.paySum })),
    }])
  }

  return (
    <DataTable
      tableId="dist-rep-expeditors" rows={data} columns={columns} getRowId={r => r.id || '_'} loading={loading} totals resetKey={`${from}|${to}`}
      emptyIcon={Truck} emptyText={d.empty}
      toolbarLeft={<ExcelButton onClick={excel} disabled={!data.length} />}
      beforeTable={<p className="text-xs text-gray-500 dark:text-gray-400">{d.hint}</p>}
    />
  )
}
