'use client'

import { useBaseCurrency } from '@/lib/currency/base'
import { NumberInput } from '@/components/ui/NumberInput'
import { useEffect, useState } from 'react'
import Link from 'next/link'
import { localYmd } from '@/lib/utils/date'
import { useTheme } from 'next-themes'
import { KeyRound, Store, Percent, Users, Sun, Moon, Barcode, ArrowRight } from 'lucide-react'
import { toast } from '@/lib/toast'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { useCurrency } from '@/lib/currency/CurrencyContext'
import { useLocalStorage } from '@/hooks/useLocalStorage'
import { createClient } from '@/lib/supabase/client'
import { useSession } from '@/lib/session/SessionContext'
import { useFeatures } from '@/lib/features'
import { cn } from '@/lib/utils'
import { ChangePasswordForm } from '@/components/sozlamalar/ChangePasswordForm'
import { ChangeLoginForm } from '@/components/sozlamalar/ChangeLoginForm'
import { PeriodLockCard } from '@/components/settings/PeriodLockCard'
import { LabelSettingsCard } from '@/components/settings/LabelSettingsCard'
import { CustomSizeSetsCard } from '@/components/sozlamalar/CustomSizeSets'
import { DiscountLimitCard } from '@/components/settings/DiscountLimitCard'
import { SettingRow } from '@/components/settings/SettingRow'
import { ServiceExecutorsCard } from '@/components/settings/ServiceExecutorsCard'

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

const inputCls = 'h-10 w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 text-sm text-gray-900 dark:text-gray-100 placeholder:text-gray-400 dark:placeholder:text-gray-500 outline-none focus:border-gray-400 dark:focus:border-gray-500 transition-colors'

const saveBtnCls = 'flex h-9 items-center rounded-lg bg-blue-600 px-4 text-sm font-medium text-white transition-colors hover:bg-blue-700'

type SettingsTab = 'store' | 'sales' | 'label' | 'team' | 'security' | 'view'

const TABS: { key: SettingsTab; icon: typeof Store; ownerOnly?: boolean }[] = [
  { key: 'store', icon: Store },
  { key: 'sales', icon: Percent },
  { key: 'label', icon: Barcode },
  { key: 'team', icon: Users, ownerOnly: true },
  { key: 'security', icon: KeyRound },
  { key: 'view', icon: Sun },
]

const DICT = {
  uz: {
    tabs: { store: "Do'kon", sales: 'Savdo qoidalari', label: 'Mahsulot va yorliq', team: 'Xodimlar', security: 'Xavfsizlik', view: "Ko'rinish" },
    storeName: 'Chek va hujjatlar tepasida chiqadi', phone: "Mijoz bog'lanishi uchun", address: 'Chek va hujjatlarda chiqadi',
    goalNote: 'Bosh sahifadagi maqsad. Hozircha faqat shu brauzerda saqlanadi.',
    users: 'Foydalanuvchilar va ruxsatlar', usersDesc: "Xodim qo'shish, rol, ruxsat va sotuvchi foizi", openTeam: 'Jamoani ochish',
    commission: 'Sotuvchi foizi', commissionDesc: "Kimga qancha berish kerakligi", openReport: 'Hisobotni ochish',
    menu: 'Menyu va ovozli yordamchi', menuDesc: "Sevimlilar, yashirilgan bo'limlar, ovozli kiritish", openMenu: 'Sozlash',
  },
  ru: {
    tabs: { store: 'Магазин', sales: 'Правила продаж', label: 'Товар и этикетка', team: 'Сотрудники', security: 'Безопасность', view: 'Вид' },
    storeName: 'Печатается вверху чека и документов', phone: 'Для связи с клиентом', address: 'Печатается в чеке и документах',
    goalNote: 'Цель на главной странице. Пока хранится только в этом браузере.',
    users: 'Пользователи и права', usersDesc: 'Добавление сотрудников, роли, права и процент продавца', openTeam: 'Открыть команду',
    commission: 'Процент продавцов', commissionDesc: 'Кому и сколько выплатить', openReport: 'Открыть отчёт',
    menu: 'Меню и голосовой помощник', menuDesc: 'Избранное, скрытые разделы, голосовой ввод', openMenu: 'Настроить',
  },
  en: {
    tabs: { store: 'Store', sales: 'Sales rules', label: 'Products and labels', team: 'Staff', security: 'Security', view: 'Appearance' },
    storeName: 'Printed on top of receipts and documents', phone: 'So customers can reach you', address: 'Printed on receipts and documents',
    goalNote: 'The goal shown on the home page. For now it is kept in this browser only.',
    users: 'Users and permissions', usersDesc: 'Add staff, roles, permissions and seller commission', openTeam: 'Open team',
    commission: 'Seller commission', commissionDesc: 'How much to pay to whom', openReport: 'Open report',
    menu: 'Menu and voice assistant', menuDesc: 'Favourites, hidden sections, voice input', openMenu: 'Configure',
  },
}

