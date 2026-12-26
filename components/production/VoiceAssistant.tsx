'use client'

import { NumberInput } from '@/components/ui/NumberInput'
// Voice command assistant for the production module (Header mic button,
// Ctrl+M). Speech is recognised in the browser (Web Speech API, uz-UZ / ru-RU,
// lib/voice-prefs.ts) with a typed fallback; POST /api/voice-command turns the
// text into a structured draft (Claude, read-only). NOTHING is saved until the
// user presses "Tasdiqlash" (or says "ha" after pressing the mic on the card):
// documents are posted from the browser with the user's own session through
// the same RPCs and payload shapes as the "yangi" pages
// (prod_create_receipt / _sale / _transfer / _writeoff; FEFO lots are picked
// server-side), wrapped in useApprovalRetry. Questions are answered with
// RLS-scoped reads. Actions the user may not perform are not offered.
// Without an AI key (503 not_configured) or with the "Faqat mahalliy rejim"
// pref, the text is parsed in the browser (lib/voice-local.ts) instead.
// Retail firms: kirim (components/kirim/VoiceKirimCard.tsx), customer sale and
// customer payment (components/kirim/VoiceRetailCards.tsx). Customer payments
// in production go through prod_create_customer_payment (ProdPayCard).

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import Link from 'next/link'
import { Loader2, Mic, Plus, Square, Volume2, X } from 'lucide-react'
import { toast } from '@/lib/toast'
import { createClient } from '@/lib/supabase/client'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { useCurrency } from '@/lib/currency/CurrencyContext'
import { useSession } from '@/lib/session/SessionContext'
import { cn } from '@/lib/utils'
import { localYmd } from '@/lib/utils/date'
import { withDefaultPermissions, type PermissionKey, type Permissions } from '@/lib/permissions'
import type { TranslationKey } from '@/lib/i18n/translations'
import type { Json } from '@/lib/database.types'
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog'
import { SearchSelect } from '@/components/ui/SearchSelect'
import { useProductionEnabled } from '@/components/layout/useProdNotifications'
import { Segmented, prodFieldCls, prodLabelCls, secondaryBtnCls, useRememberedDefault } from '@/components/production/ProdKit'
import { useApprovalRetry, useProdErrorText } from '@/components/production/ControlKit'
import { useProdRefs, useWarehouseStock } from '@/components/production/useProdRefs'
import { useProdSuppliers } from '@/components/production/SupplierKit'
import { useProdCustomers } from '@/components/production/SalesKit'
import { defaultVatRate, useAccounting } from '@/components/production/AccountingKit'
import { looseFrom } from '@/lib/approvals'
import { fillText } from '@/lib/production-controls'
import { fetchAllRows } from '@/lib/supabase/helpers'
import {
  formatQty, localDateTimeToIso, nowHm, paymentMethodKey, parseDecimal, rangeToIsoBounds, round2, round3, unitKey, warehousesFor,
  PROD_PAYMENT_METHODS, PROD_STORAGE_TYPES, type ProdItem, type ProdPaymentMethod, type ProdWarehouse,
} from '@/lib/production'
import { parseCreditWarning } from '@/lib/sales'
import { WRITEOFF_REASONS, writeoffReasonKey, type WriteoffReason } from '@/lib/inventory'
import { VOICE_LANGS, speechRecognitionSupported, isIOS, isIOSNonSafari, useVoicePrefs, type VoiceLang } from '@/lib/voice-prefs'
import type { VoiceAction, VoiceCommand, VoiceErrorCode, VoiceResponse } from '@/lib/voice-command'
import { parseVoiceLocal, type LocalCatalog } from '@/lib/voice-local'
import { VoiceKirimCard, useRetailVoiceCatalog } from '@/components/kirim/VoiceKirimCard'
import { RetailPayCard, RetailSaleCard } from '@/components/kirim/VoiceRetailCards'
import { AccountSelect, useAccountChoice, useCashAccounts, useCashErrorText } from '@/components/production/CashKit'
import { BalanceValue } from '@/components/production/SalesKit'

const primaryCls = 'inline-flex h-9 items-center justify-center gap-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 dark:bg-gray-100 dark:hover:bg-white px-4 text-sm font-medium text-white dark:text-gray-900 transition-colors disabled:opacity-50 disabled:cursor-not-allowed'
const iconBtnCls = 'flex h-7 w-7 items-center justify-center rounded-lg text-gray-400 hover:text-red-600 dark:hover:text-red-400 transition-colors'

type DocAction = Extract<VoiceAction, { action: 'create_receipt' | 'create_sale' | 'create_transfer' | 'create_writeoff' }>
type PayAction = Extract<VoiceAction, { action: 'create_customer_payment' }>
type AskAction = Extract<VoiceAction, { action: 'ask_question' }>
type DocKind = DocAction['action']

const DOC_PERM: Record<DocKind, PermissionKey> = {
  create_receipt: 'prod_receipts',
  create_sale: 'prod_sales',
  create_transfer: 'prod_stock',
  create_writeoff: 'prod_stock',
}

const DOC_RPC: Record<DocKind, string> = {
  create_receipt: 'prod_create_receipt',
  create_sale: 'prod_create_sale',
  create_transfer: 'prod_create_transfer',
  create_writeoff: 'prod_create_writeoff',
}

const DOC_TABLE: Record<DocKind, string> = {
  create_receipt: 'prod_receipts',
  create_sale: 'prod_sales',
  create_transfer: 'prod_transfers',
  create_writeoff: 'prod_writeoffs',
}

const DOC_BASE: Record<DocKind, string> = {
  create_receipt: '/xom-ashyo-kirim',
  create_sale: '/zavod-sotuv',
  create_transfer: '/zavod-kochirish',
  create_writeoff: '/zavod-hisobdan-chiqarish',
}

const DOC_LABEL: Record<DocKind, TranslationKey> = {
  create_receipt: 'voice.actions.create_receipt',
  create_sale: 'voice.actions.create_sale',
  create_transfer: 'voice.actions.create_transfer',
  create_writeoff: 'voice.actions.create_writeoff',
}

/** Remembered warehouse defaults: the same keys as the "yangi" pages. */
const DOC_REMEMBER: Record<DocKind, string> = {
  create_receipt: 'receipt-warehouse',
  create_sale: 'sale-warehouse',
  create_transfer: 'transfer-from-warehouse',
  create_writeoff: 'writeoff-warehouse',
}

const ERROR_KEYS: Record<VoiceErrorCode, TranslationKey> = {
  unauthorized: 'voice.errors.unauthorized',
  bad_request: 'voice.errors.bad_request',
  not_configured: 'voice.errors.not_configured',
  refused: 'voice.errors.refused',
  max_tokens: 'voice.errors.max_tokens',
  parse_failed: 'voice.errors.parse_failed',
  ai_auth: 'voice.errors.ai_auth',
  ai_rate_limit: 'voice.errors.ai_rate_limit',
  ai_error: 'voice.errors.ai_error',
  catalog_failed: 'voice.errors.catalog_failed',
}

// ---------------------------------------------------------------------------
// Permissions

function usePermissionCheck() {
  const { profile } = useSession()
  return useMemo(() => {
    const isOwner = profile?.role === 'owner'
    const perms = withDefaultPermissions(profile?.permissions as Partial<Permissions> | null)
    return (k: PermissionKey) => isOwner || !!perms[k]
  }, [profile])
}

function askAllowed(can: (k: PermissionKey) => boolean, q: AskAction['question']): boolean {
  if (q === 'stock') return can('prod_stock')
  if (q === 'supplier_debt') return can('prod_suppliers') || can('prod_receipts')
  return can('prod_sales')
}

// ---------------------------------------------------------------------------
// Speech recognition (Web Speech API; not in lib.dom for every TS version)

interface SpeechAlt { transcript: string }
interface SpeechResultLike { isFinal: boolean; length: number; [i: number]: SpeechAlt }
interface SpeechEventLike { resultIndex: number; results: ArrayLike<SpeechResultLike> }
interface SpeechRec {
  lang: string
  interimResults: boolean
  continuous: boolean
  maxAlternatives: number
  start(): void
  stop(): void
  abort(): void
  onresult: ((e: SpeechEventLike) => void) | null
  onerror: ((e: { error: string }) => void) | null
  onend: (() => void) | null
}
type SpeechCtor = new () => SpeechRec

interface SpeechHandlers { onInterim?: (text: string) => void; onFinal: (text: string) => void; onError?: (code: string) => void }

