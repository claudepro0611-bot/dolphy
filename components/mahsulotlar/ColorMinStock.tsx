'use client'

// Rang bo'yicha minimal qoldiq (settings.retail.colorStock): one input per
// product color in the product edit modal. Empty = product min_stock is used,
// 0 = no alert. Saved inside update_product (key color_min_stock, migration
// 20261201000004) so the whole product form is one transaction; values may be
// fractional (0.5 kg).

import { useCallback, useEffect, useState } from 'react'
import { createClient } from '@/lib/supabase/client'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { cleanQtyInput } from '@/lib/qty'

export function useColorMinStock(productId: string | null, productColors: string[]) {
  const [colors, setColors] = useState<string[]>([])
  const [values, setValues] = useState<Record<string, string>>({})
  const [initial, setInitial] = useState<Record<string, string>>({})
  const colorsKey = productColors.join('\u0001')

  useEffect(() => {
    if (!productId) { setColors([]); setValues({}); setInitial({}); return }
    let active = true
    const supabase = createClient()
    void Promise.all([
      supabase.from('product_sizes').select('color').eq('product_id', productId),
      supabase.from('product_color_min_stock' as never).select('color, min_stock').eq('product_id', productId),
    ]).then(([variants, mins]) => {
      if (!active) return
      const set = new Set<string>(colorsKey ? colorsKey.split('\u0001') : [])
      for (const v of (variants.data ?? []) as { color: string | null }[]) set.add(v.color ?? '')
      const map: Record<string, string> = {}
      for (const m of (mins.data ?? []) as unknown as { color: string; min_stock: number }[]) {
        map[m.color] = String(Number(m.min_stock))
        set.add(m.color)
      }
      setColors([...set].sort((a, b) => (a === '' ? 1 : b === '' ? -1 : a.localeCompare(b))))
      setValues(map)
      setInitial(map)
    })
    return () => { active = false }
  }, [productId, colorsKey])

  const setValue = useCallback((color: string, v: string) => setValues(prev => ({ ...prev, [color]: v })), [])

  const dirty = colors.some(c => (values[c] ?? '') !== (initial[c] ?? ''))

  /** Payload for update_product's color_min_stock key; null when nothing changed. */
  const pendingItems = productId && dirty
    ? colors.map(c => ({ color: c, min_stock: (values[c] ?? '').trim() || null }))
    : null
  /** Call after the product save succeeded. */
  const markSaved = useCallback(() => setInitial(values), [values])

  return { colors, values, setValue, pendingItems, markSaved }
}

export function ColorMinStockFields({ colors, values, setValue, productMin, inputCls }: {
  colors: string[]
  values: Record<string, string>
  setValue: (color: string, v: string) => void
  productMin: string
  inputCls: string
}) {
  const { t } = useLanguage()
  return (
    <div className="rounded-lg border border-gray-100 dark:border-gray-800 p-3 space-y-2">
      <div>
        <p className="text-[13px] font-medium text-gray-700 dark:text-gray-300">{t('colorStock.perColor')}</p>
        <p className="text-[12px] text-gray-500 dark:text-gray-400">{t('colorStock.perColorHint')}</p>
      </div>
      {colors.length === 0 ? (
        <p className="text-[12px] text-gray-400 dark:text-gray-500">{t('colorStock.noColors')}</p>
      ) : (
        <div className="grid grid-cols-2 gap-2">
          {colors.map(c => (
            <label key={c || '__none'} className="flex items-center gap-2">
              <span className="min-w-0 flex-1 truncate text-[13px] text-gray-700 dark:text-gray-300">{c || t('colorStock.noColor')}</span>
              <input
                inputMode="decimal"
                value={values[c] ?? ''}
                onChange={e => setValue(c, cleanQtyInput(e.target.value))}
                placeholder={productMin || '0'}
                className={`${inputCls.replace('w-full', '')} w-20`}
              />
            </label>
          ))}
        </div>
      )}
    </div>
  )
}
