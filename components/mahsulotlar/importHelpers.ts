import { isNoSize, type SizeType } from '@/lib/sizes'

// ---------------------------------------------------------------------------
// Size type inference for imported products.
// ---------------------------------------------------------------------------

const LETTER_SIZES = new Set(['XS', 'S', 'M', 'L', 'XL', 'XXL', 'XXXL', '2XL', '3XL', '4XL', '5XL'])

/**
 * Guesses products.size_type from the sizes found in the file:
 * all letter sizes -> clothing; whole numbers 26..44 -> pants; 35..48 -> shoe.
 * When the numbers fit both (35..44) the group's size_type decides, else null.
 */
export function inferSizeType(sizes: Iterable<string>, groupSizeType: string | null | undefined): SizeType | null {
  const list = [...sizes].map(s => s.trim().toUpperCase()).filter(s => !isNoSize(s))
  if (list.length === 0) return null
  if (list.every(s => LETTER_SIZES.has(s))) return 'clothing'
  if (!list.every(s => /^\d{2}$/.test(s))) return null
  const nums = list.map(Number)
  const pants = nums.every(n => n >= 26 && n <= 44)
  const shoe = nums.every(n => n >= 35 && n <= 48)
  if (pants && !shoe) return 'pants'
  if (shoe && !pants) return 'shoe'
  if (pants && shoe && (groupSizeType === 'pants' || groupSizeType === 'shoe')) return groupSizeType
  return null
}

/** Existing colours first (order kept), then new ones; blanks and case-duplicates dropped. */
export function mergeColors(existing: string[], added: Iterable<string>): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const c of [...existing, ...added]) {
    const v = c.trim()
    const k = v.toLowerCase()
    if (!v || seen.has(k)) continue
    seen.add(k)
    out.push(v)
  }
  return out
}

// ---------------------------------------------------------------------------
// Duplicate-file guard (client side only: localStorage, per company).
// ---------------------------------------------------------------------------

const HASH_KEY = 'dolphy-import-hashes'
const MAX_HASHES_PER_COMPANY = 200

export interface ImportRecord { at: string; name: string }
type HashStore = Record<string, Record<string, ImportRecord>>

/** SHA-256 hex of the file bytes; null when crypto.subtle is unavailable (non-HTTPS). */
export async function fileHash(buf: ArrayBuffer): Promise<string | null> {
  try {
    if (typeof crypto === 'undefined' || !crypto.subtle) return null
    const digest = await crypto.subtle.digest('SHA-256', buf)
    return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('')
  } catch {
    return null
  }
}

function readStore(): HashStore {
  try {
    const raw = localStorage.getItem(HASH_KEY)
    const parsed = raw ? JSON.parse(raw) : null
    return parsed && typeof parsed === 'object' ? parsed as HashStore : {}
  } catch {
    return {}
  }
}

export function findImported(companyId: string, hash: string): ImportRecord | null {
  return readStore()[companyId]?.[hash] ?? null
}

export function rememberImported(companyId: string, hash: string, name: string): void {
  try {
    const store = readStore()
    const entries = Object.entries({ ...(store[companyId] ?? {}), [hash]: { at: new Date().toISOString(), name } })
      .sort((a, b) => b[1].at.localeCompare(a[1].at))
      .slice(0, MAX_HASHES_PER_COMPANY)
    store[companyId] = Object.fromEntries(entries)
    localStorage.setItem(HASH_KEY, JSON.stringify(store))
  } catch {
    // Storage blocked / full: the guard is best-effort.
  }
}
