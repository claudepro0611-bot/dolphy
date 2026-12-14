'use client'

// products.unit (migration 20261123000003) for screens that list retail
// quantities from other tables (sales, returns, brak, transfers, counts,
// reports): product_id -> RetailUnit, so they can print "12,5 kg" instead of
// a bare number. One shared request for all mounted hooks, refreshed after a
// minute. Before the migration (no column) every product is 'dona'.

import { useCallback, useEffect, useState } from 'react'
import { createClient } from '@/lib/supabase/client'
import { fetchAllRows } from '@/lib/supabase/helpers'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { formatQty } from '@/lib/qty'
import { normalizeUnit, unitLabel, type RetailUnit } from '@/lib/units'

type UnitMap = Map<string, RetailUnit>

let cached: UnitMap | null = null
let fetchedAt = 0
let inflight: Promise<void> | null = null
const listeners = new Set<(m: UnitMap) => void>()
const FRESH_MS = 60_000

function load(): Promise<void> {
  if (inflight) return inflight
  inflight = (async () => {
    try {
      const supabase = createClient()
      const { data, error } = await fetchAllRows<{ id: string; unit: string | null }>((from, to) =>
        supabase.from('products').select('id, unit').order('id').range(from, to) as unknown as PromiseLike<{ data: { id: string; unit: string | null }[] | null; error: unknown }>)
      const m: UnitMap = new Map()
      if (!error) for (const r of data) m.set(r.id, normalizeUnit(r.unit))
      cached = m
      fetchedAt = Date.now()
      listeners.forEach(l => l(m))
    } finally {
      inflight = null
    }
  })()
  return inflight
}

/** Drop the cache (after a product's unit changed) and reload it. */
export function invalidateProductUnits() {
  fetchedAt = 0
  if (listeners.size) void load()
}

export function useProductUnits() {
  const { language } = useLanguage()
  const [units, setUnits] = useState<UnitMap>(() => cached ?? new Map())

  useEffect(() => {
    let cancelled = false
    const listener = (m: UnitMap) => { if (!cancelled) setUnits(m) }
    listeners.add(listener)
    if (cached) setUnits(cached)
    if (!cached || Date.now() - fetchedAt >= FRESH_MS) void load()
    return () => { cancelled = true; listeners.delete(listener) }
  }, [])

  const unitOf = useCallback((productId: string | null | undefined): RetailUnit =>
    (productId && units.get(productId)) || 'dona', [units])
  const labelOf = useCallback((productId: string | null | undefined) => unitLabel(unitOf(productId), language), [unitOf, language])
  /** "12,5 kg" / "3 dona". */
  const fmt = useCallback((qty: number | string | null | undefined, productId: string | null | undefined) =>
    `${formatQty(qty)} ${unitLabel(unitOf(productId), language)}`, [unitOf, language])

  return { units, unitOf, labelOf, fmt }
}
