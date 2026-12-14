'use client'

import { COUNTRIES } from '@/components/ui/CountrySelect'
import { memo, useCallback, useMemo, useRef, useState } from 'react'
import * as XLSX from 'xlsx'
import { Download, Upload, FileSpreadsheet, CheckCircle2, XCircle, Loader2, Trash2 } from 'lucide-react'
import { toast } from '@/lib/toast'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { createClient } from '@/lib/supabase/client'
import { fetchAllRows, getCompanyId } from '@/lib/supabase/helpers'
import { useIsMultiBranch, useWriteBranchId } from '@/lib/session/useBranch'
import { useSettings } from '@/lib/useSettings'
import { onlySizeType, sizesEnabled } from '@/lib/retail-profile'
import { NO_SIZE, resolveSize } from '@/lib/sizes'
import { resolveColor } from '@/lib/colors'
import { RETAIL_UNITS, type RetailUnit } from '@/lib/units'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { fileHash, findImported, inferSizeType, mergeColors, rememberImported, type ImportRecord } from './importHelpers'

const BOLIM_TO_TYPE: Record<string, string> = { Kiyimlar: 'clothing', 'Oyoq kiyim': 'footwear' }
const BOLIMS = Object.keys(BOLIM_TO_TYPE)

interface WarehouseRow { id: string; name: string; type: string; branch_id: string | null }

/** Editable cells are kept as text so a wrong value can be shown and fixed in place. */
type Field = 'name' | 'size' | 'color' | 'purchasePrice' | 'sellingPrice' | 'quantity' | 'bolim' | 'barcode' | 'country' | 'unit' | 'brand' | 'boxM2' | 'boxPcs'
type Fields = Record<Field, string>
interface RowError { field: Field; msg: string }
interface ParsedRow extends Fields {
  /** Excel row number (header = 1). */
  rowNumber: number
  errors: RowError[]
}

const COLUMNS: { field: Field; label: string; num?: boolean; width: string }[] = [
  { field: 'name', label: 'Nomi', width: 'min-w-[220px]' },
  { field: 'size', label: 'Razmer', width: 'w-[80px]' },
  { field: 'color', label: 'Rang', width: 'w-[110px]' },
  { field: 'purchasePrice', label: 'Olish narxi', num: true, width: 'w-[110px]' },
  { field: 'sellingPrice', label: 'Sotuv narxi', num: true, width: 'w-[110px]' },
  { field: 'quantity', label: 'Miqdor', num: true, width: 'w-[80px]' },
  { field: 'bolim', label: 'Bolim', width: 'w-[130px]' },
  { field: 'barcode', label: 'Shtrix kod', width: 'w-[150px]' },
  { field: 'country', label: 'Davlat', width: 'w-[120px]' },
]
// Non-clothing shops (kafel, oziq-ovqat, atir): unit, brand and korobka packing too.
const EXTRA_COLUMNS: { field: Field; label: string; num?: boolean; width: string }[] = [
  { field: 'unit', label: 'Birlik', width: 'w-[80px]' },
  { field: 'brand', label: 'Brend', width: 'w-[110px]' },
  { field: 'boxM2', label: 'Korobka m²', num: true, width: 'w-[90px]' },
  { field: 'boxPcs', label: 'Korobka dona', num: true, width: 'w-[90px]' },
]
const columnsFor = (free: boolean) => (free ? [...COLUMNS, ...EXTRA_COLUMNS] : COLUMNS)

/** Unit cell -> RetailUnit ('' when blank, null when unknown). */
function unitCode(v: string): RetailUnit | '' | null {
  const s = v.trim().toLowerCase()
  if (!s) return ''
  if (['m²', 'м²', 'm^2', 'kv.m', 'kvm', 'kv m', 'кв.м', 'м2', 'kvadrat metr'].includes(s)) return 'm2'
  if (['ta', 'шт', 'pcs', 'dona'].includes(s)) return 'dona'
  if (['кг'].includes(s)) return 'kg'
  if (['л', 'litr'].includes(s)) return 'l'
  if (['м', 'metr'].includes(s)) return 'm'
  return (RETAIL_UNITS as string[]).includes(s) ? (s as RetailUnit) : null
}

/** Country cell -> ISO code: a code (TR) or a name in uz / ru / en ('' when blank, null when unknown). */
function countryCode(v: string): string | null {
  const s = v.trim().toLowerCase()
  if (!s) return ''
  const c = COUNTRIES.find(x => x.code.toLowerCase() === s || [x.uz, x.ru, x.en].some(n => n.toLowerCase() === s))
  return c ? c.code : null
}

function cellText(v: unknown): string {
  return v === null || v === undefined ? '' : String(v).trim()
}

