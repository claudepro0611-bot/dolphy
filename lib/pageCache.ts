'use client'

// In-memory, per-tab cache of page data for stale-while-revalidate lists:
// a page reopened with the same filters shows its last rows at once and
// refreshes them in the background, instead of a "Yuklanmoqda" spinner on
// every visit. Lives only in memory (gone on reload) and is wiped when the
// signed-in user changes, so one user's rows never show for another.

import { useCallback, useMemo } from 'react'
import { createClient } from '@/lib/supabase/client'

const MAX_ENTRIES = 40
const store = new Map<string, unknown>()
let ownerId: string | null | undefined
let subscribed = false

function watchAuth() {
  if (subscribed || typeof window === 'undefined') return
  subscribed = true
  const supabase = createClient()
  void supabase.auth.getSession().then(({ data }) => { ownerId = data.session?.user.id ?? null })
  supabase.auth.onAuthStateChange((_event, session) => {
    const id = session?.user.id ?? null
    if (ownerId !== undefined && id !== ownerId) store.clear()
    ownerId = id
  })
}

export function readPageCache<T>(key: string): T | undefined {
  watchAuth()
  return store.get(key) as T | undefined
}

export function writePageCache<T>(key: string, value: T) {
  watchAuth()
  store.delete(key)
  store.set(key, value)
  if (store.size > MAX_ENTRIES) {
    const oldest = store.keys().next().value
    if (oldest !== undefined) store.delete(oldest)
  }
}

/** get/put bound to one key (page name + every filter that changes the query). */
export function usePageCache<T>(key: string) {
  const get = useCallback(() => readPageCache<T>(key), [key])
  const put = useCallback((value: T) => writePageCache(key, value), [key])
  // Stable object: callers put `cache` in effect/callback deps, so a new
  // object each render would refetch forever (customers page loop).
  return useMemo(() => ({ get, put }), [get, put])
}
