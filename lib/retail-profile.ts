// Retail shop profile: which kind of shop a retail firm is (clothing, shoe,
// perfume, food / grocery, tile or mixed) and which product-attribute modules it uses.
//
// Stored in company_settings.settings.retail (jsonb, owner-writable via the
// "Owner updates settings" RLS policy), so no migration is needed. The
// profile only seeds a preset; the owner can then fine-tune each toggle in
// Sozlamalar -> Do'kon turi, and switch profile at any time. Nothing here
// deletes data: a disabled module only hides its inputs in new/edit forms,
// existing products keep their sizes/colors.
//
// Missing / malformed config resolves to the 'mixed' preset (everything on),
// which is exactly how every firm behaved before this existed.

import { CUSTOM_SIZE_ID_RE, PIECE_SIZE_TYPE, customSizeType, type BuiltinSizeType, type CustomSizeSet, type SizeType } from '@/lib/sizes'

export type RetailProfile = 'clothing' | 'shoe' | 'perfume' | 'food' | 'tile' | 'mixed'

export const RETAIL_PROFILES: RetailProfile[] = ['clothing', 'shoe', 'perfume', 'food', 'tile', 'mixed']

export const ALL_SIZE_TYPES: BuiltinSizeType[] = ['clothing', 'pants', 'shoe', 'universal', 'volume', 'tile']

export interface RetailConfig {
  profile: RetailProfile
  /**
   * Size module. Off (food / grocery): no size grid anywhere, every product
   * has exactly one variant with size NO_SIZE ('-', lib/sizes.ts) per color,
   * created automatically by kirim. Existing sized variants stay as they are.
   */
  sizes: boolean
  /** Size types offered when creating / editing a product group (only used while `sizes` is on). */
  sizeTypes: SizeType[]
  /** The shop's own size sets (e.g. 120/110); each one is also listed in `sizeTypes` as 'custom:<id>' while it is offered. */
  customSizeSets: CustomSizeSet[]
  /** Color picker on products and the color column in kirim. */
  colors: boolean
  /** Brand field on products, brand filter / search. */
  brands: boolean
  /** Country of origin (with flag) on products — clothing shops. */
  countries: boolean
  /** Flakon: a bottle variant auto-added in POS with a volume (CompanionSection). */
  bottles: boolean
  /** Tester write-offs in Brak (stock_out_entries.writeoff_kind = 'tester'). */
  testers: boolean
  /**
   * Unit of measure per product (products.unit: dona / kg / l ...). Off: the
   * selector is hidden and new products are saved as 'dona'; units already
   * set on products are still shown and honoured.
   */
  units: boolean
  /**
   * Korobka hisobi (kafel): products.box_m2 / box_pcs on the product form; POS
   * and kirim show "N korobka + M dona" and +/- steps by one box.
   */
  packs: boolean
  /** Reserved for a future expiry-date (srok) module; no UI reads it yet. */
  expiry: boolean
  /**
   * Jir % bo'yicha partiya (dairy): "Jir bo'yicha kirim" page, stock kept per
   * fat-% batch (variant size '45%'), price = jir % x jir narxi. Off by default.
   */
  fatBatches: boolean
  /** Customer akt sverka Excel lists every sale / return line by line with its goods (screen stays brief). Off by default. */
  aktDetailedXlsx: boolean
  /** Supplier akt sverka exported to Excel: pick suppliers in the list and export them together; the supplier's own akt exports xlsx with goods. Off = CSV of the screen. */
  supplierAktXlsx: boolean
  /** Customers list: pick customers and export their akt sverka (with goods) to one Excel file (lib/customerAktBulk.ts). Off by default. */
  customerAktBulk: boolean
  /** Kirim Excel import asks which file column is what (Sana / Yetkazib beruvchi / Tovar / Miqdor / Narx) and which row is the header. Off = columns found by header text. */
  kirimColumnMap: boolean
  /** Qo'lda sotuv: always show the seller picker and let the payment type be chosen. Off by default. */
  salePickSellerPay: boolean
  /** Owner / admin may date kirim, chiqim and supplier payments any day back (DB retail_check_doc_date, migration 20261207000001). Off = 31 days. */
  docBackdateUnlimited: boolean
  /**
   * Rang bo'yicha qoldiq nazorati: low stock judged per product color (all
   * sizes and warehouses of a branch summed), shown in the header bell;
   * thresholds per color (product_color_min_stock, migration 20261128000002).
   */
  colorStock: boolean
  /**
   * Retail nav leaf hrefs (components/layout/Sidebar.tsx NAV_ITEMS) the shop
   * does not use. Hidden for every user of the company: sidebar, Ctrl+K and
   * direct URL (CompanyMenuGuard). Per-user hiding (lib/prefs.ts) is separate.
   */
  hiddenMenu: string[]
}

/** Never hideable: the landing page and settings (otherwise no way back). */
export const LOCKED_MENU = ['/dashboard', '/sozlamalar']