/** Listening ends after this much silence (owner asked for 5 s instead of Chrome's ~1 s). */
const SILENCE_MS = 5000
/** Hard cap for one listening session. */
const MAX_LISTEN_MS = 60000

function useSpeech(lang: VoiceLang) {
  const recRef = useRef<SpeechRec | null>(null)
  // Lets the error handler restart recognition in another language.
  const startRef = useRef<((h: SpeechHandlers, langOverride?: string) => void) | null>(null)
  const [listening, setListening] = useState(false)
  const [supported, setSupported] = useState(true)
  useEffect(() => { setSupported(speechRecognitionSupported()) }, [])
  useEffect(() => () => { recRef.current?.abort() }, [])

  // One listening session may span several recognizer instances: Chrome ends a
  // recognition on its own after ~1 s of quiet, so we restart it until the
  // speaker has been silent for SILENCE_MS (or MAX_MS has passed).
  const sessionRef = useRef<{ manual: boolean } | null>(null)
  const stop = useCallback(() => {
    if (sessionRef.current) sessionRef.current.manual = true
    recRef.current?.stop()
  }, [])

  const start = useCallback((h: SpeechHandlers, langOverride?: string) => {
    const w = window as unknown as { SpeechRecognition?: SpeechCtor; webkitSpeechRecognition?: SpeechCtor }
    const Ctor = w.SpeechRecognition ?? w.webkitSpeechRecognition
    if (!Ctor) { h.onError?.('unsupported'); return }
    recRef.current?.abort()
    const useLang = langOverride ?? lang
    const session = { manual: false }
    sessionRef.current = session
    const startedAt = Date.now()
    let lastActivity = startedAt
    let finalText = ''
    let hadError = false
    let finished = false
    const finish = () => {
      if (finished) return
      finished = true
      clearInterval(watch)
      if (sessionRef.current === session) sessionRef.current = null
      setListening(false)
      if (finalText.trim()) h.onFinal(finalText.trim())
      else if (!hadError) h.onError?.('no-speech')
    }
    const watch = setInterval(() => {
      const now = Date.now()
      if (now - lastActivity >= SILENCE_MS || now - startedAt >= MAX_LISTEN_MS) {
        session.manual = true
        recRef.current?.stop()
      }
    }, 250)

    const run = () => {
      const rec = new Ctor()
      rec.lang = useLang
      rec.interimResults = true
      rec.continuous = true
      rec.maxAlternatives = 1
      rec.onresult = e => {
        let interim = ''
        for (let i = e.resultIndex; i < e.results.length; i++) {
          const r = e.results[i]
          if (r.isFinal) finalText += `${r[0]?.transcript ?? ''} `
          else interim += r[0]?.transcript ?? ''
        }
        lastActivity = Date.now()
        h.onInterim?.(`${finalText}${interim}`.trim())
      }
      rec.onerror = e => {
        // Silence and aborts are handled by the session timer / restart logic.
        if (e.error === 'aborted' || e.error === 'no-speech') return
        // Some Chrome builds have no Uzbek model: retry in Russian instead of failing.
        if (e.error === 'language-not-supported' && useLang !== 'ru-RU') {
          finished = true
          clearInterval(watch)
          recRef.current = null
          setListening(false)
          setTimeout(() => startRef.current?.(h, 'ru-RU'), 0)
          return
        }
        hadError = true
        session.manual = true
        h.onError?.(e.error)
      }
      rec.onend = () => {
        if (recRef.current === rec) recRef.current = null
        if (finished) return
        const quietFor = Date.now() - lastActivity
        if (!session.manual && !hadError && quietFor < SILENCE_MS && Date.now() - startedAt < MAX_LISTEN_MS) {
          run() // ended early: keep listening
          return
        }
        finish()
      }
      recRef.current = rec
      try {
        rec.start()
        setListening(true)
      } catch {
        recRef.current = null
        hadError = true
        h.onError?.('generic')
        finish()
      }
    }
    run()
  }, [lang])

  useEffect(() => { startRef.current = start }, [start])

  return { supported, listening, start, stop }
}

function speechErrorKey(code: string): TranslationKey {
  if (code === 'not-allowed' || code === 'service-not-allowed') {
    if (isIOSNonSafari()) return 'voice.speechErrors.iosBrowser'
    if (isIOS()) return code === 'service-not-allowed' ? 'voice.speechErrors.iosDictation' : 'voice.speechErrors.notAllowed'
    return 'voice.speechErrors.notAllowed'
  }
  if (code === 'no-speech') return 'voice.speechErrors.noSpeech'
  if (code === 'network') return 'voice.speechErrors.network'
  if (code === 'language-not-supported') return 'voice.speechErrors.language'
  if (code === 'unsupported') return 'voice.noSpeech'
  return 'voice.speechErrors.generic'
}

const normSpoken = (s: string) => s.toLowerCase().replace(/[ʻʼ'`‘’]/g, "'").replace(/[.,!?]/g, ' ').replace(/\s+/g, ' ').trim()
const YES = ['ha', 'xa', 'haa', 'ha ha', 'tasdiqla', 'tasdiqlash', 'tasdiqlayman', 'mayli', 'saqla', 'да', 'подтвердить', 'подтверждаю', 'yes', 'ok', 'ок', 'ха']
const NO = ["yo'q", 'yoq', 'yuq', 'bekor', 'bekor qil', 'bekor qilish', 'нет', 'отмена', 'отменить', 'no', 'cancel', 'йўқ', 'йук']

function yesNo(text: string): 'yes' | 'no' | null {
  const s = normSpoken(text)
  if (NO.some(w => s === w || s.startsWith(`${w} `))) return 'no'
  if (YES.some(w => s === w || s.startsWith(`${w} `))) return 'yes'
  return null
}

function speak(text: string, lang: VoiceLang) {
  try {
    if (!('speechSynthesis' in window)) return
    window.speechSynthesis.cancel()
    const u = new SpeechSynthesisUtterance(text)
    u.lang = lang
    window.speechSynthesis.speak(u)
  } catch {
    // speech synthesis unavailable
  }
}

// ---------------------------------------------------------------------------
// Entry point: Header button + Ctrl+M
//
// Production firms / the add-on: the production assistant (unchanged).
// Retail firms: "do'kon kirim" for users with the retail 'kirim' permission
// (owner always). A retail firm with the add-on gets a mode toggle when the
// user may use both.

type VoiceMode = 'production' | 'retail'

export function VoiceAssistant() {
  const { t } = useLanguage()
  const enabled = useProductionEnabled()
  const { company, isSuperAdmin } = useSession()
  const can = usePermissionCheck()
  const prodAllowed = enabled && (can('prod_receipts') || can('prod_sales') || can('prod_stock'))
  // Retail: kirim, sale ('pos') or customer payment ('nasiya'); owner always.
  const retailAllowed = !isSuperAdmin && !!company?.modules.retail && (can('kirim') || can('pos') || can('nasiya'))
  const allowed = prodAllowed || retailAllowed
  const [open, setOpen] = useState(false)

  useEffect(() => {
    if (!allowed) return
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'm') {
        e.preventDefault()
        setOpen(v => !v)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [allowed])

  if (!allowed) return null

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        title={t('voice.open')}
        aria-label={t('voice.open')}
        className="flex h-8 w-8 items-center justify-center rounded-md hover:bg-gray-100 dark:hover:bg-gray-800 transition-colors"
      >
        <Mic className="h-4 w-4 text-gray-500 dark:text-gray-400" />
      </button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="top-[8%] translate-y-0 gap-0 p-0 sm:max-w-2xl overflow-hidden bg-white dark:bg-gray-900">
          <DialogTitle className="sr-only">{t('voice.title')}</DialogTitle>
          {open && <VoiceRoot can={can} prodAllowed={prodAllowed} retailAllowed={retailAllowed} onClose={() => setOpen(false)} />}
        </DialogContent>
      </Dialog>
    </>
  )
}

function VoiceRoot({ can, prodAllowed, retailAllowed, onClose }: {
  can: (k: PermissionKey) => boolean
  prodAllowed: boolean
  retailAllowed: boolean
  onClose: () => void
}) {
  const { t } = useLanguage()
  const [mode, setMode] = useState<VoiceMode>(prodAllowed ? 'production' : 'retail')
  const toggle = prodAllowed && retailAllowed ? (
    <div className="flex shrink-0 items-center rounded-lg bg-gray-100 dark:bg-gray-800 p-0.5">
      {(['retail', 'production'] as const).map(m => (
        <button
          key={m}
          type="button"
          onClick={() => setMode(m)}
          className={cn(
            'rounded-md border px-2.5 py-1 text-xs font-medium transition-colors',
            mode === m
              ? 'bg-blue-600 dark:bg-blue-500 shadow-sm border-blue-600 dark:border-blue-500 text-white dark:text-white'
              : 'border-transparent text-gray-500 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100',
          )}
        >
          {t(m === 'retail' ? 'voice.modeRetail' : 'voice.modeProduction')}
        </button>
      ))}
    </div>
  ) : null
  return mode === 'production'
    ? <VoicePanel key="production" can={can} onClose={onClose} modeSwitch={toggle} />
    : <RetailVoicePanel key="retail" can={can} onClose={onClose} modeSwitch={toggle} />
}

// ---------------------------------------------------------------------------
// Understanding: the AI route first; the key-less local parser
// (lib/voice-local.ts) when the route answers 503 not_configured or the
// "Faqat mahalliy rejim" pref is on. A configured key is used automatically.

function useUnderstand(mode: VoiceMode, catalog: LocalCatalog | null, localOnly: boolean) {
  const { t } = useLanguage()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [result, setResult] = useState<VoiceCommand | null>(null)
  const [local, setLocal] = useState(false)
  const [runId, setRunId] = useState(0)
  // Text waiting for the catalog (local parse right after opening).
  const [pending, setPending] = useState<string | null>(null)
  const catalogRef = useRef(catalog)
  useEffect(() => { catalogRef.current = catalog })

  const runLocal = useCallback((q: string) => {
    const cat = catalogRef.current
    if (!cat) { setPending(q); return }
    setPending(null)
    setResult(parseVoiceLocal(q, cat, mode === 'retail' ? { defaultAction: 'create_receipt' } : {}))
    setLocal(true)
    setRunId(n => n + 1)
    setBusy(false)
  }, [mode])

  useEffect(() => { if (pending !== null && catalog) runLocal(pending) }, [pending, catalog, runLocal])

  const understand = useCallback(async (q: string) => {
    setBusy(true)
    setError('')
    setResult(null)
    if (!localOnly) {
      // Any failure of the AI route (no key, network, a login redirect /
      // HTML body, 5xx, AI errors) falls back to the local parser; only an
      // expired session (401 / 'unauthorized') is shown as an error.
      let res: Response | null = null
      try {
        res = await fetch('/api/voice-command', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: q, mode }),
          redirect: 'manual',
        })
      } catch {
        res = null
      }
      const redirected = !!res && (res.redirected || res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400))
      const json = res && !redirected
        ? (await res.json().catch(() => null)) as VoiceResponse | null
        : null
      if (res?.ok && json && 'result' in json) {
        setResult(json.result)
        setLocal(false)
        setRunId(n => n + 1)
        setBusy(false)
        return
      }
      if (res?.status === 401 || (json && 'error' in json && json.error === 'unauthorized')) {
        setError(t(ERROR_KEYS.unauthorized))
        setBusy(false)
        return
      }
    }
    runLocal(q)
  }, [localOnly, mode, runLocal, t])

  const clear = useCallback(() => { setResult(null); setError(''); setPending(null) }, [])

  return { busy, error, setError, result, local, runId, understand, clear }
}

