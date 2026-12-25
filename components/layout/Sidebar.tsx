'use client'

import { Fragment, useEffect, useState } from 'react'
import { useCompanyHiddenPath } from '@/components/layout/useCompanyMenu'
import { createPortal } from 'react-dom'
import Link from 'next/link'
import { usePathname, useRouter } from 'next/navigation'
import {
  LayoutDashboard, Users, Package,
  ShoppingBag, BarChart2, Megaphone,
  MessageSquare, Settings, ArrowDownCircle, Trash2, ChevronDown, ShoppingCart,
  Database, Tag, Building2, Briefcase, User, Target, LineChart, Crown, UserCog, Archive,
  Receipt, Warehouse, Store, Wallet, TrendingUp, ClipboardList, ClipboardCheck, RotateCcw, CreditCard, Contact, ListOrdered, Truck, ArrowLeftRight, PackagePlus,
  Factory, Recycle, BookOpen, HandCoins, Banknote, Milk, Split, FileBarChart, PackageOpen, Tags, Undo2,
  Landmark, ReceiptText, ArrowRightLeft, Boxes, ShieldCheck, CalendarCheck, CalendarDays, History, PieChart,
  BadgeCheck, Search, Star, Eye, EyeOff, SlidersHorizontal, Scale,
  Zap, ImagePlus, type LucideIcon,
} from 'lucide-react'
import { cn } from '@/lib/utils'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { useLocalStorage } from '@/hooks/useLocalStorage'
import { useSession } from '@/lib/session/SessionContext'
import { DEFAULT_PERMISSIONS, withDefaultPermissions, type Permissions, type PermissionKey } from '@/lib/permissions'
import { useFeatures } from '@/lib/features'
import { isAllBranchRole } from '@/lib/branches'
import type { CompanyModules } from '@/lib/business-type'
import type { TranslationKey } from '@/lib/i18n/translations'
import { usePrefs, FAVORITES_MAX } from '@/lib/prefs'
import { openCommandPalette } from '@/components/layout/commandPaletteEvents'
import { useProdNotifications } from '@/components/layout/useProdNotifications'
import { createClient } from '@/lib/supabase/client'
import { DolphyLogo, DolphyMark } from '@/components/brand/DolphyLogo'

// Sidebar links don't prefetch on entering the viewport (that fired dozens of
// parallel requests on every navigation, slowing the page actually opened);
// a route is prefetched once when the pointer or focus reaches its link.
const PREFETCH_TTL_MS = 5 * 60_000
const prefetchedAt = new Map<string, number>()
function useHoverPrefetch() {
  const router = useRouter()
  return (href: string) => {
    const at = prefetchedAt.get(href)
    if (at && Date.now() - at < PREFETCH_TTL_MS) return
    prefetchedAt.set(href, Date.now())
    router.prefetch(href)
  }
}


export interface NavLeaf {
  href: string
  labelKey: TranslationKey
  icon: LucideIcon
  permKey?: PermissionKey
  featureKey?: string
  /** Only owner/admin (all-branch roles) see this item; no PermissionKey. */
  allBranchRolesOnly?: boolean
  /** Only the owner sees this item (production controls); no PermissionKey. */
  ownerOnly?: boolean
  /** Highlight only on this exact path (siblings live under it, e.g. /taminot/*). */
  exact?: boolean
  /** Shared module the retail nav already lists elsewhere: dropped from the retail production add-on. */
  retailHasOwn?: boolean
}

export interface NavEntry extends NavLeaf {
  children?: NavLeaf[]
  noLink?: boolean
  /** Nav section: a labelled divider is drawn above the first visible item of a section. */
  section?: 'production' | 'distribution'
}

interface SidebarProps {
  forceExpanded?: boolean
}

// Production module groups (Bosh sahifa / HR / Jamoa excluded), defined once:
// production firms get them as-is, retail firms with the "production" add-on
// get them under a "Zavod" section (see PRODUCTION_ADDON_ITEMS). Group hrefs
// are synthetic keys (noLink) and never collide with real routes or with the
// retail groups ('/moliya', '/reports', ...), so their open state is separate.
const APPROVALS_HREF = '/zavod-tasdiqlar'

