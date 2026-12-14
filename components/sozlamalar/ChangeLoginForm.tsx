'use client'

// Firm owner changes their own login (also the firm code). Rendered only for owners.

import { useEffect, useState } from 'react'
import { Eye, EyeOff, Loader2 } from 'lucide-react'
import { toast } from '@/lib/toast'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import type { TranslationKey } from '@/lib/i18n/translations'
import { changeOwnLogin, getOwnLogin } from '@/app/(dashboard)/sozlamalar/actions'

const inputCls =
  'h-10 w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 text-sm text-gray-900 dark:text-gray-100 placeholder:text-gray-400 dark:placeholder:text-gray-500 outline-none focus:border-gray-400 dark:focus:border-gray-500 transition-colors'
const labelCls = 'block text-[13px] font-medium text-gray-700 dark:text-gray-300 mb-1.5'

export function ChangeLoginForm() {
  const { t } = useLanguage()
  const [current, setCurrent] = useState<string | null>(null)
  const [newLogin, setNewLogin] = useState('')
  const [password, setPassword] = useState('')
  const [showPw, setShowPw] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    let active = true
    void getOwnLogin().then(r => {
      if (!active || 'error' in r) return
      setCurrent(r.login)
    })
    return () => { active = false }
  }, [])

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setError('')
    if (!newLogin.trim() || !password) { setError(t('settings.password.errRequired')); return }
    setBusy(true)
    const r = await changeOwnLogin(newLogin, password)
    setBusy(false)
    if ('error' in r) {
      const m = t(`settings.login.err.${r.error}` as TranslationKey)
      setError(m)
      toast.error(m)
      return
    }
    setCurrent(r.login)
    setNewLogin('')
    setPassword('')
    toast.success(t('settings.login.success'))
  }

  return (
    <form onSubmit={submit} className="space-y-4" noValidate>
      <div>
        <label className={labelCls}>{t('settings.login.current')}</label>
        <input value={current ?? ''} disabled className={`${inputCls} bg-gray-50 dark:bg-gray-800 text-gray-500 dark:text-gray-400 cursor-not-allowed`} />
      </div>
      <div>
        <label htmlFor="new-login" className={labelCls}>{t('settings.login.new')}</label>
        <input
          id="new-login"
          value={newLogin}
          onChange={e => setNewLogin(e.target.value.toLowerCase().replace(/\s/g, ''))}
          autoComplete="username"
          placeholder={t('settings.login.newPlaceholder')}
          className={inputCls}
        />
        <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">{t('settings.login.hint')}</p>
      </div>
      <div>
        <label htmlFor="login-password" className={labelCls}>{t('settings.password.current')}</label>
        <div className="relative">
          <input
            id="login-password"
            type={showPw ? 'text' : 'password'}
            value={password}
            onChange={e => setPassword(e.target.value)}
            autoComplete="current-password"
            className={`${inputCls} pr-10`}
          />
          <button
            type="button"
            onClick={() => setShowPw(v => !v)}
            className="absolute right-3 top-1/2 -translate-y-1/2 text-gray-400 dark:text-gray-500 hover:text-gray-600 dark:hover:text-gray-300 transition-colors"
            aria-label={showPw ? t('settings.password.hide') : t('settings.password.show')}
          >
            {showPw ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
          </button>
        </div>
      </div>

      {error && <p className="text-sm text-red-500">{error}</p>}

      <div className="flex justify-end">
        <button
          type="submit"
          disabled={busy}
          className="flex h-9 items-center gap-2 rounded-lg bg-slate-900 hover:bg-slate-800 dark:bg-slate-100 dark:hover:bg-white dark:text-slate-900 px-4 text-sm font-medium text-white transition-colors disabled:opacity-50"
        >
          {busy && <Loader2 className="h-4 w-4 animate-spin" />}
          {t('settings.login.submit')}
        </button>
      </div>
    </form>
  )
}