const linkBtnCls = 'inline-flex h-9 items-center gap-2 rounded-lg border border-gray-200 dark:border-gray-700 px-3.5 text-sm font-medium text-gray-700 dark:text-gray-300 transition-colors hover:bg-gray-50 dark:hover:bg-gray-800'

function LinkRow({ title, description, href, action }: { title: string; description: string; href: string; action: string }) {
  return (
    <SettingRow title={title} description={description}>
      <Link href={href} className={linkBtnCls}>{action}<ArrowRight className="h-3.5 w-3.5" /></Link>
    </SettingRow>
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

  // Shop type (Do'kon turi) is managed only from the super-admin firm editor.
  const [activeTab, setActiveTab] = useState<SettingsTab>('store')
  const d = DICT[language as keyof typeof DICT] ?? DICT.uz

  const { profile, refresh: refreshSession } = useSession()
  const companyId = profile?.companyId ?? null
  const [form, setForm] = useState<StoreInfo>(EMPTY_STORE_INFO)
  useEffect(() => {
    if (!companyId) return
    createClient().from('companies').select('name, address, phone').eq('id', companyId).maybeSingle().then(({ data }) => {
      if (data) setForm({ name: data.name ?? '', address: data.address ?? '', phone: data.phone ?? '' })
    })
  }, [companyId])

  const usdFirm = useBaseCurrency() === 'USD'
  const [somGoal, setSomGoal] = useLocalStorage<number>('stylepro-monthly-goal', 10000000)
  const [usdGoal, setUsdGoal] = useLocalStorage<number>('stylepro-monthly-goal-usd', 10000)
  const monthlyGoal = usdFirm ? usdGoal : somGoal
  const setMonthlyGoal = usdFirm ? setUsdGoal : setSomGoal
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

  const tabs = TABS.filter(tab => !tab.ownerOnly || isOwner)

  return (
    // The label editor needs the full width; the other tabs keep a reading width.
    <div className={activeTab === 'label' ? 'mx-auto max-w-6xl' : 'mx-auto max-w-4xl'}>
      <h1 className="sr-only">{t('settings.title')}</h1>
      <p className="text-sm text-gray-400 dark:text-gray-500">{t('settings.subtitle')}</p>

      <nav className="mt-3 mb-6 flex gap-6 overflow-x-auto border-b border-gray-200 dark:border-gray-800">
        {tabs.map(tab => (
          <button
            key={tab.key}
            type="button"
            onClick={() => setActiveTab(tab.key)}
            aria-current={activeTab === tab.key ? 'page' : undefined}
            className={cn(
              '-mb-px flex shrink-0 items-center gap-2 whitespace-nowrap border-b-2 py-2.5 text-[13.5px] font-medium transition-colors',
              activeTab === tab.key
                ? 'border-blue-600 text-gray-900 dark:border-blue-400 dark:text-gray-100'
                : 'border-transparent text-gray-500 hover:text-gray-900 dark:text-gray-400 dark:hover:text-gray-100',
            )}
          >
            <tab.icon className="h-4 w-4" />
            {d.tabs[tab.key]}
          </button>
        ))}
      </nav>

      {activeTab === 'store' && (
        <div>
          <SettingRow title={t('settings.store.name')} description={d.storeName}>
            <input value={form.name} onChange={e => setForm(f => ({ ...f, name: e.target.value }))} placeholder={t('settings.store.namePlaceholder')} aria-label={t('settings.store.name')} className={inputCls} />
          </SettingRow>
          <SettingRow title={t('settings.store.phone')} description={d.phone}>
            <input value={form.phone} onChange={e => setForm(f => ({ ...f, phone: e.target.value }))} placeholder={t('settings.store.phonePlaceholder')} aria-label={t('settings.store.phone')} className={inputCls} />
          </SettingRow>
          <SettingRow title={t('settings.store.address')} description={d.address}>
            <input value={form.address} onChange={e => setForm(f => ({ ...f, address: e.target.value }))} placeholder={t('settings.store.addressPlaceholder')} aria-label={t('settings.store.address')} className={inputCls} />
          </SettingRow>
          <div className="flex justify-end pt-4">
            <button type="button" onClick={handleSaveStore} className={saveBtnCls}>{t('common.save')}</button>
          </div>
        </div>
      )}

      {activeTab === 'sales' && (
        <div>
          {isOwner && <DiscountLimitCard />}
          {isOwner && <ServiceExecutorsCard />}
          {isOwner && features.gifts && (
            <SettingRow title={t('settings.gift.title')} description={t('settings.gift.description')}>
              <div>
                <label className="block text-[13px] font-medium text-gray-700 dark:text-gray-300 mb-1.5">{t('settings.gift.maxPercent')}</label>
                <div className="relative max-w-[160px]">
                  <NumberInput min={0} max={100} value={giftPercent} onChange={e => setGiftPercent(e.target.value)} className={cn(inputCls, 'pr-8')} />
                  <span className="absolute right-3 top-1/2 -translate-y-1/2 text-sm text-gray-400 dark:text-gray-500">%</span>
                </div>
                <p className="text-[12px] text-gray-400 dark:text-gray-500 mt-1">{t('settings.gift.maxPercentHint')}</p>
              </div>
              <div>
                <label className="block text-[13px] font-medium text-gray-700 dark:text-gray-300 mb-1.5">{t('settings.gift.whoCanGive')}</label>
                <div className={cn(pill, 'w-fit')}>
                  <button type="button" onClick={() => setGiftStaffAllowed(false)} className={segCls(!giftStaffAllowed)}>{t('settings.gift.managersOnly')}</button>
                  <button type="button" onClick={() => setGiftStaffAllowed(true)} className={segCls(giftStaffAllowed)}>{t('settings.gift.allCashiers')}</button>
                </div>
              </div>
              <div className="flex justify-end">
                <button type="button" onClick={handleSaveGift} disabled={savingGift} className={cn(saveBtnCls, savingGift && 'opacity-60')}>{t('common.save')}</button>
              </div>
            </SettingRow>
          )}
          {isOwner && <PeriodLockCard />}
          <SettingRow title={t('settings.goals.monthlyGoal')} description={d.goalNote}>
            <div className="flex items-center gap-2">
              <NumberInput value={goalInput} onChange={e => setGoalInput(e.target.value)} placeholder={t('settings.goals.monthlyGoalPlaceholder')} className={cn(inputCls, 'tabular-nums')} />
              <span className="shrink-0 text-sm text-gray-400 dark:text-gray-500">{usdFirm ? '$' : 'UZS'}</span>
              <button type="button" onClick={handleSaveGoal} className={cn(saveBtnCls, 'shrink-0')}>{t('common.save')}</button>
            </div>
            <div>
              <div className="flex items-center justify-between text-[13px] mb-1.5">
                <span className="text-gray-500 dark:text-gray-400">{t('settings.goals.currentProgress')}</span>
                <span className="font-semibold text-gray-900 dark:text-gray-100 tabular-nums">{goalPct}%</span>
              </div>
              <div className="h-2 w-full rounded-full bg-gray-200 dark:bg-gray-700 overflow-hidden">
                <div className="h-full rounded-full bg-gray-900 dark:bg-gray-100 transition-[width] duration-300" style={{ width: `${goalPct}%` }} />
              </div>
              <p className="text-[12px] text-gray-400 dark:text-gray-500 mt-1.5 tabular-nums">{formatPrice(currentMonthRevenue)} / {formatPrice(monthlyGoal)}</p>
            </div>
          </SettingRow>
        </div>
      )}

      {activeTab === 'label' && (
        <div className="space-y-5">
          {isOwner && <div><CustomSizeSetsCard /></div>}
          <LabelSettingsCard />
        </div>
      )}

      {activeTab === 'team' && isOwner && (
        <div>
          <LinkRow title={d.users} description={d.usersDesc} href="/jamoa" action={d.openTeam} />
          <LinkRow title={d.commission} description={d.commissionDesc} href="/reports/sotuvchilar" action={d.openReport} />
        </div>
      )}

      {activeTab === 'security' && (
        <div>
          {isOwner && (
            <SettingRow title={t('settings.login.title')} description={t('settings.login.description')}>
              <div className="max-w-sm"><ChangeLoginForm /></div>
            </SettingRow>
          )}
          <SettingRow title={t('settings.password.title')} description={t('settings.password.description')}>
            <div className="max-w-sm"><ChangePasswordForm /></div>
          </SettingRow>
        </div>
      )}

      {activeTab === 'view' && (
        <div>
          <SettingRow title={t('settings.general.language')} description={t('settings.general.languageDescription')}>
            <div className={cn(pill, 'w-fit')}>
              <button type="button" onClick={() => setLanguage('uz')} className={segCls(language === 'uz')}>O&apos;zbek</button>
              <button type="button" onClick={() => setLanguage('ru')} className={segCls(language === 'ru')}>Русский</button>
              <button type="button" onClick={() => setLanguage('en')} className={segCls(language === 'en')}>English</button>
            </div>
          </SettingRow>
          <SettingRow title={t('settings.general.theme')} description={t('settings.general.themeDescription')}>
            {mounted && (
              <div className={cn(pill, 'w-fit')}>
                <button type="button" onClick={() => setTheme('light')} className={segCls(!isDark)} aria-label="Light mode"><Sun className="h-4 w-4" /></button>
                <button type="button" onClick={() => setTheme('dark')} className={segCls(isDark)} aria-label="Dark mode"><Moon className="h-4 w-4" /></button>
              </div>
            )}
          </SettingRow>
          <SettingRow title={t('settings.general.currency')} description={t('settings.general.currencyDescription')}>
            <div className="flex flex-wrap items-center gap-3">
              {usdFirm ? (
                <span className="rounded-full bg-gray-100 dark:bg-gray-800 px-2.5 py-1 text-xs font-medium text-gray-700 dark:text-gray-300">USD ($)</span>
              ) : (
                <div className={pill}>
                  <button type="button" onClick={() => setCurrency('UZS')} className={segCls(currency === 'UZS')}>UZS</button>
                  <button type="button" onClick={() => setCurrency('USD')} className={segCls(currency === 'USD')}>USD</button>
                </div>
              )}
              <span className="text-sm tabular-nums text-gray-500 dark:text-gray-400">1 USD = {new Intl.NumberFormat('ru-RU').format(usdRate)} UZS</span>
              <Link href="/valyuta-kurslari" className="text-sm text-gray-600 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100 underline-offset-4 hover:underline transition-colors">
                {t('sidebar.exchangeRates')}
              </Link>
            </div>
          </SettingRow>
          <LinkRow title={d.menu} description={d.menuDesc} href="/sozlamalar/interfeys" action={d.openMenu} />
        </div>
      )}
    </div>
  )
}
