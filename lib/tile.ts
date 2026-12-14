// Kafel do'koni: korobka (box) packing of a tile product (products.box_m2 /
// box_pcs, migration 20261203000001). Stock and price stay in products.unit
// (normally m²); these helpers only convert for display and quick entry.

import { roundQty } from '@/lib/qty'

export interface TilePack {
  /** m² in one korobka. */
  boxM2: number
  /** Pieces in one korobka; null when unknown. */
  boxPcs: number | null
}

/** Valid pack from DB values, or null when box_m2 is not set. */
export function toTilePack(boxM2: unknown, boxPcs: unknown): TilePack | null {
  const m2 = Number(boxM2)
  if (!Number.isFinite(m2) || m2 <= 0) return null
  const pcs = Number(boxPcs)
  return { boxM2: m2, boxPcs: Number.isFinite(pcs) && pcs > 0 ? Math.round(pcs) : null }
}

/** m² of one piece, when both values are known. */
export function pieceM2(pack: TilePack): number | null {
  return pack.boxPcs ? pack.boxM2 / pack.boxPcs : null
}

/** Whole boxes -> m². */
export function boxesToM2(boxes: number, pack: TilePack): number {
  return roundQty(boxes * pack.boxM2)
}

/** Pieces -> m² (null when pieces per box is unknown). */
export function piecesToM2(pieces: number, pack: TilePack): number | null {
  const p = pieceM2(pack)
  return p == null ? null : roundQty(pieces * p)
}

/** Boxes needed to cover `m2` (rounded up): what the customer must buy. */
export function boxesFor(m2: number, pack: TilePack): number {
  return Math.ceil(roundQty(m2 / pack.boxM2) - 1e-9)
}

/**
 * Splits an m² quantity into whole boxes + loose pieces (+ a remainder in m²
 * when pieces per box is unknown or the m² is not a whole number of pieces).
 */
export function splitM2(m2: number, pack: TilePack): { boxes: number; pieces: number; restM2: number } {
  const boxes = Math.floor(roundQty(m2 / pack.boxM2) + 1e-9)
  const left = roundQty(m2 - boxes * pack.boxM2)
  const p = pieceM2(pack)
  if (!p || left <= 0) return { boxes, pieces: 0, restM2: Math.max(0, left) }
  // Tolerance of 1 mm² per piece absorbs the 3-decimal rounding of stored m².
  const pieces = Math.floor(left / p + 0.001 / p)
  const restM2 = roundQty(left - pieces * p)
  return { boxes, pieces, restM2: restM2 < 0.001 ? 0 : restM2 }
}

const fmt = (n: number) => new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 3 }).format(n)

/**
 * "3 kor. + 2 dona" (labels passed in so callers use their translations).
 * Empty string for 0.
 */
export function formatPack(m2: number, pack: TilePack, labels: { box: string; pcs: string; m2: string }): string {
  if (!(m2 > 0)) return ''
  const { boxes, pieces, restM2 } = splitM2(m2, pack)
  const parts: string[] = []
  if (boxes) parts.push(`${boxes} ${labels.box}`)
  if (pieces) parts.push(`${pieces} ${labels.pcs}`)
  if (restM2 > 0) parts.push(`${fmt(restM2)} ${labels.m2}`)
  return parts.join(' + ')
}
