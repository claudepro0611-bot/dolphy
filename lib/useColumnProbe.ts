'use client'

import { useEffect, useState } from 'react'
import { createClient } from '@/lib/supabase/client'

/**
 * Whether `table.column` exists yet (a migration may not be applied). `known`
 * short-circuits the probe when already-loaded rows carry the key.
 */
export function useColumnProbe(table: 'products' | 'stock_out_entries', column: string, known: boolean): boolean {
  const [probed, setProbed] = useState(false)
  useEffect(() => {
    if (known) return
    let alive = true
    createClient().from(table).select(column, { head: true }).limit(1)
      .then(({ error }) => { if (alive) setProbed(!error) })
    return () => { alive = false }
  }, [table, column, known])
  return known || probed
}
