'use client'

import { useEffect } from 'react'

const PICKER_TYPES = new Set(['date', 'datetime-local', 'month', 'week', 'time'])

/**
 * Clicking anywhere on a native date / time field (the "01" of 01.11.2026, not
 * only the calendar icon) opens the browser picker. One document listener for
 * the whole app, so every page gets it without touching its inputs.
 */
export function DatePickerOnClick() {
  useEffect(() => {
    function onClick(e: MouseEvent) {
      const el = e.target
      if (!(el instanceof HTMLInputElement) || !PICKER_TYPES.has(el.type)) return
      if (el.disabled || el.readOnly) return
      try { el.showPicker?.() } catch { /* not allowed (e.g. cross-origin frame): keep the default behaviour */ }
    }
    document.addEventListener('click', onClick)
    return () => document.removeEventListener('click', onClick)
  }, [])
  return null
}
