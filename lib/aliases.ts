// Product aliases (voice synonyms): prod_items.aliases / products.aliases
// (text[], migration 20261113000003). Saved through prod_save_item /
// create_product / update_product p_data.aliases; the server normalizes too.

export const ALIASES_MAX = 30
export const ALIAS_LEN_MAX = 60

/** Trim, collapse inner whitespace, drop empties and case-insensitive duplicates (first kept). */
export function normalizeAliases(list: readonly string[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of list) {
    const a = raw.replace(/\s+/g, ' ').trim().slice(0, ALIAS_LEN_MAX)
    const k = a.toLowerCase()
    if (!a || seen.has(k)) continue
    seen.add(k)
    out.push(a)
    if (out.length >= ALIASES_MAX) break
  }
  return out
}

/**
 * The aliases of a row read with select('*'): undefined while the column does
 * not exist yet (forms then hide the field and never send the key).
 */
export function readAliases(row: unknown): string[] | undefined {
  if (!row || typeof row !== 'object' || !('aliases' in row)) return undefined
  const v = (row as { aliases: unknown }).aliases
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
}

/** RPC error for an aliases list over the limits (invalid_input / details aliases). */
export function isAliasesError(error: { message?: string; details?: string | null } | null | undefined): boolean {
  return !!error && error.message === 'invalid_input' && error.details === 'aliases'
}
