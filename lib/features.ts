'use client'

import { useEffect, useState } from 'react'
import { createClient } from '@/lib/supabase/client'
import { getCompanyId } from '@/lib/supabase/helpers'

// Fail closed: if the fetch (or the RLS check behind it) fails, assume every
// feature is disabled rather than granting access to paid/gated modules.
// Keep this in sync with feature_definitions — expenses and shift_system
// were added by later migrations (20260714000002, 20260713000001) after
// this list was first written. A key missing from this object, or missing
// from the company's company_features rows, must resolve to `false`.
const DEFAULT_FEATURES: Record<string, boolean> = {
  pos: false,
  warehouse: false,
  hr: false,
  marketing: false,
  reports: false,
  barcode: false,
  excel_import: false,
  expenses: false,
  shift_system: false,
  production: false,
  pos_scanner: false,
  pos_catalog: false,
  distribution: false,
  firm_links: false,
  gifts: false,
  sale_approval: false,
  buy_price: false,
  sale_supplier: false,
  sale_service: false,
  tile_visualizer: false,
}

// Last successful load, shared across every mount (Sidebar + each page) so
// navigating between pages renders instantly from it instead of waiting on
// two more round trips. It is still refreshed in the background on mount.
let cachedFeatures: { companyId: string; map: Record<string, boolean> } | null = null

// One request for every hook instance mounted at the same time (Sidebar,
// layout guards, the page), and no refetch while the last result is fresh.
const FRESH_MS = 60_000
let fetchedAt = 0
let inflight: Promise<{ companyId: string; map: Record<string, boolean> } | 'error' | null> | null = null

function loadFeaturesShared() {
  if (inflight) return inflight
  inflight = (async () => {
    try {
      const supabase = createClient()
      const companyId = await getCompanyId(supabase)
      if (!companyId) return null
      const { data, error } = await supabase
        .from('company_features')
        .select('feature_key, is_active')
        .eq('company_id', companyId)
      if (error || !data) {
        console.error('[useFeatures] fetch failed, denying all features:', error?.message)
        return 'error' as const
      }
      // Start from all-false so a feature with no row (i.e. the company
      // hasn't activated it) explicitly resolves to `false`, not undefined.
      const map: Record<string, boolean> = { ...DEFAULT_FEATURES }
      data.forEach(f => { map[f.feature_key] = f.is_active })
      // firm_links was ungated before it became a module: until the super admin
      // (or migration 20261208000002) writes an explicit row, a firm keeps it.
      if (!data.some(f => f.feature_key === 'firm_links')) map.firm_links = true
      cachedFeatures = { companyId, map }
      fetchedAt = Date.now()
      return cachedFeatures
    } catch (err) {
      console.error('[useFeatures] unexpected error, denying all features:', err)
      return 'error' as const
    } finally {
      inflight = null
    }
  })()
  return inflight
}

export function useFeatures() {
  const [features, setFeatures] = useState<Record<string, boolean>>(() => cachedFeatures?.map ?? DEFAULT_FEATURES)
  // Starts true when nothing is cached: consumers gate redirects on
  // `!loading && !features.X`, so defaults must never count as loaded.
  const [loading, setLoading] = useState(() => cachedFeatures === null)

  useEffect(() => {
    let cancelled = false
    if (cachedFeatures && Date.now() - fetchedAt < FRESH_MS) {
      setFeatures(cachedFeatures.map)
      setLoading(false)
      return
    }
    loadFeaturesShared().then(res => {
      if (cancelled) return
      if (res === 'error') setFeatures({ ...DEFAULT_FEATURES })
      else if (res) setFeatures(res.map)
      setLoading(false)
    })
    return () => { cancelled = true }
  }, [])

  return { features, loading }
}
