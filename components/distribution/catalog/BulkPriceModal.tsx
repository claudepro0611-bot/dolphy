'use client'

import { useMemo, useState } from 'react'
import { createClient } from '@/lib/supabase/client'
import { toast } from '@/lib/toast'
import { useDict, useDistError } from '@/lib/dist/i18n'
import { db, fmtMoney, fmtNum, type DistPriceType, type DistProduct } from '@/lib/distribution'
import { Field, Modal, NumField, Select, btnOutline, btnPrimary, cardCls, tdCls, thCls } from '@/components/distribution/kit'
import { cn } from '@/lib/utils'
import { Check } from './shared'

const D = {
  uz: {
    title: "Narxlarni ommaviy o'zgartirish", target: "Qaysi narx turini o'zgartirish", source: 'Asos (manba narx turi)', percent: "Ustama / chegirma, %",
    percentHint: '+10 = 10% qimmat, −5 = 5% arzon', round: 'Yaxlitlash', none: "Yaxlitlamaslik", onlyMissing: "Faqat narxi yo'q mahsulotlarga",
    scope: "Ro'yxatdagi (filtrlangan) {n} ta mahsulotga qo'llanadi", product: 'Mahsulot', base: 'Asos', current: 'Hozirgi', next: 'Yangi',
    changes: "O'zgaradi", save: 'Saqlash', cancel: 'Bekor qilish', saved: 'Narxlar saqlandi', same: 'Asos va maqsad bir xil', nothing: "O'zgarish yo'q",
    more: 'va yana {n} ta',
  },
  ru: {
    title: 'Массовое изменение цен', target: 'Какой тип цены изменить', source: 'Основа (тип цены-источник)', percent: 'Наценка / скидка, %',
    percentHint: '+10 = на 10% дороже, −5 = на 5% дешевле', round: 'Округление', none: 'Без округления', onlyMissing: 'Только товарам без цены',
    scope: 'Применяется к {n} товарам из списка (с фильтром)', product: 'Товар', base: 'Основа', current: 'Текущая', next: 'Новая',
    changes: 'Изменится', save: 'Сохранить', cancel: 'Отмена', saved: 'Цены сохранены', same: 'Источник и цель совпадают', nothing: 'Нет изменений',
    more: 'и ещё {n}',
  },
  en: {
    title: 'Bulk price change', target: 'Price type to change', source: 'Base (source price type)', percent: 'Markup / discount, %',
    percentHint: '+10 = 10% more, −5 = 5% less', round: 'Rounding', none: 'No rounding', onlyMissing: 'Only products without a price',
    scope: 'Applies to {n} products in the (filtered) list', product: 'Product', base: 'Base', current: 'Current', next: 'New',
    changes: 'Will change', save: 'Save', cancel: 'Cancel', saved: 'Prices saved', same: 'Source and target are the same', nothing: 'No changes',
    more: 'and {n} more',
  },
} as const

const STEPS = [0, 1, 10, 50, 100, 500, 1000]

