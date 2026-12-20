'use client'

// Module "Sotuvda yetkazuvchi": per sold line, whose goods they are and what we
// owe per unit. The server adds qty x price to that supplier's debt.

import { useEffect, useState } from 'react'
import { createClient } from '@/lib/supabase/client'
import { untypedRpc } from '@/lib/approvals'
import { useFeatures } from '@/lib/features'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { SearchSelect } from '@/components/ui/SearchSelect'
import { NumberInput } from '@/components/ui/NumberInput'

export interface LineSupplier { id: string; price: string }
export type LineSuppliers = Record<string, LineSupplier>

const DICT = {
  uz: { title: 'Yetkazuvchi (ixtiyoriy)', none: "O'z tovarimiz", price: 'Olish narxi', missing: 'Yetkazuvchi tanlangan mahsulotga olish narxini yozing' },
  ru: { title: 'Поставщик (необязательно)', none: 'Свой товар', price: 'Цена закупки', missing: 'Укажите цену закупки для товара с поставщиком' },
  en: { title: 'Supplier (optional)', none: 'Own stock', price: 'Purchase price', missing: 'Enter the purchase price for lines with a supplier' },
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
  if (suppliers.length === 0 || lines.length === 0) return null
  const options = [{ value: '', label: tx.none }, ...suppliers.map(s => ({ value: s.id, label: s.name }))]
  const set = (key: string, patch: Partial<LineSupplier>) => onChange({ ...value, [key]: { ...(value[key] ?? { id: '', price: '' }), ...patch } })
  return (
    <div className="space-y-2">
      <p className="text-[13px] font-medium text-gray-700 dark:text-gray-300">{tx.title}</p>
      {lines.map(l => {
        const cur = value[l.key]
        return (
          <div key={l.key} className="rounded-lg border border-gray-100 p-2 dark:border-gray-800">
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
