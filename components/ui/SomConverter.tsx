'use client'

// Dollar firms only: a customer (or we) pays in so'm; this turns the so'm
// amount into dollars at today's rate and puts it into the payment field.
import { useState } from 'react'
import { useCurrency } from '@/lib/currency/CurrencyContext'
import { toBaseAmount, useBaseCurrency } from '@/lib/currency/base'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { NumberInput, groupDigits } from '@/components/ui/NumberInput'

const TEXT = {
  uz: { label: "So'mda to'lov", apply: "Qo'yish" },
  ru: { label: 'Оплата в сумах', apply: 'Вставить' },
  en: { label: "Paid in so'm", apply: 'Use' },
}

export function SomConverter({ actions, due }: {
  /** Where the dollar amount can go; a single unnamed action is just "apply". */
  actions: { label?: string; onApply: (usd: number) => void }[]
  /** Amount still to pay in dollars, shown as so'm. */
  due?: number
}) {
  const base = useBaseCurrency()
  const { usdRate } = useCurrency()
  const { language } = useLanguage()
  const [som, setSom] = useState('')
  if (base !== 'USD') return null
  const t = TEXT[language as keyof typeof TEXT] ?? TEXT.uz
  const usd = toBaseAmount(Number(som) || 0, 'UZS', usdRate)

  return (
    <div className="space-y-1.5 rounded-lg border border-gray-100 dark:border-gray-800 bg-gray-50 dark:bg-gray-800/40 px-3 py-2">
      <div className="flex items-center justify-between gap-2 text-xs text-gray-500 dark:text-gray-400">
        <span className="font-medium">{t.label}</span>
        <span className="tabular-nums">
          1 $ = {groupDigits(usdRate)}{due && due > 0 ? ` · ${groupDigits(Math.round(due * usdRate))} so'm` : ''}
        </span>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <NumberInput min={0} value={som} onChange={e => setSom(e.target.value)} placeholder="so'm" aria-label={t.label}
          className="h-8 w-36 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-2 text-right text-sm text-gray-900 dark:text-gray-100 tabular-nums outline-none focus:border-gray-400 dark:focus:border-gray-500" />
        <span className="text-sm font-medium tabular-nums text-gray-900 dark:text-gray-100">= ${usd.toFixed(2)}</span>
        <div className="ml-auto flex gap-1">
          {actions.map((a, i) => (
            <button key={i} type="button" disabled={usd <= 0} onClick={() => { a.onApply(usd); setSom('') }}
              className="h-8 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-2.5 text-xs font-medium text-gray-700 dark:text-gray-300 transition-colors hover:bg-gray-50 dark:hover:bg-gray-800 disabled:opacity-40">
              {a.label ?? t.apply}
            </button>
          ))}
        </div>
      </div>
    </div>
  )
}
