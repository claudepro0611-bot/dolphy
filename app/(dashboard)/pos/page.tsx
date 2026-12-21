'use client'

import { moneyDigits, useBaseCurrency } from '@/lib/currency/base'
import { SomConverter } from '@/components/ui/SomConverter'
import { SellerSelect } from '@/components/sales/SellerSelect'
import { NumberInput } from '@/components/ui/NumberInput'
import { useMemo, useState, useCallback, useEffect, useRef } from 'react'
import { localYmd } from '@/lib/utils/date'
import { Search, Plus, Minus, X, Tag, Loader2, Printer, Clock, ScanBarcode, Gift, History, Trash2, UserPlus, User, Percent, StickyNote, AlertTriangle, RotateCcw } from 'lucide-react'
import { toast } from '@/lib/toast'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { SearchSelect } from '@/components/ui/SearchSelect'
import { AddCustomerDialog } from '@/components/customers/AddCustomerDialog'
import { VariantMatrixModal } from '@/components/pos/VariantMatrixModal'
import { PastPurchasesDialog, type PastPurchase } from '@/components/pos/PastPurchasesDialog'
import { createClient } from '@/lib/supabase/client'
import { getCompanyId } from '@/lib/supabase/helpers'
import { formatPhone, formatDuration, formatDateTime, formatDate } from '@/lib/utils/formatters'
import { cn } from '@/lib/utils'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { useCurrency } from '@/lib/currency/CurrencyContext'
import { useFeatures } from '@/lib/features'
import type { Shift, Promotion } from '@/lib/types'
import { isPerMl } from '@/lib/sizes'
import { computeListPrice, mapPriceList, type PriceList, type PriceListRow } from '@/lib/price-lists'
import { fetchAllRows } from '@/lib/supabase/helpers'
import type { SupabaseClient } from '@supabase/supabase-js'
import { useSession } from '@/lib/session/SessionContext'
import { useBranchFilter, useIsMultiBranch, useWriteBranchId } from '@/lib/session/useBranch'
import { branchStockErrorKey, eqBranch } from '@/lib/branchStock'
import { BranchSelect } from '@/components/filiallar/BranchSelect'
import { useSettings } from '@/lib/useSettings'
import { useProductPacks } from '@/lib/useProductPacks'
import { boxesFor, formatPack, type TilePack } from '@/lib/tile'
import { confirmAction } from '@/lib/confirm'
import { QtyInput } from '@/components/ui/QtyInput'
import { formatQty, roundQty } from '@/lib/qty'
import { isFractionalUnit, normalizeUnit, unitLabel, unitStep, type RetailUnit } from '@/lib/units'
import { Flag } from '@/components/ui/CountrySelect'
import { bestPromotion, giftLimitFor, lineTotalOf, priceCart, roundTo, type PriceInput, type PromoRule } from '@/components/pos/pricing'
import { DEFAULT_SCALE_PREFIX, findByScaleCode, parseScaleBarcode, scalePrefixOf, scaleQtyFor } from '@/lib/scaleLabel'
import { printElement } from '@/components/pos/printReceipt'
import { SupplierLines, supplierFields, supplierMissing, useSaleSuppliers, type LineSuppliers } from '@/components/sales/SupplierLines'

// pos_catalog / pos_lookups aren't in the generated Database types yet.
const LOAD_FAIL = {
  uz: { title: "Ma'lumotlar yuklanmadi", retry: 'Qayta urinish', hint: "Internetni tekshiring. Yana chiqsa, tizimdan chiqib qayta kiring." },
  ru: { title: 'Данные не загрузились', retry: 'Повторить', hint: 'Проверьте интернет. Если повторяется, выйдите и войдите снова.' },
  en: { title: 'Data did not load', retry: 'Retry', hint: 'Check your connection. If it keeps happening, sign out and in again.' },
} as const

/** Short readable reason from a Supabase / network error. */
function errorDetail(e: unknown): string {
  const x = e as { message?: string; code?: string; status?: number } | null
  return [x?.status, x?.code, x?.message].filter(Boolean).join(' · ') || 'Network error'
}

async function callRpc<T>(supabase: SupabaseClient, fn: string, args?: Record<string, unknown>): Promise<{ data: T | null; error: unknown }> {
  const { data, error } = await (supabase.rpc as unknown as (f: string, a?: Record<string, unknown>) => PromiseLike<{ data: unknown; error: unknown }>).call(supabase, fn, args)
  return { data: (data as T | null) ?? null, error }
}

const PAYMENT_METHODS = ['Naqd', 'Karta', 'Click', 'Payme']
// Extra POS modes: whole cheque on the customer's debt, or a split.
const NASIYA = 'Nasiya'
const MIXED = 'Aralash'
const SPLIT_KEYS = ['cash', 'card', 'click', 'payme', 'debt'] as const
type SplitKey = typeof SPLIT_KEYS[number]
type SplitParts = Record<SplitKey, string>
const EMPTY_SPLIT: SplitParts = { cash: '', card: '', click: '', payme: '', debt: '' }
const SPLIT_LABEL = {
  cash: 'pos.split.cash', card: 'pos.split.card', click: 'pos.split.click', payme: 'pos.split.payme', debt: 'pos.split.debt',
} as const

interface ProductCatalogRow {
  id: string
  name: string
  sku: string | null
  category: string
  price: number
  status: 'active' | 'inactive'
  image_url: string | null
  // products.unit (migration 20261123000003) — read loosely, default 'dona'.
  unit?: string | null
}

interface ProductSizeRow {
  id: string
  product_id: string
  size: string
  color: string
  stock: number
  purchase_price: number
  selling_price: number
  sku: string | null
  companion_product_size_id: string | null
  barcode?: string | null  // pos_catalog returns it once migration 20261127000004 is applied
  /** warehouses.allow_negative_stock of the row's warehouse (sells below zero). */
  allow_negative_stock?: boolean | null
}

interface PosItem {
  id: string          // product_sizes.id — used as cart key
  productId: string
  productName: string
  category: string
  size: string
  color: string       // real per-variant color (product_sizes.color)
  stock: number
  price: number       // selling_price from product_sizes, fallback to products.price
  purchasePrice: number
  sku: string
  imageUrl: string
  /** products.country (ISO alpha-2), '' when not set. */
  country: string
  productSku: string   // products.sku (scale-label code fallback)
  /** products.barcode — scale-label PLU fallback for goods without sku (lib/scaleLabel.ts). */
  productBarcode: string
  barcode: string      // product_sizes.barcode ('' when unknown)
  /** Every distinct barcode of the variant's rows (instant local scan lookup). */
  barcodes: string[]
  unit: RetailUnit
  companionId: string | null  // product_sizes.id of the auto-added bottle
  // Every warehouse row of this variant (same product+size+color), most
  // stock first. `id` is rows[0]; `stock` is the sum. sell_cart works on
  // concrete rows, so handleSell splits a line's quantity across these.
  // Each row keeps its own prices: sell_cart prices every row separately.
  rows: VariantRow[]
}

interface VariantRow { id: string; stock: number; price: number; purchasePrice: number; allowNegative: boolean }

// Cart cap for a variant held in a warehouse that sells below zero (finite so it survives JSON in localStorage).
const NO_STOCK_LIMIT = 999999
/** Quantity cap of a POS item: real stock, or unlimited when a warehouse of the variant allows negative stock. */
const stockCap = (item: { stock: number; rows: VariantRow[] }) => item.rows.some(r => r.allowNegative) ? NO_STOCK_LIMIT : item.stock
/** Can this variant be added to the cart at all (in stock, or a warehouse sells below zero)? */
const isSellableItem = (item: { stock: number; rows: VariantRow[] }) => item.stock > 0 || item.rows.some(r => r.allowNegative)

// One card per parent product.
interface ProductGroupCard {
  productId: string
  productName: string
  category: string
  imageUrl: string
  country: string
  totalStock: number
  variants: PosItem[]
}

interface CustomerLite { id: string; fullName: string; phone: string; priceListId: string | null }
interface CustomerRow { id: string; full_name: string; phone: string | null; price_list_id?: string | null }
function mapCustomerLite(row: CustomerRow): CustomerLite {
  return { id: row.id, fullName: row.full_name, phone: row.phone ?? '', priceListId: row.price_list_id ?? null }
}

interface PastPurchaseRow {
  product_id: string | null
  product_size_id: string | null
  product_name: string | null
  product_sizes: { size: string | null; color: string | null } | { size: string | null; color: string | null }[] | null
  products: { name: string | null; category: string | null } | { name: string | null; category: string | null }[] | null
  price: number
  quantity: number
  returned_quantity: number | null
  transactions: { date: string } | { date: string }[] | null
}

interface CartLine {
  key: string
  productSizeId: string  // product_sizes.id sent to sell_cart (differs from key on bottle lines)
  companionId: string | null   // bottle to auto-add alongside this line
  bottleDropped: boolean       // cashier removed the bottle; do not re-add
  companionOf?: string         // set on bottle lines: key of the perfume line they belong to
  productId: string
  productName: string
  size: string
  color?: string    // scan-mode cart table shows "color / size"
  barcode?: string
  unitPrice: number
  /** Unit price typed by the cashier; replaces promotions / VIP / price list for this line. */
  customPrice?: number
  purchasePrice: number
  quantity: number
  maxStock: number
  isGift: boolean  // free gift line: sold at 0, still decrements stock
  unit: RetailUnit
  category: string
}

interface OrderTab {
  id: string
  cart: CartLine[]
  customerId: string
  paymentMethod: string
  amountReceived: string
  manualDiscount: string  // cheque-level discount in so'm, typed by the cashier
  splitParts?: SplitParts // amounts per method when paymentMethod = 'Aralash'
  discountMode?: 'sum' | 'pct' // manualDiscount typed in so'm (default) or %
  note?: string                // saved on the sale (transactions.note)
  /** Idempotency key of the pending sale: a retry after a lost response returns the same sale. */
  clientRef?: string
  /** Seller chosen by owner / admin / manager ('' or absent = whoever sells). */
  sellerId?: string
}

const MAX_TABS = 5
// Open tabs survive a page refresh (per company, this device only).
const TABS_STORAGE_PREFIX = 'dolphy-pos-tabs:'
interface StoredTabs { v: 1; branchId: string | null; tabs: OrderTab[]; activeTabId: string; seq: number }
// A shift open longer than this gets a warning banner (Z-report not taken).
const LONG_SHIFT_MS = 24 * 60 * 60 * 1000