/** Accepts "200 000", "200,000", "1,5" etc. */
function toNumber(v: string): number | null {
  const s = v.replace(/[\s ']/g, '')
  if (s === '') return null
  const norm = /^\d{1,3}(,\d{3})+(\.\d+)?$/.test(s) ? s.replace(/,/g, '') : s.replace(',', '.')
  const n = Number(norm)
  return Number.isFinite(n) ? n : null
}

function validate(f: Fields, rowNumber: number, sizesOn: boolean, freeBolim = false): ParsedRow {
  const fields: Fields = { ...f, size: f.size.trim() || (sizesOn ? '' : NO_SIZE) }
  const errors: RowError[] = []
  // Empty purchase price / quantity = 0: the variant is registered with no stock.
  const purchase = fields.purchasePrice.trim() === '' ? 0 : toNumber(fields.purchasePrice)
  const selling = toNumber(fields.sellingPrice)
  const qty = fields.quantity.trim() === '' ? 0 : toNumber(fields.quantity)
  if (!fields.name.trim()) errors.push({ field: 'name', msg: 'Mahsulot nomi kiritilmagan' })
  if (!fields.size) errors.push({ field: 'size', msg: 'Razmer kiritilmagan' })
  if (purchase === null || purchase < 0) errors.push({ field: 'purchasePrice', msg: "Olish narxi noto'g'ri" })
  if (selling === null || selling < 0) errors.push({ field: 'sellingPrice', msg: "Sotuv narxi noto'g'ri" })
  if (qty === null || qty < 0 || Math.abs(Math.round(qty * 1000) - qty * 1000) > 1e-6) errors.push({ field: 'quantity', msg: "Miqdor noto'g'ri" })
  if (fields.barcode && !/^[0-9A-Za-z-]{4,64}$/.test(fields.barcode)) errors.push({ field: 'barcode', msg: "Shtrix kod noto'g'ri" })
  if (countryCode(fields.country) === null) errors.push({ field: 'country', msg: 'Davlat topilmadi' })
  // Clothing shops sort stock into the two legacy bolims; any other shop types
  // its own product group here (empty = no group).
  if (!freeBolim && !BOLIMS.includes(fields.bolim)) {
    errors.push({ field: 'bolim', msg: "Bolim 'Kiyimlar' yoki 'Oyoq kiyim' bo'lishi kerak" })
  }
  if (unitCode(fields.unit ?? '') === null) errors.push({ field: 'unit', msg: "Birlik noto'g'ri (dona, m2, kg, l, m)" })
  const boxM2 = (fields.boxM2 ?? '').trim() === '' ? 0 : toNumber(fields.boxM2)
  if (boxM2 === null || boxM2 < 0 || boxM2 > 1000) errors.push({ field: 'boxM2', msg: "Korobka m² noto'g'ri" })
  const boxPcs = (fields.boxPcs ?? '').trim() === '' ? 0 : toNumber(fields.boxPcs)
  if (boxPcs === null || boxPcs < 0 || !Number.isInteger(boxPcs)) errors.push({ field: 'boxPcs', msg: "Korobkadagi dona noto'g'ri" })
  return { ...fields, rowNumber, errors }
}

/** Old automatic choice, now only the default: the warehouse typed like most rows' Bolim, else the first one. */
function suggestWarehouse(warehouses: WarehouseRow[], rows: ParsedRow[]): string {
  if (warehouses.length <= 1) return warehouses[0]?.id ?? ''
  const counts = new Map<string, number>()
  rows.forEach(r => { const t = BOLIM_TO_TYPE[r.bolim]; if (t) counts.set(t, (counts.get(t) ?? 0) + 1) })
  const top = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0]
  return (top && warehouses.find(w => w.type === top)?.id) || warehouses[0].id
}

function formatDate(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  const p = (n: number) => String(n).padStart(2, '0')
  return `${p(d.getDate())}.${p(d.getMonth() + 1)}.${d.getFullYear()} ${p(d.getHours())}:${p(d.getMinutes())}`
}

function fromExcel(r: Record<string, unknown>): Fields {
  return {
    name: cellText(r['Mahsulot nomi']),
    size: cellText(r['Razmer']),
    color: cellText(r['Rang']),
    purchasePrice: cellText(r['Olish narxi']),
    sellingPrice: cellText(r['Sotuv narxi']),
    quantity: cellText(r['Miqdor']),
    bolim: cellText(r['Bolim']),
    barcode: cellText(r['Shtrix kod'] ?? r['Shtrixkod'] ?? r['Barcode']).replace(/\s/g, '').replace(/\.0+$/, ''),
    country: cellText(r['Davlat'] ?? r['Country'] ?? r['Страна']),
    unit: cellText(r['Birlik'] ?? r['Unit'] ?? r['Ед.']),
    brand: cellText(r['Brend'] ?? r['Brand'] ?? r['Бренд']),
    boxM2: cellText(r['Korobka m²'] ?? r['Korobka m2'] ?? r['Korobka m^2']),
    boxPcs: cellText(r['Korobka dona'] ?? r['Korobkada dona']),
  }
}

type Filter = 'all' | 'errors' | 'valid'

interface ImportModalProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  onImported: () => void
}

