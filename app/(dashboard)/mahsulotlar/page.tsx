'use client'

import Link from 'next/link'
import { useFeatures } from '@/lib/features'
import { NumberInput } from '@/components/ui/NumberInput'
import { useState, useMemo, useCallback, useEffect } from 'react'
import {
  Plus, Grid, List, Edit2, Tag, Loader2, ImagePlus, X, ScanBarcode,
  Download, Filter, RotateCcw, Settings2, Eye, EyeOff, Pencil, Trash2, ArrowUpDown, AlertTriangle, Crop } from 'lucide-react'
import { toast } from '@/lib/toast'
import { Pagination } from '@/components/ui/Pagination'
import { MiniBadge } from '@/components/ui/MiniBadge'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Button } from '@/components/ui/button'
import { useLocalStorage } from '@/hooks/useLocalStorage'
import { localYmd } from '@/lib/utils/date'
import type { SizeType } from '@/lib/sizes'
import { PIECE_SIZE_TYPE } from '@/lib/sizes'
import type { TranslationKey } from '@/lib/i18n/translations'
import { ImportModal } from '@/components/mahsulotlar/ImportModal'
import { BarcodeModal } from '@/components/mahsulotlar/BarcodeModal'
import { CompanionSection } from '@/components/mahsulotlar/CompanionSection'
import { ImageCropDialog } from '@/components/ui/ImageCropDialog'
import { CountrySelect, Flag, countryName } from '@/components/ui/CountrySelect'
import { SizeTypePicker } from '@/components/mahsulotlar/SizeTypePicker'
import { ColorMinStockFields, useColorMinStock } from '@/components/mahsulotlar/ColorMinStock'
import { onlySizeType, sizesEnabled } from '@/lib/retail-profile'
import { createClient } from '@/lib/supabase/client'
import { getCompanyId, fetchAllRows } from '@/lib/supabase/helpers'
import { generateUniqueBarcode } from '@/lib/barcode'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { useSettings } from '@/lib/useSettings'
import { useCurrency } from '@/lib/currency/CurrencyContext'
import type { Product, ProductGroup } from '@/lib/types'
import type { WarehouseType } from '@/lib/warehouses'
import { useSession } from '@/lib/session/SessionContext'
import { useActiveBranchId, useBranchFilter } from '@/lib/session/useBranch'
import { readPageCache, writePageCache } from '@/lib/pageCache'
import { branchStockErrorKey, useWarehouseScope } from '@/lib/branchStock'
import { AliasesInput, AliasesLine, useAliasesColumn } from '@/components/ui/AliasesInput'
import { useColumnProbe } from '@/lib/useColumnProbe'
import { isAliasesError, readAliases } from '@/lib/aliases'
import { RETAIL_UNITS, isFractionalUnit, normalizeUnit, unitLabel as retailUnitLabel, type RetailUnit } from '@/lib/units'
import { cleanQtyInput, formatQty } from '@/lib/qty'
import { ColorPicker } from '@/components/mahsulotlar/ColorPicker'
import { uniqueColors } from '@/lib/colors'
import { invalidateProductUnits } from '@/lib/useProductUnits'
import { formatPack, toTilePack } from '@/lib/tile'

const ITEMS_PER_PAGE = 50

interface ProductRow {
  id: string
  name: string
  sku: string | null
  category: string | null
  price: number
  description: string | null
  colors: string[] | null
  min_stock: number | string
  image_url: string | null
  barcode: string | null
  status: 'active' | 'inactive'
  warehouse_id: string | null
  created_at: string
  /** Absent until migration 20261114000001. */
  brand?: string | null
  /** Migration 20261126000003. */
  country?: string | null
  /** Migration 20261126000005. */
  size_type?: string | null
  /** Absent until migration 20261123000003. */
  unit?: string | null
  /** Kafel korobka packing (migration 20261203000001). */
  box_m2?: number | string | null
  box_pcs?: number | null
}

interface WarehouseRow { id: string; name: string; type: WarehouseType; branch_id: string | null }

interface ProductListItem extends Product {
  createdAt: string
  /** products.unit; undefined while the column does not exist (migration 20261123000003). */
  unit?: RetailUnit
  /** m² / pieces in one korobka (kafel); null when not set. */
  boxM2?: number | null
  boxPcs?: number | null
  /** products.purchase_price (migration 20261221000004). */
  purchasePrice?: number
}

function mapProduct(row: ProductRow): ProductListItem {
  return {
    createdAt: row.created_at,
    id: row.id,
    name: row.name,
    sku: row.sku ?? '',
    category: row.category ?? '',
    price: Number(row.price),
    purchasePrice: Number((row as { purchase_price?: number | string | null }).purchase_price ?? 0),
    description: row.description ?? '',
    colors: row.colors ?? [],
    minStock: Number(row.min_stock ?? 0),
    imageUrl: row.image_url ?? '',
    barcode: row.barcode ?? '',
    status: row.status,
    warehouseId: row.warehouse_id ?? '',
    aliases: readAliases(row),
    brand: row.brand === undefined ? undefined : (row.brand ?? ''),
    country: row.country ?? '',
    sizeType: (row.size_type as SizeType | null) ?? undefined,
    unit: row.unit === undefined ? undefined : normalizeUnit(row.unit),
    boxM2: row.box_m2 == null ? null : Number(row.box_m2),
    boxPcs: row.box_pcs ?? null,
  }
}

interface ProductGroupRow {
  id: string; name: string; description: string | null; status: 'active' | 'inactive'; size_type: string | null
}
function mapProductGroup(row: ProductGroupRow): ProductGroup {
  return { id: row.id, name: row.name, description: row.description ?? '', productsCount: 0, status: row.status, sizeType: (row.size_type as SizeType) ?? 'clothing' }
}

type Unit = RetailUnit
type SortKey = 'name' | 'sku' | 'createdAt'

interface ListFilters {
  name: string
  sku: string
  unit: 'all' | Unit
  status: 'all' | Product['status']
  group: string // '' = all groups
  brand: string // '' = all brands, '__none' = no brand
}
const emptyFilters: ListFilters = { name: '', sku: '', unit: 'all', status: 'all', group: '', brand: '' }

// Toggleable table columns. Name and Actions are always shown.
const COLUMNS = [
  { id: 'group', label: 'products.list.group' },
  { id: 'sku', label: 'products.list.sku' },
  { id: 'unit', label: 'products.list.unit' },
  { id: 'minStock', label: 'products.list.minStock' },
  { id: 'stock', label: 'products.list.stock' },
  { id: 'price', label: 'products.list.price' },
  { id: 'status', label: 'products.list.status' },
  { id: 'createdAt', label: 'products.list.createdAt' },
] as const satisfies readonly { id: string; label: TranslationKey }[]
type ColumnId = (typeof COLUMNS)[number]['id']

function formatDmy(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return `${String(d.getDate()).padStart(2, '0')}.${String(d.getMonth() + 1).padStart(2, '0')}.${d.getFullYear()}`
}

function csvCell(value: string): string { return `"${value.replace(/"/g, '""')}"` }

const thCls = 'px-4 py-3 text-sm font-medium text-gray-500 dark:text-gray-400 whitespace-nowrap'
const iconBtnCls = 'flex h-9 w-9 items-center justify-center rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 text-gray-500 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors'
const outlineBtnCls = 'flex h-9 items-center gap-2 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 text-[13px] font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors'
const activeBtnCls = 'flex h-9 items-center gap-2 rounded-lg border border-gray-100 dark:border-gray-700 bg-white dark:bg-gray-900 shadow-sm px-3 text-[13px] font-medium text-gray-900 dark:text-gray-100 transition-colors'

function SortHeader({ label, active, dir, onClick }: { label: string; active: boolean; dir: 'asc' | 'desc'; onClick: () => void }) {
  return (
    <th onClick={onClick} className={`${thCls} text-left cursor-pointer select-none hover:text-gray-900 dark:hover:text-gray-100`}>
      <span className="inline-flex items-center gap-1">
        {label}
        <ArrowUpDown className={`h-3 w-3 ${active ? 'text-gray-700 dark:text-gray-300' : 'text-gray-300 dark:text-gray-600'} ${active && dir === 'asc' ? 'rotate-180' : ''} transition-transform`} />
      </span>
    </th>
  )
}

const emptyAddForm = {
  name: '', skuPrefix: '', barcode: '', category: '', price: '', purchasePrice: '', minStock: '', colors: [] as string[], description: '', warehouseId: '',
  aliases: [] as string[], brand: '', country: '', sizeType: '' as SizeType | '', unit: 'dona' as RetailUnit,
  boxM2: '', boxPcs: '',
}
const emptyEditForm = {
  name: '', sku: '', barcode: '', category: '', price: '', purchasePrice: '', minStock: '',
  colors: [] as string[], description: '', status: 'active' as Product['status'], warehouseId: '',
  aliases: [] as string[], brand: '', country: '', sizeType: '' as SizeType | '', unit: 'dona' as RetailUnit,
  boxM2: '', boxPcs: '',
}

/** Korobka inputs -> values for set_product_pack; '' clears. null = invalid input. */
function parsePackForm(m2Raw: string, pcsRaw: string): { boxM2: number | null; boxPcs: number | null } | null {
  const m2s = m2Raw.trim().replace(',', '.')
  const pcss = pcsRaw.trim()
  const boxM2 = m2s ? Number(m2s) : null
  const boxPcs = pcss ? Number(pcss) : null
  if (boxM2 !== null && !(Number.isFinite(boxM2) && boxM2 > 0 && boxM2 <= 1000 && /^\d+(\.\d{1,4})?$/.test(m2s))) return null
  if (boxPcs !== null && !(Number.isInteger(boxPcs) && boxPcs > 0 && boxPcs <= 10000)) return null
  return { boxM2, boxPcs }
}

function savePack(supabase: ReturnType<typeof createClient>, id: string, pack: { boxM2: number | null; boxPcs: number | null }) {
  return supabase.rpc('set_product_pack' as never, { p_id: id, p_box_m2: pack.boxM2, p_box_pcs: pack.boxPcs } as never)
}

/** Korobka m² + pieces inputs (kafel profile). */
function PackFields({ boxM2, boxPcs, onChange, labels }: {
  boxM2: string; boxPcs: string
  onChange: (patch: { boxM2?: string; boxPcs?: string }) => void
  labels: { boxM2: string; boxPcs: string; hint: string }
}) {
  const cls = 'w-full h-9 rounded-lg border border-gray-200 dark:border-gray-700 px-3 text-sm text-gray-900 dark:text-gray-100 bg-white dark:bg-gray-900 outline-none focus:border-gray-400 dark:focus:border-gray-500 tabular-nums'
  return (
    <div className="grid grid-cols-2 gap-3">
      <div>
        <label className="block text-[13px] font-medium text-gray-700 dark:text-gray-300 mb-1">{labels.boxM2}</label>
        <input value={boxM2} inputMode="decimal" placeholder="1.44" onChange={e => onChange({ boxM2: e.target.value.replace(/[^\d.,]/g, '') })} className={cls} />
      </div>
      <div>
        <label className="block text-[13px] font-medium text-gray-700 dark:text-gray-300 mb-1">{labels.boxPcs}</label>
        <input value={boxPcs} inputMode="numeric" placeholder="4" onChange={e => onChange({ boxPcs: e.target.value.replace(/\D/g, '') })} className={cls} />
      </div>
      {labels.hint && <p className="col-span-2 -mt-1 text-[11.5px] text-gray-400 dark:text-gray-500">{labels.hint}</p>}
    </div>
  )
}

