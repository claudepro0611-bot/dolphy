'use client'

import { NumberInput } from '@/components/ui/NumberInput'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { localYmd } from '@/lib/utils/date'
import { Plus, Search, X, Download, PackageSearch, Printer, FileSpreadsheet } from 'lucide-react'
import Link from 'next/link'
import { toast } from '@/lib/toast'
import { branchAwareErrorKey, useWarehouseScope } from '@/lib/branchStock'
import { useActiveBranchId, useBranchFilter } from '@/lib/session/useBranch'
import { readPageCache, writePageCache } from '@/lib/pageCache'
import { useLocalStorage } from '@/hooks/useLocalStorage'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { DateRangeFilter, toYmd, type DateRangeValue } from '@/components/ui/date-range-filter'
import { DataTable, FilterSearchInput, RowActionButton, filterControlCls, toolbarExportCls, toolbarPrimaryCls, type DataTableColumn, type DataTableFilter } from '@/components/ui/data-table'
import { monthToDate } from '@/components/reports/ReportKit'
import { fetchAllRows } from '@/lib/supabase/helpers'
import { LabelPrintPanel, type PrintableLabel } from '@/components/barcode/LabelPrintPanel'
import { createClient } from '@/lib/supabase/client'
import { ProductPicker } from '@/components/kirim/ProductPicker'
import { FirmDocsLink } from '@/components/firm-links/LinkCards'
import { KirimImportDialog, useKirimImportText, type ImportReason, type KirimImportRow } from '@/components/kirim/KirimImportDialog'
import { KirimColumnMapDialog, autoKirimMap, normCell, type KirimMapResult } from '@/components/kirim/KirimColumnMapDialog'
import { formatDate } from '@/lib/utils/formatters'
import { cn } from '@/lib/utils'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { useSettings } from '@/lib/useSettings'
import { useCurrency } from '@/lib/currency/CurrencyContext'
import { moneyDigits, useBaseCurrency } from '@/lib/currency/base'
import type { StockInEntry, Product } from '@/lib/types'
import { type SizeType, getSizesForType, PER_ML_SIZE, NO_SIZE, isNoSize, sizeLabel, resolveSize, sizeKey, uniqueSizes } from '@/lib/sizes'
import { defaultSizeType, effectiveSizeType, sizesEnabled } from '@/lib/retail-profile'
import { isFractionalUnit, unitLabel, type RetailUnit } from '@/lib/units'
import { useProductUnits } from '@/lib/useProductUnits'
import type { WarehouseType } from '@/lib/warehouses'
import { SearchSelect } from '@/components/ui/SearchSelect'
import { SupplierFormDialog } from '@/components/suppliers/SupplierDialogs'
import { fetchListProductPricesUzs, fetchSuppliers, type Supplier } from '@/lib/suppliers'
import { confirmAction } from '@/lib/confirm'
import { useIsRetailAdmin } from '@/lib/retailDocActions'
import { cleanQtyInput, formatQty, parseQty, roundQty } from '@/lib/qty'
import { DateInput } from '@/components/ui/date-input'

const ITEMS_PER_PAGE = 50
/** Product column header in kirim Excel import (also the common misspelling "tavar"). */

const fieldCls = 'w-full h-11 rounded-lg border border-gray-200 dark:border-gray-700 px-3 text-sm text-gray-900 dark:text-gray-100 placeholder:text-gray-400 outline-none focus:border-emerald-400 focus:ring-2 focus:ring-emerald-100 dark:focus:ring-emerald-900/40 transition-colors'

function csvCell(value: string): string { return `"${value.replace(/"/g, '""')}"` }

interface ProductRow {
  id: string
  name: string
  sku: string | null
  category: string | null
  price: number
  description: string | null
  colors: string[] | null
  min_stock: number
  image_url: string | null
  status: 'active' | 'inactive'
  warehouse_id: string | null
  size_type?: string | null
  barcode?: string | null
}

function mapProduct(row: ProductRow): Product {
  return {
    id: row.id,
    name: row.name,
    sku: row.sku ?? '',
    barcode: row.barcode ?? '',
    category: row.category ?? '',
    price: Number(row.price),
    description: row.description ?? '',
    colors: row.colors ?? [],
    minStock: row.min_stock,
    imageUrl: row.image_url ?? '',
    status: row.status,
    warehouseId: row.warehouse_id ?? '',
    sizeType: (row.size_type as SizeType | null) ?? undefined,
  }
}

interface StockInRow {
  id: string; product_id: string; product_name: string; category: string | null
  size: string | null; color: string | null; quantity: number; unit_price: number
  total_amount: number; purchase_price: number; selling_price: number
  supplier: string | null; date: string; note: string | null
  product_size_id: string | null
  entry_type: string | null
  supplier_id?: string | null
}

/** Kirim shows stock bought from suppliers and opening stock; returns ('return') live in Qaytarishlar. */
type KirimEntryType = 'purchase' | 'opening'
type KirimEntry = StockInEntry & { entryType: KirimEntryType; supplierId: string }

interface WarehouseRow { id: string; name: string; type: WarehouseType; branch_id: string | null }

function mapStockIn(row: StockInRow): KirimEntry {
  return {
    id: row.id, productId: row.product_id, productName: row.product_name,
    category: row.category ?? '', size: row.size ?? '', color: row.color ?? '',
    quantity: row.quantity, unitPrice: Number(row.unit_price),
    totalAmount: Number(row.total_amount), purchasePrice: Number(row.purchase_price ?? 0),
    sellingPrice: Number(row.selling_price ?? 0), supplier: row.supplier ?? '',
    date: row.date, note: row.note ?? '',
    productSizeId: row.product_size_id ?? undefined,
    entryType: row.entry_type === 'opening' ? 'opening' : 'purchase',
    supplierId: row.supplier_id ?? '',
  }
}

interface ProductSizeLookupRow { id: string; product_id: string; size: string; color: string | null; barcode: string | null; warehouse_id: string | null; selling_price: number | null }

// ─── Product name multi-select filter ──────────────────────────────────────

function ProductMultiSelect({
  names, selected, onChange,
}: { names: string[]; selected: string[]; onChange: (names: string[]) => void }) {
  const { t } = useLanguage()
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState('')
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    function handler(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [])

  const filtered = names.filter(n => n.toLowerCase().includes(search.toLowerCase()))

  function toggle(name: string) {
    onChange(selected.includes(name) ? selected.filter(x => x !== name) : [...selected, name])
  }

  return (
    <div className="relative" ref={ref}>
      <button type="button" onClick={() => setOpen(o => !o)}
        className={`flex h-9 items-center gap-2 rounded-lg border px-3 text-[13px] font-medium transition-colors ${selected.length ? 'bg-indigo-600 dark:bg-indigo-500 shadow-sm border-indigo-600 dark:border-indigo-500 text-white' : 'border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 text-gray-600 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-800'}`}>
        {t('kirim.productFilter')}
        {selected.length > 0 && <span className="flex h-5 min-w-5 items-center justify-center rounded-full bg-gray-100 dark:bg-gray-800 px-1 text-[11px] font-semibold text-gray-900 dark:text-gray-100">{selected.length}</span>}
      </button>
      {open && (
        <div className="absolute z-30 mt-1.5 w-72 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 p-2 shadow-lg">
          <div className="relative mb-2">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-gray-400" />
            <input autoFocus value={search} onChange={e => setSearch(e.target.value)}
              placeholder={t('kirim.productSearchPlaceholder')}
              className="h-8 w-full rounded-md border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 pl-8 pr-2 text-[13px] text-gray-900 dark:text-gray-100 outline-none focus:border-gray-400 dark:focus:border-gray-500 transition-colors" />
          </div>
          <div className="max-h-60 space-y-0.5 overflow-y-auto">
            {filtered.length === 0 ? (
              <p className="px-2 py-3 text-center text-[12px] text-gray-400">{t('kirim.notFound')}</p>
            ) : filtered.map(name => (
              <label key={name} className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-[13px] text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800">
                <input type="checkbox" checked={selected.includes(name)} onChange={() => toggle(name)} className="h-3.5 w-3.5 rounded border-gray-300 dark:border-gray-600" />
                <span className="truncate">{name}</span>
              </label>
            ))}
          </div>
          {selected.length > 0 && (
            <button type="button" onClick={() => onChange([])}
              className="mt-2 w-full rounded-md py-1.5 text-center text-[12px] text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-800 hover:text-gray-600 dark:hover:text-gray-300 transition-colors">
              {t('kirim.clearSelection')}
            </button>
          )}
        </div>
      )}
    </div>
  )
}


const emptyForm = {
  warehouseId: '',
  productId: '',
  datetime: '',
  supplier: '',
  supplierId: '',
  note: '',
  purchasePrice: '',
  markup: '',
  entryType: 'purchase' as KirimEntryType,
}

type MarkupType = 'percent' | 'amount'

// Selling price from purchase price + markup, given either as a percentage of
// the purchase price or as a fixed so'm amount added on top.
/** Money as this firm keeps it: whole so'm, dollars with cents. */
const roundMoney = (v: number) => Math.round(v * 10 ** moneyDigits()) / 10 ** moneyDigits()

/** A typed price: digits, and for a dollar firm one decimal point with cents. */
const priceInput = (v: string) => moneyDigits()
  ? v.replace(',', '.').replace(/[^\d.]/g, '').replace(/(\..*)\./g, '$1').replace(/(\.\d\d)\d+/, '$1')
  : v.replace(/\D/g, '')

function computeSellingPrice(purchasePrice: number, markup: number, type: MarkupType): number {
  return roundMoney(type === 'percent' ? purchasePrice * (1 + markup / 100) : purchasePrice + markup)
}

interface MatrixColumn { id: string; size: string; price: string }

