'use client'

import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { createClient } from '@/lib/supabase/client'
import { localYmd } from '@/lib/utils/date'
import { getBaseCurrency, setBaseCurrency, useBaseCurrency } from '@/lib/currency/base'

export type Currency = 'UZS' | 'USD'

// Used when the company has no exchange_rates row yet, the read fails, or
// nobody is signed in (this provider also wraps the login page).
export const DEFAULT_USD_RATE = 12800

interface CurrencyContextValue {
  currency: Currency
  setCurrency: (c: Currency) => void
  formatPrice: (amount: number) => string
  formatShortPrice: (amount: number) => string
  usdRate: number
  usdRateDate: string | null
  refreshRate: () => Promise<void>
}

const CurrencyContext = createContext<CurrencyContextValue | null>(null)

const STORAGE_KEY = 'stylepro-currency'

export function CurrencyProvider({ children }: { children: ReactNode }) {
  const base = useBaseCurrency()
  const [chosen, setCurrencyState] = useState<Currency>('UZS')
  // A dollar firm always shows dollars: its amounts are typed in dollars.
  const currency: Currency = base === 'USD' ? 'USD' : chosen
  const [usdRate, setUsdRate] = useState(DEFAULT_USD_RATE)
  const [usdRateDate, setUsdRateDate] = useState<string | null>(null)
  // Drops results of an older in-flight read when a newer one was started
  // (e.g. mount read racing a SIGNED_IN re-read).
  const requestIdRef = useRef(0)

  useEffect(() => {
    const stored = window.localStorage.getItem(STORAGE_KEY)
    if (stored === 'UZS' || stored === 'USD') setCurrencyState(stored as Currency)
  }, [])

  // Last successful read: SIGNED_IN fires again on tab focus / token refresh,
  // which re-read the rate on every navigation. Skip while fresh for that user.
  const lastReadRef = useRef<{ userId: string; at: number } | null>(null)

  const refreshRate = useCallback(async (force = false) => {
    const requestId = ++requestIdRef.current
    let rate = DEFAULT_USD_RATE
    let rateDate: string | null = null
    try {
      const supabase = createClient()
      const { data: { session } } = await supabase.auth.getSession()
      if (session && !force && lastReadRef.current?.userId === session.user.id && Date.now() - lastReadRef.current.at < 10 * 60_000) return
      if (!session) setBaseCurrency('UZS')
      if (session) {
        const { data: companyId } = await supabase.rpc('get_company_id')
        if (companyId) {
          const { data: company, error: companyError } = await supabase.from('companies').select('currency').eq('id', companyId).maybeSingle()
          if (!companyError && company && requestId === requestIdRef.current) setBaseCurrency(company.currency === 'USD' ? 'USD' : 'UZS')
        }
        // RLS scopes exchange_rates to the caller's company.
        const { data, error } = await supabase
          .from('exchange_rates')
          .select('rate, rate_date')
          .eq('currency', 'USD')
          .lte('rate_date', localYmd())
          .order('rate_date', { ascending: false })
          .limit(1)
          .maybeSingle()
        const value = Number(data?.rate)
        if (!error && data && Number.isFinite(value) && value > 0) {
          rate = value
          rateDate = data.rate_date
          lastReadRef.current = { userId: session.user.id, at: Date.now() }
        }
      }
    } catch {
      // fall back to DEFAULT_USD_RATE
    }
    if (requestId !== requestIdRef.current) return
    setUsdRate(rate)
    setUsdRateDate(rateDate)
  }, [])

  // Callers (e.g. after saving a new rate) always re-read.
  const forceRefreshRate = useCallback(() => refreshRate(true), [refreshRate])

  useEffect(() => {
    refreshRate()
    const supabase = createClient()
    const { data: { subscription } } = supabase.auth.onAuthStateChange((event) => {
      // Deferred: awaiting other supabase calls inside this callback can
      // deadlock the auth client.
      if (event === 'SIGNED_IN' || event === 'SIGNED_OUT') setTimeout(() => { refreshRate() }, 0)
    })
    return () => subscription.unsubscribe()
  }, [refreshRate])

  function setCurrency(next: Currency) {
    setCurrencyState(next)
    window.localStorage.setItem(STORAGE_KEY, next)
  }

  // USD: "-$1,234.50" (grouping, 2 decimals, sign before the symbol).
  // UZS: "1 234 567 UZS" / "78,50 UZS" (space grouping; a fractional amount
  // always shows 2 decimals so 78.50 is not read as "78,5").
  function formatPrice(amount: number): string {
    const n = Number.isFinite(amount) ? amount : 0
    if (currency === 'USD') {
      const usd = getBaseCurrency() === 'USD' ? n : n / usdRate
      return (usd < 0 && USD_FMT.format(Math.abs(usd)) !== '0.00' ? '-$' : '$') + USD_FMT.format(Math.abs(usd))
    }
    return (Math.round(n * 100) % 100 !== 0 ? UZS_FRAC_FMT : UZS_FMT).format(n) + ' UZS'
  }

  // Thresholds compare Math.abs(amount) so negatives shorten too; sign goes in front.
  function formatShortPrice(amount: number): string {
    const n = Number.isFinite(amount) ? amount : 0
    if (currency === 'USD') {
      const own = getBaseCurrency() === 'USD'
      const usd = own ? n : n / usdRate
      const abs = Math.abs(usd)
      const body = abs >= 1_000_000 ? SHORT_FMT.format(abs / 1_000_000) + 'M'
        : abs >= 1000 ? SHORT_FMT.format(abs / 1000) + 'K'
        : (own ? USD_FMT : USD_SHORT_FMT).format(abs)
      return (usd < 0 && body !== '0' ? '-$' : '$') + body
    }
    const abs = Math.abs(n)
    const body = abs >= 1_000_000 ? SHORT_FMT.format(abs / 1_000_000) + 'M'
      : abs >= 1_000 ? SHORT0_FMT.format(abs / 1_000) + 'K'
      : UZS_FMT.format(abs)
    return (n < 0 && body !== '0' ? '-' : '') + body
  }

  return (
    <CurrencyContext.Provider value={{ currency, setCurrency, formatPrice, formatShortPrice, usdRate, usdRateDate, refreshRate: forceRefreshRate }}>
      {children}
    </CurrencyContext.Provider>
  )
}

const USD_FMT = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const USD_SHORT_FMT = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 })
const UZS_FMT = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 })
const UZS_FRAC_FMT = new Intl.NumberFormat('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const SHORT_FMT = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1, useGrouping: false })
const SHORT0_FMT = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0, useGrouping: false })

export function useCurrency() {
  const ctx = useContext(CurrencyContext)
  if (!ctx) throw new Error('useCurrency must be used within a CurrencyProvider')
  return ctx
}