/** "1 kor. = 1,44 m² · 4 dona (0,36 m²)" under the inputs. */
function packHint(m2Raw: string, pcsRaw: string, l: { box: string; pcs: string }): string {
  const p = parsePackForm(m2Raw, pcsRaw)
  if (!p?.boxM2) return ''
  const one = p.boxPcs ? ` · ${p.boxPcs} ${l.pcs} (${formatQty(Math.round(p.boxM2 / p.boxPcs * 10000) / 10000)} m²)` : ''
  return `1 ${l.box} = ${formatQty(p.boxM2)} m²${one}`
}

const MAX_IMAGE_SIZE = 2 * 1024 * 1024

/** Generate an EAN-13 candidate and re-roll while it collides with an
 *  existing products.barcode or product_sizes.barcode (same dupe-check
 *  pattern as BarcodeModal). */
async function generateUniqueProductBarcode(
  supabase: ReturnType<typeof createClient>,
  companyId: string,
): Promise<string> {
  let candidate = generateUniqueBarcode()
  for (let i = 0; i < 5; i++) {
    const [{ data: productDupe }, { data: sizeDupe }] = await Promise.all([
      supabase.from('products').select('id').eq('company_id', companyId).eq('barcode', candidate).maybeSingle(),
      // limit(1), not maybeSingle(): a variant's warehouse rows share one
      // barcode, and maybeSingle() errors (data=null) on multiple matches.
      supabase.from('product_sizes').select('id').eq('company_id', companyId).eq('barcode', candidate).limit(1),
    ])
    if (!productDupe && !(sizeDupe && sizeDupe.length > 0)) return candidate
    candidate = generateUniqueBarcode()
  }
  return candidate
}

/** Upload a product image to the public `product-images` bucket and return
 *  its public URL + storage path (for cleanup), or null on failure. */
async function uploadProductImage(
  supabase: ReturnType<typeof createClient>,
  file: File,
): Promise<{ url: string; path: string } | null> {
  const companyId = await getCompanyId(supabase)
  if (!companyId) return null
  const ext = file.name.split('.').pop()?.toLowerCase() || 'jpg'
  const path = `${companyId}/${crypto.randomUUID()}.${ext}`
  const { error } = await supabase.storage.from('product-images').upload(path, file)
  if (error) return null
  return { url: supabase.storage.from('product-images').getPublicUrl(path).data.publicUrl, path }
}

/** Removes an uploaded image whose product save failed (no orphan files). */
async function removeUploadedImage(supabase: ReturnType<typeof createClient>, path: string) {
  await supabase.storage.from('product-images').remove([path])
}

/** Min stock input: decimals only for fractional units (kg / l / m). 0 or blank = alert off. */
function cleanMinStock(v: string, unit: RetailUnit): string {
  const c = cleanQtyInput(v)
  return isFractionalUnit(unit) ? c : c.replace(/\..*$/, '')
}

/** Translation labels carry their own '*'; strip it to append a unit before it. */
function stripStar(label: string): string {
  return label.replace(/\s*\*\s*$/, '')
}

const inputCls = 'w-full h-9 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 text-sm text-gray-900 dark:text-gray-100 placeholder:text-gray-400 outline-none focus:border-gray-400 dark:focus:border-gray-500 transition-colors'