export const PRODUCTION_GROUPS: NavEntry[] = [
  {
    href: '/zavod-ishlab-chiqarish-bolimi', labelKey: 'production.nav.production', icon: Factory, noLink: true,
    children: [
      { href: '/sut-qabuli', labelKey: 'production.nav.milk', icon: Milk, permKey: 'prod_milk' },
      { href: '/ishlab-chiqarish', labelKey: 'production.nav.production', icon: Factory, permKey: 'prod_production' },
      { href: '/zavod-reja', labelKey: 'prodHome.nav.plan', icon: CalendarDays, permKey: 'prod_production' },
      { href: '/separatsiya', labelKey: 'production.nav.separation', icon: Split, permKey: 'prod_production' },
      { href: '/qayta-ishlash', labelKey: 'production.nav.processing', icon: Recycle, permKey: 'prod_processing' },
    ],
  },
  {
    href: '/zavod-sotuv-bolimi', labelKey: 'prodSales.nav.group', icon: ShoppingCart, noLink: true,
    children: [
      // Customer orders (migration 20261110000021).
      { href: '/zavod-buyurtmalar', labelKey: 'prodOrders.nav', icon: ClipboardList, permKey: 'prod_sales' },
      { href: '/zavod-sotuv', labelKey: 'prodSales.nav.sales', icon: Receipt, permKey: 'prod_sales' },
      { href: '/zavod-qaytarishlar', labelKey: 'prodSales.nav.returns', icon: Undo2, permKey: 'prod_sales' },
      { href: '/zavod-mijozlar', labelKey: 'prodSales.nav.customers', icon: Contact, permKey: 'prod_sales' },
      { href: '/zavod-mijoz-tolovlari', labelKey: 'prodSales.nav.customerPayments', icon: CreditCard, permKey: 'prod_customer_payments' },
      { href: '/zavod-narxlar', labelKey: 'prodSales.nav.priceLists', icon: ListOrdered, permKey: 'prod_sales' },
    ],
  },
  {
    href: '/zavod-xarid-bolimi', labelKey: 'prodCash.nav.purchase', icon: Truck, noLink: true,
    children: [
      { href: '/xom-ashyo-kirim', labelKey: 'production.nav.receipts', icon: PackagePlus, permKey: 'prod_receipts' },
      { href: '/zavod-yetkazuvchilar', labelKey: 'production.nav.suppliers', icon: Contact, permKey: 'prod_suppliers' },
      { href: '/zavod-yetkazuvchi-tolovlar', labelKey: 'prodCash.nav.supplierPayments', icon: CreditCard, permKey: 'prod_suppliers' },
      { href: '/zavod-narx-tuzatish', labelKey: 'prodInventory.nav.priceCorrections', icon: Tags, permKey: 'prod_receipts' },
    ],
  },
  {
    href: '/zavod-ombor-bolimi', labelKey: 'prodCash.nav.stock', icon: Boxes, noLink: true,
    children: [
      { href: '/zavod-omborlar', labelKey: 'production.nav.warehouses', icon: Warehouse, permKey: 'prod_stock' },
      { href: '/zavod-kochirish', labelKey: 'production.nav.transfers', icon: ArrowLeftRight, permKey: 'prod_stock' },
      { href: '/zavod-hisobdan-chiqarish', labelKey: 'prodInventory.nav.writeoffs', icon: Trash2, permKey: 'prod_stock' },
      { href: '/zavod-inventarizatsiya', labelKey: 'prodInventory.nav.stockCounts', icon: ClipboardCheck, permKey: 'prod_stock' },
      { href: '/zavod-boshlangich-qoldiq', labelKey: 'prodInventory.nav.openings', icon: PackageOpen, permKey: 'prod_stock' },
    ],
  },
  {
    href: '/zavod-moliya-bolimi', labelKey: 'sidebar.finance', icon: Wallet, noLink: true,
    children: [
      { href: '/zavod-kassa', labelKey: 'prodCash.nav.cash', icon: Landmark, permKey: 'prod_cash' },
      { href: '/zavod-kassa-orderlar', labelKey: 'prodCash.nav.orders', icon: ReceiptText, permKey: 'prod_cash' },
      { href: '/zavod-kassa-otkazmalar', labelKey: 'prodCash.nav.transfers', icon: ArrowRightLeft, permKey: 'prod_cash' },
      { href: '/xarajatlar', labelKey: 'sidebar.expenses', icon: Receipt, permKey: 'xarajatlar', featureKey: 'expenses', retailHasOwn: true },
      { href: '/valyuta-kurslari', labelKey: 'sidebar.exchangeRates', icon: TrendingUp, permKey: 'sozlamalar', retailHasOwn: true },
      // Controls & audit (migration 20261110000017); role-gated, see proxy.ts.
      { href: '/zavod-nazorat', labelKey: 'prodControls.nav.settings', icon: ShieldCheck, ownerOnly: true },
      { href: '/zavod-davr-yopish', labelKey: 'prodControls.nav.period', icon: CalendarCheck, ownerOnly: true },
      { href: '/zavod-audit', labelKey: 'prodControls.nav.audit', icon: History, allBranchRolesOnly: true },
      // Overhead pools (migration 20261110000018); owner / admin, see proxy.ts.
      { href: '/zavod-xarajat-taqsimoti', labelKey: 'prodAcct.nav.pools', icon: PieChart, permKey: 'prod_stock', allBranchRolesOnly: true },
    ],
  },
  {
    href: '/taminot-bolimi', labelKey: 'production.nav.supply', icon: HandCoins, noLink: true,
    children: [
      { href: '/taminot', labelKey: 'production.nav.agents', icon: Contact, permKey: 'prod_supply', exact: true },
      { href: '/taminot/pul-berish', labelKey: 'production.nav.cashIssue', icon: Banknote, permKey: 'prod_supply' },
      { href: '/taminot/sarflar', labelKey: 'production.nav.spending', icon: Receipt, permKey: 'prod_supply' },
    ],
  },
  // Single entry: the reports index lists every report (incl. the cash report).
  { href: '/zavod-hisobotlar', labelKey: 'prodReports.nav', icon: FileBarChart, permKey: 'prod_stock' },
  // Approval queue (migration 20261110000019): owner / admin decide, everyone
  // sees their own requests. Hidden while the migration is not applied.
  { href: APPROVALS_HREF, labelKey: 'prodShell.nav.approvals', icon: BadgeCheck },
  {
    href: '/zavod-malumotnomalar', labelKey: 'production.nav.catalog', icon: BookOpen, noLink: true,
    children: [
      { href: '/zavod-mahsulotlar', labelKey: 'production.nav.items', icon: ShoppingBag, permKey: 'prod_catalog' },
      { href: '/zavod-guruhlar', labelKey: 'production.nav.groups', icon: Tag, permKey: 'prod_catalog' },
      { href: '/zavod-retseptlar', labelKey: 'production.nav.recipes', icon: ClipboardList, permKey: 'prod_catalog' },
    ],
  },
]

// Firms with both sections on (retail + production): same groups under a
// "Zavod" section; Xarajatlar and Valyuta kurslari stay only in the retail
// Moliya group. Gated by PRODUCTION_MODULE_FEATURE, which navFeaturesFor()
// sets from company.modules.production (not the raw 'production' row, so a
// production-type firm that also enables retail gets them too).
const PRODUCTION_MODULE_FEATURE = '__production_module'
const PRODUCTION_ADDON_ITEMS: NavEntry[] = PRODUCTION_GROUPS.map(item => ({
  ...item,
  featureKey: PRODUCTION_MODULE_FEATURE,
  section: 'production' as const,
  ...(item.children ? { children: item.children.filter(c => !c.retailHasOwn) } : {}),
}))

