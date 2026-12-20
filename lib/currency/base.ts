// The currency a firm keeps its money in (companies.currency). Almost every
// firm stores so'm; a firm set to 'USD' stores dollars as typed, with cents,
// and nothing is converted for display. Kept in a tiny store (not only React
// context) because pure helpers (line totals, labels, translations) need it.
import { useSyncExternalStore } from 'react'

export type BaseCurrency = 'UZS' | 'USD'

const KEY = 'stylepro-base-currency'
const listeners = new Set<() => void>()
let base: BaseCurrency | null = null

export function getBaseCurrency(): BaseCurrency {
  if (typeof window === 'undefined') return 'UZS'
  if (base === null) base = window.localStorage.getItem(KEY) === 'USD' ? 'USD' : 'UZS'
  return base
}

export function setBaseCurrency(next: BaseCurrency) {
  if (typeof window === 'undefined' || getBaseCurrency() === next) return
  base = next
  window.localStorage.setItem(KEY, next)
  listeners.forEach(l => l())
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function useBaseCurrency(): BaseCurrency {
  return useSyncExternalStore(subscribe, getBaseCurrency, () => 'UZS')
}

/** Decimal places of a money line total: whole so'm, dollars with cents. */
export const moneyDigits = () => (getBaseCurrency() === 'USD' ? 2 : 0)

/** An amount given in `from` expressed in the base currency; `rate` = so'm per 1 USD. */
export function toBaseAmount(amount: number, from: BaseCurrency, rate: number): number {
  const to = getBaseCurrency()
  if (from === to) return amount
  if (!(rate > 0)) return 0
  return to === 'USD' ? Math.round((amount / rate) * 100) / 100 : Math.round(amount * rate * 100) / 100
}

/** Unit words inside translated labels, for a dollar firm. */
export function baseCurrencyText(text: string): string {
  if (getBaseCurrency() !== 'USD') return text
  if (text === 'UZS') return '$'
  return text.replace(/\((UZS|so'm|сум)\)/g, '($)').replace(/, (so'm|сум)(?![a-zа-яё])/g, ', $')
}
