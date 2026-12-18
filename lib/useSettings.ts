'use client'

import { useEffect, useState } from 'react'
import { createClient } from '@/lib/supabase/client'
import { getCompanyId } from '@/lib/supabase/helpers'
import { DEFAULT_RETAIL_CONFIG, resolveRetailConfig, type RetailConfig } from '@/lib/retail-profile'
import { registerCustomSizeSets } from '@/lib/sizes'

export interface CompanySettings {
  product: {
    unit_types: string[]
    block_size: number
  }
  /** Retail shop profile + modules (lib/retail-profile.ts). */
  retail: RetailConfig
  /** Barcode label layout (lib/label-settings.ts), raw — resolve with resolveLabelSettings. */
  label?: unknown
}

const DEFAULT_SETTINGS: CompanySettings = {
  product: { unit_types: ['dona'], block_size: 1 },
  retail: DEFAULT_RETAIL_CONFIG,
}

function normalize(raw: unknown): CompanySettings {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const product = (r.product && typeof r.product === 'object' ? r.product : {}) as Partial<CompanySettings['product']>
  return {
    ...(r as object),
    product: {
      unit_types: Array.isArray(product.unit_types) ? product.unit_types : DEFAULT_SETTINGS.product.unit_types,
      block_size: typeof product.block_size === 'number' ? product.block_size : DEFAULT_SETTINGS.product.block_size,
    },
    retail: resolveRetailConfig(r.retail),
  }
}

// Shared across mounts (Sidebar, forms, settings page) so a save in one place
// is seen everywhere without a reload.
let cached: CompanySettings | null = null
let settingsFetchedAt = 0
const listeners = new Set<(s: CompanySettings) => void>()

function publish(s: CompanySettings) {
  cached = s
  // Before the listeners run, so a re-rendering screen already sees the shop's own size sets.
  registerCustomSizeSets(s.retail.customSizeSets)
  settingsFetchedAt = Date.now()
  listeners.forEach(l => l(s))
}

/**
 * Merge `patch` (top-level keys) into the company's settings row. Re-reads
 * the row first so saving one section never clobbers another section that
 * was changed elsewhere since this page loaded. Owner-only (RLS).
 */
export async function saveSettings(patch: Partial<CompanySettings>): Promise<{ error?: string }> {
  const supabase = createClient()
  const companyId = await getCompanyId(supabase)
  if (!companyId) return { error: 'no_company' }

  const { data: current, error: readError } = await supabase
    .from('company_settings')
    .select('settings')
    .eq('company_id', companyId)
    .maybeSingle()
  if (readError) return { error: readError.message }

  const base = current?.settings && typeof current.settings === 'object' ? (current.settings as Record<string, unknown>) : {}
  const next = { ...base, ...patch }

  const { data: updated, error } = await supabase
    .from('company_settings')
    .update({ settings: next as never })
    .eq('company_id', companyId)
    .select('company_id')
  if (error) return { error: error.message }
  // RLS filters the UPDATE silently for non-owners: zero rows, no error.
  if (!updated?.length) return { error: 'forbidden' }

  publish(normalize(next))
  return {}
}

// One request for all hook instances mounted together, none while fresh.
const SETTINGS_FRESH_MS = 60_000
let settingsInflight: Promise<void> | null = null

function loadSettingsShared(supabase: ReturnType<typeof createClient>): Promise<void> {
  if (settingsInflight) return settingsInflight
  settingsInflight = (async () => {
    try {
      // Super admin has no company of their own — company_settings has
      // no row for them, and .single() would error querying it.
      const companyId = await getCompanyId(supabase)
      if (!companyId) return
      const { data, error } = await supabase
        .from('company_settings')
        .select('settings')
        .single()
      if (!error && data?.settings) {
        publish(normalize(data.settings))
      }
    } finally {
      settingsInflight = null
    }
  })()
  return settingsInflight
}

export function useSettings() {
  const [settings, setSettings] = useState<CompanySettings>(() => cached ?? DEFAULT_SETTINGS)
  const [loading, setLoading] = useState(() => cached === null)

  useEffect(() => {
    let cancelled = false
    const supabase = createClient()
    const listener = (s: CompanySettings) => { if (!cancelled) setSettings(s) }
    listeners.add(listener)

    if (cached && Date.now() - settingsFetchedAt < SETTINGS_FRESH_MS) {
      setSettings(cached)
      setLoading(false)
      return () => { cancelled = true; listeners.delete(listener) }
    }
    loadSettingsShared(supabase).finally(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true; listeners.delete(listener) }
  }, [])

  return { settings, loading }
}
