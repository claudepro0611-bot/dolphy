// Company business type. Set once by the super admin on firm creation and
// immutable afterwards (DB trigger). It is only the DEFAULT of the firm's
// sections: the super admin can switch the "retail" (Chakana savdo) and
// "production" (Ishlab chiqarish) sections on/off per firm through
// company_features rows, see companyModules().
//
// This is the single source of truth for route access by business type, used
// by the proxy guard (lib/supabase/middleware.ts). The DB enforces the same
// split in has_permission() / assert_business_type(), so this is defence in
// depth, not the only boundary.

export type BusinessType = 'retail' | 'production'

export const BUSINESS_TYPES: BusinessType[] = ['retail', 'production']

/** Routes that exist only for production firms. */
export const PRODUCTION_PREFIXES = [
  '/ishlab-chiqarish',
  '/separatsiya',
  '/qayta-ishlash',
  '/xom-ashyo-kirim',
  '/zavod-qoldiq',
  '/zavod-mahsulotlar',
  '/zavod-guruhlar',
  '/zavod-omborlar',
  '/zavod-kochirish',
  '/zavod-hisobdan-chiqarish',
  '/zavod-inventarizatsiya',
  '/zavod-boshlangich-qoldiq',
  '/zavod-narx-tuzatish',
  '/zavod-retseptlar',
  '/taminot',
  '/zavod-yetkazuvchilar',
  '/zavod-yetkazuvchi-tolovlar',
  '/sut-qabuli',
  '/zavod-hisobotlar',
  // Wholesale sales (migration 20261110000015).
  '/zavod-sotuv',
  '/zavod-qaytarishlar',
  '/zavod-mijozlar',
  '/zavod-mijoz-tolovlari',
  '/zavod-narxlar',
  // Cash & bank (migration 20261110000016). '/zavod-kassa' does not match
  // '/zavod-kassa-orderlar' (prefix match is on '<p>/').
  '/zavod-kassa',
  '/zavod-kassa-orderlar',
  '/zavod-kassa-otkazmalar',
  // Controls & audit (migration 20261110000017); role-gated in proxy.ts.
  '/zavod-nazorat',
  '/zavod-davr-yopish',
  '/zavod-audit',
  // Accounting (migration 20261110000018); role-gated in proxy.ts.
  '/zavod-xarajat-taqsimoti',
  // Approval queue (migration 20261110000019): every role (requesters see
  // their own requests); RLS + prod_decide_approval re-check owner / admin.
  '/zavod-tasdiqlar',
  // Daily production plan (migration 20261110000019).
  '/zavod-reja',
  // Customer orders (migration 20261110000021).
  '/zavod-buyurtmalar',
] as const

/** Routes both business types may open. */
export const SHARED_PREFIXES = [
  '/dashboard',
  '/xarajatlar',
  '/hr',
  '/jamoa',
  '/sozlamalar',
  '/valyuta-kurslari',
  '/super-admin',
] as const

/** Anything that is not literally 'production' is treated as retail. */
export function toBusinessType(value: unknown): BusinessType {
  return value === 'production' ? 'production' : 'retail'
}

function matchesPrefix(pathname: string, prefixes: readonly string[]) {
  return prefixes.some(p => pathname === p || pathname.startsWith(`${p}/`))
}

export function isProductionPath(pathname: string): boolean {
  return matchesPrefix(pathname, PRODUCTION_PREFIXES)
}

/** Effective sections of a firm (company_features 'retail' / 'production' switches). */
export interface CompanyModules {
  retail: boolean
  production: boolean
  /** Distributsiya section (company_features 'distribution', migration 20261128000005/7). */
  distribution?: boolean
}

/** Distributsiya pages: a standalone section with its own data (migration 20261130000001). */
export const DISTRIBUTION_PREFIXES = ['/distributsiya'] as const

/** Minimal company_features row shape needed to resolve the section switches. */
export interface ModuleFeatureRow {
  feature_key?: unknown
  is_active?: unknown
  expires_at?: unknown
}

function rowOn(row: ModuleFeatureRow, now: number): boolean {
  return row.is_active === true &&
    (row.expires_at == null || new Date(String(row.expires_at)).getTime() > now)
}

/**
 * Resolves the firm's sections. business_type is only the default; an
 * explicit company_features row ('retail' / 'production') overrides it:
 *   retail     = row ? active && unexpired : type !== 'production'
 *   production = row ? active && unexpired : type === 'production'
 * The DB resolves the same contract.
 */
export function companyModules(type: unknown, featureRows: readonly ModuleFeatureRow[] | null | undefined, now = Date.now()): CompanyModules {
  const bt = toBusinessType(type)
  const rows = Array.isArray(featureRows) ? featureRows : []
  const retailRow = rows.find(r => r.feature_key === 'retail')
  const prodRow = rows.find(r => r.feature_key === 'production')
  const distRow = rows.find(r => r.feature_key === 'distribution')
  return {
    retail: retailRow ? rowOn(retailRow, now) : bt !== 'production',
    production: prodRow ? rowOn(prodRow, now) : bt === 'production',
    distribution: distRow ? rowOn(distRow, now) : false,
  }
}

/** Production section only (retail switched off): the plant-only shell. */
export function isProductionOnly(modules: CompanyModules): boolean {
  return modules.production && !modules.retail
}

/**
 * Production routes need the production section, shared routes are always
 * open, every other (retail) route needs the retail section.
 */
export function isPathAllowed(modules: CompanyModules, pathname: string): boolean {
  if (matchesPrefix(pathname, SHARED_PREFIXES)) return true
  if (matchesPrefix(pathname, PRODUCTION_PREFIXES)) return modules.production
  if (matchesPrefix(pathname, DISTRIBUTION_PREFIXES)) return !!modules.distribution
  return modules.retail
}
