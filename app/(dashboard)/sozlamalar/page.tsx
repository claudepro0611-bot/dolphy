'use client'

import { NumberInput } from '@/components/ui/NumberInput'
import { useEffect, useState } from 'react'
import Link from 'next/link'
import { localYmd } from '@/lib/utils/date'
import { useTheme } from 'next-themes'
import { SlidersHorizontal, KeyRound, Store, Target, Info, Sun, Moon, AlertTriangle, Barcode } from 'lucide-react'
import { toast } from '@/lib/toast'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { useCurrency } from '@/lib/currency/CurrencyContext'
import { useLocalStorage } from '@/hooks/useLocalStorage'
import { createClient } from '@/lib/supabase/client'
import { useSession } from '@/lib/session/SessionContext'
import { saveSettings, useSettings } from '@/lib/useSettings'
import { useFeatures } from '@/lib/features'
import { formatDate } from '@/lib/utils/formatters'
import { cn } from '@/lib/utils'
import type { TranslationKey } from '@/lib/i18n/translations'
import { ChangePasswordForm } from '@/components/sozlamalar/ChangePasswordForm'
import { ChangeLoginForm } from '@/components/sozlamalar/ChangeLoginForm'
import { confirmAction } from '@/lib/confirm'
import { PeriodLockCard } from '@/components/settings/PeriodLockCard'
import { LabelSettingsCard } from '@/components/settings/LabelSettingsCard'
import { CustomSizeSetsCard } from '@/components/sozlamalar/CustomSizeSets'
import { DiscountLimitCard } from '@/components/settings/DiscountLimitCard'

const segCls = (active: boolean) =>
  cn(
    'flex h-8 items-center justify-center rounded-md px-3 text-[12.5px] font-medium transition-colors',
    active
      ? 'bg-indigo-600 dark:bg-indigo-500 shadow-sm border border-indigo-600 dark:border-indigo-500 text-white'
      : 'text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-200',
  )

const pill = 'flex items-center gap-0.5 rounded-lg bg-gray-100 dark:bg-gray-800 p-1'

interface StoreInfo {
  name: string
  address: string
  phone: string
}

// Store info lives on the firm (companies.name / address / phone), not in the browser.
const EMPTY_STORE_INFO: StoreInfo = { name: '', address: '', phone: '' }

const APP_VERSION = 'v1.0.0'
const LAST_UPDATE = '2026-06-08'

const inputCls = 'h-10 w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 text-sm text-gray-900 dark:text-gray-100 placeholder:text-gray-400 dark:placeholder:text-gray-500 outline-none focus:border-gray-400 dark:focus:border-gray-500 transition-colors'

const saveBtnCls = 'flex h-9 items-center rounded-lg bg-blue-600 px-4 text-sm font-medium text-white transition-colors hover:bg-blue-700'

type SettingsTab = 'general' | 'security' | 'store' | 'label' | 'goals' | 'system'

const TABS: { key: SettingsTab; labelKey: TranslationKey; icon: typeof SlidersHorizontal }[] = [
  { key: 'general', labelKey: 'settings.tabs.general', icon: SlidersHorizontal },
  { key: 'security', labelKey: 'settings.tabs.security', icon: KeyRound },
  { key: 'store', labelKey: 'settings.tabs.store', icon: Store },
  { key: 'label', labelKey: 'settings.tabs.label', icon: Barcode },
  { key: 'goals', labelKey: 'settings.tabs.goals', icon: Target },
  { key: 'system', labelKey: 'settings.tabs.system', icon: Info },
]

function Card({ title, description, children }: { title?: string; description?: string; children: React.ReactNode }) {
  return (
    <div className="rounded-xl bg-white dark:bg-gray-900 border border-gray-100 dark:border-gray-800 shadow-sm p-6 space-y-4 transition-colors duration-200">
      {title && (
        <div>
          <h3 className="text-sm font-semibold text-gray-900 dark:text-gray-100">{title}</h3>
          {description && <p className="text-[12.5px] text-gray-400 dark:text-gray-500 mt-0.5">{description}</p>}
        </div>
      )}
      {children}
    </div>
  )
}

