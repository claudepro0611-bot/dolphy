export type BuiltinSizeType = 'clothing' | 'pants' | 'shoe' | 'universal' | 'volume' | 'tile'
/** A size set the shop made itself (Sozlamalar -> Do'kon turi); stored as 'custom:<id>'. */
export type CustomSizeType = `custom:${string}`
export type SizeType = BuiltinSizeType | CustomSizeType

// ─── Shop's own size sets ──────────────────────────────────────────────────
// Kept in company_settings.settings.retail.customSizeSets. The settings loader
// (lib/useSettings.ts) registers them here, so getSizesForType() stays a plain
// synchronous lookup for every screen that already calls it.

export interface CustomSizeSet { id: string; name: string; sizes: string[] }

export const CUSTOM_SIZE_PREFIX = 'custom:'
/** Same pattern as the DB CHECK on products.size_type / product_groups.size_type (migration 20261219000001). */
export const CUSTOM_SIZE_ID_RE = /^[a-z0-9]{4,24}$/

let customSizeSets = new Map<string, CustomSizeSet>()

export function registerCustomSizeSets(sets: CustomSizeSet[]): void {
  customSizeSets = new Map(sets.map(s => [s.id, s]))
}

/**
 * Piece goods inside a shop that otherwise sells by size or by ml (e.g. empty
 * bottles in a perfume shop): sized by volume (5 ml, 10 ml ...), but stock is
 * counted in 'dona'. Stored
 * like a custom set ('custom:<id>', so the DB CHECK accepts it) with a reserved
 * id that newCustomSizeId() can never produce.
 */
export const PIECE_SIZE_TYPE = 'custom:dona' as const

export function isCustomSizeType(type: string | null | undefined): type is CustomSizeType {
  return !!type && type.startsWith(CUSTOM_SIZE_PREFIX)
}

export function customSizeType(id: string): CustomSizeType {
  return `${CUSTOM_SIZE_PREFIX}${id}`
}

/** The registered set behind a 'custom:<id>' type, or null (deleted / not loaded yet). */
export function customSizeSetOf(type: string | null | undefined): CustomSizeSet | null {
  return isCustomSizeType(type) ? customSizeSets.get(type.slice(CUSTOM_SIZE_PREFIX.length)) ?? null : null
}

export function newCustomSizeId(): string {
  return Math.random().toString(36).slice(2, 10).padEnd(8, '0')
}

/**
 * Text typed by the owner ("110/100, 120/110" or one per line) -> clean list:
 * trimmed, canonical spelling, duplicates (by sizeKey) dropped, order kept.
 */
export function parseSizeList(text: string): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const part of text.split(/[,;\n]+/)) {
    const s = normalizeSize(part)
    const k = sizeKey(s)
    if (!s || s.length > 20 || seen.has(k)) continue
    seen.add(k)
    out.push(s)
  }
  return out
}

// Canonical spelling: 2XL / 3XL (not XXL / XXXL) - see normalizeSize().
export const CLOTHING_SIZES = ['XS', 'S', 'M', 'L', 'XL', '2XL', '3XL', '4XL', '5XL']
/** Shim (trousers / jeans): waist size. */
export const PANTS_SIZES = ['28', '29', '30', '31', '32', '33', '34', '36', '38', '40']
export const SHOE_SIZES = ['36', '37', '38', '39', '40', '41', '42', '43', '44', '45']
// Perfume sold per ml: one variant per color with size '1 ml', stock counted
// in ml and selling_price per 1 ml. POS asks the cashier for the ml amount.
export const PER_ML_SIZE = '1 ml'
export function isPerMl(size: string): boolean {
  return size.trim().toLowerCase() === PER_ML_SIZE
}

// Variant of a product without sizes (food / grocery, or any product whose
// firm turned the size module off): size '-' and color '' (or the product's
// color). Live data already uses this convention (Tolaganov, test firm).
export const NO_SIZE = '-'
export function isNoSize(size: string | null | undefined): boolean {
  const s = (size ?? '').trim()
  return s === '' || s === NO_SIZE
}
/** Size for display: '' for the no-size variant. */
export function sizeLabel(size: string | null | undefined): string {
  return isNoSize(size) ? '' : (size ?? '').trim()
}

export const VOLUME_SIZES = ['5 ml', '10 ml', '15 ml', '20 ml', '30 ml', '50 ml', '100 ml']

/**
 * Kafel / keramogranit formats (cm, width x length). Stored as '60x60' with a
 * Latin x; normalizeSize() folds '60х60' (Cyrillic), '60*60', '60 X 60' into it.
 */
export const TILE_SIZES = ['20x30', '25x40', '30x30', '30x60', '33x33', '40x40', '45x45', '60x60', '60x120', '80x80', '120x120']
const TILE_RE = /^(\d+(?:[.,]\d+)?)\s*[xх*×]\s*(\d+(?:[.,]\d+)?)$/i

