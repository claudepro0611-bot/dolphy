'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import { DENSITIES, type Density, type OrderEntry, type StoredTableSettings } from './types'

interface Def { id: string; defaultVisible?: boolean; hideable?: boolean }

const storageKey = (tableId: string) => `stylepro-table:${tableId}`

const DEFAULTS: StoredTableSettings = { density: 'compact', columns: [], filters: [], filtersOpen: true, summaryVisible: true }

function readStored(tableId: string): StoredTableSettings {
  try {
    const raw = window.localStorage.getItem(storageKey(tableId))
    // Nothing stored yet: on a phone the open filter panel pushed every row below the fold.
    if (!raw) return window.innerWidth < 640 ? { ...DEFAULTS, filtersOpen: false } : DEFAULTS
    const p = JSON.parse(raw) as Partial<StoredTableSettings>
    const entries = (v: unknown): OrderEntry[] => Array.isArray(v)
      ? v.filter((e): e is OrderEntry => !!e && typeof e.id === 'string' && typeof e.visible === 'boolean')
      : []
    return {
      density: DENSITIES.includes(p.density as Density) ? (p.density as Density) : DEFAULTS.density,
      columns: entries(p.columns),
      filters: entries(p.filters),
      filtersOpen: typeof p.filtersOpen === 'boolean' ? p.filtersOpen : DEFAULTS.filtersOpen,
      summaryVisible: typeof p.summaryVisible === 'boolean' ? p.summaryVisible : DEFAULTS.summaryVisible,
    }
  } catch {
    return DEFAULTS
  }
}

function writeStored(tableId: string, s: StoredTableSettings) {
  try {
    window.localStorage.setItem(storageKey(tableId), JSON.stringify(s))
  } catch {
    // storage full / disabled: settings simply do not persist
  }
}

/** Stored order first (known ids only), then defs not stored yet. */
function mergeOrder(stored: OrderEntry[], defs: Def[]): OrderEntry[] {
  const byId = new Map(defs.map(d => [d.id, d]))
  const out: OrderEntry[] = []
  const seen = new Set<string>()
  for (const e of stored) {
    const d = byId.get(e.id)
    if (!d || seen.has(e.id)) continue
    seen.add(e.id)
    out.push({ id: e.id, visible: d.hideable === false ? true : e.visible })
  }
  for (const d of defs) if (!seen.has(d.id)) out.push({ id: d.id, visible: d.defaultVisible !== false })
  return out
}

/**
 * Write the edited (known) entries back while keeping entries for ids that are
 * not present right now (e.g. the branch column on a single-branch view).
 */
function mergeBack(stored: OrderEntry[], edited: OrderEntry[]): OrderEntry[] {
  const editedIds = new Set(edited.map(e => e.id))
  return [...edited, ...stored.filter(e => !editedIds.has(e.id))]
}

export interface TableSettings {
  density: Density
  /** Ordered entries for the current column defs (hideable ones only are editable). */
  columns: OrderEntry[]
  filters: OrderEntry[]
  filtersOpen: boolean
  summaryVisible: boolean
  setFiltersOpen: (open: boolean) => void
  setSummaryVisible: (visible: boolean) => void
  save: (next: { density: Density; columns: OrderEntry[]; filters: OrderEntry[] }) => void
}

/** Per-table appearance settings persisted in localStorage (`stylepro-table:<tableId>`). */
export function useTableSettings(tableId: string, columnDefs: Def[], filterDefs: Def[]): TableSettings {
  const [stored, setStored] = useState<StoredTableSettings>(DEFAULTS)
  // localStorage is read after mount so server and first client render match.
  useEffect(() => { setStored(readStored(tableId)) }, [tableId])

  const colKey = columnDefs.map(d => `${d.id}:${d.defaultVisible !== false ? 1 : 0}:${d.hideable === false ? 0 : 1}`).join('|')
  const filKey = filterDefs.map(d => `${d.id}:${d.defaultVisible !== false ? 1 : 0}`).join('|')
  // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed by the id signature, defs are recreated every render
  const columns = useMemo(() => mergeOrder(stored.columns, columnDefs), [stored.columns, colKey])
  // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed by the id signature, defs are recreated every render
  const filters = useMemo(() => mergeOrder(stored.filters, filterDefs), [stored.filters, filKey])

  const update = useCallback((patch: (prev: StoredTableSettings) => StoredTableSettings) => {
    setStored(prev => {
      const next = patch(prev)
      writeStored(tableId, next)
      return next
    })
  }, [tableId])

  return {
    density: stored.density,
    columns,
    filters,
    filtersOpen: stored.filtersOpen,
    summaryVisible: stored.summaryVisible,
    setFiltersOpen: open => update(prev => ({ ...prev, filtersOpen: open })),
    setSummaryVisible: visible => update(prev => ({ ...prev, summaryVisible: visible })),
    save: next => update(prev => ({
      ...prev,
      density: next.density,
      columns: mergeBack(prev.columns, next.columns),
      filters: mergeBack(prev.filters, next.filters),
    })),
  }
}
