'use client'

import { useEffect, useState } from 'react'
import { createClient } from '@/lib/supabase/client'

// Warehouses switched off with "Hisobotlarda ko'rsatish" (warehouses.show_in_reports,
// migration 20261202000002). Report pages and the dashboard stock cards leave
// them out; stock, POS, kirim, chiqim, transfers and stock counts never read
// this. One shared source so every report applies the same filter.

const EMPTY: ReadonlySet<string> = new Set()
let cache: Promise<ReadonlySet<string>> | null = null
const listeners = new Set<(ids: ReadonlySet<string>) => void>()

function load(): Promise<ReadonlySet<string>> {
  if (!cache) {
    cache = Promise.resolve(
      createClient().from('warehouses').select('id').eq('show_in_reports', false),
    ).then(({ data, error }) => {
      // Column not there yet (migration not applied) or a read error: hide nothing.
      if (error) { cache = null; return EMPTY }
      return new Set(((data ?? []) as { id: string }[]).map(w => w.id))
    })
  }
  return cache
}

/** Call after a warehouse's switch is saved: every mounted report re-reads it. */
export function invalidateHiddenReportWarehouses() {
  cache = null
  load().then(ids => listeners.forEach(fn => fn(ids)))
}

/** Ids of warehouses left out of reports (empty set until loaded). */
export function useHiddenReportWarehouses(): ReadonlySet<string> {
  const [ids, setIds] = useState<ReadonlySet<string>>(EMPTY)
  useEffect(() => {
    let active = true
    const fn = (next: ReadonlySet<string>) => { if (active) setIds(next) }
    listeners.add(fn)
    load().then(fn)
    return () => { active = false; listeners.delete(fn) }
  }, [])
  return ids
}

/** True when a row's warehouse is left out of reports. */
export function isHiddenWarehouse(hidden: ReadonlySet<string>, warehouseId: string | null | undefined): boolean {
  return !!warehouseId && hidden.has(warehouseId)
}
