import type { ReactNode } from 'react'

export type Density = 'compact' | 'normal' | 'comfortable'
export const DENSITIES: Density[] = ['compact', 'normal', 'comfortable']

export type SortDir = 'asc' | 'desc'
export interface SortState { id: string; dir: SortDir }

export interface DataTableColumn<T> {
  id: string
  label: string
  /** Cell content. */
  render: (row: T) => ReactNode
  /** Custom header cell (e.g. a select-all checkbox); defaults to the label. */
  header?: ReactNode
  /** Full text for the title tooltip; defaults to the render output when it is a string/number. */
  title?: (row: T) => string | undefined
  /** Enables header sorting. */
  sortValue?: (row: T) => string | number | null | undefined
  align?: 'left' | 'right' | 'center'
  /** Max cell width in px: longer text truncates with an ellipsis (compact/normal density). */
  maxWidth?: number
  /** Extra td classes (colour, font). */
  className?: string
  /** Shown when nothing is stored for this table yet. Default true. */
  defaultVisible?: boolean
  /** false = always shown, not listed in the settings dialog. Default true. */
  hideable?: boolean
  /** Aggregate for the selection summary and the totals row. */
  sum?: (rows: T[]) => ReactNode
}

export interface DataTableFilter {
  id: string
  label: string
  render: () => ReactNode
  defaultVisible?: boolean
  /** Wider cell in the filter grid (e.g. search). */
  wide?: boolean
}

export interface OrderEntry { id: string; visible: boolean }

export interface StoredTableSettings {
  density: Density
  columns: OrderEntry[]
  filters: OrderEntry[]
  filtersOpen: boolean
  summaryVisible: boolean
}