/** Idempotency key for one sale attempt (sell_cart p_payment.client_ref). */
function newClientRef(): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`
}

// Bottle lines are fully derived from their perfume line: same quantity,
// placed right after it, dropped when the perfume line is gone, and not
// regenerated once the cashier removed them (bottleDropped on the parent).
function syncBottles(cart: CartLine[], items: PosItem[]): CartLine[] {
  // Keyed by every warehouse row id, so a companion pointing at any row of
  // the bottle variant still resolves to its (merged) POS item.
  const byId = new Map(items.flatMap(i => i.rows.map(r => [r.id, i] as const)))
  const out: CartLine[] = []
  for (const line of cart) {
    if (line.companionOf) continue
    out.push(line)
    if (!line.companionId || line.bottleDropped) continue
    const b = byId.get(line.companionId)
    if (!b) continue
    out.push({
      key: `bottle:${line.key}`, productSizeId: b.id, companionId: null, bottleDropped: false, companionOf: line.key,
      productId: b.productId, productName: b.productName, size: b.size,
      unitPrice: b.price, purchasePrice: b.purchasePrice,
      // Per-ml perfume: one bottle per pour, not one per ml.
      quantity: isPerMl(line.size) ? 1 : line.quantity, maxStock: b.stock, isGift: line.isGift,
      unit: b.unit, category: b.category,
    })
  }
  return out
}

function createEmptyTab(id: string): OrderTab {
  return { id, cart: [], customerId: '', paymentMethod: '', amountReceived: '', manualDiscount: '', splitParts: EMPTY_SPLIT }
}

interface PromotionRow {
  id: string
  name: string
  discount_percent: number
  scope_type: Promotion['scopeType']
  category: string | null
  starts_on: string | null
  ends_on: string | null
  is_active: boolean
}

function mapPromotion(row: PromotionRow): Promotion {
  return {
    id: row.id,
    name: row.name,
    discountPercent: Number(row.discount_percent),
    scopeType: row.scope_type,
    category: row.category,
    startsOn: row.starts_on,
    endsOn: row.ends_on,
    isActive: row.is_active,
  }
}

const pillCls = (active: boolean) =>
  cn(
    'rounded-lg px-3 py-1.5 text-sm transition-colors',
    active
      ? 'bg-indigo-600 dark:bg-indigo-500 shadow-sm border border-indigo-600 dark:border-indigo-500 text-white'
      : 'border border-gray-200 text-gray-700 hover:bg-gray-50 dark:border-gray-700 dark:text-gray-300 dark:hover:bg-gray-800',
  )

// ─── Product card (one per parent product) ─────────────────────────────────

// Products have no unit column: show ml for per-ml goods, or the shared size
// label when it encodes a unit ("кг", "gr"...). Never a hardcoded "ta" —
// kg/gram goods are not pieces.
const UNIT_SIZE_RE = /^(кг|kg|г|гр|gr|g|л|l|литр|litr|ml|мл)$/i
function stockUnit(group: ProductGroupCard): string {
  if (group.variants.length > 0 && group.variants.every(v => isPerMl(v.size))) return 'ml'
  const sizes = new Set(group.variants.map(v => (v.size ?? '').trim()))
  const [only] = Array.from(sizes)
  return sizes.size === 1 && UNIT_SIZE_RE.test(only) ? only : ''
}

function ProductGroupCardView({ group, onOpen, onAdd, onRemove, qty, promoPercent, priceText, oldPriceText }: {
  group: ProductGroupCard
  /** Card click: variant matrix (several variants) or add (one variant). */
  onOpen: () => void
  onAdd: () => void
  onRemove: () => void
  /** Quantity of this product already in the cart. */
  qty: number
  /** Best running promotion for this product (0 = none). */
  promoPercent: number
  priceText: string
  oldPriceText: string | null
}) {
  const { t } = useLanguage()
  const outOfStock = group.totalStock <= 0 && !group.variants.some(isSellableItem)
  const unit = stockUnit(group)

  return (
    <div
      onClick={onOpen}
      role="button"
      tabIndex={0}
      onKeyDown={e => { if (e.target !== e.currentTarget) return; if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onOpen() } }}
      className={cn(
        'group flex cursor-pointer flex-col rounded-2xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gray-400 dark:focus-visible:ring-gray-500 bg-white dark:bg-gray-900 p-2.5 shadow-sm ring-1 ring-gray-100 dark:ring-gray-800 transition-all duration-200 hover:shadow-md',
        outOfStock && 'opacity-60',
      )}
    >
      {/* Image with a badge in the corner */}
      <div className="relative aspect-[4/3] w-full overflow-hidden rounded-xl bg-white ring-1 ring-gray-100 dark:ring-gray-800">
        {group.imageUrl ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={group.imageUrl} alt={group.productName} className="h-full w-full object-contain p-1.5 transition-transform duration-300 group-hover:scale-[1.03]" />
        ) : (
          <div className="flex h-full w-full items-center justify-center">
            <Tag className="h-7 w-7 text-gray-300 dark:text-gray-600" />
          </div>
        )}
        {outOfStock ? (
          <span className="absolute right-2 top-2 rounded-full bg-gray-900/80 px-2 py-0.5 text-[11px] font-medium text-white">{t('pos.card.outOfStock')}</span>
        ) : promoPercent > 0 ? (
          <span className="absolute right-2 top-2 inline-flex items-center gap-1 rounded-full bg-red-500 px-2 py-0.5 text-[11px] font-semibold text-white shadow-sm">
            <Tag className="h-3 w-3" /> −{promoPercent}%
          </span>
        ) : null}
      </div>

      {/* Name + group / stock */}
      <div className="mt-2.5 min-w-0 flex-1 px-0.5">
        <p className="line-clamp-2 text-[13.5px] font-semibold leading-snug text-gray-900 dark:text-gray-100">
          {group.country && <Flag code={group.country} className="mr-1.5 -mt-0.5 h-3 w-[18px] align-middle" />}
          {group.productName}
        </p>
        {group.category && <p className="mt-1 truncate text-[11.5px] text-gray-400 dark:text-gray-500">{group.category}</p>}
        <p className="text-[11.5px] tabular-nums text-gray-500 dark:text-gray-400 whitespace-nowrap">
          {t('pos.card.stock')}: {formatQty(group.totalStock)}{unit ? ` ${unit}` : ''}
        </p>
      </div>

      {/* Price + stepper */}
      <div className="mt-2.5 flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5 px-0.5">
        <div className="min-w-0">
          <p className="whitespace-nowrap text-[14px] font-bold tabular-nums text-gray-900 dark:text-gray-100">{priceText}</p>
          {oldPriceText && <p className="whitespace-nowrap text-[11px] tabular-nums text-gray-400 line-through">{oldPriceText}</p>}
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-1.5" onClick={e => e.stopPropagation()}>
          <button
            type="button"
            onClick={onRemove}
            disabled={qty <= 0}
            aria-label={t('pos.card.less')}
            className="flex h-7 w-7 items-center justify-center rounded-full bg-gray-100 dark:bg-gray-800 text-gray-600 dark:text-gray-300 transition-colors hover:bg-gray-200 dark:hover:bg-gray-700 disabled:opacity-40"
          >
            <Minus className="h-3.5 w-3.5" />
          </button>
          <span className="min-w-[1.25rem] text-center text-sm font-semibold tabular-nums text-gray-900 dark:text-gray-100">{formatQty(qty)}</span>
          <button
            type="button"
            onClick={onAdd}
            disabled={outOfStock}
            aria-label={t('pos.card.more')}
            className={cn('flex h-7 w-7 items-center justify-center rounded-full transition-colors disabled:opacity-40',
              qty > 0 ? 'bg-slate-900 text-white hover:bg-slate-800 dark:bg-gray-100 dark:text-gray-900' : 'bg-gray-100 dark:bg-gray-800 text-gray-600 dark:text-gray-300 hover:bg-gray-200 dark:hover:bg-gray-700')}
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>
    </div>
  )
}

// ─── Receipt ───────────────────────────────────────────────────────────────

// Built from the SAVED transaction (transactions + transaction_items), not
// from the cart, so the printed numbers are what the server charged.
interface ReceiptItem { name: string; size: string; quantity: string; lineTotal: number; unitPrice?: number; pack?: string }
interface ReceiptData {
  companyName: string
  date: string
  receiptNumber: string
  items: ReceiptItem[]
  discount: number
  total: number
  paymentType: string
  received: number | null
  change: number | null
  customer?: string
  /** Nasiya: the customer's whole debt after this sale. */
  customerDebt?: number | null
  /** Aralash: amount paid by each method. */
  parts?: { label: string; amount: number }[]
  /** Sale note (transactions.note). */
  note?: string | null
  /** Waiting for the owner / admin: not a sale yet. */
  unapproved?: boolean
}

function ReceiptModal({ open, onOpenChange, data }: { open: boolean; onOpenChange: (open: boolean) => void; data: ReceiptData | null }) {
  const { formatPrice } = useCurrency()
  const { t } = useLanguage()
  const receiptRef = useRef<HTMLDivElement>(null)

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-sm">
        {data && (
          <div id="receipt-print" ref={receiptRef} className="bg-white text-gray-900">
            <div className="text-center">
              <p className="text-xl font-bold">{data.companyName}</p>
              <p className="text-xs text-gray-500 mt-1">Sana: {data.date}</p>
              <p className="text-xs text-gray-500">Chek #: {data.receiptNumber}</p>
              {data.unapproved && <p className="mt-2 border border-gray-900 py-1 text-sm font-bold">{t('sidebar.saleUnapproved')}</p>}
            </div>

            <div className="border-t border-dashed border-gray-300 my-3" />

            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs text-gray-500">
                  <th className="font-medium pb-1">Mahsulot</th>
                  <th className="font-medium pb-1 text-center">{t('pos.pricing.qty')}</th>
                  <th className="font-medium pb-1 text-right">{t('settings.shop.tile.receiptSum')}</th>
                </tr>
              </thead>
              <tbody>
                {data.items.map((item, i) => (
                  <tr key={i}>
                    <td className="py-0.5">
                      {item.name} {item.size}
                      {item.unitPrice != null && <span className="block text-[11px] text-gray-500 tabular-nums">× {formatPrice(item.unitPrice)}</span>}
                    </td>
                    <td className="py-0.5 text-center tabular-nums whitespace-nowrap">
                      {item.quantity}
                      {item.pack && <span className="block text-[11px] text-gray-500">{item.pack}</span>}
                    </td>
                    <td className="py-0.5 text-right tabular-nums">{formatPrice(item.lineTotal)}</td>
                  </tr>
                ))}
              </tbody>
            </table>

            <div className="border-t border-dashed border-gray-300 my-3" />

            {data.discount > 0 && (
              <div className="flex items-center justify-between mb-1 text-sm text-gray-600">
                <span>Chegirma:</span>
                <span className="tabular-nums">−{formatPrice(data.discount)}</span>
              </div>
            )}
            <div className="flex items-center justify-between">
              <span className="text-base font-semibold">Jami:</span>
              <span className="text-xl font-bold">{formatPrice(data.total)}</span>
            </div>
            <div className="flex items-center justify-between mt-1 text-sm text-gray-600">
              <span>To&apos;lov:</span>
              <span>{data.paymentType}</span>
            </div>
            {data.parts?.map(p => (
              <div key={p.label} className="flex items-center justify-between pl-3 text-xs text-gray-500">
                <span>{p.label}</span>
                <span className="tabular-nums">{formatPrice(p.amount)}</span>
              </div>
            ))}
            {data.customer && (
              <div className="flex items-center justify-between mt-1 text-sm text-gray-600">
                <span>{t('pos.scan.customer')}:</span>
                <span className="text-right">{data.customer}</span>
              </div>
            )}
            {data.customerDebt != null && data.customerDebt > 0 && (
              <div className="flex items-center justify-between mt-1 text-sm font-medium text-gray-900">
                <span>{t('settings.shop.tile.totalDebt')}:</span>
                <span className="tabular-nums">{formatPrice(data.customerDebt)}</span>
              </div>
            )}
            {data.received !== null && data.change !== null && (
              <>
                <div className="flex items-center justify-between mt-1 text-sm text-gray-600">
                  <span>{t('pos.received')}:</span>
                  <span className="tabular-nums">{formatPrice(data.received)}</span>
                </div>
                <div className="flex items-center justify-between mt-1 text-sm text-gray-600">
                  <span>{t('pos.change')}:</span>
                  <span className="tabular-nums">{formatPrice(data.change)}</span>
                </div>
              </>
            )}
            {data.note && (
              <div className="mt-2 border-t border-dashed border-gray-300 pt-2 text-sm text-gray-600">
                <span className="font-medium">{t('pos.scan.note')}:</span>{' '}
                <span className="whitespace-pre-wrap break-words">{data.note}</span>
              </div>
            )}
          </div>
        )}

        <div className="mt-4 flex gap-2 print:hidden">
          <button
            onClick={() => printElement(receiptRef.current, { widthMm: 72, title: data?.receiptNumber })}
            className="flex-1 flex items-center justify-center gap-1.5 rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 transition-colors"
          >
            <Printer className="h-3.5 w-3.5" />
            Chop etish
          </button>
          <button
            onClick={() => onOpenChange(false)}
            className="flex-1 rounded-lg border border-gray-200 px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50 transition-colors"
          >
            Yopish
          </button>
        </div>

      </DialogContent>
    </Dialog>
  )
}

// ─── Page ──────────────────────────────────────────────────────────────────

export default function POSPage() {
  const { t, language } = useLanguage()
  const { formatPrice } = useCurrency()
  const usdFirm = useBaseCurrency() === 'USD'
  const { features } = useFeatures()
  // Shop modules (Sozlamalar -> Do'kon turi): flakon auto-add and brand search.
  const { settings: companySettings } = useSettings()
  const bottlesEnabled = companySettings.retail.bottles
  const brandsEnabled = companySettings.retail.brands
  // product_id -> brand. Loaded separately: the POS catalog RPC does not
  // return products.brand. Stays empty while migration 20261114000001 is not applied.
  const [brandById, setBrandById] = useState<Map<string, string>>(new Map())
  useEffect(() => {
    if (!brandsEnabled) return
    let alive = true
    const supabase = createClient()
    fetchAllRows((from, to) => supabase.from('products').select('id, brand').not('brand', 'is', null).order('id').range(from, to))
      .then(({ data, error }) => {
        if (!alive || error) return
        setBrandById(new Map((data as { id: string; brand: string | null }[]).filter(r => r.brand).map(r => [r.id, r.brand as string])))
      })
    return () => { alive = false }
  }, [brandsEnabled])
  // Kafel: product_id -> korobka packing (not in pos_catalog).
  const packById = useProductPacks()
  const [posItems, setPosItems] = useState<PosItem[]>([])
  const [customers, setCustomers] = useState<CustomerLite[]>([])
  const [loading, setLoading] = useState(true)
  // Why the catalog / customers did not load; shown with a retry button.
  const [loadError, setLoadError] = useState<string | null>(null)
  const [selling, setSelling] = useState(false)

  const [companyName, setCompanyName] = useState('')
  const [currentUser, setCurrentUser] = useState<{ id: string; fullName: string } | null>(null)
  const [userRole, setUserRole] = useState('')
  const [giftSettings, setGiftSettings] = useState<{ maxPercent: number; staffAllowed: boolean } | null>(null)
  const canGift = !!features.gifts && !!giftSettings && giftSettings.maxPercent > 0 && userRole !== '' && (userRole !== 'staff' || giftSettings.staffAllowed)
  const [activeShift, setActiveShift] = useState<Shift | null>(null)
  // Typed line prices need sell_cart from migration 20261215000001; without it
  // the server would ignore them, so the editor stays hidden until it is detected
  // (probe effect below, after `shiftOn`).
  const [customPriceOk, setCustomPriceOk] = useState(false)
  // Text of the price field being edited: it may be empty or partial, so it
  // must not be overwritten by the automatic price until the field loses focus.
  const [priceDraft, setPriceDraft] = useState<{ key: string; raw: string } | null>(null)
  const [shiftLoading, setShiftLoading] = useState(true)

  // Branch: POS branch = the open shift's branch (locked while the shift is
  // open), else the header-selected branch / useWriteBranchId(). Owner/admin
  // on "All branches" in a multi-branch company pick it with a compact select.
  const { loading: sessionLoading, branches, canSeeAllBranches, activeBranchId, profile: sessionProfile } = useSession()
  const companyId = sessionProfile?.companyId ?? null
  const applyBranch = useBranchFilter()
  const multiBranch = useIsMultiBranch()
  const writeBranchId = useWriteBranchId()
  const activeBranches = branches.filter(b => b.isActive)
  const [shiftBranchId, setShiftBranchId] = useState<string | null>(null)
  const [pickedBranchId, setPickedBranchId] = useState<string | null>(null)
  const showBranchPicker = multiBranch && canSeeAllBranches && activeBranchId === null
  const pickedValid = !!pickedBranchId && activeBranches.some(b => b.id === pickedBranchId)
  const posBranchId: string | null = shiftBranchId
    ?? (showBranchPicker && pickedValid ? pickedBranchId : writeBranchId)
  const [startingShift, setStartingShift] = useState(false)
  const [closeReportOpen, setCloseReportOpen] = useState(false)
  const [closingShift, setClosingShift] = useState(false)
  const [shiftSummary, setShiftSummary] = useState<{
    totalSales: number; totalAmount: number; cashAmount: number
    cardAmount: number; clickAmount: number; paymeAmount: number; debtAmount?: number
  } | null>(null)
  const [now, setNow] = useState(() => Date.now())

  const fetchShiftState = useCallback(async () => {
    const supabase = createClient()
    // Local session read (no Auth round trip); RLS still enforces access.
    const { data: { session } } = await supabase.auth.getSession()
    const user = session?.user
    if (!user) { setShiftLoading(false); return }
    const { data: userRow } = await supabase.from('users').select('id, full_name, role').eq('id', user.id).single()
    setCurrentUser({ id: user.id, fullName: userRow?.full_name ?? user.email ?? '' })
    setUserRole(userRow?.role ?? '')
    // Header branch filter: a concrete branch only finds a shift opened in
    // it; owner/admin on "All branches" pick up any open shift and the POS
    // locks to that shift's branch.
    const { data: shiftRow } = await applyBranch(supabase.from('shifts').select('*')
      .eq('cashier_id', user.id).eq('status', 'active'))
      .order('started_at', { ascending: false }).limit(1).maybeSingle()
    setActiveShift(shiftRow as Shift | null)
    setShiftBranchId((shiftRow as { branch_id?: string | null } | null)?.branch_id ?? null)
    setShiftLoading(false)
  }, [applyBranch])

  useEffect(() => { fetchShiftState() }, [fetchShiftState])
  useEffect(() => {
    const supabase = createClient()
    supabase.from('companies').select('name').single().then(({ data }) => {
      if (data) {
        const row = data as unknown as { name: string }
        setCompanyName(row.name)
      }
    })
    // Gift settings — separate query so the company name still loads if the
    // gift migration hasn't been applied yet.
    supabase.from('companies').select('max_gift_percent, gift_staff_allowed').single().then(({ data }) => {
      if (data) {
        const row = data as unknown as { max_gift_percent: number; gift_staff_allowed: boolean }
        setGiftSettings({ maxPercent: Number(row.max_gift_percent) || 0, staffAllowed: !!row.gift_staff_allowed })
      }
    })
  }, [])
  useEffect(() => {
    if (!activeShift) return
    const interval = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(interval)
  }, [activeShift])

  async function startShift() {
    if (!currentUser) return
    setStartingShift(true)
    const supabase = createClient()
    // shifts is SELECT-only for users (migration 20261123000001): the RPC
    // checks the branch, the cashier and "one active shift" and returns the row.
    const { data, error } = await callRpc<Shift>(supabase, 'open_shift', { p_branch_id: posBranchId ?? null, p_initial_cash: 0 })
    setStartingShift(false)
    if (error || !data) {
      const branchKey = branchStockErrorKey((error as { message?: string } | null)?.message)
      toast.error(branchKey ? t(branchKey) : t('common.error'))
      return
    }
    setActiveShift(data as Shift)
    setShiftBranchId((data as { branch_id?: string | null }).branch_id ?? posBranchId)
  }

  // Shift totals are computed on the server (shift_summary / close_shift,
  // migration 20261119000004): sales net of their returns, minus refunds
  // paid out during the shift, so the expected cash is right.
  type ShiftTotals = { totalSales: number; totalAmount: number; cashAmount: number; cardAmount: number; clickAmount: number; paymeAmount: number; debtAmount: number }
  const toTotals = (d: Record<string, unknown>): ShiftTotals => ({
    totalSales: Number(d.totalSales ?? 0), totalAmount: Number(d.totalAmount ?? 0), cashAmount: Number(d.cashAmount ?? 0),
    cardAmount: Number(d.cardAmount ?? 0), clickAmount: Number(d.clickAmount ?? 0), paymeAmount: Number(d.paymeAmount ?? 0),
    debtAmount: Number(d.debtAmount ?? 0),
  })

  async function openCloseReport() {
    if (!activeShift) return
    const supabase = createClient()
    const rpc = supabase.rpc.bind(supabase) as unknown as (fn: string, args: object) => PromiseLike<{ data: Record<string, unknown> | null; error: unknown }>
    const { data, error } = await rpc('shift_summary', { p_shift_id: activeShift.id })
    if (error || !data) { toast.error(t('common.error')); return }
    setShiftSummary(toTotals(data))
    setCloseReportOpen(true)
  }

  async function closeShift() {
    if (!activeShift || !shiftSummary) return
    if (!await confirmAction(t('pos.shift.confirmClose'))) return
    setClosingShift(true)
    const supabase = createClient()
    const rpc = supabase.rpc.bind(supabase) as unknown as (fn: string, args: object) => PromiseLike<{ data: Record<string, unknown> | null; error: unknown }>
    const { data, error } = await rpc('close_shift', { p_shift_id: activeShift.id })
    setClosingShift(false)
    if (error || !data) { toast.error(t('common.error')); return }
    toast.success(t('pos.shift.closedSuccess'))
    setCloseReportOpen(false); setShiftSummary(null); setActiveShift(null); setShiftBranchId(null)
  }

  // product_sizes.id → all warehouse rows of the same variant (incl. itself).
  const variantRowsRef = useRef<Map<string, VariantRow[]>>(new Map())

  const fetchProducts = useCallback(async (): Promise<PosItem[]> => {
    const supabase = createClient()
    // One round trip, no PostgREST 1000-row cap (returns a single jsonb).
    // Includes stock = 0 rows: the variant matrix shows them grayed out.
    type Catalog = { products: ProductCatalogRow[]; sizes: ProductSizeRow[] }
    // The country / barcode lookup below runs at the same time as the catalog, not after it.
    const extrasPromise = (async () => {
      const loose = supabase as unknown as SupabaseClient
      return fetchAllRows<{ id: string; country: string | null; barcode: string | null }>((from, to) =>
        loose.from('products').select('id, country, barcode').order('id').range(from, to))
    })()
    const { data: rpcData, error: rpcError } = await callRpc<Catalog>(supabase, 'pos_catalog', { p_branch_id: posBranchId })
    if (rpcError || !rpcData) { setLoadError(errorDetail(rpcError)); toast.error(t('common.error')); return [] }
    const catalogData = rpcData.products ?? []
    const sizesData = rpcData.sizes ?? []
    // products.country / products.barcode are not in pos_catalog.
    const countryById = new Map<string, string>()
    const productBarcodeById = new Map<string, string>()
    {
      const { data: cRows, error: cErr } = await extrasPromise
      if (!cErr) for (const r of cRows) {
        if (r.country) countryById.set(r.id, r.country)
        if (r.barcode) productBarcodeById.set(r.id, r.barcode)
      }
    }
    const catalogMap = new Map(catalogData.map(p => [p.id, p]))
    // One POS item per variant: a variant stocked in several warehouses has
    // one product_sizes row per warehouse — merge them.
    const byVariant = new Map<string, ProductSizeRow[]>()
    for (const sz of sizesData) {
      if (!catalogMap.has(sz.product_id)) continue
      const k = `${sz.product_id}|${sz.size}|${sz.color ?? ''}`
      const list = byVariant.get(k)
      if (list) list.push(sz)
      else byVariant.set(k, [sz])
    }
    const items: PosItem[] = []
    const rowMap = new Map<string, VariantRow[]>()
    for (const group of byVariant.values()) {
      group.sort((a, b) => b.stock - a.stock)
      const sz = group[0]
      const p = catalogMap.get(sz.product_id)!
      const rows: VariantRow[] = group.map(g => ({
        id: g.id, stock: g.stock,
        price: g.selling_price > 0 ? Number(g.selling_price) : Number(p.price),
        purchasePrice: Number(g.purchase_price) || 0,
        allowNegative: !!g.allow_negative_stock,
      }))
      for (const r of rows) rowMap.set(r.id, rows)
      items.push({
        id: sz.id,
        productId: p.id,
        productName: p.name,
        category: p.category,
        size: sz.size,
        color: sz.color ?? '',
        stock: group.reduce((s, g) => s + g.stock, 0),
        price: sz.selling_price > 0 ? sz.selling_price : p.price,
        purchasePrice: sz.purchase_price,
        sku: sz.sku ?? p.sku ?? '',
        productSku: p.sku ?? '',
        productBarcode: productBarcodeById.get(p.id) ?? '',
        barcode: group.find(g => g.barcode)?.barcode ?? '',
        barcodes: [...new Set(group.map(g => (g.barcode ?? '').trim()).filter(Boolean))],
        unit: normalizeUnit(p.unit),
        imageUrl: p.image_url ?? '',
        country: countryById.get(p.id) ?? '',
        companionId: group.find(g => g.companion_product_size_id)?.companion_product_size_id ?? null,
        rows,
      })
    }
    variantRowsRef.current = rowMap
    items.sort((a, b) => a.productName.localeCompare(b.productName) || a.size.localeCompare(b.size))
    setPosItems(items)
    return items
  }, [posBranchId, t])

  // Re-reads stock for just the given product_sizes rows and patches local
  // state — after a sale only the sold variants changed, so re-downloading
  // the whole catalog (thousands of rows in a big store) is wasted time.
  const refreshStock = useCallback(async (rowIds: string[]) => {
    const ids = [...new Set(rowIds)]
    if (ids.length === 0) return
    const supabase = createClient()
    const stockById = new Map<string, number>()
    for (let i = 0; i < ids.length; i += 150) {
      const { data, error } = await supabase.from('product_sizes').select('id, stock').in('id', ids.slice(i, i + 150))
      if (error) { await fetchProducts(); return }
      for (const r of data ?? []) stockById.set(r.id, r.stock)
    }
    setPosItems(prev => prev.map(item => {
      if (!item.rows.some(r => stockById.has(r.id))) return item
      const rows = item.rows.map(r => ({ ...r, stock: stockById.get(r.id) ?? r.stock }))
      for (const r of rows) variantRowsRef.current.set(r.id, rows)
      return { ...item, rows, stock: rows.reduce((sum, r) => sum + r.stock, 0) }
    }))
  }, [fetchProducts])

  const fetchCustomers = useCallback(async () => {
    const supabase = createClient()
    const { data, error } = await fetchAllRows((from, to) => {
      const q = supabase.from('customers').select('id, full_name, phone, price_list_id')
      return eqBranch(q, posBranchId).order('id').range(from, to)
    })
    if (error) toast.error(t('common.error'))
    else setCustomers((data as unknown as CustomerRow[]).map(mapCustomerLite))
  }, [t, posBranchId])

  // Price lists (wholesale etc.) for customers attached to one. Preview only —
  // sell_cart recomputes the same price server-side.
  const [priceLists, setPriceLists] = useState<PriceList[]>([])
  const [plOverrides, setPlOverrides] = useState<Map<string, number>>(new Map())

  // Customers + price lists in one round trip.
  const fetchLookups = useCallback(async () => {
    const supabase = createClient()
    type Lookups = {
      customers: CustomerRow[]
      price_lists: PriceListRow[]
      price_list_items: { price_list_id: string; product_size_id: string; price: number }[]
    }
    const { data, error } = await callRpc<Lookups>(supabase, 'pos_lookups', { p_branch_id: posBranchId })
    if (error || !data) { setLoadError(errorDetail(error)); toast.error(t('common.error')); return }
    setCustomers((data.customers ?? []).map(mapCustomerLite))
    setPriceLists((data.price_lists ?? []).map(mapPriceList))
    setPlOverrides(new Map((data.price_list_items ?? []).map(i => [`${i.price_list_id}|${i.product_size_id}`, Number(i.price)])))
  }, [posBranchId, t])

  // Waits for the session (branch list) and the shift (its branch locks the
  // POS) so the catalog isn't downloaded twice on load; re-runs when the POS
  // branch changes.
  const loadAll = useCallback(async () => {
    setLoading(true)
    setLoadError(null)
    await Promise.all([fetchProducts(), fetchLookups()])
    setLoading(false)
  }, [fetchProducts, fetchLookups])

  useEffect(() => {
    if (sessionLoading || shiftLoading) return
    void loadAll()
  }, [loadAll, sessionLoading, shiftLoading])

  const [search, setSearch] = useState('')
  const [category, setCategory] = useState('Barchasi')

  const tabIdRef = useRef(1)
  const [tabs, setTabs] = useState<OrderTab[]>(() => [createEmptyTab('tab-1')])
  const [activeTabId, setActiveTabId] = useState('tab-1')

  // Cart lines / customers belong to one branch's stock: switching the POS
  // branch (picker or header switcher) starts with fresh, empty tabs.
  const lastBranchRef = useRef<string | null>(posBranchId)
  useEffect(() => {
    if (lastBranchRef.current === posBranchId) return
    const hadBranch = lastBranchRef.current !== null
    lastBranchRef.current = posBranchId
    if (!hadBranch) return
    tabIdRef.current += 1
    const id = `tab-${tabIdRef.current}`
    setTabs([createEmptyTab(id)])
    setActiveTabId(id)
  }, [posBranchId])

  async function pickPosBranch(id: string) {
    if (id === posBranchId) return
    if (tabs.some(tb => tb.cart.length > 0) && !await confirmAction(t('branchStock.switchConfirm'))) return
    setPickedBranchId(id)
  }

  const activeTab = tabs.find(tb => tb.id === activeTabId) ?? tabs[0]
  const { cart, customerId, paymentMethod, amountReceived, manualDiscount: rawManualDiscount = '' } = activeTab
  const splitParts = activeTab.splitParts ?? EMPTY_SPLIT

  function updateActiveTab(updater: (tab: OrderTab) => OrderTab) {
    setTabs(prev => prev.map(tb => (tb.id === activeTabId ? updater(tb) : tb)))
  }

  function addTab() {
    if (tabs.length >= MAX_TABS) { toast.error(t('pos.tabs.maxReached')); return }
    const id = `tab-${++tabIdRef.current}`
    setTabs(prev => [...prev, createEmptyTab(id)]); setActiveTabId(id)
  }

  async function closeTab(id: string) {
    if (tabs.length <= 1) return
    const tab = tabs.find(tb => tb.id === id)
    if (!tab) return
    if (tab.cart.length > 0 && !await confirmAction(t('pos.tabs.closeConfirm'))) return
    const remaining = tabs.filter(tb => tb.id !== id)
    setTabs(remaining)
    if (activeTabId === id) setActiveTabId(remaining[0].id)
  }

  function closeActiveTabAfterSale() {
    const remaining = tabs.filter(tb => tb.id !== activeTabId)
    if (remaining.length > 0) { setTabs(remaining); setActiveTabId(remaining[0].id) }
    else { const id = `tab-${++tabIdRef.current}`; setTabs([createEmptyTab(id)]); setActiveTabId(id) }
  }

  const [receiptOpen, setReceiptOpen] = useState(false)
  const [receiptData, setReceiptData] = useState<ReceiptData | null>(null)

  // ─── Open tabs survive a page refresh (localStorage, per company) ──────
  // Restored once the catalog of the POS branch is loaded: lines of goods no
  // longer in it are dropped, stock limits and row keys are refreshed. A tab
  // keeps its pending clientRef, so re-sending after a lost response still
  // returns the sale already made. Cleared when no tab has a cart (a sold
  // tab is closed by closeActiveTabAfterSale).
  const tabsKey = companyId ? `${TABS_STORAGE_PREFIX}${companyId}` : null
  const tabsRestoredRef = useRef(false)
  useEffect(() => {
    if (tabsRestoredRef.current || !tabsKey || loading || sessionLoading || shiftLoading) return
    tabsRestoredRef.current = true
    let saved: StoredTabs | null = null
    try { saved = JSON.parse(localStorage.getItem(tabsKey) ?? 'null') as StoredTabs | null } catch { saved = null }
    if (!saved || saved.v !== 1 || !Array.isArray(saved.tabs) || saved.branchId !== posBranchId) return
    const byRow = new Map(posItems.flatMap(i => i.rows.map(r => [r.id, i] as const)))
    const restored: OrderTab[] = saved.tabs.slice(0, MAX_TABS).filter(tb => tb && typeof tb.id === 'string').map(tb => ({
      ...createEmptyTab(tb.id),
      ...tb,
      cart: syncBottles((Array.isArray(tb.cart) ? tb.cart : []).flatMap((l): CartLine[] => {
        if (l.companionOf) return []
        const item = byRow.get(l.productSizeId)
        if (!item) return []
        return [{ ...l, key: l.isGift ? `gift:${item.id}` : item.id, productSizeId: item.id, maxStock: stockCap(item), unitPrice: item.price, unit: item.unit }]
      }), posItems),
    }))
    if (restored.length === 0 || restored.every(tb => tb.cart.length === 0)) return
    tabIdRef.current = Math.max(tabIdRef.current, Number(saved.seq) || 0, ...restored.map(tb => Number(tb.id.replace('tab-', '')) || 0))
    const activeId = saved.activeTabId
    setTabs(restored)
    setActiveTabId(restored.some(tb => tb.id === activeId) ? activeId : restored[0].id)
    toast.success(t('posAudit.cartRestored'), { duration: 2000 })
  }, [tabsKey, loading, sessionLoading, shiftLoading, posBranchId, posItems, t])
  useEffect(() => {
    if (!tabsRestoredRef.current || !tabsKey) return
    try {
      if (tabs.every(tb => tb.cart.length === 0)) localStorage.removeItem(tabsKey)
      else localStorage.setItem(tabsKey, JSON.stringify({ v: 1, branchId: posBranchId, tabs, activeTabId, seq: tabIdRef.current } satisfies StoredTabs))
    } catch { /* storage blocked or full: the cart just isn't kept */ }
  }, [tabs, activeTabId, tabsKey, posBranchId])

  const productGroups = useMemo(() => {
    const map = new Map<string, ProductGroupCard>()
    for (const item of posItems) {
      let group = map.get(item.productId)
      if (!group) {
        group = {
          productId: item.productId,
          productName: item.productName,
          category: item.category,
          imageUrl: item.imageUrl,
          country: item.country,
          totalStock: 0,
          variants: [],
        }
        map.set(item.productId, group)
      }
      group.variants.push(item)
      group.totalStock += item.stock
    }
    return Array.from(map.values()).sort((a, b) => a.productName.localeCompare(b.productName))
  }, [posItems])

  // Category pills = the firm's own product groups present in this catalogue.
  const posCategories = useMemo(
    () => [...new Set(productGroups.map(g => g.category).filter(Boolean))].sort((a, b) => a.localeCompare(b)),
    [productGroups],
  )
  const filteredProducts = useMemo(() => {
    let list = productGroups
    if (category !== 'Barchasi') list = list.filter(p => p.category === category)
    if (search.trim()) {
      const q = search.trim().toLowerCase()
      list = list.filter(g =>
        g.productName.toLowerCase().includes(q) ||
        (brandsEnabled && !!brandById.get(g.productId)?.toLowerCase().includes(q)) ||
        g.variants.some(v => v.sku.toLowerCase().includes(q) || v.size.toLowerCase().includes(q) || (q.length >= 4 && v.barcode.includes(q))),
      )
    }
    return list
  }, [productGroups, category, search, brandsEnabled, brandById])

  const [matrixProduct, setMatrixProduct] = useState<ProductGroupCard | null>(null)

  // Scan mode (clothing stores): no catalog grid — the scanned lines fill the
  // big panel as a table, the right panel keeps only customer / discount /
  // payment. The switch choice (both modules on) is saved per device.
  const [viewPref, setViewPref] = useState<'scan' | 'catalog' | null>(null)
  useEffect(() => {
    try {
      const v = localStorage.getItem('dolphy-pos-view')
      if (v === 'scan' || v === 'catalog') setViewPref(v)
    } catch { /* storage blocked */ }
  }, [])
  // Modules (super admin): pos_scanner / pos_catalog. Both on = cashier
  // switch; only scanner = scan; otherwise the catalog layout.
  const scanOn = !!features.pos_scanner
  const bothModes = scanOn && !!features.pos_catalog
  const scanMode = scanOn && (!bothModes || viewPref !== 'catalog')
  const [payOpen, setPayOpen] = useState(false)
  // Module "Sotuvda yetkazuvchi": supplier per sold variant.
  const saleSuppliers = useSaleSuppliers()
  const [lineSuppliers, setLineSuppliers] = useState<LineSuppliers>({})
  const [payCustomerQuery, setPayCustomerQuery] = useState('')
  const [addCustomerOpen, setAddCustomerOpen] = useState(false)
  const pickView = (v: 'scan' | 'catalog') => {
    setViewPref(v)
    try { localStorage.setItem('dolphy-pos-view', v) } catch { /* storage blocked */ }
  }
  const addGroup = (group: ProductGroupCard) => {
    const single = group.variants.length === 1 ? group.variants[0] : null
    if (single && !isPerMl(single.size)) addToCart(single)
    else setMatrixProduct(group)
  }

  // ─── Barcode scanning ─────────────────────────────────────────────────
  const barcodeInputRef = useRef<HTMLInputElement>(null)
  const [scanValue, setScanValue] = useState('')
  const scanTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // Last raw scan value actually dispatched to performBarcodeLookup — lets
  // the debounce timer and the Enter keydown handler (which both call
  // performBarcodeLookup for the same physical scan) detect that the other
  // one already handled it, regardless of which of the two fires first.
  const lastDispatchedScanRef = useRef<string | null>(null)
  const [manualBarcodeOpen, setManualBarcodeOpen] = useState(false)
  const [manualBarcodeValue, setManualBarcodeValue] = useState('')
  const manualBarcodeInputRef = useRef<HTMLInputElement>(null)
  // barcode -> variant of this branch's catalog; a code shared by several
  // variants keeps the one in stock.
  const itemByBarcode = useMemo(() => {
    const m = new Map<string, PosItem>()
    for (const it of posItems) {
      for (const code of it.barcodes) {
        const prev = m.get(code)
        if (!prev || (prev.stock <= 0 && it.stock > 0)) m.set(code, it)
      }
    }
    return m
  }, [posItems])

  const customer = customers.find(c => c.id === customerId) ?? null
  // price_list_price() returns NULL for an inactive list -> normal pricing.
  const customerPriceList = customer?.priceListId ? priceLists.find(p => p.id === customer.priceListId && p.isActive) ?? null : null

  // Customer's VIP percent (sell_cart: GREATEST(best promotion, VIP)).
  // pos_lookups does not return it, so read the selected customer's row.
  const [vipPercent, setVipPercent] = useState(0)
  useEffect(() => {
    if (!customerId) { setVipPercent(0); return }
    let alive = true
    createClient().from('customers').select('vip_discount_percent').eq('id', customerId).maybeSingle()
      .then(({ data }) => { if (alive) setVipPercent(Number((data as { vip_discount_percent: number | null } | null)?.vip_discount_percent) || 0) })
    return () => { alive = false }
  }, [customerId])

  // Active promotions + their product scope — sell_cart applies the best
  // matching one automatically (get_best_promotion_discount).
  const [promoRules, setPromoRules] = useState<PromoRule[]>([])
  const fetchPromotions = useCallback(async (): Promise<PromoRule[] | null> => {
    const supabase = createClient()
    const { data, error } = await supabase.from('promotions').select('*').eq('is_active', true)
    if (error) return null
    const promos = (data as PromotionRow[]).map(mapPromotion)
    const productScoped = promos.filter(p => p.scopeType === 'product').map(p => p.id)
    const sizeIds = new Map<string, Set<string>>()
    if (productScoped.length > 0) {
      const { data: links } = await fetchAllRows<{ promotion_id: string; product_size_id: string }>((from, to) =>
        supabase.from('promotion_products').select('promotion_id, product_size_id').in('promotion_id', productScoped).order('id').range(from, to))
      // The server matches the VARIANT (product x size x color) in every
      // warehouse, not just the linked row (migration 20261123000001).
      const linkedIds = Array.from(new Set(links.map(l => l.product_size_id)))
      type Vrow = { id: string; product_id: string; size: string | null; color: string | null }
      const vkey = (r: Vrow) => `${r.product_id}|${r.size ?? ''}|${r.color ?? ''}`
      const linkedRows: Vrow[] = []
      for (let i = 0; i < linkedIds.length; i += 200) {
        const { data: rows } = await supabase.from('product_sizes').select('id, product_id, size, color').in('id', linkedIds.slice(i, i + 200))
        linkedRows.push(...((rows ?? []) as Vrow[]))
      }
      const productIds = Array.from(new Set(linkedRows.map(r => r.product_id)))
      const siblings = new Map<string, string[]>()
      for (let i = 0; i < productIds.length; i += 200) {
        const { data: rows } = await supabase.from('product_sizes').select('id, product_id, size, color').in('product_id', productIds.slice(i, i + 200))
        for (const r of (rows ?? []) as Vrow[]) siblings.set(vkey(r), [...(siblings.get(vkey(r)) ?? []), r.id])
      }
      const keyOf = new Map(linkedRows.map(r => [r.id, vkey(r)]))
      for (const l of links) {
        const set = sizeIds.get(l.promotion_id) ?? new Set<string>()
        set.add(l.product_size_id)
        for (const id of siblings.get(keyOf.get(l.product_size_id) ?? '') ?? []) set.add(id)
        sizeIds.set(l.promotion_id, set)
      }
    }
    const rules = promos.map(p => ({ ...p, sizeIds: sizeIds.get(p.id) ?? new Set<string>() }))
    setPromoRules(rules)
    return rules
  }, [])
  useEffect(() => { fetchPromotions() }, [fetchPromotions])

  // Raw retail settings the typed config does not carry: the scale label
  // prefix (retail.scalePrefix, default '22') and retail.requireShift
  // (Sozlamalar: no sale without an open shift — sell_cart enforces it too).
  const [scalePrefix, setScalePrefix] = useState(DEFAULT_SCALE_PREFIX)
  const [requireShift, setRequireShift] = useState(false)
  useEffect(() => {
    let alive = true
    createClient().from('company_settings').select('settings').maybeSingle().then(({ data }) => {
      const retail = (data?.settings as { retail?: { scalePrefix?: unknown; requireShift?: unknown } } | null)?.retail
      if (!alive) return
      setScalePrefix(scalePrefixOf(retail?.scalePrefix))
      setRequireShift(retail?.requireShift === true || retail?.requireShift === 'true')
    })
    return () => { alive = false }
  }, [])
  // Shift flow on: the shift module, or the firm requires a shift for sales.
  const shiftOn = !!features.shift_system || requireShift

  // Detects the new sell_cart without the PostgREST schema cache: a probe call
  // with a non-numeric unit_price. The new function rejects it right away with
  // invalid_input / unit_price (before any lookup or write); the old one never
  // looks at unit_price and fails later on the unknown product instead.
  useEffect(() => {
    if (sessionLoading || shiftLoading || customPriceOk) return
    if (shiftOn && !activeShift) return // POS is gated until a shift is open
    let alive = true
    ;(async () => {
      const { error } = await createClient().rpc('sell_cart', {
        p_items: [{ product_size_id: '00000000-0000-0000-0000-000000000000', quantity: 1, is_gift: false, unit_price: 'probe' }],
        p_customer_id: null as unknown as string,
        p_payment: { payment_method: 'Naqd', date: localYmd(), branch_id: posBranchId, shift_id: activeShift?.id ?? null },
      })
      const ok = !!error && error.message.includes('invalid_input') && (error.details ?? '').includes('unit_price')
      if (!ok) console.warn('[pos] custom price probe:', JSON.stringify(error))
      if (alive) setCustomPriceOk(ok)
    })()
    return () => { alive = false }
  }, [sessionLoading, shiftLoading, shiftOn, activeShift, posBranchId, customPriceOk])
  const shiftHours = activeShift ? Math.floor((now - new Date(activeShift.started_at).getTime()) / 3_600_000) : 0
  const longShift = !!activeShift && now - new Date(activeShift.started_at).getTime() > LONG_SHIFT_MS

  // Selected customer's past purchases, so the cashier can answer "what did I
  // pay for this last time?". Newest first; gifts, cancelled cheques and
  // fully returned lines are skipped.
  const [pastPurchases, setPastPurchases] = useState<PastPurchase[]>([])
  useEffect(() => {
    if (!customerId) { setPastPurchases([]); return }
    let cancelled = false
    const supabase = createClient()
    supabase
      .from('transaction_items')
      .select('product_id, product_size_id, product_name, price, quantity, returned_quantity, product_sizes(size, color), products(name, category), transactions!inner(date, customer_id, status)')
      .eq('transactions.customer_id', customerId)
      .neq('transactions.status', 'cancelled')
      .eq('is_gift', false)
      .limit(2000)
      .then(({ data, error }) => {
        if (cancelled) return
        if (error) { setPastPurchases([]); return }
        const rows = (data ?? []) as unknown as PastPurchaseRow[]
        setPastPurchases(rows
          .filter(r => r.product_id && Number(r.quantity) > Number(r.returned_quantity ?? 0))
          .map(r => {
            const one = <T,>(v: T | T[] | null): T | null => Array.isArray(v) ? v[0] ?? null : v
            const tx = one(r.transactions)
            const ps = one(r.product_sizes)
            const pr = one(r.products)
            return {
              productId: r.product_id as string, productSizeId: r.product_size_id,
              productName: r.product_name || pr?.name || '', size: ps?.size ?? '', color: ps?.color ?? '', category: pr?.category ?? '',
              price: Number(r.price), quantity: Number(r.quantity), date: tx?.date ?? '',
            }
          })
          .sort((a, b) => b.date.localeCompare(a.date)))
      })
    return () => { cancelled = true }
  }, [customerId])

  // Last purchase for a cart line: same variant (any of its warehouse rows)
  // first, otherwise the latest purchase of the same product.
  const lastPurchaseFor = useCallback((line: CartLine): { purchase: PastPurchase; sameVariant: boolean } | null => {
    const item = posItems.find(i => i.id === line.key)
    const rowIds = new Set(item ? item.rows.map(r => r.id) : [line.productSizeId])
    const exact = pastPurchases.find(p => p.productSizeId && rowIds.has(p.productSizeId))
    if (exact) return { purchase: exact, sameVariant: true }
    const any = pastPurchases.find(p => p.productId === line.productId)
    return any ? { purchase: any, sameVariant: false } : null
  }, [pastPurchases, posItems])

  const [pastPurchasesOpen, setPastPurchasesOpen] = useState(false)

  // A past purchase maps back to today's POS item: the same variant if it is
  // still stocked, otherwise the product's variant picker.
  function resolvePastPurchase(p: PastPurchase): { item: PosItem } | { group: ProductGroupCard } | null {
    const item = p.productSizeId ? posItems.find(i => i.rows.some(r => r.id === p.productSizeId)) : undefined
    if (item && isSellableItem(item)) return { item }
    const group = productGroups.find(g => g.productId === p.productId)
    return group && (group.totalStock > 0 || group.variants.some(isSellableItem)) ? { group } : null
  }

  function addPastPurchase(p: PastPurchase) {
    const target = resolvePastPurchase(p)
    if (!target) { toast.error(t('pos.noSizesAvailable')); return }
    setPastPurchasesOpen(false)
    if ('item' in target) addToCart(target.item)
    else setMatrixProduct(target.group)
  }

  // Per-ml perfume: ask the cashier how many ml before adding.
  const [mlPrompt, setMlPrompt] = useState<{ item: PosItem; value: string } | null>(null)

  // `mlQty`: ml for per-ml perfume, or the weight from a scale label.
  // Returns false (with a message) when the stock does not cover what is
  // already in the cart plus this quantity — nothing is clamped silently.
  function addToCart(item: PosItem, mlQty?: number): boolean {
    if (!isSellableItem(item)) { toast.error(t('pos.noSizesAvailable')); return false }
    const cap = stockCap(item)
    // Tile sold per m² with a known box: one tap / scan adds one korobka when stock allows.
    const itemPack = linePack(item)
    const freeStock = cap - activeTab.cart.filter(l => l.productSizeId === item.id).reduce((s, l) => s + l.quantity, 0)
    const qty = roundQty(mlQty ?? (itemPack && freeStock + 0.0005 >= itemPack.boxM2 ? itemPack.boxM2 : 1))
    if (isPerMl(item.size) && mlQty === undefined) {
      setMatrixProduct(null)
      setMlPrompt({ item, value: '' })
      return false
    }
    const key = item.id  // product_sizes.id
    // Paid, gift and bottle lines of the variant share one stock pool.
    const inCart = roundQty(activeTab.cart.filter(l => l.productSizeId === item.id).reduce((s, l) => s + l.quantity, 0))
    if (roundQty(inCart + qty) > cap) {
      const u = isPerMl(item.size) ? 'ml' : unitText(item.unit)
      toast.error(`${t('posAudit.stockShort')}: ${item.productName}`, {
        description: `${t('posAudit.inStock')}: ${formatQty(item.stock)} ${u} · ${t('posAudit.inCart')}: ${formatQty(inCart)} ${u} · ${t('posAudit.adding')}: ${formatQty(qty)} ${u}`,
        duration: 5000,
      })
      return false
    }
    updateActiveTab(tab => {
      const existing = tab.cart.find(l => l.key === key)
      if (existing) {
        return { ...tab, cart: syncBottles(tab.cart.map(l => l.key === key ? { ...l, quantity: roundQty(l.quantity + qty), maxStock: cap } : l), posItems) }
      }
      return {
        ...tab,
        cart: syncBottles([...tab.cart, { key, productSizeId: item.id, companionId: bottlesEnabled ? item.companionId : null, bottleDropped: false, productId: item.productId, productName: item.productName, size: item.size, color: item.color, barcode: item.barcode, unitPrice: item.price, purchasePrice: item.purchasePrice, quantity: qty, maxStock: cap, isGift: false, unit: item.unit, category: item.category }], posItems),
      }
    })
    return true
  }

  // product_sizes.color is '' for products with no declared color — reuse
  // the same "Asosiy/Default" label the kirim matrix and VariantMatrixModal
  // already use for that case, so the wording stays consistent everywhere.
  function colorOrDefault(color: string): string {
    return color || t('kirim.matrix.defaultColor')
  }

  async function performBarcodeLookup(rawValue: string) {
    const value = rawValue.trim()
    if (value.length < 3) return

    // Scanner always takes priority: close the variant matrix first,
    // regardless of what the lookup below finds.
    if (matrixProduct) setMatrixProduct(null)

    // Fast path: the branch catalog is already loaded with every variant
    // barcode, so a known code goes to the cart at once (no round trip).
    // Unknown codes (new stock-in, product-level barcode, scale label) still
    // fall through to the server lookup below.
    const local = itemByBarcode.get(value)
    if (local) { finishScan(local); return }

    const supabase = createClient()
    const companyId = await getCompanyId(supabase)
    if (!companyId) return

    // limit(1), not maybeSingle(): a variant stocked in several warehouses
    // has one row per warehouse, all sharing the barcode.
    let barcodeQuery = supabase
      .from('product_sizes')
      .select('id, product_id, size, color, stock')
      .eq('barcode', value)
      .eq('company_id', companyId)
    // Only this POS branch's warehouse rows are sellable here.
    barcodeQuery = eqBranch(barcodeQuery, posBranchId)
    const { data: matches, error } = await barcodeQuery.limit(1)
    const data = matches?.[0] ?? null

    if (error || !data) {
      // Fallback: no variant matched — try the product-level barcode and, if
      // it matches, open that product's variant matrix so the cashier can
      // pick the size themselves.
      const { data: productMatch } = await supabase
        .from('products')
        .select('id')
        .eq('barcode', value)
        .eq('company_id', companyId)
        .maybeSingle()
      if (productMatch) {
        let group = productGroups.find(g => g.productId === productMatch.id)
        if (!group) {
          // Product may not be in local state yet — refetch and rebuild the card.
          const refreshed = await fetchProducts()
          const variants = refreshed.filter(p => p.productId === productMatch.id)
          if (variants.length > 0) {
            group = {
              productId: productMatch.id,
              productName: variants[0].productName,
              category: variants[0].category,
              imageUrl: variants[0].imageUrl,
              country: variants[0].country,
              totalStock: variants.reduce((sum, v) => sum + v.stock, 0),
              variants,
            }
          }
        }
        if (group) {
          // Nothing to choose with a single variant: add it at once.
          if (group.variants.length === 1) { finishScan(group.variants[0]); return }
          setMatrixProduct(group)
          setManualBarcodeOpen(false)
          return
        }
      }
      // Exact barcode lookup found nothing: maybe a scale (weight) label.
      if (await addScaleLabel(value)) { setManualBarcodeOpen(false); return }
      toast.error(t('pos.barcode.notFound'))
      return
    }

    // The scanned row may not be in local state yet (e.g. just stocked in
    // from another till) — refetch once before giving up.
    const matchesRow = (p: PosItem) => p.rows.some(r => r.id === data.id)
    let item = posItems.find(matchesRow)
    if (!item) {
      const refreshed = await fetchProducts()
      item = refreshed.find(matchesRow)
    }
    if (!item) {
      toast.error(t('pos.barcode.notFound'))
      return
    }

    finishScan(item)
  }

  function finishScan(item: PosItem) {
    if (!isSellableItem(item)) {
      toast.error(`${t('pos.barcode.outOfStock')} — ${item.productName} ${colorOrDefault(item.color)} ${item.size}`)
      return
    }

    const added = addToCart(item)
    if (isPerMl(item.size) || !added) { setManualBarcodeOpen(false); return }
    toast.success(t('pos.barcode.added'), {
      description: `${colorOrDefault(item.color)} ${item.size} — ${item.productName}`,
      duration: 1500,
    })
    setManualBarcodeOpen(false)
  }

  // EAN-13 weight label (lib/scaleLabel.ts): PP + 5-digit product code +
  // 5-digit grams + check digit. Code -> variant sku, product sku, else the
  // last 5 digits of the product / variant barcode (goods without sku).
  // A second label of the same product adds to its cart line; when the stock
  // does not cover cart + label, addToCart says so. Returns false when the
  // value is not a scale label at all.
  async function addScaleLabel(value: string): Promise<boolean> {
    const label = parseScaleBarcode(value, scalePrefix)
    if (!label) return false
    let item = findByScaleCode(posItems, label.code)
    if (!item) item = findByScaleCode(await fetchProducts(), label.code)
    if (!item) { toast.error(t('pos.barcode.notFound'), { description: `${t('posAudit.scaleCode')}: ${label.code}` }); return true }
    const raw = scaleQtyFor(item.unit, label.grams)
    if (raw === null) {
      toast.error(t('pos.pricing.scaleNotWeighed'), { description: `${item.productName} (${unitText(item.unit)})` })
      return true
    }
    const qty = roundQty(raw)
    if (!addToCart(item, qty)) return true
    toast.success(t('pos.barcode.added'), {
      description: `${item.productName} — ${formatQty(qty)} ${unitText(item.unit)}`,
      duration: 1500,
    })
    return true
  }

  // Routes both the debounce-timer path and the Enter-keydown path through a
  // single guard: if the timer already fired (dispatched this exact value)
  // before Enter's keydown was processed — the race described above — the
  // second call is dropped instead of adding the scanned item twice.
  function dispatchBarcodeLookup(value: string) {
    const trimmed = value.trim()
    if (trimmed && lastDispatchedScanRef.current === trimmed) return
    lastDispatchedScanRef.current = trimmed || null
    performBarcodeLookup(value)
  }

  // Dolphy mobile app: the native camera scanner calls window.__dolphyScan(code)
  // (injected from the WebView), which runs the same lookup as a USB scanner.
  const barcodeLookupRef = useRef(performBarcodeLookup)
  useEffect(() => { barcodeLookupRef.current = performBarcodeLookup })
  useEffect(() => {
    const w = window as unknown as { __dolphyScan?: (code: string) => void }
    w.__dolphyScan = code => { barcodeLookupRef.current(String(code)) }
    return () => { delete w.__dolphyScan }
  }, [])

  function scheduleBarcodeLookup(value: string) {
    // Clearing the timer only cancels it if it hasn't fired yet — a stale
    // non-null ref doesn't mean there's still a pending timer to cancel, so
    // null it out immediately (both here and when the timer itself runs)
    // rather than leaving a dangling reference.
    if (scanTimerRef.current) { clearTimeout(scanTimerRef.current); scanTimerRef.current = null }
    scanTimerRef.current = setTimeout(() => {
      scanTimerRef.current = null
      dispatchBarcodeLookup(value)
      setScanValue('')
    }, 80)
  }

  function handleScanChange(e: React.ChangeEvent<HTMLInputElement>) {
    const value = e.target.value
    setScanValue(value)
    // A new keystroke means this is a new scan sequence — allow its own
    // lookup through even if it happens to match a previously-dispatched value.
    lastDispatchedScanRef.current = null
    scheduleBarcodeLookup(value)
  }

  function handleScanKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'Enter') {
      e.preventDefault()
      if (scanTimerRef.current) { clearTimeout(scanTimerRef.current); scanTimerRef.current = null }
      dispatchBarcodeLookup(scanValue)
      setScanValue('')
    }
  }

  // Auto-focus on mount and after every cart mutation (add/increment/
  // decrement/remove/clear/tab-switch all flow through `cart`'s identity).
  // Not while the cashier is typing in a visible field (a cart quantity,
  // discount, note ...): every keystroke there changes `cart`, and stealing
  // focus after the first digit sent the rest to the hidden scanner input.
  useEffect(() => {
    const active = document.activeElement as HTMLElement | null
    if (active && active !== barcodeInputRef.current && active.closest('input, textarea, select, [contenteditable="true"]')) return
    barcodeInputRef.current?.focus()
  }, [cart])

  // Re-focus on any click on the page that isn't aimed at a real text input
  // — clicking a product card, the cart list, payment buttons, etc. should
  // hand focus straight back to the scanner. Clicks that land in an actual
  // input/textarea/select (search box, discount %, the manual barcode
  // dialog's own field, ...) are left alone so typing there still works —
  // otherwise this would steal focus away from every other field on the
  // page and make manual typing impossible.
  // Also left alone: any click inside an open dialog (role="dialog" — every
  // modal on this page, incl. the manual barcode entry one, renders via the
  // same Base UI Dialog primitive and gets this role). Dialogs render into a
  // portal appended to <body>, so their clicks still bubble to `document`;
  // without this exclusion, clicking anywhere in an open dialog that isn't
  // literally the <input> itself (its title, padding, footer, ...) silently
  // steals focus back to the hidden scanner input, and further keystrokes
  // stop reaching the visible field the cashier is looking at.
  useEffect(() => {
    function handlePageClick(e: MouseEvent) {
      const target = e.target as HTMLElement
      // Popover triggers (customer picker, ...) must keep the focus they just
      // handed to their panel: pulling it back to the scanner closes the panel
      // the moment it opens ("aria-haspopup" is set by the Base UI trigger).
      if (target.closest('input, textarea, select, [role="dialog"], [role="alertdialog"], [aria-haspopup], [aria-expanded="true"]')) return
      barcodeInputRef.current?.focus()
    }
    document.addEventListener('click', handlePageClick)
    return () => document.removeEventListener('click', handlePageClick)
  }, [])

  useEffect(() => {
    if (manualBarcodeOpen) manualBarcodeInputRef.current?.focus()
  }, [manualBarcodeOpen])

  // +/- step: 0.1 for kg / l / m goods, 1 otherwise (per-ml perfume: 1 ml).
  /** Korobka packing of a fractional (m²) line; null for everything else. */
  const linePack = (l: { productId: string; size: string; unit: RetailUnit }): TilePack | null =>
    !isPerMl(l.size) && isFractionalUnit(l.unit) ? (packById.get(l.productId) ?? null) : null
  const lineStep = (l: CartLine) => (isPerMl(l.size) ? 1 : (linePack(l)?.boxM2 ?? unitStep(l.unit)))
  const lineMin = (l: CartLine) => (!isPerMl(l.size) && isFractionalUnit(l.unit) ? 0.001 : 1)
  /** "2 kor. + 3 dona" under a tile line's quantity. */
  const linePackText = (l: CartLine) => {
    const pk = linePack(l)
    return pk ? formatPack(l.quantity, pk, { box: t('settings.shop.tile.box'), pcs: t('settings.shop.tile.pcs'), m2: unitText(l.unit) }) : ''
  }
  /** Tile +/-: snap to the next / previous whole korobka (2.5 m² -> 2.88 with 1.44 m² boxes). */
  const boxSnap = (l: CartLine, dir: 1 | -1): number | null => {
    const pk = linePack(l)
    if (!pk) return null
    const boxes = roundQty(l.quantity / pk.boxM2)
    const whole = Math.abs(boxes - Math.round(boxes)) < 0.0005
    const n = dir === 1 ? (whole ? Math.round(boxes) + 1 : Math.ceil(boxes)) : (whole ? Math.round(boxes) - 1 : Math.floor(boxes))
    return roundQty(Math.max(0, n) * pk.boxM2)
  }

  /** Tile: a quantity that is not whole boxes -> the whole-box quantity that covers it (null when already whole / over stock). */
  const lineRoundUp = (l: CartLine): number | null => {
    const pk = linePack(l)
    if (!pk || !(l.quantity > 0)) return null
    const target = roundQty(boxesFor(l.quantity, pk) * pk.boxM2)
    return Math.abs(target - l.quantity) < 0.0005 || target > l.maxStock ? null : target
  }
  const roundUpBtn = (l: CartLine) => {
    const target = lineRoundUp(l)
    if (target == null) return null
    return (
      <button type="button" onClick={() => setLineQty(l.key, target)} title={t('settings.shop.tile.roundUp')}
        className="mt-0.5 block text-[11px] font-medium text-amber-600 hover:underline dark:text-amber-400 tabular-nums">
        → {boxesFor(l.quantity, linePack(l)!)} {t('settings.shop.tile.box')} = {formatQty(target)} {unitText(l.unit)}
      </button>
    )
  }

  function incrementLine(key: string) {
    updateActiveTab(tab => ({
      ...tab,
      cart: syncBottles(tab.cart.map(l => (l.key === key && !l.companionOf && l.quantity < l.maxStock) ? { ...l, quantity: Math.min(l.maxStock, boxSnap(l, 1) ?? roundQty(l.quantity + lineStep(l))) } : l), posItems),
    }))
  }

  // Typed quantity. QtyInput only reports valid numbers (> 0, 3 decimals)
  // and snaps back to the last valid value on blur, so an emptied field
  // never silently turns into 1. Piece goods are whole numbers.
  function setLineQty(key: string, qty: number) {
    // Typed amount above the stock on hand is cut to the stock: say so
    // instead of changing the number silently.
    const cur = activeTab?.cart.find(l => l.key === key)
    if (cur && !cur.companionOf && qty > cur.maxStock + 0.0005) {
      toast.error(`${t('posAudit.stockShort')}: ${roundQty(cur.maxStock)}`)
    }
    updateActiveTab(tab => ({
      ...tab,
      cart: syncBottles(tab.cart.map(l => {
        if (l.key !== key || l.companionOf || !(qty > 0)) return l
        const next = isPerMl(l.size) || !isFractionalUnit(l.unit)
          ? Math.max(1, Math.round(qty))
          : Math.max(0.001, roundQty(qty))
        return { ...l, quantity: Math.min(l.maxStock, next) }
      }), posItems),
    }))
  }

  function confirmMlPrompt() {
    if (!mlPrompt) return
    const ml = Math.floor(Number(mlPrompt.value))
    if (!ml || ml <= 0) return
    if (ml > stockCap(mlPrompt.item)) { toast.error(`${t('pos.perMl.notEnough')}: ${mlPrompt.item.stock} ml`); return }
    addToCart(mlPrompt.item, ml)
    setMlPrompt(null)
  }

  function decrementLine(key: string) {
    updateActiveTab(tab => {
      const line = tab.cart.find(l => l.key === key)
      if (!line || line.companionOf) return tab
      const snapped = boxSnap(line, -1)
      // Tile below one box: keep the line (0 only via X), like a small weight.
      const next = snapped != null ? (snapped === 0 && Math.abs(line.quantity - lineStep(line)) > 0.0005 ? line.quantity : snapped) : roundQty(line.quantity - lineStep(line))
      // Exactly 0 removes the line; a weight smaller than one step (0.05 kg)
      // stays — the cashier removes it with X instead of losing it by accident.
      if (next === 0) return { ...tab, cart: syncBottles(tab.cart.filter(l => l.key !== key), posItems) }
      if (next < 0) return tab
      return { ...tab, cart: syncBottles(tab.cart.map(l => l.key === key ? { ...l, quantity: next } : l), posItems) }
    })
  }

  function removeLine(key: string) {
    updateActiveTab(tab => {
      const line = tab.cart.find(l => l.key === key)
      // Removing a bottle line only drops the bottle (customer brought their own).
      if (line?.companionOf) {
        return { ...tab, cart: syncBottles(tab.cart.map(l => l.key === line.companionOf ? { ...l, bottleDropped: true } : l), posItems) }
      }
      return { ...tab, cart: syncBottles(tab.cart.filter(l => l.key !== key), posItems) }
    })
  }

  // Flip a line between paid and gift. Gift lines live under their own key
  // (`gift:<product_size_id>`) so scanning the same item again adds a paid
  // line instead of growing the gift; flipping merges into an existing line
  // of the target kind.
  /** Cashier-typed unit price for a line (empty / 0 / equal to the shown list price = back to automatic). */
  function setLineCustomPrice(key: string, raw: string, listUnit: number) {
    const n = Number(raw)
    const clear = raw === '' || !(n > 0) || Math.abs(n - listUnit) < 0.005
    updateActiveTab(tab => ({
      ...tab,
      cart: tab.cart.map(l => {
        if (l.key !== key || l.companionOf || l.isGift) return l
        if (clear) { const { customPrice: _drop, ...rest } = l; void _drop; return rest }
        return { ...l, customPrice: n }
      }),
    }))
  }

  /** Editable unit price of a paid line + a reset button once it was changed by hand. */
  function priceEditor(line: CartLine, listUnit: number, shownUnit: number) {
    if (!customPriceOk) return <span className="text-gray-900 dark:text-gray-100">{formatPrice(shownUnit)}</span>
    const manual = line.customPrice != null
    return (
      <div className="flex items-center justify-end gap-1">
        {manual && (
          <button type="button" onClick={() => setLineCustomPrice(line.key, '', listUnit)}
            aria-label={t('pos.lineBadge.resetPrice')} title={t('pos.lineBadge.resetPrice')}
            className="flex h-6 w-6 items-center justify-center rounded-md text-gray-400 dark:text-gray-500 hover:bg-gray-100 dark:hover:bg-gray-800 hover:text-gray-700 dark:hover:text-gray-200 transition-colors">
            <RotateCcw className="h-3.5 w-3.5" />
          </button>
        )}
        <NumberInput min={0} value={priceDraft?.key === line.key ? priceDraft.raw : manual ? line.customPrice : Math.round(shownUnit * 100) / 100}
          onFocus={e => e.target.select()}
          onChange={e => { setPriceDraft({ key: line.key, raw: e.target.value }); setLineCustomPrice(line.key, e.target.value, listUnit) }}
          onBlur={() => setPriceDraft(null)}
          aria-label={t('pos.lineBadge.editPrice')} title={t('pos.lineBadge.editPrice')}
          className={cn('h-7 w-28 rounded-md border bg-white dark:bg-gray-900 px-2 text-right text-sm tabular-nums outline-none focus:border-gray-400 dark:focus:border-gray-500 transition-colors',
            manual ? 'border-gray-400 dark:border-gray-500 text-gray-900 dark:text-gray-100' : 'border-gray-200 dark:border-gray-700 text-gray-900 dark:text-gray-100')} />
      </div>
    )
  }

  function toggleGift(key: string) {
    updateActiveTab(tab => {
      const line = tab.cart.find(l => l.key === key)
      if (!line || line.companionOf) return tab
      const toGift = !line.isGift
      const targetKey = toGift ? `gift:${line.productSizeId}` : line.productSizeId
      const target = tab.cart.find(l => l.key === targetKey)
      let next: CartLine[]
      if (target) {
        next = tab.cart
          .filter(l => l.key !== key)
          .map(l => l.key === targetKey ? { ...l, quantity: roundQty(l.quantity + line.quantity) } : l)
      } else {
        next = tab.cart.map(l => l.key === key ? { ...l, key: targetKey, isGift: toGift } : l)
      }
      return { ...tab, cart: syncBottles(next, posItems) }
    })
  }

  function resetSale() {
    updateActiveTab(tab => ({ ...tab, cart: [], customerId: '', paymentMethod: '', amountReceived: '', manualDiscount: '', splitParts: EMPTY_SPLIT, note: '' }))
  }

  // ─── Active promotions (view only) ──────────────────────────────────────
  // sell_cart ignores any promotion the cashier "picks": it applies the best
  // active promotion for each line by itself. The modal only lists what is
  // running so the cashier can tell the customer.
  const [promotionModalOpen, setPromotionModalOpen] = useState(false)
  const [promotionsLoading, setPromotionsLoading] = useState(false)

  async function openPromotionModal() {
    setPromotionModalOpen(true)
    setPromotionsLoading(true)
    const rules = await fetchPromotions()
    if (!rules) toast.error(t('common.error'))
    setPromotionsLoading(false)
  }
  const today = localYmd()
  const activePromotions = promoRules.filter(r => (!r.startsOn || r.startsOn <= today) && (!r.endsOn || r.endsOn >= today))

  // Reuses the marketing.aksiya i18n namespace rather than duplicating the
  // same scope/date-range copy under a second key — same three scope
  // labels and "no date" string are already defined there.
  function promotionScopeLabel(p: Promotion): string {
    if (p.scopeType === 'store') return t('marketing.aksiya.scopeLabel.store')
    if (p.scopeType === 'category') return `${t('marketing.aksiya.scopeLabel.category')}: ${p.category ?? ''}`
    return t('marketing.aksiya.scopeLabel.product')
  }

  function promotionDateRange(p: Promotion): string {
    if (!p.startsOn && !p.endsOn) return t('marketing.aksiya.noDate')
    const start = p.startsOn ? formatDate(p.startsOn) : t('marketing.aksiya.noDate')
    const end = p.endsOn ? formatDate(p.endsOn) : t('marketing.aksiya.noDate')
    return `${start} – ${end}`
  }

  // ─── Cart -> sell_cart lines ────────────────────────────────────────────
  // Same split for the on-screen preview and the actual sale, so both price
  // the very same warehouse rows in the very same order (the manual discount
  // remainder lands on a line chosen by position).
  //  1. lines of one variant + gift flag merge (bottle shared by two perfumes);
  //  2. a variant held in several warehouses takes its quantity from its rows,
  //     most stock first; any shortfall stays on the first row so sell_cart
  //     reports "insufficient stock".
  // `variant` is a stable key of the variant (smallest row id) + gift flag.
  type SellLine = { product_size_id: string; quantity: number; is_gift: boolean; variant: string; custom_price?: number }
  // Row id -> all warehouse rows of its variant (render-safe twin of variantRowsRef).
  const rowsByRowId = useMemo(() => new Map(posItems.flatMap(i => i.rows.map(r => [r.id, i.rows] as const))), [posItems])
  // Cart lines: product photo + country flag from the loaded catalog.
  const productLook = useMemo(() => new Map(productGroups.map(g => [g.productId, { imageUrl: g.imageUrl, country: g.country }] as const)), [productGroups])
  const variantKey = useCallback((productSizeId: string, isGift: boolean) => {
    const rows = rowsByRowId.get(productSizeId)
    const base = rows && rows.length > 0 ? rows.map(r => r.id).sort()[0] : productSizeId
    return `${base}|${isGift ? 1 : 0}`
  }, [rowsByRowId])

  function splitCart(lines: CartLine[]): SellLine[] {
    const perVariant = new Map<string, { product_size_id: string; quantity: number; is_gift: boolean; custom_price?: number }>()
    for (const line of lines) {
      const k = variantKey(line.productSizeId, line.isGift)
      const prev = perVariant.get(k)
      if (prev) {
        prev.quantity = roundQty(prev.quantity + line.quantity)
        if (line.customPrice != null && customPriceOk) prev.custom_price = line.customPrice
      } else perVariant.set(k, { product_size_id: line.productSizeId, quantity: line.quantity, is_gift: line.isGift, custom_price: line.isGift || !customPriceOk ? undefined : line.customPrice })
    }
    const merged = new Map<string, SellLine>()
    const used = new Map<string, number>()
    const put = (id: string, quantity: number, isGift: boolean, variant: string, customPrice?: number) => {
      const k = `${id}|${isGift ? 1 : 0}`
      const prev = merged.get(k)
      if (prev) prev.quantity = roundQty(prev.quantity + quantity)
      else merged.set(k, { product_size_id: id, quantity: roundQty(quantity), is_gift: isGift, variant, custom_price: customPrice })
      used.set(id, roundQty((used.get(id) ?? 0) + quantity))
    }
    for (const [variant, it] of perVariant) {
      const rows = rowsByRowId.get(it.product_size_id)
      if (!rows || rows.length < 2) { put(it.product_size_id, it.quantity, it.is_gift, variant, it.custom_price); continue }
      // Quantities are kept to 3 decimals: float leftovers (1.1 = 0.7 + 0.4
      // leaving 1e-16) would otherwise push a row above its stock.
      let left = roundQty(it.quantity)
      for (const r of rows) {
        if (left <= 0) break
        const take = roundQty(Math.min(left, Math.max(0, r.stock - (used.get(r.id) ?? 0))))
        if (take > 0) { put(r.id, take, it.is_gift, variant, it.custom_price); left = roundQty(left - take) }
      }
      // Shortfall goes to a warehouse that sells below zero; otherwise it stays
      // on the first row so sell_cart reports "insufficient stock".
      if (left > 0) put((rows.find(r => r.allowNegative) ?? rows[0]).id, left, it.is_gift, variant, it.custom_price)
    }
    return Array.from(merged.values())
  }

  // ─── Server-identical preview (components/pos/pricing.ts) ───────────────
  const rowInfo = useMemo(() => {
    const m = new Map<string, { price: number; purchasePrice: number; category: string }>()
    for (const item of posItems) for (const r of item.rows) m.set(r.id, { price: r.price, purchasePrice: r.purchasePrice, category: item.category })
    return m
  }, [posItems])

  const sellLines = splitCart(cart)
  const priceInputs = sellLines.map((l): PriceInput => {
      const info = rowInfo.get(l.product_size_id)
      const retailPrice = info?.price ?? 0
      const purchasePrice = info?.purchasePrice ?? 0
      return {
        productSizeId: l.product_size_id, quantity: l.quantity, isGift: l.is_gift,
        customPrice: l.custom_price ?? null,
        retailPrice, purchasePrice, category: info?.category ?? '',
        priceListPrice: customerPriceList
          ? computeListPrice(customerPriceList, retailPrice, purchasePrice, plOverrides.get(`${customerPriceList.id}|${l.product_size_id}`))
          : null,
      }
    })
  const priceOpts = { vipPercent: customerPriceList ? 0 : vipPercent, promotions: promoRules, day: today }
  // "%" mode: the cheque discount is that share of the total after promotions,
  // in whole so'm; sell_cart still receives the amount.
  const manualDiscountSum = activeTab.discountMode === 'pct'
    ? roundTo(priceCart(priceInputs, { ...priceOpts, manualDiscount: 0 }).totalBeforeDiscount * Math.min(100, Math.max(0, Number(rawManualDiscount) || 0)) / 100, moneyDigits())
    : Number(rawManualDiscount) || 0
  const priced = priceCart(priceInputs, { ...priceOpts, manualDiscount: manualDiscountSum })

  // Per cart line: the variant's priced rows, averaged (rows of one variant
  // normally share one price).
  type LineView = { listUnit: number; unit: number; finalUnit: number; lineTotal: number; discount: number; source: 'promo' | 'vip' | null; promoName: string | null; belowCost: boolean }
  const variantView = new Map<string, LineView>()
  {
    const acc = new Map<string, { qty: number; list: number; unit: number; final: number; total: number; discount: number; source: 'promo' | 'vip' | null; promoName: string | null; belowCost: boolean }>()
    priced.lines.forEach((pl, i) => {
      const v = sellLines[i].variant
      const a = acc.get(v) ?? { qty: 0, list: 0, unit: 0, final: 0, total: 0, discount: 0, source: null, promoName: null, belowCost: false }
      a.qty += pl.quantity
      a.list += pl.listPrice * pl.quantity
      a.unit += pl.unitPrice * pl.quantity
      a.final += pl.finalPrice * pl.quantity
      a.total += pl.lineTotal
      if (pl.effectiveDiscount > a.discount && !pl.isGift) { a.discount = pl.effectiveDiscount; a.source = pl.discountSource; a.promoName = pl.promotion?.name ?? null }
      if (!pl.isGift && pl.finalPrice < pl.purchasePrice) a.belowCost = true
      acc.set(v, a)
    })
    for (const [v, a] of acc) {
      const q = a.qty || 1
      variantView.set(v, { listUnit: a.list / q, unit: a.unit / q, finalUnit: a.final / q, lineTotal: a.total, discount: a.discount, source: a.source, promoName: a.promoName, belowCost: a.belowCost })
    }
  }
  const lineView = (l: CartLine): LineView | undefined => variantView.get(variantKey(l.productSizeId, l.isGift))

  /** "3 ta" for piece goods; "2 xil" once m² / kg lines are in (1,44 m² is not "1,44 ta"). */
  const countText = (lines: CartLine[]) => lines.every(l => l.unit === 'dona' || isPerMl(l.size))
    ? `${formatQty(lines.reduce((s, l) => s + l.quantity, 0))} ${t('pos.unitsSuffix')}`
    : `${lines.length} ${t('settings.shop.tile.lines')}`
  const giftAmount = priced.giftAmount
  // Promotion / VIP savings (before the manual discount).
  const percentDiscountAmount = priced.lines.reduce((s, l) => s + (l.isGift ? 0 : (l.listPrice - l.unitPrice) * l.quantity), 0)
  // Paid total before the cashier's manual discount — gift limits use this.
  const totalBeforeDiscount = priced.totalBeforeDiscount
  const manualDiscount = priced.manualDiscount
  const discountTooBig = priced.discountExceedsTotal
  const total = priced.total
  const received = Number(amountReceived) || 0
  const change = Math.max(0, received - total)
  // Split / nasiya payment state.
  const splitNum = (k: SplitKey) => Number(splitParts[k]) || 0
  const splitSum = SPLIT_KEYS.reduce((s, k) => s + splitNum(k), 0)
  const splitRemainder = Math.round((total - splitSum) * 100) / 100
  const debtAmount = paymentMethod === NASIYA ? total : paymentMethod === MIXED ? splitNum('debt') : 0
  const paymentError = paymentMethod === MIXED && Math.abs(splitRemainder) >= 0.01
    ? t('pos.split.mismatch')
    : debtAmount > 0 && !customerId
      ? t('pos.split.needCustomer')
      : null
  const setSplit = (k: SplitKey, v: string) => updateActiveTab(tab => ({ ...tab, splitParts: { ...(tab.splitParts ?? EMPTY_SPLIT), [k]: v } }))
  const belowCostCount = cart.filter(l => !l.isGift && lineView(l)?.belowCost).length

  // Paid and gift lines of the same variant share one stock pool.
  const qtyBySize = new Map<string, number>()
  for (const l of cart) qtyBySize.set(l.productSizeId, (qtyBySize.get(l.productSizeId) ?? 0) + l.quantity)
  const isLineShort = (l: CartLine) => (qtyBySize.get(l.productSizeId) ?? 0) > l.maxStock
  const hasStockShortage = cart.some(isLineShort)
  const giftLimit = giftSettings ? giftLimitFor(totalBeforeDiscount, giftSettings.maxPercent) : 0
  const giftError = giftAmount <= 0
    ? null
    : !canGift
      ? t('pos.gift.forbidden')
      : totalBeforeDiscount <= 0
        ? t('pos.gift.needsPaidItem')
        : giftAmount > giftLimit
          ? t('pos.gift.limitExceeded')
          : null
  const canSell = cart.length > 0 && !hasStockShortage && !giftError && !discountTooBig && paymentMethod !== '' && !paymentError && (!shiftOn || !!activeShift)
    && !supplierMissing(lineSuppliers, cart.filter(l => !l.isGift).map(l => l.productSizeId))

  // "Sotish" opens the payment dialog once the cart itself is sellable.
  const canOpenPayment = cart.length > 0 && !hasStockShortage && !giftError && !discountTooBig && (!shiftOn || !!activeShift)
  function openPayment() {
    if (!canOpenPayment) return
    // Scan-mode clothing shops mostly sell on credit: start on Nasiya. Other
    // shops (kafel, food...) are paid on the spot: start on Naqd.
    const creditFirst = scanMode && ['clothing', 'shoe', 'mixed'].includes(companySettings.retail.profile)
    if (!paymentMethod) updateActiveTab(tab => ({ ...tab, paymentMethod: creditFirst ? NASIYA : 'Naqd' }))
    setPayCustomerQuery('')
    setPayOpen(true)
  }

  const unitText = (u: RetailUnit) => unitLabel(u, language)

  async function handleSell() {
    if (!canSell) return
    setSelling(true)
    const supabase = createClient()

    const customerName = customer?.fullName ?? t('dashboard.recentSales.guestCustomer')
    // A variant may be taken from several warehouse rows: each keeps its line's supplier.
    const supplierByRow = new Map(cart.filter(l => !l.isGift).flatMap(l => (variantRowsRef.current.get(l.productSizeId) ?? [{ id: l.productSizeId }]).map(r => [r.id, lineSuppliers[l.productSizeId]] as const)))
    const items = splitCart(cart).map(({ product_size_id, quantity, is_gift, custom_price }) => ({ product_size_id, quantity, is_gift, ...(custom_price != null && !is_gift ? { unit_price: custom_price } : {}), ...(is_gift ? {} : supplierFields(supplierByRow.get(product_size_id))) }))
    // What the cashier sees right now — compared with the saved total below.
    const screenTotal = total
    const cashReceived = paymentMethod === 'Naqd' && received > 0 ? received : null
    // Every warehouse row of every variant in the cart — the only stock
    // that can change because of this sale.
    const touchedRowIds = cart.flatMap(l => (variantRowsRef.current.get(l.productSizeId) ?? [{ id: l.productSizeId }]).map(r => r.id))
    // Kept on the tab until the sale succeeds: pressing again after a lost
    // response (Wi-Fi drop) returns the sale already made instead of a second one.
    const clientRef = activeTab.clientRef ?? newClientRef()
    if (!activeTab.clientRef) updateActiveTab(tab => ({ ...tab, clientRef }))

    const saleArgs = {
      p_items: items,
      // Supabase's generated RPC arg types don't reflect that this Postgres
      // uuid parameter accepts NULL (guest sale, no customer) — cast around it.
      p_customer_id: (customer?.id ?? null) as unknown as string,
      p_payment: {
        customer_name: customerName,
        // Nasiya / split go as parts (sell_cart checks them against its total).
        ...(paymentMethod === NASIYA
          ? { parts: { debt: total } }
          : paymentMethod === MIXED
            ? { parts: Object.fromEntries(SPLIT_KEYS.filter(k => splitNum(k) > 0).map(k => [k, splitNum(k)])) }
            : { payment_method: paymentMethod }),
        date: localYmd(),
        shift_id: activeShift?.id ?? null,
        cashier_id: currentUser?.id ?? null,
        cashier_name: currentUser?.fullName ?? null,
        branch_id: posBranchId,
        manual_discount: manualDiscount,
        note: (activeTab.note ?? '').trim() || null,
        client_ref: clientRef,
      },
    }
    const { data: transactionId, error } = activeTab.sellerId
      ? await supabase.rpc('sell_cart_for_seller', { ...saleArgs, p_seller_id: activeTab.sellerId })
      : await supabase.rpc('sell_cart', saleArgs)

    if (error || !transactionId) {
      setSelling(false)
      const branchKey = branchStockErrorKey(error?.message)
      if (branchKey) {
        toast.error(t(branchKey))
        // A stale shift (closed elsewhere / other branch): re-read it so the
        // open-shift dialog shows up again.
        if (error?.message.includes('invalid_shift')) fetchShiftState()
      } else if (error?.message.includes('discount_exceeds_total') || error?.message.includes('invalid_discount')) {
        toast.error(t('pos.manualDiscount.tooBig'))
      } else if (error?.message.includes('discount_limit_exceeded')) {
        toast.error(t('pos.manualDiscount.limit'))
      } else if (error?.message.includes('price_required')) {
        toast.error(`${t('pos.manualDiscount.priceRequired')}${error.details ? `: ${error.details}` : ''}`)
      } else if (error?.message.includes('no_usd_rate')) {
        toast.error(t('prodDilbah.noUsdRate'))
      } else if (error?.message.includes('payment_mismatch')) {
        toast.error(t('pos.split.mismatch'))
      } else if (error?.message.includes('customer_required_for_debt')) {
        toast.error(t('pos.split.needCustomer'))
      } else if (error?.message.includes('debt_forbidden')) {
        toast.error(t('pos.split.debtForbidden'))
      } else if (error?.message.includes('gift_forbidden')) {
        toast.error(t('pos.gift.forbidden'))
      } else if (error?.message.includes('gift_requires_paid_item')) {
        toast.error(t('pos.gift.needsPaidItem'))
      } else if (error?.message.includes('gift_limit_exceeded')) {
        toast.error(t('pos.gift.limitExceeded'))
      } else if (error?.message.includes('fractional_qty_not_allowed')) {
        toast.error(`${t('posAudit.fractionalQty')}${error.details ? `: ${error.details}` : ''}`)
      } else if (error?.message.includes('shift_required')) {
        toast.error(t('posAudit.shiftRequired'))
        fetchShiftState()
      } else if (error?.message.includes('forbidden')) {
        toast.error(t('common.forbidden'))
      } else if (error?.message.includes('Invalid customer_id for this company')) {
        // sell_cart raises this when the selected customer doesn't belong
        // to the caller's company.
        toast.error(t('pos.invalidCustomer'), { duration: 1500 })
      } else {
        // sell_cart raises "Insufficient stock for product_size <uuid>" — pull the
        // uuid back out so the toast names the item instead of a generic error.
        const failedId = error?.message.match(/product_size ([0-9a-f-]{36})/i)?.[1]
        const failedItem = failedId ? posItems.find(p => p.rows.some(r => r.id === failedId)) : undefined
        if (failedItem) toast.error(`${t('pos.noSizesAvailable')}: ${failedItem.productName} (${failedItem.size})`)
        else {
          // Unknown server error: show its text, otherwise it cannot be diagnosed.
          console.error('[pos] sell_cart:', error)
          toast.error(t('common.error'), { description: error ? [error.code, error.message, error.details].filter(Boolean).join(' · ') : undefined, duration: 15000 })
        }
      }
      await refreshStock(touchedRowIds)
      // Promotions may have changed since the page loaded.
      fetchPromotions()
      return
    }

    // The receipt, change and toast use the SAVED transaction, not the cart.
    const [{ data: txRow }, { data: txItems }] = await Promise.all([
      // number / payment_breakdown are newer than the generated types.
      (supabase.from('transactions') as unknown as {
        select: (c: string) => { eq: (k: string, v: string) => { maybeSingle: () => PromiseLike<{ data: { id: string; number: number | null; total_amount: number; manual_discount: number | null; date: string | null; payment_method: string | null; payment_breakdown: Record<string, number> | null } | null }> } }
      }).select('id, number, total_amount, manual_discount, date, payment_method, payment_breakdown').eq('id', transactionId).maybeSingle(),
      supabase.from('transaction_items').select('product_size_id, product_name, quantity, price, is_gift').eq('transaction_id', transactionId),
    ])
    setSelling(false)
    setPayOpen(false)
    await refreshStock(touchedRowIds)
    closeActiveTabAfterSale()

    setLineSuppliers({})
    if (!txRow || !txItems) {
      // Module "Sotuvni tasdiqlash": the id is a request, not a sale yet.
      const { data: asked } = await (supabase as unknown as SupabaseClient).from('sale_requests')
        .select('lines, total, discount, payment_method, created_at').eq('id', transactionId).maybeSingle()
      if (asked) {
        toast.success(t('sidebar.saleSent'))
        const lines = asked.lines as { name: string; size: string | null; color: string | null; unit: string | null; qty: number; price: number }[]
        setReceiptData({
          companyName,
          date: formatDate(localYmd()),
          receiptNumber: '—',
          unapproved: true,
          customer: customer ? customer.fullName : undefined,
          items: lines.map(l => ({
            name: l.name, size: [l.color, l.size === '-' ? '' : l.size].filter(Boolean).join(' / '),
            quantity: `${formatQty(l.qty)} ${unitText(normalizeUnit(l.unit))}`, unitPrice: Number(l.price), lineTotal: lineTotalOf(Number(l.price), l.qty),
          })),
          discount: Number(asked.discount) || 0,
          total: Number(asked.total),
          paymentType: String(asked.payment_method ?? paymentMethod),
          received: cashReceived,
          change: cashReceived !== null ? Math.max(0, cashReceived - Number(asked.total)) : null,
          note: (activeTab.note ?? '').trim() || null,
        })
        setReceiptOpen(true)
        return
      }
      // Sale is saved; only the read-back failed.
      toast.success(t('pos.success.title'))
      return
    }
    const serverTotal = Number(txRow.total_amount) || 0
    const diff = Math.round((serverTotal - screenTotal) * 100) / 100
    const serverChange = cashReceived !== null ? Math.max(0, cashReceived - serverTotal) : null
    // Nasiya: no money was taken, say what went on the customer's debt.
    const debtPart = Number(txRow.payment_breakdown?.debt ?? 0)
    const paidPart = Math.round((serverTotal - debtPart) * 100) / 100
    toast.success(t('pos.success.title'), {
      description: [
        paidPart > 0 ? `${t('pos.payment')}: ${formatPrice(paidPart)}` : '',
        debtPart > 0 ? `${t('pos.split.debt')}: ${formatPrice(debtPart)}${customer ? ` (${customer.fullName})` : ''}` : '',
        serverChange !== null ? `${t('pos.change')}: ${formatPrice(serverChange)}` : '',
      ].filter(Boolean).join(' · '),
    })
    if (Math.abs(diff) >= 0.01) {
      toast.warning(t('pos.pricing.serverDiff'), {
        description: `${t('pos.pricing.screen')}: ${formatPrice(screenTotal)} · ${t('pos.pricing.charged')}: ${formatPrice(serverTotal)} (${diff > 0 ? '+' : '−'}${formatPrice(Math.abs(diff))})`,
        duration: 10000,
      })
      fetchPromotions()
    }

    const itemInfo = (id: string | null) => (id ? posItems.find(p => p.rows.some(r => r.id === id)) : undefined)
    type TxItem = { product_size_id: string | null; product_name: string | null; quantity: number; price: number; is_gift: boolean | null }
    const receiptItems: ReceiptItem[] = (txItems as TxItem[]).map(row => {
      const info = itemInfo(row.product_size_id)
      const qty = Number(row.quantity) || 0
      const size = info?.size ?? ''
      const perMl = isPerMl(size)
      return {
        name: `${row.product_name ?? info?.productName ?? ''}${row.is_gift ? ` (${t('pos.gift.badge')})` : ''}`,
        size: perMl ? `${formatQty(qty)} ml` : [info?.color ?? '', size === '-' ? '' : size].filter(Boolean).join(' / '),
        quantity: perMl ? '1' : `${formatQty(qty)} ${unitText(info?.unit ?? 'dona')}`,
        lineTotal: lineTotalOf(Number(row.price), qty),
        unitPrice: Number(row.price),
        pack: (() => {
          const pk = info ? linePack({ productId: info.productId, size, unit: info.unit }) : null
          return pk ? formatPack(qty, pk, { box: t('settings.shop.tile.box'), pcs: t('settings.shop.tile.pcs'), m2: unitText(info!.unit) }) : undefined
        })(),
      }
    })
    // Nasiya receipt: the customer's whole debt (get_customer_nasiya_balance).
    let customerDebt: number | null = null
    if (customer && debtPart > 0) {
      const { data: bal } = await createClient().rpc('get_customer_nasiya_balance', { p_customer_id: customer.id })
      customerDebt = bal == null ? null : Number(bal)
    }
    setReceiptData({
      companyName,
      date: txRow.date ? formatDate(String(txRow.date)) : new Date().toLocaleDateString('uz-UZ'),
      receiptNumber: txRow.number ? `#${txRow.number}` : transactionId.slice(-6).toUpperCase(),
      customer: customer ? customer.fullName : undefined,
      customerDebt,
      items: receiptItems,
      discount: Number(txRow.manual_discount) || 0,
      total: serverTotal,
      paymentType: (() => {
        const m = String(txRow.payment_method ?? paymentMethod)
        return m === NASIYA ? t('pos.split.debt') : m === MIXED ? t('pos.split.mixed') : scanMode && m === 'Karta' ? 'P2P' : m
      })(),
      parts: paymentMethod === MIXED
        ? SPLIT_KEYS.filter(k => splitNum(k) > 0).map(k => ({ label: scanMode && k === 'card' ? 'P2P' : t(SPLIT_LABEL[k]), amount: splitNum(k) }))
        : undefined,
      received: cashReceived,
      change: serverChange,
      note: (activeTab.note ?? '').trim() || null,
    })
    setReceiptOpen(true)
  }

  const failText = LOAD_FAIL[language as keyof typeof LOAD_FAIL] ?? LOAD_FAIL.uz
  return (
    <div className="relative">
      {loadError && !loading && (
        <div role="alert" className="mb-3 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-red-200 bg-red-50 px-4 py-3 dark:border-red-900/60 dark:bg-red-950/30">
          <div className="min-w-0">
            <p className="text-sm font-medium text-red-700 dark:text-red-400">{failText.title}</p>
            <p className="break-words text-xs text-red-600/80 dark:text-red-400/80">{loadError}</p>
            <p className="text-xs text-red-600/70 dark:text-red-400/70">{failText.hint}</p>
          </div>
          <button type="button" onClick={() => { void loadAll() }}
            className="shrink-0 rounded-lg bg-slate-900 px-4 py-2 text-sm font-medium text-white hover:bg-slate-800">
            {failText.retry}
          </button>
        </div>
      )}
      {/* Invisible barcode-scanner input — always focused, captures scans
          anywhere on this page without a visible field. */}
      <input
        ref={barcodeInputRef}
        type="text"
        value={scanValue}
        onChange={handleScanChange}
        onKeyDown={handleScanKeyDown}
        autoComplete="off"
        aria-hidden="true"
        tabIndex={-1}
        style={{ opacity: 0, position: 'absolute', width: '1px', height: '1px', padding: 0, border: 'none', pointerEvents: 'none' }}
      />

      <div className="flex flex-col gap-4 lg:flex-row lg:h-[calc(100vh-6.5rem)]">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900">
        {/* Order tabs */}
        <div className="shrink-0 flex items-center gap-2 border-b border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-5 py-2 overflow-x-auto">
          {tabs.map((tb, i) => (
            <button key={tb.id} onClick={() => setActiveTabId(tb.id)}
              className={cn('flex items-center gap-2 rounded-lg px-4 py-2 text-sm font-medium transition-colors shrink-0',
                tb.id === activeTabId ? 'bg-indigo-600 dark:bg-indigo-500 shadow-sm border border-indigo-600 dark:border-indigo-500 text-white' : 'bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-700 text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800')}>
              <span>{t('pos.tabs.label')} #{i + 1}</span>
              {tb.cart.length > 0 && <span className="tabular-nums opacity-70">({countText(tb.cart)})</span>}
              {tabs.length > 1 && <X className="h-3.5 w-3.5 opacity-60 hover:opacity-100" onClick={e => { e.stopPropagation(); closeTab(tb.id) }} />}
            </button>
          ))}
          {tabs.length < MAX_TABS && (
            <button onClick={addTab} className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-blue-600 text-white hover:bg-blue-700 transition-colors">
              <Plus className="h-4 w-4" />
            </button>
          )}
          <div className="ml-auto flex shrink-0 items-center gap-3 pl-3">
            {bothModes && (
              <div className="flex shrink-0 items-center rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 p-0.5">
                {(['scan', 'catalog'] as const).map(v => (
                  <button key={v} type="button" onClick={() => pickView(v)}
                    className={cn('rounded-md px-3 py-1.5 text-[13px] font-medium transition-colors',
                      (v === 'scan') === scanMode ? 'bg-blue-600 text-white' : 'text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-800')}>
                    {t(v === 'scan' ? 'pos.scan.viewScan' : 'pos.scan.viewCatalog')}
                  </button>
                ))}
              </div>
            )}
            {showBranchPicker && (
              <div className="flex items-center gap-2" title={activeShift ? t('branchStock.shiftLockedHint') : undefined}>
                <span className="text-[13px] text-gray-500 dark:text-gray-400">{t('branchStock.posBranch')}</span>
                <select
                  value={posBranchId ?? ''}
                  onChange={e => pickPosBranch(e.target.value)}
                  disabled={!!activeShift}
                  aria-label={t('branchStock.posBranch')}
                  className="h-9 max-w-48 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 text-sm text-gray-900 dark:text-gray-100 outline-none focus:border-gray-400 dark:focus:border-gray-500 transition-colors disabled:opacity-60"
                >
                  {!posBranchId && <option value="" disabled>{t('branches.errors.branchRequired')}</option>}
                  {posBranchId && !activeBranches.some(b => b.id === posBranchId) && (
                    <option value={posBranchId}>{branches.find(b => b.id === posBranchId)?.name ?? ''}</option>
                  )}
                  {activeBranches.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}
                </select>
              </div>
            )}
            {shiftOn && activeShift && (
              <div className="flex items-center gap-3 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 py-1">
                <span className="flex items-center gap-1.5 text-[13px] font-medium text-green-600 dark:text-green-400">
                  <span className="h-2 w-2 rounded-full bg-green-500" />
                  {t('pos.shift.active')}
                </span>
                <span className="flex items-center gap-1.5 text-[13px] text-gray-500 dark:text-gray-400 tabular-nums">
                  <Clock className="h-3.5 w-3.5" />
                  {formatDuration(activeShift.started_at, new Date(now).toISOString())}
                </span>
                <button onClick={openCloseReport} className="rounded-lg border border-gray-200 dark:border-gray-700 px-3 py-1.5 text-[13px] text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors">
                  {t('pos.shift.closeButton')}
                </button>
              </div>
            )}
          </div>
        </div>

        <div className="flex flex-1 flex-col min-h-0">
          {longShift && (
            <div role="alert" className="shrink-0 flex items-center gap-2 border-b border-amber-200 dark:border-amber-900/60 bg-amber-50 dark:bg-amber-950/30 px-5 py-2 text-[13px] text-amber-800 dark:text-amber-300">
              <AlertTriangle className="h-4 w-4 shrink-0" />
              <span className="flex-1">{t('posAudit.longShift').replace('{h}', String(shiftHours))}</span>
              <button onClick={openCloseReport} className="shrink-0 rounded-lg border border-amber-300 dark:border-amber-800 px-3 py-1 text-[12.5px] font-medium hover:bg-amber-100 dark:hover:bg-amber-900/40 transition-colors">
                {t('pos.shift.closeButton')}
              </button>
            </div>
          )}
          {/* LEFT — Products (65%) */}
          {scanMode ? (
          <div className="flex flex-1 flex-col bg-gray-50 dark:bg-gray-950 min-h-0">
            <div className="shrink-0 border-b border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-5 py-4">
              <div className="flex items-center gap-2">
                <div className="relative flex-1">
                  <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-gray-400 dark:text-gray-500 pointer-events-none" />
                  <input type="text" value={search} onChange={e => setSearch(e.target.value)} placeholder={t('pos.scan.searchPlaceholder')}
                    onKeyDown={e => {
                      if (e.key === 'Escape') { setSearch(''); return }
                      if (e.key !== 'Enter' || !search.trim()) return
                      e.preventDefault()
                      // A known barcode first (exact variant), then a single name match, else a server barcode lookup.
                      if (itemByBarcode.has(search.trim())) dispatchBarcodeLookup(search.trim())
                      else if (filteredProducts.length === 1) addGroup(filteredProducts[0])
                      else dispatchBarcodeLookup(search.trim())
                      setSearch('')
                    }}
                    className="h-11 w-full rounded-lg bg-gray-100 dark:bg-gray-800 pl-10 pr-4 text-sm text-gray-900 dark:text-gray-100 placeholder:text-gray-400 dark:placeholder:text-gray-500 outline-none focus:bg-white dark:focus:bg-gray-900 border border-transparent focus:border-gray-400 dark:focus:border-gray-500 transition-colors" />
                  {search.trim() && (
                    <div className="absolute left-0 right-0 top-full z-30 mt-1 max-h-80 overflow-y-auto rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 shadow-lg">
                      {filteredProducts.length === 0 ? (
                        <p className="px-4 py-3 text-sm text-gray-400 dark:text-gray-500">{t('pos.emptyProducts')}</p>
                      ) : filteredProducts.slice(0, 30).map(group => {
                        const prices = group.variants.map(v => v.price).filter(pr => pr > 0)
                        const minPrice = prices.length ? Math.min(...prices) : 0
                        const stock = group.variants.reduce((sum, v) => sum + v.stock, 0)
                        return (
                          <button key={group.productId} type="button"
                            onClick={() => { addGroup(group); setSearch('') }}
                            className="flex w-full items-center justify-between gap-3 border-b border-gray-100 dark:border-gray-800 px-4 py-2.5 text-left last:border-b-0 hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors">
                            <span className="min-w-0">
                              <span className="block truncate text-sm font-medium text-gray-900 dark:text-gray-100">{group.productName}</span>
                              <span className="block text-xs text-gray-400 dark:text-gray-500">{group.variants.length} {t('pos.scan.variants')} · {formatQty(stock)} {group.variants[0] && group.variants[0].unit !== 'dona' ? unitText(group.variants[0].unit) : t('pos.unitsSuffix')}</span>
                            </span>
                            <span className="shrink-0 text-sm tabular-nums text-gray-700 dark:text-gray-300">{formatPrice(minPrice)}{new Set(prices).size > 1 ? ' ' + t('pos.card.from') : ''}</span>
                          </button>
                        )
                      })}
                    </div>
                  )}
                </div>
                <button
                  onClick={() => { setManualBarcodeValue(''); setManualBarcodeOpen(true) }}
                  className="flex h-11 shrink-0 items-center gap-1.5 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3.5 text-sm font-medium text-gray-600 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors"
                >
                  <ScanBarcode className="h-4 w-4" />
                  {t('pos.barcode.button')}
                </button>
              </div>
            </div>

            <div className="flex-1 overflow-auto">
              {cart.length === 0 ? (
                <div className="flex h-full flex-col items-center justify-center gap-2 py-20 text-center">
                  <ScanBarcode className="h-10 w-10 text-gray-300 dark:text-gray-600" />
                  <p className="text-sm text-gray-400 dark:text-gray-500">{loading ? t('common.loading') : t('pos.scan.empty')}</p>
                </div>
              ) : (
                <table className="w-full min-w-[640px]">
                  <thead className="sticky top-0 z-10 bg-gray-50 dark:bg-gray-950">
                    <tr className="border-b border-gray-200 dark:border-gray-700 text-left text-xs font-medium text-gray-500 dark:text-gray-400">
                      <th className="w-10 px-4 py-2.5">#</th>
                      <th className="px-2 py-2.5">{t('pos.scan.product')}</th>
                      <th className="px-2 py-2.5">{t('pos.scan.barcode')}</th>
                      <th className="px-2 py-2.5 text-center">{t('pos.scan.qty')}</th>
                      <th className="px-2 py-2.5 text-right">{t('pos.scan.price')}</th>
                      <th className="px-2 py-2.5 text-right">{t('pos.scan.sum')}</th>
                      <th className="w-20 px-4 py-2.5" />
                    </tr>
                  </thead>
                  <tbody>
                    {cart.map((line, i) => {
                      const view = lineView(line)
                      const listUnit = view?.listUnit ?? line.unitPrice
                      const promoUnitPrice = view?.unit ?? listUnit
                      const finalLineTotal = line.isGift ? 0 : (view?.lineTotal ?? lineTotalOf(promoUnitPrice, line.quantity))
                      const hasLineDiscount = !line.isGift && (view?.discount ?? 0) > 0
                      const variant = isPerMl(line.size) ? line.quantity + ' ml' : [line.color, line.size].filter(Boolean).join(' / ')
                      const look = productLook.get(line.productId)
                      return (
                        <tr key={line.key} className="border-b border-gray-100 dark:border-gray-800 bg-white dark:bg-gray-900">
                          <td className="px-4 py-3 text-sm text-gray-400 dark:text-gray-500 tabular-nums">{i + 1}</td>
                          <td className="px-2 py-3">
                            <div className="flex items-center gap-3">
                              <div className="flex h-10 w-10 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-gray-100 dark:border-gray-800 bg-gray-50 dark:bg-gray-800">
                                {look?.imageUrl ? (
                                  // eslint-disable-next-line @next/next/no-img-element
                                  <img src={look.imageUrl} alt={line.productName} className="h-full w-full object-contain" />
                                ) : (
                                  <span className="text-sm font-semibold text-gray-400 dark:text-gray-500">{line.productName.slice(0, 1).toUpperCase()}</span>
                                )}
                              </div>
                              <div className="min-w-0">
                                <p className="text-sm font-medium text-gray-900 dark:text-gray-100">
                                  {look?.country && <Flag code={look.country} className="mr-1.5 -mt-0.5 h-3 w-[18px] align-middle" />}
                                  {line.productName}
                                  {line.companionOf && <span className="ml-1.5 rounded-full border border-gray-200 dark:border-gray-700 px-1.5 py-0.5 text-[10px] font-medium text-gray-600 dark:text-gray-400">{t('pos.bottleBadge')}</span>}
                                  {line.isGift && <span className="ml-1.5 rounded-full bg-green-100 dark:bg-green-950/40 px-1.5 py-0.5 text-[10px] font-medium text-green-700 dark:text-green-400">{t('pos.gift.badge')}</span>}
                                </p>
                                <p className="text-xs text-blue-600 dark:text-blue-400">{variant}</p>
                                {isLineShort(line) && <p className="text-xs text-red-500">{t('pos.noSizesAvailable')}</p>}
                                {!line.isGift && view?.belowCost && <p className="text-[11px] text-amber-600 dark:text-amber-400">{t('pos.pricing.belowCost')}</p>}
                              </div>
                            </div>
                          </td>
                          <td className="px-2 py-3 font-mono text-[13px] text-gray-600 dark:text-gray-400">{line.barcode || '—'}</td>
                          <td className="px-2 py-3">
                            {line.companionOf ? (
                              <p className="text-center text-sm tabular-nums text-gray-900 dark:text-gray-100">{formatQty(line.quantity)}</p>
                            ) : (
                              <div className="flex items-center justify-center gap-1">
                                <button onClick={() => decrementLine(line.key)} className="flex h-7 w-7 items-center justify-center rounded-md border border-gray-200 dark:border-gray-700 text-gray-500 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors">
                                  <Minus className="h-3 w-3" />
                                </button>
                                {isPerMl(line.size) ? (
                                  <NumberInput min={1} max={line.maxStock} value={line.quantity}
                                    onChange={e => setLineQty(line.key, Number(e.target.value))}
                                    aria-label="ml"
                                    className="h-7 w-14 rounded-md border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-1 text-center text-sm text-gray-900 dark:text-gray-100 tabular-nums outline-none focus:border-gray-400 dark:focus:border-gray-500" />
                                ) : (
                                  <QtyInput max={line.maxStock} step={lineStep(line)} min={lineMin(line)}
                                    title={unitText(line.unit)} value={line.quantity}
                                    onValue={v => setLineQty(line.key, v)}
                                    aria-label={t('sales.manual.qty')}
                                    className="h-7 w-14 rounded-md border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-1 text-center text-sm text-gray-900 dark:text-gray-100 tabular-nums outline-none focus:border-gray-400 dark:focus:border-gray-500" />
                                )}
                                <button onClick={() => incrementLine(line.key)} className="flex h-7 w-7 items-center justify-center rounded-md border border-gray-200 dark:border-gray-700 text-gray-500 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors">
                                  <Plus className="h-3 w-3" />
                                </button>
                              </div>
                            )}
                            {!line.companionOf && linePackText(line) && (
                              <p className="mt-0.5 text-center text-[11px] text-gray-400 dark:text-gray-500 tabular-nums">{linePackText(line)}</p>
                            )}
                            {!line.companionOf && <div className="flex justify-center">{roundUpBtn(line)}</div>}
                          </td>
                          <td className="px-2 py-3 text-right text-sm tabular-nums">
                            {line.isGift ? (
                              <>
                                <span className="block text-[11px] text-gray-400 line-through dark:text-gray-600">{formatPrice(listUnit)}</span>
                                <span className="text-gray-900 dark:text-gray-100">{formatPrice(0)}</span>
                              </>
                            ) : line.companionOf ? (
                              <span className="text-gray-900 dark:text-gray-100">{formatPrice(hasLineDiscount ? promoUnitPrice : listUnit)}</span>
                            ) : (
                              <>
                                {(hasLineDiscount || line.customPrice != null) && (
                                  <span className="block text-[11px] text-gray-400 line-through dark:text-gray-600">{formatPrice(listUnit)}</span>
                                )}
                                {priceEditor(line, listUnit, promoUnitPrice)}
                                {line.customPrice != null
                                  ? <span className="mt-0.5 block text-[10px] font-medium text-blue-600 dark:text-blue-400">{t('pos.lineBadge.manual')}{view && view.discount > 0 ? ` −${view.discount}%` : ''}</span>
                                  : hasLineDiscount && <span className="mt-0.5 block text-[10px] font-medium text-blue-600 dark:text-blue-400">{view?.source === 'vip' ? 'VIP' : t('pos.lineBadge.promo')} −{view?.discount}%</span>}
                              </>
                            )}
                          </td>
                          <td className="px-2 py-3 text-right text-sm font-semibold tabular-nums text-gray-900 dark:text-gray-100">{formatPrice(finalLineTotal)}</td>
                          <td className="px-4 py-3">
                            <div className="flex items-center justify-end gap-1">
                              {canGift && !line.companionOf && (
                                <button type="button" onClick={() => toggleGift(line.key)}
                                  aria-label={line.isGift ? t('pos.gift.unmark') : t('pos.gift.mark')}
                                  title={line.isGift ? t('pos.gift.unmark') : t('pos.gift.mark')}
                                  className={cn('flex h-7 w-7 items-center justify-center rounded-md transition-colors',
                                    line.isGift ? 'bg-indigo-600 text-white' : 'text-gray-400 dark:text-gray-500 hover:text-gray-600 dark:hover:text-gray-300')}>
                                  <Gift className="h-4 w-4" />
                                </button>
                              )}
                              <button onClick={() => removeLine(line.key)} aria-label={t('common.delete')} title={t('common.delete')} className="flex h-7 w-7 items-center justify-center rounded-md text-gray-400 dark:text-gray-500 hover:bg-red-50 dark:hover:bg-red-950/30 hover:text-red-500 transition-colors">
                                <X className="h-4 w-4" />
                              </button>
                            </div>
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              )}
            </div>
          </div>
          ) : (
          <div className="flex flex-1 flex-col bg-gray-50 dark:bg-gray-950 min-h-0">
            <div className="shrink-0 border-b border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-5 py-4 space-y-3">
              <div className="flex items-center gap-2">
                <div className="relative flex-1">
                  <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-gray-400 dark:text-gray-500 pointer-events-none" />
                  <input type="text" value={search} onChange={e => setSearch(e.target.value)} placeholder={t('pos.searchPlaceholder')}
                    onKeyDown={e => {
                      // A scanner typing into the focused search box ends with Enter: treat it as a scan.
                      if (e.key === 'Escape') { setSearch(''); return }
                      if (e.key !== 'Enter' || !search.trim()) return
                      e.preventDefault()
                      const v = search.trim()
                      if (itemByBarcode.has(v) || /^\d{6,}$/.test(v)) { dispatchBarcodeLookup(v); setSearch('') }
                      else if (filteredProducts.length === 1) { addGroup(filteredProducts[0]); setSearch('') }
                    }}
                    className="h-10 w-full rounded-lg bg-gray-100 dark:bg-gray-800 pl-10 pr-4 text-sm text-gray-900 dark:text-gray-100 placeholder:text-gray-400 dark:placeholder:text-gray-500 outline-none focus:bg-white dark:focus:bg-gray-900 border border-transparent focus:border-gray-400 dark:focus:border-gray-500 transition-colors" />
                </div>
                <button
                  onClick={() => { setManualBarcodeValue(''); setManualBarcodeOpen(true) }}
                  className="flex h-10 shrink-0 items-center gap-1.5 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3.5 text-sm font-medium text-gray-600 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors"
                >
                  <ScanBarcode className="h-4 w-4" />
                  {t('pos.barcode.button')}
                </button>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {['Barchasi', ...posCategories].map(cat => (
                  <button key={cat} onClick={() => setCategory(cat)} className={pillCls(category === cat)}>{cat === 'Barchasi' ? t('common.all') : cat}</button>
                ))}
              </div>
            </div>

            <div className="flex-1 overflow-y-auto p-5">
              {loading ? (
                <div className="flex flex-col items-center justify-center gap-2 py-20 text-center">
                  <Loader2 className="h-6 w-6 animate-spin text-gray-300 dark:text-gray-600" />
                  <p className="text-sm text-gray-400 dark:text-gray-500">{t('common.loading')}</p>
                </div>
              ) : filteredProducts.length === 0 ? (
                <div className="flex flex-col items-center justify-center gap-2 py-20 text-center">
                  <Tag className="h-8 w-8 text-gray-300 dark:text-gray-600" />
                  <p className="text-sm text-gray-400 dark:text-gray-500">{t('pos.emptyProducts')}</p>
                </div>
              ) : (
                <div className="grid grid-cols-2 sm:grid-cols-3 2xl:grid-cols-4 gap-3">
                  {filteredProducts.map(group => {
                    const ids = new Set(group.variants.map(v => v.id))
                    const lines = cart.filter(l => !l.companionOf && !l.isGift && ids.has(l.productSizeId))
                    const qty = lines.reduce((sum, l) => sum + l.quantity, 0)
                    const promo = group.variants.reduce((best, v) => Math.max(best, bestPromotion(promoRules, v.id, v.category, today)?.discountPercent ?? 0), 0)
                    const prices = group.variants.map(v => v.price).filter(p => p > 0)
                    const minPrice = prices.length ? Math.min(...prices) : 0
                    const several = new Set(prices).size > 1
                    const shown = promo > 0 ? minPrice * (1 - promo / 100) : minPrice
                    const single = group.variants.length === 1 ? group.variants[0] : null
                    return (
                      <ProductGroupCardView
                        key={group.productId}
                        group={group}
                        qty={qty}
                        promoPercent={promo}
                        priceText={`${formatPrice(shown)}${several ? ` ${t('pos.card.from')}` : ''}`}
                        oldPriceText={promo > 0 && minPrice > 0 ? formatPrice(minPrice) : null}
                        onOpen={() => (single && !isPerMl(single.size) ? addToCart(single) : setMatrixProduct(group))}
                        onAdd={() => (single && !isPerMl(single.size) ? addToCart(single) : setMatrixProduct(group))}
                        onRemove={() => {
                          const last = lines[lines.length - 1]
                          if (last) decrementLine(last.key)
                        }}
                      />
                    )
                  })}
                </div>
              )}
            </div>
          </div>

          )}
        </div>
        </div>

          {/* RIGHT — total, customer, discount, pay (scan mode: narrow card) */}
          <div className={cn('flex min-h-0 shrink-0 flex-col overflow-hidden rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900', scanMode ? 'lg:w-[340px] xl:w-[380px]' : 'lg:w-[35%]')}>
            <div className="shrink-0 p-3">
              <div className="rounded-xl bg-gray-100 dark:bg-gray-800 px-4 py-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-sm font-medium text-gray-500 dark:text-gray-400">{t('pos.scan.total')}</span>
                  <span className="rounded-md bg-white dark:bg-gray-900 px-2 py-0.5 text-[11px] font-medium text-gray-500 dark:text-gray-400 tabular-nums">{countText(cart)}</span>
                </div>
                <p className="mt-1 text-3xl font-bold text-gray-900 dark:text-gray-100 tabular-nums">{formatPrice(total)}</p>
                {cart.length > 0 && (
                  <div className="mt-2 space-y-0.5 border-t border-gray-200 dark:border-gray-700 pt-2 text-xs">
                    <div className="flex justify-between text-gray-500 dark:text-gray-400">
                      <span>{t('pos.scan.subtotal')}</span>
                      <span className="tabular-nums">{formatPrice(totalBeforeDiscount + percentDiscountAmount)}</span>
                    </div>
                    {percentDiscountAmount > 0.004 && (
                      <div className="flex justify-between text-gray-500 dark:text-gray-400">
                        <span>{t('pos.promotionDiscount')}</span>
                        <span className="tabular-nums">−{formatPrice(percentDiscountAmount)}</span>
                      </div>
                    )}
                    {manualDiscount > 0 && !discountTooBig && (
                      <div className="flex justify-between text-gray-500 dark:text-gray-400">
                        <span>{t('pos.scan.discount')}{activeTab.discountMode === 'pct' ? ` · ${Number(rawManualDiscount) || 0}%` : ''}</span>
                        <span className="tabular-nums">−{formatPrice(manualDiscount)}</span>
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>

            <div className="flex-1 overflow-y-auto px-4 pb-4 space-y-5">
              {/* Customer: header with quick add, then the picker */}
              <div>
                <div className="mb-2 flex items-center justify-between gap-2">
                  <span className="flex items-center gap-1.5 text-sm font-medium text-gray-700 dark:text-gray-300">
                    <User className="h-4 w-4" />
                    {t('pos.scan.customer')}
                  </span>
                  <button type="button" onClick={() => setAddCustomerOpen(true)}
                    className="flex items-center gap-1 rounded-md border border-gray-200 dark:border-gray-700 px-2 py-1 text-[12px] font-medium text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors">
                    <UserPlus className="h-3.5 w-3.5" />
                    {t('pos.scan.create')}
                  </button>
                </div>
              <div>
                {customer ? (
                  <div className="rounded-lg border border-gray-200 dark:border-gray-700 px-3 py-2">
                    <div className="flex items-center justify-between gap-2">
                      <div className="min-w-0">
                        <p className="text-[13px] font-medium text-gray-900 dark:text-gray-100 truncate">{customer.fullName}</p>
                        <p className="text-[11px] text-gray-400 dark:text-gray-500">{formatPhone(customer.phone)}</p>
                        {customerPriceList && (
                          <span className="mt-1 inline-block rounded-full border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-800 px-2 py-0.5 text-[10.5px] font-medium text-gray-700 dark:text-gray-300">
                            {t('pos.priceList')}: {customerPriceList.name}
                          </span>
                        )}
                        <button
                          onClick={() => setPastPurchasesOpen(true)}
                          className="mt-1.5 flex items-center gap-1 text-[11.5px] font-medium text-gray-600 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100 transition-colors"
                        >
                          <History className="h-3.5 w-3.5" />
                          {t('pos.pastPurchases.button')}
                          <span className="tabular-nums text-gray-400 dark:text-gray-500">({new Set(pastPurchases.map(p => p.productSizeId ? `${p.productId}|${p.size}|${p.color}` : p.productId)).size})</span>
                        </button>
                      </div>
                      <button onClick={() => updateActiveTab(tab => ({ ...tab, customerId: '' }))} className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-gray-400 dark:text-gray-500 hover:bg-gray-100 dark:hover:bg-gray-800 hover:text-gray-600 dark:hover:text-gray-300 transition-colors">
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                ) : (
                  <SearchSelect
                    options={customers.map(c => ({ value: c.id, label: c.fullName, sublabel: formatPhone(c.phone) }))}
                    value={customerId}
                    onChange={value => {
                      updateActiveTab(tab => ({ ...tab, customerId: value }))
                      // The picker unmounts on select: hand the focus back to the scanner.
                      requestAnimationFrame(() => barcodeInputRef.current?.focus())
                    }}
                    placeholder={t('pos.selectCustomerPlaceholder')}
                  />
                )}
              </div>
              </div>

              {/* Cart items (scan mode: they are the table on the left) */}
              {scanMode ? null : cart.length === 0 ? (
                <div className="flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-gray-200 dark:border-gray-700 py-10 text-center">
                  <p className="text-[13px] text-gray-400 dark:text-gray-500">{t('pos.emptyCart')}</p>
                </div>
              ) : (
                <div>
                  {cart.map((line, i) => {
                    // Same numbers sell_cart will charge (components/pos/pricing.ts).
                    const view = lineView(line)
                    const listUnit = view?.listUnit ?? line.unitPrice
                    const promoUnitPrice = view?.unit ?? listUnit
                    const finalLineTotal = line.isGift ? 0 : (view?.lineTotal ?? lineTotalOf(promoUnitPrice, line.quantity))
                    const hasLineDiscount = !line.isGift && (view?.discount ?? 0) > 0
                    const perUnit = isPerMl(line.size) ? '1 ml' : unitText(line.unit)
                    return (
                    <div key={line.key} className={cn('flex items-center justify-between gap-2 py-3', i > 0 && 'border-t border-gray-100 dark:border-gray-800')}>
                      <div className="min-w-0">
                        <p className="text-sm text-gray-900 dark:text-gray-100 truncate">
                          {productLook.get(line.productId)?.country && <Flag code={productLook.get(line.productId)!.country} className="mr-1.5 -mt-0.5 h-3 w-[18px] align-middle" />}
                          {line.productName}
                          {line.companionOf && (
                            <span className="ml-1.5 rounded-full border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-800 px-1.5 py-0.5 text-[10px] font-medium text-gray-600 dark:text-gray-400 whitespace-nowrap">
                              {t('pos.bottleBadge')}
                            </span>
                          )}
                          {line.isGift && (
                            <span className="ml-1.5 rounded-full bg-green-100 dark:bg-green-950/40 px-1.5 py-0.5 text-[10px] font-medium text-green-700 dark:text-green-400 whitespace-nowrap">
                              {t('pos.gift.badge')}
                            </span>
                          )}
                        </p>
                        {(() => { const v = isPerMl(line.size) ? `${line.quantity} ml` : [line.color, line.size === '-' ? '' : line.size].filter(Boolean).join(' / '); return v ? <p className="truncate text-xs text-blue-600 dark:text-blue-400">{v}</p> : null })()}
                        {isLineShort(line) && (
                          <p className="text-xs text-red-500 mt-0.5">{t('pos.noSizesAvailable')}</p>
                        )}
                        {!line.isGift && view?.belowCost && (
                          <p className="mt-0.5 inline-block rounded-full bg-amber-100 dark:bg-amber-950/40 px-2 py-0.5 text-[10.5px] font-medium text-amber-700 dark:text-amber-400">
                            {t('pos.pricing.belowCost')}
                          </p>
                        )}
                        <p className="text-xs text-gray-400 dark:text-gray-500 mt-0.5 tabular-nums">
                          {line.isGift ? (
                            <>
                              <span className="line-through text-gray-300 dark:text-gray-600 mr-1">{formatPrice(listUnit)}</span>
                              {formatPrice(0)}
                            </>
                          ) : hasLineDiscount ? (
                            <>
                              <span className="line-through text-gray-300 dark:text-gray-600 mr-1">{formatPrice(listUnit)}</span>
                              {formatPrice(promoUnitPrice)}
                            </>
                          ) : (
                            formatPrice(listUnit)
                          )}
                          {` / ${perUnit}`}
                          {!line.companionOf && linePackText(line) && (
                            <span className="ml-1 text-gray-500 dark:text-gray-400">· {linePackText(line)}</span>
                          )}
                          {customer && !line.companionOf && (() => {
                            const last = lastPurchaseFor(line)
                            if (!last) return null
                            const { purchase, sameVariant } = last
                            const hint = [t('pos.lastPurchase.label'), purchase.date && formatDate(purchase.date), !sameVariant && t('pos.lastPurchase.otherSize')].filter(Boolean).join(' · ')
                            return (
                              <span title={hint} className="ml-1 font-medium text-red-600 dark:text-red-400">← {formatPrice(purchase.price)}</span>
                            )
                          })()}
                        </p>
                        {!line.companionOf && roundUpBtn(line)}
                        {!line.isGift && !line.companionOf && <div className="mt-1 flex justify-start">{priceEditor(line, listUnit, promoUnitPrice)}</div>}
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        {line.companionOf ? (
                          <span className="w-[4.25rem] text-center text-sm text-gray-900 dark:text-gray-100 tabular-nums">{formatQty(line.quantity)}</span>
                        ) : (
                        <div className="flex items-center gap-1">
                          <button onClick={() => decrementLine(line.key)} className="flex h-6 w-6 items-center justify-center rounded-md border border-gray-200 dark:border-gray-700 text-gray-500 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors">
                            <Minus className="h-3 w-3" />
                          </button>
                          {isPerMl(line.size) ? (
                            <NumberInput min={1} max={line.maxStock}
                              value={line.quantity}
                              onChange={e => setLineQty(line.key, Number(e.target.value))}
                              aria-label="ml"
                              className="h-6 w-12 rounded-md border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-1 text-center text-sm text-gray-900 dark:text-gray-100 tabular-nums outline-none focus:border-gray-400 dark:focus:border-gray-500"
                            />
                          ) : (
                          <QtyInput max={line.maxStock} step={lineStep(line)} min={lineMin(line)}
                              title={unitText(line.unit)}
                              value={line.quantity}
                              onValue={v => setLineQty(line.key, v)}
                              aria-label={t('sales.manual.qty')}
                              className="h-6 w-14 rounded-md border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-1 text-center text-sm text-gray-900 dark:text-gray-100 tabular-nums outline-none focus:border-gray-400 dark:focus:border-gray-500"
                            />
                          )}
                          {!isPerMl(line.size) && line.unit !== 'dona' && (
                            <span className="text-[11px] text-gray-400 dark:text-gray-500" title={linePackText(line) || undefined}>{unitText(line.unit)}</span>
                          )}
                          <button onClick={() => incrementLine(line.key)} className="flex h-6 w-6 items-center justify-center rounded-md border border-gray-200 dark:border-gray-700 text-gray-500 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors">
                            <Plus className="h-3 w-3" />
                          </button>
                        </div>
                        )}
                        {hasLineDiscount ? (
                          <div className="flex flex-col items-end gap-1 min-w-20">
                            <span className="text-[11px] line-through text-gray-300 dark:text-gray-600 tabular-nums">{formatPrice(listUnit * line.quantity)}</span>
                            <span className="text-sm text-gray-900 dark:text-gray-100 tabular-nums">{formatPrice(finalLineTotal)}</span>
                            <div className="flex flex-wrap justify-end gap-1">
                              <span title={view?.promoName ?? undefined} className="rounded-full border border-blue-100 dark:border-blue-900 bg-blue-50 dark:bg-blue-950/30 px-1.5 py-0.5 text-[10px] font-medium text-blue-700 dark:text-blue-400 whitespace-nowrap">
                                {view?.source === 'vip' ? 'VIP' : t('pos.lineBadge.promo')} −{view?.discount}%
                              </span>
                            </div>
                          </div>
                        ) : line.isGift ? (
                          <div className="flex flex-col items-end min-w-20">
                            <span className="text-[11px] line-through text-gray-300 dark:text-gray-600 tabular-nums">{formatPrice(listUnit * line.quantity)}</span>
                            <span className="text-sm text-gray-900 dark:text-gray-100 tabular-nums">{formatPrice(0)}</span>
                          </div>
                        ) : (
                          <span className="w-20 text-right text-sm text-gray-900 dark:text-gray-100 tabular-nums">{formatPrice(finalLineTotal)}</span>
                        )}
                        {canGift && !line.companionOf && (
                          <button
                            type="button"
                            onClick={() => toggleGift(line.key)}
                            aria-label={line.isGift ? t('pos.gift.unmark') : t('pos.gift.mark')}
                            title={line.isGift ? t('pos.gift.unmark') : t('pos.gift.mark')}
                            className={cn(
                              'flex h-6 w-6 items-center justify-center rounded-md transition-colors',
                              line.isGift
                                ? 'bg-indigo-600 dark:bg-indigo-500 shadow-sm border border-indigo-600 dark:border-indigo-500 text-white'
                                : 'text-gray-400 dark:text-gray-500 hover:text-gray-600 dark:hover:text-gray-300',
                            )}
                          >
                            <Gift className="h-4 w-4" />
                          </button>
                        )}
                        <button onClick={() => removeLine(line.key)} aria-label={line.companionOf ? t('pos.removeBottle') : undefined} title={line.companionOf ? t('pos.removeBottle') : undefined} className="text-gray-400 dark:text-gray-500 hover:text-gray-600 dark:hover:text-gray-300 transition-colors">
                          <X className="h-4 w-4" />
                        </button>
                      </div>
                    </div>
                    )
                  })}
                </div>
              )}

              {/* Running promotions (view only) — sell_cart applies the best
                  one per line automatically; nothing to pick. */}
              {!scanMode && cart.length > 0 && !customerPriceList && (
                <div className="space-y-2">
                  <button
                    type="button"
                    onClick={openPromotionModal}
                    className="flex h-9 w-full items-center justify-center rounded-lg border border-blue-600 text-sm font-medium text-blue-600 hover:bg-blue-50 dark:hover:bg-blue-950/30 transition-colors"
                  >
                    {t('pos.pricing.activePromotions')}
                  </button>
                  {vipPercent > 0 && (
                    <p className="text-[11.5px] text-gray-500 dark:text-gray-400">VIP −{vipPercent}% · {t('pos.pricing.autoNote')}</p>
                  )}
                </div>
              )}
              {/* Cheque discount: UZS or % */}
              <div>
                <p className="mb-2 flex items-center gap-1.5 text-sm font-medium text-gray-700 dark:text-gray-300">
                  <Percent className="h-4 w-4" />
                  {t('pos.scan.discount')}
                </p>
                <div className="flex items-center gap-2">
                  <div className="flex shrink-0 rounded-lg border border-gray-200 dark:border-gray-700 p-0.5">
                    {(['pct', 'sum'] as const).map(m => (
                      <button key={m} type="button"
                        onClick={() => updateActiveTab(tab => ({ ...tab, discountMode: m, manualDiscount: '' }))}
                        className={cn('h-8 rounded-md px-2.5 text-[12px] font-medium transition-colors',
                          (activeTab.discountMode ?? 'sum') === m ? 'bg-gray-900 text-white dark:bg-gray-100 dark:text-gray-900' : 'text-gray-500 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-800')}>
                        {m === 'pct' ? '%' : usdFirm ? '$' : 'UZS'}
                      </button>
                    ))}
                  </div>
                  <NumberInput min={0} max={activeTab.discountMode === 'pct' ? 100 : undefined} inputMode="numeric"
                    value={rawManualDiscount}
                    onChange={e => updateActiveTab(tab => ({ ...tab, manualDiscount: e.target.value }))}
                    placeholder="0"
                    aria-label={t('pos.manualDiscount.label')}
                    className={cn(
                      'h-9 min-w-0 flex-1 rounded-lg border bg-white dark:bg-gray-900 px-3 text-right text-sm text-gray-900 dark:text-gray-100 tabular-nums outline-none transition-colors',
                      discountTooBig ? 'border-red-400 dark:border-red-500' : 'border-gray-200 dark:border-gray-700 focus:border-gray-400 dark:focus:border-gray-500',
                    )}
                  />
                </div>
                {discountTooBig && <p className="mt-1 text-xs text-red-500">{t('pos.manualDiscount.tooBig')}</p>}
              </div>

              {/* Note saved on the sale */}
              <div>
                <p className="mb-2 flex items-center gap-1.5 text-sm font-medium text-gray-700 dark:text-gray-300">
                  <StickyNote className="h-4 w-4" />
                  {t('pos.scan.note')}
                </p>
                <textarea value={activeTab.note ?? ''} rows={2} maxLength={500}
                  onChange={e => updateActiveTab(tab => ({ ...tab, note: e.target.value }))}
                  placeholder={t('pos.scan.notePlaceholder')}
                  className="w-full resize-none rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 py-2 text-sm text-gray-900 dark:text-gray-100 placeholder:text-gray-400 dark:placeholder:text-gray-500 outline-none focus:border-gray-400 dark:focus:border-gray-500 transition-colors" />
              </div>
            </div>

            {/* Pay */}
            {(
              <div className="shrink-0 border-t border-gray-100 dark:border-gray-800 px-4 py-3 space-y-2">
                <div className="space-y-1 empty:hidden">
                  {belowCostCount > 0 && (
                    <p className="rounded-lg bg-amber-50 dark:bg-amber-950/30 px-2 py-1 text-xs text-amber-700 dark:text-amber-400">
                      {t('pos.pricing.belowCostSummary')}: {belowCostCount}
                    </p>
                  )}
                  {giftAmount > 0 && (
                    <div className="flex items-center justify-between text-sm">
                      <span className="text-gray-500 dark:text-gray-400">
                        {t('pos.gift.total')}
                        {giftSettings && giftSettings.maxPercent > 0 && (
                          <span className="ml-1 text-[11px] text-gray-400 dark:text-gray-500">({t('pos.gift.limit')}: {formatPrice(giftLimit)})</span>
                        )}
                      </span>
                      <span className="text-gray-900 dark:text-gray-100 tabular-nums">{formatPrice(giftAmount)}</span>
                    </div>
                  )}
                  {giftError && <p className="text-xs text-red-500">{giftError}</p>}
                </div>

                <div className="flex items-center gap-2">
                  <button type="button" onClick={resetSale} disabled={cart.length === 0} aria-label={t('pos.clear')} title={t('pos.clear')}
                    className="flex w-12 shrink-0 self-stretch items-center justify-center rounded-xl border border-red-200 dark:border-red-900/60 text-red-500 hover:bg-red-50 dark:hover:bg-red-950/30 disabled:opacity-40 disabled:hover:bg-transparent transition-colors">
                    <Trash2 className="h-5 w-5" />
                  </button>
                  <button onClick={openPayment} disabled={!canOpenPayment}
                    className={cn('flex flex-1 flex-col items-center justify-center rounded-xl px-4 py-2 transition-colors',
                      canOpenPayment ? 'bg-blue-600 text-white hover:bg-blue-700' : 'bg-gray-200 dark:bg-gray-800 text-gray-400 dark:text-gray-600 cursor-not-allowed')}>
                    <span className="text-xs font-medium opacity-80">{t('pos.scan.pay')}</span>
                    <span className="text-xl font-bold tabular-nums">{formatPrice(total)}</span>
                  </button>
                </div>
              </div>
            )}
          </div>
      </div>

      {/* Payment: opened by "Sotish" — pick the method, then confirm */}
      <Dialog open={payOpen} onOpenChange={o => { if (!selling) setPayOpen(o) }}>
        <DialogContent className="max-h-[92vh] overflow-y-auto sm:max-w-md">
          <DialogHeader><DialogTitle>{t('pos.scan.payTitle')}</DialogTitle></DialogHeader>
          <div className="min-w-0 space-y-4">
            <SellerSelect value={activeTab.sellerId ?? ''} onChange={id => updateActiveTab(tab => ({ ...tab, sellerId: id || undefined }))} />
            <SupplierLines suppliers={saleSuppliers} value={lineSuppliers} onChange={setLineSuppliers}
              lines={[...new Map(cart.filter(l => !l.isGift).map(l => [l.productSizeId, { key: l.productSizeId, label: [l.productName, l.color, l.size === '-' ? '' : l.size].filter(Boolean).join(' · ') }])).values()]} />
            <div className="rounded-xl bg-gray-50 dark:bg-gray-800/60 px-4 py-3">
              <p className="text-xs text-gray-500 dark:text-gray-400">{t('pos.scan.total')}</p>
              <p className="text-3xl font-bold text-gray-900 dark:text-gray-100 tabular-nums">{formatPrice(total)}</p>
              {customer && <p className="mt-0.5 text-xs text-gray-500 dark:text-gray-400">{customer.fullName}</p>}
            </div>
            <div className={cn('grid gap-2', scanMode ? 'grid-cols-2' : 'grid-cols-3')}>
              {(scanMode ? ['Naqd', 'Karta', NASIYA, MIXED] : [...PAYMENT_METHODS, NASIYA, MIXED]).map(method => (
                <button key={method} onClick={() => updateActiveTab(tab => ({ ...tab, paymentMethod: method }))}
                  className={cn('h-9 rounded-lg border text-[12px] font-medium transition-colors',
                    paymentMethod === method ? 'border-blue-600 bg-blue-600 text-white' : 'border-gray-200 dark:border-gray-700 text-gray-600 dark:text-gray-300 hover:border-gray-300 dark:hover:border-gray-600')}>
                  {method === NASIYA ? t('pos.split.debt') : method === MIXED ? t('pos.split.mixed') : scanMode && method === 'Karta' ? 'P2P' : method}
                </button>
              ))}
            </div>

            {paymentMethod === MIXED && (
              <div className="space-y-1.5">
                {SPLIT_KEYS.filter(k => !scanMode || k === 'cash' || k === 'card' || k === 'debt').map(k => (
                  <div key={k} className="flex items-center justify-between gap-2">
                    <span className="text-sm text-gray-500 dark:text-gray-400">{scanMode && k === 'card' ? 'P2P' : t(SPLIT_LABEL[k])}</span>
                    <div className="flex items-center gap-1">
                      {splitRemainder > 0 && (
                        <button type="button" onClick={() => setSplit(k, String(Math.round((splitNum(k) + splitRemainder) * 100) / 100))}
                          title={t('pos.split.fill')}
                          className="h-8 rounded-lg px-2 text-[11px] text-gray-500 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-800 hover:text-gray-900 dark:hover:text-gray-100 transition-colors">
                          +{formatPrice(splitRemainder)}
                        </button>
                      )}
                      <NumberInput min={0} value={splitParts[k]}
                        onChange={e => setSplit(k, e.target.value)}
                        placeholder="0"
                        aria-label={t(SPLIT_LABEL[k])}
                        className="h-8 w-32 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-2 text-right text-sm text-gray-900 dark:text-gray-100 tabular-nums outline-none focus:border-gray-400 dark:focus:border-gray-500 transition-colors" />
                    </div>
                  </div>
                ))}
                <SomConverter due={splitRemainder > 0 ? splitRemainder : undefined}
                  actions={SPLIT_KEYS.filter(k => k === 'cash' || k === 'card').map(k => ({
                    label: scanMode && k === 'card' ? 'P2P' : t(SPLIT_LABEL[k]),
                    onApply: (usd: number) => setSplit(k, String(Math.round((splitNum(k) + usd) * 100) / 100)),
                  }))} />
                <div className="flex items-center justify-between text-sm">
                  <span className="text-gray-500 dark:text-gray-400">{t('pos.split.remainder')}</span>
                  <span className={cn('font-medium tabular-nums', Math.abs(splitRemainder) >= 0.01 ? 'text-red-600 dark:text-red-400' : 'text-gray-900 dark:text-gray-100')}>
                    {splitRemainder < 0 ? `−${formatPrice(-splitRemainder)}` : formatPrice(splitRemainder)}
                  </span>
                </div>
              </div>
            )}
            {/* Nasiya needs a customer: search list right in the dialog (no dropdown) */}
            {debtAmount > 0 && (
              customer ? (
                <div className="flex items-center justify-between gap-2 rounded-lg border border-gray-200 dark:border-gray-700 px-3 py-2">
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium text-gray-900 dark:text-gray-100">{customer.fullName}</p>
                    <p className="text-[12px] text-gray-400 dark:text-gray-500">{formatPhone(customer.phone)}</p>
                  </div>
                  <button type="button" onClick={() => { updateActiveTab(tab => ({ ...tab, customerId: '' })); setPayCustomerQuery('') }}
                    className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-gray-400 dark:text-gray-500 hover:bg-gray-100 dark:hover:bg-gray-800 hover:text-gray-700 dark:hover:text-gray-200 transition-colors">
                    <X className="h-4 w-4" />
                  </button>
                </div>
              ) : (
                <div className="space-y-1.5">
                  <div className="flex items-center gap-2">
                    <div className="relative flex-1">
                      <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-400" />
                      <input autoFocus value={payCustomerQuery} onChange={e => setPayCustomerQuery(e.target.value)}
                        placeholder={t('pos.split.needCustomer')}
                        className="h-9 w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 pl-8 pr-3 text-sm text-gray-900 dark:text-gray-100 placeholder:text-gray-400 dark:placeholder:text-gray-500 outline-none focus:border-gray-400 dark:focus:border-gray-500 transition-colors" />
                    </div>
                    <button type="button" onClick={() => setAddCustomerOpen(true)} title={t('pos.scan.create')}
                      className="flex h-9 shrink-0 items-center gap-1 rounded-lg border border-gray-200 dark:border-gray-700 px-2.5 text-[12px] font-medium text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors">
                      <UserPlus className="h-3.5 w-3.5" />
                      {t('pos.scan.create')}
                    </button>
                  </div>
                  {(() => {
                    const q = payCustomerQuery.trim().toLowerCase()
                    const qd = q.replace(/\D/g, '')
                    const list = customers.filter(c => !q || c.fullName.toLowerCase().includes(q) || (qd.length > 0 && c.phone.replace(/\D/g, '').includes(qd))).slice(0, 50)
                    return (
                      <div className="max-h-44 overflow-y-auto rounded-lg border border-gray-100 dark:border-gray-800">
                        {list.length === 0 ? (
                          <p className="px-3 py-3 text-center text-[12.5px] text-gray-400 dark:text-gray-500">{t('common.notFound')}</p>
                        ) : list.map(c => (
                          <button key={c.id} type="button" onClick={() => updateActiveTab(tab => ({ ...tab, customerId: c.id }))}
                            className="flex w-full min-w-0 items-center justify-between gap-2 border-b border-gray-50 dark:border-gray-800/60 px-3 py-2 text-left last:border-0 hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors">
                            <span className="min-w-0 truncate text-sm text-gray-900 dark:text-gray-100">{c.fullName}</span>
                            <span className="shrink-0 text-[12px] text-gray-400 dark:text-gray-500 tabular-nums">{formatPhone(c.phone)}</span>
                          </button>
                        ))}
                      </div>
                    )
                  })()}
                </div>
              )
            )}
            {paymentError && paymentMethod !== '' && !(debtAmount > 0 && !customerId) && <p className="text-xs text-red-500">{paymentError}</p>}

            {paymentMethod === 'Naqd' && (
              <div className="space-y-2">
                <SomConverter due={total} actions={[{ onApply: usd => updateActiveTab(tab => ({ ...tab, amountReceived: String(usd) })) }]} />
                <div className="flex items-center justify-between gap-2">
                  <span className="text-sm text-gray-500 dark:text-gray-400">{t('pos.received')}</span>
                  <NumberInput min={0} value={amountReceived}
                    onChange={e => updateActiveTab(tab => ({ ...tab, amountReceived: e.target.value }))}
                    placeholder="0"
                    className="h-8 w-32 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-2 text-right text-sm text-gray-900 dark:text-gray-100 outline-none focus:border-gray-400 dark:focus:border-gray-500 transition-colors" />
                </div>
                <div className="flex items-center justify-between text-sm">
                  <span className="text-gray-500 dark:text-gray-400">{t('pos.change')}</span>
                  <span className="font-medium text-gray-900 dark:text-gray-100 tabular-nums">{formatPrice(change)}</span>
                </div>
              </div>
            )}
            <button onClick={handleSell} disabled={!canSell || selling}
              className={cn('flex w-full items-center justify-center rounded-xl px-4 py-3 text-lg font-semibold transition-colors',
                canSell && !selling ? 'bg-blue-600 text-white hover:bg-blue-700' : 'bg-gray-200 dark:bg-gray-800 text-gray-400 dark:text-gray-600 cursor-not-allowed')}>
              {selling ? <Loader2 className="h-4 w-4 animate-spin" /> : t('pos.scan.confirmSell')}
            </button>
          </div>
        </DialogContent>
      </Dialog>

      <AddCustomerDialog open={addCustomerOpen} onOpenChange={setAddCustomerOpen}
        onCreated={async id => {
          await fetchCustomers()
          if (id) updateActiveTab(tab => ({ ...tab, customerId: id }))
        }} />

      {/* Promotion selector modal */}
      <PastPurchasesDialog
        open={pastPurchasesOpen && !!customer}
        onOpenChange={setPastPurchasesOpen}
        customerName={customer?.fullName ?? ''}
        purchases={pastPurchases}
        canAdd={p => resolvePastPurchase(p) !== null}
        onAdd={addPastPurchase}
      />

      <Dialog open={promotionModalOpen} onOpenChange={setPromotionModalOpen}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>{t('pos.promotionModal.title')}</DialogTitle>
          </DialogHeader>
          <p className="text-[12px] text-gray-500 dark:text-gray-400">{t('pos.pricing.autoNote')}</p>
          <div className="mt-2 max-h-[60vh] space-y-1.5 overflow-y-auto">
            {promotionsLoading ? (
              <div className="flex items-center justify-center gap-2 py-8 text-sm text-gray-400 dark:text-gray-500">
                <Loader2 className="h-4 w-4 animate-spin" />
                {t('common.loading')}
              </div>
            ) : activePromotions.length === 0 ? (
              <p className="py-8 text-center text-sm text-gray-400 dark:text-gray-500">{t('pos.promotionModal.empty')}</p>
            ) : activePromotions.map(p => (
              <div
                key={p.id}
                className="flex w-full items-center justify-between gap-3 rounded-lg border border-gray-200 dark:border-gray-700 px-3 py-2.5 text-left"
              >
                <div className="min-w-0">
                  <p className="text-sm font-medium text-gray-900 dark:text-gray-100 truncate">{p.name}</p>
                  <p className="mt-0.5 text-[11px] text-gray-400 dark:text-gray-500">
                    {promotionScopeLabel(p)} · {promotionDateRange(p)}
                  </p>
                </div>
                <span className="shrink-0 text-sm font-semibold text-blue-600 dark:text-blue-400 tabular-nums">{p.discountPercent}%</span>
              </div>
            ))}
          </div>
        </DialogContent>
      </Dialog>

      {/* Variant matrix modal */}
      <VariantMatrixModal
        productName={matrixProduct?.productName ?? ''}
        variants={matrixProduct?.variants.map(v => ({ id: v.id, size: v.size, color: v.color, stock: v.stock, sellable: isSellableItem(v) })) ?? []}
        stockText={matrixProduct?.variants[0] ? (n: number) => {
          const v0 = matrixProduct.variants[0]
          const pk = linePack({ productId: v0.productId, size: v0.size, unit: v0.unit })
          const base = `${formatQty(n)}${v0.unit !== 'dona' ? ` ${unitText(v0.unit)}` : ''}`
          return pk && n > 0 ? `${base} · ${Math.floor(roundQty(n / pk.boxM2) + 1e-9)} ${t('settings.shop.tile.box')}` : base
        } : undefined}
        open={matrixProduct !== null}
        onOpenChange={open => { if (!open) setMatrixProduct(null) }}
        onSelect={variantId => {
          const item = posItems.find(p => p.id === variantId)
          if (item) addToCart(item)
        }}
      />

      {/* Per-ml perfume: how many ml to pour */}
      <Dialog open={mlPrompt !== null} onOpenChange={open => { if (!open) setMlPrompt(null) }}>
        <DialogContent className="sm:max-w-xs">
          <DialogHeader>
            <DialogTitle>{t('pos.perMl.title')}</DialogTitle>
          </DialogHeader>
          {mlPrompt && (
            <div className="space-y-3">
              <p className="text-sm text-gray-600 dark:text-gray-400">
                {mlPrompt.item.productName}{mlPrompt.item.color ? ` · ${mlPrompt.item.color}` : ''}
              </p>
              <div className="relative">
                <NumberInput
                  autoFocus min={1} max={mlPrompt.item.stock}
                  value={mlPrompt.value}
                  onChange={e => setMlPrompt(p => (p ? { ...p, value: e.target.value.replace(/\D/g, '') } : p))}
                  onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); confirmMlPrompt() } }}
                  placeholder="10"
                  className="h-11 w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 pr-12 text-lg text-gray-900 dark:text-gray-100 tabular-nums outline-none focus:border-gray-400 dark:focus:border-gray-500"
                />
                <span className="absolute right-3 top-1/2 -translate-y-1/2 text-sm text-gray-400 dark:text-gray-500">ml</span>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {[5, 10, 15, 20, 30, 50].map(ml => (
                  <button key={ml} type="button" onClick={() => setMlPrompt(p => (p ? { ...p, value: String(ml) } : p))} className={pillCls(mlPrompt.value === String(ml))}>
                    {ml} ml
                  </button>
                ))}
              </div>
              <div className="space-y-1 text-sm">
                <div className="flex justify-between text-gray-500 dark:text-gray-400">
                  <span>1 ml</span><span className="tabular-nums">{formatPrice(mlPrompt.item.price)}</span>
                </div>
                <div className="flex justify-between text-gray-500 dark:text-gray-400">
                  <span>{t('pos.perMl.inStock')}</span><span className="tabular-nums">{mlPrompt.item.stock} ml</span>
                </div>
                <div className="flex justify-between font-semibold text-gray-900 dark:text-gray-100">
                  <span>{t('pos.perMl.total')}</span>
                  <span className="tabular-nums">{formatPrice((Number(mlPrompt.value) || 0) * mlPrompt.item.price)}</span>
                </div>
              </div>
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setMlPrompt(null)}>{t('common.cancel')}</Button>
            <Button onClick={confirmMlPrompt} disabled={!mlPrompt || !(Number(mlPrompt.value) > 0)} className="bg-slate-900 hover:bg-slate-800 text-white">
              {t('pos.perMl.add')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Manual barcode entry (fallback for when a scanner isn't available) */}
      <Dialog open={manualBarcodeOpen} onOpenChange={setManualBarcodeOpen}>
        <DialogContent className="sm:max-w-xs">
          <DialogHeader>
            <DialogTitle>{t('pos.barcode.button')}</DialogTitle>
          </DialogHeader>
          <input
            ref={manualBarcodeInputRef}
            type="text"
            value={manualBarcodeValue}
            onChange={e => setManualBarcodeValue(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); performBarcodeLookup(manualBarcodeValue) } }}
            className="mt-2 h-10 w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 text-sm text-gray-900 dark:text-gray-100 outline-none focus:border-gray-400 dark:focus:border-gray-500 transition-colors"
          />
          <DialogFooter className="mt-4">
            <Button variant="outline" onClick={() => setManualBarcodeOpen(false)}>{t('common.cancel')}</Button>
            <Button onClick={() => performBarcodeLookup(manualBarcodeValue)}>{t('common.confirm')}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Receipt modal */}
      <ReceiptModal open={receiptOpen} onOpenChange={setReceiptOpen} data={receiptData} />

      {/* Open shift gate. Covers only the POS area (not a page-wide modal), so
          the sidebar and every other section stay usable without a shift. */}
      {shiftOn && !shiftLoading && !activeShift && (
        <div className="absolute inset-0 z-20 flex items-center justify-center rounded-xl bg-gray-50/80 dark:bg-gray-950/80 px-4 backdrop-blur-xs">
          <div role="group" aria-label={t('pos.shift.openTitle')} className="w-full max-w-sm space-y-4 rounded-xl border border-gray-100 dark:border-gray-800 bg-white dark:bg-gray-900 p-5 shadow-sm">
            <h2 className="text-base font-semibold text-gray-900 dark:text-gray-100">{t('pos.shift.openTitle')}</h2>
            {showBranchPicker && (
              <BranchSelect value={posBranchId ?? ''} onChange={pickPosBranch} options={activeBranches} allBranches={branches} />
            )}
            <Button onClick={startShift} disabled={startingShift || (showBranchPicker && !posBranchId)} className="w-full">
              {startingShift ? <Loader2 className="h-4 w-4 animate-spin" /> : t('pos.shift.startButton')}
            </Button>
          </div>
        </div>
      )}

      {/* Shift closing report modal */}
      <Dialog open={closeReportOpen} onOpenChange={setCloseReportOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <div className="flex items-center justify-between gap-3">
              <DialogTitle>{t('pos.shift.closeTitle')}</DialogTitle>
              <button onClick={() => window.print()} className="print:hidden flex items-center gap-1.5 rounded-lg border border-gray-200 dark:border-gray-700 px-3 py-1.5 text-[13px] font-medium text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors">
                <Printer className="h-3.5 w-3.5" />{t('pos.shift.print')}
              </button>
            </div>
          </DialogHeader>
          {activeShift && shiftSummary && (
            <div className="mt-2 space-y-2 text-sm">
              <div className="flex items-center justify-between">
                <span className="text-gray-500 dark:text-gray-400">{t('pos.shift.cashier')}</span>
                <span className="font-medium text-gray-900 dark:text-gray-100">{activeShift.cashier_name}</span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-gray-500 dark:text-gray-400">{t('pos.shift.date')}</span>
                <span className="text-gray-900 dark:text-gray-100">{formatDateTime(activeShift.started_at)}</span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-gray-500 dark:text-gray-400">{t('pos.shift.duration')}</span>
                <span className="text-gray-900 dark:text-gray-100 tabular-nums">{formatDuration(activeShift.started_at, new Date(now).toISOString())}</span>
              </div>
              <div className="h-px bg-gray-100 dark:bg-gray-800 my-1" />
              <div className="flex items-center justify-between">
                <span className="text-gray-500 dark:text-gray-400">{t('pos.shift.totalSales')}</span>
                <span className="text-gray-900 dark:text-gray-100 tabular-nums">{shiftSummary.totalSales}</span>
              </div>
              {!!shiftSummary.debtAmount && (
                <div className="flex items-center justify-between">
                  <span className="text-gray-500 dark:text-gray-400">{t('pos.shift.grossAmount')}</span>
                  <span className="text-gray-900 dark:text-gray-100 tabular-nums">{formatPrice(shiftSummary.totalAmount + (shiftSummary.debtAmount ?? 0))}</span>
                </div>
              )}
              <div className="flex items-center justify-between">
                <span className="font-medium text-gray-900 dark:text-gray-100">{t('pos.shift.totalAmount')}</span>
                <span className="font-bold text-gray-900 dark:text-gray-100 tabular-nums">{formatPrice(shiftSummary.totalAmount)}</span>
              </div>
              <div className="h-px bg-gray-100 dark:bg-gray-800 my-1" />
              {([['Naqd', shiftSummary.cashAmount], [scanMode ? 'Karta / P2P' : 'Karta', shiftSummary.cardAmount], ['Click', shiftSummary.clickAmount], ['Payme', shiftSummary.paymeAmount], [t('pos.split.debt'), shiftSummary.debtAmount ?? 0]] as [string, number][])
                // Naqd always; other methods only when used in this shift.
                .filter(([, amount], i) => i === 0 || amount !== 0).map(([label, amount]) => (
                <div key={label as string} className="flex items-center justify-between">
                  <span className="text-gray-500 dark:text-gray-400">{label}</span>
                  <span className="text-gray-900 dark:text-gray-100 tabular-nums">{formatPrice(amount as number)}</span>
                </div>
              ))}
              <div className="h-px bg-gray-100 dark:bg-gray-800 my-1" />
              <div className="flex items-center justify-between">
                <span className="font-medium text-gray-900 dark:text-gray-100">{t('pos.shift.cashInRegister')}</span>
                <span className="font-bold text-gray-900 dark:text-gray-100 tabular-nums">{formatPrice(Number(activeShift.initial_cash) + shiftSummary.cashAmount)}</span>
              </div>
            </div>
          )}
          <DialogFooter className="mt-4 print:hidden">
            <Button variant="outline" onClick={() => setCloseReportOpen(false)}>{t('common.cancel')}</Button>
            <Button onClick={closeShift} disabled={closingShift}>
              {closingShift ? <Loader2 className="h-4 w-4 animate-spin" /> : t('pos.shift.closeShift')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
