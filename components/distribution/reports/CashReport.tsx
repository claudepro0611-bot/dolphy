'use client'

// Hisobotlar -> Kassa: dist_cash_report per cashbox + the period's moves by kind.

import { useEffect, useMemo, useState } from 'react'
import { toast } from '@/lib/toast'
import { createClient } from '@/lib/supabase/client'
import { useDict, useDistError } from '@/lib/dist/i18n'
import { db, fmtMoney } from '@/lib/distribution'
import { cardCls, exportXlsx, nameMap, tdCls, thCls, useDistRefs } from '@/components/distribution/kit'
import { CASH_KINDS, ExcelButton, fetchPaged, n, useFin, type CashKind } from '@/components/distribution/finance/common'

const D = {
  uz: { cashbox: 'Kassa', opening: 'Boshida', in: 'Kirim', out: 'Chiqim', closing: 'Oxirida', total: 'Jami', kind: 'Turi', count: 'Soni', net: 'Sof', byKind: 'Turlar bo\'yicha', boxes: 'Kassalar', sheetBox: 'Kassalar', sheetKind: 'Turlar' },
  ru: { cashbox: 'Касса', opening: 'На начало', in: 'Приход', out: 'Расход', closing: 'На конец', total: 'Итого', kind: 'Тип', count: 'Кол-во', net: 'Сальдо', byKind: 'По типам', boxes: 'Кассы', sheetBox: 'Кассы', sheetKind: 'Типы' },
  en: { cashbox: 'Cashbox', opening: 'Opening', in: 'In', out: 'Out', closing: 'Closing', total: 'Total', kind: 'Type', count: 'Count', net: 'Net', byKind: 'By type', boxes: 'Cashboxes', sheetBox: 'Cashboxes', sheetKind: 'Types' },
} as const

export function CashReport({ from, to }: { from: string; to: string }) {
  const d = useDict(D)
  const f = useFin()
  const err = useDistError()
  const { refs } = useDistRefs(['cashboxes'])
  const [rep, setRep] = useState<{ id: string; opening: number; income: number; expense: number; closing: number }[]>([])
  const [moves, setMoves] = useState<{ kind: CashKind; amount: number }[]>([])

  useEffect(() => {
    let alive = true
    const s = createClient()
    Promise.all([
      db(s).rpc('dist_cash_report', { p_from: from, p_to: to }),
      fetchPaged<{ kind: CashKind; amount: number }>(s, 'dist_cash_moves', 'kind, amount', q => q.eq('is_cancelled', false).gte('move_date', from).lte('move_date', to).order('id')),
    ]).then(([r, m]) => {
      if (!alive) return
      if (r.error) { toast.error(err(r.error)); return }
      setRep(((r.data ?? []) as { cashbox_id: string; opening: number; income: number; expense: number; closing: number }[])
        .map(x => ({ id: x.cashbox_id, opening: n(x.opening), income: n(x.income), expense: n(x.expense), closing: n(x.closing) })))
      setMoves(m.map(x => ({ kind: x.kind, amount: n(x.amount) })))
    }).catch(e => toast.error(err(e)))
    return () => { alive = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [from, to])

  const boxName = useMemo(() => nameMap(refs.cashboxes), [refs.cashboxes])
  const kinds = useMemo(() => CASH_KINDS.map(k => {
    const list = moves.filter(m => m.kind === k)
    return { kind: k, count: list.length, in: list.filter(m => m.amount > 0).reduce((s, m) => s + m.amount, 0), out: -list.filter(m => m.amount < 0).reduce((s, m) => s + m.amount, 0) }
  }).filter(k => k.count > 0), [moves])
  const tot = rep.reduce((a, r) => ({ opening: a.opening + r.opening, income: a.income + r.income, expense: a.expense + r.expense, closing: a.closing + r.closing }), { opening: 0, income: 0, expense: 0, closing: 0 })

  function excel() {
    exportXlsx(`kassa-hisobot-${from}-${to}`, [
      { name: d.sheetBox, rows: rep.map(r => ({ [d.cashbox]: boxName.get(r.id) ?? '', [d.opening]: r.opening, [d.in]: r.income, [d.out]: r.expense, [d.closing]: r.closing })) },
      { name: d.sheetKind, rows: kinds.map(k => ({ [d.kind]: f[k.kind], [d.count]: k.count, [d.in]: k.in, [d.out]: k.out, [d.net]: k.in - k.out })) },
    ])
  }

  const r = 'text-right tabular-nums'
  return (
    <div className="space-y-4">
      <div className="flex justify-end"><ExcelButton onClick={excel} disabled={!rep.length} /></div>
      <div className={`${cardCls} overflow-x-auto`}>
        <div className="px-4 pt-3 text-sm font-semibold text-gray-900 dark:text-gray-100">{d.boxes}</div>
        <table className="w-full min-w-[560px]">
          <thead><tr><th className={thCls}>{d.cashbox}</th><th className={`${thCls} text-right`}>{d.opening}</th><th className={`${thCls} text-right`}>{d.in}</th><th className={`${thCls} text-right`}>{d.out}</th><th className={`${thCls} text-right`}>{d.closing}</th></tr></thead>
          <tbody>
            {rep.map(x => (
              <tr key={x.id}>
                <td className={tdCls}>{boxName.get(x.id) ?? '—'}</td>
                <td className={`${tdCls} ${r}`}>{fmtMoney(x.opening)}</td>
                <td className={`${tdCls} ${r} text-emerald-600 dark:text-emerald-400`}>{fmtMoney(x.income)}</td>
                <td className={`${tdCls} ${r} text-red-600 dark:text-red-400`}>{fmtMoney(x.expense)}</td>
                <td className={`${tdCls} ${r} font-medium`}>{fmtMoney(x.closing)}</td>
              </tr>
            ))}
            <tr className="bg-gray-50 dark:bg-gray-800/50 font-semibold">
              <td className={tdCls}>{d.total}</td><td className={`${tdCls} ${r}`}>{fmtMoney(tot.opening)}</td><td className={`${tdCls} ${r}`}>{fmtMoney(tot.income)}</td>
              <td className={`${tdCls} ${r}`}>{fmtMoney(tot.expense)}</td><td className={`${tdCls} ${r}`}>{fmtMoney(tot.closing)}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <div className={`${cardCls} overflow-x-auto`}>
        <div className="px-4 pt-3 text-sm font-semibold text-gray-900 dark:text-gray-100">{d.byKind}</div>
        <table className="w-full min-w-[560px]">
          <thead><tr><th className={thCls}>{d.kind}</th><th className={`${thCls} text-right`}>{d.count}</th><th className={`${thCls} text-right`}>{d.in}</th><th className={`${thCls} text-right`}>{d.out}</th><th className={`${thCls} text-right`}>{d.net}</th></tr></thead>
          <tbody>
            {kinds.map(k => (
              <tr key={k.kind}>
                <td className={tdCls}>{f[k.kind]}</td><td className={`${tdCls} ${r}`}>{k.count}</td>
                <td className={`${tdCls} ${r} text-emerald-600 dark:text-emerald-400`}>{k.in ? fmtMoney(k.in) : '—'}</td>
                <td className={`${tdCls} ${r} text-red-600 dark:text-red-400`}>{k.out ? fmtMoney(k.out) : '—'}</td>
                <td className={`${tdCls} ${r} font-medium`}>{fmtMoney(k.in - k.out)}</td>
              </tr>
            ))}
            {kinds.length === 0 && <tr><td colSpan={5} className={`${tdCls} text-center text-gray-400`}>—</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  )
}