export default function SettingsPage() {
  const { t, language, setLanguage } = useLanguage()
  const { features } = useFeatures()
  const { currency, setCurrency, formatPrice, usdRate } = useCurrency()
  const { theme, setTheme } = useTheme()
  const [mounted, setMounted] = useState(false)
  useEffect(() => setMounted(true), [])
  const isDark = mounted && theme === 'dark'

  const [activeTab, setActiveTab] = useState<SettingsTab>('general')
  // Shop type (Do'kon turi) is managed only from the super-admin firm editor.
  const visibleTabs = TABS

  const { profile, refresh: refreshSession } = useSession()
  const companyId = profile?.companyId ?? null
  const [form, setForm] = useState<StoreInfo>(EMPTY_STORE_INFO)
  useEffect(() => {
    if (!companyId) return
    createClient().from('companies').select('name, address, phone').eq('id', companyId).maybeSingle().then(({ data }) => {
      if (data) setForm({ name: data.name ?? '', address: data.address ?? '', phone: data.phone ?? '' })
    })
  }, [companyId])

  const { settings } = useSettings()
  const [unitTypes, setUnitTypes] = useState<string[]>(['dona'])
  const [blockSize, setBlockSize] = useState(1)

  useEffect(() => {
    if (settings?.product) {
      setUnitTypes(settings.product.unit_types ?? ['dona'])
      setBlockSize(settings.product.block_size ?? 1)
    }
  }, [settings])

  function toggleUnit(unit: string) {
    setUnitTypes(prev =>
      prev.includes(unit)
        ? prev.filter(u => u !== unit)
        : [...prev, unit],
    )
  }

  const [monthlyGoal, setMonthlyGoal] = useLocalStorage<number>('stylepro-monthly-goal', 10000000)
  const [goalInput, setGoalInput] = useState(String(monthlyGoal))
  useEffect(() => setGoalInput(String(monthlyGoal)), [monthlyGoal])

  const [currentMonthRevenue, setCurrentMonthRevenue] = useState(0)
  useEffect(() => {
    let active = true
    const supabase = createClient()
    const now = new Date()
    const start = localYmd(new Date(now.getFullYear(), now.getMonth(), 1))
    const end = localYmd(new Date(now.getFullYear(), now.getMonth() + 1, 0))

    supabase
      .from('transactions_net')
      .select('net_amount, date, status')
      .eq('status', 'completed')
      .gte('date', start)
      .lte('date', end)
      .then(({ data }) => {
        if (!active) return
        setCurrentMonthRevenue((data ?? []).reduce((s, tx) => s + Number(tx.net_amount), 0))
      })

    return () => { active = false }
  }, [])

  // ─── POS gift ("Sovg'a") settings — owner only ───────────────────────
  const [isOwner, setIsOwner] = useState(false)
  const [giftPercent, setGiftPercent] = useState('10')
  const [giftStaffAllowed, setGiftStaffAllowed] = useState(false)
  const [savingGift, setSavingGift] = useState(false)
  useEffect(() => {
    let active = true
    const supabase = createClient()
    ;(async () => {
      // Local session read (no Auth round trip); RLS still enforces access.
    const { data: { session } } = await supabase.auth.getSession()
    const user = session?.user
      if (!user) return
      const { data: userRow } = await supabase.from('users').select('role').eq('id', user.id).single()
      if (!active) return
      setIsOwner(userRow?.role === 'owner')
      const { data } = await supabase.from('companies').select('max_gift_percent, gift_staff_allowed').single()
      if (!active || !data) return
      const row = data as unknown as { max_gift_percent: number; gift_staff_allowed: boolean }
      setGiftPercent(String(Number(row.max_gift_percent) || 0))
      setGiftStaffAllowed(!!row.gift_staff_allowed)
    })()
    return () => { active = false }
  }, [])

  async function handleSaveGift() {
    const pct = Number(giftPercent)
    if (!Number.isFinite(pct) || pct < 0 || pct > 100) { toast.error(t('settings.gift.invalidPercent')); return }
    setSavingGift(true)
    const supabase = createClient()
    const { error } = await supabase.rpc('set_gift_settings', { p_max_gift_percent: pct, p_gift_staff_allowed: giftStaffAllowed })
    setSavingGift(false)
    if (error) toast.error(error.message.includes('forbidden') ? t('common.forbidden') : t('common.error'))
    else toast.success(t('settings.gift.saved'))
  }

  const goalPct = Math.min(100, monthlyGoal > 0 ? Math.round((currentMonthRevenue / monthlyGoal) * 100) : 0)

  async function handleSaveProductSettings() {
    // saveSettings re-reads and merges, so this never clobbers settings.retail.
    const { error } = await saveSettings({ product: { unit_types: unitTypes, block_size: blockSize } })

    if (error) {
      toast.error('Xatolik yuz berdi')
    } else {
      toast.success('Sozlamalar saqlandi')
    }
  }

  async function handleSaveStore() {
    if (!companyId || !form.name.trim()) { toast.error(t('common.error')); return }
    const { error } = await createClient().from('companies')
      .update({ name: form.name.trim(), address: form.address.trim() || null, phone: form.phone.trim() || null })
      .eq('id', companyId)
    if (error) { toast.error(error.message.includes('row-level') ? t('common.forbidden') : t('common.error')); return }
    toast.success(t('settings.store.saveSuccess'))
    void refreshSession()
  }

  function handleSaveGoal() {
    const num = Number(goalInput)
    if (!num || num < 0) {
      toast.error(t('common.error'))
      return
    }
    setMonthlyGoal(num)
    toast.success(t('settings.goals.saveSuccess'))
  }

  async function handleClearCache() {
    if (!await confirmAction(t('settings.system.clearCacheConfirm'))) return
    const preserve = ['stylepro-language', 'stylepro-theme', 'stylepro-currency']
    Object.keys(window.localStorage)
      .filter(key => !preserve.includes(key))
      .forEach(key => window.localStorage.removeItem(key))
    toast.success(t('settings.system.clearCacheSuccess'))
    setTimeout(() => window.location.reload(), 600)
  }

  return (
    // Do'kon turi uses the full width (two columns on wide screens); other tabs keep the reading width.
    <div className={activeTab === 'label' ? 'max-w-6xl' : 'max-w-4xl'}>
      <div className="mb-6">
        <h1 className="sr-only">{t('settings.title')}</h1>
        <p className="text-sm text-gray-400 dark:text-gray-500 mt-0.5">{t('settings.subtitle')}</p>
      </div>

      <div className="flex flex-col sm:flex-row gap-6">
        {/* Left — vertical nav tabs */}
        <nav className="flex sm:flex-col gap-1 overflow-x-auto sm:overflow-visible pb-2 sm:pb-0 sm:w-52 shrink-0">
          {visibleTabs.map(tab => (
            <button
              key={tab.key}
              onClick={() => setActiveTab(tab.key)}
              className={cn(
                'flex items-center gap-2.5 rounded-lg px-3 py-2.5 text-[13.5px] font-medium whitespace-nowrap transition-colors border-l-2 shrink-0',
                activeTab === tab.key
                  ? 'bg-gray-50 dark:bg-gray-800 text-gray-900 dark:text-gray-100 border-l-gray-900 dark:border-l-gray-100'
                  : 'text-gray-600 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-800 border-l-transparent',
              )}
            >
              <tab.icon className="h-4 w-4 shrink-0" />
              {t(tab.labelKey)}
            </button>
          ))}
        </nav>

        {/* Right — active section content */}
        <div className="flex-1 min-w-0 space-y-4">
          {activeTab === 'general' && (
            <>
              <Card title={t('settings.general.language')} description={t('settings.general.languageDescription')}>
                <div className={pill}>
                  <button onClick={() => setLanguage('uz')} className={segCls(language === 'uz')}>UZ</button>
                  <button onClick={() => setLanguage('ru')} className={segCls(language === 'ru')}>RU</button>
                  <button onClick={() => setLanguage('en')} className={segCls(language === 'en')}>EN</button>
                </div>
              </Card>

              <Card title={t('settings.general.theme')} description={t('settings.general.themeDescription')}>
                {mounted && (
                  <div className="relative grid grid-cols-2 w-20 h-9 rounded-full bg-gray-100 dark:bg-gray-800 p-1">
                    <div
                      className={cn(
                        'absolute left-1 top-1 h-7 w-9 rounded-full bg-white dark:bg-gray-700 shadow-sm transition-transform duration-300 ease-out',
                        isDark && 'translate-x-9',
                      )}
                    />
                    <button onClick={() => setTheme('light')} className="relative z-10 flex items-center justify-center" aria-label="Light mode">
                      <Sun className={cn('h-4 w-4 transition-colors', !isDark ? 'text-amber-500' : 'text-gray-400 dark:text-gray-500')} />
                    </button>
                    <button onClick={() => setTheme('dark')} className="relative z-10 flex items-center justify-center" aria-label="Dark mode">
                      <Moon className={cn('h-4 w-4 transition-colors', isDark ? 'text-indigo-400' : 'text-gray-400 dark:text-gray-500')} />
                    </button>
                  </div>
                )}
              </Card>

              <Card title={t('settings.general.currency')} description={t('settings.general.currencyDescription')}>
                <div className="flex flex-wrap items-center gap-3">
                  <div className={pill}>
                    <button onClick={() => setCurrency('UZS')} className={segCls(currency === 'UZS')}>UZS</button>
                    <button onClick={() => setCurrency('USD')} className={segCls(currency === 'USD')}>USD</button>
                  </div>
                  <span className="text-sm tabular-nums text-gray-500 dark:text-gray-400">
                    1 USD = {new Intl.NumberFormat('ru-RU').format(usdRate)} UZS
                  </span>
                  <Link href="/valyuta-kurslari" className="text-sm text-gray-600 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100 underline-offset-4 hover:underline transition-colors">
                    {t('sidebar.exchangeRates')}
                  </Link>
                </div>
              </Card>
            </>
          )}

          {activeTab === 'security' && (
            <>
              {isOwner && (
                <Card title={t('settings.login.title')} description={t('settings.login.description')}>
                  <div className="max-w-sm">
                    <ChangeLoginForm />
                  </div>
                </Card>
              )}

              <Card title={t('settings.password.title')} description={t('settings.password.description')}>
                <div className="max-w-sm">
                  <ChangePasswordForm />
                </div>
              </Card>
            </>
          )}

          {activeTab === 'store' && (
            <Card>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-[13px] font-medium text-gray-700 dark:text-gray-300 mb-1.5">{t('settings.store.name')}</label>
                  <input
                    value={form.name}
                    onChange={e => setForm(f => ({ ...f, name: e.target.value }))}
                    placeholder={t('settings.store.namePlaceholder')}
                    className={inputCls}
                  />
                </div>
                <div>
                  <label className="block text-[13px] font-medium text-gray-700 dark:text-gray-300 mb-1.5">{t('settings.store.phone')}</label>
                  <input
                    value={form.phone}
                    onChange={e => setForm(f => ({ ...f, phone: e.target.value }))}
                    placeholder={t('settings.store.phonePlaceholder')}
                    className={inputCls}
                  />
                </div>
                <div className="sm:col-span-2">
                  <label className="block text-[13px] font-medium text-gray-700 dark:text-gray-300 mb-1.5">{t('settings.store.address')}</label>
                  <input
                    value={form.address}
                    onChange={e => setForm(f => ({ ...f, address: e.target.value }))}
                    placeholder={t('settings.store.addressPlaceholder')}
                    className={inputCls}
                  />
                </div>
                <div>
                  <label className="block text-[13px] font-medium text-gray-700 dark:text-gray-300 mb-1.5">{t('settings.store.currency')}</label>
                  <input value="UZS" disabled className={cn(inputCls, 'bg-gray-50 dark:bg-gray-800 text-gray-400 dark:text-gray-500 cursor-not-allowed')} />
                </div>
              </div>
              <div className="flex justify-end">
                <button onClick={handleSaveStore} className={saveBtnCls}>
                  {t('common.save')}
                </button>
              </div>
            </Card>
          )}

          {activeTab === 'store' && isOwner && <CustomSizeSetsCard />}

          {activeTab === 'store' && isOwner && features.gifts && (
            <Card title={t('settings.gift.title')} description={t('settings.gift.description')}>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-[13px] font-medium text-gray-700 dark:text-gray-300 mb-1.5">{t('settings.gift.maxPercent')}</label>
                  <div className="relative">
                    <NumberInput
                      min={0}
                      max={100}
                      value={giftPercent}
                      onChange={e => setGiftPercent(e.target.value)}
                      className={cn(inputCls, 'pr-8')}
                    />
                    <span className="absolute right-3 top-1/2 -translate-y-1/2 text-sm text-gray-400 dark:text-gray-500">%</span>
                  </div>
                  <p className="text-[12px] text-gray-400 dark:text-gray-500 mt-1">{t('settings.gift.maxPercentHint')}</p>
                </div>
                <div>
                  <label className="block text-[13px] font-medium text-gray-700 dark:text-gray-300 mb-1.5">{t('settings.gift.whoCanGive')}</label>
                  <div className={pill}>
                    <button type="button" onClick={() => setGiftStaffAllowed(false)} className={segCls(!giftStaffAllowed)}>{t('settings.gift.managersOnly')}</button>
                    <button type="button" onClick={() => setGiftStaffAllowed(true)} className={segCls(giftStaffAllowed)}>{t('settings.gift.allCashiers')}</button>
                  </div>
                </div>
              </div>
              <div className="flex justify-end">
                <button onClick={handleSaveGift} disabled={savingGift} className={cn(saveBtnCls, savingGift && 'opacity-60')}>
                  {t('common.save')}
                </button>
              </div>
            </Card>
          )}

          {activeTab === 'store' && isOwner && <PeriodLockCard />}
          {activeTab === 'store' && isOwner && <DiscountLimitCard />}

          {activeTab === 'store' && (
            <Card title="Mahsulot sozlamalari">
              <div className="space-y-4">
                <div>
                  <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">
                    O&apos;lchov birligi
                  </label>
                  <div className="flex gap-2">
                    {['dona', 'blok', 'kg', 'litr', 'metr'].map(unit => (
                      <button
                        key={unit}
                        onClick={() => toggleUnit(unit)}
                        className={`px-4 py-2 rounded-lg text-sm font-medium transition-colors ${
                          unitTypes.includes(unit)
                            ? 'bg-indigo-600 dark:bg-indigo-500 shadow-sm border border-indigo-600 dark:border-indigo-500 text-white'
                            : 'border border-gray-200 dark:border-gray-700 text-gray-600 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-800'
                        }`}
                      >
                        {unit === 'dona' ? 'Dona' : unit === 'blok' ? 'Blok' : unit === 'kg' ? 'Kg' : unit === 'litr' ? 'Litr' : 'Metr'}
                      </button>
                    ))}
                  </div>
                </div>

                {unitTypes.includes('blok') && (
                  <div>
                    <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">
                      Bir blokda nechta dona
                    </label>
                    <NumberInput
                      min={1}
                      value={blockSize}
                      onChange={e => setBlockSize(Number(e.target.value))}
                      className="w-full max-w-xs border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 rounded-lg px-3 py-2 text-sm text-gray-900 dark:text-gray-100 outline-none focus:border-gray-400 dark:focus:border-gray-500 transition-colors"
                    />
                    <p className="text-xs text-gray-400 dark:text-gray-500 mt-1">Masalan: 1 blok = 12 dona</p>
                  </div>
                )}

                <div className="flex justify-end">
                  <button onClick={handleSaveProductSettings} className={saveBtnCls}>
                    Saqlash
                  </button>
                </div>
              </div>
            </Card>
          )}


          {activeTab === 'label' && <LabelSettingsCard />}

          {activeTab === 'goals' && (
            <Card>
              <div>
                <label className="block text-[13px] font-medium text-gray-700 dark:text-gray-300 mb-2">{t('settings.goals.monthlyGoal')}</label>
                <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-800/50 p-5">
                  <div className="flex items-baseline gap-2">
                    <NumberInput
                      value={goalInput}
                      onChange={e => setGoalInput(e.target.value)}
                      placeholder={t('settings.goals.monthlyGoalPlaceholder')}
                      className="w-full bg-transparent text-3xl font-bold text-gray-900 dark:text-gray-100 outline-none tabular-nums"
                    />
                    <span className="text-sm font-medium text-gray-400 dark:text-gray-500 shrink-0">UZS</span>
                  </div>
                </div>
              </div>

              <div>
                <div className="flex items-center justify-between text-[13px] mb-1.5">
                  <span className="text-gray-500 dark:text-gray-400">{t('settings.goals.currentProgress')}</span>
                  <span className="font-semibold text-gray-900 dark:text-gray-100 tabular-nums">{goalPct}%</span>
                </div>
                <div className="h-2 w-full rounded-full bg-gray-200 dark:bg-gray-700 overflow-hidden">
                  <div
                    className="h-full rounded-full bg-gray-900 dark:bg-gray-100 transition-[width] duration-300"
                    style={{ width: `${goalPct}%` }}
                  />
                </div>
                <p className="text-[12px] text-gray-400 dark:text-gray-500 mt-1.5 tabular-nums">
                  {formatPrice(currentMonthRevenue)} / {formatPrice(monthlyGoal)}
                </p>
              </div>

              <div className="flex justify-end">
                <button onClick={handleSaveGoal} className={saveBtnCls}>
                  {t('common.save')}
                </button>
              </div>
            </Card>
          )}

          {activeTab === 'system' && (
            <Card>
              <div className="flex flex-wrap items-center gap-2">
                <span className="inline-flex items-center rounded-full bg-gray-100 dark:bg-gray-800 px-2.5 py-1 text-[12px] font-medium text-gray-700 dark:text-gray-300">
                  {t('settings.system.version')}: Dolphy {APP_VERSION}
                </span>
                <span className="inline-flex items-center rounded-full bg-gray-100 dark:bg-gray-800 px-2.5 py-1 text-[12px] font-medium text-gray-700 dark:text-gray-300">
                  {t('settings.system.lastUpdate')}: {formatDate(LAST_UPDATE)}
                </span>
              </div>
              <button
                onClick={handleClearCache}
                className="flex h-9 items-center gap-2 rounded-lg border border-red-200 dark:border-red-500/30 px-4 text-sm font-medium text-red-600 dark:text-red-400 transition-colors hover:bg-red-50 dark:hover:bg-red-500/10"
              >
                <AlertTriangle className="h-3.5 w-3.5" />
                {t('settings.system.clearCache')}
              </button>
            </Card>
          )}
        </div>
      </div>
    </div>
  )
}
