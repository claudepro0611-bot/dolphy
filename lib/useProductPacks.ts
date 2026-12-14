'use client'

// Kafel: product_id -> korobka packing (products.box_m2 / box_pcs, migration
// 20261203000001) for every screen that enters an m² quantity (POS, return,
// exchange, write-off, bulk kirim). Empty while the shop's "Korobka hisobi"
// module is off or the column is missing.

import { useEffect, useState } from 'react'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createClient } from '@/lib/supabase/client'
import { fetchAllRows } from '@/lib/supabase/helpers'
import { useSettings } from '@/lib/useSettings'
import { toTilePack, type TilePack } from '@/lib/tile'

export function useProductPacks(): Map<string, TilePack> {
  const { settings } = useSettings()
  const enabled = settings.retail.packs
  const [packs, setPacks] = useState<Map<string, TilePack>>(() => new Map())
  useEffect(() => {
    if (!enabled) { setPacks(new Map()); return }
    let alive = true
    const loose = createClient() as unknown as SupabaseClient
    fetchAllRows<{ id: string; box_m2: number | string | null; box_pcs: number | null }>((from, to) =>
      loose.from('products').select('id, box_m2, box_pcs').not('box_m2', 'is', null).order('id').range(from, to))
      .then(({ data, error }) => {
        if (!alive || error) return
        const m = new Map<string, TilePack>()
        for (const r of data) { const pk = toTilePack(r.box_m2, r.box_pcs); if (pk) m.set(r.id, pk) }
        setPacks(m)
      })
    return () => { alive = false }
  }, [enabled])
  return packs
}

/** Snap a +/- step to whole boxes: from 1,2 m² "+" goes to 1,44, not 2,64. */
export function boxStep(current: number, dir: 1 | -1, pack: TilePack, max?: number): number {
  const b = pack.boxM2
  const boxes = current / b
  const whole = Math.abs(boxes - Math.round(boxes)) < 1e-6
  let next = dir > 0
    ? (whole ? Math.round(boxes) + 1 : Math.ceil(boxes)) * b
    : (whole ? Math.round(boxes) - 1 : Math.floor(boxes)) * b
  next = Math.round(Math.max(0, next) * 1000) / 1000
  return max != null ? Math.min(max, next) : next
}