export const NAV_ITEMS: NavEntry[] = [
  { href: '/dashboard', labelKey: 'sidebar.dashboard', icon: LayoutDashboard, permKey: 'dashboard' },
  { href: '/pos', labelKey: 'sidebar.pos', icon: ShoppingCart, permKey: 'pos' },
  {
    href: '/mijozlar', labelKey: 'sidebar.customersGroup', icon: Users, noLink: true,
    children: [
      { href: '/customers', labelKey: 'sidebar.customers', icon: Contact, permKey: 'customers' },
      { href: '/sotuvlar/tezkor', labelKey: 'prodDilbah.quickSale', icon: Zap, permKey: 'arxiv' },
      { href: '/sotuvlar', labelKey: 'sidebar.sales', icon: Receipt, permKey: 'arxiv' },
      { href: '/qaytarishlar', labelKey: 'sidebar.returns', icon: RotateCcw, permKey: 'arxiv' },
      { href: '/tolovlar', labelKey: 'sidebar.payments', icon: CreditCard, permKey: 'arxiv' },
      { href: '/kafel-vizualizatsiya', labelKey: 'sidebar.tileVisualizer', icon: ImagePlus, permKey: 'pos', featureKey: 'tile_visualizer' },
    ],
  },
  {
    href: '/operatsiyalar', labelKey: 'sidebar.operations', icon: ClipboardList, noLink: true,
    children: [
      { href: '/inventarizatsiya', labelKey: 'sidebar.inventarizatsiya', icon: ClipboardCheck, permKey: 'inventory' },
      { href: '/brak', labelKey: 'sidebar.brak', icon: Trash2, permKey: 'brak' },
      { href: '/peremeshenie', labelKey: 'sidebar.peremeshenie', icon: ArrowLeftRight, permKey: 'peremeshenie' },
    ],
  },
  {
    // Own group; children use distinct top-level paths so prefix-based
    // active highlighting doesn't light up the list on its sibling pages.
    // Permissions are per child (not on the group) so a kirim-only user
    // still sees Kirim here; the group hides itself when no child is left.
    href: '/yetkazuvchilar-bolimi', labelKey: 'sidebar.suppliers', icon: Truck, noLink: true,
    children: [
      { href: '/kirim', labelKey: 'sidebar.kirim', icon: PackagePlus, permKey: 'kirim' },
      { href: '/boshlangich-qoldiq', labelKey: 'sidebar.openingStock', icon: PackageOpen, permKey: 'kirim' },
      { href: '/yetkazuvchilar', labelKey: 'sidebar.suppliersList', icon: Contact, permKey: 'yetkazuvchilar' },
      { href: '/yetkazuvchi-qaytarish', labelKey: 'sidebar.supplierReturns', icon: RotateCcw, permKey: 'yetkazuvchilar' },
      { href: '/yetkazuvchi-tolovlar', labelKey: 'sidebar.supplierPayments', icon: CreditCard, permKey: 'yetkazuvchilar' },
    ],
  },
  {
    href: '/data', labelKey: 'sidebar.data', icon: Database, noLink: true,
    children: [
      { href: '/mahsulotlar', labelKey: 'sidebar.products', icon: ShoppingBag, permKey: 'mahsulotlar' },
      { href: '/mahsulot-guruhi', labelKey: 'sidebar.productGroups', icon: Tag, permKey: 'mahsulot_guruhi' },
      { href: '/omborlar', labelKey: 'sidebar.warehouses', icon: Warehouse, permKey: 'inventory' },
      { href: '/filiallar', labelKey: 'branches.nav', icon: Store, allBranchRolesOnly: true },
      { href: '/prays-list', labelKey: 'sidebar.priceLists', icon: ListOrdered, permKey: 'mahsulotlar' },
    ],
  },
  {
    href: '/hr', labelKey: 'sidebar.hrModule', icon: Users, noLink: true, permKey: 'hr', featureKey: 'hr',
    children: [
      { href: '/hr/bolimlar', labelKey: 'sidebar.bolimlar', icon: Building2 },
      { href: '/hr/lavozim', labelKey: 'sidebar.lavozim', icon: Briefcase },
      { href: '/hr/xodim', labelKey: 'sidebar.xodim', icon: User },
      { href: '/hr/mukofot-jarima-turlari', labelKey: 'sidebar.mukofotJarimaTurlari', icon: Tag },
      { href: '/hr/mukofot-jarimalar', labelKey: 'sidebar.mukofotJarimalar', icon: Target },
      { href: '/hr/ish-grafigi', labelKey: 'sidebar.ishGrafigi', icon: CalendarCheck },
      { href: '/hr/oyliklar', labelKey: 'sidebar.oyliklar', icon: Banknote },
      { href: '/hr/grafik', labelKey: 'sidebar.grafik', icon: LineChart },
    ],
  },
  {
    href: '/reports', labelKey: 'sidebar.reports', icon: BarChart2, noLink: true, permKey: 'reports', featureKey: 'reports',
    children: [
      { href: '/reports/moliya', labelKey: 'sidebar.reportsMoliya', icon: BarChart2, permKey: 'reports_moliya' },
      { href: '/reports/foyda', labelKey: 'sidebar.reportsFoyda', icon: TrendingUp, permKey: 'reports_foyda' },
      { href: '/reports/sotuvlar', labelKey: 'sidebar.reportsSales', icon: ShoppingCart, permKey: 'reports_sotuvlar' },
      { href: '/reports/sotuvchilar', labelKey: 'sidebar.reportsSellers', icon: ShoppingCart, permKey: 'reports_sotuvlar' },
      { href: '/reports/markaz', labelKey: 'sidebar.reportsHub', icon: Search, permKey: 'reports_sotuvlar' },
      { href: '/reports/sotuv-hisoboti', labelKey: 'sidebar.reportsSalesDetail', icon: ClipboardList, permKey: 'reports_sotuvlar' },
      { href: '/reports/qiyosiy', labelKey: 'sidebar.reportsCompare', icon: Scale, permKey: 'reports_sotuvlar' },
      { href: '/reports/yetkazuvchilar', labelKey: 'sidebar.reportsSuppliers', icon: Truck, permKey: 'reports_yetkazuvchilar' },
      { href: '/reports/kirim', labelKey: 'sidebar.reportsKirim', icon: ArrowDownCircle, permKey: 'reports_kirim' },
      { href: '/reports/peremeshenie', labelKey: 'sidebar.reportsPeremeshenie', icon: ArrowLeftRight, permKey: 'reports_peremeshenie' },
      { href: '/reports/spisaniya', labelKey: 'sidebar.reportsWriteoff', icon: Trash2, permKey: 'reports_spisaniya' },
      { href: '/reports/xarajatlar', labelKey: 'sidebar.reportsExpenses', icon: Receipt, permKey: 'reports_xarajatlar' },
      { href: '/reports/inventar', labelKey: 'sidebar.reportsInventar', icon: Package, permKey: 'reports_inventar' },
    ],
  },
  {
    href: '/moliya', labelKey: 'sidebar.finance', icon: Wallet, noLink: true,
    children: [
      { href: '/kassa', labelKey: 'sidebar.kassa', icon: Wallet, permKey: 'reports_moliya' },
      { href: '/xarajatlar', labelKey: 'sidebar.expenses', icon: Receipt, permKey: 'xarajatlar', featureKey: 'expenses' },
      { href: '/valyuta-kurslari', labelKey: 'sidebar.exchangeRates', icon: TrendingUp, permKey: 'sozlamalar' },
    ],
  },
  // Production add-on module (retail firms): see PRODUCTION_ADDON_ITEMS.
  ...PRODUCTION_ADDON_ITEMS,
  { href: '/marketing', labelKey: 'sidebar.marketing', icon: Megaphone, permKey: 'marketing', featureKey: 'marketing' },
  { href: '/requests', labelKey: 'sidebar.requests', icon: MessageSquare, permKey: 'requests' },
  { href: '/jamoa', labelKey: 'sidebar.jamoa', icon: UserCog, permKey: 'jamoa' },
  { href: '/arxiv', labelKey: 'sidebar.arxiv', icon: Archive, permKey: 'arxiv' },
]

