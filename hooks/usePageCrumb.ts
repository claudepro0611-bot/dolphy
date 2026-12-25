import { useEffect, useSyncExternalStore } from 'react'

// The Header builds the breadcrumb from the menu, which cannot know a customer's
// or a warehouse's name: a detail page publishes it here.
let label = ''
const listeners = new Set<() => void>()
const set = (next: string) => { label = next; listeners.forEach(l => l()) }
const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l) } }

/** Detail pages: name of the record on screen, shown as the last breadcrumb. */
export function usePageCrumb(name: string | null | undefined) {
  useEffect(() => {
    if (!name) return
    set(name)
    return () => set('')
  }, [name])
}

export function useCrumbLabel(): string {
  return useSyncExternalStore(subscribe, () => label, () => '')
}