type Speech = ReturnType<typeof useSpeech>

const LANG_SHORT: Record<VoiceLang, string> = { 'uz-UZ': 'UZ', 'ru-RU': 'RU', 'en-US': 'EN' }

/** Speech language for the microphone (saved per browser, same as Settings > Interface). */
function VoiceLangSwitch({ disabled }: { disabled: boolean }) {
  const { t } = useLanguage()
  const [prefs, update] = useVoicePrefs()
  return (
    <div role="radiogroup" aria-label={t('voice.prefs.lang')} className="inline-flex rounded-lg bg-gray-50 dark:bg-gray-800 p-0.5">
      {VOICE_LANGS.map(l => (
        <button
          key={l}
          type="button"
          role="radio"
          aria-checked={prefs.lang === l}
          disabled={disabled}
          onClick={() => update({ lang: l })}
          className={cn(
            'rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors disabled:opacity-50',
            prefs.lang === l
              ? 'bg-blue-600 dark:bg-blue-500 shadow-sm border border-blue-600 dark:border-blue-500 text-white dark:text-white'
              : 'border border-transparent text-gray-500 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100',
          )}
        >
          {LANG_SHORT[l]}
        </button>
      ))}
    </div>
  )
}

function VoiceInputSection({ speech, text, setText, busy, error, setError, hasResult, local, placeholder, modeSwitch, onUnderstand, onReset }: {
  speech: Speech
  text: string
  setText: (s: string) => void
  busy: boolean
  error: string
  setError: (s: string) => void
  hasResult: boolean
  local: boolean
  placeholder: string
  modeSwitch: ReactNode
  onUnderstand: () => void
  onReset: () => void
}) {
  const { t } = useLanguage()

  function record() {
    setError('')
    speech.start({
      onInterim: s => setText(s),
      onFinal: s => setText(s),
      onError: code => setError(t(speechErrorKey(code))),
    })
  }

  return (
    <>
      <div className="flex items-start justify-between gap-3 border-b border-gray-100 dark:border-gray-800 px-5 py-4">
        <div>
          <p className="text-sm font-semibold text-gray-900 dark:text-gray-100">{t('voice.title')}</p>
          <p className="mt-0.5 text-[12px] text-gray-500 dark:text-gray-400">{t('voice.subtitle')}</p>
        </div>
        <div className="flex shrink-0 flex-col items-end gap-2">
          {modeSwitch}
          <VoiceLangSwitch disabled={speech.listening} />
        </div>
      </div>

      <div className="space-y-3 px-5 py-4">
        {!speech.supported && (
          <p className="rounded-lg border border-amber-200 dark:border-amber-900 bg-amber-50 dark:bg-amber-500/10 px-3 py-2 text-[13px] text-amber-800 dark:text-amber-300">
            {t('voice.noSpeech')}
          </p>
        )}
        <div className="flex items-start gap-2">
          {speech.supported && (
            <button
              type="button"
              onClick={() => (speech.listening ? speech.stop() : record())}
              title={speech.listening ? t('voice.stop') : t('voice.record')}
              aria-label={speech.listening ? t('voice.stop') : t('voice.record')}
              className={cn(
                'flex h-[72px] w-12 shrink-0 items-center justify-center rounded-lg border transition-colors',
                speech.listening
                  ? 'border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-500/10 text-red-600 dark:text-red-400'
                  : 'border-gray-200 dark:border-gray-700 text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800',
              )}
            >
              {speech.listening ? <Square className="h-4 w-4" /> : <Mic className="h-5 w-5" />}
            </button>
          )}
          <textarea
            autoFocus
            value={text}
            onChange={e => setText(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); onUnderstand() }
            }}
            rows={2}
            maxLength={1000}
            placeholder={speech.listening ? t('voice.listening') : placeholder}
            className={cn(prodFieldCls, 'h-[72px] resize-none py-2')}
          />
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="flex flex-wrap items-center gap-2 text-[12px] text-gray-400 dark:text-gray-500">
            {speech.listening ? t('voice.listening') : t('voice.hint')}
            {local && (
              <span title={t('voice.localModeHint')} className="rounded-full bg-gray-100 dark:bg-gray-800 px-2 py-0.5 text-xs text-gray-600 dark:text-gray-400">
                {t('voice.localMode')}
              </span>
            )}
          </span>
          <div className="flex items-center gap-2">
            {hasResult && (
              <button type="button" onClick={onReset} className={secondaryBtnCls}>{t('voice.again')}</button>
            )}
            <button type="button" onClick={onUnderstand} disabled={!text.trim() || busy} className={primaryCls}>
              {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              {busy ? t('voice.thinking') : t('voice.understand')}
            </button>
          </div>
        </div>
        {error && (
          <p role="alert" className="rounded-lg border border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-500/10 px-3 py-2 text-[13px] text-red-700 dark:text-red-400">
            {error}
          </p>
        )}
      </div>
    </>
  )
}

// ---------------------------------------------------------------------------

interface VoiceRefs {
  items: ProdItem[]
  itemById: Map<string, ProdItem>
  warehouses: ProdWarehouse[]
  suppliers: { id: string; name: string; isActive: boolean; debt: number }[]
  customers: { id: string; name: string; isActive: boolean; balance: number; vatPayer: boolean }[]
  loading: boolean
}