// Production firms (business_type = 'production'). Only production + shared
// modules; route access is enforced in proxy.ts and by has_permission().
export const PRODUCTION_NAV_ITEMS: NavEntry[] = [
  { href: '/dashboard', labelKey: 'sidebar.dashboard', icon: LayoutDashboard, permKey: 'dashboard' },
  ...PRODUCTION_GROUPS,
  {
    href: '/hr', labelKey: 'sidebar.hrModule', icon: Users, noLink: true, permKey: 'hr', featureKey: 'hr',
    children: [
      { href: '/hr/bolimlar', labelKey: 'sidebar.bolimlar', icon: Building2 },
      { href: '/hr/lavozim', labelKey: 'sidebar.lavozim', icon: Briefcase },
      { href: '/hr/xodim', labelKey: 'sidebar.xodim', icon: User },
      { href: '/hr/mukofot-jarima-turlari', labelKey: 'sidebar.mukofotJarimaTurlari', icon: Tag },
      { href: '/hr/mukofot-jarimalar', labelKey: 'sidebar.mukofotJarimalar', icon: Target },
      { href: '/hr/ish-grafigi', labelKey: 'sidebar.ishGrafigi', icon: CalendarCheck },
      { href: '/hr/oyliklar', labelKey: 'sidebar.oyliklar', icon: Banknote },
      { href: '/hr/grafik', labelKey: 'sidebar.grafik', icon: LineChart },
    ],
  },
  { href: '/jamoa', labelKey: 'sidebar.jamoa', icon: UserCog, permKey: 'jamoa' },
]

// Distributsiya section (company_features 'distribution'): a standalone system
// like "Zavod" (own catalog, stock, clients, cash; migration 20261130000001).
const D = { permKey: 'distribution' as const, featureKey: 'distribution' }
export const DISTRIBUTION_ITEMS: NavEntry[] = ([
  { href: '/distributsiya', labelKey: 'dist.nav.home', icon: LayoutDashboard, exact: true, ...D },
  {
    href: '/distributsiya/zayavki', labelKey: 'dist.nav.ordersGroup', icon: ClipboardList, noLink: true, ...D,
    children: [
      { href: '/distributsiya/buyurtmalar', labelKey: 'dist.nav.orders', icon: ClipboardList, ...D },
      { href: '/distributsiya/buyurtmalar/yangi', labelKey: 'dist.nav.newOrder', icon: PackagePlus, exact: true, ...D },
    ],
  },
  {
    href: '/distributsiya/klientlar', labelKey: 'dist.nav.clientsGroup', icon: Contact, noLink: true, ...D,
    children: [
      { href: '/distributsiya/mijozlar', labelKey: 'dist.nav.clients', icon: Contact, ...D },
      { href: '/distributsiya/balanslar', labelKey: 'dist.nav.balances', icon: Scale, ...D },
      { href: '/distributsiya/akt-sverka', labelKey: 'dist.nav.akt', icon: ReceiptText, ...D },
      { href: '/distributsiya/qarzlar', labelKey: 'dist.nav.debts', icon: ReceiptText, ...D },
    ],
  },
  {
    href: '/distributsiya/sklad', labelKey: 'dist.nav.skladGroup', icon: Warehouse, noLink: true, ...D,
    children: [
      { href: '/distributsiya/qoldiq', labelKey: 'dist.nav.stockShort', icon: Boxes, ...D },
      { href: '/distributsiya/kochirish', labelKey: 'dist.nav.transfers', icon: ArrowLeftRight, ...D },
      { href: '/distributsiya/hisobdan-chiqarish', labelKey: 'dist.nav.writeoffs', icon: Trash2, ...D },
      { href: '/distributsiya/inventarizatsiya', labelKey: 'dist.nav.counts', icon: ClipboardCheck, ...D },
    ],
  },
  {
    href: '/distributsiya/yetkazuvchilar-bolimi', labelKey: 'dist.nav.suppliersGroup', icon: Truck, noLink: true, ...D,
    children: [
      { href: '/distributsiya/kirim', labelKey: 'dist.nav.receipts', icon: PackagePlus, ...D },
      { href: '/distributsiya/yetkazuvchilar', labelKey: 'dist.nav.suppliers', icon: Contact, ...D },
      { href: '/distributsiya/yetkazuvchi-qaytarish', labelKey: 'dist.nav.supplierReturns', icon: RotateCcw, ...D },
    ],
  },
  {
    href: '/distributsiya/malumotlar', labelKey: 'dist.nav.dataGroup', icon: Database, noLink: true, ...D,
    children: [
      { href: '/distributsiya/mahsulotlar', labelKey: 'dist.nav.products', icon: Package, ...D },
      { href: '/distributsiya/narxlar', labelKey: 'dist.nav.prices', icon: Tags, ...D },
      { href: '/distributsiya/omborlar', labelKey: 'dist.nav.warehouses', icon: Store, ...D },
    ],
  },
  {
    href: '/distributsiya/kassa-bolimi', labelKey: 'dist.nav.kassaGroup', icon: Wallet, noLink: true, ...D,
    children: [
      { href: '/distributsiya/tolovlar', labelKey: 'dist.nav.clientPayments', icon: HandCoins, ...D },
      { href: '/distributsiya/tasdiqlash', labelKey: 'dist.nav.approvals', icon: BadgeCheck, ...D },
      { href: '/distributsiya/kassa', labelKey: 'dist.nav.cashboxes', icon: Landmark, ...D },
    ],
  },
  { href: '/distributsiya/hisobotlar', labelKey: 'dist.nav.reports', icon: FileBarChart, ...D },
  {
    href: '/distributsiya/jamoa', labelKey: 'dist.nav.teamGroup', icon: Users, noLink: true, ...D,
    children: [
      { href: '/distributsiya/agentlar', labelKey: 'dist.nav.agents', icon: User, ...D },
      { href: '/distributsiya/supervayzerlar', labelKey: 'dist.nav.supervisors', icon: UserCog, ...D },
      { href: '/distributsiya/ekspeditorlar', labelKey: 'dist.nav.expeditors', icon: Truck, ...D },
    ],
  },
  { href: '/distributsiya/sozlamalar', labelKey: 'dist.nav.settings', icon: Settings, ...D },
] as NavEntry[]).map(i => ({ ...i, section: 'distribution' as const }))