export const RETAIL_PRESETS: Record<RetailProfile, Omit<RetailConfig, 'profile' | 'customSizeSets'>> = {
  clothing: { sizes: true, sizeTypes: ['clothing', 'pants', 'shoe', 'universal'], colors: true, brands: true, countries: true, bottles: false, testers: false, units: false, packs: false, expiry: false, fatBatches: false, aktDetailedXlsx: false, supplierAktXlsx: false, customerAktBulk: false, kirimColumnMap: false, salePickSellerPay: false, docBackdateUnlimited: false, colorStock: true, hiddenMenu: [] },
  shoe: { sizes: true, sizeTypes: ['shoe'], colors: true, brands: true, countries: false, bottles: false, testers: false, units: false, packs: false, expiry: false, fatBatches: false, aktDetailedXlsx: false, supplierAktXlsx: false, customerAktBulk: false, kirimColumnMap: false, salePickSellerPay: false, docBackdateUnlimited: false, colorStock: true, hiddenMenu: [] },
  // Warehouses are typed clothing/footwear and a perfume counter is usually
  // a single stock point, so the multi-warehouse screens are off by default.
  perfume: { sizes: true, sizeTypes: ['volume'], colors: false, brands: true, countries: false, bottles: true, testers: true, units: false, packs: false, expiry: false, fatBatches: false, aktDetailedXlsx: false, supplierAktXlsx: false, customerAktBulk: false, kirimColumnMap: false, salePickSellerPay: false, docBackdateUnlimited: false, colorStock: false, hiddenMenu: ['/omborlar', '/peremeshenie', '/reports/peremeshenie'] },
  // Grocery: sold by the piece / kg / l, no sizes, colors, flakon or testers.
  // No retail screen is size-specific, so every screen a grocery uses (POS,
  // kirim, brak, inventarizatsiya, peremeshenie, suppliers, nasiya, reports)
  // stays on; the size/color inputs inside them are hidden by the toggles.
  food: { sizes: false, sizeTypes: ['universal'], colors: false, brands: false, countries: false, bottles: false, testers: false, units: true, packs: false, expiry: false, fatBatches: false, aktDetailedXlsx: false, supplierAktXlsx: false, customerAktBulk: false, kirimColumnMap: false, salePickSellerPay: false, docBackdateUnlimited: false, colorStock: false, hiddenMenu: [] },
  // Kafel / keramogranit: format grid (60x60 ...) as size, color = dizayn/rang,
  // brand = fabrika, country of origin, sold per m² with korobka packing.
  tile: { sizes: true, sizeTypes: ['tile'], colors: true, brands: true, countries: true, bottles: false, testers: false, units: true, packs: true, expiry: false, fatBatches: false, aktDetailedXlsx: false, supplierAktXlsx: false, customerAktBulk: false, kirimColumnMap: false, salePickSellerPay: false, docBackdateUnlimited: false, colorStock: false, hiddenMenu: [] },
  mixed: { sizes: true, sizeTypes: [...ALL_SIZE_TYPES], colors: true, brands: true, countries: false, bottles: true, testers: true, units: true, packs: false, expiry: false, fatBatches: false, aktDetailedXlsx: false, supplierAktXlsx: false, customerAktBulk: false, kirimColumnMap: false, salePickSellerPay: false, docBackdateUnlimited: false, colorStock: false, hiddenMenu: [] },
}

export function presetConfig(profile: RetailProfile): RetailConfig {
  const p = RETAIL_PRESETS[profile]
  return { ...p, profile, sizeTypes: [...p.sizeTypes], customSizeSets: [], hiddenMenu: [...p.hiddenMenu] }
}

export const DEFAULT_RETAIL_CONFIG: RetailConfig = presetConfig('mixed')

const MAX_CUSTOM_SETS = 30
const MAX_SIZES_PER_SET = 80

/** Malformed entries are dropped, never thrown: settings come from a jsonb column anyone with owner rights wrote. */
export function resolveCustomSizeSets(raw: unknown): CustomSizeSet[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: CustomSizeSet[] = []
  for (const x of raw) {
    if (!x || typeof x !== 'object') continue
    const o = x as Record<string, unknown>
    const id = typeof o.id === 'string' ? o.id : ''
    const name = typeof o.name === 'string' ? o.name.trim().slice(0, 40) : ''
    if (!CUSTOM_SIZE_ID_RE.test(id) || seen.has(id) || !name || !Array.isArray(o.sizes)) continue
    const sizes = Array.from(new Set(
      (o.sizes as unknown[]).filter((s): s is string => typeof s === 'string' && s.trim() !== '' && s.length <= 20).map(s => s.trim()),
    )).slice(0, MAX_SIZES_PER_SET)
    if (!sizes.length) continue
    seen.add(id)
    out.push({ id, name, sizes })
    if (out.length >= MAX_CUSTOM_SETS) break
  }
  return out
}

