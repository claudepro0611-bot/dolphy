'use client'

// Number field that shows digits grouped by thousands ("5 000 000") while the
// page keeps working with the plain value ("5000000"): onChange receives the
// event with e.target.value already stripped of the spaces, so existing
// handlers (Number(e.target.value), setX(e.target.value) ...) need no change.
// Drop-in for <input type="number"> / <input inputMode="decimal">.

import { forwardRef, useCallback, useLayoutEffect, useRef, type ChangeEvent, type InputHTMLAttributes } from 'react'

type Props = Omit<InputHTMLAttributes<HTMLInputElement>, 'type' | 'value'> & {
  value?: string | number | null
}

const GROUP = ' '

/** "5000000.5" -> "5 000 000.5" (separator kept as typed: '.' or ','). */
export function groupDigits(v: string | number | null | undefined): string {
  if (v === null || v === undefined) return ''
  if (typeof v === 'number' && !Number.isFinite(v)) return ''
  const s = String(v)
  const m = /^(-?)(\d*)([.,]\d*)?$/.exec(s)
  if (!m) return s
  const [, sign, int, frac = ''] = m
  return sign + int.replace(/\B(?=(\d{3})+(?!\d))/g, GROUP) + frac
}

/** Removes grouping whitespace (incl. the NBSP / narrow NBSP of Intl ru-RU). */
export function ungroupDigits(s: string): string {
  return s.replace(/[\s  ]/g, '')
}

const VALID = /^-?\d*([.,]\d*)?$/

export const NumberInput = forwardRef<HTMLInputElement, Props>(function NumberInput(
  { value, onChange, inputMode, ...rest },
  forwardedRef,
) {
  const innerRef = useRef<HTMLInputElement | null>(null)
  // Count of non-space characters left of the caret, restored after the
  // re-render puts the grouped text back (otherwise the caret jumps to the end).
  const caretRef = useRef<number | null>(null)
  const display = groupDigits(value)

  const setRef = useCallback((el: HTMLInputElement | null) => {
    innerRef.current = el
    if (typeof forwardedRef === 'function') forwardedRef(el)
    else if (forwardedRef) forwardedRef.current = el
  }, [forwardedRef])

  useLayoutEffect(() => {
    const el = innerRef.current
    const want = caretRef.current
    if (!el || want === null || document.activeElement !== el) return
    caretRef.current = null
    let seen = 0
    let pos = 0
    while (pos < el.value.length && seen < want) {
      if (!/[\s  ]/.test(el.value[pos])) seen++
      pos++
    }
    el.setSelectionRange(pos, pos)
  })

  function handleChange(e: ChangeEvent<HTMLInputElement>) {
    const el = e.target
    // ',' -> '.': every parser in the app accepts a dot (Number('1,5') is NaN).
    let raw = ungroupDigits(el.value).replace(',', '.')
    if (!VALID.test(raw)) {
      // Reject the keystroke: put the previous text back.
      el.value = display
      return
    }
    const caret = el.selectionStart ?? el.value.length
    let caretChars = ungroupDigits(el.value.slice(0, caret)).length
    // A leading 0 goes away as soon as another digit is typed: "0" + "5" -> "5", "010" -> "10" ("0.5" stays).
    const trimmed = raw.replace(/^(-?)0+(?=\d)/, '$1')
    if (trimmed !== raw) { caretChars = Math.max(0, caretChars - (raw.length - trimmed.length)); raw = trimmed }
    caretRef.current = caretChars
    // Handlers read e.target.value: hand them the plain number text. React
    // re-renders with the grouped `display` from the new state right after.
    el.value = raw
    onChange?.(e)
  }

  return (
    <input
      {...rest}
      ref={setRef}
      type="text"
      inputMode={inputMode ?? 'decimal'}
      autoComplete={rest.autoComplete ?? 'off'}
      value={display}
      onChange={handleChange}
    />
  )
})