function VoicePanel({ can, onClose, modeSwitch }: { can: (k: PermissionKey) => boolean; onClose: () => void; modeSwitch: ReactNode }) {
  const { t } = useLanguage()
  const [prefs] = useVoicePrefs()
  const speech = useSpeech(prefs.lang)
  const { items, warehouses, itemById, loading: refsLoading } = useProdRefs()
  const { suppliers, loading: suppliersLoading } = useProdSuppliers()
  const { customers, loading: customersLoading } = useProdCustomers()
  const refsAllLoading = refsLoading || suppliersLoading || customersLoading
  const refs: VoiceRefs = { items, itemById, warehouses, suppliers, customers, loading: refsAllLoading }

  const localCatalog = useMemo<LocalCatalog | null>(() => (refsAllLoading ? null : {
    items: items.filter(i => i.isActive).map(i => ({ id: i.id, name: i.name, sku: i.sku, barcodes: [i.barcode], unit: i.unit, aliases: i.aliases })),
    suppliers: suppliers.filter(s => s.isActive).map(s => ({ id: s.id, name: s.name })),
    customers: customers.filter(c => c.isActive).map(c => ({ id: c.id, name: c.name })),
    warehouses: warehouses.filter(w => w.isActive).map(w => ({ id: w.id, name: w.name })),
  }), [refsAllLoading, items, suppliers, customers, warehouses])

  const [text, setText] = useState('')
  const u = useUnderstand('production', localCatalog, prefs.localOnly)
  const { result, runId } = u

  function understand() {
    const q = text.trim()
    if (!q || u.busy) return
    if (speech.listening) speech.stop()
    void u.understand(q)
  }

  function reset() {
    u.clear()
    setText('')
  }

  const cmd = result?.command

  return (
    <div className="max-h-[84vh] overflow-y-auto">
      <VoiceInputSection
        speech={speech}
        text={text}
        setText={setText}
        busy={u.busy}
        error={u.error}
        setError={u.setError}
        hasResult={!!result}
        local={prefs.localOnly || (!!result && u.local)}
        placeholder={t('voice.placeholder')}
        modeSwitch={modeSwitch}
        onUnderstand={understand}
        onReset={reset}
      />

      {result && cmd && (
        <div className="border-t border-gray-100 dark:border-gray-800 px-5 py-4">
          {cmd.action === 'unknown' ? (
            <p className="text-[13px] text-gray-700 dark:text-gray-300">{cmd.message || t('voice.unknown')}</p>
          ) : cmd.action === 'ask_question' ? (
            askAllowed(can, cmd.question)
              ? <AnswerCard key={runId} command={cmd} refs={refs} lang={prefs.lang} speakOn={prefs.speak} />
              : <NoPermission />
          ) : cmd.action === 'create_customer_payment' ? (
            can('prod_customer_payments')
              ? <ProdPayCard key={runId} command={cmd} missing={result.missing} confidence={result.confidence} refs={refs} onCancel={reset} onClose={onClose} />
              : <NoPermission />
          ) : can(DOC_PERM[cmd.action]) ? (
            <DocCard
              key={runId}
              command={cmd}
              missing={result.missing}
              confidence={result.confidence}
              refs={refs}
              lang={prefs.lang}
              onCancel={reset}
              onClose={onClose}
            />
          ) : <NoPermission />}
        </div>
      )}
    </div>
  )
}

/** Retail (do'kon): kirim (stock_in, like /kirim), customer sale (create_manual_sale) and customer payment. */
function RetailVoicePanel({ can, onClose, modeSwitch }: { can: (k: PermissionKey) => boolean; onClose: () => void; modeSwitch: ReactNode }) {
  const { t } = useLanguage()
  const [prefs] = useVoicePrefs()
  const speech = useSpeech(prefs.lang)
  const catalog = useRetailVoiceCatalog(true)
  const [text, setText] = useState('')
  const u = useUnderstand('retail', catalog.local, prefs.localOnly)
  const { result, runId } = u

  function understand() {
    const q = text.trim()
    if (!q || u.busy) return
    if (speech.listening) speech.stop()
    void u.understand(q)
  }

  function reset() {
    u.clear()
    setText('')
  }

  const cmd = result?.command

  return (
    <div className="max-h-[84vh] overflow-y-auto">
      <VoiceInputSection
        speech={speech}
        text={text}
        setText={setText}
        busy={u.busy}
        error={u.error}
        setError={u.setError}
        hasResult={!!result}
        local={prefs.localOnly || (!!result && u.local)}
        placeholder={t('voiceExtra.retailPlaceholder')}
        modeSwitch={modeSwitch}
        onUnderstand={understand}
        onReset={reset}
      />

      {result && cmd && (
        <div className="border-t border-gray-100 dark:border-gray-800 px-5 py-4">
          {cmd.action === 'unknown' ? (
            <p className="text-[13px] text-gray-700 dark:text-gray-300">{cmd.message || t('voice.unknown')}</p>
          ) : cmd.action !== 'create_receipt' && cmd.action !== 'create_sale' && cmd.action !== 'create_customer_payment' ? (
            <p className="text-[13px] text-gray-700 dark:text-gray-300">{t('voiceExtra.retailOnly')}</p>
          ) : catalog.loading ? (
            <p className="flex items-center gap-2 text-[13px] text-gray-500 dark:text-gray-400">
              <Loader2 className="h-3.5 w-3.5 animate-spin" /> {t('voice.retail.loading')}
            </p>
          ) : cmd.action === 'create_customer_payment' ? (
            <RetailPayCard key={runId} command={cmd} missing={result.missing} confidence={result.confidence} onCancel={reset} onClose={onClose} />
          ) : cmd.action === 'create_sale' ? (
            <RetailSaleCard key={runId} command={cmd} missing={result.missing} confidence={result.confidence} catalog={catalog} onCancel={reset} onClose={onClose} />
          ) : !can('kirim') ? <NoPermission /> : (
            <VoiceKirimCard
              key={runId}
              command={cmd}
              missing={result.missing}
              confidence={result.confidence}
              catalog={catalog}
              onCancel={reset}
              onClose={onClose}
            />
          )}
        </div>
      )}
    </div>
  )
}

function NoPermission() {
  const { t } = useLanguage()
  return <p className="text-[13px] text-amber-700 dark:text-amber-400">{t('voice.card.noPermission')}</p>
}

// ---------------------------------------------------------------------------
// Document confirmation card

interface DraftLine { key: string; itemId: string; heard: string; qty: string; price: string }

let lineSeq = 0
const nextKey = () => `l${++lineSeq}`
const numOf = (v: string) => {
  const s = v.replace(',', '.').replace(/\s/g, '')
  if (!s) return NaN
  const n = Number(s)
  return Number.isFinite(n) ? n : NaN
}

function initialLines(c: DocAction): DraftLine[] {
  return c.lines.map(l => ({
    key: nextKey(),
    itemId: l.item_id ?? '',
    heard: l.item_name_heard,
    qty: l.qty !== null ? String(l.qty) : '',
    price: 'price' in l && l.price !== null ? String(l.price) : '',
  }))
}

/** Last posted price of each item (receipts: receipt lines, sales: sale lines). */
function useLastPrices(kind: DocKind, itemIds: string[]) {
  const [prices, setPrices] = useState<Map<string, number | null>>(new Map())
  const key = [...new Set(itemIds.filter(Boolean))].sort().join('|')
  useEffect(() => {
    if (kind !== 'create_receipt' && kind !== 'create_sale') return
    const ids = key ? key.split('|') : []
    const todo = ids.filter(id => !prices.has(id))
    if (todo.length === 0) return
    let alive = true
    const supabase = createClient()
    Promise.all(todo.map(async id => {
      if (kind === 'create_receipt') {
        const { data, error } = await looseFrom(supabase, 'prod_receipts')
          .select('doc_date, prod_receipt_items!inner(price, item_id)')
          .eq('status', 'posted')
          .eq('prod_receipt_items.item_id', id)
          .order('doc_date', { ascending: false })
          .limit(1)
        const row = !error && Array.isArray(data) ? (data[0] as { prod_receipt_items?: { price?: number }[] } | undefined) : undefined
        const p = row?.prod_receipt_items?.[0]?.price
        return [id, p == null || !Number.isFinite(Number(p)) ? null : Number(p)] as const
      }
      const { data, error } = await looseFrom(supabase, 'prod_sales_lines_v')
        .select('price, doc_date')
        .eq('item_id', id)
        .eq('row_kind', 'sale')
        .order('doc_date', { ascending: false })
        .limit(1)
      const row = !error && Array.isArray(data) ? (data[0] as { price?: number | null } | undefined) : undefined
      return [id, row?.price == null || !Number.isFinite(Number(row.price)) ? null : Number(row.price)] as const
    })).then(pairs => {
      if (!alive) return
      setPrices(prev => {
        const next = new Map(prev)
        for (const [id, p] of pairs) next.set(id, p)
        return next
      })
    }).catch(() => {})
    return () => { alive = false }
  }, [kind, key]) // eslint-disable-line react-hooks/exhaustive-deps
  return prices
}

