'use client'

// Module "Sotuvda yetkazuvchi": per sold line, whose goods they are and what we
// owe per unit. The server adds qty x price to that supplier's debt.

import { useEffect, useState } from 'react'
import { cn } from '@/lib/utils'
import { createClient } from '@/lib/supabase/client'
import { untypedRpc } from '@/lib/approvals'
import { useFeatures } from '@/lib/features'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { SearchSelect } from '@/components/ui/SearchSelect'
import { NumberInput } from '@/components/ui/NumberInput'

export interface LineSupplier { id: string; price: string }
export type LineSuppliers = Record<string, LineSupplier>

const DICT = {
  uz: { column: 'Yetkazuvchi', title: 'Yetkazuvchi tanlang', addFirst: "Mahsulot qo'shing, har bir mahsulot uchun yetkazuvchini shu yerda tanlaysiz.", hint: "Tanlansa, olish narxi shu yetkazuvchining qarziga yoziladi. Tanlamasangiz, tovar o'zimizniki.", none: "Yetkazuvchi tanlanmagan (o'z tovarimiz)", price: 'Olish narxi', missing: 'Yetkazuvchi tanlangan mahsulotga olish narxini yozing' },
  ru: { column: 'Поставщик', title: 'Выберите поставщика', addFirst: 'Добавьте товар, и здесь выберете поставщика для каждого товара.', hint: 'Если выбран, закупочная цена записывается в долг этому поставщику. Если нет, товар свой.', none: 'Поставщик не выбран (свой товар)', price: 'Цена закупки', missing: 'Укажите цену закупки для товара с поставщиком' },
  en: { column: 'Supplier', title: 'Choose a supplier', addFirst: 'Add a product and pick its supplier here, one per product.', hint: 'If chosen, the purchase price is added to that supplier\'s debt. If not, the goods are ours.', none: 'No supplier (own stock)', price: 'Purchase price', missing: 'Enter the purchase price for lines with a supplier' },
}

export function useSupplierText() {
  const { language } = useLanguage()
  return DICT[language] ?? DICT.uz
}

/** Empty while the module is off. */
export function useSaleSuppliers(): { id: string; name: string }[] {
  const { features } = useFeatures()
  const on = !!features.sale_supplier
  const [list, setList] = useState<{ id: string; name: string }[]>([])
  useEffect(() => {
    if (!on) return
    let alive = true
    void (async () => {
      const { data } = await untypedRpc(createClient(), 'sale_suppliers', {})
      if (alive) setList((data ?? []) as { id: string; name: string }[])
    })()
    return () => { alive = false }
  }, [on])
  return on ? list : []
}

export const supplierFields = (s: LineSupplier | undefined) => (s?.id ? { supplier_id: s.id, supplier_price: Number(s.price) || 0 } : {})

export const supplierMissing = (value: LineSuppliers, keys: string[]) => keys.some(k => value[k]?.id && !(Number(value[k].price) > 0))

export function SupplierLines({ suppliers, lines, value, onChange }: {
  suppliers: { id: string; name: string }[]
  lines: { key: string; label: string }[]
  value: LineSuppliers
  onChange: (next: LineSuppliers) => void
}) {
  const tx = useSupplierText()
  if (suppliers.length === 0) return null
  if (lines.length === 0) {
    return (
      <div>
        <p className="text-[13px] font-medium text-gray-700 dark:text-gray-300">{tx.title}</p>
        <p className="text-[11.5px] text-gray-400 dark:text-gray-500">{tx.addFirst}</p>
      </div>
    )
  }
  const options = [{ value: '', label: tx.none }, ...suppliers.map(s => ({ value: s.id, label: s.name }))]
  const set = (key: string, patch: Partial<LineSupplier>) => onChange({ ...value, [key]: { ...(value[key] ?? { id: '', price: '' }), ...patch } })
  return (
    <div className="space-y-2">
      <div>
        <p className="text-[13px] font-medium text-gray-700 dark:text-gray-300">{tx.title}</p>
        <p className="text-[11.5px] text-gray-400 dark:text-gray-500">{tx.hint}</p>
      </div>
      {lines.map(l => {
        const cur = value[l.key]
        return (
          <div key={l.key} className={cn('rounded-lg border p-2', cur?.id ? 'border-gray-300 bg-gray-50 dark:border-gray-600 dark:bg-gray-800/60' : 'border-gray-100 dark:border-gray-800')}>
            <p className="mb-1 truncate text-xs text-gray-500 dark:text-gray-400">{l.label}</p>
            <div className="flex gap-2">
              <div className="min-w-0 flex-1">
                <SearchSelect options={options} value={cur?.id ?? ''} onChange={id => set(l.key, { id })} placeholder={tx.none} />
              </div>
              {cur?.id && (
                <NumberInput value={cur.price} onChange={e => set(l.key, { price: e.target.value })} placeholder={tx.price} aria-label={tx.price}
                  className="w-28 shrink-0 rounded-lg border border-gray-200 bg-white px-2 py-1.5 text-right text-sm tabular-nums outline-none focus:border-gray-400 dark:border-gray-700 dark:bg-gray-900" />
              )}
            </div>
          </div>
        )
      })}
      {supplierMissing(value, lines.map(l => l.key)) && <p className="text-xs text-red-600 dark:text-red-400">{tx.missing}</p>}
    </div>
  )
}

/** One line's supplier inside a table row: compact picker, and the price owed per unit once one is chosen. */
export function SupplierCell({ suppliers, value, onChange }: {
  suppliers: { id: string; name: string }[]
  value: LineSupplier | undefined
  onChange: (next: LineSupplier) => void
}) {
  const tx = useSupplierText()
  if (suppliers.length === 0) return null
  const options = [{ value: '', label: tx.none }, ...suppliers.map(s => ({ value: s.id, label: s.name }))]
  const cur = value ?? { id: '', price: '' }
  const missing = !!cur.id && !(Number(cur.price) > 0)
  return (
    <div className="flex items-center gap-1.5">
      <div className="min-w-[150px] flex-1">
        <SearchSelect options={options} value={cur.id} onChange={id => onChange({ ...cur, id })} placeholder={tx.none} />
      </div>
      {cur.id && (
        <NumberInput value={cur.price} onChange={e => onChange({ ...cur, price: e.target.value })} placeholder={tx.price} aria-label={tx.price}
          className={cn('h-9 w-24 shrink-0 rounded-lg border bg-white px-2 text-right text-sm tabular-nums outline-none focus:border-gray-400 dark:bg-gray-900',
            missing ? 'border-red-300 dark:border-red-500/50' : 'border-gray-200 dark:border-gray-700')} />
      )}
    </div>
  )
}
