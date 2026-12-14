import type { SupabaseClient } from '@supabase/supabase-js'

/**
 * Resolves the current user's company_id via the get_company_id() Postgres
 * function - required when inserting rows, since company_id is NOT NULL
 * and RLS only checks it after the row is built.
 */
async function fetchCompanyId(supabase: SupabaseClient): Promise<string | null> {
  const { data, error } = await supabase.rpc('get_company_id')
  if (error) return null
  return (data as string | null) ?? null
}

// Browser-side cache: a user's company never changes, but nearly every page
// and hook called get_company_id() on mount, adding a full network round
// trip to every navigation. Keyed by the session's user id (read locally,
// no network) so signing in as someone else never reuses a stale value.
let cachedCompany: { userId: string; companyId: string } | null = null
let inflightCompany: { userId: string; promise: Promise<string | null> } | null = null

/** Seeds the cache from data already loaded elsewhere (SessionProvider). */
export function primeCompanyId(userId: string, companyId: string) {
  if (typeof window === 'undefined') return
  cachedCompany = { userId, companyId }
}

export async function getCompanyId(supabase: SupabaseClient): Promise<string | null> {
  if (typeof window === 'undefined') return fetchCompanyId(supabase)
  const { data: { session } } = await supabase.auth.getSession()
  const userId = session?.user.id
  if (!userId) return fetchCompanyId(supabase)
  if (cachedCompany?.userId === userId) return cachedCompany.companyId
  if (inflightCompany?.userId !== userId) {
    const promise = fetchCompanyId(supabase).then(id => {
      if (id) cachedCompany = { userId, companyId: id }
      return id
    }).finally(() => { if (inflightCompany?.promise === promise) inflightCompany = null })
    inflightCompany = { userId, promise }
  }
  return inflightCompany!.promise
}

const PAGE_SIZE = 1000

/**
 * Reads every row of a query in PAGE_SIZE chunks, since PostgREST silently
 * caps a single response at 1000 rows. `build(from, to)` must return the
 * query with a stable `.order()` and `.range(from, to)` applied.
 */
export async function fetchAllRows<T>(
  build: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: unknown }>,
): Promise<{ data: T[]; error: unknown }> {
  const rows: T[] = []
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await build(from, from + PAGE_SIZE - 1)
    if (error) return { data: rows, error }
    const chunk = data ?? []
    rows.push(...chunk)
    if (chunk.length < PAGE_SIZE) return { data: rows, error: null }
  }
}

const IN_CHUNK = 200

/**
 * Reads rows matching a large id list: `ids` are split into IN_CHUNK slices
 * (a huge `.in()` overflows the URL → 414) and each slice is fully paged.
 * `build(chunk, from, to)` must apply `.in(col, chunk)`, a stable `.order()`
 * and `.range(from, to)`.
 */
export async function fetchAllByIds<T>(
  ids: readonly string[],
  build: (chunk: string[], from: number, to: number) => PromiseLike<{ data: T[] | null; error: unknown }>,
): Promise<{ data: T[]; error: unknown }> {
  const out: T[] = []
  const unique = [...new Set(ids)]
  for (let i = 0; i < unique.length; i += IN_CHUNK) {
    const chunk = unique.slice(i, i + IN_CHUNK)
    const { data, error } = await fetchAllRows<T>((from, to) => build(chunk, from, to))
    if (error) return { data: out, error }
    out.push(...data)
  }
  return { data: out, error: null }
}