/** '60x60' -> [60, 60] (cm); null when the size is not a tile format. */
export function parseTileSize(size: string): [number, number] | null {
  const m = TILE_RE.exec(size.trim())
  return m ? [Number(m[1].replace(',', '.')), Number(m[2].replace(',', '.'))] : null
}

const VOLUME_RE = /^(\d+(?:[.,]\d+)?)\s*ml$/i

export function parseVolume(size: string): number | null {
  const m = VOLUME_RE.exec(size.trim())
  return m ? Number(m[1].replace(',', '.')) : null
}

export function formatVolume(ml: number): string {
  return `${ml} ml`
}

export function getSizesForType(sizeType: SizeType | null | undefined): string[] {
  if (sizeType === PIECE_SIZE_TYPE) return VOLUME_SIZES
  if (isCustomSizeType(sizeType)) return customSizeSetOf(sizeType)?.sizes ?? []
  if (sizeType === 'shoe') return SHOE_SIZES
  if (sizeType === 'pants') return PANTS_SIZES
  if (sizeType === 'universal') return [...CLOTHING_SIZES, ...SHOE_SIZES]
  if (sizeType === 'volume') return VOLUME_SIZES
  if (sizeType === 'tile') return TILE_SIZES
  return CLOTHING_SIZES
}

// ─── Normalisation + order ──────────────────────────────────────────────────
// Live data mixed XXL / 2XL and XXXL / 3XL for the same size. New input is
// normalised to the numeric form; resolveSize() keeps the spelling a product
// already uses so a restock never forks one size into two variants.

/** Letter sizes in display order; nXL / nXS beyond these are ranked by n. */
const LETTER_ORDER = ['XS', 'S', 'M', 'L', 'XL']

/**
 * Canonical spelling of a size: trims and collapses spaces, upper-cases letter
 * sizes, XXL -> 2XL, XXXL -> 3XL, XXS -> 2XS, '10ML' -> '10 ml'. Other values
 * (48/50, One size, '-') are only trimmed.
 */
export function normalizeSize(raw: string | null | undefined): string {
  const s = String(raw ?? '').trim().replace(/\s+/g, ' ')
  if (!s) return ''
  const ml = parseVolume(s)
  if (ml !== null) return formatVolume(ml)
  const tile = parseTileSize(s)
  if (tile) return `${tile[0]}x${tile[1]}`
  const compact = s.replace(/\s+/g, '').toUpperCase()
  const xs = /^(X{2,6})(L|S)$/.exec(compact)
  if (xs) return `${xs[1].length}X${xs[2]}`
  if (/^([2-9]X[LS]|X{0,1}[SL]|M|XS|XL)$/.test(compact)) return compact
  return s
}

/** Comparison key: two spellings of one size share it (xxl, XXL, 2XL). */
export function sizeKey(raw: string | null | undefined): string {
  return normalizeSize(raw).toUpperCase()
}

/** The spelling to store: an existing size with the same key wins, else the canonical form. */
export function resolveSize(input: string, existing: Iterable<string>): string {
  const key = sizeKey(input)
  if (!key) return ''
  for (const e of existing) if (e && sizeKey(e) === key) return e
  return normalizeSize(input)
}

/** Distinct sizes (by key, first spelling kept), in size order. */
export function uniqueSizes(sizes: Iterable<string>): string[] {
  const seen = new Map<string, string>()
  for (const s of sizes) {
    const k = sizeKey(s)
    if (k && !seen.has(k)) seen.set(k, s)
  }
  return sortSizes([...seen.values()])
}

function letterRank(key: string): number | null {
  const i = LETTER_ORDER.indexOf(key)
  if (i >= 0) return i
  const m = /^([2-9])X(L|S)$/.exec(key)
  if (!m) return null
  // 2XS, 3XS before XS; 2XL, 3XL ... after XL.
  return m[2] === 'S' ? -Number(m[1]) : LETTER_ORDER.length + Number(m[1]) - 2
}

/** [group, value]: letters (XS..5XL), then numbers ascending (36, 48/50), volumes, fat %, then the rest. */
function sizeRank(s: string): [number, number] {
  const key = sizeKey(s)
  const letter = letterRank(key)
  if (letter !== null) return [0, letter]
  const num = /^(\d+(?:[.,]\d+)?)(?:\s*[-/]\s*\d+)?$/.exec(key)
  if (num) return [1, Number(num[1].replace(',', '.'))]
  const ml = parseVolume(s)
  if (ml !== null) return [2, ml]
  const tile = parseTileSize(s)
  if (tile) return [2.5, tile[0] * 10000 + tile[1]]
  const fat = /^(\d+(?:[.,]\d+)?)\s*%$/.exec(key)
  if (fat) return [3, Number(fat[1].replace(',', '.'))]
  return [4, 0]
}

export function compareSizes(a: string, b: string): number {
  const [ga, va] = sizeRank(a)
  const [gb, vb] = sizeRank(b)
  return ga - gb || va - vb || a.localeCompare(b)
}

export function sortSizes(sizes: string[]): string[] {
  return [...sizes].sort(compareSizes)
}
