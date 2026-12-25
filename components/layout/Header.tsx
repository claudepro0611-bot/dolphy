'use client'

import { useBaseCurrency } from '@/lib/currency/base'
import { useEffect, useRef, useState, Fragment } from 'react'
import Link from 'next/link'
import { usePathname, useRouter } from 'next/navigation'
import { Bell, Menu, LogOut, Sun, Moon, KeyRound, SlidersHorizontal } from 'lucide-react'
import { useTheme } from 'next-themes'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { useCurrency } from '@/lib/currency/CurrencyContext'
import { createClient } from '@/lib/supabase/client'
import { useSession } from '@/lib/session/SessionContext'
import { useIsMultiBranch } from '@/lib/session/useBranch'
import { withDefaultPermissions, type Permissions } from '@/lib/permissions'
import { cn } from '@/lib/utils'
import { PaymentModal } from '@/components/PaymentModal'
import { ChangePasswordForm } from '@/components/sozlamalar/ChangePasswordForm'
import { ChangeLoginForm } from '@/components/sozlamalar/ChangeLoginForm'
import { BranchSwitcher } from '@/components/layout/BranchSwitcher'
import { useCrumbLabel } from '@/hooks/usePageCrumb'
import { NotificationBell } from '@/components/layout/NotificationBell'
import { RetailStockBell } from '@/components/layout/RetailStockBell'
import { useSettings } from '@/lib/useSettings'
import { CommandPalette } from '@/components/layout/CommandPalette'
import { useProductionEnabled } from '@/components/layout/useProdNotifications'
import { VoiceAssistant } from '@/components/production/VoiceAssistant'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from '@/components/ui/breadcrumb'
import { NAV_ITEMS, PRODUCTION_NAV_ITEMS, DISTRIBUTION_ITEMS, ADMIN_NAV_ITEM, SETTINGS_NAV_ITEM } from '@/components/layout/Sidebar'
import type { TranslationKey } from '@/lib/i18n/translations'

interface HeaderProps {
  onMenuClick?: () => void
}


interface Crumb {
  label: string
  href?: string
}

// Production entries come after the retail ones, so shared paths (/xarajatlar,
// /hr, ...) still resolve to the retail labels first - they are identical.
const BREADCRUMB_NAV_ITEMS = [...DISTRIBUTION_ITEMS, ...NAV_ITEMS, ...PRODUCTION_NAV_ITEMS, ADMIN_NAV_ITEM, SETTINGS_NAV_ITEM]

// Reuses the sidebar nav config (components/layout/Sidebar.tsx) as the single
// source of truth for route labels, so breadcrumb text never drifts from the
// sidebar. Only "root + section" is derived here — a page-specific detail
// crumb (e.g. a selected customer's name) would need each page to own that
// state and isn't wired up by this shared Header.
function buildBreadcrumbTrail(pathname: string, t: (key: TranslationKey) => string): Crumb[] {
  const home: Crumb = { label: t('sidebar.dashboard'), href: '/dashboard' }

  for (const item of BREADCRUMB_NAV_ITEMS) {
    if (item.children) {
      for (const child of item.children) {
        if (pathname === child.href || (!child.exact && pathname.startsWith(child.href + '/'))) {
          const trail: Crumb[] = [home]
          // The group crumb opens its first page; every crumb is clickable so
          // the user can go back to any level of the trail.
          if (item.href !== child.href) trail.push({ label: t(item.labelKey), href: item.noLink ? item.children[0]?.href : item.href })
          trail.push({ label: t(child.labelKey), href: child.href })
          return trail
        }
      }
    } else if (pathname === item.href || (!item.exact && pathname.startsWith(item.href + '/'))) {
      if (item.href === '/dashboard') return [home]
      return [home, { label: t(item.labelKey), href: item.href }]
    }
  }

  // Reached by link only, so it has no menu entry to take the title from.
  if (pathname === '/xaridlar') return [home, { label: t('ux.purchases'), href: '/xaridlar' }]

  return [home]
}

