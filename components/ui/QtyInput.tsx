'use client'

// Quantity field for numeric state (Map<id, number> carts etc.) that must
// accept fractional input ("1,5" kg). A plain controlled <input value={qty}>
// loses the separator while typing ("1." -> 1), so this keeps the typed text
// as a local draft and reports a number only once it is a valid quantity
// (> 0, max 3 decimals, see lib/qty.ts). On blur the draft snaps back to the
// committed value.

import { useState, type InputHTMLAttributes } from 'react'
import { NumberInput } from '@/components/ui/NumberInput'
import { cleanQtyInput, isValidQty, parseQty, roundQty } from '@/lib/qty'

type Props = Omit<InputHTMLAttributes<HTMLInputElement>, 'type' | 'value' | 'onChange'> & {
  value: number
  onValue: (qty: number) => void
}

export function QtyInput({ value, onValue, onBlur, onFocus, ...rest }: Props) {
  const [draft, setDraft] = useState<string | null>(null)
  const shown = draft ?? (value ? String(roundQty(value)) : '')

  return (
    <NumberInput
      inputMode="decimal"
      {...rest}
      value={shown}
      onFocus={e => { setDraft(value ? String(roundQty(value)) : ''); onFocus?.(e) }}
      onChange={e => {
        const s = cleanQtyInput(e.target.value)
        setDraft(s)
        const n = parseQty(s)
        if (isValidQty(n)) onValue(roundQty(n))
      }}
      onBlur={e => { setDraft(null); onBlur?.(e) }}
    />
  )
}