export function ImportModal({ open, onOpenChange, onImported }: ImportModalProps) {
  const fileInputRef = useRef<HTMLInputElement>(null)
  const [step, setStep] = useState<'upload' | 'preview' | 'done'>('upload')
  const [fileName, setFileName] = useState('')
  const [parsedRows, setParsedRows] = useState<ParsedRow[]>([])
  const [warehouses, setWarehouses] = useState<WarehouseRow[]>([])
  const [targetWarehouseId, setTargetWarehouseId] = useState('')
  // Duplicate-file guard: hash of the uploaded bytes + when it was imported before.
  const [fileKey, setFileKey] = useState<{ companyId: string; hash: string } | null>(null)
  const [prevImport, setPrevImport] = useState<ImportRecord | null>(null)
  const [dupConfirmOpen, setDupConfirmOpen] = useState(false)
  const { t } = useLanguage()
  const [filter, setFilter] = useState<Filter>('all')
  const [reasonFilter, setReasonFilter] = useState<string | null>(null)
  const [bulkField, setBulkField] = useState<Field>('bolim')
  const [bulkValue, setBulkValue] = useState('')
  const [parsing, setParsing] = useState(false)
  const [importing, setImporting] = useState(false)
  const [progress, setProgress] = useState({ done: 0, total: 0 })
  const [summary, setSummary] = useState<{ success: number; failed: number } | null>(null)
  // Stock lands in a warehouse of the active branch (owner/admin on "All
  // branches": their write branch). Single-branch: every warehouse, as before.
  const multiBranch = useIsMultiBranch()
  const { settings } = useSettings()
  const sizesOn = sizesEnabled(settings.retail)
  // Kafel / food / perfume shops: Bolim = their own product group, plus unit / brand / korobka columns.
  const freeBolim = !!onlySizeType(settings.retail) || !['clothing', 'shoe', 'mixed'].includes(settings.retail.profile)
  const cols = columnsFor(freeBolim)
  const writeBranchId = useWriteBranchId()
  async function loadWarehouses(supabase: ReturnType<typeof createClient>): Promise<WarehouseRow[]> {
    const { data } = await supabase.from('warehouses').select('id, name, type, branch_id').order('created_at')
    const all = (data ?? []) as WarehouseRow[]
    return multiBranch && writeBranchId ? all.filter(w => w.branch_id === writeBranchId) : all
  }

  function downloadTemplate() {
    const ws = freeBolim ? XLSX.utils.aoa_to_sheet([
      ['Mahsulot nomi', 'Razmer', 'Rang', 'Olish narxi', 'Sotuv narxi', 'Miqdor', 'Bolim', 'Shtrix kod', 'Davlat', 'Birlik', 'Brend', 'Korobka m²', 'Korobka dona'],
      settings.retail.profile === 'tile'
        ? ['Keramogranit Calacatta', '60x120', 'Oq', 140000, 185000, 144, 'Keramogranit', '', 'Italiya', 'm2', 'Italon', 1.44, 2]
        : ['Mahsulot nomi', '', '', 10000, 15000, 10, 'Guruh nomi', '', '', 'dona', '', '', ''],
    ]) : XLSX.utils.aoa_to_sheet([
      ['Mahsulot nomi', 'Razmer', 'Rang', 'Olish narxi', 'Sotuv narxi', 'Miqdor', 'Bolim', 'Shtrix kod', 'Davlat'],
      // Barcode left empty: a real-looking GS1 code here gets copied into live data.
      ["Klassik ko'ylak", 'M', 'Oq', 50000, 80000, 10, 'Kiyimlar', '', 'Turkiya'],
    ])
    ws['!cols'] = [{ wch: 28 }, { wch: 9 }, { wch: 10 }, { wch: 12 }, { wch: 12 }, { wch: 9 }, { wch: 12 }, { wch: 18 }, { wch: 14 }]
    const wb = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(wb, ws, 'Mahsulotlar')
    XLSX.writeFile(wb, 'mahsulot_import_shablon.xlsx')
  }

  function reset() {
    setStep('upload')
    setFileName('')
    setParsedRows([])
    setSummary(null)
    setFilter('all')
    setReasonFilter(null)
    setBulkValue('')
    setTargetWarehouseId('')
    setFileKey(null)
    setPrevImport(null)
    setDupConfirmOpen(false)
    if (fileInputRef.current) fileInputRef.current.value = ''
  }

  function handleClose(next: boolean) {
    if (importing) return
    if (!next) reset()
    onOpenChange(next)
  }

  async function handleFile(file: File) {
    setParsing(true)
    setFileName(file.name)
    try {
      const supabase = createClient()
      const wh = await loadWarehouses(supabase)
      setWarehouses(wh)

      const buf = await file.arrayBuffer()
      const [hash, companyId] = await Promise.all([fileHash(buf), getCompanyId(supabase)])
      if (hash && companyId) {
        setFileKey({ companyId, hash })
        setPrevImport(findImported(companyId, hash))
      } else {
        setFileKey(null)
        setPrevImport(null)
      }
      setDupConfirmOpen(false)
      const wb = XLSX.read(buf, { type: 'array' })
      const sheet = wb.Sheets[wb.SheetNames[0]]
      const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, { defval: '' })

      if (rows.length === 0) {
        toast.error('Fayl bo‘sh')
        setParsing(false)
        return
      }

      const parsed = rows.map((r, i) => validate(fromExcel(r), i + 2, sizesOn, freeBolim))
      setParsedRows(parsed)
      setTargetWarehouseId(suggestWarehouse(wh, parsed))
      setFilter(parsed.some(r => r.errors.length > 0) ? 'errors' : 'all')
      setStep('preview')
    } catch {
      toast.error('Faylni o‘qib bo‘lmadi')
    }
    setParsing(false)
  }

  const updateCell = useCallback((rowNumber: number, field: Field, value: string) => {
    setParsedRows(rows => rows.map(r => {
      if (r.rowNumber !== rowNumber) return r
      const { rowNumber: n, errors: _e, ...fields } = r
      void _e
      return validate({ ...fields, [field]: value }, n, sizesOn, freeBolim)
    }))
  }, [sizesOn, freeBolim])

  const removeRow = useCallback((rowNumber: number) => {
    setParsedRows(rows => rows.filter(r => r.rowNumber !== rowNumber))
  }, [])

  const validCount = useMemo(() => parsedRows.filter(r => r.errors.length === 0).length, [parsedRows])
  const invalidCount = parsedRows.length - validCount

  // Error reasons with counts (a row can have several).
  const reasons = useMemo(() => {
    const m = new Map<string, number>()
    parsedRows.forEach(r => r.errors.forEach(e => m.set(e.msg, (m.get(e.msg) ?? 0) + 1)))
    return [...m.entries()].sort((a, b) => b[1] - a[1])
  }, [parsedRows])

  const visibleRows = useMemo(() => parsedRows.filter(r => {
    if (filter === 'errors' && r.errors.length === 0) return false
    if (filter === 'valid' && r.errors.length > 0) return false
    if (reasonFilter && !r.errors.some(e => e.msg === reasonFilter)) return false
    return true
  }), [parsedRows, filter, reasonFilter])

  function applyBulk() {
    const ids = new Set(visibleRows.map(r => r.rowNumber))
    setParsedRows(rows => rows.map(r => {
      if (!ids.has(r.rowNumber)) return r
      const { rowNumber: n, errors: _e, ...fields } = r
      void _e
      return validate({ ...fields, [bulkField]: bulkValue }, n, sizesOn, freeBolim)
    }))
    toast.success(`${ids.size} ta qatorga qo'llandi`)
  }

  function removeVisible() {
    const ids = new Set(visibleRows.map(r => r.rowNumber))
    setParsedRows(rows => rows.filter(r => !ids.has(r.rowNumber)))
    setReasonFilter(null)
  }

  function downloadErrors() {
    const bad = parsedRows.filter(r => r.errors.length > 0)
    const ws = XLSX.utils.aoa_to_sheet([
      ['Qator', 'Mahsulot nomi', 'Razmer', 'Rang', 'Olish narxi', 'Sotuv narxi', 'Miqdor', 'Bolim', 'Shtrix kod', 'Davlat', 'Xato'],
      ...bad.map(r => [r.rowNumber, r.name, r.size, r.color, r.purchasePrice, r.sellingPrice, r.quantity, r.bolim, r.barcode, r.country, r.errors.map(e => e.msg).join('; ')]),
    ])
    const wb = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(wb, ws, 'Xatolar')
    XLSX.writeFile(wb, 'import_xatolar.xlsx')
  }

  function requestImport() {
    if (prevImport && !dupConfirmOpen) { setDupConfirmOpen(true); return }
    void registerAndImport(dupConfirmOpen)
  }

  // Server-side duplicate guard (retail_import_batches, migration 20261201000004):
  // the file hash is registered before any row is written. Same file again ->
  // 'duplicate_import' (DETAIL = first import time); after the explicit
  // "import anyway" confirm the owner / admin re-registers with p_force.
  async function registerAndImport(force: boolean) {
    if (!fileKey) { void runImport(false); return } // no hash (non-HTTPS): local guard only
    setImporting(true)
    const { error } = await createClient().rpc('register_import_batch' as never, {
      p_hash: fileKey.hash, p_rows: validCount, p_file_name: fileName, p_force: force,
    } as never)
    if (error) {
      setImporting(false)
      const e = error as { message: string; details?: string | null }
      if (e.message.includes('duplicate_import')) {
        setPrevImport({ at: e.details || new Date().toISOString(), name: prevImport?.name ?? '' })
        setDupConfirmOpen(true)
      } else if (e.message.includes('forbidden')) {
        toast.error(t('catalogAudit.importForceForbidden'))
      } else {
        toast.error(t('common.error'))
      }
      return
    }
    void runImport(!force)
  }

  async function runImport(releaseIfEmpty: boolean) {
    setDupConfirmOpen(false)
    setImporting(true)
    const supabase = createClient()
    const release = async () => {
      if (releaseIfEmpty && fileKey) await supabase.rpc('release_import_batch' as never, { p_hash: fileKey.hash } as never)
    }

    const wh = await loadWarehouses(supabase)
    const warehouse = wh.find(w => w.id === targetWarehouseId)
    if (!warehouse) {
      setWarehouses(wh)
      await release()
      setImporting(false)
      toast.error('Ombor topilmadi — omborni qayta tanlang')
      return
    }

    const { data: groupData } = await supabase.from('product_groups').select('id, name, size_type')
    let groups = (groupData ?? []) as { id: string; name: string; size_type: string }[]

    async function ensureGroup(name: string, sizeType: string): Promise<string> {
      if (groups.some(g => g.name === name)) return name
      const { data, error } = await supabase.rpc('create_product_group', {
        p_data: { name, size_type: sizeType, status: 'active' },
      })
      if (!error && data) groups = [...groups, { id: data as string, name, size_type: sizeType }]
      return name
    }

    type ProductInfo = { id: string; name: string; category: string | null; colors: string[] | null; size_type: string | null }
    // size_type is not in the generated types yet; fall back without it so a missing
    // column never turns into "no products found" (which would duplicate every product).
    let prodRes = await fetchAllRows((from, to) => supabase.from('products').select('id, name, category, colors, size_type' as 'id, name, category, colors').order('id').range(from, to))
    if (prodRes.error) prodRes = await fetchAllRows((from, to) => supabase.from('products').select('id, name, category, colors').order('id').range(from, to))
    if (prodRes.error) {
      await release()
      setImporting(false)
      toast.error('Mahsulotlar ro‘yxatini o‘qib bo‘lmadi')
      return
    }
    let productsList = prodRes.data as unknown as ProductInfo[]
    // Existing variant spellings per product: XXL / 2XL and 'qora' / 'Qora' are
    // matched to what the product already has instead of forking a new variant.
    const variantRes = await fetchAllRows<{ product_id: string; size: string | null; color: string | null }>((from, to) =>
      supabase.from('product_sizes').select('product_id, size, color').order('id').range(from, to))
    const sizesOf = new Map<string, string[]>()
    const colorsOf = new Map<string, string[]>()
    for (const v of variantRes.data ?? []) {
      if (v.size) sizesOf.set(v.product_id, [...(sizesOf.get(v.product_id) ?? []), v.size])
      if (v.color) colorsOf.set(v.product_id, [...(colorsOf.get(v.product_id) ?? []), v.color])
    }
    // Colours / sizes of every imported row per product, applied after the loop.
    const touched = new Map<string, { product: ProductInfo; colors: Set<string>; sizes: Set<string>; country: string }>()

    const validRows = parsedRows.filter(r => r.errors.length === 0)
    let successCount = 0
    let failCount = parsedRows.length - validRows.length
    let barcodeFailed = 0
    let metaFailedEarly = 0
    setProgress({ done: 0, total: validRows.length })

    for (const [i, row] of validRows.entries()) {
      setProgress({ done: i, total: validRows.length })
      const name = row.name.trim()
      const purchasePrice = toNumber(row.purchasePrice) ?? 0
      const sellingPrice = toNumber(row.sellingPrice) ?? 0
      const quantity = toNumber(row.quantity) ?? 0

      let product = productsList.find(p => p.name.trim().toLowerCase() === name.toLowerCase())
      if (!product) {
        const groupName = row.bolim.trim()
        // Single-size-type shop (kafel): its type; legacy clothing/shoe split otherwise.
        const onlyType = onlySizeType(settings.retail)
        const sizeType = onlyType ?? (freeBolim ? (settings.retail.sizeTypes[0] ?? 'universal') : row.bolim === 'Kiyimlar' ? 'clothing' : 'shoe')
        const categoryName = groupName ? await ensureGroup(groupName, sizeType) : ''
        const { data: newProductId, error: prodErr } = await supabase.rpc('create_product', {
          p_data: {
            name,
            category: categoryName || null,
            price: sellingPrice,
            // Blank unit in a korobka (kafel) shop = m², as the product form defaults.
            ...(unitCode(row.unit ?? '') ? { unit: unitCode(row.unit ?? '') } : settings.retail.packs ? { unit: 'm2' } : {}),
            ...(row.brand?.trim() ? { brand: row.brand.trim() } : {}),
            min_stock: 0,
            colors: row.color ? [row.color] : [],
            status: 'active',
            warehouse_id: warehouse.id,
            ...(onlyType ? { size_type: onlyType } : {}),
          },
        })
        if (prodErr || !newProductId) { failCount++; continue }
        const boxM2 = toNumber(row.boxM2 ?? '') ?? 0
        if (boxM2 > 0) {
          const boxPcs = toNumber(row.boxPcs ?? '') ?? 0
          const { error: packErr } = await supabase.rpc('set_product_pack' as never, { p_id: newProductId, p_box_m2: boxM2, p_box_pcs: boxPcs > 0 ? boxPcs : null } as never)
          if (packErr) metaFailedEarly++
        }
        product = { id: newProductId as string, name, category: categoryName, colors: row.color ? [row.color] : [], size_type: null }
        productsList = [...productsList, product]
      }

      const size = resolveSize(row.size, sizesOf.get(product.id) ?? [])
      const color = resolveColor(row.color, [...(product.colors ?? []), ...(colorsOf.get(product.id) ?? [])])
      sizesOf.set(product.id, [...(sizesOf.get(product.id) ?? []), size])
      if (color) colorsOf.set(product.id, [...(colorsOf.get(product.id) ?? []), color])

      // stock_in creates-or-increments product_sizes atomically (no
      // client-side read of the current stock value) and writes the
      // matching stock_in_entries ledger row in the same transaction.
      const { error: sizeErr } = await supabase.rpc('stock_in', {
        p_entries: [{
          product_id: product.id,
          product_name: product.name,
          category: product.category,
          size,
          color,
          quantity,
          purchase_price: purchasePrice,
          selling_price: sellingPrice,
          warehouse_id: warehouse.id,
        }],
      })

      if (sizeErr) { failCount++; continue }
      const seen = touched.get(product.id) ?? { product, colors: new Set<string>(), sizes: new Set<string>(), country: '' }
      if (color) seen.colors.add(color)
      if (!seen.country) seen.country = countryCode(row.country) ?? ''
      seen.sizes.add(size)
      touched.set(product.id, seen)
      if (row.barcode) {
        const { data: ps } = await supabase.from('product_sizes').select('id, barcode')
          .eq('product_id', product.id).eq('warehouse_id', warehouse.id).eq('size', size).eq('color', color)
          .limit(1).maybeSingle()
        if (ps && ps.barcode !== row.barcode) {
          const { error: bErr } = await supabase.rpc('set_product_size_barcode', { p_id: ps.id, p_barcode: row.barcode })
          if (bErr) barcodeFailed++
        }
      }
      successCount++
    }

    // products.colors: merge every colour of the file (create_product only got the first row's).
    // products.size_type: set from the sizes when still empty. Both via SECURITY DEFINER RPCs.
    let metaFailed = metaFailedEarly
    for (const { product, colors, sizes, country } of touched.values()) {
      if (country) {
        const { error } = await supabase.rpc('set_product_country' as never, { p_id: product.id, p_country: country } as never)
        if (error) metaFailed++
      }
      const existing = product.colors ?? []
      const merged = mergeColors(existing, colors)
      if (merged.length !== existing.length) {
        const { error } = await supabase.rpc('update_product', { p_id: product.id, p_data: { colors: merged } })
        if (error) metaFailed++
      }
      if (!product.size_type) {
        const groupType = groups.find(g => g.name === product.category)?.size_type
        const sizeType = inferSizeType(sizes, groupType)
        if (sizeType) {
          const { error } = await supabase.rpc('set_product_size_type' as never, { p_id: product.id, p_size_type: sizeType } as never)
          if (error) metaFailed++
        }
      }
    }

    if (successCount > 0 && fileKey) rememberImported(fileKey.companyId, fileKey.hash, fileName)
    // Nothing stored: free the registration so the corrected file is not flagged as a duplicate.
    if (successCount === 0) await release()
    setImporting(false)
    if (metaFailed) toast.warning(`Rang yoki razmer turi saqlanmadi: ${metaFailed}`)
    if (barcodeFailed) toast.warning(`Shtrix kod qo'yilmadi (band yoki noto'g'ri): ${barcodeFailed}`)
    setSummary({ success: successCount, failed: failCount })
    setStep('done')
    onImported()
  }

  const filterBtn = (key: Filter, label: string) => (
    <button
      type="button"
      onClick={() => { setFilter(key); setReasonFilter(null) }}
      className={`rounded-lg px-3 py-1.5 text-[13px] font-medium transition-colors ${filter === key && !reasonFilter
        ? 'bg-white dark:bg-gray-900 shadow-sm border border-gray-100 dark:border-gray-700 text-gray-900 dark:text-gray-100'
        : 'border border-transparent text-gray-500 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100'}`}
    >
      {label}
    </button>
  )

  const wide = step === 'preview'

  return (
    <Dialog open={open} onOpenChange={handleClose}>
      <DialogContent className={wide ? 'flex h-[94dvh] flex-col sm:max-w-[min(96vw,1500px)]' : 'sm:max-w-3xl'}>
        <DialogHeader>
          <DialogTitle>Excel orqali import qilish</DialogTitle>
        </DialogHeader>

        {step === 'upload' && (
          <div className="mt-2 space-y-4">
            <div className="rounded-lg border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-800/60 p-4">
              <p className="text-sm text-gray-600 dark:text-gray-400 mb-3">
                Avval shablonni yuklab oling, uni to&apos;ldiring va qayta yuklang.
              </p>
              <button
                type="button"
                onClick={downloadTemplate}
                className="inline-flex items-center gap-2 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3.5 py-2 text-[13px] font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors"
              >
                <Download className="h-3.5 w-3.5" />
                Shablonni yuklab olish
              </button>
            </div>

            <div>
              <input
                ref={fileInputRef}
                type="file"
                accept=".xlsx,.xls"
                className="hidden"
                onChange={e => { const f = e.target.files?.[0]; if (f) handleFile(f) }}
              />
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                disabled={parsing}
                className="w-full flex flex-col items-center justify-center gap-2 rounded-lg border-2 border-dashed border-gray-200 dark:border-gray-700 py-10 text-gray-500 dark:text-gray-400 hover:border-gray-400 dark:hover:border-gray-500 hover:bg-gray-50 dark:hover:bg-gray-800/40 transition-colors disabled:opacity-50"
              >
                {parsing ? (
                  <Loader2 className="h-6 w-6 animate-spin" />
                ) : (
                  <Upload className="h-6 w-6" />
                )}
                <span className="text-sm font-medium">
                  {parsing ? 'Fayl o‘qilmoqda...' : "Excel faylni tanlash uchun bosing"}
                </span>
                {fileName && !parsing && <span className="text-[12px] text-gray-400 dark:text-gray-500">{fileName}</span>}
              </button>
            </div>
          </div>
        )}

        {step === 'preview' && (
          <div className="flex min-h-0 flex-1 flex-col gap-3">
            {/* Target warehouse: all stock of this file goes here */}
            <div className="flex flex-wrap items-center gap-2 text-[13px]">
              <span className="text-gray-500 dark:text-gray-400">Ombor:</span>
              {warehouses.length > 0 ? (
                <select
                  value={targetWarehouseId}
                  onChange={e => setTargetWarehouseId(e.target.value)}
                  disabled={importing}
                  className="h-8 min-w-[200px] rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-2 text-[13px] text-gray-900 dark:text-gray-100 outline-none focus:border-gray-400 dark:focus:border-gray-500"
                >
                  {!targetWarehouseId && <option value="">Tanlang</option>}
                  {warehouses.map(w => <option key={w.id} value={w.id}>{w.name}</option>)}
                </select>
              ) : (
                <span className="text-red-700 dark:text-red-400">Ombor topilmadi (Omborlar bo&apos;limida yarating)</span>
              )}
              <span className="text-gray-400 dark:text-gray-500">Barcha qoldiq shu omborga kirim qilinadi</span>
            </div>

            {/* Same file already imported: explicit second click required */}
            {prevImport && dupConfirmOpen && (
              <div className="rounded-lg border border-amber-200 dark:border-amber-500/30 bg-amber-50 dark:bg-amber-500/10 p-3 text-[13px] text-amber-800 dark:text-amber-300">
                <p className="font-medium">Bu fayl {formatDate(prevImport.at)} da allaqachon import qilingan{prevImport.name ? ` (${prevImport.name})` : ''}.</p>
                <p className="mt-1">Qayta import qilinsa, qoldiq ikkinchi marta qo&apos;shiladi. Davom etish uchun &quot;Baribir import qilish&quot; tugmasini bosing.</p>
              </div>
            )}

            {/* Counters + filters */}
            <div className="flex flex-wrap items-center gap-3 text-[13px]">
              <span className="inline-flex items-center gap-1.5 rounded-full bg-green-100 dark:bg-green-500/10 text-green-700 dark:text-green-400 px-2.5 py-1 font-medium">
                <CheckCircle2 className="h-3.5 w-3.5" />
                {validCount} ta to&apos;g&apos;ri
              </span>
              {invalidCount > 0 && (
                <span className="inline-flex items-center gap-1.5 rounded-full bg-red-100 dark:bg-red-500/10 text-red-700 dark:text-red-400 px-2.5 py-1 font-medium">
                  <XCircle className="h-3.5 w-3.5" />
                  {invalidCount} ta xato
                </span>
              )}
              <span className="text-gray-400 dark:text-gray-500">Jami {parsedRows.length} qator</span>
              <div className="ml-auto flex items-center gap-1 rounded-lg bg-gray-50 dark:bg-gray-800/60 p-1">
                {filterBtn('all', `Hammasi (${parsedRows.length})`)}
                {filterBtn('errors', `Xatolar (${invalidCount})`)}
                {filterBtn('valid', `To'g'ri (${validCount})`)}
              </div>
            </div>

            {/* Error reasons: click to show only those rows */}
            {reasons.length > 0 && (
              <div className="rounded-lg border border-red-100 dark:border-red-500/20 bg-red-50/50 dark:bg-red-500/5 p-3">
                <div className="mb-2 flex items-center justify-between gap-2">
                  <p className="text-[12px] font-medium text-red-700 dark:text-red-400">Xato sabablari (bosing — faqat shu qatorlar ko&apos;rinadi)</p>
                  <button type="button" onClick={downloadErrors} className="inline-flex items-center gap-1.5 text-[12px] text-gray-600 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100">
                    <Download className="h-3.5 w-3.5" /> Xatolarni Excelga yuklash
                  </button>
                </div>
                <div className="flex flex-wrap gap-2">
                  {reasons.map(([msg, n]) => (
                    <button
                      key={msg}
                      type="button"
                      onClick={() => { setReasonFilter(reasonFilter === msg ? null : msg); setFilter('all') }}
                      className={`rounded-full px-2.5 py-1 text-xs transition-colors ${reasonFilter === msg
                        ? 'bg-red-600 text-white'
                        : 'bg-white dark:bg-gray-900 border border-red-200 dark:border-red-500/30 text-red-700 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-500/10'}`}
                    >
                      {msg} · {n}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {/* Bulk edit of the rows currently shown */}
            <div className="flex flex-wrap items-center gap-2 text-[13px]">
              <span className="text-gray-500 dark:text-gray-400">Ko&apos;rinayotgan {visibleRows.length} ta qatorga:</span>
              <select
                value={bulkField}
                onChange={e => { setBulkField(e.target.value as Field); setBulkValue('') }}
                className="h-8 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-2 text-[13px] text-gray-900 dark:text-gray-100 outline-none focus:border-gray-400 dark:focus:border-gray-500"
              >
                {cols.map(c => <option key={c.field} value={c.field}>{c.label}</option>)}
              </select>
              {bulkField === 'bolim' && !freeBolim ? (
                <select
                  value={bulkValue}
                  onChange={e => setBulkValue(e.target.value)}
                  className="h-8 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-2 text-[13px] text-gray-900 dark:text-gray-100 outline-none focus:border-gray-400 dark:focus:border-gray-500"
                >
                  <option value="">Tanlang</option>
                  {BOLIMS.map(b => <option key={b} value={b}>{b}</option>)}
                </select>
              ) : (
                <input
                  value={bulkValue}
                  onChange={e => setBulkValue(e.target.value)}
                  placeholder="Qiymat"
                  className="h-8 w-40 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-2 text-[13px] text-gray-900 dark:text-gray-100 outline-none focus:border-gray-400 dark:focus:border-gray-500"
                />
              )}
              <Button size="sm" variant="outline" onClick={applyBulk} disabled={visibleRows.length === 0 || (bulkField === 'bolim' && !freeBolim && !bulkValue)}>
                Qo&apos;llash
              </Button>
              <Button size="sm" variant="outline" onClick={removeVisible} disabled={visibleRows.length === 0} className="text-red-600 dark:text-red-400">
                <Trash2 className="h-3.5 w-3.5" /> Ko&apos;rinayotganlarni o&apos;chirish
              </Button>
            </div>

            {/* Full table, editable */}
            <div className="min-h-0 flex-1 overflow-auto rounded-lg border border-gray-200 dark:border-gray-700">
              <table className="w-full text-[13px]">
                <thead className="sticky top-0 z-10 bg-gray-50 dark:bg-gray-800">
                  <tr className="border-b border-gray-200 dark:border-gray-700">
                    <th className="px-2 py-2 text-left font-medium text-gray-500 dark:text-gray-400 w-[50px]">#</th>
                    {cols.map(c => (
                      <th key={c.field} className={`px-2 py-2 font-medium text-gray-500 dark:text-gray-400 ${c.num ? 'text-right' : 'text-left'} ${c.width}`}>{c.label}</th>
                    ))}
                    <th className="px-2 py-2 text-left font-medium text-gray-500 dark:text-gray-400 min-w-[240px]">Holat</th>
                    <th className="w-[40px]" />
                  </tr>
                </thead>
                <tbody>
                  {visibleRows.map(row => (
                    <ImportRow key={row.rowNumber} row={row} cols={cols} freeBolim={freeBolim} onChange={updateCell} onRemove={removeRow} />
                  ))}
                  {visibleRows.length === 0 && (
                    <tr><td colSpan={cols.length + 3} className="px-3 py-10 text-center text-gray-400 dark:text-gray-500">Qator yo&apos;q</td></tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {step === 'done' && summary && (
          <div className="mt-2 flex flex-col items-center gap-3 py-8 text-center">
            <FileSpreadsheet className="h-10 w-10 text-gray-400 dark:text-gray-500" />
            <p className="text-sm font-medium text-gray-900 dark:text-gray-100">
              {summary.success} ta mahsulot muvaffaqiyatli qo&apos;shildi
            </p>
            {summary.failed > 0 && (
              <p className="text-sm text-red-600 dark:text-red-400">{summary.failed} ta qator xato</p>
            )}
          </div>
        )}

        <DialogFooter className="mt-2">
          {step === 'upload' && (
            <Button variant="outline" onClick={() => handleClose(false)}>Bekor qilish</Button>
          )}
          {step === 'preview' && (
            <>
              {importing && (
                <span className="mr-auto self-center text-[13px] text-gray-500 dark:text-gray-400">
                  Import qilinmoqda: {progress.done} / {progress.total}
                </span>
              )}
              <Button variant="outline" onClick={reset} disabled={importing}>Orqaga</Button>
              {dupConfirmOpen && !importing && (
                <Button variant="outline" onClick={() => setDupConfirmOpen(false)}>Bekor qilish</Button>
              )}
              <Button onClick={requestImport} disabled={importing || validCount === 0 || !targetWarehouseId}>
                {importing
                  ? <><Loader2 className="h-4 w-4 animate-spin" /> Import qilinmoqda...</>
                  : dupConfirmOpen ? `Baribir import qilish (${validCount} ta)` : `Tasdiqlash (${validCount} ta)`}
              </Button>
            </>
          )}
          {step === 'done' && (
            <Button onClick={() => handleClose(false)}>Yopish</Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

const cellInput = 'h-8 w-full rounded-md border bg-white dark:bg-gray-900 px-2 text-[13px] text-gray-900 dark:text-gray-100 outline-none transition-colors'

/** Memoized: editing one cell re-renders only its row, even with ~1000 rows. */
const ImportRow = memo(function ImportRow({ row, cols, freeBolim, onChange, onRemove }: {
  row: ParsedRow
  cols: typeof COLUMNS
  freeBolim: boolean
  onChange: (rowNumber: number, field: Field, value: string) => void
  onRemove: (rowNumber: number) => void
}) {
  const bad = new Set(row.errors.map(e => e.field))
  const ok = row.errors.length === 0
  return (
    <tr className={`border-b border-gray-100 dark:border-gray-800 ${ok ? '' : 'bg-red-50/40 dark:bg-red-500/5'}`}>
      <td className="px-2 py-1 text-gray-400 dark:text-gray-500 tabular-nums">{row.rowNumber}</td>
      {cols.map(c => {
        const err = bad.has(c.field)
        const border = err
          ? 'border-red-300 dark:border-red-500/50 focus:border-red-500'
          : 'border-gray-200 dark:border-gray-700 focus:border-gray-400 dark:focus:border-gray-500'
        return (
          <td key={c.field} className="px-1 py-1">
            {c.field === 'bolim' && !freeBolim ? (
              <select value={row.bolim} onChange={e => onChange(row.rowNumber, 'bolim', e.target.value)} className={`${cellInput} ${border}`}>
                {!BOLIMS.includes(row.bolim) && <option value={row.bolim}>{row.bolim || '—'}</option>}
                {BOLIMS.map(b => <option key={b} value={b}>{b}</option>)}
              </select>
            ) : (
              <input
                value={row[c.field]}
                onChange={e => onChange(row.rowNumber, c.field, e.target.value)}
                inputMode={c.num ? 'decimal' : undefined}
                className={`${cellInput} ${border} ${c.num ? 'text-right tabular-nums' : ''} ${c.field === 'barcode' ? 'font-mono' : ''}`}
              />
            )}
          </td>
        )
      })}
      <td className="px-2 py-1">
        {ok ? (
          <span className="text-green-700 dark:text-green-400 font-medium">To&apos;g&apos;ri</span>
        ) : (
          <span className="text-red-700 dark:text-red-400 text-[12px] leading-snug">{row.errors.map(e => e.msg).join(', ')}</span>
        )}
      </td>
      <td className="px-1 py-1">
        <button type="button" onClick={() => onRemove(row.rowNumber)} aria-label="Qatorni o'chirish" className="rounded-md p-1.5 text-gray-400 hover:bg-gray-100 hover:text-red-600 dark:hover:bg-gray-800 dark:hover:text-red-400 transition-colors">
          <Trash2 className="h-3.5 w-3.5" />
        </button>
      </td>
    </tr>
  )
})
