'use client'

import { useState } from 'react'
import { useRouter } from 'next/navigation'
import { Eye, EyeOff, Loader2 } from 'lucide-react'
import { createClient } from '@/lib/supabase/client'
import { DolphyLogo } from '@/components/brand/DolphyLogo'
import Image from 'next/image'
import { WaterButton } from '@/components/brand/WaterButton'
import { resolveLoginEmail } from '@/lib/auth/login'

const inputClass =
  'h-11 w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-transparent px-3 text-sm text-gray-900 dark:text-gray-100 placeholder:text-gray-400 dark:placeholder:text-gray-500 outline-none focus:border-gray-400 dark:focus:border-gray-500 transition-colors'

export default function LoginPage() {
  const router = useRouter()
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    setError('')
    setLoading(true)

    const supabase = createClient()
    // Logins are unique across the system (migration 20261128000006).
    const resolved = await resolveLoginEmail(supabase, username)

    if ('error' in resolved) {
      if (resolved.error === 'failed') {
        setError("Server bilan bog'lanib bo'lmadi. Qayta urinib ko'ring.")
      } else {
        setError("Login yoki parol noto'g'ri")
      }
      setLoading(false)
      return
    }

    const { error: signInError } = await supabase.auth.signInWithPassword({ email: resolved.email, password })

    if (signInError) {
      setError("Login yoki parol noto'g'ri")
      setLoading(false)
      return
    }

    try { window.localStorage.removeItem('dolphy-login-company') } catch { /* storage unavailable */ }

    router.push('/dashboard')
    router.refresh()
  }

  return (
    <div className="flex flex-1 flex-col px-5 py-5 sm:px-6">
      <header>
        <DolphyLogo />
      </header>

      <main className="relative flex flex-1 items-center justify-center py-16">
        {/* Left: tagline (wide screens only), anchored to the left */}
        <div className="pointer-events-none absolute left-[3%] top-1/2 hidden -translate-y-1/2 min-[1600px]:block">
          <span className="inline-flex items-center gap-2.5 font-mono text-[13px] font-medium uppercase tracking-[0.22em] text-gray-500 dark:text-gray-400">
            <span className="h-2 w-2 rounded-full bg-blue-600" />
            Savdo · Ombor · Ishlab chiqarish
            <span className="h-2 w-2 rounded-full bg-blue-600" />
          </span>
          <p className="mt-5 text-[72px] font-extrabold leading-[0.96] tracking-[-0.04em] min-[1850px]:text-[96px]">
            <span className="block text-gray-900 dark:text-gray-50">Hammasi.</span>
            <span className="block text-blue-600 dark:text-blue-500">Bir joyda.</span>
          </p>
        </div>

        {/* Center: framed login card with a dolphin sitting on its top-left corner */}
        <div className="flex w-full justify-center px-6">
        <div className="relative w-full max-w-[500px] rounded-2xl rounded-tl-none border border-gray-200 bg-white px-8 py-10 shadow-sm dark:border-gray-800 dark:bg-gray-900 sm:px-12 sm:py-12">
          <Image src="/dolphin-logo.png" alt="" width={512} height={434} priority className="pointer-events-none absolute -left-[14px] -top-[30px] h-auto w-[72px] select-none [filter:drop-shadow(3px_0_0_#fff)_drop-shadow(-3px_0_0_#fff)_drop-shadow(0_3px_0_#fff)_drop-shadow(0_-3px_0_#fff)] dark:[filter:drop-shadow(3px_0_0_#111827)_drop-shadow(-3px_0_0_#111827)_drop-shadow(0_3px_0_#111827)_drop-shadow(0_-3px_0_#111827)]" />
          <div className="flex flex-col items-center text-center">
            <span className="inline-flex items-center gap-1.5 rounded-full border border-gray-200 bg-gray-50 px-3 py-1 text-xs font-medium text-gray-600 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-300">
              <span className="relative flex h-1.5 w-1.5">
                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-blue-400 opacity-60 motion-reduce:animate-none" />
                <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-blue-500" />
              </span>
              Hisobingizga kiring va davom eting.
            </span>

            <h1 className="mt-6 whitespace-nowrap font-bold leading-none tracking-[-0.02em] text-gray-900 dark:text-gray-50">
              <span className="bg-gradient-to-r from-blue-600 to-[#60C1E5] bg-clip-text pr-0.5 text-[48px] font-extrabold tracking-[-0.035em] text-transparent">
                Dolphy
              </span>
              <span className="text-[22px]">&apos;ga xush kelibsiz</span>
            </h1>
          </div>

          <div className="my-7 border-t border-gray-100 dark:border-gray-800" />

          <form onSubmit={handleSubmit} className="space-y-5">
            <div className="space-y-1.5">
              <label htmlFor="username" className="text-sm font-medium text-gray-700 dark:text-gray-300">
                Login
              </label>
              <input
                id="username"
                type="text"
                autoComplete="username"
                placeholder="Loginingizni kiriting"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                required
                autoFocus
                className={inputClass}
              />
            </div>

            <div className="space-y-1.5">
              <label htmlFor="password" className="text-sm font-medium text-gray-700 dark:text-gray-300">
                Parol
              </label>
              <div className="relative">
                <input
                  id="password"
                  type={showPassword ? 'text' : 'password'}
                  autoComplete="current-password"
                  placeholder="Parolingizni kiriting"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  required
                  className={`${inputClass} pr-10`}
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((v) => !v)}
                  className="absolute right-3 top-1/2 -translate-y-1/2 text-gray-400 transition-colors hover:text-gray-600 dark:text-gray-500 dark:hover:text-gray-300"
                  aria-label={showPassword ? 'Parolni yashirish' : "Parolni ko'rsatish"}
                >
                  {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </button>
              </div>
            </div>

            <div className="pt-2">
              <WaterButton type="submit" disabled={loading}>
                {loading ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" />
                    Kirilmoqda...
                  </>
                ) : (
                  'Kirish'
                )}
              </WaterButton>
            </div>

            {error && <p className="text-center text-sm text-red-500">{error}</p>}

          </form>
        </div>
        </div>
      </main>

      <footer className="text-center text-xs leading-relaxed text-gray-400 dark:text-gray-500">
        Login va parolni kompaniyangiz administratoridan oling.
        <br />© {new Date().getFullYear()} Dolphy
      </footer>
    </div>
  )
}