export function BulkPriceModal({ open, types, products, prices, onClose, onSaved }: {
  open: boolean; types: DistPriceType[]; products: DistProduct[]; prices: Map<string, Map<string, number>>; onClose: () => void; onSaved: () => void
}) {
  const d = useDict(D)
  const errText = useDistError()
  const defSale = types.find(t => t.kind === 'sale' && t.isDefault) ?? types[0]
  const [source, setSource] = useState(types.find(t => t.kind === 'purchase' && t.isDefault)?.id ?? defSale?.id ?? '')
  const [target, setTarget] = useState(types.find(t => t.id !== source && t.kind === 'sale')?.id ?? '')
  const [percent, setPercent] = useState<number | null>(10)
  const [step, setStep] = useState(100)
  const [onlyMissing, setOnlyMissing] = useState(false)
  const [busy, setBusy] = useState(false)

  const preview = useMemo(() => {
    if (!source || !target || source === target) return []
    const src = prices.get(source)
    const cur = prices.get(target)
    const out: { product: DistProduct; base: number; current: number | null; next: number }[] = []
    for (const p of products) {
      const base = src?.get(p.id)
      if (base === undefined) continue
      const current = cur?.get(p.id) ?? null
      if (onlyMissing && current !== null) continue
      let v = base * (1 + (percent ?? 0) / 100)
      v = step > 0 ? Math.round(v / step) * step : Math.round(v * 100) / 100
      if (v < 0) v = 0
      if (current !== null && Math.abs(current - v) < 0.005) continue
      out.push({ product: p, base, current, next: v })
    }
    return out
  }, [source, target, percent, step, onlyMissing, products, prices])

  async function save() {
    if (!preview.length) { toast.error(d.nothing); return }
    setBusy(true)
    const { error } = await db(createClient()).rpc('dist_set_prices', {
      p_price_type_id: target, p_rows: preview.map(r => ({ product_id: r.product.id, price: r.next })),
    })
    setBusy(false)
    if (error) { toast.error(errText(error)); return }
    toast.success(`${d.saved}: ${fmtNum(preview.length)}`)
    onSaved()
  }

  const opts = types.map(t => ({ value: t.id, label: t.name }))
  const shown = preview.slice(0, 200)

  return (
    <Modal open={open} onClose={onClose} size="lg" title={d.title}
      footer={<>
        <button type="button" className={btnOutline} onClick={onClose}>{d.cancel}</button>
        <button type="button" className={btnPrimary} disabled={busy || !preview.length} onClick={() => { void save() }}>{d.save} ({fmtNum(preview.length)})</button>
      </>}>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field label={d.target}><Select value={target} onChange={setTarget} options={opts} placeholder="—" /></Field>
        <Field label={d.source}><Select value={source} onChange={setSource} options={opts} placeholder="—" /></Field>
        <Field label={d.percent} hint={d.percentHint}><NumField value={percent} onChange={setPercent} /></Field>
        <Field label={d.round}>
          <Select value={String(step)} onChange={v => setStep(Number(v))} options={STEPS.map(s => ({ value: String(s), label: s === 0 ? d.none : fmtNum(s) }))} />
        </Field>
        <div className="sm:col-span-2"><Check checked={onlyMissing} onChange={setOnlyMissing} label={d.onlyMissing} /></div>
      </div>
      <p className="mt-3 text-xs text-gray-500 dark:text-gray-400">{d.scope.replace('{n}', fmtNum(products.length))}</p>
      {source && target && source === target && <p className="mt-2 text-sm text-red-600 dark:text-red-400">{d.same}</p>}
      <div className={cn(cardCls, 'mt-3 max-h-80 overflow-auto')}>
        <table className="w-full min-w-[520px]">
          <thead className="sticky top-0 bg-white dark:bg-gray-900">
            <tr>
              <th className={thCls}>{d.product}</th>
              <th className={cn(thCls, 'text-right')}>{d.base}</th>
              <th className={cn(thCls, 'text-right')}>{d.current}</th>
              <th className={cn(thCls, 'text-right')}>{d.next}</th>
            </tr>
          </thead>
          <tbody>
            {shown.map(r => (
              <tr key={r.product.id}>
                <td className={tdCls}>{r.product.name}</td>
                <td className={cn(tdCls, 'text-right tabular-nums')}>{fmtMoney(r.base)}</td>
                <td className={cn(tdCls, 'text-right tabular-nums text-gray-400')}>{r.current === null ? '—' : fmtMoney(r.current)}</td>
                <td className={cn(tdCls, 'text-right tabular-nums font-medium')}>{fmtMoney(r.next)}</td>
              </tr>
            ))}
            {preview.length === 0 && <tr><td colSpan={4} className={cn(tdCls, 'py-6 text-center text-gray-400')}>{d.nothing}</td></tr>}
          </tbody>
        </table>
        {preview.length > shown.length && <p className="px-3 py-2 text-xs text-gray-400">{d.more.replace('{n}', fmtNum(preview.length - shown.length))}</p>}
      </div>
    </Modal>
  )
}