export default function MahsulotlarPage() {
  const { t, language } = useLanguage()
  // Sozlamalar -> Do'kon turi: perfume shops typically turn colors off.
  const { settings: companySettings } = useSettings()
  const colorsEnabled = companySettings.retail.colors
  const bottlesEnabled = companySettings.retail.bottles
  const { formatPrice } = useCurrency()
  const [products, setProducts] = useState<ProductListItem[]>([])
  const [stockTotals, setStockTotals] = useState<Map<string, number>>(new Map())
  const [groups, setGroups] = useState<ProductGroup[]>([])
  const [warehouses, setWarehouses] = useState<WarehouseRow[]>([])
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [view, setView] = useState<'grid' | 'list'>('list')
  const [page, setPage] = useState(1)

  const [filtersOpen, setFiltersOpen] = useState(true)
  const [draftFilters, setDraftFilters] = useState<ListFilters>(emptyFilters)
  const [filters, setFilters] = useState<ListFilters>(emptyFilters)
  // ?name= prefill (header low-stock bell links here). Read once on mount.
  useEffect(() => {
    const name = new URLSearchParams(window.location.search).get('name')
    if (!name) return
    setDraftFilters(f => ({ ...f, name }))
    setFilters(f => ({ ...f, name }))
  }, [])
  const [sortKey, setSortKey] = useState<SortKey>('createdAt')
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc')
  const [hiddenColumns, setHiddenColumns] = useLocalStorage<ColumnId[]>('stylepro-products-hidden-columns', [])
  const [showImages, setShowImages] = useLocalStorage<boolean>('stylepro-products-show-images', true)

  const [deleteTarget, setDeleteTarget] = useState<ProductListItem | null>(null)
  const [deleting, setDeleting] = useState(false)

  const [isAddOpen, setIsAddOpen] = useState(false)
  const [addForm, setAddForm] = useState(emptyAddForm)

  const [editProduct, setEditProduct] = useState<Product | null>(null)
  const [editForm, setEditForm] = useState(emptyEditForm)

  const [isImportOpen, setIsImportOpen] = useState(false)
  const [barcodeProduct, setBarcodeProduct] = useState<Product | null>(null)

  const [barcodeGenBusy, setBarcodeGenBusy] = useState(false)
  const [addImageFile, setAddImageFile] = useState<File | null>(null)
  const [addImagePreview, setAddImagePreview] = useState('')
  const [editImageFile, setEditImageFile] = useState<File | null>(null)
  const [editImagePreview, setEditImagePreview] = useState('')
  // Manual crop (ImageCropDialog): which form the cropped file goes to.
  const [crop, setCrop] = useState<{ src: string; name: string; target: 'add' | 'edit' } | null>(null)

  // Catalog mutations are owner/admin only ('catalog_forbidden' server-side).
  const { canSeeAllBranches: canEditCatalog } = useSession()
  const applyBranch = useBranchFilter()
  // Home warehouse may be any company warehouse - label it with its branch.
  const { labelAlways: warehouseLabel, groupByBranch } = useWarehouseScope()
  const pickerWarehouses = useMemo(() => groupByBranch(warehouses, true), [warehouses, groupByBranch])
  // products.aliases exists after migration 20261113000003; until then the field stays hidden.
  const aliasesOn = useAliasesColumn('products', products.some(p => p.aliases !== undefined))
  // Brand module (Sozlamalar -> Do'kon turi) + products.brand column (migration 20261114000001).
  const brandColumn = useColumnProbe('products', 'brand', products.some(p => p.brand !== undefined))
  const brandsOn = companySettings.retail.brands && brandColumn
  const countriesOn = companySettings.retail.countries
  // Kafel korobka packing: needs the profile toggle and the column (migration 20261203000001).
  const packColumn = useColumnProbe('products', 'box_m2', products.some(p => p.boxM2 != null))
  const packsOn = companySettings.retail.packs && packColumn
  const isTileShop = companySettings.retail.profile === 'tile'
  // Single-size-type shop (kafel): no picker, every product gets that type.
  const onlyType = onlySizeType(companySettings.retail)
  // Bulk country (imported products have none, so POS shows no flag).
  const [checked, setChecked] = useState<Set<string>>(new Set())
  const [bulkCountry, setBulkCountry] = useState('')
  const [bulkBusy, setBulkBusy] = useState(false)
  const toggleChecked = (id: string) => setChecked(prev => { const n = new Set(prev); if (n.has(id)) n.delete(id); else n.add(id); return n })
  async function applyBulkCountry() {
    if (!bulkCountry || checked.size === 0) return
    setBulkBusy(true)
    const supabase = createClient()
    const ids = [...checked]
    let failed = 0
    for (let i = 0; i < ids.length; i += 8) {
      const res = await Promise.all(ids.slice(i, i + 8).map(id =>
        supabase.rpc('set_product_country' as never, { p_id: id, p_country: bulkCountry } as never)))
      failed += res.filter(r => r.error).length
    }
    setBulkBusy(false)
    if (failed) toast.error(`${t('common.error')}: ${failed}`)
    else toast.success(`${countryName(bulkCountry, language)}: ${ids.length}`)
    setChecked(new Set())
    fetchProducts()
  }
  const colorStockOn = companySettings.retail.colorStock
  const colorMins = useColorMinStock(colorStockOn ? editProduct?.id ?? null : null, editProduct?.colors ?? [])
  const sizesOn = sizesEnabled(companySettings.retail)
  // Units module (food profile) + products.unit column (migration 20261123000003).
  const unitColumn = useColumnProbe('products', 'unit', products.some(p => p.unit !== undefined))
  // Module "Olish narxi bilan" (KAAF): purchase price first, selling price optional.
  const { features } = useFeatures()
  const unitsOn = companySettings.retail.units && unitColumn
  const brandOptions = useMemo(() => {
    const names = new Set<string>()
    for (const p of products) if (p.brand) names.add(p.brand)
    return [...names].sort((a, b) => a.localeCompare(b))
  }, [products])

  // Kirim gives every variant (product_sizes row) its own barcode; products.barcode
  // stays empty, so the card / list show the variant barcodes.
  const [variantBarcodes, setVariantBarcodes] = useState<Map<string, { label: string; barcode: string }[]>>(new Map())
  const activeBranchKey = useActiveBranchId() ?? ''
  const fetchProducts = useCallback(async () => {
    // Products + per-branch stock: shown at once on return, refreshed in the background.
    const cacheKey = `mahsulotlar|${activeBranchKey}`
    const cached = readPageCache<{ products: ProductListItem[]; stockTotals: [string, number][] }>(cacheKey)
    if (cached) { setProducts(cached.products); setStockTotals(new Map(cached.stockTotals)); setLoading(false) } else setLoading(true)
    const supabase = createClient()
    // Paged: a plain select stops at 1000 rows (catalogs of 1000+ products lost the rest).
    const [{ data, error }, { data: sizeData, error: sizeErr }] = await Promise.all([
      fetchAllRows<ProductRow>((from, to) => supabase.from('products').select('*').order('name').order('id').range(from, to) as unknown as PromiseLike<{ data: ProductRow[] | null; error: unknown }>),
      fetchAllRows<{ product_id: string; stock: number | null; size: string | null; color: string | null; barcode: string | null }>((from, to) =>
        applyBranch(supabase.from('product_sizes').select('product_id, stock, size, color, barcode')).order('id').range(from, to)),
    ])
    const list = error ? null : (data as ProductRow[]).map(mapProduct)
    if (error) toast.error(t('common.error'))
    else setProducts(list!)
    let totals: Map<string, number> | null = null
    if (!sizeErr) {
      totals = new Map<string, number>()
      const vb = new Map<string, { label: string; barcode: string }[]>()
      for (const r of sizeData) {
        totals.set(r.product_id, (totals.get(r.product_id) ?? 0) + Number(r.stock ?? 0))
        if (r.barcode) {
          const list = vb.get(r.product_id) ?? []
          if (!list.some(x => x.barcode === r.barcode)) {
            list.push({ label: [r.size && r.size !== '-' ? r.size : '', r.color ?? ''].filter(Boolean).join(' · '), barcode: r.barcode })
          }
          vb.set(r.product_id, list)
        }
      }
      setStockTotals(totals)
      setVariantBarcodes(vb)
    }
    if (list && totals) writePageCache(cacheKey, { products: list, stockTotals: [...totals.entries()] })
    setLoading(false)
  }, [t, applyBranch, activeBranchKey])

  const fetchGroups = useCallback(async () => {
    const cacheKey = 'mahsulotlar|groups'
    const cached = readPageCache<ProductGroup[]>(cacheKey)
    if (cached) setGroups(cached)
    const supabase = createClient()
    const { data, error } = await supabase.from('product_groups').select('*').order('name')
    if (error) toast.error(t('common.error'))
    else { const list = (data as ProductGroupRow[]).map(mapProductGroup); setGroups(list); writePageCache(cacheKey, list) }
  }, [t])

  const fetchWarehouses = useCallback(async () => {
    const supabase = createClient()
    const { data, error } = await supabase.from('warehouses').select('id, name, type, branch_id')
    if (error) toast.error(t('common.error'))
    else setWarehouses(data as WarehouseRow[])
  }, [t])

  useEffect(() => { fetchProducts(); fetchGroups(); fetchWarehouses() }, [fetchProducts, fetchGroups, fetchWarehouses])

  const activeGroups = useMemo(() => groups.filter(g => g.status === 'active'), [groups])

  // Group filter options: every known group plus any legacy category string
  // that no longer has a product_groups row.
  const groupOptions = useMemo(() => {
    const names = new Set<string>(groups.map(g => g.name))
    for (const p of products) if (p.category) names.add(p.category)
    return [...names].sort((a, b) => a.localeCompare(b))
  }, [groups, products])

  // Product form group picker: every active group plus legacy category texts
  // (imported Bolim names, renamed / inactive groups) so the current value is
  // always selectable; '' = no group (no silent default to the first group).
  const formGroupOptions = useCallback((current: string) => {
    const names = new Set<string>(activeGroups.map(g => g.name))
    for (const p of products) if (p.category) names.add(p.category)
    if (current) names.add(current)
    return [...names].sort((a, b) => a.localeCompare(b))
  }, [activeGroups, products])
  // Colours already used in the catalog: a typed colour reuses their spelling.
  const knownColors = useMemo(() => uniqueColors(products.flatMap(p => p.colors)), [products])

  // products.unit when set; legacy 'dona' products of a volume-sized group
  // (perfume, stocked per ml) are shown as ml.
  const groupSizeType = useMemo(() => new Map(groups.map(g => [g.name, g.sizeType])), [groups])
  const unitOf = useCallback((p: ProductListItem): Unit => {
    const u = p.unit ?? 'dona'
    const piece = p.sizeType === PIECE_SIZE_TYPE || (!p.sizeType && groupSizeType.get(p.category) === PIECE_SIZE_TYPE)
    return u === 'dona' && !piece && groupSizeType.get(p.category) === 'volume' ? 'ml' : u
  }, [groupSizeType])
  const unitLabel = (u: Unit) => retailUnitLabel(u, language)

  const filtered = useMemo(() => {
    const name = filters.name.trim().toLowerCase()
    const sku = filters.sku.trim().toLowerCase()
    const rows = products.filter(p =>
      (!name || p.name.toLowerCase().includes(name) || !!p.aliases?.some(a => a.toLowerCase().includes(name))
        || (brandsOn && !!p.brand && p.brand.toLowerCase().includes(name))) &&
      (!brandsOn || !filters.brand || (filters.brand === '__none' ? !p.brand : p.brand === filters.brand)) &&
      (!sku || p.sku.toLowerCase().includes(sku)) &&
      (filters.unit === 'all' || unitOf(p) === filters.unit) &&
      (filters.status === 'all' || p.status === filters.status) &&
      (!filters.group || p.category === filters.group))
    return rows.sort((a, b) => {
      const cmp = sortKey === 'createdAt'
        ? a.createdAt.localeCompare(b.createdAt)
        : a[sortKey].localeCompare(b[sortKey])
      return sortDir === 'asc' ? cmp : -cmp
    })
  }, [products, filters, sortKey, sortDir, unitOf, brandsOn])

  const totalPages = Math.ceil(filtered.length / ITEMS_PER_PAGE)
  // Clamp so a delete on the last page never leaves an empty page selected.
  const currentPage = Math.min(page, Math.max(1, totalPages))
  const paginated = filtered.slice((currentPage - 1) * ITEMS_PER_PAGE, currentPage * ITEMS_PER_PAGE)

  const isVisible = (id: ColumnId) => !hiddenColumns.includes(id)

  function applyFilters(e?: React.FormEvent) {
    e?.preventDefault()
    setFilters(draftFilters)
    setPage(1)
  }

  function resetFilters() {
    setDraftFilters(emptyFilters)
    setFilters(emptyFilters)
    setPage(1)
  }

  function toggleSort(key: SortKey) {
    if (sortKey === key) setSortDir(d => (d === 'asc' ? 'desc' : 'asc'))
    else { setSortKey(key); setSortDir(key === 'createdAt' ? 'desc' : 'asc') }
    setPage(1)
  }

  function toggleColumn(id: ColumnId) {
    setHiddenColumns(prev => (prev.includes(id) ? prev.filter(c => c !== id) : [...prev, id]))
  }

  function statusLabel(s: Product['status']) {
    return t(s === 'active' ? 'status.active' : 'status.inactive')
  }

  function exportCsv() {
    if (filtered.length === 0) { toast.error(t('products.list.exportEmpty')); return }
    const headers = [
      t('products.list.name'), t('products.list.group'), t('products.list.sku'), t('products.list.barcode'),
      t('products.list.unit'), t('products.list.minStock'), t('products.list.stock'), t('products.list.price'),
      t('products.list.status'), t('products.list.createdAt'),
    ]
    const rows = filtered.map(p => [
      p.name, p.category, p.sku, p.barcode || (variantBarcodes.get(p.id) ?? []).map(v => v.barcode).join(' '), unitLabel(unitOf(p)), String(p.minStock),
      String(stockTotals.get(p.id) ?? 0), String(p.price), statusLabel(p.status), formatDmy(p.createdAt),
    ])
    const csv = [headers, ...rows].map(r => r.map(csvCell).join(',')).join('\n')
    const blob = new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8;' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = `mahsulotlar-${localYmd()}.csv`
    link.click()
    URL.revokeObjectURL(url)
    toast.success(t('products.list.exportSuccess'))
  }

  async function executeDelete() {
    if (!deleteTarget) return
    setDeleting(true)
    const supabase = createClient()
    const { error } = await supabase.rpc('delete_product', { p_id: deleteTarget.id })
    setDeleting(false)
    if (error) {
      const branchKey = branchStockErrorKey(error.message)
      if (branchKey) toast.error(t(branchKey))
      else if (error.message.includes('forbidden')) toast.error(t('common.forbidden'))
      else if (error.message.includes('Product not found')) toast.error(t('products.list.deleteNotFound'))
      else toast.error(t('products.list.deleteError'))
      return
    }
    toast.success(t('products.list.deleteSuccess'))
    setDeleteTarget(null)
    fetchProducts()
  }

  function rpcErrorMessage(error: { code?: string; message: string; details?: string | null }) {
    if (isAliasesError(error)) return t('aliases.limit')
    const branchKey = branchStockErrorKey(error.message)
    if (branchKey) return t(branchKey)
    if (error.message.includes('forbidden')) return t('common.forbidden')
    if (error.code === '23505' && error.message.includes('barcode')) return t('products.toasts.barcodeDuplicate')
    if (error.code === '23505' && error.message.includes('sku')) return t('products.toasts.skuDuplicate')
    if (error.message.includes('invalid_input')) return `${t('catalogAudit.invalidField')}: ${error.details ?? ''}`
    return t('common.error')
  }

  function openAdd() {
    // Tile shops sell per m²: that is the sensible default unit for a new product.
    setAddForm({ ...emptyAddForm, warehouseId: pickerWarehouses[0]?.id ?? '', unit: unitsOn && packsOn ? 'm2' : 'dona' })
    setAddImageFile(null)
    setAddImagePreview('')
    setIsAddOpen(true)
  }

  async function autoBarcode(apply: (code: string) => void) {
    setBarcodeGenBusy(true)
    const supabase = createClient()
    const companyId = await getCompanyId(supabase)
    if (!companyId) { setBarcodeGenBusy(false); toast.error(t('common.error')); return }
    apply(await generateUniqueProductBarcode(supabase, companyId))
    setBarcodeGenBusy(false)
  }

  function handleImageSelect(
    e: React.ChangeEvent<HTMLInputElement>,
    setFile: (file: File | null) => void,
    setPreview: React.Dispatch<React.SetStateAction<string>>,
  ) {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    if (file.size > MAX_IMAGE_SIZE) { toast.error(t('products.toasts.imageTooLarge')); return }
    setCrop({ src: URL.createObjectURL(file), name: file.name, target: setFile === setAddImageFile ? 'add' : 'edit' })
    // setPreview stays as is until the crop is applied.
    void setPreview
  }

  function applyCrop(file: File) {
    if (!crop) return
    const setFile = crop.target === 'add' ? setAddImageFile : setEditImageFile
    const setPreview = crop.target === 'add' ? setAddImagePreview : setEditImagePreview
    setFile(file)
    setPreview(prev => {
      if (prev.startsWith('blob:')) URL.revokeObjectURL(prev)
      return URL.createObjectURL(file)
    })
    if (crop.src.startsWith('blob:')) URL.revokeObjectURL(crop.src)
    setCrop(null)
  }

  function cancelCrop() {
    if (crop?.src.startsWith('blob:') && crop.src !== addImagePreview && crop.src !== editImagePreview) URL.revokeObjectURL(crop.src)
    setCrop(null)
  }

  function removeImage(
    setFile: (file: File | null) => void,
    setPreview: React.Dispatch<React.SetStateAction<string>>,
  ) {
    setFile(null)
    setPreview(prev => {
      if (prev.startsWith('blob:')) URL.revokeObjectURL(prev)
      return ''
    })
  }

  async function saveAdd() {
    if (!addForm.name.trim() || !addForm.warehouseId) {
      toast.error(t('products.toasts.requiredError'))
      return
    }
    setSaving(true)
    const supabase = createClient()
    // SKU is unique per firm. A typed SKU is kept as is (a clash gets a clear
    // message); a blank one becomes the name's word initials (or first 3 letters) plus the next
    // free number (KUR, KUR-2, KUR-3 ...) instead of failing on the second
    // product whose name starts the same way.
    let sku = addForm.skuPrefix.trim()
    if (!sku) {
      // "Keramogranit Calacatta Oq" -> KCO (word initials, up to 4); one word -> its first 3 letters.
      const words = addForm.name.trim().split(/\s+/).map(w => w.replace(/[^\p{L}\p{N}]/gu, '')).filter(Boolean)
      const base = ((words.length >= 2 ? words.slice(0, 4).map(w => w[0]).join('') : (words[0] ?? '').slice(0, 3)) || 'PRD').toUpperCase()
      const { data: taken } = await supabase.from('products').select('sku').ilike('sku', `${base.replace(/[%_\\]/g, '\\$&')}%`)
      const used = new Set(((taken ?? []) as { sku: string | null }[]).map(r => (r.sku ?? '').toUpperCase()))
      sku = base
      for (let i = 2; used.has(sku); i++) sku = `${base}-${i}`
    }

    // One create_product call carries every attribute (size type, country,
    // brand, min stock): it commits whole or not at all (migration 20261201000004).
    const { data: newId, error } = await supabase.rpc('create_product', {
      p_data: {
        name: addForm.name.trim(),
        sku,
        barcode: addForm.barcode.trim() || null,
        category: addForm.category || null,
        price: Number(addForm.price),
        ...(features.buy_price ? { purchase_price: Number(addForm.purchasePrice) || 0 } : {}),
        // Blank = 0 = no low-stock alert (the old fixed 5 flooded the bell).
        min_stock: addForm.minStock.trim() || '0',
        colors: uniqueColors(addForm.colors),
        description: addForm.description.trim(),
        status: 'active',
        warehouse_id: addForm.warehouseId,
        ...(aliasesOn ? { aliases: addForm.aliases } : {}),
        // Units off: the RPC stores the 'dona' default.
        ...(unitsOn ? { unit: addForm.unit } : {}),
        ...(sizesOn && (addForm.sizeType || onlyType)
          ? { size_type: addForm.sizeType || (groupSizeType.get(addForm.category) === PIECE_SIZE_TYPE ? PIECE_SIZE_TYPE : onlyType) }
          : {}),
        ...(countriesOn && addForm.country ? { country: addForm.country } : {}),
        ...(brandsOn && addForm.brand.trim() ? { brand: addForm.brand } : {}),
      } as never,
    })
    if (error || !newId) { setSaving(false); toast.error(error ? rpcErrorMessage(error) : t('common.error')); return }

    if (packsOn && (addForm.boxM2.trim() || addForm.boxPcs.trim())) {
      const pack = parsePackForm(addForm.boxM2, addForm.boxPcs)
      const { error: packErr } = pack ? await savePack(supabase, newId as string, pack) : { error: true }
      if (packErr) toast.warning(t('settings.shop.tile.invalidPack'))
    }

    // The image goes up only once the product row exists; a failed upload or
    // link leaves the product without a picture (and no orphan file).
    if (addImageFile) {
      const uploaded = await uploadProductImage(supabase, addImageFile)
      const { error: imgErr } = uploaded
        ? await supabase.rpc('update_product', { p_id: newId as string, p_data: { image_url: uploaded.url } })
        : { error: { message: 'upload' } }
      if (imgErr) {
        if (uploaded) await removeUploadedImage(supabase, uploaded.path)
        toast.warning(t('catalogAudit.imageUploadFailed'))
      }
    }
    setSaving(false)
    toast.success(t('products.toasts.addSuccess'))
    setIsAddOpen(false)
    invalidateProductUnits()
    fetchProducts()
  }

  function openEdit(p: Product, e: React.MouseEvent) {
    e.stopPropagation()
    setEditProduct(p)
    setEditForm({
      name: p.name, sku: p.sku, barcode: p.barcode ?? '', category: p.category,
      price: String(p.price), purchasePrice: String((p as ProductListItem).purchasePrice || ''), minStock: p.minStock ? String(p.minStock) : '',
      colors: [...p.colors], description: p.description, status: p.status,
      warehouseId: p.warehouseId || warehouses[0]?.id || '',
      aliases: p.aliases ?? [],
      brand: p.brand ?? '',
      country: p.country ?? '',
      sizeType: p.sizeType ?? '',
      unit: (p as ProductListItem).unit ?? 'dona',
      boxM2: (p as ProductListItem).boxM2 != null ? String((p as ProductListItem).boxM2) : '',
      boxPcs: (p as ProductListItem).boxPcs != null ? String((p as ProductListItem).boxPcs) : '',
    })
    setEditImageFile(null)
    setEditImagePreview(p.imageUrl)
  }

  async function saveEdit() {
    if (!editProduct) return
    if (!editForm.warehouseId) {
      toast.error(t('products.toasts.requiredError'))
      return
    }
    const editPack = packsOn ? parsePackForm(editForm.boxM2, editForm.boxPcs) : null
    if (packsOn && !editPack) { toast.error(t('settings.shop.tile.invalidPack')); return }
    setSaving(true)
    const supabase = createClient()

    // Keep the existing image unless a new file was chosen (replace) or the
    // preview was cleared (remove). A new file uploaded here is deleted again
    // when the product save fails.
    let imageUrl: string | null = editProduct.imageUrl || null
    let uploadedPath: string | null = null
    if (editImageFile) {
      const uploaded = await uploadProductImage(supabase, editImageFile)
      if (!uploaded) { setSaving(false); toast.error(t('catalogAudit.imageUploadFailed')); return }
      imageUrl = uploaded.url
      uploadedPath = uploaded.path
    } else if (!editImagePreview) {
      imageUrl = null
    }

    // One update_product call (attributes + colour minimums): all or nothing.
    const colorItems = colorStockOn ? colorMins.pendingItems : null
    const { error } = await supabase.rpc('update_product', {
      p_id: editProduct.id,
      p_data: {
        name: editForm.name.trim(),
        sku: editForm.sku.trim(),
        barcode: editForm.barcode.trim() || null,
        category: editForm.category || null,
        price: Number(editForm.price),
        ...(features.buy_price ? { purchase_price: Number(editForm.purchasePrice) || 0 } : {}),
        min_stock: editForm.minStock.trim() || '0',
        colors: uniqueColors(editForm.colors),
        description: editForm.description.trim(),
        status: editForm.status,
        warehouse_id: editForm.warehouseId,
        image_url: imageUrl,
        // Key left out while the column does not exist (old RPC ignores it anyway).
        ...(aliasesOn ? { aliases: editForm.aliases } : {}),
        ...(unitColumn && (unitsOn || editForm.unit !== 'dona') ? { unit: editForm.unit } : {}),
        ...(sizesOn && (editForm.sizeType || onlyType || '') !== (editProduct.sizeType ?? '') ? { size_type: editForm.sizeType || onlyType || null } : {}),
        ...(countriesOn && editForm.country !== (editProduct.country ?? '') ? { country: editForm.country || null } : {}),
        ...(brandsOn && editForm.brand.trim() !== (editProduct.brand ?? '') ? { brand: editForm.brand } : {}),
        ...(colorItems ? { color_min_stock: colorItems } : {}),
      } as never,
    })
    if (error) {
      if (uploadedPath) await removeUploadedImage(supabase, uploadedPath)
      setSaving(false)
      toast.error(rpcErrorMessage(error))
      return
    }
    if (colorItems) colorMins.markSaved()
    const prevItem = editProduct as ProductListItem
    if (editPack && (editPack.boxM2 !== (prevItem.boxM2 ?? null) || editPack.boxPcs !== (prevItem.boxPcs ?? null))) {
      const { error: packErr } = await savePack(supabase, editProduct.id, editPack)
      if (packErr) toast.warning(t('settings.shop.tile.invalidPack'))
    }
    setSaving(false)
    toast.success(t('products.toasts.updateSuccess'))
    setEditProduct(null)
    invalidateProductUnits()
    fetchProducts()
  }

  function openBarcode(p: Product, e: React.MouseEvent) {
    e.stopPropagation()
    setBarcodeProduct(p)
  }

  const selectCls = `${inputCls} pr-8`
  const labelCls = 'block text-[13px] font-medium text-gray-700 dark:text-gray-300 mb-1'

  return (
    <div className="space-y-5">
      <div className="space-y-4">
        <h1 className="sr-only">{t('products.title')}</h1>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            {canEditCatalog && (
              <button onClick={openAdd} className="flex h-9 items-center gap-2 rounded-lg bg-slate-900 hover:bg-slate-800 dark:bg-slate-100 dark:hover:bg-white px-3.5 text-[13px] font-medium text-white dark:text-slate-900 transition-colors">
                <Plus className="h-3.5 w-3.5" />
                {t('products.addNew')}
              </button>
            )}
            <button onClick={exportCsv} className="flex h-9 items-center gap-2 rounded-lg bg-indigo-600 hover:bg-indigo-700 dark:bg-indigo-600 dark:hover:bg-indigo-700 px-3.5 text-[13px] font-medium text-white dark:text-white transition-colors">
              <Download className="h-3.5 w-3.5" />
              {t('common.export')}
            </button>
            {canEditCatalog && (
              <button onClick={() => setIsImportOpen(true)} className={outlineBtnCls}>
                Excel import
              </button>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button onClick={() => setFiltersOpen(o => !o)} className={filtersOpen ? activeBtnCls : outlineBtnCls} aria-pressed={filtersOpen}>
              <Filter className="h-3.5 w-3.5" />
              {t('products.list.filter')}
            </button>
            <button onClick={resetFilters} className={outlineBtnCls}>
              <RotateCcw className="h-3.5 w-3.5" />
              {t('products.list.clear')}
            </button>
            <Popover>
              <PopoverTrigger render={<button type="button" className={outlineBtnCls} />}>
                <Settings2 className="h-3.5 w-3.5" />
                {t('products.list.settings')}
              </PopoverTrigger>
              <PopoverContent align="end" className="w-56 p-2 bg-white dark:bg-gray-900 border-gray-200 dark:border-gray-700">
                <p className="px-2 pb-1.5 pt-1 text-[11px] font-medium uppercase tracking-wide text-gray-400 dark:text-gray-500">{t('products.list.columns')}</p>
                <label className="flex items-center gap-2 rounded-md px-2 py-1.5 text-[13px] text-gray-400 dark:text-gray-500">
                  <input type="checkbox" checked disabled className="h-3.5 w-3.5 rounded border-gray-300 dark:border-gray-600" />
                  {t('products.list.name')}
                </label>
                {COLUMNS.map(c => (
                  <label key={c.id} className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-[13px] text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800">
                    <input type="checkbox" checked={isVisible(c.id)} onChange={() => toggleColumn(c.id)} className="h-3.5 w-3.5 rounded border-gray-300 dark:border-gray-600" />
                    {t(c.label)}
                  </label>
                ))}
                <label className="flex items-center gap-2 rounded-md px-2 py-1.5 text-[13px] text-gray-400 dark:text-gray-500">
                  <input type="checkbox" checked disabled className="h-3.5 w-3.5 rounded border-gray-300 dark:border-gray-600" />
                  {t('products.list.actions')}
                </label>
              </PopoverContent>
            </Popover>
            <button onClick={() => setShowImages(v => !v)} className={iconBtnCls} title={t('products.list.toggleImages')} aria-label={t('products.list.toggleImages')} aria-pressed={showImages}>
              {showImages ? <Eye className="h-4 w-4" /> : <EyeOff className="h-4 w-4" />}
            </button>
            <div className="flex items-center gap-0.5 rounded-lg border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-800 p-0.5">
              <button onClick={() => setView('list')} title={t('products.list.viewList')} aria-label={t('products.list.viewList')}
                className={`flex h-7 w-8 items-center justify-center rounded-md border transition-colors ${view === 'list' ? 'bg-indigo-600 dark:bg-indigo-500 shadow-sm border-indigo-600 dark:border-indigo-500 text-white' : 'border-transparent text-gray-400 dark:text-gray-500 hover:text-gray-600 dark:hover:text-gray-300'}`}>
                <List className="h-4 w-4" />
              </button>
              <button onClick={() => setView('grid')} title={t('products.list.viewGrid')} aria-label={t('products.list.viewGrid')}
                className={`flex h-7 w-8 items-center justify-center rounded-md border transition-colors ${view === 'grid' ? 'bg-indigo-600 dark:bg-indigo-500 shadow-sm border-indigo-600 dark:border-indigo-500 text-white' : 'border-transparent text-gray-400 dark:text-gray-500 hover:text-gray-600 dark:hover:text-gray-300'}`}>
                <Grid className="h-4 w-4" />
              </button>
            </div>
          </div>
        </div>
      </div>

      {filtersOpen && (
        <form onSubmit={applyFilters} className="rounded-xl bg-white dark:bg-gray-900 border border-gray-100 dark:border-gray-800 shadow-sm p-5">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
            <div>
              <label className={labelCls}>{t('products.list.name')}</label>
              <input value={draftFilters.name} onChange={e => setDraftFilters(f => ({ ...f, name: e.target.value }))} className={inputCls} placeholder={t('products.list.namePlaceholder')} />
            </div>
            <div>
              <label className={labelCls}>{t('products.list.sku')}</label>
              <input value={draftFilters.sku} onChange={e => setDraftFilters(f => ({ ...f, sku: e.target.value }))} className={inputCls} placeholder={t('products.list.skuPlaceholder')} />
            </div>
            <div>
              <label className={labelCls}>{t('products.list.unit')}</label>
              <select value={draftFilters.unit} onChange={e => setDraftFilters(f => ({ ...f, unit: e.target.value as ListFilters['unit'] }))} className={selectCls}>
                <option value="all">{t('products.list.allUnits')}</option>
                {RETAIL_UNITS.filter(u => u === 'dona' || u === 'ml' || unitsOn || products.some(p => unitOf(p) === u)).map(u => (
                  <option key={u} value={u}>{unitLabel(u)}</option>
                ))}
              </select>
            </div>
            <div>
              <label className={labelCls}>{t('products.list.status')}</label>
              <select value={draftFilters.status} onChange={e => setDraftFilters(f => ({ ...f, status: e.target.value as ListFilters['status'] }))} className={selectCls}>
                <option value="all">{t('products.list.allStatuses')}</option>
                <option value="active">{t('status.active')}</option>
                <option value="inactive">{t('status.inactive')}</option>
              </select>
            </div>
            <div>
              <label className={labelCls}>{t('products.list.group')}</label>
              <select value={draftFilters.group} onChange={e => setDraftFilters(f => ({ ...f, group: e.target.value }))} className={selectCls}>
                <option value="">{t('products.list.allGroups')}</option>
                {groupOptions.map(g => <option key={g} value={g}>{g}</option>)}
              </select>
            </div>
            {brandsOn && (
              <div>
                <label className={labelCls}>{t('perfume.brand')}</label>
                <select value={draftFilters.brand} onChange={e => setDraftFilters(f => ({ ...f, brand: e.target.value }))} className={selectCls}>
                  <option value="">{t('perfume.allBrands')}</option>
                  {brandOptions.map(b => <option key={b} value={b}>{b}</option>)}
                  <option value="__none">{t('perfume.noBrand')}</option>
                </select>
              </div>
            )}
          </div>
          <div className="mt-4 flex items-center gap-2 border-t border-gray-100 dark:border-gray-800 pt-4">
            <button type="submit" className="flex h-9 items-center rounded-lg bg-slate-900 hover:bg-slate-800 dark:bg-slate-100 dark:hover:bg-white px-4 text-[13px] font-medium text-white dark:text-slate-900 transition-colors">
              {t('products.list.apply')}
            </button>
            <button type="button" onClick={resetFilters} className="h-9 rounded-lg px-3 text-[13px] font-medium text-gray-600 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100 transition-colors">
              {t('products.list.clear')}
            </button>
          </div>
        </form>
      )}

      {loading ? (
        <div className="flex items-center justify-center gap-2 rounded-xl bg-white dark:bg-gray-900 border border-gray-100 dark:border-gray-800 shadow-sm px-4 py-16 text-sm text-gray-400 dark:text-gray-500">
          <Loader2 className="h-4 w-4 animate-spin" />{t('common.loading')}
        </div>
      ) : filtered.length === 0 ? (
        <div className="flex items-center justify-center rounded-xl bg-white dark:bg-gray-900 border border-gray-100 dark:border-gray-800 shadow-sm px-4 py-16 text-sm text-gray-400 dark:text-gray-500">
          {t('common.notFound')}
        </div>
      ) : view === 'grid' ? (
        <>
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-6 gap-4">
            {paginated.map(p => (
              <div key={p.id} className="rounded-xl bg-white dark:bg-gray-900 border border-gray-100 dark:border-gray-800 shadow-sm overflow-hidden hover:border-gray-300 dark:hover:border-gray-600 hover:shadow-sm transition-all">
                <div className="flex h-36 items-center justify-center bg-gray-50 dark:bg-gray-800 border-b border-gray-100 dark:border-gray-800 overflow-hidden">
                  {p.imageUrl ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={p.imageUrl} alt={p.name} className="h-full w-full object-cover" />
                  ) : (
                    <Tag className="h-8 w-8 text-gray-300 dark:text-gray-600" />
                  )}
                </div>
                <div className="p-3">
                  <p className="text-[11px] font-mono text-gray-400 dark:text-gray-500 mb-0.5">{p.sku}</p>
                  <p className="text-sm font-medium text-gray-900 dark:text-gray-100 line-clamp-2 leading-tight">{p.name}</p>
                  <p className="text-[13px] font-semibold text-gray-900 dark:text-gray-100 mt-1 tabular-nums">{formatPrice(p.price)}{unitOf(p) !== 'dona' && <span className="text-[11px] font-normal text-gray-400 dark:text-gray-500"> / {unitLabel(unitOf(p))}</span>}</p>
                  <div className="flex flex-wrap gap-1 mt-1.5">
                    {colorsEnabled && p.colors.map(c => (
                      <span key={c} className="text-[10px] font-medium px-1.5 py-0.5 rounded border text-gray-500 bg-gray-50 border-gray-200 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-400">{c}</span>
                    ))}
                  </div>
                  <div className="mt-2 flex items-center gap-3">
                    {canEditCatalog && (
                      <button onClick={e => openEdit(p, e)} className="flex items-center gap-1 text-[11px] text-gray-400 dark:text-gray-500 hover:text-gray-600 dark:hover:text-gray-300 transition-colors">
                        <Edit2 className="h-3 w-3" />{t('products.edit')}
                      </button>
                    )}
                    <button onClick={e => openBarcode(p, e)} className="flex items-center gap-1 text-[11px] text-gray-400 dark:text-gray-500 hover:text-gray-600 dark:hover:text-gray-300 transition-colors">
                      <ScanBarcode className="h-3.5 w-3.5" /> Shtrix-kod
                    </button>
                  </div>
                </div>
              </div>
            ))}
          </div>
          <div className="rounded-xl bg-white dark:bg-gray-900 border border-gray-100 dark:border-gray-800 shadow-sm overflow-hidden">
            {totalPages > 1 ? (
              <Pagination currentPage={currentPage} totalPages={totalPages} totalItems={filtered.length} itemsPerPage={ITEMS_PER_PAGE} onPageChange={setPage} />
            ) : (
              <p className="px-4 py-3 text-xs text-gray-400 dark:text-gray-500">{filtered.length} {t('products.countSuffix')}</p>
            )}
          </div>
        </>
      ) : (
        <>
        {countriesOn && checked.size > 0 && (
          <div className="mb-3 flex flex-wrap items-center gap-3 rounded-xl border border-gray-100 dark:border-gray-800 bg-white dark:bg-gray-900 px-4 py-3 shadow-sm">
            <span className="text-sm font-medium text-gray-900 dark:text-gray-100">{t('products.bulkCountry.selected')}: {checked.size}</span>
            <div className="w-64"><CountrySelect value={bulkCountry} onChange={setBulkCountry} /></div>
            <Button onClick={applyBulkCountry} disabled={!bulkCountry || bulkBusy} loading={bulkBusy}>{t('products.bulkCountry.apply')}</Button>
            <button type="button" onClick={() => setChecked(new Set())} className="text-sm text-gray-500 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100">{t('common.cancel')}</button>
          </div>
        )}
        <div className="rounded-xl bg-white dark:bg-gray-900 border border-gray-100 dark:border-gray-800 shadow-sm overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full min-w-max">
              <thead className="bg-table-header-bg dark:bg-gray-800/50">
                <tr className="border-b border-gray-100 dark:border-gray-800">
                  {countriesOn && (
                    <th className={`${thCls} w-10`}>
                      <input type="checkbox" aria-label={t('common.all')} className="h-4 w-4 accent-blue-600"
                        checked={paginated.length > 0 && paginated.every(p => checked.has(p.id))}
                        onChange={e => setChecked(prev => { const n = new Set(prev); for (const p of paginated) { if (e.target.checked) n.add(p.id); else n.delete(p.id) } return n })} />
                    </th>
                  )}
                  <SortHeader label={t('products.list.name')} active={sortKey === 'name'} dir={sortDir} onClick={() => toggleSort('name')} />
                  {isVisible('group') && <th className={`${thCls} text-left`}>{t('products.list.group')}</th>}
                  {isVisible('sku') && <SortHeader label={t('products.list.sku')} active={sortKey === 'sku'} dir={sortDir} onClick={() => toggleSort('sku')} />}
                  {isVisible('unit') && <th className={`${thCls} text-left`}>{t('products.list.unit')}</th>}
                  {isVisible('minStock') && <th className={`${thCls} text-right`}>{t('products.list.minStock')}</th>}
                  {isVisible('stock') && <th className={`${thCls} text-right`}>{t('products.list.stock')}</th>}
                  {isVisible('price') && <th className={`${thCls} text-right`}>{t('products.list.price')}</th>}
                  {isVisible('status') && <th className={`${thCls} text-left`}>{t('products.list.status')}</th>}
                  {isVisible('createdAt') && <SortHeader label={t('products.list.createdAt')} active={sortKey === 'createdAt'} dir={sortDir} onClick={() => toggleSort('createdAt')} />}
                  <th className={`${thCls} text-center`}>{t('products.list.actions')}</th>
                </tr>
              </thead>
              <tbody>
                {paginated.map(p => {
                  const stock = stockTotals.get(p.id) ?? 0
                  const stockCls = stock <= 0
                    ? 'text-red-600 dark:text-red-400'
                    : p.minStock > 0 && stock <= p.minStock
                      ? 'text-amber-600 dark:text-amber-400'
                      : 'text-gray-900 dark:text-gray-100'
                  const note = p.description.split('\n')[0].trim()
                  return (
                    <tr key={p.id} className="border-b border-gray-100 dark:border-gray-800 last:border-b-0 hover:bg-gray-50 dark:hover:bg-gray-800/60 transition-colors">
                      {countriesOn && (
                        <td className="px-4 py-3 w-10">
                          <input type="checkbox" aria-label={p.name} className="h-4 w-4 accent-blue-600" checked={checked.has(p.id)} onChange={() => toggleChecked(p.id)} />
                        </td>
                      )}
                      <td className="px-4 py-3">
                        <div className="flex items-center gap-3">
                          {showImages && (
                            <div className="flex h-10 w-10 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-gray-50 dark:bg-gray-800 border border-gray-100 dark:border-gray-800">
                              {p.imageUrl ? (
                                // eslint-disable-next-line @next/next/no-img-element
                                <img src={p.imageUrl} alt={p.name} className="h-full w-full object-cover" />
                              ) : (
                                <Tag className="h-4 w-4 text-gray-400 dark:text-gray-500" />
                              )}
                            </div>
                          )}
                          <div className="min-w-0 max-w-72">
                            {brandsOn && p.brand && <p className="truncate text-[11px] font-medium uppercase tracking-wide text-gray-400 dark:text-gray-500">{p.brand}</p>}
                            {(() => {
                              const codes = p.barcode ? [p.barcode] : (variantBarcodes.get(p.id) ?? []).map(v => v.barcode)
                              return codes.length > 0 ? (
                                <p className="truncate font-mono text-[11px] tabular-nums text-gray-400 dark:text-gray-500" title={codes.join(', ')}>
                                  {codes[0]}{codes.length > 1 ? ` +${codes.length - 1}` : ''}
                                </p>
                              ) : null
                            })()}
                            {countriesOn && p.country && <p className="flex items-center gap-1 truncate text-[11px] text-gray-400 dark:text-gray-500"><Flag code={p.country} className="h-2.5 w-3.5" /> {countryName(p.country, language)}</p>}
                            <p className="truncate text-sm font-semibold text-gray-900 dark:text-gray-100">{p.name}</p>
                            <AliasesLine aliases={p.aliases} />
                            {note && <p className="truncate text-xs text-gray-400 dark:text-gray-500 mt-0.5">{note}</p>}
                          </div>
                        </div>
                      </td>
                      {isVisible('group') && <td className="px-4 py-3 text-sm text-gray-500 dark:text-gray-400 whitespace-nowrap">{p.category || '—'}</td>}
                      {isVisible('sku') && <td className="px-4 py-3 font-mono text-xs text-gray-500 dark:text-gray-400 whitespace-nowrap">{p.sku}</td>}
                      {isVisible('unit') && <td className="px-4 py-3 text-sm text-gray-500 dark:text-gray-400 whitespace-nowrap">
                        {unitLabel(unitOf(p))}
                        {packsOn && (p as ProductListItem).boxM2 != null && (
                          <span className="block text-[11px] text-gray-400 dark:text-gray-500">1 {t('settings.shop.tile.box')} = {formatQty((p as ProductListItem).boxM2 ?? 0)} m²{(p as ProductListItem).boxPcs ? ` · ${(p as ProductListItem).boxPcs} ${t('settings.shop.tile.pcs')}` : ''}</span>
                        )}
                      </td>}
                      {isVisible('minStock') && <td className="px-4 py-3 text-sm text-right tabular-nums text-gray-500 dark:text-gray-400">{p.minStock > 0 ? formatQty(p.minStock) : '—'}</td>}
                      {isVisible('stock') && <td className={`px-4 py-3 text-sm text-right font-medium tabular-nums whitespace-nowrap ${stockCls}`}>{formatQty(stock)} <span className="text-xs font-normal text-gray-400 dark:text-gray-500">{unitLabel(unitOf(p))}</span>
                        {(() => {
                          const pack = packsOn ? toTilePack((p as ProductListItem).boxM2, (p as ProductListItem).boxPcs) : null
                          const txt = pack && stock > 0 ? formatPack(stock, pack, { box: t('settings.shop.tile.box'), pcs: t('settings.shop.tile.pcs'), m2: 'm²' }) : ''
                          return txt ? <span className="block text-[11px] font-normal text-gray-400 dark:text-gray-500">{txt}</span> : null
                        })()}
                      </td>}
                      {isVisible('price') && <td className="px-4 py-3 text-sm text-right font-semibold tabular-nums text-gray-900 dark:text-gray-100 whitespace-nowrap">{formatPrice(p.price)}</td>}
                      {isVisible('status') && <td className="px-4 py-3"><MiniBadge status={p.status} /></td>}
                      {isVisible('createdAt') && <td className="px-4 py-3 text-sm tabular-nums text-gray-500 dark:text-gray-400 whitespace-nowrap">{formatDmy(p.createdAt)}</td>}
                      <td className="px-4 py-3">
                        <div className="flex items-center justify-center gap-1">
                          <button onClick={e => openBarcode(p, e)} title={t('products.list.view')} aria-label={t('products.list.view')}
                            className="flex h-7 w-7 items-center justify-center rounded-md text-gray-400 dark:text-gray-500 hover:bg-gray-100 dark:hover:bg-gray-800 hover:text-gray-600 dark:hover:text-gray-300 transition-colors">
                            <Eye className="h-3.5 w-3.5" />
                          </button>
                          {canEditCatalog && (
                            <>
                              <button onClick={e => openEdit(p, e)} title={t('products.edit')} aria-label={t('products.edit')}
                                className="flex h-7 w-7 items-center justify-center rounded-md text-gray-400 dark:text-gray-500 hover:bg-gray-100 dark:hover:bg-gray-800 hover:text-gray-600 dark:hover:text-gray-300 transition-colors">
                                <Pencil className="h-3.5 w-3.5" />
                              </button>
                              <button onClick={() => setDeleteTarget(p)} title={t('common.delete')} aria-label={t('common.delete')}
                                className="flex h-7 w-7 items-center justify-center rounded-md text-red-500 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40 hover:text-red-600 dark:hover:text-red-300 transition-colors">
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            </>
                          )}
                        </div>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
          {totalPages > 1 ? (
            <Pagination currentPage={currentPage} totalPages={totalPages} totalItems={filtered.length} itemsPerPage={ITEMS_PER_PAGE} onPageChange={setPage} />
          ) : (
            <p className="px-4 py-3 border-t border-gray-100 dark:border-gray-800 text-xs text-gray-400 dark:text-gray-500">{filtered.length} {t('products.countSuffix')}</p>
          )}
        </div>
        </>
      )}

      {/* Add modal */}
      <Dialog open={isAddOpen} onOpenChange={setIsAddOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader><DialogTitle>{t('products.modal.addTitle')}</DialogTitle></DialogHeader>
          <div className="space-y-3 mt-2 max-h-[65vh] overflow-y-auto pr-1">
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-[13px] font-medium text-gray-700 dark:text-gray-300 mb-1">{t('products.modal.name')}</label>
                <input value={addForm.name} onChange={e => setAddForm(f => ({ ...f, name: e.target.value }))} className={inputCls} placeholder={t(isTileShop ? 'settings.shop.tile.exProduct' : 'catalogAudit.namePlaceholder')} />
              </div>
              <div>
                <label className="block text-[13px] font-medium text-gray-700 dark:text-gray-300 mb-1">SKU prefix</label>
                <input value={addForm.skuPrefix} onChange={e => setAddForm(f => ({ ...f, skuPrefix: e.target.value }))} className={inputCls} placeholder={t('catalogAudit.skuAuto')} />
              </div>
            </div>
            <div>
              <label className="block text-[13px] font-medium text-gray-700 dark:text-gray-300 mb-1">{t('products.modal.barcode')}</label>
              <div className="flex gap-2">
                <input value={addForm.barcode} onChange={e => setAddForm(f => ({ ...f, barcode: e.target.value }))} className={inputCls} inputMode="numeric" placeholder="4780000000000" />
                <button type="button" disabled={barcodeGenBusy} onClick={() => autoBarcode(code => setAddForm(f => ({ ...f, barcode: code })))}
                  className="h-9 shrink-0 rounded-lg bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-700 px-2.5 text-xs font-medium text-gray-600 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors disabled:opacity-50">
                  {t('products.modal.barcodeAuto')}
                </button>
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-[13px] font-medium text-gray-700 dark:text-gray-300 mb-1">{t('products.modal.category')}</label>
                <select value={addForm.category} onChange={e => setAddForm(f => ({ ...f, category: e.target.value }))} className="w-full h-9 rounded-lg border border-gray-200 dark:border-gray-700 px-3 text-sm text-gray-900 dark:text-gray-100 bg-white dark:bg-gray-900 outline-none focus:border-gray-400 dark:focus:border-gray-500">
                  <option value="">{t('catalogAudit.noGroup')}</option>
                  {formGroupOptions(addForm.category).map(g => <option key={g} value={g}>{g}</option>)}
                </select>
              </div>
              {features.buy_price && (
                <div>
                  <label className="block text-[13px] font-medium text-gray-700 dark:text-gray-300 mb-1">
                    {t('products.modal.buyPrice')}{unitsOn && addForm.unit !== 'dona' ? ` / ${unitLabel(addForm.unit)}` : ''}
                  </label>
                  <NumberInput value={addForm.purchasePrice} onChange={e => setAddForm(f => ({ ...f, purchasePrice: e.target.value }))} className={inputCls} placeholder="0" />
                </div>
              )}
              <div>
                <label className="block text-[13px] font-medium text-gray-700 dark:text-gray-300 mb-1">
                  {features.buy_price ? t('products.modal.sellPrice') : stripStar(t('products.modal.price'))}{unitsOn && addForm.unit !== 'dona' ? ` / ${unitLabel(addForm.unit)}` : ''}
                </label>
                <NumberInput value={addForm.price} onChange={e => setAddForm(f => ({ ...f, price: e.target.value }))} className={inputCls} placeholder="0" />
              </div>
            </div>
            <div>
              <label className="block text-[13px] font-medium text-gray-700 dark:text-gray-300 mb-1">
                {t('products.modal.minStock')}{unitsOn && addForm.unit !== 'dona' ? ` (${unitLabel(addForm.unit)})` : ''}
              </label>
              <input value={addForm.minStock} inputMode={unitsOn && isFractionalUnit(addForm.unit) ? 'decimal' : 'numeric'}
                onChange={e => setAddForm(f => ({ ...f, minStock: cleanMinStock(e.target.value, unitsOn ? f.unit : 'dona') }))}
                className={inputCls} placeholder="0" />
              <p className="mt-1 text-[11px] text-gray-400 dark:text-gray-500">{t('catalogAudit.minStockHint')}</p>
            </div>
            <div>
              <label className="block text-[13px] font-medium text-gray-700 dark:text-gray-300 mb-1">{t('products.modal.warehouse')}</label>
              <select value={addForm.warehouseId} onChange={e => setAddForm(f => ({ ...f, warehouseId: e.target.value }))} className="w-full h-9 rounded-lg border border-gray-200 dark:border-gray-700 px-3 text-sm text-gray-900 dark:text-gray-100 bg-white dark:bg-gray-900 outline-none focus:border-gray-400 dark:focus:border-gray-500">
                <option value="">—</option>
                {pickerWarehouses.map(w => <option key={w.id} value={w.id}>{warehouseLabel(w)}</option>)}
              </select>
              {pickerWarehouses.length === 0 && (
                <p className="mt-1 text-[11.5px] text-amber-600 dark:text-amber-400">
                  {t('settings.shop.tile.noWarehouse')}{' '}
                  <Link href="/omborlar" className="font-medium underline">{t('settings.shop.tile.createWarehouse')}</Link>
                </p>
              )}
            </div>
            {unitsOn && (
              <div>
                <label className="block text-[13px] font-medium text-gray-700 dark:text-gray-300 mb-1">{t('products.list.unit')}</label>
                <select value={addForm.unit} onChange={e => setAddForm(f => ({ ...f, unit: normalizeUnit(e.target.value) }))} className="w-full h-9 rounded-lg border border-gray-200 dark:border-gray-700 px-3 text-sm text-gray-900 dark:text-gray-100 bg-white dark:bg-gray-900 outline-none focus:border-gray-400 dark:focus:border-gray-500">
                  {RETAIL_UNITS.map(u => <option key={u} value={u}>{unitLabel(u)}</option>)}
                </select>
              </div>
            )}
            {packsOn && (
              <PackFields boxM2={addForm.boxM2} boxPcs={addForm.boxPcs}
                onChange={patch => setAddForm(f => ({ ...f, ...patch }))}
                labels={{ boxM2: t('settings.shop.tile.boxM2'), boxPcs: t('settings.shop.tile.boxPcs'), hint: packHint(addForm.boxM2, addForm.boxPcs, { box: t('settings.shop.tile.box'), pcs: t('settings.shop.tile.pcs') }) }} />
            )}
            {brandsOn && (
              <div>
                <label className="block text-[13px] font-medium text-gray-700 dark:text-gray-300 mb-1">{t('perfume.brand')}</label>
                <input list="product-brand-options-add" value={addForm.brand} maxLength={100} onChange={e => setAddForm(f => ({ ...f, brand: e.target.value }))} className={inputCls} placeholder={t(isTileShop ? 'settings.shop.tile.exBrand' : 'perfume.brandPlaceholder')} />
                <datalist id="product-brand-options-add">{brandOptions.map(b => <option key={b} value={b} />)}</datalist>
              </div>
            )}
            {sizesOn && (
              <SizeTypePicker value={addForm.sizeType} groupType={groupSizeType.get(addForm.category)} onChange={v => setAddForm(f => ({ ...f, sizeType: v }))} />
            )}
            {countriesOn && (
              <div>
                <label className="block text-[13px] font-medium text-gray-700 dark:text-gray-300 mb-1">{t('country.label')}</label>
                <CountrySelect value={addForm.country} onChange={v => setAddForm(f => ({ ...f, country: v }))} />
              </div>
            )}
            {aliasesOn && <AliasesInput value={addForm.aliases} onChange={v => setAddForm(f => ({ ...f, aliases: v }))} />}
            <div>
              <label className="block text-[13px] font-medium text-gray-700 dark:text-gray-300 mb-1">Tavsif</label>
              <textarea rows={2} value={addForm.description} onChange={e => setAddForm(f => ({ ...f, description: e.target.value }))}
                placeholder="Mahsulot haqida qisqacha..."
                className="w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 py-2 text-sm text-gray-900 dark:text-gray-100 placeholder:text-gray-400 outline-none focus:border-gray-400 dark:focus:border-gray-500 resize-none transition-colors" />
            </div>
            <div>
              <label className="block text-[13px] font-medium text-gray-700 dark:text-gray-300 mb-1">{t('products.modal.image')}</label>
              {addImagePreview ? (
                <div className="relative inline-block">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={addImagePreview} alt="" className="h-24 w-32 rounded-lg object-cover border border-gray-200 dark:border-gray-700" />
                  <button type="button" onClick={() => setCrop({ src: addImagePreview, name: 'image.jpg', target: 'add' })}
                    className="absolute bottom-1 left-1 inline-flex items-center gap-1 rounded-md bg-black/60 px-1.5 py-0.5 text-[11px] font-medium text-white hover:bg-black/75">
                    <Crop className="h-3 w-3" /> {t('imageCrop.edit')}
                  </button>
                  <button type="button" title={t('products.modal.imageRemove')} onClick={() => removeImage(setAddImageFile, setAddImagePreview)}
                    className="absolute -top-1.5 -right-1.5 flex h-5 w-5 items-center justify-center rounded-full bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-700 text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 shadow-sm transition-colors">
                    <X className="h-3 w-3" />
                  </button>
                </div>
              ) : (
                <label className="flex h-24 cursor-pointer flex-col items-center justify-center gap-1 rounded-lg border border-dashed border-gray-200 dark:border-gray-700 hover:border-gray-300 dark:hover:border-gray-600 transition-colors">
                  <ImagePlus className="h-5 w-5 text-gray-400" />
                  <span className="text-[11px] text-gray-400 dark:text-gray-500">{t('products.modal.imageHint')}</span>
                  <input type="file" accept="image/*" className="hidden" onChange={e => handleImageSelect(e, setAddImageFile, setAddImagePreview)} />
                </label>
              )}
            </div>
            {colorsEnabled && (
            <div>
              <label className="block text-[13px] font-medium text-gray-700 dark:text-gray-300 mb-2">{t(isTileShop ? 'settings.shop.tile.colors' : 'products.modal.colors')}</label>
              <ColorPicker value={addForm.colors} onChange={colors => setAddForm(f => ({ ...f, colors }))} known={knownColors} />
              <p className="text-[11px] text-gray-400 dark:text-gray-500 mt-1.5">{t('products.modal.colorsHint')}</p>
            </div>
            )}
          </div>
          <DialogFooter className="mt-4">
            <Button variant="outline" onClick={() => setIsAddOpen(false)}>{t('common.cancel')}</Button>
            <Button onClick={saveAdd} disabled={saving || !addForm.warehouseId} loading={saving}>
              {t('common.save')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Edit modal */}
      <Dialog open={!!editProduct} onOpenChange={open => { if (!open) setEditProduct(null) }}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader><DialogTitle>{t('products.modal.editTitle')}</DialogTitle></DialogHeader>
          <div className="space-y-3 mt-2 max-h-[60vh] overflow-y-auto pr-1">
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-[13px] font-medium text-gray-700 dark:text-gray-300 mb-1">{t('products.modal.name')}</label>
                <input value={editForm.name} onChange={e => setEditForm(f => ({ ...f, name: e.target.value }))} className={inputCls} />
              </div>
              <div>
                <label className="block text-[13px] font-medium text-gray-700 dark:text-gray-300 mb-1">{t('products.modal.sku')}</label>
                <input value={editForm.sku} onChange={e => setEditForm(f => ({ ...f, sku: e.target.value }))} className={inputCls} />
              </div>
            </div>
            <div>
              <label className="block text-[13px] font-medium text-gray-700 dark:text-gray-300 mb-1">{t('products.modal.barcode')}</label>
              <div className="flex gap-2">
                <input value={editForm.barcode} onChange={e => setEditForm(f => ({ ...f, barcode: e.target.value }))} className={inputCls} inputMode="numeric" placeholder="4780000000000" />
                <button type="button" disabled={barcodeGenBusy} onClick={() => autoBarcode(code => setEditForm(f => ({ ...f, barcode: code })))}
                  className="h-9 shrink-0 rounded-lg bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-700 px-2.5 text-xs font-medium text-gray-600 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors disabled:opacity-50">
                  {t('products.modal.barcodeAuto')}
                </button>
              </div>
              {editProduct && (variantBarcodes.get(editProduct.id) ?? []).length > 0 && (
                <div className="mt-2 rounded-lg border border-gray-100 dark:border-gray-800 bg-gray-50 dark:bg-gray-800/50 px-3 py-2">
                  <p className="mb-1 text-[11.5px] text-gray-500 dark:text-gray-400">{t('products.modal.variantBarcodes')}</p>
                  <div className="space-y-0.5">
                    {(variantBarcodes.get(editProduct.id) ?? []).map(v => (
                      <p key={v.barcode} className="flex items-center justify-between gap-3 text-[12.5px]">
                        <span className="text-gray-600 dark:text-gray-300">{v.label || t('products.modal.variantMain')}</span>
                        <span className="font-mono tabular-nums text-gray-900 dark:text-gray-100">{v.barcode}</span>
                      </p>
                    ))}
                  </div>
                </div>
              )}
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-[13px] font-medium text-gray-700 dark:text-gray-300 mb-1">{t('products.modal.category')}</label>
                <select value={editForm.category} onChange={e => setEditForm(f => ({ ...f, category: e.target.value }))}
                  className="w-full h-9 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 text-sm text-gray-900 dark:text-gray-100 outline-none focus:border-gray-400 dark:focus:border-gray-500">
                  <option value="">{t('catalogAudit.noGroup')}</option>
                  {formGroupOptions(editForm.category).map(g => <option key={g} value={g}>{g}</option>)}
                </select>
              </div>
              {features.buy_price && (
                <div>
                  <label className="block text-[13px] font-medium text-gray-700 dark:text-gray-300 mb-1">
                    {t('products.modal.buyPrice')}{editForm.unit !== 'dona' ? ` / ${unitLabel(editForm.unit)}` : ''}
                  </label>
                  <NumberInput value={editForm.purchasePrice} onChange={e => setEditForm(f => ({ ...f, purchasePrice: e.target.value }))} className={inputCls} placeholder="0" />
                </div>
              )}
              <div>
                <label className="block text-[13px] font-medium text-gray-700 dark:text-gray-300 mb-1">
                  {features.buy_price ? t('products.modal.sellPrice') : stripStar(t('products.modal.price'))}{editForm.unit !== 'dona' ? ` / ${unitLabel(editForm.unit)}` : ''}
                </label>
                <NumberInput value={editForm.price} onChange={e => setEditForm(f => ({ ...f, price: e.target.value }))} className={inputCls} placeholder="0" />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-[13px] font-medium text-gray-700 dark:text-gray-300 mb-1">
                  {t('products.modal.minStock')}{editForm.unit !== 'dona' ? ` (${unitLabel(editForm.unit)})` : ''}
                </label>
                <input value={editForm.minStock} inputMode={isFractionalUnit(editForm.unit) ? 'decimal' : 'numeric'}
                  onChange={e => setEditForm(f => ({ ...f, minStock: cleanMinStock(e.target.value, f.unit) }))}
                  className={inputCls} placeholder="0" title={t('catalogAudit.minStockHint')} />
              </div>
              <div>
                <label className="block text-[13px] font-medium text-gray-700 dark:text-gray-300 mb-1">{t('products.table.status')}</label>
                <select value={editForm.status} onChange={e => setEditForm(f => ({ ...f, status: e.target.value as Product['status'] }))}
                  className="w-full h-9 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 text-sm text-gray-900 dark:text-gray-100 outline-none focus:border-gray-400 dark:focus:border-gray-500">
                  <option value="active">Faol</option>
                  <option value="inactive">Nofaol</option>
                </select>
              </div>
            </div>
            {colorStockOn && (
              <ColorMinStockFields colors={colorMins.colors} values={colorMins.values} setValue={colorMins.setValue} productMin={editForm.minStock} inputCls={inputCls} />
            )}
            <div>
              <label className="block text-[13px] font-medium text-gray-700 dark:text-gray-300 mb-1">{t('products.modal.warehouse')}</label>
              <select value={editForm.warehouseId} onChange={e => setEditForm(f => ({ ...f, warehouseId: e.target.value }))} className="w-full h-9 rounded-lg border border-gray-200 dark:border-gray-700 px-3 text-sm text-gray-900 dark:text-gray-100 bg-white dark:bg-gray-900 outline-none focus:border-gray-400 dark:focus:border-gray-500">
                <option value="">—</option>
                {pickerWarehouses.map(w => <option key={w.id} value={w.id}>{warehouseLabel(w)}</option>)}
              </select>
            </div>
            {unitColumn && (unitsOn || editForm.unit !== 'dona') && (
              <div>
                <label className="block text-[13px] font-medium text-gray-700 dark:text-gray-300 mb-1">{t('products.list.unit')}</label>
                <select value={editForm.unit} onChange={e => setEditForm(f => ({ ...f, unit: normalizeUnit(e.target.value) }))} className="w-full h-9 rounded-lg border border-gray-200 dark:border-gray-700 px-3 text-sm text-gray-900 dark:text-gray-100 bg-white dark:bg-gray-900 outline-none focus:border-gray-400 dark:focus:border-gray-500">
                  {RETAIL_UNITS.map(u => <option key={u} value={u}>{unitLabel(u)}</option>)}
                </select>
              </div>
            )}
            {packsOn && (
              <PackFields boxM2={editForm.boxM2} boxPcs={editForm.boxPcs}
                onChange={patch => setEditForm(f => ({ ...f, ...patch }))}
                labels={{ boxM2: t('settings.shop.tile.boxM2'), boxPcs: t('settings.shop.tile.boxPcs'), hint: packHint(editForm.boxM2, editForm.boxPcs, { box: t('settings.shop.tile.box'), pcs: t('settings.shop.tile.pcs') }) }} />
            )}
            {brandsOn && (
              <div>
                <label className="block text-[13px] font-medium text-gray-700 dark:text-gray-300 mb-1">{t('perfume.brand')}</label>
                <input list="product-brand-options-edit" value={editForm.brand} maxLength={100} onChange={e => setEditForm(f => ({ ...f, brand: e.target.value }))} className={inputCls} placeholder={t(isTileShop ? 'settings.shop.tile.exBrand' : 'perfume.brandPlaceholder')} />
                <datalist id="product-brand-options-edit">{brandOptions.map(b => <option key={b} value={b} />)}</datalist>
              </div>
            )}
            {sizesOn && (
              <SizeTypePicker value={editForm.sizeType} groupType={groupSizeType.get(editForm.category)} onChange={v => setEditForm(f => ({ ...f, sizeType: v }))} />
            )}
            {countriesOn && (
              <div>
                <label className="block text-[13px] font-medium text-gray-700 dark:text-gray-300 mb-1">{t('country.label')}</label>
                <CountrySelect value={editForm.country} onChange={v => setEditForm(f => ({ ...f, country: v }))} />
              </div>
            )}
            {aliasesOn && <AliasesInput value={editForm.aliases} onChange={v => setEditForm(f => ({ ...f, aliases: v }))} />}
            <div>
              <label className="block text-[13px] font-medium text-gray-700 dark:text-gray-300 mb-1">Tavsif</label>
              <textarea rows={2} value={editForm.description} onChange={e => setEditForm(f => ({ ...f, description: e.target.value }))}
                className="w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 py-2 text-sm text-gray-900 dark:text-gray-100 placeholder:text-gray-400 outline-none focus:border-gray-400 dark:focus:border-gray-500 resize-none transition-colors" />
            </div>
            <div>
              <label className="block text-[13px] font-medium text-gray-700 dark:text-gray-300 mb-1">{t('products.modal.image')}</label>
              {editImagePreview ? (
                <div className="relative inline-block">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={editImagePreview} alt="" className="h-24 w-32 rounded-lg object-cover border border-gray-200 dark:border-gray-700" />
                  <button type="button" onClick={() => setCrop({ src: editImagePreview, name: 'image.jpg', target: 'edit' })}
                    className="absolute bottom-1 left-1 inline-flex items-center gap-1 rounded-md bg-black/60 px-1.5 py-0.5 text-[11px] font-medium text-white hover:bg-black/75">
                    <Crop className="h-3 w-3" /> {t('imageCrop.edit')}
                  </button>
                  <button type="button" title={t('products.modal.imageRemove')} onClick={() => removeImage(setEditImageFile, setEditImagePreview)}
                    className="absolute -top-1.5 -right-1.5 flex h-5 w-5 items-center justify-center rounded-full bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-700 text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 shadow-sm transition-colors">
                    <X className="h-3 w-3" />
                  </button>
                </div>
              ) : (
                <label className="flex h-24 cursor-pointer flex-col items-center justify-center gap-1 rounded-lg border border-dashed border-gray-200 dark:border-gray-700 hover:border-gray-300 dark:hover:border-gray-600 transition-colors">
                  <ImagePlus className="h-5 w-5 text-gray-400" />
                  <span className="text-[11px] text-gray-400 dark:text-gray-500">{t('products.modal.imageHint')}</span>
                  <input type="file" accept="image/*" className="hidden" onChange={e => handleImageSelect(e, setEditImageFile, setEditImagePreview)} />
                </label>
              )}
            </div>
            {editProduct && bottlesEnabled && editForm.sizeType !== PIECE_SIZE_TYPE && !(!editForm.sizeType && groupSizeType.get(editForm.category) === PIECE_SIZE_TYPE) && <CompanionSection productId={editProduct.id} />}
            {(colorsEnabled || editForm.colors.length > 0) && (
            <div>
              <label className="block text-[13px] font-medium text-gray-700 dark:text-gray-300 mb-2">{t(isTileShop ? 'settings.shop.tile.colors' : 'products.modal.colors')}</label>
              <ColorPicker value={editForm.colors} onChange={colors => setEditForm(f => ({ ...f, colors }))} known={knownColors} />
              <p className="text-[11px] text-gray-400 dark:text-gray-500 mt-1.5">{t('products.modal.colorsHint')}</p>
            </div>
            )}
          </div>
          <DialogFooter className="mt-4">
            <Button variant="outline" onClick={() => setEditProduct(null)}>{t('common.cancel')}</Button>
            <Button onClick={saveEdit} disabled={saving || !editForm.warehouseId} loading={saving}>
              {t('products.modal.update')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ImportModal open={isImportOpen} onOpenChange={setIsImportOpen} onImported={fetchProducts} />

      <BarcodeModal product={barcodeProduct} open={!!barcodeProduct} onOpenChange={open => { if (!open) setBarcodeProduct(null) }} />

      {/* Delete confirmation */}
      <Dialog open={!!deleteTarget} onOpenChange={open => { if (!open && !deleting) setDeleteTarget(null) }}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <AlertTriangle className="h-4 w-4 text-red-500 dark:text-red-400" />
              {t('products.list.deleteTitle')}
            </DialogTitle>
          </DialogHeader>
          {deleteTarget && (
            <div className="mt-2 space-y-3">
              <p className="text-sm font-medium text-gray-900 dark:text-gray-100">{deleteTarget.name}</p>
              <p className="text-sm text-gray-600 dark:text-gray-400">{t('products.list.deleteConfirm')}</p>
              {(stockTotals.get(deleteTarget.id) ?? 0) > 0 && (
                <div className="flex items-start gap-2 rounded-lg bg-amber-50 dark:bg-amber-950/40 border border-amber-100 dark:border-amber-900 px-3 py-2.5">
                  <AlertTriangle className="h-4 w-4 text-amber-500 dark:text-amber-400 shrink-0 mt-0.5" />
                  <p className="text-[12px] text-amber-700 dark:text-amber-400">
                    {t('products.list.deleteStockWarning')}: {formatQty(stockTotals.get(deleteTarget.id))} {unitLabel(unitOf(deleteTarget))}
                  </p>
                </div>
              )}
            </div>
          )}
          <DialogFooter className="mt-4">
            <Button variant="outline" onClick={() => setDeleteTarget(null)} disabled={deleting}>{t('common.cancel')}</Button>
            <Button variant="destructive" onClick={executeDelete} disabled={deleting} loading={deleting}>{t('common.delete')}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <ImageCropDialog src={crop?.src ?? null} fileName={crop?.name} onCancel={cancelCrop} onDone={applyCrop} />
    </div>
  )
}
