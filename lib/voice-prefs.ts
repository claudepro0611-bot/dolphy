'use client'

// Voice assistant preferences (per browser, localStorage): speech recognition
// language and whether answers are read aloud. Storage may be unavailable
// (private mode, quota): reads fall back to the defaults, writes are dropped.

import { useCallback, useEffect, useState } from 'react'

export const VOICE_LANGS = ['uz-UZ', 'ru-RU', 'en-US'] as const
export type VoiceLang = typeof VOICE_LANGS[number]

/** localOnly: never call the AI route, always use the key-less parser (lib/voice-local.ts). */
export interface VoicePrefs { lang: VoiceLang; speak: boolean; localOnly: boolean }

const LANG_KEY = 'stylepro-voice-lang'
const SPEAK_KEY = 'stylepro-voice-speak'
const LOCAL_KEY = 'stylepro-voice-local'
const CHANGE_EVENT = 'stylepro:voice-prefs'

export const DEFAULT_VOICE_PREFS: VoicePrefs = { lang: 'uz-UZ', speak: false, localOnly: false }

export function readVoicePrefs(): VoicePrefs {
  try {
    const lang = window.localStorage.getItem(LANG_KEY)
    const speak = window.localStorage.getItem(SPEAK_KEY)
    const local = window.localStorage.getItem(LOCAL_KEY)
    return {
      lang: (VOICE_LANGS as readonly string[]).includes(lang ?? '') ? (lang as VoiceLang) : DEFAULT_VOICE_PREFS.lang,
      speak: speak === '1',
      localOnly: local === '1',
    }
  } catch {
    return DEFAULT_VOICE_PREFS
  }
}

export function writeVoicePrefs(partial: Partial<VoicePrefs>) {
  try {
    if (partial.lang) window.localStorage.setItem(LANG_KEY, partial.lang)
    if (partial.speak !== undefined) window.localStorage.setItem(SPEAK_KEY, partial.speak ? '1' : '0')
    if (partial.localOnly !== undefined) window.localStorage.setItem(LOCAL_KEY, partial.localOnly ? '1' : '0')
  } catch {
    // storage unavailable
  }
  window.dispatchEvent(new Event(CHANGE_EVENT))
}

/** Current prefs (defaults until mounted), kept in sync across components. */
export function useVoicePrefs(): [VoicePrefs, (partial: Partial<VoicePrefs>) => void] {
  const [prefs, setPrefs] = useState<VoicePrefs>(DEFAULT_VOICE_PREFS)
  useEffect(() => {
    const sync = () => setPrefs(readVoicePrefs())
    sync()
    window.addEventListener(CHANGE_EVENT, sync)
    window.addEventListener('storage', sync)
    return () => {
      window.removeEventListener(CHANGE_EVENT, sync)
      window.removeEventListener('storage', sync)
    }
  }, [])
  const update = useCallback((partial: Partial<VoicePrefs>) => {
    writeVoicePrefs(partial)
    setPrefs(readVoicePrefs())
  }, [])
  return [prefs, update]
}

/** Whether this browser has the Web Speech recognition API (Chrome / Edge). */
export function speechRecognitionSupported(): boolean {
  if (typeof window === 'undefined') return false
  const w = window as unknown as { SpeechRecognition?: unknown; webkitSpeechRecognition?: unknown }
  return !!(w.SpeechRecognition || w.webkitSpeechRecognition)
}

/** iPhone / iPad (incl. iPadOS that reports itself as a Mac). */
export function isIOS(): boolean {
  if (typeof navigator === 'undefined') return false
  const ua = navigator.userAgent
  return /iPad|iPhone|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)
}

/**
 * Chrome / Firefox / Edge / Opera on iOS: they expose webkitSpeechRecognition
 * but iOS only lets Safari use it, so start() fails with service-not-allowed.
 */
export function isIOSNonSafari(): boolean {
  if (!isIOS()) return false
  return /CriOS|FxiOS|EdgiOS|OPiOS|YaBrowser|GSA\//.test(navigator.userAgent)
}
