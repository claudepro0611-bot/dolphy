'use client'

// Pickers must not silently drop options. Shared helpers that list what the
// user could reasonably expect (items held in another warehouse, rows already
// added, inactive records, warehouses of another storage type) as disabled
// options with a short reason, enabled options first.

import { useEffect, useMemo, useState } from 'react'
import { createClient } from '@/lib/supabase/client'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { fillText } from '@/lib/production-controls'
import {
  fetchProdStock, formatQty, storageTypeKey, unitKey,
  type ProdItem, type ProdStockRow, type ProdStorageType, type ProdWarehouse,
} from '@/lib/production'
import type { SearchSelectOption } from '@/components/ui/SearchSelect'

type T = ReturnType<typeof useLanguage>['t']

/**
 * Where each item is held outside `warehouseId`: itemId -> ["Ombor: 12,5", ...].
 * Positive stock of every warehouse, fetched once.
 */
export function useElsewhereStock(warehouseId: string, warehouses: ProdWarehouse[]) {
  const [allStock, setAllStock] = useState<ProdStockRow[]>([])
  useEffect(() => {
    let cancelled = false
    fetchProdStock(createClient(), { positiveOnly: true }).then(rows => { if (!cancelled) setAllStock(rows) })
    return () => { cancelled = true }
  }, [])
  return useMemo(() => {
    const m = new Map<string, string[]>()
    for (const r of allStock) {
      if (r.warehouseId === warehouseId) continue
      const w = warehouses.find(x => x.id === r.warehouseId)
      if (!w) continue
      const arr = m.get(r.itemId) ?? []
      arr.push(`${w.name}: ${formatQty(r.qty)}`)
      m.set(r.itemId, arr)
    }
    return m
  }, [allStock, warehouseId, warehouses])
}

/**
 * Item options of a stock-consuming picker: items with stock in the chosen
 * warehouse first (enabled, unless already added), then items held only in
 * another warehouse (disabled, with where), then active items with no stock
 * anywhere (disabled) when `showNowhere` accepts them.
 */
export function stockItemOptions({ items, stock, elsewhere, used, t, sublabel, showElsewhere, showNowhere }: {
  items: ProdItem[]
  stock: Map<string, ProdStockRow>
  elsewhere: Map<string, string[]>
  /** Item ids already on the document. */
  used?: (id: string) => boolean
  t: T
  /** Extra text after the available qty of enabled options. */
  sublabel?: (item: ProdItem) => string
  /** Which items held only in another warehouse are worth listing (default: all). */
  showElsewhere?: (item: ProdItem) => boolean
  /** Which active items without any stock are worth listing (default: none). */
  showNowhere?: (item: ProdItem) => boolean
}): { options: SearchSelectOption[]; hereCount: number } {
  const here: SearchSelectOption[] = []
  const usedHere: SearchSelectOption[] = []
  const other: SearchSelectOption[] = []
  const nowhere: SearchSelectOption[] = []
  for (const i of items) {
    const unit = t(unitKey(i.unit))
    const s = stock.get(i.id)
    if (s) {
      if (used?.(i.id)) {
        usedHere.push({ value: i.id, label: i.name, sublabel: t('prodUx.picker.alreadyAdded'), disabled: true })
      } else {
        const extra = sublabel?.(i)
        here.push({ value: i.id, label: i.name, sublabel: `${t('production.common.available')}: ${formatQty(s.qty)} ${unit}${extra ? ` · ${extra}` : ''}` })
      }
      continue
    }
    const where = elsewhere.get(i.id)
    if (where?.length) {
      if (showElsewhere && !showElsewhere(i)) continue
      other.push({ value: i.id, label: i.name, sublabel: `${t('production.productions.notInThisWarehouse')} · ${where.join(', ')} ${unit}`, disabled: true })
    } else if (i.isActive && showNowhere?.(i)) {
      nowhere.push({ value: i.id, label: i.name, sublabel: t('production.productions.noStockAnywhere'), disabled: true })
    }
  }
  return { options: [...here, ...usedHere, ...other, ...nowhere], hereCount: here.length }
}

/**
 * Item options of a non-stock picker (receipt, opening balance, outputs):
 * active free items enabled, already-added and inactive items disabled.
 */
export function catalogItemOptions({ items, used, t, sublabel, include }: {
  items: ProdItem[]
  used?: (id: string) => boolean
  t: T
  sublabel?: (item: ProdItem) => string | undefined
  /** Items the picker is about at all (e.g. not the source item itself). */
  include?: (item: ProdItem) => boolean
}): SearchSelectOption[] {
  const free: SearchSelectOption[] = []
  const usedOpts: SearchSelectOption[] = []
  const inactive: SearchSelectOption[] = []
  for (const i of items) {
    if (include && !include(i)) continue
    if (!i.isActive) inactive.push({ value: i.id, label: i.name, sublabel: t('prodUx.picker.inactiveItem'), disabled: true })
    else if (used?.(i.id)) usedOpts.push({ value: i.id, label: i.name, sublabel: t('prodUx.picker.alreadyAdded'), disabled: true })
    else free.push({ value: i.id, label: i.name, sublabel: sublabel?.(i) })
  }
  return [...free, ...usedOpts, ...inactive]
}

/** Why a warehouse is not offered for the given storage types, or null when it is. */
export function warehouseBlockReason(w: ProdWarehouse, allowed: ProdWarehouse[], types: ProdStorageType[] | undefined, t: T): string | null {
  if (allowed.some(x => x.id === w.id)) return null
  if (!w.isActive) return t('prodUx.picker.warehouseInactive')
  if (!types?.length) return null
  return fillText(t('prodUx.picker.warehouseType'), {
    types: w.storageTypes.length ? w.storageTypes.map(s => t(storageTypeKey(s))).join(', ') : '—',
    need: types.map(s => t(storageTypeKey(s))).join(' / '),
  })
}

/**
 * <option>s of a warehouse <select>: `allowed` (e.g. warehousesFor(...) or the
 * active ones) enabled, every other warehouse disabled with the reason.
 * `exclude` disables one more warehouse with `excludeReason` (transfer target).
 */
export function WarehouseOptions({ warehouses, allowed, types, exclude, excludeReason }: {
  warehouses: ProdWarehouse[]
  allowed: ProdWarehouse[]
  types?: ProdStorageType[]
  exclude?: string
  excludeReason?: string
}) {
  const { t } = useLanguage()
  const rows = warehouses.map(w => {
    const reason = warehouseBlockReason(w, allowed, types, t) ?? (exclude && w.id === exclude ? excludeReason ?? '' : null)
    return { w, reason }
  })
  const ordered = [...rows.filter(r => r.reason === null), ...rows.filter(r => r.reason !== null && r.w.isActive), ...rows.filter(r => r.reason !== null && !r.w.isActive)]
  return (
    <>
      {ordered.map(({ w, reason }) => (
        <option key={w.id} value={w.id} disabled={reason !== null}>
          {reason ? `${w.name} — ${reason}` : w.name}
        </option>
      ))}
    </>
  )
}

/** "Saqlash uchun: mijozni tanlang, omborni tanlang" from the unmet conditions (null when none). */
export function missingReason(t: T, missing: (string | false | null | undefined)[]): string | undefined {
  const list = missing.filter((m): m is string => !!m)
  return list.length ? `${t('prodUx.picker.toSave')}: ${list.join(', ')}` : undefined
}
