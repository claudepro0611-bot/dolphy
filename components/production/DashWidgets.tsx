'use client'

// Widget visibility and dense layout of the production director dashboard.
//
// Visibility: every block (KPI card, chart, list, onboarding checklist, quick
// actions) has an id and a default; the user's overrides are kept per user +
// company in localStorage (prod_save_user_prefs only accepts a fixed set of
// keys, so it cannot hold this). Only blocks the user may see are listed.
//
// Layout: blocks of the chart / list grid are packed row by row for each
// column count (1-4, container queries) so no row has a hole: a later block
// that fits the remaining space is pulled forward (CSS order), otherwise the
// last block of the row is stretched. Spans and orders go into CSS variables.

import { useCallback, type CSSProperties } from 'react'
import { RotateCcw, SlidersHorizontal, Eye } from 'lucide-react'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import type { TranslationKey } from '@/lib/i18n/translations'
import { useSession } from '@/lib/session/SessionContext'
import { useLocalStorage } from '@/hooks/useLocalStorage'
import {
  DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel,
  DropdownMenuSeparator, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { secondaryBtnCls } from '@/components/production/ProdKit'

export type WidgetGroup = 'general' | 'kpis' | 'charts' | 'lists'

export interface WidgetDef {
  id: string
  group: WidgetGroup
  label: string
  /** Visible until the user changes it. */
  defaultOn: boolean
}

const GROUP_KEYS: Record<WidgetGroup, TranslationKey> = {
  general: 'prodDash.widgets.general',
  kpis: 'prodDash.widgets.kpis',
  charts: 'prodDash.widgets.charts',
  lists: 'prodDash.widgets.lists',
}
const GROUP_ORDER: WidgetGroup[] = ['general', 'kpis', 'charts', 'lists']

/** Per-user overrides { [widgetId]: visible }; ids absent from the map use their default. */
export function useDashWidgets(defs: WidgetDef[]) {
  const { userId, profile } = useSession()
  const [overrides, setOverrides] = useLocalStorage<Record<string, boolean>>(
    `stylepro-prod-dash-widgets:${profile?.companyId ?? ''}:${userId ?? ''}`, {},
  )
  const isOn = useCallback((id: string) => {
    const def = defs.find(d => d.id === id)
    if (!def) return false
    const o = overrides?.[id]
    return typeof o === 'boolean' ? o : def.defaultOn
  }, [defs, overrides])
  const toggle = useCallback((id: string) => {
    const def = defs.find(d => d.id === id)
    if (!def) return
    setOverrides(prev => {
      const cur = typeof prev?.[id] === 'boolean' ? prev[id] : def.defaultOn
      return { ...(prev ?? {}), [id]: !cur }
    })
  }, [defs, setOverrides])
  const showAll = useCallback(() => {
    setOverrides(prev => ({ ...(prev ?? {}), ...Object.fromEntries(defs.map(d => [d.id, true])) }))
  }, [defs, setOverrides])
  const reset = useCallback(() => setOverrides({}), [setOverrides])
  return { isOn, toggle, showAll, reset }
}

export function WidgetMenu({ defs, isOn, toggle, showAll, reset }: {
  defs: WidgetDef[]
  isOn: (id: string) => boolean
  toggle: (id: string) => void
  showAll: () => void
  reset: () => void
}) {
  const { t } = useLanguage()
  if (defs.length === 0) return null
  return (
    <DropdownMenu>
      <DropdownMenuTrigger className={secondaryBtnCls} aria-label={t('prodDash.widgets.title')}>
        <SlidersHorizontal className="h-3.5 w-3.5" /> {t('prodDash.widgets.button')}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-64">
        {GROUP_ORDER.map(g => {
          const list = defs.filter(d => d.group === g)
          if (list.length === 0) return null
          return (
            <DropdownMenuGroup key={g}>
              <DropdownMenuLabel>{t(GROUP_KEYS[g])}</DropdownMenuLabel>
              {list.map(d => (
                <DropdownMenuCheckboxItem key={d.id} checked={isOn(d.id)} onCheckedChange={() => toggle(d.id)} closeOnClick={false}>
                  <span className="min-w-0 truncate">{d.label}</span>
                </DropdownMenuCheckboxItem>
              ))}
            </DropdownMenuGroup>
          )
        })}
        <DropdownMenuSeparator />
        <DropdownMenuItem onClick={showAll} closeOnClick={false}>
          <Eye className="text-gray-400" /> {t('prodDash.widgets.showAll')}
        </DropdownMenuItem>
        <DropdownMenuItem onClick={reset} closeOnClick={false}>
          <RotateCcw className="text-gray-400" /> {t('prodDash.widgets.reset')}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

// ---------------------------------------------------------------------------
// Dense packing

/** Column counts of the dashboard grid (see gridCls) and a block's span at each. */
const COLS = [1, 2, 3, 4] as const
export type BlockSize = 'wide' | 'narrow'
const sizeAt = (size: BlockSize, cols: number) => (cols >= 3 && size === 'wide' ? 2 : 1)

/** Row-by-row packing without holes; returns each block's visual position and span. */
export function packBlocks(sizes: number[], cols: number): { order: number[]; span: number[] } {
  const n = sizes.length
  const order = new Array<number>(n).fill(0)
  const span = new Array<number>(n).fill(1)
  const queue = sizes.map((_, i) => i)
  let pos = 0
  let used = 0
  let last = -1
  while (queue.length > 0) {
    const room = cols - used
    const k = queue.findIndex(i => Math.min(sizes[i], cols) <= room)
    if (k === -1) {
      // Nothing left fits the rest of this row: the row's last block takes it.
      if (last >= 0) span[last] += room
      used = 0
      last = -1
      continue
    }
    const i = queue.splice(k, 1)[0]
    span[i] = Math.min(sizes[i], cols)
    order[i] = pos++
    used += span[i]
    last = i
    if (used === cols) { used = 0; last = -1 }
  }
  if (used > 0 && last >= 0) span[last] += cols - used
  return { order, span }
}

/** Grid container: 1 / 2 / 3 / 4 columns by the dashboard's own width (an ancestor has `@container`). */
export const gridCls = 'grid grid-flow-row-dense grid-cols-1 gap-3 @3xl:grid-cols-2 @6xl:grid-cols-3 @min-[1600px]:grid-cols-4'

/** Grid item: span / order per column count from the CSS variables of blockStyles(). */
export const gridItemCls = 'min-w-0 col-span-1 @3xl:order-(--o2) @3xl:col-span-(--s2) @6xl:order-(--o3) @6xl:col-span-(--s3) @min-[1600px]:order-(--o4) @min-[1600px]:col-span-(--s4)'

/** Inline CSS variables (--s2..--s4 spans, --o2..--o4 orders) of each block. */
export function blockStyles(sizes: BlockSize[]): CSSProperties[] {
  const packs = COLS.map(c => packBlocks(sizes.map(s => sizeAt(s, c)), c))
  return sizes.map((_, i) => {
    const style: Record<string, number> = {}
    COLS.forEach((c, ci) => {
      if (c === 1) return
      style[`--s${c}`] = packs[ci].span[i]
      style[`--o${c}`] = packs[ci].order[i]
    })
    return style as CSSProperties
  })
}

/**
 * KPI cards: one wrapping flex row; the per-row count is balanced for the
 * number of cards (7 cards at 4 per row -> 4 + 3, not 4 + 1 + holes) and
 * the cards of a shorter last row grow to fill it.
 */
const KPI_MAX = [1, 2, 3, 4, 8] as const
export function kpiRowStyle(n: number): CSSProperties {
  const style: Record<string, number> = {}
  KPI_MAX.forEach((max, i) => {
    const rows = Math.max(1, Math.ceil(n / max))
    style[`--kc${i}`] = Math.max(1, Math.ceil(n / rows))
  })
  return style as CSSProperties
}
export const kpiRowCls = 'flex flex-wrap gap-3 [--kc:var(--kc0)] @sm:[--kc:var(--kc1)] @3xl:[--kc:var(--kc2)] @5xl:[--kc:var(--kc3)] @min-[1400px]:[--kc:var(--kc4)]'
export const kpiItemCls = 'min-w-0 grow basis-[calc((100%_-_(var(--kc)_-_1)_*_0.75rem)_/_var(--kc))]'