/** Only the shared modules: fallback when neither section is on (UI blocks it). */
const SHARED_ONLY_NAV_ITEMS: NavEntry[] = PRODUCTION_NAV_ITEMS.filter(i => !PRODUCTION_GROUPS.includes(i))

/**
 * Nav tree for the firm's sections: production only -> the plant nav;
 * retail on -> the retail nav (plus the "Zavod" section when production is
 * on too, see navFeaturesFor); neither -> shared modules only.
 */
export function navItemsForModules(modules: CompanyModules | null | undefined): NavEntry[] {
  const m = modules ?? { retail: true, production: false }
  const base = m.retail ? NAV_ITEMS : m.production ? PRODUCTION_NAV_ITEMS : SHARED_ONLY_NAV_ITEMS
  if (!m.distribution) return base
  // Distributsiya-only firm: its own home replaces the shared dashboard (no second "Bosh sahifa").
  if (!m.retail && !m.production) {
    const rest = base.filter(i => i.href !== '/dashboard')
    // No "DISTRIBUTSIYA" section header either: the whole menu is the section.
    const own = DISTRIBUTION_ITEMS.map(i => ({ ...i, section: undefined }))
    return [...own, ...rest]
  }
  // Distributsiya block goes before Jamoa (or at the end).
  const at = base.findIndex(i => i.href === '/jamoa')
  return at < 0 ? [...base, ...DISTRIBUTION_ITEMS] : [...base.slice(0, at), ...DISTRIBUTION_ITEMS, ...base.slice(at)]
}

/** Feature map for filterNavItems with the production-section flag merged in. */
export function navFeaturesFor(features: Record<string, boolean>, modules: CompanyModules | null | undefined): Record<string, boolean> {
  return { ...features, [PRODUCTION_MODULE_FEATURE]: !!modules?.production }
}

export const ADMIN_NAV_ITEM: NavEntry = {
  href: '/super-admin', labelKey: 'sidebar.adminPanel', icon: Crown, noLink: true,
  children: [
    { href: '/super-admin/firms', labelKey: 'sidebar.firmalar', icon: Building2 },
    { href: '/super-admin/modullar', labelKey: 'sidebar.modules', icon: Package },
    { href: '/super-admin/tolovlar', labelKey: 'sidebar.billingRequests', icon: Wallet },
  ],
}

export const SETTINGS_NAV_ITEM: NavEntry = {
  href: '/sozlamalar', labelKey: 'sidebar.settings', icon: Settings, permKey: 'sozlamalar',
}

const under = (pathname: string, href: string) => pathname === href || pathname.startsWith(href + '/')

function isActive(pathname: string, href: string, exact = false) {
  if (pathname === href) return true
  if (exact || !under(pathname, href)) return false
  // A more specific menu entry wins: /sotuvlar/tezkor must not light "Sotuvlar" too.
  return ![...NAV_ITEMS, ...PRODUCTION_NAV_ITEMS, ...DISTRIBUTION_ITEMS]
    .flatMap(i => [i, ...(i.children ?? [])])
    .some(i => i.href.length > href.length && i.href.startsWith(href + '/') && under(pathname, i.href))
}

function groupActive(pathname: string, item: NavEntry) {
  return isActive(pathname, item.href) || (item.children?.some(c => isActive(pathname, c.href, c.exact)) ?? false)
}

/** Drops the user's hidden leaves (prefs.hidden_menu); a link-less group left empty disappears. */
function withoutHidden(items: NavEntry[], hidden: Set<string>, drop: (href: string) => boolean): NavEntry[] {
  return items.reduce<NavEntry[]>((acc, item) => {
    if (item.children) {
      const children = item.children.filter(c => !hidden.has(c.href) && !drop(c.href))
      if (item.noLink && children.length === 0) return acc
      acc.push({ ...item, children })
    } else if (!hidden.has(item.href) && !drop(item.href)) {
      acc.push(item)
    }
    return acc
  }, [])
}

/** Every linkable leaf of the visible nav (favorites resolve against this, so permissions apply). */
function navLeaves(items: NavEntry[]): NavLeaf[] {
  const out: NavLeaf[] = []
  for (const item of items) {
    if (item.children) {
      if (!item.noLink) out.push(item)
      out.push(...item.children)
    } else {
      out.push(item)
    }
  }
  return out
}

export function filterNavItems(items: NavEntry[], permissions: Permissions, isOwner: boolean, features: Record<string, boolean>, isAllBranchUser: boolean): NavEntry[] {
  return items.reduce<NavEntry[]>((acc, item) => {
    if (item.featureKey && !features[item.featureKey]) return acc
    if (item.allBranchRolesOnly && !isAllBranchUser) return acc
    if (item.ownerOnly && !isOwner) return acc
    if (!isOwner && item.permKey && !permissions[item.permKey]) return acc
    if (item.children) {
      // Child-level featureKey applies to owners too (module disabled for the
      // company); child-level permKey only to non-owners, same as top level.
      const children = item.children.filter(c =>
        (!c.featureKey || features[c.featureKey]) &&
        (!c.allBranchRolesOnly || isAllBranchUser) &&
        (!c.ownerOnly || isOwner) &&
        (isOwner || !c.permKey || permissions[c.permKey]),
      )
      if (item.noLink && children.length === 0) return acc
      acc.push({ ...item, children })
      return acc
    }
    acc.push(item)
    return acc
  }, [])
}

