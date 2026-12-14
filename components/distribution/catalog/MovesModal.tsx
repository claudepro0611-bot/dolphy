'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { createClient } from '@/lib/supabase/client'
import { toast } from '@/lib/toast'
import { useDict, useDistError } from '@/lib/dist/i18n'
import { fmtMoney, fmtQty, type DistProduct } from '@/lib/distribution'
import { Modal, btnOutline, cardCls, tdCls, thCls } from '@/components/distribution/kit'
import { cn } from '@/lib/utils'
import { loadMoves, type StockMove } from './data'
import { useCatalogLabels } from './shared'

const D = {
  uz: {
    title: 'Harakatlar', date: 'Sana', warehouse: 'Ombor', kind: 'Turi', doc: 'Hujjat', qty: 'Miqdor', cost: 'Tannarx', sum: 'Summa',
    balance: 'Qoldiq', opening: "Davr boshiga qoldiq", closing: 'Davr oxiriga qoldiq', empty: "Bu davrda harakat yo'q", close: 'Yopish',
  },
  ru: {
    title: 'Движения', date: 'Дата', warehouse: 'Склад', kind: 'Вид', doc: 'Документ', qty: 'Кол-во', cost: 'Себестоимость', sum: 'Сумма',
    balance: 'Остаток', opening: 'Остаток на начало', closing: 'Остаток на конец', empty: 'Нет движений за период', close: 'Закрыть',
  },
  en: {
    title: 'Movements', date: 'Date', warehouse: 'Warehouse', kind: 'Kind', doc: 'Document', qty: 'Qty', cost: 'Cost', sum: 'Amount',
    balance: 'Balance', opening: 'Opening balance', closing: 'Closing balance', empty: 'No movements in this period', close: 'Close',
  },
} as const

export function MovesModal({ open, product, warehouseId, warehouseName, from, to, opening, onClose }: {
  open: boolean; product: DistProduct; warehouseId: string | null; warehouseName: (id: string) => string
  from: string; to: string; opening: number; onClose: () => void
}) {
  const d = useDict(D)
  const { moveKind, docType, unit } = useCatalogLabels()
  const errText = useDistError()
  const [moves, setMoves] = useState<StockMove[] | null>(null)

  useEffect(() => {
    let alive = true
    loadMoves(createClient(), product.id, from, to, warehouseId)
      .then(m => { if (alive) setMoves(m) })
      .catch(e => { toast.error(errText(e as { message?: string })); if (alive) setMoves([]) })
    return () => { alive = false }
  }, [product.id, from, to, warehouseId, errText])

  let running = opening
  return (
    <Modal open={open} onClose={onClose} size="xl" title={<>{d.title}: {product.name} <span className="font-normal text-gray-400">({unit(product.unit)})</span></>}
      footer={<button type="button" className={btnOutline} onClick={onClose}>{d.close}</button>}>
      <p className="mb-2 text-sm text-gray-500 dark:text-gray-400">{from} — {to}{warehouseId ? ` · ${warehouseName(warehouseId)}` : ''}</p>
      <div className={cn(cardCls, 'overflow-x-auto')}>
        <table className="w-full min-w-[720px]">
          <thead>
            <tr>
              <th className={thCls}>{d.date}</th>
              {!warehouseId && <th className={thCls}>{d.warehouse}</th>}
              <th className={thCls}>{d.kind}</th>
              <th className={thCls}>{d.doc}</th>
              <th className={cn(thCls, 'text-right')}>{d.qty}</th>
              <th className={cn(thCls, 'text-right')}>{d.cost}</th>
              <th className={cn(thCls, 'text-right')}>{d.sum}</th>
              <th className={cn(thCls, 'text-right')}>{d.balance}</th>
            </tr>
          </thead>
          <tbody>
            <tr className="bg-gray-50/60 dark:bg-gray-800/30">
              <td className={cn(tdCls, 'font-medium')} colSpan={warehouseId ? 6 : 7}>{d.opening}</td>
              <td className={cn(tdCls, 'text-right font-medium tabular-nums')}>{fmtQty(opening)}</td>
            </tr>
            {moves === null && <tr><td colSpan={8} className={cn(tdCls, 'py-6 text-center text-gray-400')}>…</td></tr>}
            {moves?.length === 0 && <tr><td colSpan={8} className={cn(tdCls, 'py-6 text-center text-gray-400')}>{d.empty}</td></tr>}
            {moves?.map(m => {
              running += m.qty
              const docLabel = m.docType === 'doc' && m.docId
                ? <Link href={`/distributsiya/hujjatlar/${m.docId}`} className="text-gray-600 underline-offset-2 hover:text-gray-900 hover:underline dark:text-gray-400 dark:hover:text-gray-100">{docType(m.docType)} № {m.docNumber ?? ''}</Link>
                : <span>{docType(m.docType)}{m.docNumber ? ` № ${m.docNumber}` : ''}</span>
              return (
                <tr key={m.id}>
                  <td className={cn(tdCls, 'whitespace-nowrap')}>{m.moveDate}</td>
                  {!warehouseId && <td className={tdCls}>{warehouseName(m.warehouseId)}</td>}
                  <td className={tdCls}>{moveKind(m.kind)}</td>
                  <td className={tdCls}>{docLabel}</td>
                  <td className={cn(tdCls, 'text-right tabular-nums font-medium', m.qty > 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-red-600 dark:text-red-400')}>
                    {m.qty > 0 ? '+' : ''}{fmtQty(m.qty)}
                  </td>
                  <td className={cn(tdCls, 'text-right tabular-nums')}>{fmtMoney(m.cost)}</td>
                  <td className={cn(tdCls, 'text-right tabular-nums')}>{fmtMoney(m.qty * m.cost)}</td>
                  <td className={cn(tdCls, 'text-right tabular-nums')}>{fmtQty(running)}</td>
                </tr>
              )
            })}
            {moves && moves.length > 0 && (
              <tr className="bg-gray-50/60 dark:bg-gray-800/30">
                <td className={cn(tdCls, 'font-medium')} colSpan={warehouseId ? 6 : 7}>{d.closing}</td>
                <td className={cn(tdCls, 'text-right font-medium tabular-nums')}>{fmtQty(running)}</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </Modal>
  )
}