export function Header({ onMenuClick }: HeaderProps) {
  const router = useRouter()
  const pathname = usePathname()
  const { t, language, setLanguage } = useLanguage()
  const { resolvedTheme, setTheme } = useTheme()
  const { currency, setCurrency, usdRate } = useCurrency()
  const usdFirm = useBaseCurrency() === 'USD'
  const [mounted, setMounted] = useState(false)
  useEffect(() => setMounted(true), [])
  const isNight = resolvedTheme !== 'light'
  const { isSuperAdmin, profile, company, branches, activeBranchId } = useSession()
  const isMultiBranch = useIsMultiBranch()
  let breadcrumbTrail = buildBreadcrumbTrail(pathname, t)
  // A user without the 'dashboard' permission (staff) is not let into the home
  // page, so the "Bosh sahifa" root crumb is not shown (it was a dead link).
  // Owner / super admin always see it; while the profile loads it stays hidden.
  const canSeeDashboard = isSuperAdmin
    || (!!profile && (profile.role === 'owner' || withDefaultPermissions(profile.permissions as Partial<Permissions> | null).dashboard))
  if (!canSeeDashboard && breadcrumbTrail[0]?.href === '/dashboard') breadcrumbTrail = breadcrumbTrail.slice(1)
  // Dashboard of a multi-branch company: the active branch name replaces
  // "Bosh sahifa" in the title (no separate branch line inside the page).
  if (pathname === '/dashboard' && isMultiBranch && breadcrumbTrail.length === 1) {
    const branchName = activeBranchId ? branches.find(b => b.id === activeBranchId)?.name : null
    breadcrumbTrail[0] = { label: branchName ?? t('branchReports.allBranches') }
  }
  // Detail pages add the record's name; the section crumb before it stays clickable.
  const recordName = useCrumbLabel()
  if (recordName && breadcrumbTrail.at(-1)?.href !== pathname) {
    const last = breadcrumbTrail.at(-1)
    // "Mijozlar > Mijozlar": the group and its page carry the same name.
    if (breadcrumbTrail.at(-2)?.label === last?.label) breadcrumbTrail = [...breadcrumbTrail.slice(0, -2), last!]
    breadcrumbTrail = [...breadcrumbTrail, { label: recordName }]
  }
  const companyName = company?.name || ''
  const userName = profile?.fullName || ''
  const balance = company?.balance ?? 0
  const monthlyFee = company?.monthlyFee ?? 0
  const [profileOpen, setProfileOpen] = useState(false)
  const [paymentModalOpen, setPaymentModalOpen] = useState(false)
  const [passwordDialogOpen, setPasswordDialogOpen] = useState(false)
  const isOwner = profile?.role === 'owner'
  const profileRef = useRef<HTMLDivElement>(null)
  // Production firms / the add-on: live notification feed (migration 20261110000019).
  const productionEnabled = useProductionEnabled()
  const { settings: shopSettings } = useSettings()
  const colorStockOn = (company?.modules.retail ?? true) && shopSettings.retail.colorStock

  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (profileRef.current && !profileRef.current.contains(e.target as Node)) {
        setProfileOpen(false)
      }
    }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [])

  async function handleLogout() {
    const supabase = createClient()
    await supabase.auth.signOut()
    router.push('/login')
    router.refresh()
  }

  const displayName = isSuperAdmin ? 'Super Admin' : (userName || companyName)
  const initial = isSuperAdmin ? 'SA' : (displayName ? (displayName.match(/[\p{L}\p{N}]/u)?.[0] ?? '').toUpperCase() : '')

  return (
    <header
      data-app-header
      className="flex items-center justify-between gap-2 border-b border-gray-100 dark:border-gray-800 bg-white dark:bg-gray-900 px-3 sm:px-6 shrink-0 transition-colors duration-200"
      style={{ height: '64px' }}
    >
      {/* Left — mobile menu + breadcrumb */}
      <div className="flex flex-1 items-center gap-2 sm:gap-3 min-w-0">
        <button
          data-app-hide
          onClick={onMenuClick}
          className="flex lg:hidden h-9 w-9 items-center justify-center rounded-lg hover:bg-gray-100 dark:hover:bg-gray-800 transition-colors shrink-0"
        >
          <Menu className="h-5 w-5 text-gray-700 dark:text-gray-300" />
        </button>
        {/* Mobile app only (html.dolphy-app): current page name as the title. */}
        <span data-app-show className="block sm:hidden truncate text-[15px] font-semibold text-gray-900 dark:text-gray-100">
          {breadcrumbTrail[breadcrumbTrail.length - 1]?.label}
        </span>
        <Breadcrumb data-app-hide className="hidden sm:block min-w-0">
          <BreadcrumbList>
            {breadcrumbTrail.map((crumb, i) => {
              const isLast = i === breadcrumbTrail.length - 1
              // The last crumb links back too when we are on its sub-page (e.g. /kirim/hujjat -> Kirim).
              const isCurrent = isLast && crumb.href === pathname
              return (
                <Fragment key={`${crumb.label}-${i}`}>
                  <BreadcrumbItem>
                    {isCurrent || !crumb.href ? (
                      <BreadcrumbPage>{crumb.label}</BreadcrumbPage>
                    ) : (
                      <BreadcrumbLink render={<Link href={crumb.href} />}>
                        {crumb.label}
                      </BreadcrumbLink>
                    )}
                  </BreadcrumbItem>
                  {!isLast && <BreadcrumbSeparator />}
                </Fragment>
              )
            })}
          </BreadcrumbList>
        </Breadcrumb>
      </div>

      {/* Right — notifications + profile */}
      <div className="flex shrink-0 items-center gap-1 sm:gap-2">
        {/* Branch switcher - renders nothing for single-branch companies;
            production firms have no branch UI at all. */}
        {(company?.modules.retail ?? true) && <BranchSwitcher />}

        {/* Voice assistant (Ctrl+M): production firms / the add-on (receipt /
            sales / stock permission) and retail firms (retail 'kirim'
            permission, kirim only); renders nothing otherwise. */}
        <VoiceAssistant />

        {/* Notification bell: the live feed for production firms (hidden
            until it is available), the old placeholder for retail firms. */}
        {productionEnabled ? <div data-app-hide className="contents"><NotificationBell /></div> : colorStockOn ? <div data-app-hide className="contents"><RetailStockBell /></div> : (
          <button data-app-hide className="relative flex h-8 w-8 items-center justify-center rounded-md hover:bg-gray-100 dark:hover:bg-gray-800 transition-colors">
            <Bell className="h-4 w-4 text-gray-500 dark:text-gray-400" />
            <span className="absolute top-1.5 right-1.5 h-1.5 w-1.5 rounded-full bg-blue-600 ring-1 ring-white dark:ring-gray-900" />
          </button>
        )}

        {/* Currency switch */}
        <div
          className={cn('hidden items-center rounded-lg bg-gray-100 dark:bg-gray-800 p-0.5', !usdFirm && 'md:flex')}
          title={`1 USD = ${new Intl.NumberFormat('ru-RU').format(usdRate)} UZS`}
        >
          {(['UZS', 'USD'] as const).map(c => (
            <button
              key={c}
              type="button"
              onClick={() => setCurrency(c)}
              className={cn(
                'rounded-md px-2 py-1 text-xs font-medium transition-colors',
                currency === c
                  ? 'bg-indigo-600 dark:bg-indigo-500 shadow-sm text-white'
                  : 'text-gray-500 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100',
              )}
            >
              {c}
            </button>
          ))}
        </div>

        {/* Language switch (same setting as Sozlamalar > Umumiy) */}
        <div className="hidden md:flex items-center rounded-lg bg-gray-100 dark:bg-gray-800 p-0.5">
          {(['uz', 'ru', 'en'] as const).map(l => (
            <button
              key={l}
              type="button"
              onClick={() => setLanguage(l)}
              className={cn(
                'rounded-md px-2 py-1 text-xs font-medium uppercase transition-colors',
                language === l
                  ? 'bg-indigo-600 dark:bg-indigo-500 shadow-sm text-white'
                  : 'text-gray-500 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100',
              )}
            >
              {l}
            </button>
          ))}
        </div>

        {/* Day / Night switch */}
        <button
          data-app-hide
          type="button"
          onClick={() => setTheme(isNight ? 'light' : 'dark')}
          aria-label={t(mounted && isNight ? 'ux.dayMode' : 'ux.nightMode')}
          className="hidden md:flex h-8 w-8 items-center justify-center rounded-md hover:bg-gray-100 dark:hover:bg-gray-800 transition-colors"
        >
          {mounted && (isNight
            ? <Sun className="h-4 w-4 text-gray-500 dark:text-gray-400" />
            : <Moon className="h-4 w-4 text-gray-500 dark:text-gray-400" />)}
        </button>

        {/* Company balance */}
        {!isSuperAdmin && (
          <button data-app-hide className="hidden md:block" onClick={() => setPaymentModalOpen(true)}>
            <div className={cn(
              'flex items-center gap-2 rounded-lg px-3 py-1.5 border transition-colors hover:opacity-80',
              balance < 0
                ? 'bg-red-50 dark:bg-red-500/10 border-red-200 dark:border-red-900'
                : 'bg-gray-50 dark:bg-gray-800 border-gray-200 dark:border-gray-700',
            )}>
              <span className="text-xs text-gray-500 dark:text-gray-400">Balans</span>
              <span className={cn(
                'text-sm font-semibold',
                balance < 0 ? 'text-red-600 dark:text-red-400' : 'text-gray-800 dark:text-gray-200',
              )}>
                {balance.toLocaleString()} UZS
              </span>
            </div>
          </button>
        )}

        {/* Profile avatar + dropdown */}
        <div className="relative" ref={profileRef}>
          <button
            onClick={() => setProfileOpen(v => !v)}
            className={cn(
              'flex h-8 w-8 items-center justify-center rounded-full bg-blue-600 text-[11px] font-medium text-white select-none select-none transition-opacity hover:opacity-90',
              profileOpen && 'ring-2 ring-gray-900/20 dark:ring-gray-100/20',
            )}
          >
            {initial}
          </button>

          {profileOpen && (
            <div className="absolute right-0 top-10 z-50 w-60 md:w-52 rounded-xl bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-700 shadow-xl overflow-hidden">
              {/* Phones: the header controls hidden from the bar live here. */}
              <div className="md:hidden border-b border-gray-100 dark:border-gray-800 px-3 py-2.5 space-y-2.5">
                {!isSuperAdmin && (
                  <button onClick={() => { setProfileOpen(false); setPaymentModalOpen(true) }} className="flex w-full items-center justify-between text-[13px]">
                    <span className="text-gray-500 dark:text-gray-400">Balans</span>
                    <span className={cn('font-semibold', balance < 0 ? 'text-red-600 dark:text-red-400' : 'text-gray-900 dark:text-gray-100')}>{balance.toLocaleString()} UZS</span>
                  </button>
                )}
                <div className="flex items-center justify-between gap-2">
                  <div className={cn('flex rounded-lg bg-gray-100 dark:bg-gray-800 p-0.5', usdFirm && 'invisible')}>
                    {(['UZS', 'USD'] as const).map(c => (
                      <button key={c} type="button" onClick={() => setCurrency(c)}
                        className={cn('rounded-md px-2.5 py-1 text-xs font-medium transition-colors', currency === c ? 'bg-indigo-600 text-white shadow-sm' : 'text-gray-500 dark:text-gray-400')}>{c}</button>
                    ))}
                  </div>
                  <button type="button" onClick={() => setTheme(isNight ? 'light' : 'dark')} aria-label={t(mounted && isNight ? 'ux.dayMode' : 'ux.nightMode')}
                    className="flex h-8 w-8 items-center justify-center rounded-md bg-gray-100 dark:bg-gray-800">
                    {mounted && (isNight ? <Sun className="h-4 w-4 text-gray-600 dark:text-gray-300" /> : <Moon className="h-4 w-4 text-gray-600 dark:text-gray-300" />)}
                  </button>
                </div>
                <div className="flex rounded-lg bg-gray-100 dark:bg-gray-800 p-0.5">
                  {(['uz', 'ru', 'en'] as const).map(l => (
                    <button key={l} type="button" onClick={() => setLanguage(l)}
                      className={cn('flex-1 uppercase rounded-md px-2.5 py-1 text-xs font-medium transition-colors', language === l ? 'bg-indigo-600 text-white shadow-sm' : 'text-gray-500 dark:text-gray-400')}>{l}</button>
                  ))}
                </div>
              </div>
              {!isSuperAdmin && (
                <Link
                  href="/sozlamalar/interfeys"
                  onClick={() => setProfileOpen(false)}
                  className="flex w-full items-center gap-2 px-3 py-2.5 text-[13px] font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors"
                >
                  <SlidersHorizontal className="h-3.5 w-3.5" />
                  {t('prodShell.prefs.menu')}
                </Link>
              )}
              <button
                onClick={() => { setProfileOpen(false); setPasswordDialogOpen(true) }}
                className="flex w-full items-center gap-2 px-3 py-2.5 text-[13px] font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors"
              >
                <KeyRound className="h-3.5 w-3.5" />
                {t(isOwner ? 'header.changeLoginPassword' : 'header.changePassword')}
              </button>
              <button
                onClick={handleLogout}
                className="flex w-full items-center gap-2 px-3 py-2.5 text-[13px] font-medium text-red-500 hover:bg-red-50 dark:hover:bg-red-500/10 transition-colors"
              >
                <LogOut className="h-3.5 w-3.5" />
                {t('header.logout')}
              </button>
            </div>
          )}
        </div>
      </div>

      <Dialog open={passwordDialogOpen} onOpenChange={setPasswordDialogOpen}>
        <DialogContent className="max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{t(isOwner ? 'header.changeLoginPassword' : 'settings.password.title')}</DialogTitle>
          </DialogHeader>
          {isOwner && (
            <div className="space-y-3 border-b border-gray-100 dark:border-gray-800 pb-5">
              <h3 className="text-sm font-semibold text-gray-900 dark:text-gray-100">{t('settings.login.title')}</h3>
              <ChangeLoginForm />
            </div>
          )}
          <div className="space-y-3">
            {isOwner && <h3 className="text-sm font-semibold text-gray-900 dark:text-gray-100">{t('settings.password.title')}</h3>}
            <ChangePasswordForm onSuccess={() => setPasswordDialogOpen(false)} />
          </div>
        </DialogContent>
      </Dialog>

      <CommandPalette />

      {!isSuperAdmin && (
        <PaymentModal open={paymentModalOpen} onOpenChange={setPaymentModalOpen} monthlyFee={monthlyFee} />
      )}
    </header>
  )
}