export function Sidebar({ forceExpanded = false }: SidebarProps) {
  const pathname = usePathname()
  const prefetchOnHover = useHoverPrefetch()
  const { t } = useLanguage()
  const { isSuperAdmin: isAdmin, profile, company } = useSession()
  const modules = company?.modules
  const isProduction = !!modules && modules.production && !modules.retail
  // Until the profile loads, keep the previous defaults (owner + all
  // permissions) so the nav doesn't flash empty.
  const isOwner = profile ? profile.role === 'owner' : true
  const permissions: Permissions = profile
    ? withDefaultPermissions(profile.permissions as Partial<Permissions> | null)
    : DEFAULT_PERMISSIONS
  // Unlike isOwner, default to hidden while loading so staff never see a
  // flash of the owner/admin-only Filiallar item.
  const isAllBranchUser = profile ? isAllBranchRole(profile.role) : false
  const [storedCollapsed, setStoredCollapsed] = useLocalStorage<boolean>('sidebar-collapsed', false)
  const { features: rawFeatures } = useFeatures()
  const features = navFeaturesFor(rawFeatures, modules)

  const collapsed = forceExpanded ? false : storedCollapsed
  // Collapsed-mode label tooltip. Rendered in a portal with fixed position:
  // the aside is overflow-hidden (and the nav scrolls), which clipped an
  // absolutely positioned tooltip to the 64 px rail, so it was never visible.
  const [tip, setTip] = useState<{ label: string; top: number; left: number } | null>(null)
  useEffect(() => { if (!collapsed) setTip(null) }, [collapsed])

  // Menu favorites / hidden leaves (lib/prefs.ts) and the approvals badge.
  const { prefs, save: savePrefs } = usePrefs()
  const [editMenu, setEditMenu] = useState(false)
  const notif = useProdNotifications()
  const pendingApprovals = notif.items.find(n => n.kind === 'pending_approvals')?.count ?? 0
  const hiddenSet = new Set(editMenu ? [] : prefs.hiddenMenu)
  // The approval queue is shown only while the firm has approvals switched on
  // (prod_control_settings.approvals_enabled, migration 20; default off).
  const [approvalsOn, setApprovalsOn] = useState(false)
  useEffect(() => {
    if (!notif.available) return
    let cancelled = false
    const load = () => {
      createClient().from('prod_control_settings').select('approvals_enabled').maybeSingle()
        .then(({ data, error }) => { if (!cancelled) setApprovalsOn(!error && Boolean((data as { approvals_enabled?: boolean } | null)?.approvals_enabled)) })
    }
    load()
    window.addEventListener('stylepro:approvals-changed', load)
    return () => { cancelled = true; window.removeEventListener('stylepro:approvals-changed', load) }
  }, [notif.available])
  // Sections the company switched off in Sozlamalar -> Do'kon turi (retail only).
  const { isHidden: companyHidden } = useCompanyHiddenPath()
  const dropHref = (href: string) => (href === APPROVALS_HREF && (!notif.available || !approvalsOn)) || companyHidden(href)

  // Firm not loaded yet: no items (a default retail menu used to flash before a distribution-only one).
  const permittedNavItems = !isAdmin && !company ? [] : filterNavItems(navItemsForModules(modules), permissions, isOwner, features, isAllBranchUser)
  const filteredNavItems = withoutHidden(permittedNavItems, hiddenSet, dropHref)
  const filteredSettingsItem = filterNavItems([SETTINGS_NAV_ITEM], permissions, isOwner, features, isAllBranchUser)[0]
  const leafByHref = new Map(navLeaves([...withoutHidden(permittedNavItems, new Set(), dropHref), ...(filteredSettingsItem ? [filteredSettingsItem] : [])]).map(l => [l.href, l]))
  const favoriteLeaves = prefs.favorites.map(h => leafByHref.get(h)).filter((l): l is NavLeaf => !!l)
  const favSet = new Set(prefs.favorites)
  const hiddenPrefSet = new Set(prefs.hiddenMenu)

  function toggleFavorite(href: string) {
    const next = favSet.has(href) ? prefs.favorites.filter(h => h !== href) : [...prefs.favorites, href].slice(-FAVORITES_MAX)
    void savePrefs({ favorites: next })
  }

  function toggleHidden(href: string) {
    const next = hiddenPrefSet.has(href) ? prefs.hiddenMenu.filter(h => h !== href) : [...prefs.hiddenMenu, href]
    void savePrefs({ hiddenMenu: next })
  }
  const navItems = isAdmin ? [...filteredNavItems, ADMIN_NAV_ITEM] : filteredNavItems
  const groups = [...navItems, ...(filteredSettingsItem ? [filteredSettingsItem] : [])].filter(i => i.children)

  // Only the active route's group is open after login / navigation; the
  // cashier can still open other groups by hand (they close again on the
  // next page change). In collapsed mode groups render as icons, so the set
  // is simply ignored. Not persisted: a remembered set grew until every
  // group was open.
  const [openGroups, setOpenGroups] = useState<string[]>([])
  const openSet = new Set(openGroups)

  // Re-run when the visible groups change too (features / session load after
  // the first render), so the group of the active route opens on a hard reload.
  const groupKey = groups.map(g => g.href).join('|')
  useEffect(() => {
    const active = groups.find(g => groupActive(pathname, g))
    setOpenGroups(active ? [active.href] : [])
  }, [pathname, isProduction, groupKey]) // eslint-disable-line react-hooks/exhaustive-deps

  function toggleGroup(href: string) {
    setOpenGroups(prev => {
      const list = Array.isArray(prev) ? prev : []
      return list.includes(href) ? list.filter(h => h !== href) : [...list, href]
    })
  }

  // ─── Monochrome nav icon ──────────────────────────────────────────────────
  function renderIcon(icon: LucideIcon, active: boolean, small = false) {
    const Icon = icon
    return (
      <Icon className={cn(
        'shrink-0',
        small ? 'h-4 w-4' : 'h-[18px] w-[18px]',
        active ? 'text-blue-600' : 'text-gray-500 dark:text-gray-400',
      )} />
    )
  }

  // ─── Collapsed icon-only item (with hover tooltip) ──────────────────────────
  function renderCollapsedItem(key: string, icon: LucideIcon, label: string, active: boolean, onClick?: () => void, href?: string) {
    const itemCls = cn(
      'flex h-10 w-full items-center justify-center rounded-lg transition-colors',
      active
        ? 'bg-blue-50 dark:bg-blue-100'
        : 'text-gray-600 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-800/60',
    )

    return (
      <div
        key={key}
        className="relative"
        onMouseEnter={e => showTip(label, e.currentTarget)}
        onMouseLeave={() => setTip(null)}
        onFocus={e => showTip(label, e.currentTarget)}
        onBlur={() => setTip(null)}
      >
        {href ? (
          <Link href={href} prefetch={false} onMouseEnter={() => prefetchOnHover(href)} onFocus={() => prefetchOnHover(href)} className={itemCls}>
            {renderIcon(icon, active)}
          </Link>
        ) : (
          <button type="button" onClick={onClick} className={itemCls}>
            {renderIcon(icon, active)}
          </button>
        )}
      </div>
    )
  }

  function showTip(label: string, el: HTMLElement) {
    const r = el.getBoundingClientRect()
    setTip({ label, top: r.top + r.height / 2, left: r.right + 12 })
  }

  // ─── Expanded leaf item ──────────────────────────────────────────────────────
  function renderExpandedLeaf(key: string, href: string, icon: LucideIcon, label: string, active: boolean, small = false) {
    const isFav = favSet.has(href)
    const isHidden = hiddenPrefSet.has(href)
    const badge = href === APPROVALS_HREF && pendingApprovals > 0 ? pendingApprovals : 0
    return (
      <div key={key} className={cn('group/leaf relative', editMenu && isHidden && 'opacity-50')}>
        <Link
          href={href}
          prefetch={false}
          onMouseEnter={() => prefetchOnHover(href)}
          onFocus={() => prefetchOnHover(href)}
          className={cn(
            'flex items-center gap-3 rounded-lg transition-colors',
            small ? 'py-[7px] pl-10 pr-8 text-[13.5px]' : 'py-[9px] pl-3 pr-8 text-[14.5px]',
            active
              ? 'relative bg-blue-50 text-blue-700 dark:bg-blue-100 dark:text-gray-50 font-semibold before:absolute before:left-0 before:top-1.5 before:bottom-1.5 before:w-[3px] before:rounded-r-full before:bg-blue-600'
              : 'text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-800/60 hover:text-gray-900 dark:hover:text-gray-100',
          )}
        >
          {renderIcon(icon, active, small)}
          <span className="min-w-0 flex-1 truncate">{label}</span>
          {badge > 0 && (
            <span className="rounded-full bg-amber-100 dark:bg-amber-500/10 px-1.5 text-[11px] font-medium text-amber-700 dark:text-amber-400 group-hover/leaf:invisible">{badge}</span>
          )}
        </Link>
        {editMenu ? (
          <button
            type="button"
            onClick={() => toggleHidden(href)}
            title={t(isHidden ? 'prodShell.menu.show' : 'prodShell.menu.hide')}
            aria-label={t(isHidden ? 'prodShell.menu.show' : 'prodShell.menu.hide')}
            className="absolute right-1.5 top-1/2 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-md text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-800 hover:text-gray-900 dark:hover:text-gray-100 transition-colors"
          >
            {isHidden ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
          </button>
        ) : (
          <button
            type="button"
            onClick={() => toggleFavorite(href)}
            title={t(isFav ? 'prodShell.menu.unfavorite' : 'prodShell.menu.favorite')}
            aria-label={t(isFav ? 'prodShell.menu.unfavorite' : 'prodShell.menu.favorite')}
            className="absolute right-1.5 top-1/2 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-md text-gray-400 opacity-0 group-hover/leaf:opacity-100 focus-visible:opacity-100 hover:text-gray-900 dark:hover:text-gray-100 transition-opacity"
          >
            <Star className={cn('h-3.5 w-3.5', isFav && 'fill-current text-gray-700 dark:text-gray-300')} />
          </button>
        )}
      </div>
    )
  }

  /** Collapsed tooltip label: "Zavod · Sotuv" inside the production add-on section. */
  function navLabel(item: NavEntry) {
    if (item.section === 'production') return `${t('prodCash.nav.section')} · ${t(item.labelKey)}`
    if (item.section === 'distribution') return `${t('dist.nav.group')} · ${t(item.labelKey)}`
    return t(item.labelKey)
  }

  // ─── Section header (labelled divider; plain divider when collapsed) ────────
  function renderSectionHeader(item: NavEntry) {
    if (collapsed) return <div key={`section:${item.href}`} className="my-2 border-t border-gray-100 dark:border-gray-800" />
    return (
      <div key={`section:${item.href}`} className="mt-3 mb-1 flex items-center gap-2 px-2.5">
        <span className="text-[12px] font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400">{t(item.section === 'distribution' ? 'dist.nav.group' : 'prodCash.nav.section')}</span>
        <span className="h-px flex-1 bg-gray-100 dark:bg-gray-800" />
      </div>
    )
  }

  // ─── Main renderItem ─────────────────────────────────────────────────────────
  function renderItem(item: NavEntry) {
    const Icon = item.icon

    if (item.children) {
      const active = groupActive(pathname, item)
      const expanded = openSet.has(item.href)

      if (collapsed) {
        return renderCollapsedItem(
          item.href, Icon, navLabel(item), active,
          () => setStoredCollapsed(false), // clicking a group in collapsed mode expands sidebar
        )
      }

      const headerCls = cn(
        'flex w-full items-center gap-3 rounded-lg py-[9px] px-3 text-[14.5px] font-medium transition-colors',
        active
          ? 'text-blue-700 dark:text-gray-50 font-semibold hover:bg-gray-100 dark:hover:bg-gray-800/60'
          : 'text-gray-800 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-gray-800/60 hover:text-gray-900 dark:hover:text-gray-100',
      )

      return (
        <div key={item.href}>
          {item.noLink ? (
            <button type="button" onClick={() => toggleGroup(item.href)} className={headerCls}>
              {renderIcon(Icon, active)}
              <span className="flex-1 text-left">{t(item.labelKey)}</span>
              <ChevronDown className={cn('h-3.5 w-3.5 shrink-0 text-gray-400 dark:text-gray-500 transition-transform duration-200', expanded ? 'rotate-0' : '-rotate-90')} />
            </button>
          ) : (
            <Link href={item.href} prefetch={false} onMouseEnter={() => prefetchOnHover(item.href)} onFocus={() => prefetchOnHover(item.href)} onClick={() => toggleGroup(item.href)} className={headerCls}>
              {renderIcon(Icon, active)}
              <span className="flex-1">{t(item.labelKey)}</span>
              <ChevronDown className={cn('h-3.5 w-3.5 shrink-0 text-gray-400 dark:text-gray-500 transition-transform duration-200', expanded ? 'rotate-0' : '-rotate-90')} />
            </Link>
          )}
          <div className={cn('overflow-hidden transition-[max-height,opacity,margin] duration-200 ease-in-out', expanded ? 'mt-0.5 max-h-[48rem] opacity-100' : 'max-h-0 opacity-0')}>
            <div className="space-y-0.5">
              {item.children.map(child =>
                renderExpandedLeaf(child.href, child.href, child.icon, t(child.labelKey), isActive(pathname, child.href, child.exact), true)
              )}
            </div>
          </div>
        </div>
      )
    }

    const active = isActive(pathname, item.href, item.exact)

    if (collapsed) {
      return renderCollapsedItem(item.href, Icon, navLabel(item), active, undefined, item.href)
    }

    return renderExpandedLeaf(item.href, item.href, Icon, t(item.labelKey), active, false)
  }

  return (
    <aside
      className={cn(
        'dolphy-sidebar flex h-full flex-col shrink-0 overflow-hidden bg-sidebar',
        'transition-[width] duration-200 ease-in-out',
        collapsed ? 'w-16' : 'w-64',
      )}
    >
      {/* ── Company header card ─────────────────────────────────────────────── */}
      <div className={cn('shrink-0 pt-3', collapsed ? 'px-2' : 'px-3')}>
        {collapsed ? (
          <button
            type="button"
            onClick={() => setStoredCollapsed(false)}
            className="flex h-10 w-full items-center justify-center rounded-lg bg-gray-50 dark:bg-gray-800 hover:bg-gray-100 dark:hover:bg-gray-800/70 transition-colors"
            title={t('sidebar.expand')}
          >
            <DolphyMark onDark className="h-[18px]" />
          </button>
        ) : (
          <button
            type="button"
            onClick={() => setStoredCollapsed(true)}
            title={t('sidebar.collapse')}
            className="flex w-full items-center gap-2.5 rounded-xl border border-gray-100 dark:border-gray-800 bg-gray-50 dark:bg-gray-800/50 px-2.5 py-2 hover:bg-gray-100 dark:hover:bg-gray-800 transition-colors"
          >
            <span className="flex min-w-0 flex-1 items-center gap-2">
              <DolphyLogo onDark className="[&_img]:h-6" />
            </span>
            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-gray-400 dark:text-gray-500" />
          </button>
        )}
      </div>

      {/* ── Search (opens the Ctrl+K command palette) ─────────────────────────── */}
      <div className={cn('shrink-0 pt-2', collapsed ? 'px-2' : 'px-3')}>
        {collapsed ? (
          <button
            type="button"
            onClick={openCommandPalette}
            title={t('prodShell.cmdk.open')}
            className="flex h-9 w-full items-center justify-center rounded-lg text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-800/60 transition-colors"
          >
            <Search className="h-4 w-4" />
          </button>
        ) : (
          <button
            type="button"
            onClick={openCommandPalette}
            className="flex h-9 w-full items-center gap-2 rounded-lg border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-900 px-2.5 text-left text-[13px] text-gray-400 dark:text-gray-500 hover:border-gray-300 dark:hover:border-gray-600 transition-colors"
          >
            <Search className="h-3.5 w-3.5 shrink-0" />
            <span className="flex-1 truncate">{t('prodShell.cmdk.open')}</span>
          </button>
        )}
      </div>

      {/* ── Nav ──────────────────────────────────────────────────────────────── */}
      <nav onScroll={() => setTip(null)} className={cn('flex-1 py-2 space-y-0.5 overflow-y-auto', collapsed ? 'px-2' : 'px-2.5')}>
        {favoriteLeaves.length > 0 && !editMenu && (
          <>
            {!collapsed && (
              <div className="mb-1 flex items-center gap-2 px-2.5">
                <span className="text-[12px] font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400">{t('prodShell.menu.favorites')}</span>
                <span className="h-px flex-1 bg-gray-100 dark:bg-gray-800" />
              </div>
            )}
            {favoriteLeaves.map(leaf => collapsed
              ? renderCollapsedItem(`fav:${leaf.href}`, leaf.icon, t(leaf.labelKey), isActive(pathname, leaf.href, leaf.exact), undefined, leaf.href)
              : renderExpandedLeaf(`fav:${leaf.href}`, leaf.href, leaf.icon, t(leaf.labelKey), isActive(pathname, leaf.href, leaf.exact)))}
            <div className="my-2 border-t border-gray-100 dark:border-gray-800" />
          </>
        )}
        {filteredNavItems.map((item, i) => {
          const sectionStart = !!item.section && filteredNavItems[i - 1]?.section !== item.section
          const sectionEnd = !!item.section && i < filteredNavItems.length - 1 && !filteredNavItems[i + 1]?.section
          return (
            <Fragment key={item.href}>
              {sectionStart && renderSectionHeader(item)}
              {renderItem(item)}
              {sectionEnd && <div className="my-2 border-t border-gray-100 dark:border-gray-800" />}
            </Fragment>
          )
        })}

        {isAdmin && (
          <>
            <div className="my-2 border-t border-gray-100 dark:border-gray-800" />
            {renderItem(ADMIN_NAV_ITEM)}
          </>
        )}

        {filteredSettingsItem && (
          <>
            <div className="my-2 border-t border-gray-100 dark:border-gray-800" />
            {renderItem(filteredSettingsItem)}
          </>
        )}

        {!collapsed && !isAdmin && (
          <button
            type="button"
            onClick={() => setEditMenu(v => !v)}
            className={cn(
              'mt-1 flex w-full items-center gap-2.5 rounded-lg py-1.5 px-2.5 text-[12.5px] transition-colors',
              editMenu
                ? 'bg-gray-100 dark:bg-gray-900 shadow-sm border border-gray-200 dark:border-gray-700 text-gray-900 dark:text-gray-100 font-medium'
                : 'text-gray-400 dark:text-gray-500 hover:text-gray-900 dark:hover:text-gray-100',
            )}
          >
            <SlidersHorizontal className="h-3.5 w-3.5 shrink-0" />
            {t(editMenu ? 'prodShell.menu.done' : 'prodShell.menu.customize')}
          </button>
        )}
      </nav>
      {collapsed && tip && createPortal(
        <span
          role="tooltip"
          style={{ position: 'fixed', top: tip.top, left: tip.left }}
          className="pointer-events-none z-[70] -translate-y-1/2 whitespace-nowrap rounded-md bg-gray-900 px-2.5 py-1.5 text-[12px] font-medium text-white shadow-lg"
        >
          {tip.label}
        </span>,
        document.body,
      )}
    </aside>
  )
}
