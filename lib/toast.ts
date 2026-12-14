// Drop-in replacement for the old `sonner` `toast(...)` API, backed by the
// installed @coss/toast primitives (see components/ui/toast.tsx). Every call
// site in the app used a plain-string `toast.success(msg)` /
// `toast.error(msg)` / `toast.info(msg)` / `toast.warning(msg)` /
// `toast.loading(msg)`, optionally with a sonner-style `{ description,
// duration }` second argument (no toast.promise), so this thin wrapper maps
// 1:1 onto `toastManager.add`.
import type React from 'react'
import { toastManager } from '@/components/ui/toast'

type ToastType = 'success' | 'error' | 'info' | 'warning' | 'loading'

interface ToastOptions {
  description?: React.ReactNode
  duration?: number
}

// A write blocked by the period lock (DB error 'period_locked', migration
// 20261119000004) is shown as a readable sentence in the user's language,
// whatever text the calling page passed.
const PERIOD_LOCKED: Record<string, string> = {
  uz: "Bu sana yopilgan davrga tushadi. Hujjatni yopilmagan sana bilan kiriting yoki davrni oching (Sozlamalar → Do'kon).",
  ru: 'Дата попадает в закрытый период. Введите документ открытой датой или откройте период (Настройки → Магазин).',
  en: 'This date is in a locked period. Enter the document with an open date or unlock the period (Settings → Store).',
}
function readable(message: React.ReactNode): React.ReactNode {
  if (typeof message !== 'string' || !message.includes('period_locked')) return message
  let lang = 'uz'
  try { lang = window.localStorage.getItem('stylepro-language') || 'uz' } catch { /* default */ }
  return PERIOD_LOCKED[lang] ?? PERIOD_LOCKED.uz
}

function show(type: ToastType | undefined, message: React.ReactNode, options?: ToastOptions) {
  message = readable(message)
  return toastManager.add({
    title: message,
    type,
    description: options?.description,
    timeout: options?.duration,
  })
}

export const toast = Object.assign(
  (message: React.ReactNode, options?: ToastOptions) => show(undefined, message, options),
  {
    success: (message: React.ReactNode, options?: ToastOptions) => show('success', message, options),
    error: (message: React.ReactNode, options?: ToastOptions) => show('error', message, options),
    info: (message: React.ReactNode, options?: ToastOptions) => show('info', message, options),
    warning: (message: React.ReactNode, options?: ToastOptions) => show('warning', message, options),
    loading: (message: React.ReactNode, options?: ToastOptions) => show('loading', message, options),
    dismiss: (id?: string) => toastManager.close(id),
  },
)