export function resolveRetailConfig(raw: unknown): RetailConfig {
  if (!raw || typeof raw !== 'object') return DEFAULT_RETAIL_CONFIG
  const r = raw as Record<string, unknown>
  const profile = (RETAIL_PROFILES as string[]).includes(r.profile as string)
    ? (r.profile as RetailProfile)
    : 'mixed'
  const base = presetConfig(profile)
  const customSizeSets = resolveCustomSizeSets(r.customSizeSets)
  const sizeTypes: SizeType[] = Array.isArray(r.sizeTypes)
    ? [
        ...ALL_SIZE_TYPES.filter(s => (r.sizeTypes as unknown[]).includes(s)),
        // Own sets stay offered only while the set still exists.
        ...customSizeSets.map(s => customSizeType(s.id)).filter(t => (r.sizeTypes as unknown[]).includes(t)),
      ]
    : base.sizeTypes
  return {
    profile,
    // An empty list would leave the product-group form with no option at all.
    sizes: typeof r.sizes === 'boolean' ? r.sizes : base.sizes,
    sizeTypes: sizeTypes.length ? sizeTypes : base.sizeTypes,
    customSizeSets,
    colors: typeof r.colors === 'boolean' ? r.colors : base.colors,
    brands: typeof r.brands === 'boolean' ? r.brands : base.brands,
    countries: typeof r.countries === 'boolean' ? r.countries : base.countries,
    bottles: typeof r.bottles === 'boolean' ? r.bottles : base.bottles,
    testers: typeof r.testers === 'boolean' ? r.testers : base.testers,
    units: typeof r.units === 'boolean' ? r.units : base.units,
    packs: typeof r.packs === 'boolean' ? r.packs : base.packs,
    expiry: typeof r.expiry === 'boolean' ? r.expiry : base.expiry,
    fatBatches: typeof r.fatBatches === 'boolean' ? r.fatBatches : base.fatBatches,
    aktDetailedXlsx: typeof r.aktDetailedXlsx === 'boolean' ? r.aktDetailedXlsx : base.aktDetailedXlsx,
    supplierAktXlsx: typeof r.supplierAktXlsx === 'boolean' ? r.supplierAktXlsx : base.supplierAktXlsx,
    customerAktBulk: typeof r.customerAktBulk === 'boolean' ? r.customerAktBulk : base.customerAktBulk,
    kirimColumnMap: typeof r.kirimColumnMap === 'boolean' ? r.kirimColumnMap : base.kirimColumnMap,
    salePickSellerPay: typeof r.salePickSellerPay === 'boolean' ? r.salePickSellerPay : base.salePickSellerPay,
    docBackdateUnlimited: typeof r.docBackdateUnlimited === 'boolean' ? r.docBackdateUnlimited : base.docBackdateUnlimited,
    colorStock: typeof r.colorStock === 'boolean' ? r.colorStock : base.colorStock,
    hiddenMenu: Array.isArray(r.hiddenMenu)
      ? Array.from(new Set((r.hiddenMenu as unknown[]).filter(
          (h): h is string => typeof h === 'string' && h.startsWith('/') && !LOCKED_MENU.includes(h),
        )))
      : base.hiddenMenu,
  }
}

/** Size grid on (sizes module and at least one size type). */
export function sizesEnabled(cfg: RetailConfig): boolean {
  return cfg.sizes && cfg.sizeTypes.length > 0
}

/** Whether `pathname` falls under a menu leaf the company switched off. */
export function isCompanyHiddenPath(cfg: RetailConfig, pathname: string): boolean {
  return cfg.hiddenMenu.some(h => pathname === h || pathname.startsWith(`${h}/`))
}

/** Size type a shop with no explicit choice uses: clothing for legacy firms, else the first allowed (tile shop -> 'tile'). */
export function defaultSizeType(cfg: RetailConfig): SizeType {
  return cfg.sizeTypes.includes('clothing') ? 'clothing' : (cfg.sizeTypes[0] ?? 'clothing')
}

/**
 * Size set kirim offers for a product: the product's own type, else its
 * group's, else the shop default. A type the shop does not use (a group left
 * on the 'clothing' default in a tile shop) is skipped, so a tile shop never
 * gets XS..3XL offered.
 */
export function effectiveSizeType(cfg: RetailConfig, productType?: SizeType | null, groupType?: SizeType | null): SizeType {
  // Piece goods are a property of the product (or its group), not one of the shop's size types.
  if (productType === PIECE_SIZE_TYPE || (!productType && groupType === PIECE_SIZE_TYPE)) return PIECE_SIZE_TYPE
  if (productType && cfg.sizeTypes.includes(productType)) return productType
  if (groupType && cfg.sizeTypes.includes(groupType)) return groupType
  return defaultSizeType(cfg)
}

/** The only size type the shop allows (tile shop: 'tile'), else null — then the product form needs no picker. */
export function onlySizeType(cfg: RetailConfig): SizeType | null {
  return cfg.sizeTypes.length === 1 ? cfg.sizeTypes[0] : null
}