interface Saved { kind: DocKind; id: string | null; number: number | null }

function DocCard({ command, missing, confidence, refs, lang, onCancel, onClose }: {
  command: DocAction
  missing: string[]
  confidence: number
  refs: VoiceRefs
  lang: VoiceLang
  onCancel: () => void
  onClose: () => void
}) {
  const { t } = useLanguage()
  const { formatPrice } = useCurrency()
  const approval = useApprovalRetry()
  const errorText = useProdErrorText()
  const accounting = useAccounting()
  const speech = useSpeech(lang)
  const kind = command.action

  const [warehouseId, setWarehouseIdState] = useState(
    command.action === 'create_transfer' ? command.from_warehouse_id ?? '' : command.warehouse_id ?? '')
  const [toWarehouseId, setToWarehouseIdState] = useState(command.action === 'create_transfer' ? command.to_warehouse_id ?? '' : '')
  const [supplierId, setSupplierId] = useState(command.action === 'create_receipt' ? command.supplier_id ?? '' : '')
  const [customerId, setCustomerId] = useState(command.action === 'create_sale' ? command.customer_id ?? '' : '')
  const [reason, setReason] = useState<WriteoffReason>(command.action === 'create_writeoff' ? command.reason : 'spoiled')
  const [lines, setLines] = useState<DraftLine[]>(() => initialLines(command))
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState<Saved | null>(null)
  const [voiceHint, setVoiceHint] = useState('')
  const heardName = command.action === 'create_receipt' ? command.supplier_name_heard
    : command.action === 'create_sale' ? command.customer_name_heard : null

  const setWarehouseId = useCallback((id: string) => setWarehouseIdState(id), [])
  const setToWarehouseId = useCallback((id: string) => setToWarehouseIdState(id), [])

  const activeWarehouses = refs.warehouses.filter(w => w.isActive)
  const allowedWarehouses = kind === 'create_sale' ? warehousesFor(refs.warehouses, [...PROD_STORAGE_TYPES]) : activeWarehouses
  const rememberMain = useRememberedDefault(DOC_REMEMBER[kind], allowedWarehouses.map(w => w.id), warehouseId, setWarehouseId)
  const rememberTo = useRememberedDefault('transfer-to-warehouse', kind === 'create_transfer' ? activeWarehouses.map(w => w.id) : [], toWarehouseId, setToWarehouseId)

  const sourceId = allowedWarehouses.some(w => w.id === warehouseId) ? warehouseId : ''
  const needsStock = kind !== 'create_receipt'
  const { stock } = useWarehouseStock(needsStock ? sourceId : '')
  const lastPrices = useLastPrices(kind, lines.map(l => l.itemId))
  const hasPrice = kind === 'create_receipt' || kind === 'create_sale'

  const customer = refs.customers.find(c => c.id === customerId)
  const supplierOptions = useMemo(() => [
    { value: '', label: t('voice.card.noSupplier') },
    ...refs.suppliers.filter(s => s.isActive).map(s => ({ value: s.id, label: s.name })),
  ], [refs.suppliers, t])
  const customerOptions = useMemo(() => refs.customers.filter(c => c.isActive).map(c => ({ value: c.id, label: c.name })), [refs.customers])
  const itemOptions = refs.items.filter(i => i.isActive).map(i => {
    const unit = t(unitKey(i.unit))
    const s = needsStock && sourceId ? stock.get(i.id)?.qty ?? 0 : null
    return { value: i.id, label: i.name, sublabel: s === null ? unit : `${formatQty(s)} ${unit}` }
  })

  const computed = lines.map(l => {
    const item = refs.itemById.get(l.itemId)
    const qty = round3(numOf(l.qty))
    const priceRaw = numOf(l.price)
    const priceEmpty = l.price.trim() === ''
    const priceValid = kind === 'create_receipt'
      ? !priceEmpty && Number.isFinite(priceRaw) && priceRaw >= 0
      : priceEmpty || (Number.isFinite(priceRaw) && priceRaw >= 0)
    const available = stock.get(l.itemId)?.qty ?? 0
    const over = needsStock && !!sourceId && qty > available
    return { ...l, qtyRaw: l.qty, item, qty, priceNum: Number.isFinite(priceRaw) ? round2(priceRaw) : 0, priceEmpty, priceValid, available, over }
  })
  const total = hasPrice ? round2(computed.reduce((s, c) => s + (c.qty > 0 ? c.qty * c.priceNum : 0), 0)) : 0
  const ids = computed.map(c => c.itemId).filter(Boolean)
  const duplicate = new Set(ids).size !== ids.length

  const problems: string[] = []
  if (kind === 'create_transfer') {
    if (!sourceId) problems.push(t('voice.need.fromWarehouse'))
    if (!toWarehouseId) problems.push(t('voice.need.toWarehouse'))
    if (sourceId && sourceId === toWarehouseId) problems.push(t('voice.need.same'))
  } else if (!sourceId) problems.push(t('voice.need.warehouse'))
  if (kind === 'create_sale' && !customer) problems.push(t('voice.need.customer'))
  if (computed.length === 0) problems.push(t('voice.need.lines'))
  if (computed.some(c => !c.item)) problems.push(t('voice.need.item'))
  if (computed.some(c => !(c.qty > 0))) problems.push(t('voice.need.qty'))
  if (hasPrice && computed.some(c => !c.priceValid)) problems.push(t('voice.need.price'))
  if (computed.some(c => c.over)) problems.push(t('voice.need.overStock'))
  if (duplicate) problems.push(t('voice.need.duplicate'))
  const valid = problems.length === 0

  function patchLine(key: string, patch: Partial<DraftLine>) {
    setLines(prev => prev.map(l => (l.key === key ? { ...l, ...patch } : l)))
  }

  function buildPayload(): Record<string, Json | undefined> {
    const docDate = localDateTimeToIso(localYmd(), nowHm())
    if (kind === 'create_receipt') {
      const vatOn = accounting.available
      return {
        doc_date: docDate,
        warehouse_id: sourceId,
        supplier_id: supplierId || null,
        supplier_name: null,
        note: null,
        ...(vatOn ? { prices_include_vat: false } : {}),
        items: computed.map(c => ({
          item_id: c.itemId,
          qty: round3(c.qty),
          price: round2(c.priceNum),
          ...(vatOn ? { vat_rate: defaultVatRate(accounting.settings.vatPayer) } : {}),
        })),
      }
    }
    if (kind === 'create_sale') {
      return {
        doc_date: docDate,
        customer_id: customerId,
        warehouse_id: sourceId,
        price_list_id: null,
        // Same default as the sale form: 12% for VAT-payer customers.
        vat_rate: customer?.vatPayer ? 12 : 0,
        vehicle_no: null,
        driver: null,
        note: null,
        items: computed.map(c => ({
          item_id: c.itemId,
          qty: c.qty,
          // Omitted = the server resolves it from the price lists.
          ...(!c.priceEmpty ? { price: c.priceNum } : {}),
          discount_pct: 0,
          lots: undefined,
        })),
      }
    }
    if (kind === 'create_transfer') {
      return {
        doc_date: docDate,
        from_warehouse_id: sourceId,
        to_warehouse_id: toWarehouseId,
        note: null,
        items: computed.map(c => ({ item_id: c.itemId, qty: c.qty, lots: undefined })),
      }
    }
    return {
      doc_date: docDate,
      warehouse_id: sourceId,
      reason,
      note: null,
      items: computed.map(c => ({ item_id: c.itemId, qty: c.qty, lots: undefined })),
    }
  }

  async function confirm() {
    if (!valid || saving || saved) return
    setSaving(true)
    const payload = buildPayload()
    const res = await approval.run(ctl => createClient().rpc(DOC_RPC[kind] as 'prod_create_receipt', {
      p_data: { ...ctl, ...payload } as Json,
    }))
    if (!res) { setSaving(false); return }
    const { data, error } = res
    if (error) { setSaving(false); toast.error(errorText(error)); return }
    rememberMain(sourceId)
    if (kind === 'create_transfer') rememberTo(toWarehouseId)
    const out = data as { id?: string; credit_warning?: unknown } | null
    const id = out?.id ?? null
    let number: number | null = null
    if (id) {
      const { data: row } = await looseFrom(createClient(), DOC_TABLE[kind]).select('number').eq('id', id).maybeSingle()
      const n = (row as { number?: number } | null)?.number
      number = typeof n === 'number' ? n : null
    }
    setSaving(false)
    setSaved({ kind, id, number })
    const cw = kind === 'create_sale' ? parseCreditWarning(out?.credit_warning) : null
    if (cw) toast.warning(t('prodSales.sales.creditWarnPosted'), { description: `${t('prodSales.common.creditLimit')}: ${formatPrice(cw.limit)} · ${t('prodSales.sales.balanceAfter')}: ${formatPrice(cw.balanceAfter)}` })
    else toast.success(t('production.common.saved'))
  }

  // The spoken answer arrives after a re-render: act on the latest state.
  const latest = useRef({ confirm, valid, problems })
  useEffect(() => { latest.current = { confirm, valid, problems } })

  function listenYesNo() {
    setVoiceHint('')
    speech.start({
      onFinal: s => {
        const v = yesNo(s)
        const cur = latest.current
        if (v === 'yes') {
          if (cur.valid) void cur.confirm()
          else setVoiceHint(cur.problems.join(' · '))
        } else if (v === 'no') onCancel()
        else setVoiceHint(t('voice.card.notHeardYesNo'))
      },
      onError: code => setVoiceHint(t(speechErrorKey(code))),
    })
  }

  if (saved) {
    const label = t(DOC_LABEL[saved.kind])
    return (
      <div className="space-y-3">
        <p className="text-sm font-medium text-gray-900 dark:text-gray-100">
          {saved.number !== null ? fillText(t('voice.card.saved'), { doc: label, number: saved.number }) : fillText(t('voice.card.savedNoNumber'), { doc: label })}
        </p>
        <div className="flex flex-wrap gap-2">
          {saved.id && (
            <Link href={`${DOC_BASE[saved.kind]}/${saved.id}`} onClick={onClose} className={primaryCls}>{t('voice.card.openDoc')}</Link>
          )}
          <button type="button" onClick={onCancel} className={secondaryBtnCls}>{t('voice.again')}</button>
        </div>
      </div>
    )
  }

  const warehouseSelect = (value: string, onChange: (v: string) => void, list: ProdWarehouse[], label: string) => (
    <label className="block">
      <span className={prodLabelCls}>{label}</span>
      <select value={list.some(w => w.id === value) ? value : ''} onChange={e => onChange(e.target.value)} className={prodFieldCls}>
        <option value="">{t('voice.card.selectWarehouse')}</option>
        {list.map(w => <option key={w.id} value={w.id}>{w.name}</option>)}
      </select>
    </label>
  )

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <span className="rounded-full bg-gray-100 dark:bg-gray-800 px-2 py-0.5 text-xs font-medium text-gray-700 dark:text-gray-300">{t(DOC_LABEL[kind])}</span>
        {confidence < 0.6 && (
          <span className="rounded-full bg-amber-100 dark:bg-amber-500/10 px-2 py-0.5 text-xs text-amber-700 dark:text-amber-400">{t('voice.card.confidenceLow')}</span>
        )}
      </div>

      {missing.length > 0 && (
        <div className="text-[13px] text-gray-700 dark:text-gray-300">
          <span className="text-gray-500 dark:text-gray-400">{t('voice.card.clarify')}: </span>
          {missing.join(' · ')}
        </div>
      )}

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        {kind === 'create_transfer' ? (
          <>
            {warehouseSelect(warehouseId, setWarehouseId, activeWarehouses, t('voice.card.fromWarehouse'))}
            {warehouseSelect(toWarehouseId, setToWarehouseId, activeWarehouses, t('voice.card.toWarehouse'))}
          </>
        ) : warehouseSelect(warehouseId, setWarehouseId, allowedWarehouses, t('voice.card.warehouse'))}

        {kind === 'create_receipt' && (
          <div>
            <span className={prodLabelCls}>{supplierId ? t('voice.card.supplier') : t('voice.card.supplierAsk')}</span>
            <SearchSelect options={supplierOptions} value={supplierId} onChange={setSupplierId} placeholder={t('voice.card.selectSupplier')} />
            {!supplierId && heardName && (
              <p className="mt-1 text-[12px] text-amber-700 dark:text-amber-400">{fillText(t('voice.card.supplierNotFound'), { name: heardName })}</p>
            )}
          </div>
        )}
        {kind === 'create_sale' && (
          <div>
            <span className={prodLabelCls}>{customerId ? t('voice.card.customer') : t('voice.card.customerAsk')}</span>
            <SearchSelect options={customerOptions} value={customerId} onChange={setCustomerId} placeholder={t('voice.card.selectCustomer')} />
            {!customerId && heardName && (
              <p className="mt-1 text-[12px] text-amber-700 dark:text-amber-400">{fillText(t('voice.card.customerNotFound'), { name: heardName })}</p>
            )}
          </div>
        )}
        {kind === 'create_writeoff' && (
          <label className="block">
            <span className={prodLabelCls}>{t('voice.card.reason')}</span>
            <select value={reason} onChange={e => setReason(e.target.value as WriteoffReason)} className={prodFieldCls}>
              {WRITEOFF_REASONS.map(r => <option key={r} value={r}>{t(writeoffReasonKey(r))}</option>)}
            </select>
          </label>
        )}
      </div>

      <div className="rounded-xl border border-gray-100 dark:border-gray-800">
        <div className="hidden sm:grid grid-cols-[1fr_7rem_8rem_2rem] gap-2 border-b border-gray-100 dark:border-gray-800 px-3 py-2 text-[12px] font-medium text-gray-500 dark:text-gray-400">
          <span>{t('voice.card.item')}</span>
          <span className="text-right">{t('voice.card.qty')}</span>
          <span className="text-right">{hasPrice ? t('voice.card.price') : ''}</span>
          <span />
        </div>
        {computed.length === 0 && (
          <p className="px-3 py-4 text-center text-[13px] text-gray-400 dark:text-gray-500">{t('voice.need.lines')}</p>
        )}
        {computed.map(c => {
          const unit = c.item ? t(unitKey(c.item.unit)) : ''
          const last = c.itemId ? lastPrices.get(c.itemId) : undefined
          return (
            <div key={c.key} className="grid grid-cols-1 sm:grid-cols-[1fr_7rem_8rem_2rem] items-start gap-2 border-b border-gray-50 dark:border-gray-800/60 last:border-0 px-3 py-2">
              <div className="min-w-0">
                <SearchSelect options={itemOptions} value={c.itemId} onChange={v => patchLine(c.key, { itemId: v })} placeholder={t('voice.card.selectItem')} />
                {!c.item && c.heard && (
                  <p className="mt-1 text-[12px] text-amber-700 dark:text-amber-400">{fillText(t('voice.card.notFound'), { name: c.heard })}</p>
                )}
                {c.item && needsStock && sourceId && (
                  <p className={cn('mt-1 text-[12px]', c.over ? 'text-red-600 dark:text-red-400' : 'text-gray-400 dark:text-gray-500')}>
                    {t('voice.card.stock')}: {formatQty(c.available)} {unit}
                  </p>
                )}
              </div>
              <div>
                <div className="flex items-center gap-1.5">
                  <NumberInput inputMode="decimal" value={c.qtyRaw} onChange={e => patchLine(c.key, { qty: e.target.value })} placeholder="0" className={cn(prodFieldCls, 'text-right tabular-nums')} />
                  <span className="w-8 shrink-0 text-[12px] text-gray-500 dark:text-gray-400">{unit}</span>
                </div>
              </div>
              <div>
                {hasPrice && (
                  <>
                    <NumberInput
                      inputMode="decimal"
                      value={c.price}
                      onChange={e => patchLine(c.key, { price: e.target.value })}
                      placeholder={kind === 'create_sale' ? t('voice.card.priceAuto') : '0'}
                      className={cn(prodFieldCls, 'text-right tabular-nums')}
                    />
                    {last != null && String(last) !== c.price && (
                      <button
                        type="button"
                        onClick={() => patchLine(c.key, { price: String(last) })}
                        className="mt-1 block w-full text-right text-[12px] text-gray-600 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100 transition-colors"
                      >
                        {t('voice.card.lastPrice')}: {formatPrice(last)}
                      </button>
                    )}
                  </>
                )}
              </div>
              <button
                type="button"
                onClick={() => setLines(prev => prev.filter(l => l.key !== c.key))}
                aria-label={t('voice.card.removeLine')}
                className={cn(iconBtnCls, 'mt-1')}
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )
        })}
        <div className="flex items-center justify-between gap-2 px-3 py-2">
          <button
            type="button"
            onClick={() => setLines(prev => [...prev, { key: nextKey(), itemId: '', heard: '', qty: '', price: '' }])}
            className="inline-flex items-center gap-1 text-[13px] font-medium text-gray-600 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100 transition-colors"
          >
            <Plus className="h-3.5 w-3.5" /> {t('voice.card.addLine')}
          </button>
          {hasPrice && total > 0 && (
            <span className="text-sm">
              <span className="text-gray-500 dark:text-gray-400">{t('voice.card.total')}: </span>
              <span className="font-semibold tabular-nums text-gray-900 dark:text-gray-100">{formatPrice(total)}</span>
            </span>
          )}
        </div>
      </div>

      {!valid && (
        <p role="status" className="text-[12px] text-amber-700 dark:text-amber-400">{problems.join(' · ')}</p>
      )}
      {voiceHint && <p className="text-[12px] text-gray-500 dark:text-gray-400">{voiceHint}</p>}

      <div className="flex flex-wrap items-center justify-end gap-2">
        {speech.supported && (
          <button
            type="button"
            onClick={() => (speech.listening ? speech.stop() : listenYesNo())}
            title={t('voice.card.sayHint')}
            className={cn(secondaryBtnCls, speech.listening && 'border-red-200 dark:border-red-900 text-red-600 dark:text-red-400')}
          >
            {speech.listening ? <Square className="h-3.5 w-3.5" /> : <Mic className="h-3.5 w-3.5" />}
            {speech.listening ? t('voice.listening') : t('voice.card.sayConfirm')}
          </button>
        )}
        <button type="button" onClick={onCancel} className={secondaryBtnCls}>{t('voice.card.cancel')}</button>
        <button type="button" onClick={() => void confirm()} disabled={!valid || saving} className={primaryCls}>
          {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
          {t('voice.card.confirm')}
        </button>
      </div>
      {approval.dialog}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Customer payment (production): prod_create_customer_payment, the same
// payload as the SalesKit payment dialog; the account defaults by method.

function ProdPayCard({ command, missing, confidence, refs, onCancel, onClose }: {
  command: PayAction
  missing: string[]
  confidence: number
  refs: VoiceRefs
  onCancel: () => void
  onClose: () => void
}) {
  const { t } = useLanguage()
  const { formatPrice } = useCurrency()
  const approval = useApprovalRetry()
  const [customerId, setCustomerId] = useState(() => (refs.customers.some(c => c.id === command.customer_id && c.isActive) ? command.customer_id as string : ''))
  const [amount, setAmount] = useState(command.amount !== null ? String(command.amount) : '')
  const [method, setMethod] = useState<ProdPaymentMethod>(command.method ?? 'cash')
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState<{ amount: number } | null>(null)
  const { available: cashAvailable, accounts, reload: reloadAccounts } = useCashAccounts()
  const [accountId, setAccountId] = useAccountChoice(true, accounts, method)
  const errorText = useCashErrorText(accounts)

  useEffect(() => { if (cashAvailable) void reloadAccounts() }, [cashAvailable, reloadAccounts])

  const customer = refs.customers.find(c => c.id === customerId)
  const value = round2(parseDecimal(amount))
  const options = useMemo(() => refs.customers.filter(c => c.isActive).map(c => ({
    value: c.id, label: c.name, sublabel: `${t('prodSales.common.balance')}: ${formatPrice(c.balance)}`,
  })), [refs.customers, formatPrice, t])

  const problems: string[] = []
  if (!customer) problems.push(t('voiceExtra.pay.customerNeed'))
  if (!(value > 0)) problems.push(t('voiceExtra.pay.amountNeed'))
  const valid = problems.length === 0

  async function confirm() {
    if (!valid || saving || saved) return
    setSaving(true)
    const res = await approval.run(ctl => createClient().rpc('prod_create_customer_payment', {
      p_data: {
        ...ctl,
        customer_id: customerId, amount: value, method, pay_date: localYmd(), note: null,
        ...(cashAvailable && accountId ? { account_id: accountId } : {}),
      },
    }))
    setSaving(false)
    if (!res) return
    if (res.error) { toast.error(errorText(res.error)); return }
    toast.success(t('production.common.saved'))
    setSaved({ amount: value })
  }

  if (saved) {
    return (
      <div className="space-y-3">
        <p className="text-sm font-medium text-gray-900 dark:text-gray-100">{fillText(t('voiceExtra.pay.saved'), { amount: formatPrice(saved.amount) })}</p>
        <div className="flex flex-wrap gap-2">
          <Link href={`/zavod-mijozlar/${customerId}`} onClick={onClose} className={primaryCls}>{t('voice.card.openDoc')}</Link>
          <button type="button" onClick={onCancel} className={secondaryBtnCls}>{t('voice.again')}</button>
        </div>
      </div>
    )
  }

  const after = customer && value > 0 ? round2(customer.balance - value) : null

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <span className="rounded-full bg-gray-100 dark:bg-gray-800 px-2 py-0.5 text-xs font-medium text-gray-700 dark:text-gray-300">{t('voiceExtra.actions.create_customer_payment')}</span>
        {confidence < 0.6 && (
          <span className="rounded-full bg-amber-100 dark:bg-amber-500/10 px-2 py-0.5 text-xs text-amber-700 dark:text-amber-400">{t('voice.card.confidenceLow')}</span>
        )}
      </div>
      {missing.length > 0 && (
        <div className="text-[13px] text-gray-700 dark:text-gray-300">
          <span className="text-gray-500 dark:text-gray-400">{t('voice.card.clarify')}: </span>
          {missing.join(' · ')}
        </div>
      )}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div>
          <span className={prodLabelCls}>{t('voice.card.customer')}</span>
          <SearchSelect options={options} value={customerId} onChange={setCustomerId} placeholder={t('voice.card.selectCustomer')} />
          {!customerId && command.customer_name_heard && (
            <p className="mt-1 text-[12px] text-amber-700 dark:text-amber-400">{fillText(t('voice.card.customerNotFound'), { name: command.customer_name_heard })}</p>
          )}
          {customer && (
            <p className="mt-1 flex items-center gap-1.5 text-[12px] text-gray-500 dark:text-gray-400">
              {t('prodSales.common.balance')}: <BalanceValue balance={customer.balance} className="text-[12px]" />
            </p>
          )}
        </div>
        <label className="block">
          <span className={prodLabelCls}>{t('production.suppliers.amount')}</span>
          <div className="flex items-center gap-2">
            <NumberInput inputMode="decimal" value={amount} onChange={e => setAmount(e.target.value)} placeholder="0" className={cn(prodFieldCls, 'text-right tabular-nums')} />
            <button type="button" onClick={() => setAmount(customer && customer.balance > 0 ? String(round2(customer.balance)) : '')} disabled={!customer || customer.balance <= 0} className={cn(secondaryBtnCls, 'shrink-0 disabled:opacity-50')}>
              {t('custPay.all')}
            </button>
          </div>
        </label>
      </div>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div>
          <span className={prodLabelCls}>{t('production.suppliers.method')}</span>
          <Segmented options={PROD_PAYMENT_METHODS.map(m => ({ value: m, label: t(paymentMethodKey(m)) }))} value={method} onChange={setMethod} />
        </div>
        {cashAvailable && <AccountSelect accounts={accounts} value={accountId} onChange={setAccountId} />}
      </div>
      {after !== null && (
        <div className="flex items-center justify-between rounded-lg border border-gray-100 dark:border-gray-800 bg-gray-50 dark:bg-gray-800/50 px-3 py-2 text-sm">
          <span className="text-gray-500 dark:text-gray-400">{t('prodSales.payments.afterPayment')}</span>
          <BalanceValue balance={after} />
        </div>
      )}
      {!valid && <p role="status" className="text-[12px] text-amber-700 dark:text-amber-400">{problems.join(' · ')}</p>}
      <div className="flex flex-wrap items-center justify-end gap-2">
        <button type="button" onClick={onCancel} className={secondaryBtnCls}>{t('voice.card.cancel')}</button>
        <button type="button" onClick={() => void confirm()} disabled={!valid || saving} className={primaryCls}>
          {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
          {t('voice.card.confirm')}
        </button>
      </div>
      {approval.dialog}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Question answers (read-only, RLS-scoped)

function AnswerCard({ command, refs, lang, speakOn }: { command: AskAction; refs: VoiceRefs; lang: VoiceLang; speakOn: boolean }) {
  const { t } = useLanguage()
  const { formatPrice } = useCurrency()
  const q = command.question
  const [itemId, setItemId] = useState(command.item_id ?? '')
  const [supplierId, setSupplierId] = useState(command.supplier_id ?? '')
  const [customerId, setCustomerId] = useState(command.customer_id ?? '')
  const [answer, setAnswer] = useState<{ text: string; details: string[] } | null>(null)
  const [loading, setLoading] = useState(false)
  const spokenRef = useRef('')

  useEffect(() => {
    if (refs.loading) return
    let alive = true
    const supabase = createClient()
    async function run(): Promise<{ text: string; details: string[] } | null> {
      if (q === 'stock') {
        if (!itemId) return null
        const item = refs.itemById.get(itemId)
        const res = await fetchAllRows<{ warehouse_id: string | null; qty: number | null }>((from, to) =>
          supabase.from('prod_stock').select('warehouse_id, qty').eq('item_id', itemId).neq('qty', 0)
            .order('warehouse_id').range(from, to))
        if (res.error) throw res.error
        const rows = res.data
          .filter(r => r.warehouse_id)
          .map(r => ({ warehouseId: r.warehouse_id as string, qty: Number(r.qty ?? 0) }))
        const unit = item ? t(unitKey(item.unit)) : ''
        const name = item?.name ?? '—'
        const totalQty = round3(rows.reduce((s, r) => s + r.qty, 0))
        if (rows.length === 0 || totalQty === 0) return { text: fillText(t('voice.answer.stockNone'), { item: name }), details: [] }
        const wName = (id: string) => refs.warehouses.find(w => w.id === id)?.name ?? '—'
        return {
          text: fillText(t('voice.answer.stock'), { item: name, qty: `${formatQty(totalQty)} ${unit}` }),
          details: rows.map(r => `${wName(r.warehouseId)}: ${formatQty(r.qty)} ${unit}`),
        }
      }
      if (q === 'sales_today') {
        const today = localYmd()
        const { fromIso, toIso } = rangeToIsoBounds({ from: today, to: today })
        const res = await fetchAllRows<{ row_kind: string | null; sale_id: string | null; amount: number | null }>((from, to) =>
          supabase.from('prod_sales_lines_v').select('row_kind, sale_id, amount')
            .gte('doc_date', fromIso).lt('doc_date', toIso)
            .order('doc_date').order('sale_item_id').order('row_kind').order('return_id').range(from, to))
        if (res.error) throw res.error
        const ids = new Set<string>()
        let amount = 0
        for (const r of res.data) {
          amount += Number(r.amount ?? 0)
          if (r.row_kind === 'sale' && r.sale_id) ids.add(r.sale_id)
        }
        if (ids.size === 0) return { text: t('voice.answer.salesNone'), details: [] }
        return { text: fillText(t('voice.answer.salesToday'), { count: ids.size, amount: formatPrice(round2(amount)) }), details: [] }
      }
      if (q === 'supplier_debt') {
        if (!supplierId) {
          const sum = round2(refs.suppliers.reduce((s, x) => s + (x.debt > 0 ? x.debt : 0), 0))
          return { text: fillText(t('voice.answer.supplierTotal'), { amount: formatPrice(sum) }), details: [] }
        }
        const s = refs.suppliers.find(x => x.id === supplierId)
        if (!s) return null
        const key: TranslationKey = s.debt > 0 ? 'voice.answer.supplierDebt' : s.debt < 0 ? 'voice.answer.supplierAdvance' : 'voice.answer.supplierZero'
        return { text: fillText(t(key), { name: s.name, amount: formatPrice(Math.abs(s.debt)) }), details: [] }
      }
      if (!customerId) {
        const sum = round2(refs.customers.reduce((s, x) => s + (x.balance > 0 ? x.balance : 0), 0))
        return { text: fillText(t('voice.answer.customerTotal'), { amount: formatPrice(sum) }), details: [] }
      }
      const c = refs.customers.find(x => x.id === customerId)
      if (!c) return null
      const key: TranslationKey = c.balance > 0 ? 'voice.answer.customerDebt' : c.balance < 0 ? 'voice.answer.customerAdvance' : 'voice.answer.customerZero'
      return { text: fillText(t(key), { name: c.name, amount: formatPrice(Math.abs(c.balance)) }), details: [] }
    }
    setLoading(true)
    run()
      .then(a => { if (alive) { setAnswer(a); setLoading(false) } })
      .catch(() => { if (alive) { setAnswer({ text: t('voice.answer.failed'), details: [] }); setLoading(false) } })
    return () => { alive = false }
  }, [q, itemId, supplierId, customerId, refs.loading, refs.itemById, refs.warehouses, refs.suppliers, refs.customers, t, formatPrice])

  // Read aloud once per distinct answer (toggle in /sozlamalar/interfeys).
  useEffect(() => {
    if (!speakOn || !answer || loading || spokenRef.current === answer.text) return
    spokenRef.current = answer.text
    speak(answer.text, lang)
  }, [answer, loading, speakOn, lang])

  return (
    <div className="space-y-3">
      {q === 'stock' && (
        <div className="max-w-sm">
          <span className={prodLabelCls}>{t('voice.card.item')}</span>
          <SearchSelect
            options={refs.items.map(i => ({ value: i.id, label: i.name, sublabel: t(unitKey(i.unit)) }))}
            value={itemId}
            onChange={setItemId}
            placeholder={t('voice.card.selectItem')}
          />
        </div>
      )}
      {q === 'supplier_debt' && (
        <div className="max-w-sm">
          <span className={prodLabelCls}>{t('voice.card.supplier')}</span>
          <SearchSelect
            options={[{ value: '', label: t('voice.answer.allSuppliers') }, ...refs.suppliers.map(s => ({ value: s.id, label: s.name }))]}
            value={supplierId}
            onChange={setSupplierId}
            placeholder={t('voice.card.selectSupplier')}
          />
        </div>
      )}
      {q === 'customer_debt' && (
        <div className="max-w-sm">
          <span className={prodLabelCls}>{t('voice.card.customer')}</span>
          <SearchSelect
            options={[{ value: '', label: t('voice.answer.allCustomers') }, ...refs.customers.map(c => ({ value: c.id, label: c.name }))]}
            value={customerId}
            onChange={setCustomerId}
            placeholder={t('voice.card.selectCustomer')}
          />
        </div>
      )}

      {loading || refs.loading ? (
        <p className="flex items-center gap-2 text-[13px] text-gray-500 dark:text-gray-400">
          <Loader2 className="h-3.5 w-3.5 animate-spin" /> {t('voice.answer.loading')}
        </p>
      ) : answer ? (
        <div className="rounded-xl border border-gray-100 dark:border-gray-800 bg-gray-50 dark:bg-gray-800/40 px-4 py-3">
          <div className="flex items-start justify-between gap-3">
            <p className="text-sm font-medium text-gray-900 dark:text-gray-100">{answer.text}</p>
            <button
              type="button"
              onClick={() => speak(answer.text, lang)}
              title={t('voice.answer.speak')}
              aria-label={t('voice.answer.speak')}
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-gray-400 hover:text-gray-900 dark:hover:text-gray-100 transition-colors"
            >
              <Volume2 className="h-4 w-4" />
            </button>
          </div>
          {answer.details.length > 0 && (
            <ul className="mt-2 space-y-0.5 text-[13px] text-gray-600 dark:text-gray-400">
              {answer.details.map(d => <li key={d} className="tabular-nums">{d}</li>)}
            </ul>
          )}
        </div>
      ) : (
        <p className="text-[13px] text-gray-500 dark:text-gray-400">{t('voice.answer.choose')}</p>
      )}
    </div>
  )
}