export function KirimPageView({ openingOnly = false }: { openingOnly?: boolean }) {
  // The purchase-price error shows once the field was left empty, not on an untouched form.
  const { t, language } = useLanguage()
  const { settings: companySettings } = useSettings()
  // Sozlamalar -> Do'kon turi; old entries that do carry a color stay readable via CSV.
  const colorsEnabled = companySettings.retail.colors
  // Size module off (food profile): one quantity per product (and color), no size grid.
  const sizesOn = sizesEnabled(companySettings.retail)
  const unitsOn = companySettings.retail.units
  // products.unit (dona / kg / l ...), 'dona' until migration 20261123000003.
  const { unitOf: productUnitOf } = useProductUnits()
  const { formatPrice } = useCurrency()
  const isUsd = useBaseCurrency() === 'USD'
  const [entries, setEntries] = useState<KirimEntry[]>([])
  const importFileRef = useRef<HTMLInputElement>(null)
  const [importing, setImporting] = useState(false)
  const [products, setProducts] = useState<Product[]>([])
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [categoryToSizeType, setCategoryToSizeType] = useState<Map<string, SizeType>>(new Map())
  const [warehouses, setWarehouses] = useState<WarehouseRow[]>([])
  const [sizeLookup, setSizeLookup] = useState<ProductSizeLookupRow[]>([])
  const applyBranch = useBranchFilter()
  const { scope: scopeWarehouses, groupByBranch, label: warehouseLabel, multiBranch } = useWarehouseScope()

  // Date range is applied in the query and rows are read page by page
  // (fetchAllRows), so a long history is never cut off at the 1000-row limit.
  const [range, setRange] = useState<DateRangeValue | null>(monthToDate)
  const activeBranchKey = useActiveBranchId() ?? ''
  const fetchEntries = useCallback(async () => {
    // Rows per period + branch: shown at once on return, refreshed in the background.
    const cacheKey = `kirim|${range?.from ?? ''}|${range?.to ?? ''}|${activeBranchKey}`
    const cached = readPageCache<KirimEntry[]>(cacheKey)
    if (cached) { setEntries(cached); setLoading(false) } else setLoading(true)
    const supabase = createClient()
    const { data, error } = await fetchAllRows<StockInRow>((from, to) => {
      let q = applyBranch(supabase.from('stock_in_entries')
        .select('id, product_id, product_name, category, size, color, quantity, unit_price, total_amount, purchase_price, selling_price, supplier, supplier_id, date, note, product_size_id, entry_type'))
        .in('entry_type', ['purchase', 'opening'])
      if (range) q = q.gte('date', range.from).lte('date', `${range.to}T23:59:59`)
      return q.order('id').range(from, to) as unknown as PromiseLike<{ data: StockInRow[] | null; error: unknown }>
    })
    if (error) toast.error(t('common.error'))
    else { const list = data.map(mapStockIn); setEntries(list); writePageCache(cacheKey, list) }
    setLoading(false)
  }, [t, applyBranch, range, activeBranchKey])

  // Backs the per-row "print labels" action: resolves a stock_in_entries
  // row to its product_sizes row (for the barcode) via product_size_id
  // first, falling back to a product_id+size+color match for legacy
  // entries saved before that column existed.
  const fetchSizeLookup = useCallback(async () => {
    const supabase = createClient()
    const { data } = await fetchAllRows((from, to) => applyBranch(supabase.from('product_sizes').select('id, product_id, size, color, barcode, warehouse_id, selling_price')).order('id').range(from, to))
    setSizeLookup(data as ProductSizeLookupRow[])
  }, [applyBranch])

  const fetchProducts = useCallback(async () => {
    const supabase = createClient()
    const [{ data: prodData, error: prodErr }, { data: groupData, error: groupErr }, { data: whData, error: whErr }] = await Promise.all([
      fetchAllRows((from, to) => supabase.from('products').select('*').order('name').order('id').range(from, to)),
      supabase.from('product_groups').select('name, size_type'),
      supabase.from('warehouses').select('id, name, type, branch_id'),
    ])
    if (prodErr || whErr) { toast.error(t('common.error')); return }
    if (groupErr) console.error('[Sizes] product_groups fetch error (size_type column missing? Run migration):', groupErr.message)
    setProducts((prodData as ProductRow[]).map(mapProduct))
    productBuy.current = new Map((prodData as unknown as { id: string; purchase_price?: number | null }[]).map(r => [r.id, Number(r.purchase_price ?? 0)]))
    const map = new Map<string, SizeType>()
    for (const g of (groupData ?? []) as { name: string; size_type: string | null }[]) {
      map.set(g.name, (g.size_type as SizeType) ?? 'clothing')
    }
    setCategoryToSizeType(map)
    setWarehouses((whData ?? []) as WarehouseRow[])
  }, [t])

  useEffect(() => { fetchEntries(); fetchProducts(); fetchSizeLookup() }, [fetchEntries, fetchProducts, fetchSizeLookup])

  // Supplier directory for the kirim form's picker.
  const [suppliers, setSuppliers] = useState<Supplier[]>([])
  const [supplierFormOpen, setSupplierFormOpen] = useState(false)
  const loadSuppliers = useCallback(async () => { setSuppliers(await fetchSuppliers(createClient())) }, [])
  useEffect(() => { loadSuppliers() }, [loadSuppliers])

  // Filters
  const [selectedNames, setSelectedNames] = useState<string[]>([])
  const [categoryFilter, setCategoryFilter] = useState('all')
  const [supplierFilter, setSupplierFilter] = useState('all')
  const [typeFilter, setTypeFilter] = useState<'all' | KirimEntryType>(openingOnly ? 'opening' : 'all')
  const [search, setSearch] = useState('')
  const [deletingId, setDeletingId] = useState<string | null>(null)

  // Add modal
  const [isAddOpen, setIsAddOpen] = useState(false)
  const [addStep, setAddStep] = useState<'form' | 'done'>('form')
  const [form, setForm] = useState(emptyForm)
  const [markupType, setMarkupType] = useLocalStorage<MarkupType>('kirim-markup-type', 'percent')
  const [columns, setColumns] = useState<MatrixColumn[]>([])
  const [cellQty, setCellQty] = useState<Record<string, string>>({})
  const colIdRef = useRef(0)
  const [savedCount, setSavedCount] = useState(0)
  // Labels for the receipt just saved (copies = quantity received).
  const [savedLabels, setSavedLabels] = useState<{ labels: PrintableLabel[]; copies: Record<string, number> } | null>(null)
  const [labelsOpen, setLabelsOpen] = useState(false)
  const [savedQty, setSavedQty] = useState(0)

  function resetMatrix() {
    colIdRef.current = 1
    setColumns([{ id: 'col-1', size: '', price: '' }])
    setCellQty({})
  }

  function closeAddModal() {
    setIsAddOpen(false)
    setSavedLabels(null)
    setLabelsOpen(false)
    setAddStep('form')
    setForm(emptyForm)
    resetMatrix()
    setSavedCount(0)
  }

  function addColumn() {
    const id = `col-${++colIdRef.current}`
    setColumns(prev => [...prev, { id, size: '', price: '' }])
  }

  function removeColumn(id: string) {
    setColumns(prev => prev.filter(c => c.id !== id))
    setCellQty(prev => {
      const next = { ...prev }
      for (const key of Object.keys(next)) if (key.endsWith(`::${id}`)) delete next[key]
      return next
    })
  }

  function setColumnSize(id: string, size: string) {
    setColumns(prev => prev.map(c => (c.id === id ? { ...c, size } : c)))
  }

  // One click: a column for every size of the set that is not on the grid yet.
  function addAllSizes(sizes: string[]) {
    setColumns(prev => {
      const have = new Set(prev.map(c => sizeKey(c.size)).filter(Boolean))
      const kept = prev.filter(c => c.size)
      const added = sizes.filter(sz => !have.has(sizeKey(sz))).map(sz => ({ id: `col-${++colIdRef.current}`, size: sz, price: '' }))
      const next = [...kept, ...added]
      return next.length ? next : prev
    })
  }


  function cellKey(color: string, colId: string): string {
    return `${color}::${colId}`
  }

  function setCell(color: string, colId: string, value: string) {
    setCellQty(prev => ({ ...prev, [cellKey(color, colId)]: cleanCellQty(value) }))
  }

  // Only the active branch's warehouses (owner on "All branches": every
  // warehouse, grouped and labelled by branch when multi-branch).
  const branchWarehouses = useMemo(() => groupByBranch(scopeWarehouses(warehouses)), [warehouses, scopeWarehouses, groupByBranch])
  const activeWarehouse = useMemo(() => branchWarehouses.find(w => w.id === form.warehouseId), [branchWarehouses, form.warehouseId])
  // products.warehouse_id (set on the product itself, mahsulotlar/page.tsx)
  // is the source of truth for which warehouse a product belongs to —
  // matching product category to warehouse type was the old, broken
  // approach (see the warehouses migration for that incident writeup).
  // Legacy products with no warehouse assigned show up under every
  // warehouse (flagged with a muted badge in ProductPicker) rather
  // than being hidden, so they can still be stocked in and then fixed.
  //
  // Multi-branch: the catalog is shared, products.warehouse_id is only a
  // "home warehouse" hint, so a product is also pickable in any warehouse
  // of the same type (another branch's clothing warehouse etc.) and in a
  // warehouse it is already stocked in. Single-branch keeps the strict rule.
  const warehouseProducts = useMemo(() => {
    if (!activeWarehouse) return []
    if (!multiBranch) return products.filter(p => !p.warehouseId || p.warehouseId === activeWarehouse.id)
    const typeById = new Map(warehouses.map(w => [w.id, w.type]))
    const stockedHere = new Set(sizeLookup.filter(r => r.warehouse_id === activeWarehouse.id).map(r => r.product_id))
    return products.filter(p =>
      !p.warehouseId
      || p.warehouseId === activeWarehouse.id
      || typeById.get(p.warehouseId) === activeWarehouse.type
      || stockedHere.has(p.id))
  }, [products, activeWarehouse, multiBranch, warehouses, sizeLookup])
  const uniqueNames = useMemo(() => Array.from(new Set(products.map(p => p.name))).sort(), [products])
  const categoryOptions = useMemo(() => Array.from(new Set(products.map(p => p.category))).sort(), [products])
  const supplierOptions = useMemo(() => Array.from(new Set(entries.map(e => e.supplier).filter(Boolean))).sort(), [entries])

  const filtered = useMemo(() => {
    let list = entries
    if (selectedNames.length) list = list.filter(e => selectedNames.includes(e.productName))
    if (categoryFilter !== 'all') list = list.filter(e => e.category === categoryFilter)
    if (supplierFilter !== 'all') list = list.filter(e => e.supplier === supplierFilter)
    if (typeFilter !== 'all') list = list.filter(e => e.entryType === typeFilter)
    if (search.trim()) {
      const q = search.trim().toLowerCase()
      list = list.filter(e => e.productName.toLowerCase().includes(q) || e.supplier.toLowerCase().includes(q) || e.note.toLowerCase().includes(q))
    }
    return [...list].sort((a, b) => b.date.localeCompare(a.date))
  }, [entries, selectedNames, categoryFilter, supplierFilter, typeFilter, search])

  function clearAllFilters() {
    setRange(null)
    setSelectedNames([]); setCategoryFilter('all'); setSupplierFilter('all'); setTypeFilter('all')
    setSearch('')
  }

  // Size column only while some row has a real size (food shops: never).
  const showSizeColumn = sizesOn || entries.some(e => !isNoSize(e.size))
  const entryUnitLabel = (e: KirimEntry) => unitLabel(productUnitOf(e.productId), language)

  const typeText = (e: KirimEntry) => t(e.entryType === 'opening' ? 'kirimEntry.opening' : 'kirimEntry.purchase')
  const fmtNum = (n: number) => new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 3 }).format(n)

  const tableColumns: DataTableColumn<KirimEntry>[] = [
    { id: 'date', label: t('kirim.table.date'), render: e => formatDate(e.date), sortValue: e => e.date, className: 'tabular-nums whitespace-nowrap text-gray-500 dark:text-gray-400' },
    { id: 'product', label: t('kirim.table.productName'), render: e => e.productName, sortValue: e => e.productName, maxWidth: 260, hideable: false, className: 'font-medium text-gray-900 dark:text-gray-100' },
    { id: 'category', label: t('kirim.table.category'), render: e => e.category || '—', sortValue: e => e.category, className: 'text-gray-500 dark:text-gray-400' },
    ...(showSizeColumn ? [{ id: 'size', label: t('kirim.table.size'), render: (e: KirimEntry) => sizeLabel(e.size) || '—', sortValue: (e: KirimEntry) => e.size }] : []),
    ...(colorsEnabled ? [{ id: 'color', label: t('kirim.table.color'), render: (e: KirimEntry) => e.color || '—', sortValue: (e: KirimEntry) => e.color }] : []),
    {
      id: 'quantity', label: t('kirim.table.quantity'), align: 'right', render: e => `${fmtNum(e.quantity)} ${entryUnitLabel(e)}`, sortValue: e => e.quantity, className: 'tabular-nums whitespace-nowrap text-gray-900 dark:text-gray-100',
      // Units are only summed when every row shares one (no "3 dona + 2 kg").
      sum: list => {
        const total = formatQty(list.reduce((s, e) => s + Number(e.quantity), 0))
        const labels = new Set(list.map(entryUnitLabel))
        return labels.size === 1 ? `${total} ${[...labels][0]}` : total
      },
    },
    { id: 'purchasePrice', label: t('kirim.table.purchasePrice'), align: 'right', render: e => formatPrice(e.purchasePrice), sortValue: e => e.purchasePrice, className: 'tabular-nums text-gray-500 dark:text-gray-400' },
    { id: 'sellingPrice', label: t('kirim.table.sellingPrice'), align: 'right', render: e => formatPrice(e.sellingPrice), sortValue: e => e.sellingPrice, className: 'tabular-nums text-gray-500 dark:text-gray-400' },
    {
      id: 'profit', label: t('kirim.table.profit'), align: 'right', defaultVisible: false, render: e => formatPrice((e.sellingPrice - e.purchasePrice) * e.quantity),
      sortValue: e => (e.sellingPrice - e.purchasePrice) * e.quantity, className: 'tabular-nums text-emerald-600 dark:text-emerald-400',
      sum: list => formatPrice(list.reduce((s, e) => s + (e.sellingPrice - e.purchasePrice) * e.quantity, 0)),
    },
    { id: 'total', label: t('kirim.table.total'), align: 'right', render: e => formatPrice(e.totalAmount), sortValue: e => e.totalAmount, className: 'tabular-nums font-medium text-gray-900 dark:text-gray-100', sum: list => formatPrice(list.reduce((s, e) => s + e.totalAmount, 0)) },
    { id: 'supplier', label: t('kirim.table.supplier'), render: e => e.supplier || '—', sortValue: e => e.supplier, maxWidth: 200 },
    {
      id: 'type', label: t('kirimEntry.type'), sortValue: typeText, title: typeText,
      render: e => (
        <span className={cn('rounded-full px-2 py-0.5 text-xs', e.entryType === 'opening'
          ? 'bg-amber-100 text-amber-700 dark:bg-amber-500/10 dark:text-amber-400'
          : 'bg-gray-100 text-gray-700 dark:bg-gray-800 dark:text-gray-300')}>{typeText(e)}</span>
      ),
    },
    { id: 'note', label: t('kirim.table.note'), render: e => e.note || '—', sortValue: e => e.note, maxWidth: 220, defaultVisible: false, className: 'text-gray-500 dark:text-gray-400' },
  ]

  const tableFilters: DataTableFilter[] = [
    { id: 'date', label: t('kirim.dateLabel'), render: () => <DateRangeFilter value={range} onChange={setRange} className="w-full" /> },
    { id: 'product', label: t('kirim.productFilter'), render: () => <ProductMultiSelect names={uniqueNames} selected={selectedNames} onChange={setSelectedNames} /> },
    {
      id: 'category', label: t('kirim.table.category'), render: () => (
        <select value={categoryFilter} onChange={e => setCategoryFilter(e.target.value)} className={filterControlCls}>
          <option value="all">{t('kirim.allCategories')}</option>
          {categoryOptions.map(c => <option key={c} value={c}>{c}</option>)}
        </select>
      ),
    },
    {
      id: 'supplier', label: t('kirim.table.supplier'), render: () => (
        <select value={supplierFilter} onChange={e => setSupplierFilter(e.target.value)} className={filterControlCls}>
          <option value="all">{t('kirim.allSuppliers')}</option>
          {supplierOptions.map(s => <option key={s} value={s}>{s}</option>)}
        </select>
      ),
    },
    ...(openingOnly ? [] : [{
      id: 'type', label: t('kirimEntry.type'), render: () => (
        <select value={typeFilter} onChange={e => setTypeFilter(e.target.value as 'all' | KirimEntryType)} className={filterControlCls}>
          <option value="all">{t('dataTable.all')}</option>
          <option value="purchase">{t('kirimEntry.purchase')}</option>
          <option value="opening">{t('kirimEntry.opening')}</option>
        </select>
      ),
    }]),
    { id: 'search', label: t('dataTable.search'), wide: true, render: () => <FilterSearchInput value={search} onChange={setSearch} placeholder={t('header.searchPlaceholder')} /> },
  ]


  // Dilbah model (migration 20261124000003): the supplier's price list gives the
  // purchase price — filled when a product is picked and the price is still empty.
  const supplierListId = suppliers.find(s => s.id === form.supplierId)?.priceListId ?? null
  const [supplierPrices, setSupplierPrices] = useState<Map<string, number>>(new Map())
  useEffect(() => {
    if (!supplierListId) { setSupplierPrices(new Map()); return }
    let cancelled = false
    fetchListProductPricesUzs(createClient(), supplierListId).then(m => { if (!cancelled) setSupplierPrices(m ?? new Map()) })
    return () => { cancelled = true }
  }, [supplierListId])
  // Once per product + supplier, so clearing the field to retype is not undone.
  const listFilledFor = useRef('')
  const productBuy = useRef(new Map<string, number>())
  useEffect(() => {
    const key = `${form.productId}|${supplierListId ?? ''}`
    if (!form.productId || listFilledFor.current === key) return
    // The supplier's price list first, else the product's own purchase price.
    const p = supplierPrices.get(form.productId) ?? productBuy.current.get(form.productId)
    if (p === undefined || !(p > 0)) return
    listFilledFor.current = key
    setForm(prev => (prev.purchasePrice ? prev : { ...prev, purchasePrice: String(roundMoney(p)) }))
  }, [form.productId, supplierListId, supplierPrices])

  const selectedProduct = warehouseProducts.find(p => p.id === form.productId)
  const colorRows = selectedProduct?.colors.length ? selectedProduct.colors : ['']
  // Variants the product already has (any warehouse / branch).
  const selectedVariants = selectedProduct ? sizeLookup.filter(r => r.product_id === selectedProduct.id) : []
  // No size grid when the firm switched sizes off, or when the product's
  // existing variants are all size-less ('-', e.g. Tolaganov's goods) - so a
  // product without a group never silently gets a second 'M' variant.
  // A product that already has real sizes keeps its grid even after the shop
  // switched sizes off (switching profile never hides or forks stock).
  const hasSizedVariant = selectedVariants.some(r => !isNoSize(r.size))
  const noSize = !!selectedProduct && (sizesOn ? (selectedVariants.length > 0 && !hasSizedVariant) : !hasSizedVariant)
  // Group size type; a product without a group falls back to the first
  // size type the shop allows (clothing for legacy firms).
  const fallbackSizeType: SizeType = defaultSizeType(companySettings.retail)
  // The product's own size set (ustki kiyim / shim / oyoq kiyim) wins over its group's.
  const productSizeType = selectedProduct?.sizeType
  // Types the shop does not use are skipped (tile shop: a group on the 'clothing' default still offers 60x60 ...).
  const activeSizeType = selectedProduct ? effectiveSizeType(companySettings.retail, productSizeType, categoryToSizeType.get(selectedProduct.category)) : fallbackSizeType
  // Offered sizes: the set of the size type plus every size this product
  // already has (jeans 29-38, suits 48-62, 2XL ...); any other size can be typed.
  // Sizes are matched by key (XXL = 2XL): a size the product already has keeps
  // its stored spelling, so a restock never forks one size into two variants.
  const existingSizes = selectedVariants.map(r => r.size).filter(sz => sz && !isNoSize(sz) && sz !== PER_ML_SIZE)
  const presetSizes = getSizesForType(activeSizeType).map(sz => resolveSize(sz, existingSizes))
  const activeSizes = uniqueSizes([...existingSizes, ...presetSizes])
  // Perfume (volume) is stocked per ml: a single fixed '1 ml' column.
  const isVolume = !noSize && activeSizeType === 'volume'
  const matrixColumns: MatrixColumn[] = noSize
    ? [{ id: 'one', size: NO_SIZE, price: '' }]
    : isVolume ? [{ id: 'ml', size: PER_ML_SIZE, price: '' }] : columns
  const selectedUnit: RetailUnit = selectedProduct ? productUnitOf(selectedProduct.id) : 'dona'
  const selectedUnitLabel = unitLabel(selectedUnit, language)
  // Firms using units: piece-like units (dona, g, ml, qadoq) take whole
  // numbers, kg / l / m up to 3 decimals. Firms without the units module keep
  // the old free decimal input.
  const allowFraction = !unitsOn || isFractionalUnit(selectedUnit)
  function cleanCellQty(v: string): string {
    const c = cleanQtyInput(v)
    return allowFraction ? c : c.replace(/\..*$/, '')
  }
  // Per-unit suffix for the price labels ("1 kg uchun"); '' for pieces.
  const perUnitText = noSize && selectedUnit !== 'dona'
    ? t('kirim.matrix.perUnit').replace('{unit}', selectedUnitLabel)
    : isVolume ? t('kirim.matrix.perMl') : ''

  // Current selling price of a variant (active warehouse first, then any
  // branch, then the catalog price). Used when the markup is left empty so a
  // restock never resets the price to the purchase cost.
  function currentSellingPrice(size: string, color: string): number {
    if (!selectedProduct) return 0
    const same = selectedVariants.filter(r => r.size === size && (r.color ?? '') === color && Number(r.selling_price) > 0)
    const here = same.find(r => r.warehouse_id === form.warehouseId)
    const price = Number((here ?? same[0])?.selling_price ?? 0)
    return price > 0 ? price : selectedProduct.price
  }
  const markupBlank = form.markup.trim() === ''
  function entrySellingPrice(size: string, color: string, purchasePrice: number): number {
    if (!markupBlank) return computeSellingPrice(purchasePrice, Number(form.markup) || 0, markupType)
    const cur = currentSellingPrice(size, color)
    return cur > 0 ? cur : purchasePrice
  }
  const previewSellingPrice = markupBlank
    ? entrySellingPrice(matrixColumns[0]?.size || NO_SIZE, colorRows[0] ?? '', Number(form.purchasePrice) || 0)
    : computeSellingPrice(Number(form.purchasePrice) || 0, Number(form.markup) || 0, markupType)

  // "3 qator · jami 9 dona": lines saved and the units they carry (the old
  // "3 ta" read as 3 pieces when 9 had arrived).
  function linesText(lines: number, qty: number): string {
    return t('catalogAudit.savedLines')
      .replace('{lines}', String(lines))
      .replace('{qty}', formatQty(qty))
      .replace('{unit}', selectedUnitLabel)
  }
  // Live totals of the matrix being filled in (quantity and purchase sum).
  const formLines = colorRows.flatMap(color => matrixColumns
    .filter(col => col.size)
    .map(col => roundQty(parseQty(cellQty[cellKey(color, col.id)] || '0') || 0))
    .filter(q => q > 0))
  const formTotalQty = roundQty(formLines.reduce((sum, q) => sum + q, 0))
  const formTotalSum = roundMoney(formTotalQty * (Number(form.purchasePrice) || 0))

  async function addEntry() {
    if (!form.warehouseId) {
      toast.error('Ombor tanlanishi shart')
      return
    }
    const product = warehouseProducts.find(p => p.id === form.productId)
    if (!product || !activeWarehouse) return

    const purchasePrice = Number(form.purchasePrice) || 0

    // Matrix cells: empty and 0 are both treated as "skip". Columns with no
    // size picked are skipped too.
    const entries = []
    for (const color of colorRows) {
      for (const col of matrixColumns) {
        if (!col.size) continue
        const size = noSize || isVolume ? col.size : resolveSize(col.size, existingSizes)
        const qty = roundQty(parseQty(cellQty[cellKey(color, col.id)] || '0') || 0)
        if (!(qty > 0)) continue
        // Empty markup keeps the variant's current selling price.
        const entryPrice = entrySellingPrice(size, color, purchasePrice)
        entries.push({
          product_id: product.id,
          product_name: product.name,
          category: product.category,
          size,
          color,
          quantity: qty,
          purchase_price: purchasePrice,
          selling_price: entryPrice,
          warehouse_id: activeWarehouse.id,
          supplier: form.entryType === 'opening' ? '' : (suppliers.find(s => s.id === form.supplierId)?.name ?? form.supplier).trim(),
          supplier_id: form.entryType === 'opening' ? null : form.supplierId || null,
          entry_type: form.entryType,
          date: form.datetime ? `${form.datetime}:00` : localYmd(),
          note: form.note.trim(),
        })
      }
    }

    if (!form.productId || entries.length === 0) {
      toast.error(t('kirim.toasts.requiredError'))
      return
    }

    setSaving(true)
    const supabase = createClient()
    const { error } = await supabase.rpc('stock_in', { p_entries: entries })

    setSaving(false)
    if (error) { toast.error(t(branchAwareErrorKey(error.message))); return }
    const totalSaved = roundQty(entries.reduce((sum, e) => sum + e.quantity, 0))
    toast.success(`${t('kirim.toasts.addSuccess')}: ${linesText(entries.length, totalSaved)}`)

    setSavedCount(entries.length)
    setSavedQty(totalSaved)
    // Labels of what came in: the variant rows of this warehouse (stock_in has
    // just given new sized variants their barcode), one copy per piece.
    const { data: rows } = await supabase.from('product_sizes')
      .select('id, size, color, barcode, selling_price')
      .eq('product_id', product.id).eq('warehouse_id', activeWarehouse.id)
    const byKey = new Map(((rows ?? []) as { id: string; size: string; color: string | null; barcode: string | null; selling_price: number | null }[])
      .map(r => [`${r.size}::${r.color ?? ''}`, r]))
    const labels: PrintableLabel[] = []
    const copies: Record<string, number> = {}
    for (const e of entries) {
      const r = byKey.get(`${e.size}::${e.color}`)
      if (!r) continue
      labels.push({
        key: r.id, productName: product.name,
        variant: [e.color, isNoSize(e.size) ? '' : e.size].filter(Boolean).join(' / '),
        price: Number(r.selling_price) || e.selling_price, barcode: product.barcode || r.barcode || '',
      })
      copies[r.id] = Math.max(1, Math.round(e.quantity))
    }
    setSavedLabels(labels.length ? { labels, copies } : null)
    setAddStep('done')
    fetchEntries()
    // The rows just inserted by stock_in may include product_sizes that
    // didn't exist before this save (new size/color combo, or a barcode
    // the RPC just auto-generated) — sizeLookup was only ever populated
    // once on mount, so it must be refreshed or the print-labels button
    // for these brand-new entries stays disabled until a full page reload.
    fetchSizeLookup()
  }

  // Excel import: parse -> preview dialog (KirimImportDialog) -> one stock_in call.
  const [importRows, setImportRows] = useState<KirimImportRow[] | null>(null)
  const importAdmin = useIsRetailAdmin()
  const importText = useKirimImportText()
  const [importSaving, setImportSaving] = useState(false)
  // Step 1: the raw sheet, shown in KirimColumnMapDialog where the user says
  // which column is what; step 2 (buildImportRows) checks every row.
  const [importData, setImportData] = useState<unknown[][] | null>(null)

  async function importKirimFile(file: File) {
    setImporting(true)
    try {
      const XLSX = await import('xlsx')
      // cellDates off: dates come as Excel serial numbers (no timezone shift).
      const wb = XLSX.read(await file.arrayBuffer(), { type: 'array' })
      const sheet = wb.Sheets[wb.SheetNames[0]]
      if (!sheet) { toast.error(t('bulkKirim.emptyFile')); return }
      const data = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, defval: '', raw: true })
      if (!data.some(r => r.some(v => String(v ?? '').trim()))) { toast.error(t('bulkKirim.emptyFile')); return }
      // Per-firm setting: the user maps the columns; otherwise headers decide.
      if (companySettings.retail.kirimColumnMap) { setImportData(data); return }
      const map = autoKirimMap(data)
      if (!map) { toast.error(importText.noHeader); return }
      setImporting(false)
      await buildImportRows(data, map)
    } catch {
      toast.error(t('prodDilbah.importError'))
    } finally { setImporting(false) }
  }

  async function buildImportRows(data: unknown[][], map: KirimMapResult) {
    setImportData(null)
    setImporting(true)
    try {
      const XLSX = await import('xlsx')
      const norm = normCell
      const { headerIndex, cols } = map
      // Columns chosen by the user; an unmapped column is -1 (read as empty).
      const num = (v: unknown) => {
        if (typeof v === 'number') return v
        let s = String(v ?? '').replace(/[\s\u00a0]/g, '')
        if (!s) return NaN
        s = s.includes(',') && s.includes('.') ? s.replace(/,/g, '') : s.replace(',', '.')
        return Number(s)
      }
      const pad = (n: number) => String(n).padStart(2, '0')
      const ymd = (y: number, m: number, d: number) => {
        if (y < 100) y += 2000
        if (!(m >= 1 && m <= 12 && d >= 1 && d <= 31 && y >= 2000 && y <= 2100)) return ''
        const dt = new Date(y, m - 1, d)
        return dt.getMonth() === m - 1 ? `${y}-${pad(m)}-${pad(d)}` : ''
      }
      const parseDate = (raw: unknown): string => {
        if (typeof raw === 'number') {
          const d = XLSX.SSF.parse_date_code(raw)
          return d ? ymd(d.y, d.m, d.d) : ''
        }
        const s = String(raw ?? '').trim()
        let m = s.match(/^(\d{4})[-./](\d{1,2})[-./](\d{1,2})/)
        if (m) return ymd(+m[1], +m[2], +m[3])
        m = s.match(/^(\d{1,2})[-./](\d{1,2})[-./](\d{2}|\d{4})(?!\d)/)
        if (m) return ymd(+m[3], +m[2], +m[1])
        return ''
      }
      // Same window as retail_check_doc_date: owner/admin 31 days back, staff 1; at most tomorrow.
      const today = localYmd()
      const shift = (days: number) => { const d = new Date(`${today}T00:00:00`); d.setDate(d.getDate() + days); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` }
      // Firm setting docBackdateUnlimited: owner / admin any past date (as retail_check_doc_date).
      const minDate = importAdmin && companySettings.retail.docBackdateUnlimited ? '0000-01-01' : shift(importAdmin ? -31 : -1)
      const maxDate = shift(1)
      const productByName = new Map(products.map(p => [norm(p.name), p]))
      const supplierByName = new Map(suppliers.map(s => [norm(s.name), s]))
      const rows: KirimImportRow[] = []
      data.slice(headerIndex + 1).forEach((row, i) => {
        if (!row.some(v => String(v ?? '').trim())) return
        const productName = String(row[cols.product] ?? '').trim()
        const product = productByName.get(norm(productName))
        const qty = num(row[cols.qty])
        // No price column or an empty cell: received without a price.
        const price = String(row[cols.price] ?? '').trim() ? num(row[cols.price]) : 0
        const date = cols.date >= 0 ? parseDate(row[cols.date]) : map.defaultDate
        const rawSupplier = String(row[cols.supplier] ?? '').trim()
        const supplier = rawSupplier ? supplierByName.get(norm(rawSupplier)) : undefined
        const variants = product ? sizeLookup.filter(v => v.product_id === product.id) : []
        const hasSizedVariant = variants.some(v => !isNoSize(v.size))
        const canUseNoSize = !hasSizedVariant && (!sizesOn || variants.length > 0)
        const homeWarehouse = product?.warehouseId ? warehouses.find(w => w.id === product.warehouseId) : undefined
        const warehouse = product && (branchWarehouses.find(w => w.id === product.warehouseId)
          ?? (multiBranch && homeWarehouse ? branchWarehouses.find(w => w.type === homeWarehouse.type) : undefined)
          ?? (!product.warehouseId || variants.some(v => branchWarehouses.some(w => w.id === v.warehouse_id)) ? branchWarehouses[0] : undefined))
        const reason: ImportReason | null = !product ? 'product'
          : !canUseNoSize ? 'sized'
          : !date ? 'date'
          : date < minDate ? 'old'
          : date > maxDate ? 'future'
          : !Number.isFinite(qty) || qty <= 0 ? 'qty'
          : !Number.isFinite(price) || price < 0 ? 'price'
          : rawSupplier && !supplier ? 'supplier'
          : !warehouse ? 'warehouse'
          : null
        rows.push({
          line: headerIndex + i + 2, date, supplierName: supplier?.name ?? rawSupplier, productName: product?.name ?? productName,
          qty, price, reason, duplicate: false,
          entry: reason || !product || !warehouse ? null : {
            product_id: product.id, product_name: product.name, category: product.category,
            size: NO_SIZE, color: '', quantity: roundQty(qty), purchase_price: price,
            selling_price: product.price || null, warehouse_id: warehouse.id,
            supplier: supplier?.name ?? '', supplier_id: supplier?.id ?? null,
            entry_type: 'purchase', date, note: '',
          },
        })
      })
      if (!rows.length) { toast.error(t('bulkKirim.emptyFile')); return }

      // Already in the database: same product, date, quantity, price and supplier.
      const ok = rows.filter(r => r.entry)
      if (ok.length) {
        const ids = [...new Set(ok.map(r => String(r.entry!.product_id)))]
        const dates = ok.map(r => r.date).sort()
        const supabase = createClient()
        const existing = await fetchAllRows<{ product_id: string | null; date: string; quantity: number; purchase_price: number | null; supplier_id: string | null }>((from, to) =>
          supabase.from('stock_in_entries').select('product_id, date, quantity, purchase_price, supplier_id')
            .in('product_id', ids).eq('entry_type', 'purchase')
            .gte('date', dates[0]).lte('date', dates[dates.length - 1])
            .order('id').range(from, to))
        // Supplier is not part of the key: a file without a supplier column gets one picked in the dialog.
        const key = (p: unknown, d: string, q: number, pr: number) => `${p}|${d.slice(0, 10)}|${roundQty(q)}|${Math.round(pr * 100)}`
        const have = new Map<string, number>()
        for (const e of existing.data ?? []) {
          const k = key(e.product_id, String(e.date), Number(e.quantity), Number(e.purchase_price ?? 0))
          have.set(k, (have.get(k) ?? 0) + 1)
        }
        for (const r of ok) {
          const k = key(r.entry!.product_id, r.date, r.qty, r.price)
          const left = have.get(k) ?? 0
          if (left > 0) { r.duplicate = true; have.set(k, left - 1) }
        }
      }
      setImportRows(rows)
    } catch {
      toast.error(t('prodDilbah.importError'))
    } finally { setImporting(false) }
  }

  async function saveImport(entriesToSave: Record<string, unknown>[]) {
    if (!entriesToSave.length) return
    setImportSaving(true)
    const { error } = await createClient().rpc('stock_in', { p_entries: entriesToSave as never })
    setImportSaving(false)
    if (error) { toast.error(t(branchAwareErrorKey(error.message))); return }
    toast.success(`${t('bulkKirim.imported')}: ${entriesToSave.length}`)
    setImportRows(null)
    await Promise.all([fetchEntries(), fetchSizeLookup()])
  }

  // ─── Full edit (update_stock_in_entry, migration 20261126000008) ───
  const [editK, setEditK] = useState<{ e: KirimEntry; productId: string; warehouseId: string; size: string; color: string; qty: string; buy: string; sell: string; supplierId: string; date: string; note: string } | null>(null)
  const [editKSaving, setEditKSaving] = useState(false)
  const numK = (v: string) => Number(v.replace(/\s/g, '').replace(',', '.'))
  const editOrigWarehouse = editK ? (sizeLookup.find(r => r.id === editK.e.productSizeId)?.warehouse_id ?? '') : ''
  const editProduct = editK ? products.find(p => p.id === editK.productId) : undefined
  const editSizeOptions = useMemo(() => {
    if (!editK) return [] as string[]
    const type = effectiveSizeType(companySettings.retail, editProduct?.sizeType)
    const fromVariants = sizeLookup.filter(r => r.product_id === editK.productId).map(r => r.size)
    return uniqueSizes([...getSizesForType(type), ...fromVariants, editK.size])
  }, [editK, editProduct, sizeLookup, companySettings.retail])
  const editColorOptions = useMemo(() => {
    if (!editK) return [] as string[]
    return [...new Set([...(editProduct?.colors ?? []), editK.color].filter(Boolean))]
  }, [editK, editProduct])
  function openEditK(e: KirimEntry) {
    const wh = sizeLookup.find(r => r.id === e.productSizeId)?.warehouse_id ?? ''
    setEditK({ e, productId: e.productId, warehouseId: wh, size: e.size, color: e.color, qty: String(e.quantity), buy: String(e.purchasePrice || e.unitPrice), sell: String(e.sellingPrice || ''), supplierId: e.supplierId, date: e.date.slice(0, 10), note: e.note })
  }
  async function saveEditK() {
    if (!editK) return
    const qty = numK(editK.qty), buy = numK(editK.buy), sell = editK.sell.trim() === '' ? null : numK(editK.sell)
    if (!(qty > 0) || !(buy >= 0) || editK.buy.trim() === '' || (sell !== null && !(sell >= 0)) || !editK.date) {
      toast.error(t('kirimEntry.invalid')); return
    }
    setEditKSaving(true)
    const { error } = await createClient().rpc('update_stock_in_entry' as never, {
      p_id: editK.e.id, p_quantity: qty, p_purchase_price: buy, p_selling_price: sell,
      p_supplier_id: editK.e.entryType === 'opening' ? null : (editK.supplierId || null), p_date: editK.date, p_note: editK.note,
      // Identity fields are sent only when changed (the RPC refuses them once the goods have left).
      ...(editK.productId !== editK.e.productId ? { p_product_id: editK.productId } : {}),
      ...(editK.size !== editK.e.size ? { p_size: editK.size } : {}),
      ...(editK.color !== editK.e.color ? { p_color: editK.color } : {}),
      ...(editK.warehouseId && editK.warehouseId !== editOrigWarehouse ? { p_warehouse_id: editK.warehouseId } : {}),
    } as never)
    setEditKSaving(false)
    if (error) {
      const m = (error as { message: string }).message
      const used = /min:([\d.]+)/.exec((error as { details?: string }).details ?? '')?.[1]
      if (m.includes('kirim_stock_used')) toast.error(t('kirimEntry.editStockUsed').replaceAll('{n}', used ? formatQty(Number(used)) : '…'))
      else if (m.includes('kirim_identity_locked')) toast.error(t('kirimEntry.identityLocked'))
      else if (m.includes('kirim_legacy_locked')) toast.error(t('kirimEntry.legacyLocked'))
      else if (m.includes('kirim_return_locked')) toast.error(t('kirimEntry.returnLocked'))
      else toast.error(t(branchAwareErrorKey(m)))
      return
    }
    toast.success(t('kirimEntry.editSuccess'))
    setEditK(null)
    fetchEntries()
    fetchSizeLookup()
  }

  async function deleteEntry(e: KirimEntry) {
    if (!await confirmAction(t('kirimEntry.deleteConfirm'))) return
    setDeletingId(e.id)
    const { error } = await createClient().rpc('delete_stock_in_entry', { p_id: e.id })
    setDeletingId(null)
    if (error) {
      const m = error.message
      if (m.includes('kirim_stock_used')) toast.error(t('kirimEntry.stockUsed'))
      else if (m.includes('kirim_legacy_locked')) toast.error(t('kirimEntry.legacyLocked'))
      else if (m.includes('kirim_return_locked')) toast.error(t('kirimEntry.returnLocked'))
      else toast.error(t(branchAwareErrorKey(m)))
      return
    }
    toast.success(t('kirim.toasts.deleteSuccess'))
    fetchEntries()
    fetchSizeLookup()
  }

  function exportCSV() {
    const headers = [
      t('kirim.csvHeaders.number'), t('kirim.csvHeaders.date'), t('kirim.csvHeaders.product'),
      t('kirim.csvHeaders.category'), t('kirim.csvHeaders.size'), t('kirim.csvHeaders.color'),
      t('kirim.csvHeaders.quantity'), t('kirim.csvHeaders.price'), t('kirim.csvHeaders.total'),
      t('kirim.csvHeaders.supplier'), t('kirimEntry.type'), t('kirim.csvHeaders.note'),
    ]
    const rows = filtered.map((e, i) => [
      String(i + 1), formatDate(e.date), e.productName, e.category, sizeLabel(e.size), e.color,
      `${e.quantity} ${entryUnitLabel(e)}`, String(e.unitPrice), String(e.totalAmount), e.supplier, typeText(e), e.note,
    ])
    const csv = [headers, ...rows].map(r => r.map(csvCell).join(',')).join('\n')
    const blob = new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8;' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url; link.download = `kirim_${toYmd(new Date())}.csv`; link.click()
    URL.revokeObjectURL(url)
    toast.success(t('kirim.toasts.csvSuccess'))
  }

  return (
    <div className="space-y-5">
      <h1 className="sr-only">{t('kirim.title')}</h1>

      <DataTable
        tableId="kirim"
        rows={filtered}
        columns={tableColumns}
        getRowId={e => e.id}
        loading={loading}
        emptyIcon={PackageSearch}
        emptyText={t('kirim.emptyTitle')}
        selectable
        totals
        pageSize={ITEMS_PER_PAGE}
        resetKey={`${range?.from}|${range?.to}|${selectedNames.join(',')}|${categoryFilter}|${supplierFilter}|${typeFilter}|${search}`}
        actions={e => (
            <>
              <RowActionButton kind="edit" label={t('docEdit.edit')} onClick={() => openEditK(e)} />
              <RowActionButton kind="delete" label={t('suppliersPage.delete')} disabled={deletingId === e.id} onClick={() => { void deleteEntry(e) }} />
            </>
        )}
        toolbarLeft={<>
          <button type="button" disabled={importing} onClick={() => importFileRef.current?.click()} className={toolbarExportCls}>
            <FileSpreadsheet className="h-4 w-4" /> {importing ? t('common.loading') : t('bulkKirim.importBtn')}
          </button>
          <input ref={importFileRef} type="file" accept=".xlsx,.xls,.csv" className="hidden" onChange={e => { const f = e.target.files?.[0]; if (f) void importKirimFile(f); e.target.value = '' }} />
          {/* Many rows at once: product / color / size / qty / prices / barcode / supplier per row, Excel import. */}
          <Link href={openingOnly ? '/kirim/katta?type=opening' : '/kirim/katta'} className={toolbarPrimaryCls}>
            <Plus className="h-4 w-4" /> {openingOnly ? t('openingStock.add') : t('bulkKirim.title')}
          </Link>
          <FirmDocsLink kind="retail" side="buyer" href="/kirim/kelayotgan" />
          {companySettings.retail.fatBatches && (
            <Link href="/kirim/jir" className={toolbarPrimaryCls}>
              <Plus className="h-4 w-4" /> {t('fatKirim.title')}
            </Link>
          )}
          <button onClick={exportCSV} disabled={filtered.length === 0} className={toolbarExportCls}>
            <Download className="h-4 w-4" /> {t('kirim.csv')}
          </button>
        </>}
        filters={tableFilters}
        onResetFilters={clearAllFilters}
        filtersActive={!!range || selectedNames.length > 0 || categoryFilter !== 'all' || supplierFilter !== 'all' || (!openingOnly && typeFilter !== 'all') || !!search}
      />

      {/* Add Modal */}
      <KirimColumnMapDialog data={importData} onCancel={() => setImportData(null)} onApply={m => { if (importData) void buildImportRows(importData, m) }} />
      <KirimImportDialog rows={importRows} suppliers={suppliers} saving={importSaving} onCancel={() => setImportRows(null)} onSave={entries => { void saveImport(entries) }} />

      <Dialog open={isAddOpen} onOpenChange={open => (open ? setIsAddOpen(true) : closeAddModal())}>
        {/* Large window: every section of the entry visible without cramped scrolling. */}
        <DialogContent className="w-[calc(100vw-2rem)] sm:max-w-[calc(100vw-2rem)] overflow-hidden flex flex-col" style={{ height: 'calc(100dvh - 2rem)' }}>
          <DialogHeader className="shrink-0"><DialogTitle>{t('kirim.addEntry')}</DialogTitle></DialogHeader>
          {addStep === 'done' ? (
            <div className="flex-1 flex flex-col items-center justify-center gap-3 text-center">
              <p className="text-sm font-medium text-gray-900 dark:text-gray-100">{t('kirim.toasts.addSuccess')}</p>
              <p className="text-[13px] text-gray-400 dark:text-gray-500">{linesText(savedCount, savedQty)}</p>
            </div>
          ) : (
          <div className="flex-1 overflow-y-auto pr-1 space-y-4">
            {/* Warehouse selector */}
            <div>
              <label className="block text-[13px] font-medium text-gray-700 dark:text-gray-300 mb-2">
                Ombor tanlash <span className="text-red-500">*</span>
              </label>
              <div className="flex gap-2 flex-wrap">
                {branchWarehouses.map(w => (
                  <button
                    key={w.id}
                    type="button"
                    onClick={() => setForm(prev => ({ ...prev, warehouseId: w.id, productId: '' }))}
                    className={cn(
                      'rounded-lg px-4 py-2 text-sm transition-colors',
                      form.warehouseId === w.id
                        ? 'bg-indigo-600 dark:bg-indigo-500 shadow-sm border border-indigo-600 dark:border-indigo-500 text-white font-medium'
                        : 'border border-gray-200 dark:border-gray-700 text-gray-600 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-800',
                    )}
                  >
                    {warehouseLabel(w)}
                  </button>
                ))}
              </div>
            </div>

            {/* Entry type: purchase from a supplier or opening stock */}
            <div>
              <label className="block text-[13px] font-medium text-gray-700 dark:text-gray-300 mb-2">{t('kirimEntry.type')}</label>
              <div className="inline-flex rounded-lg bg-gray-100 dark:bg-gray-800 p-0.5">
                {(['purchase', 'opening'] as const).map(type => (
                  <button
                    key={type}
                    type="button"
                    onClick={() => setForm(prev => ({ ...prev, entryType: type, ...(type === 'opening' ? { supplierId: '', supplier: '' } : {}) }))}
                    className={cn(
                      'rounded-lg px-4 py-1.5 text-sm transition-colors',
                      form.entryType === type
                        ? 'bg-blue-600 dark:bg-blue-500 shadow-sm border border-blue-600 dark:border-blue-500 text-white dark:text-white font-medium'
                        : 'border border-transparent text-gray-500 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100',
                    )}
                  >
                    {t(type === 'opening' ? 'kirimEntry.opening' : 'kirimEntry.purchase')}
                  </button>
                ))}
              </div>
              {form.entryType === 'opening' && <p className="mt-1.5 text-xs text-gray-400 dark:text-gray-500">{t('kirimEntry.openingHint')}</p>}
            </div>

            {/* Product selector */}
            <div>
              <label className="block text-[13px] font-medium text-gray-700 dark:text-gray-300 mb-2">{t('kirim.modal.selectProduct')}</label>
              <ProductPicker
                key={form.warehouseId}
                autoFocus
                products={warehouseProducts}
                value={form.productId}
                onChange={productId => { setForm(prev => ({ ...prev, productId })); resetMatrix() }}
                placeholder={t('kirim.modal.productSearchPlaceholder')}
                notFoundLabel={t('kirim.modal.productNotFound')}
                changeLabel={t('kirim.modal.changeProduct')}
                noWarehouseLabel={t('products.noWarehouse')}
              />
            </div>

            {/* Shared pricing */}
            {form.productId && (
              <div className="animate-in fade-in slide-in-from-top-2 duration-200 rounded-xl border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-800/50 p-4 space-y-4">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div>
                    <label className="block text-[13px] font-medium text-gray-700 dark:text-gray-300 mb-2">
                      {t('kirim.pricing.purchasePrice')}{perUnitText && <span className="text-gray-400 dark:text-gray-500"> ({perUnitText})</span>}
                    </label>
                    <input
                      type="text" inputMode={isUsd ? 'decimal' : 'numeric'} placeholder="0"
                      // Dollars are shown as typed, or "4." would lose its point.
                      value={isUsd ? form.purchasePrice : form.purchasePrice ? new Intl.NumberFormat('ru-RU').format(Number(form.purchasePrice)) : ''}
                      onChange={e => setForm(p => ({ ...p, purchasePrice: priceInput(e.target.value) }))}
                      className={fieldCls}
                    />
                  </div>
                  <div>
                    <div className="mb-2 flex items-center justify-between gap-2">
                      <label className="text-[13px] font-medium text-gray-700 dark:text-gray-300">{t('kirim.pricing.markup')}</label>
                      <div className="flex rounded-lg bg-gray-100 dark:bg-gray-800 p-0.5">
                        {(['percent', 'amount'] as const).map(type => (
                          <button
                            key={type}
                            type="button"
                            onClick={() => { setMarkupType(type); setForm(p => ({ ...p, markup: '' })) }}
                            className={cn(
                              'rounded-md px-2.5 py-0.5 text-xs font-medium transition-colors',
                              markupType === type
                                ? 'bg-indigo-600 dark:bg-indigo-500 shadow-sm border border-indigo-600 dark:border-indigo-500 text-white'
                                : 'border border-transparent text-gray-500 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100',
                            )}
                          >
                            {type === 'percent' ? '%' : t('kirim.pricing.currencySom')}
                          </button>
                        ))}
                      </div>
                    </div>
                    <div className="relative">
                      <input
                        type="text"
                        inputMode={markupType === 'percent' || isUsd ? 'decimal' : 'numeric'}
                        placeholder="0"
                        value={markupType === 'amount' && !isUsd && form.markup ? new Intl.NumberFormat('ru-RU').format(Number(form.markup)) : form.markup}
                        onChange={e => {
                          const raw = markupType === 'percent'
                            ? e.target.value.replace(',', '.').replace(/[^\d.]/g, '').replace(/(\..*)\./g, '$1')
                            : priceInput(e.target.value)
                          setForm(p => ({ ...p, markup: raw }))
                        }}
                        className={`${fieldCls} pr-14`}
                      />
                      <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-[13px] text-gray-400 dark:text-gray-500">
                        {markupType === 'percent' ? '%' : isUsd ? '$' : t('kirim.pricing.currencySom')}
                      </span>
                    </div>
                    {Number(form.purchasePrice) > 0 && Number(form.markup) > 0 && (
                      <p className="mt-1 text-xs text-gray-500 dark:text-gray-400 tabular-nums">
                        {markupType === 'percent'
                          ? `= ${formatPrice(roundMoney(Number(form.purchasePrice) * Number(form.markup) / 100))}`
                          : `= ${(Number(form.markup) / Number(form.purchasePrice) * 100).toFixed(1).replace(/\.0$/, '')}%`}
                      </p>
                    )}
                  </div>
                </div>
                {(
                <div className="flex items-center justify-between rounded-lg bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 px-4 py-3">
                  <span className="text-[13px] font-medium text-emerald-700 dark:text-emerald-300">{t('kirim.pricing.salePrice')}{perUnitText && ` (${perUnitText})`}</span>
                  <span className="text-[15px] font-semibold text-emerald-700 dark:text-emerald-300 tabular-nums">
                    {formatPrice(previewSellingPrice)}
                  </span>
                </div>
                )}
                {markupBlank && <p className="-mt-2 text-xs text-gray-500 dark:text-gray-400">{t('kirim.matrix.keepPriceHint')}</p>}
              </div>
            )}

            {/* No-size product (food / grocery, size '-'): one quantity per color */}
            {form.productId && noSize && (
              <div className="animate-in fade-in slide-in-from-top-2 duration-200">
                <label className="block text-[13px] font-medium text-gray-700 dark:text-gray-300 mb-2">
                  {t('kirim.matrix.qtyUnit').replace('{unit}', selectedUnitLabel)} <span className="text-red-500">*</span>
                </label>
                <div className="space-y-2">
                  {colorRows.map(color => (
                    <div key={color || '__default__'} className="flex items-center gap-3">
                      {color && <span className="w-28 shrink-0 truncate text-sm text-gray-700 dark:text-gray-300">{color}</span>}
                      <div className="relative w-full max-w-[220px]">
                        <NumberInput min="0" placeholder="0" inputMode={allowFraction ? 'decimal' : 'numeric'}
                          aria-label={t('kirim.matrix.qty')}
                          value={cellQty[cellKey(color, 'one')] ?? ''}
                          onChange={e => setCell(color, 'one', e.target.value)}
                          className={`${fieldCls} pr-14 tabular-nums`}
                        />
                        <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-[13px] text-gray-400 dark:text-gray-500">{selectedUnitLabel}</span>
                      </div>
                      {Number(form.purchasePrice) > 0 && parseQty(cellQty[cellKey(color, 'one')] || '') > 0 && (
                        <span className="text-[13px] tabular-nums text-gray-500 dark:text-gray-400">
                          = {formatPrice(roundMoney(Number(form.purchasePrice) * roundQty(parseQty(cellQty[cellKey(color, 'one')] || '0'))))}
                        </span>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Color x size matrix */}
            {form.productId && !noSize && (
              <div className="animate-in fade-in slide-in-from-top-2 duration-200">
                <div className="flex items-center justify-between mb-2">
                  <label className="text-[13px] font-medium text-gray-700 dark:text-gray-300">
                    {t('kirim.matrix.color')} / {t('kirim.table.size')}
                  </label>
                  {!isVolume && <div className="flex items-center gap-3">
                    <button type="button"
                      onClick={() => addAllSizes(presetSizes)}
                      className="flex items-center gap-1 text-[12px] font-medium text-gray-600 dark:text-gray-300 hover:text-gray-900 dark:hover:text-gray-100 transition-colors">
                      {t('kirim.matrix.addAllSizes')}
                    </button>
                    <button type="button"
                      onClick={addColumn}
                      className="flex items-center gap-1 text-[12px] font-medium text-emerald-600 dark:text-emerald-400 hover:text-emerald-700 dark:hover:text-emerald-300 transition-colors">
                      <Plus className="h-3.5 w-3.5" /> {t('kirim.matrix.addSize')}
                    </button>
                  </div>}
                </div>
                <div className="overflow-x-auto rounded-lg border border-gray-200 dark:border-gray-700">
                  <table className="w-full border-collapse">
                    <datalist id="kirim-size-options">
                      {activeSizes.map(sz => <option key={sz} value={sz} />)}
                    </datalist>
                    <thead>
                      <tr className="bg-table-header-bg dark:bg-gray-800/50">
                        <th className="w-32 px-2 py-2 text-left text-[11px] font-medium text-gray-400 dark:text-gray-500 border-b border-gray-200 dark:border-gray-700">
                          {t('kirim.matrix.color')}
                        </th>
                        {isVolume && (
                          <th className="px-2 py-2 text-left text-[11px] font-medium text-gray-400 dark:text-gray-500 border-b border-gray-200 dark:border-gray-700">
                            {t('kirim.matrix.qtyMl')}
                          </th>
                        )}
                        {!isVolume && columns.map(col => (
                          <th key={col.id} className="px-2 py-2 border-b border-gray-200 dark:border-gray-700">
                            <div className="flex items-center gap-1">
                              <input
                                list="kirim-size-options"
                                value={col.size}
                                onChange={e => setColumnSize(col.id, e.target.value.replace(/\s+/g, '').toUpperCase().slice(0, 12))}
                                onBlur={e => setColumnSize(col.id, resolveSize(e.target.value, existingSizes))}
                                placeholder="—"
                                aria-label={t('kirim.table.size')}
                                className="h-9 w-24 min-w-0 rounded-md border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-2 text-sm text-gray-900 dark:text-gray-100 outline-none focus:border-gray-400 dark:focus:border-gray-500"
                              />
                              {columns.length > 1 && (
                                <button type="button" onClick={() => removeColumn(col.id)}
                                  className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-gray-300 hover:text-red-400 transition-colors">
                                  <X className="h-3.5 w-3.5" />
                                </button>
                              )}
                            </div>
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {colorRows.map(color => (
                        <tr key={color || '__default__'} className="border-b border-gray-100 dark:border-gray-800 last:border-b-0">
                          <td className="px-2 py-2 text-sm text-gray-700 dark:text-gray-300">
                            {color || t('kirim.matrix.defaultColor')}
                          </td>
                          {matrixColumns.map(col => (
                            <td key={col.id} className="px-2 py-2">
                              <NumberInput min="0" placeholder="0" inputMode="decimal"
                                disabled={!col.size}
                                title={!col.size ? t('kirim.matrix.needSize') : undefined}
                                aria-label={t('kirim.matrix.qty')}
                                value={cellQty[cellKey(color, col.id)] ?? ''}
                                onChange={e => setCell(color, col.id, e.target.value)}
                                className="h-9 w-20 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-2 text-sm text-gray-900 dark:text-gray-100 outline-none focus:border-emerald-400 disabled:opacity-40 disabled:cursor-not-allowed"
                              />
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                {!isVolume && matrixColumns.every(c => !c.size) && (
                  <p className="mt-2 text-xs text-amber-700 dark:text-amber-400">{t('kirim.matrix.needSize')}</p>
                )}
              </div>
            )}

            {/* Common fields */}
            {form.productId && (
              <div className="space-y-4 animate-in fade-in slide-in-from-top-2 duration-200">
                <div>
                  <label className="block text-[13px] font-medium text-gray-700 dark:text-gray-300 mb-2">{t('kirim.modal.dateTime')}</label>
                  <input type="datetime-local" value={form.datetime} onChange={e => setForm(p => ({ ...p, datetime: e.target.value }))} className={fieldCls} />
                </div>
                {form.entryType === 'purchase' && <div>
                  <label className="block text-[13px] font-medium text-gray-700 dark:text-gray-300 mb-2">{t('kirim.modal.supplier')}</label>
                  <div className="flex items-center gap-2">
                    <div className="min-w-0 flex-1">
                      <SearchSelect
                        options={suppliers.filter(s => s.isActive || s.id === form.supplierId).map(s => ({ value: s.id, label: s.name, sublabel: s.phone || s.companyName || undefined }))}
                        value={form.supplierId}
                        onChange={v => setForm(p => ({ ...p, supplierId: v }))}
                        placeholder={t('suppliersPage.select')}
                      />
                    </div>
                    <button
                      type="button"
                      onClick={() => setSupplierFormOpen(true)}
                      title={t('suppliersPage.quickAdd')}
                      className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-gray-200 dark:border-gray-700 text-gray-500 hover:text-gray-900 dark:hover:text-gray-100 transition-colors"
                    >
                      <Plus className="h-4 w-4" />
                    </button>
                  </div>
                </div>}
                <div>
                  <label className="block text-[13px] font-medium text-gray-700 dark:text-gray-300 mb-2">{t('kirim.modal.note')}</label>
                  <textarea rows={2} placeholder={t('kirim.modal.notePlaceholder')} value={form.note}
                    onChange={e => setForm(p => ({ ...p, note: e.target.value }))}
                    className="w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 py-2 text-sm text-gray-900 dark:text-gray-100 placeholder:text-gray-400 outline-none focus:border-emerald-400 focus:ring-2 focus:ring-emerald-100 dark:focus:ring-emerald-950 resize-none transition-colors" />
                </div>
              </div>
            )}
          </div>
          )}
          <DialogFooter className="shrink-0">
            {addStep === 'form' && form.productId && (
              <p className="mr-auto self-center text-[13px] text-gray-500 dark:text-gray-400 tabular-nums">
                {t('catalogAudit.formTotals')
                  .replace('{lines}', String(formLines.length))
                  .replace('{qty}', `${formatQty(formTotalQty)} ${selectedUnitLabel}`)}
                {' · '}<span className="font-semibold text-gray-900 dark:text-gray-100">{formatPrice(formTotalSum)}</span>
              </p>
            )}
            {addStep === 'done' ? (
              <>
                {savedLabels && (
                  <Button variant="outline" onClick={() => setLabelsOpen(true)}>
                    <Printer className="h-3.5 w-3.5" /> {t('kirim.printLabels.button')}
                  </Button>
                )}
                <Button onClick={closeAddModal}>{t('common.close')}</Button>
              </>
            ) : (
              <>
                <Button variant="outline" onClick={closeAddModal}>{t('common.cancel')}</Button>
                <Button
                  onClick={addEntry}
                  disabled={saving}
                  loading={saving}
                  className="bg-emerald-500 text-white hover:bg-emerald-600"
                >
                  {t('common.save')}
                </Button>
              </>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Labels of the receipt just saved: one copy per piece received. */}
      <Dialog open={labelsOpen && !!savedLabels} onOpenChange={setLabelsOpen}>
        <DialogContent className="sm:max-w-2xl">
          <DialogHeader><DialogTitle>{t('kirim.printLabels.button')}</DialogTitle></DialogHeader>
          {savedLabels && <LabelPrintPanel labels={savedLabels.labels} initialCopies={savedLabels.copies} onClose={() => setLabelsOpen(false)} />}
        </DialogContent>
      </Dialog>

      <Dialog open={!!editK} onOpenChange={o => { if (!o) setEditK(null) }}>
        <DialogContent className="sm:max-w-3xl max-h-[90vh] overflow-y-auto">
          <DialogHeader><DialogTitle>{t('kirimEntry.editTitle')}</DialogTitle></DialogHeader>
          {editK && (
            <div className="space-y-5">
              <section className="space-y-3">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400">{t('kirimEntry.sectionGoods')}</h3>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div className="sm:col-span-2">
                    <label className="mb-1 block text-[13px] font-medium text-gray-700 dark:text-gray-300">{t('kirimEntry.product')}</label>
                    <SearchSelect
                      options={products.map(p => ({ value: p.id, label: p.name, sublabel: p.category || undefined, keywords: `${p.sku} ${p.category}` }))}
                      value={editK.productId}
                      onChange={v => setEditK(f => f && ({ ...f, productId: v, size: v === f.e.productId ? f.e.size : '', color: v === f.e.productId ? f.e.color : '' }))}
                      placeholder={t('kirimEntry.product')}
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-[13px] font-medium text-gray-700 dark:text-gray-300">{t('kirimEntry.warehouse')}</label>
                    <select value={editK.warehouseId} onChange={ev => setEditK(f => f && ({ ...f, warehouseId: ev.target.value }))} className="h-9 w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 text-sm text-gray-900 dark:text-gray-100 outline-none focus:border-gray-400 dark:focus:border-gray-500">
                      {!editK.warehouseId && <option value="">—</option>}
                      {branchWarehouses.map(w => <option key={w.id} value={w.id}>{warehouseLabel(w)}</option>)}
                    </select>
                  </div>
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="mb-1 block text-[13px] font-medium text-gray-700 dark:text-gray-300">{t('kirim.table.size')}</label>
                      <select value={editK.size} onChange={ev => setEditK(f => f && ({ ...f, size: ev.target.value }))} className="h-9 w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 text-sm text-gray-900 dark:text-gray-100 outline-none focus:border-gray-400 dark:focus:border-gray-500">
                        {editSizeOptions.map(sz => <option key={sz} value={sz}>{sizeLabel(sz) || '—'}</option>)}
                        {!editSizeOptions.includes(editK.size) && <option value={editK.size}>{sizeLabel(editK.size) || '—'}</option>}
                      </select>
                    </div>
                    <div>
                      <label className="mb-1 block text-[13px] font-medium text-gray-700 dark:text-gray-300">{t('kirim.table.color')}</label>
                      <select value={editK.color} onChange={ev => setEditK(f => f && ({ ...f, color: ev.target.value }))} className="h-9 w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 text-sm text-gray-900 dark:text-gray-100 outline-none focus:border-gray-400 dark:focus:border-gray-500">
                        <option value="">—</option>
                        {editColorOptions.map(c => <option key={c} value={c}>{c}</option>)}
                      </select>
                    </div>
                  </div>
                </div>
                <p className="text-[12px] text-gray-500 dark:text-gray-400">{t('kirimEntry.identityHint')}</p>
              </section>

              <section className="space-y-3">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400">{t('kirimEntry.sectionPrices')}</h3>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                  <div>
                    <label className="mb-1 block text-[13px] font-medium text-gray-700 dark:text-gray-300">{t('kirimEntry.qty')}</label>
                    <input value={editK.qty} inputMode="decimal" onChange={ev => setEditK(f => f && ({ ...f, qty: ev.target.value.replace(/[^0-9.,]/g, '') }))} className="h-9 w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 text-sm text-gray-900 dark:text-gray-100 outline-none focus:border-gray-400 dark:focus:border-gray-500 tabular-nums" />
                  </div>
                  <div>
                    <label className="mb-1 block text-[13px] font-medium text-gray-700 dark:text-gray-300">{t('kirimEntry.buy')}</label>
                    <input value={editK.buy} inputMode="decimal" onChange={ev => setEditK(f => f && ({ ...f, buy: ev.target.value.replace(/[^0-9.,\s]/g, '') }))} className="h-9 w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 text-sm text-gray-900 dark:text-gray-100 outline-none focus:border-gray-400 dark:focus:border-gray-500 tabular-nums" />
                  </div>
                  <div>
                    <label className="mb-1 block text-[13px] font-medium text-gray-700 dark:text-gray-300">{t('kirimEntry.sell')}</label>
                    <input value={editK.sell} inputMode="decimal" onChange={ev => setEditK(f => f && ({ ...f, sell: ev.target.value.replace(/[^0-9.,\s]/g, '') }))} className="h-9 w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 text-sm text-gray-900 dark:text-gray-100 outline-none focus:border-gray-400 dark:focus:border-gray-500 tabular-nums" />
                  </div>
                </div>
                <p className="rounded-lg bg-gray-50 dark:bg-gray-800/60 px-3 py-2 text-[12.5px] text-gray-600 dark:text-gray-300">
                  {t('kirimEntry.total')}: <span className="font-semibold tabular-nums text-gray-900 dark:text-gray-100">{formatPrice(roundMoney((numK(editK.qty) || 0) * (numK(editK.buy) || 0) * 100) / 100)}</span>
                </p>
              </section>

              <section className="space-y-3">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400">{t('kirimEntry.sectionDoc')}</h3>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  {editK.e.entryType !== 'opening' && (
                    <div>
                      <label className="mb-1 block text-[13px] font-medium text-gray-700 dark:text-gray-300">{t('kirimEntry.supplier')}</label>
                      <select value={editK.supplierId} onChange={ev => setEditK(f => f && ({ ...f, supplierId: ev.target.value }))} className="h-9 w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 text-sm text-gray-900 dark:text-gray-100 outline-none focus:border-gray-400 dark:focus:border-gray-500">
                        <option value="">—</option>
                        {suppliers.map(sp => <option key={sp.id} value={sp.id}>{sp.name}</option>)}
                      </select>
                    </div>
                  )}
                  <div>
                    <label className="mb-1 block text-[13px] font-medium text-gray-700 dark:text-gray-300">{t('kirimEntry.date')}</label>
                    <DateInput value={editK.date} onChange={ev => setEditK(f => f && ({ ...f, date: ev.target.value }))} className="h-9 w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 text-sm text-gray-900 dark:text-gray-100 outline-none focus:border-gray-400 dark:focus:border-gray-500" />
                  </div>
                  <div className="sm:col-span-2">
                    <label className="mb-1 block text-[13px] font-medium text-gray-700 dark:text-gray-300">{t('kirimEntry.note')}</label>
                    <input value={editK.note} onChange={ev => setEditK(f => f && ({ ...f, note: ev.target.value }))} className="h-9 w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 text-sm text-gray-900 dark:text-gray-100 outline-none focus:border-gray-400 dark:focus:border-gray-500" />
                  </div>
                </div>
              </section>
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setEditK(null)}>{t('common.cancel')}</Button>
            <Button onClick={saveEditK} disabled={editKSaving} loading={editKSaving} className="bg-slate-900 text-white hover:bg-slate-800">{t('common.save')}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <SupplierFormDialog
        open={supplierFormOpen}
        onOpenChange={setSupplierFormOpen}
        supplier={null}
        onSaved={async id => {
          setSupplierFormOpen(false)
          await loadSuppliers()
          setForm(p => ({ ...p, supplierId: id }))
        }}
      />
    </div>
  )
}
