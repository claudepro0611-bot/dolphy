'use client'

import { useSyncExternalStore } from 'react'
import { localYmd } from '@/lib/utils/date'

// Pages are statically prerendered at build time, so anything derived from
// "now" renders the BUILD date on the server and the real date in the browser
// (React hydration error #418). These hooks return a stable server value during
// SSR + hydration and the real value right after, without a mismatch.

const noopSubscribe = () => () => {}

/** false on the server and during hydration, true once mounted in the browser. */
export function useHydrated(): boolean {
  return useSyncExternalStore(noopSubscribe, () => true, () => false)
}

// Re-checks the date every minute so a tab left open overnight rolls over.
function subscribeMinute(onChange: () => void) {
  const id = window.setInterval(onChange, 60_000)
  window.addEventListener('focus', onChange)
  return () => {
    window.clearInterval(id)
    window.removeEventListener('focus', onChange)
  }
}

/**
 * Today's local YYYY-MM-DD. '' on the server / first (hydration) render, the
 * real date after mount, and it updates when the day changes.
 */
export function useToday(): string {
  return useSyncExternalStore(subscribeMinute, () => localYmd(), () => '')
}
