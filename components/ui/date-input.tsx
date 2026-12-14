'use client'

import { useEffect, useState, type InputHTMLAttributes } from 'react'
import { CalendarIcon } from 'lucide-react'
import { enUS, ru, uz } from '@daypicker/react/locale'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Calendar } from '@/components/ui/calendar'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { cn } from '@/lib/utils'

// Replacement for `<input type="date">`. The native control renders in the
// browser's locale (mm/dd/yyyy for en-US) and CSS cannot change that, so this
// shows a kk.oo.yyyy (dd.mm.yyyy) text field plus a calendar popover. The value
// API is the same as the native input: 'YYYY-MM-DD' in, and onChange receives
// an object with target.value = 'YYYY-MM-DD' ('' when cleared).

const LOCALES = { uz, ru, en: enUS }

type DateInputProps = Omit<InputHTMLAttributes<HTMLInputElement>, 'type' | 'value' | 'onChange' | 'min' | 'max' | 'size'> & {
  value?: string | null
  onChange?: (e: { target: { value: string } }) => void
  min?: string
  max?: string
}

function ymdToDmy(value: string | null | undefined): string {
  if (!value) return ''
  const [y, m, d] = value.split('-')
  return y && m && d ? `${d}.${m}.${y}` : ''
}

function ymdToDate(value: string | null | undefined): Date | undefined {
  if (!value) return undefined
  const d = new Date(`${value}T00:00:00`)
  return Number.isNaN(d.getTime()) ? undefined : d
}

function dateToYmd(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

/** Digits only -> dd.mm.yyyy with dots inserted as the user types. */
function maskDmy(raw: string): string {
  const digits = raw.replace(/\D/g, '').slice(0, 8)
  if (digits.length <= 2) return digits
  if (digits.length <= 4) return `${digits.slice(0, 2)}.${digits.slice(2)}`
  return `${digits.slice(0, 2)}.${digits.slice(2, 4)}.${digits.slice(4)}`
}

/** 'dd.mm.yyyy' -> 'YYYY-MM-DD', or null when it is not a real calendar date. */
function dmyToYmd(text: string): string | null {
  const m = /^(\d{2})\.(\d{2})\.(\d{4})$/.exec(text)
  if (!m) return null
  const day = Number(m[1]); const month = Number(m[2]); const year = Number(m[3])
  if (year < 1900 || month < 1 || month > 12 || day < 1) return null
  const dt = new Date(year, month - 1, day)
  if (dt.getFullYear() !== year || dt.getMonth() !== month - 1 || dt.getDate() !== day) return null
  return `${m[3]}-${m[2]}-${m[1]}`
}

// Layout classes belong to the wrapper (so `w-40`, `flex-1`... still size the
// whole control); everything else styles the text field.
const WRAPPER_CLASS = /^(?:[a-z0-9-]+:)*(?:w-|min-w-|max-w-|flex-|shrink|grow|basis-|col-span|self-|order-)/

function splitClass(className: string | undefined): { wrapper: string; input: string } {
  const wrapper: string[] = []
  const input: string[] = []
  for (const token of (className ?? '').split(/\s+/).filter(Boolean)) {
    if (WRAPPER_CLASS.test(token)) wrapper.push(token)
    else input.push(token)
  }
  return { wrapper: wrapper.join(' '), input: input.join(' ') }
}

export function DateInput({ value, onChange, min, max, className, disabled, placeholder, ...rest }: DateInputProps) {
  const { language } = useLanguage()
  const [text, setText] = useState(() => ymdToDmy(value))
  const [open, setOpen] = useState(false)
  const [invalid, setInvalid] = useState(false)

  // Follow the parent value (reset, picker selection, programmatic change).
  useEffect(() => {
    setText(prev => (dmyToYmd(prev) === (value || null) || (!value && prev === '') ? prev : ymdToDmy(value)))
    setInvalid(false)
  }, [value])

  const inRange = (ymd: string) => (!min || ymd >= min) && (!max || ymd <= max)

  function handleText(raw: string) {
    const masked = maskDmy(raw)
    setText(masked)
    if (masked === '') { setInvalid(false); if (value) onChange?.({ target: { value: '' } }); return }
    const ymd = dmyToYmd(masked)
    if (ymd && inRange(ymd)) {
      setInvalid(false)
      if (ymd !== value) onChange?.({ target: { value: ymd } })
    } else {
      setInvalid(masked.length === 10)
    }
  }

  function handleBlur() {
    // An incomplete / out-of-range entry snaps back to the last valid value.
    const ymd = dmyToYmd(text)
    if (text !== '' && !(ymd && inRange(ymd))) setText(ymdToDmy(value))
    setInvalid(false)
  }

  const { wrapper, input } = splitClass(className)
  const selected = ymdToDate(value)
  const minDate = ymdToDate(min)
  const maxDate = ymdToDate(max)

  return (
    <div className={cn('relative block', wrapper)}>
      <input
        {...rest}
        type="text"
        inputMode="numeric"
        autoComplete="off"
        maxLength={10}
        disabled={disabled}
        placeholder={placeholder ?? 'kk.oo.yyyy'}
        value={text}
        onChange={e => handleText(e.target.value)}
        onBlur={e => { handleBlur(); rest.onBlur?.(e) }}
        aria-invalid={invalid || undefined}
        className={cn(input, 'w-full pr-9', invalid && 'border-red-400 dark:border-red-500')}
      />
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          render={
            <button
              type="button"
              disabled={disabled}
              tabIndex={-1}
              aria-label="Kalendar"
              className="absolute inset-y-0 right-0 flex w-9 items-center justify-center text-gray-400 hover:text-gray-700 dark:text-gray-500 dark:hover:text-gray-200 disabled:opacity-40 transition-colors"
            />
          }
        >
          <CalendarIcon className="h-3.5 w-3.5" />
        </PopoverTrigger>
        <PopoverContent align="end" className="p-2">
          <Calendar
            captionLayout="dropdown"
            mode="single"
            locale={LOCALES[language]}
            selected={selected}
            defaultMonth={selected ?? maxDate ?? undefined}
            disabled={[...(minDate ? [{ before: minDate }] : []), ...(maxDate ? [{ after: maxDate }] : [])]}
            onSelect={date => {
              if (date) {
                const ymd = dateToYmd(date)
                setText(ymdToDmy(ymd))
                setInvalid(false)
                onChange?.({ target: { value: ymd } })
              }
              setOpen(false)
            }}
          />
        </PopoverContent>
      </Popover>
    </div>
  )
}
