'use client'

// Jir bo'yicha kirim (fat-% batches, e.g. qaymoq / sut): each row is
// product, kg, jir %, jir narxi (price of 1 % fat per kg). As in the client's
// Excel: kg narxi = jir % × jir narxi, summa = kg narxi × kg.
// Stock is kept per batch (partiya) = one variant per fat %: product_sizes
// size '45%' (merged with an existing batch of the same %), so stock, POS,
// sales, write-offs and transfers all see "qaymoq · 45%" as its own batch.
// No expiry date. One stock_in call for the whole document.

import { getBaseCurrency } from '@/lib/currency/base'
import { useEffect, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { ArrowLeft, Download, FileSpreadsheet, Loader2, Plus, Save, Trash2 } from 'lucide-react'
import { toast } from '@/lib/toast'
import { createClient } from '@/lib/supabase/client'
import { fetchAllRows } from '@/lib/supabase/helpers'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { useSettings } from '@/lib/useSettings'
import { localYmd } from '@/lib/utils/date'
import { useWarehouseScope, branchAwareErrorKey } from '@/lib/branchStock'
import { SearchSelect } from '@/components/ui/SearchSelect'
import { cn } from '@/lib/utils'
import { fatBatchSize } from '@/lib/fatBatch'
import { DateInput } from '@/components/ui/date-input'

interface Product { id: string; name: string; sku: string; category: string }
interface Supplier { id: string; name: string }
interface Warehouse { id: string; name: string; branch_id: string | null }
interface Row { key: string; productId: string; kg: string; fat: string; fatPrice: string; rawProduct?: string }

let seq = 0
const newKey = () => `j${Date.now().toString(36)}${(seq++).toString(36)}`
const norm = (s: unknown) => String(s ?? '').toLowerCase().replace(/\s+/g, ' ').trim()
const num = (v: string) => { const s = v.replace(/[\s ]/g, '').replace(',', '.').replace('%', ''); return s === '' ? NaN : Number(s) }
const money = (v: number) => (getBaseCurrency() === 'USD' ? Math.round(v * 100) / 100 : Math.round(v)).toLocaleString('ru-RU')
const cell = 'h-8 w-full rounded-md border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-2 text-[13px] text-gray-900 dark:text-gray-100 outline-none focus:border-gray-400 dark:focus:border-gray-500'

export default function FatKirimPage() {
  const { t } = useLanguage()
  const router = useRouter()
  const { scope, label: warehouseLabel } = useWarehouseScope()
  // The menu already hides this dairy screen; a typed-in address must not open it either.
  const { settings, loading: settingsLoading } = useSettings()
  useEffect(() => {
    if (!settingsLoading && !settings.retail.fatBatches) router.replace('/kirim')
  }, [settingsLoading, settings.retail.fatBatches, router])

  const [products, setProducts] = useState<Product[]>([])
  const [suppliers, setSuppliers] = useState<Supplier[]>([])
  const [warehouses, setWarehouses] = useState<Warehouse[]>([])
  const [loading, setLoading] = useState(true)
  const [warehouseId, setWarehouseId] = useState('')
  const [supplierId, setSupplierId] = useState('')
  const [date, setDate] = useState(localYmd())
  const [note, setNote] = useState('')
  const emptyRow = (): Row => ({ key: newKey(), productId: '', kg: '', fat: '', fatPrice: '' })
  const [rows, setRows] = useState<Row[]>(() => [emptyRow()])
  const [saving, setSaving] = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    const supabase = createClient()
    Promise.all([
      fetchAllRows<{ id: string; name: string; sku: string | null; category: string | null }>((from, to) =>
        supabase.from('products').select('id, name, sku, category').eq('status', 'active').order('name').order('id').range(from, to)),
      supabase.from('suppliers').select('id, name').order('name'),
      supabase.from('warehouses').select('id, name, branch_id').order('created_at'),
    ]).then(([p, s, w]) => {
      setProducts(p.data.map(x => ({ id: x.id, name: x.name, sku: x.sku ?? '', category: x.category ?? '' })))
      setSuppliers((s.data ?? []) as Supplier[])
      const wl = scope((w.data ?? []) as Warehouse[])
      setWarehouses(wl)
      setWarehouseId(prev => prev || wl[0]?.id || '')
      setLoading(false)
    })
  }, [scope])

  const productById = useMemo(() => new Map(products.map(p => [p.id, p])), [products])
  const productOptions = useMemo(() => products.map(p => ({ value: p.id, label: p.name, sublabel: p.sku || p.category || undefined })), [products])
  const supplierOptions = useMemo(() => suppliers.map(s => ({ value: s.id, label: s.name })), [suppliers])
  const patch = (key: string, p: Partial<Row>) => setRows(prev => prev.map(r => (r.key === key ? { ...r, ...p } : r)))

  const checked = rows.map(r => {
    const kg = num(r.kg), fat = num(r.fat), fatPrice = num(r.fatPrice)
    const kgPrice = Number.isFinite(fat) && Number.isFinite(fatPrice) ? Math.round(fat * fatPrice * 100) / 100 : NaN
    const total = Number.isFinite(kgPrice) && Number.isFinite(kg) ? Math.round(kgPrice * kg * 100) / 100 : NaN
    const errors: string[] = []
    if (!r.productId) errors.push(t('fatKirim.err.product'))
    if (!Number.isFinite(kg) || kg <= 0) errors.push(t('fatKirim.err.kg'))
    if (!Number.isFinite(fat) || fat <= 0 || fat > 100) errors.push(t('fatKirim.err.fat'))
    if (!Number.isFinite(fatPrice) || fatPrice < 0) errors.push(t('fatKirim.err.fatPrice'))
    return { r, kg, fat, fatPrice, kgPrice, total, errors }
  })
  const filled = checked.filter(c => c.r.productId || c.r.kg || c.r.fat || c.r.rawProduct)
  const bad = filled.filter(c => c.errors.length > 0)
  const totalKg = filled.reduce((s, c) => s + (Number.isFinite(c.kg) ? c.kg : 0), 0)
  const totalSum = filled.reduce((s, c) => s + (Number.isFinite(c.total) ? c.total : 0), 0)

  // Batches this document creates / tops up: product + fat %.
  const batches = (() => {
    const m = new Map<string, { name: string; fat: number; kg: number; sum: number }>()
    for (const c of filled) {
      if (c.errors.length) continue
      const k = `${c.r.productId}|${fatBatchSize(c.fat)}`
      const b = m.get(k) ?? { name: productById.get(c.r.productId)?.name ?? '', fat: c.fat, kg: 0, sum: 0 }
      b.kg += c.kg; b.sum += c.total
      m.set(k, b)
    }
    return [...m.values()].sort((a, b) => a.name.localeCompare(b.name) || a.fat - b.fat)
  })()

  async function downloadTemplate() {
    const XLSX = await import('xlsx')
    const head = ['Mahsulot nomi', 'Kg', 'Jir %', 'Jir narxi', 'Kg narxi', 'Summa']
    const name = products[0]?.name ?? 'qaymoq'
    const ws = XLSX.utils.aoa_to_sheet([head, [name, 400, 45, 900], [name, 400, 50, 900]])
    // Same formulas as the client's sheet: kg narxi = jir % × jir narxi, summa = kg narxi × kg.
    for (const r of [2, 3]) {
      ws[`E${r}`] = { t: 'n', f: `C${r}*D${r}` }
      ws[`F${r}`] = { t: 'n', f: `E${r}*B${r}` }
    }
    ws['!cols'] = [{ wch: 28 }, { wch: 10 }, { wch: 10 }, { wch: 12 }, { wch: 14 }, { wch: 16 }]
    const wb = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(wb, ws, 'Jir kirim')
    XLSX.writeFile(wb, 'jir_kirim_shablon.xlsx')
  }

  async function importExcel(f: File) {
    try {
      const XLSX = await import('xlsx')
      const wb = XLSX.read(await f.arrayBuffer(), { type: 'array' })
      const data = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[wb.SheetNames[0]], { header: 1, defval: '', raw: true })
      const h = data.findIndex(r => r.some(c => /maxsulot|mahsulot|tovar|товар|product|nomi/.test(norm(c))))
      const head = (h >= 0 ? data[h] : []).map(norm)
      const col = (re: RegExp, fb: number) => { const i = head.findIndex(c => re.test(c)); return i >= 0 ? i : fb }
      const c = {
        product: col(/maxsulot|mahsulot|tovar|товар|product|nomi/, 0),
        kg: col(/^kg$|miqdor|кол|вес|qty/, 1),
        fat: col(/(jir|yog|жир).*(foiz|foyiz|%|процент)|^jir %?$|жирн/, 2),
        fatPrice: col(/(jir|жир).*narx|(jir|жир).*цен/, 3),
      }
      const byName = new Map(products.map(p => [norm(p.name), p.id]))
      const bySku = new Map(products.filter(p => p.sku).map(p => [norm(p.sku), p.id]))
      const imported: Row[] = []
      for (const r of data.slice(h + 1)) {
        if (!r.some(v => String(v ?? '').trim() !== '')) continue
        const rawProduct = String(r[c.product] ?? '').trim()
        if (!rawProduct && !String(r[c.kg] ?? '').trim()) continue
        const productId = byName.get(norm(rawProduct)) ?? bySku.get(norm(rawProduct)) ?? ''
        imported.push({
          key: newKey(), productId,
          kg: String(r[c.kg] ?? '').trim(), fat: String(r[c.fat] ?? '').trim(),
          fatPrice: String(r[c.fatPrice] ?? '').trim(),
          rawProduct: productId ? undefined : rawProduct,
        })
      }
      if (imported.length === 0) { toast.error(t('bulkKirim.emptyFile')); return }
      setRows(prev => [...prev.filter(r => r.productId || r.kg || r.fat), ...imported])
      const missing = imported.filter(r => !r.productId).length
      toast.success(`${t('bulkKirim.imported')}: ${imported.length}${missing ? ` · ${t('bulkKirim.notMatched')}: ${missing}` : ''}`)
    } catch {
      toast.error(t('prodDilbah.importError'))
    }
  }

  async function save() {
    if (!warehouseId) { toast.error(t('bulkKirim.err.warehouse')); return }
    if (filled.length === 0) { toast.error(t('bulkKirim.err.empty')); return }
    if (bad.length > 0) { toast.error(`${t('bulkKirim.err.rows')}: ${bad.length}`); return }
    const sup = suppliers.find(s => s.id === supplierId)
    const entries = filled.map(c => {
      const p = productById.get(c.r.productId)!
      return {
        product_id: p.id, product_name: p.name, category: p.category,
        size: fatBatchSize(c.fat), color: '',
        quantity: Math.round(c.kg * 1000) / 1000,
        purchase_price: c.kgPrice, selling_price: null,
        warehouse_id: warehouseId,
        supplier: sup?.name ?? '', supplier_id: supplierId || null,
        entry_type: 'purchase', date,
        note: [`${t('fatKirim.fat')} ${c.fat}% × ${money(c.fatPrice)}`, note.trim()].filter(Boolean).join(' · '),
      }
    })
    setSaving(true)
    const { error } = await createClient().rpc('stock_in', { p_entries: entries as never })
    setSaving(false)
    if (error) { toast.error(t(branchAwareErrorKey(error.message))); return }
    toast.success(`${t('kirim.toasts.addSuccess')} (${entries.length})`)
    router.push('/kirim')
  }

  if (loading) return <div className="flex h-48 items-center justify-center"><Loader2 className="h-5 w-5 animate-spin text-gray-400" /></div>

  const lbl = 'mb-1 block text-[13px] font-medium text-gray-700 dark:text-gray-300'
  return (
    <div className="space-y-4 pb-6">
      <div className="flex flex-wrap items-center gap-3">
        <Link href="/kirim" className="inline-flex items-center gap-1.5 text-sm text-gray-600 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100">
          <ArrowLeft className="h-4 w-4" /> {t('plDoc.back')}
        </Link>
        <h1 className="sr-only">{t('fatKirim.title')}</h1>
      </div>

      <div className="rounded-xl border border-gray-100 dark:border-gray-800 bg-white dark:bg-gray-900 p-4 shadow-sm">
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <label className="block">
            <span className={lbl}>{t('bulkKirim.warehouse')} *</span>
            <select value={warehouseId} onChange={e => setWarehouseId(e.target.value)} className={cn(cell, 'h-9')}>
              {warehouses.length === 0 && <option value="">{t('bulkKirim.noWarehouse')}</option>}
              {warehouses.map(w => <option key={w.id} value={w.id}>{warehouseLabel(w)}</option>)}
            </select>
          </label>
          <div>
            <span className={lbl}>{t('bulkKirim.col.supplier')}</span>
            <SearchSelect options={supplierOptions} value={supplierId} onChange={setSupplierId} placeholder={t('bulkKirim.supplierPh')} />
          </div>
          <label className="block">
            <span className={lbl}>{t('bulkKirim.date')}</span>
            <DateInput value={date} max={localYmd()} onChange={e => setDate(e.target.value)} className={cn(cell, 'h-9')} />
          </label>
          <label className="block">
            <span className={lbl}>{t('kirimEntry.note')}</span>
            <input value={note} onChange={e => setNote(e.target.value)} className={cn(cell, 'h-9')} />
          </label>
        </div>

        <div className="mt-4 flex flex-wrap items-center gap-2">
          <button type="button" onClick={() => { void downloadTemplate() }}
            className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-gray-200 dark:border-gray-700 px-3 text-sm font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800">
            <Download className="h-4 w-4 text-gray-400" /> {t('bulkKirim.template')}
          </button>
          <button type="button" onClick={() => fileRef.current?.click()}
            className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-gray-200 dark:border-gray-700 px-3 text-sm font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800">
            <FileSpreadsheet className="h-4 w-4 text-gray-400" /> {t('bulkKirim.importBtn')}
          </button>
          <input ref={fileRef} type="file" accept=".xlsx,.xls,.csv" className="hidden" onChange={e => { const f = e.target.files?.[0]; if (f) void importExcel(f); e.target.value = '' }} />
        </div>
      </div>

      <div className="overflow-x-auto rounded-xl border border-gray-100 dark:border-gray-800 bg-white dark:bg-gray-900 shadow-sm">
        <table className="w-full min-w-[840px] text-[13px]">
          <thead className="bg-gray-50 dark:bg-gray-800/60">
            <tr className="text-left text-gray-500 dark:text-gray-400">
              <th className="w-10 px-2 py-2 font-medium">#</th>
              <th className="min-w-[220px] px-2 py-2 font-medium">{t('bulkKirim.col.product')} *</th>
              <th className="w-24 px-2 py-2 text-right font-medium">{t('fatKirim.kg')} *</th>
              <th className="w-24 px-2 py-2 text-right font-medium">{t('fatKirim.fatPct')} *</th>
              <th className="w-28 px-2 py-2 text-right font-medium">{t('fatKirim.fatPrice')} *</th>
              <th className="w-28 px-2 py-2 text-right font-medium">{t('fatKirim.kgPrice')}</th>
              <th className="w-32 px-2 py-2 text-right font-medium">{t('fatKirim.total')}</th>
              <th className="w-24 px-2 py-2 font-medium">{t('fatKirim.batch')}</th>
              <th className="w-10 px-2 py-2" />
            </tr>
          </thead>
          <tbody>
            {checked.map(({ r, errors, kgPrice, total, fat }, i) => {
              const isBad = errors.length > 0 && (r.productId || r.kg || r.fat || r.rawProduct)
              return (
                <tr key={r.key} className={cn('border-t border-gray-100 dark:border-gray-800 align-top', isBad && 'bg-red-50/60 dark:bg-red-500/5')}>
                  <td className="px-2 py-1.5 tabular-nums text-gray-400">{i + 1}</td>
                  <td className="px-2 py-1.5">
                    <SearchSelect options={productOptions} value={r.productId} onChange={v => patch(r.key, { productId: v, rawProduct: undefined })} placeholder={t('bulkKirim.productPh')} />
                    {r.rawProduct && !r.productId && <p className="mt-0.5 text-[11.5px] text-red-600">{t('bulkKirim.notFound')}: «{r.rawProduct}»</p>}
                    {isBad && !r.rawProduct && <p className="mt-0.5 text-[11.5px] text-red-600">{errors.join(', ')}</p>}
                  </td>
                  <td className="px-2 py-1.5"><input inputMode="decimal" value={r.kg} onChange={e => patch(r.key, { kg: e.target.value })} className={cn(cell, 'text-right tabular-nums')} /></td>
                  <td className="px-2 py-1.5"><input inputMode="decimal" value={r.fat} onChange={e => patch(r.key, { fat: e.target.value })} placeholder="45" className={cn(cell, 'text-right tabular-nums')} /></td>
                  <td className="px-2 py-1.5"><input inputMode="decimal" value={r.fatPrice} onChange={e => patch(r.key, { fatPrice: e.target.value })} placeholder="900" className={cn(cell, 'text-right tabular-nums')} /></td>
                  <td className="px-2 py-1.5 pt-3 text-right tabular-nums text-gray-700 dark:text-gray-300">{Number.isFinite(kgPrice) ? money(kgPrice) : '—'}</td>
                  <td className="px-2 py-1.5 pt-3 text-right font-semibold tabular-nums text-gray-900 dark:text-gray-100">{Number.isFinite(total) ? money(total) : '—'}</td>
                  <td className="px-2 py-1.5 pt-2.5">
                    {Number.isFinite(fat) && fat > 0 && fat <= 100
                      ? <span className="rounded-full bg-amber-100 dark:bg-amber-950/50 px-2 py-0.5 text-xs font-medium text-amber-700 dark:text-amber-400">{fatBatchSize(fat)}</span>
                      : <span className="text-gray-300 dark:text-gray-600">—</span>}
                  </td>
                  <td className="px-2 py-1.5 text-center">
                    <button type="button" onClick={() => setRows(prev => (prev.length > 1 ? prev.filter(x => x.key !== r.key) : [emptyRow()]))} aria-label={t('plDoc.remove')}
                      className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-red-500 hover:bg-red-50 dark:hover:bg-red-500/10">
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
        <div className="border-t border-gray-100 dark:border-gray-800 p-2">
          <button type="button" onClick={() => setRows(prev => [...prev, emptyRow()])}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg px-3 text-sm font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-800">
            <Plus className="h-4 w-4" /> {t('bulkKirim.addRow')}
          </button>
        </div>
      </div>

      {batches.length > 0 && (
        <div className="rounded-xl border border-gray-100 dark:border-gray-800 bg-white dark:bg-gray-900 p-4 shadow-sm">
          <h2 className="mb-2 text-sm font-semibold text-gray-900 dark:text-gray-100">{t('fatKirim.batchesTitle')}</h2>
          <div className="flex flex-wrap gap-2">
            {batches.map(b => (
              <div key={`${b.name}|${b.fat}`} className="rounded-lg border border-gray-100 dark:border-gray-800 bg-gray-50 dark:bg-gray-800/50 px-3 py-2 text-[12.5px]">
                <p className="font-medium text-gray-900 dark:text-gray-100">{b.name} · {fatBatchSize(b.fat)}</p>
                <p className="tabular-nums text-gray-500 dark:text-gray-400">{b.kg.toLocaleString('ru-RU')} kg · {money(b.sum)} {getBaseCurrency() === 'USD' ? '$' : "so'm"}</p>
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-gray-100 dark:border-gray-800 bg-white dark:bg-gray-900 px-4 py-3 shadow-sm">
        <p className="text-sm text-gray-600 dark:text-gray-400">
          {t('bulkKirim.rows')}: <b className="tabular-nums text-gray-900 dark:text-gray-100">{filled.length}</b>
          {' · '}{t('fatKirim.kg')}: <b className="tabular-nums text-gray-900 dark:text-gray-100">{totalKg.toLocaleString('ru-RU')}</b>
          {' · '}{t('bulkKirim.sum')}: <b className="tabular-nums text-gray-900 dark:text-gray-100">{money(totalSum)} {getBaseCurrency() === 'USD' ? '$' : "so'm"}</b>
          {bad.length > 0 && <span className="ml-2 text-red-600">{t('bulkKirim.err.rows')}: {bad.length}</span>}
        </p>
        {(!warehouseId || filled.length === 0) && (
          <p className="ml-auto text-xs text-amber-600 dark:text-amber-400">{t('ux.missing').replace('{list}', [!warehouseId && t('ux.mWarehouse'), filled.length === 0 && t('ux.mProducts')].filter(Boolean).join(', '))}</p>
        )}
        <button type="button" onClick={() => { void save() }} disabled={saving || filled.length === 0}
          className="inline-flex h-9 items-center gap-2 rounded-lg bg-slate-900 hover:bg-slate-800 px-5 text-sm font-medium text-white disabled:opacity-50">
          {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />} {t('common.save')}
        </button>
      </div>
    </div>
  )
}
