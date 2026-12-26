'use client'

// Payment type of a manual sale: one way for the whole amount, or split.

import { NumberInput } from '@/components/ui/NumberInput'
import { useCurrency } from '@/lib/currency/CurrencyContext'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { numIn, paidSum, round2, type PaymentSplit } from '@/lib/manual-sale'
import { cn } from '@/lib/utils'

export type PayType = keyof PaymentSplit | 'mixed'
export type SplitText = Record<keyof PaymentSplit, string>
export const emptySplit: SplitText = { cash: '', card: '', transfer: '', debt: '' }

const KEYS = ['cash', 'card', 'transfer', 'debt'] as const

const DICT = {
  uz: { title: "To'lov turi", cash: 'Naqd', card: 'Karta', transfer: "O'tkazma", debt: 'Nasiya', mixed: 'Aralash', rest: 'Qoldi' },
  ru: { title: 'Тип оплаты', cash: 'Наличные', card: 'Карта', transfer: 'Перевод', debt: 'В долг', mixed: 'Смешанная', rest: 'Остаток' },
  en: { title: 'Payment', cash: 'Cash', card: 'Card', transfer: 'Transfer', debt: 'Credit', mixed: 'Mixed', rest: 'Left' },
}

export function splitNumbers(split: SplitText): PaymentSplit {
  const n = (v: string) => numIn(v) || 0
  return { cash: n(split.cash), card: n(split.card), transfer: n(split.transfer), debt: n(split.debt) }
}

export function splitFor(type: PayType, split: SplitText, total: number): PaymentSplit {
  if (type === 'mixed') return splitNumbers(split)
  return { cash: 0, card: 0, transfer: 0, debt: 0, [type]: total }
}

export function PayTypePicker({ type, onType, split, onSplit, total, canDebt }: {
  type: PayType
  onType: (t: PayType) => void
  split: SplitText
  onSplit: (s: SplitText) => void
  total: number
  /** A credit sale needs a customer and the right to sell on credit. */
  canDebt: boolean
}) {
  const { language } = useLanguage()
  const { formatPrice } = useCurrency()
  const tx = DICT[language] ?? DICT.uz
  const rest = round2(total - paidSum(splitNumbers(split)))

  return (
    <div>
      <span className="mb-1 block text-[13px] font-medium text-gray-700 dark:text-gray-300">{tx.title}</span>
      <div className="flex flex-wrap gap-1 rounded-xl bg-gray-100 p-1 dark:bg-gray-800">
        {([...KEYS, 'mixed'] as const).map(k => (
          <button key={k} type="button" onClick={() => onType(k)} aria-pressed={type === k} disabled={k === 'debt' && !canDebt}
            className={cn('flex-1 rounded-lg border px-2 py-1.5 text-[13px] font-medium transition-colors disabled:opacity-40',
              type === k ? 'border-gray-100 bg-white text-gray-900 shadow-sm dark:border-gray-700 dark:bg-gray-900 dark:text-gray-100' : 'border-transparent text-gray-600 dark:text-gray-400')}>
            {tx[k]}
          </button>
        ))}
      </div>
      {type === 'mixed' && (
        <div className="mt-2 space-y-1.5">
          {KEYS.filter(k => k !== 'debt' || canDebt).map(k => (
            <label key={k} className="flex items-center justify-between gap-2 text-sm text-gray-500 dark:text-gray-400">
              {tx[k]}
              <NumberInput value={split[k]} onChange={e => onSplit({ ...split, [k]: e.target.value })} placeholder="0"
                className="w-36 rounded-lg border border-gray-200 bg-white px-2 py-1.5 text-right text-sm tabular-nums outline-none focus:border-gray-400 dark:border-gray-700 dark:bg-gray-900 dark:focus:border-gray-500" />
            </label>
          ))}
          <p className={cn('text-right text-xs', Math.abs(rest) >= 0.005 ? 'text-red-600 dark:text-red-400' : 'text-gray-400')}>{tx.rest}: {formatPrice(rest)}</p>
        </div>
      )}
    </div>
  )
}
