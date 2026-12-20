'use client'

// Amount entered in UZS or USD. Balances stay in UZS everywhere in the app,
// so a USD amount is converted at the given rate (pre-filled from the
// company's current exchange rate, editable) and the original
// "1 000 USD × 12 800" is kept in the note of the saved record (fxNote).

import { useCurrency } from '@/lib/currency/CurrencyContext'
import { getBaseCurrency, toBaseAmount, useBaseCurrency } from '@/lib/currency/base'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { cn } from '@/lib/utils'
import { NumberInput, groupDigits } from '@/components/ui/NumberInput'

export type AmountCurrency = 'UZS' | 'USD'

export interface CurrencyAmount {
  currency: AmountCurrency
  amount: string
  rate: string
}

/** A blank amount in the firm's own currency (also usable as a useState initialiser). */
export const emptyCurrencyAmount = (): CurrencyAmount => ({ currency: getBaseCurrency(), amount: '', rate: '' })

/** The amount in the firm's currency (the other one is converted at the rate); 0 when empty / invalid. */
export function toBase(v: CurrencyAmount): number {
  const amount = Number(v.amount)
  if (!Number.isFinite(amount)) return 0
  if (v.currency === getBaseCurrency()) return amount
  const rate = Number(v.rate)
  return Number.isFinite(rate) && rate > 0 ? toBaseAmount(amount, v.currency, rate) : 0
}

/** "1 000 USD × 12 800" for an amount given in the other currency, else null. */
export function fxNote(v: CurrencyAmount): string | null {
  if (v.currency === getBaseCurrency() || !Number(v.amount)) return null
  const sign = v.currency === 'USD' ? '×' : '÷'
  return `${groupDigits(v.amount)} ${v.currency} ${sign} ${groupDigits(v.rate)}`
}

export function CurrencyAmountField({
  value, onChange, className, placeholder, autoFocus, allowNegative = false,
}: {
  value: CurrencyAmount
  onChange: (next: CurrencyAmount) => void
  /** Classes of the amount / rate inputs. */
  className: string
  placeholder?: string
  autoFocus?: boolean
  /** Allows a leading '-' (e.g. supplier opening balance: prepaid). */
  allowNegative?: boolean
}) {
  const { t } = useLanguage()
  const { usdRate } = useCurrency()
  const base = useBaseCurrency()

  function setCurrency(currency: AmountCurrency) {
    onChange({ ...value, currency, rate: currency !== base && !value.rate ? String(usdRate) : value.rate })
  }

  const converted = toBase(value)
  const seg = (active: boolean) => cn(
    'rounded-md px-2.5 py-1 text-xs font-medium transition-colors',
    active
      ? 'bg-blue-600 dark:bg-blue-500 shadow-sm border border-blue-600 dark:border-blue-500 text-white dark:text-white'
      : 'border border-transparent text-gray-500 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100',
  )

  return (
    <div className="space-y-1.5">
      <div className="flex items-center gap-2">
        <NumberInput
          autoFocus={autoFocus}
          value={value.amount}
          onChange={e => {
            const v = e.target.value
            if (!allowNegative && v.startsWith('-')) return
            onChange({ ...value, amount: v })
          }}
          placeholder={placeholder ?? '0'}
          className={cn(className, 'flex-1 min-w-0')}
        />
        <div className="inline-flex shrink-0 rounded-lg bg-gray-100 dark:bg-gray-800 p-0.5">
          <button type="button" onClick={() => setCurrency('UZS')} className={seg(value.currency === 'UZS')}>UZS</button>
          <button type="button" onClick={() => setCurrency('USD')} className={seg(value.currency === 'USD')}>USD</button>
        </div>
      </div>
      {value.currency !== base && (
        <div className="flex items-center gap-2 text-xs text-gray-500 dark:text-gray-400">
          <span className="shrink-0">{t('currencyField.rate')}</span>
          <NumberInput
            value={value.rate}
            onChange={e => { if (!e.target.value.startsWith('-')) onChange({ ...value, rate: e.target.value }) }}
            className={cn(className, 'h-8 w-28 text-right tabular-nums')}
          />
          <span className="ml-auto tabular-nums font-medium text-gray-900 dark:text-gray-100">
            = {base === 'USD' ? `$${converted.toFixed(2)}` : `${groupDigits(converted)} UZS`}
          </span>
        </div>
      )}
    </div>
  )
}
