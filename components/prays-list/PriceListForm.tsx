'use client'

// Narxlar ro'yxati: create / edit form (Tamweel model). Name, currency,
// effective time (now / from a set time), products with the current list
// price and the new price, add all products (or one group), add one
// product, Excel import (A = product name, B = price), description.
// Saved through save_price_list_doc + schedule_price_list_product_prices
// (now = applied at once, a future time = a pending version).

import { getBaseCurrency } from '@/lib/currency/base'
import { useEffect, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { ArrowLeft, CalendarClock, ChevronDown, FileSpreadsheet, Loader2, Plus, Trash2 } from 'lucide-react'
import { toast } from '@/lib/toast'
import { createClient } from '@/lib/supabase/client'
import { fetchAllRows } from '@/lib/supabase/helpers'
import { untypedRpc } from '@/lib/approvals'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { useSession } from '@/lib/session/SessionContext'
import { fetchListProductPrices } from '@/lib/suppliers'
import { unitLabel } from '@/lib/units'
import { cn } from '@/lib/utils'
import { SearchSelect } from '@/components/ui/SearchSelect'
import { NumberInput } from '@/components/ui/NumberInput'
import { prodCardCls, prodFieldCls, prodLabelCls } from '@/components/production/ProdKit'

export const PRICE_LIST_CURRENCIES = ['UZS', 'USD'] as const
export type PriceListCurrency = typeof PRICE_LIST_CURRENCIES[number]

interface Product { id: string; name: string; unit: string; category: string; sku: string; price: number }
interface Row { productId: string; price: string }

const norm = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim()
const parse = (v: string): number | null | undefined => {
  const s = v.replace(/\s/g, '').replace(',', '.')
  if (s === '') return null
  const n = Number(s)
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : undefined
}
const fmt = (n: number) => new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 }).format(n)

export function PriceListForm({ listId, copyFrom, schedule }: {
  /** Edit this list (else a new one). */
  listId?: string
  /** New list prefilled from this list (Nusxa olish). */
  copyFrom?: string
  /** Open with "from a set time" selected (Rejalashtirish). */
  schedule?: boolean
}) {
  const { t, language } = useLanguage()
  const router = useRouter()
  const { canSeeAllBranches: canEdit } = useSession()

  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [name, setName] = useState('')
  const [currency, setCurrency] = useState<PriceListCurrency>(getBaseCurrency)
  const [description, setDescription] = useState('')
  const [effMode, setEffMode] = useState<'now' | 'at'>(schedule ? 'at' : 'now')
  const [effAt, setEffAt] = useState('')
  const [products, setProducts] = useState<Product[]>([])
  const [saved, setSaved] = useState<Map<string, number>>(new Map())
  const [rows, setRows] = useState<Row[]>([])
  const [addAllOpen, setAddAllOpen] = useState(false)
  const [dragOver, setDragOver] = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    let alive = true
    ;(async () => {
      const supabase = createClient()
      const src = listId ?? copyFrom ?? null
      const [p, header, prices] = await Promise.all([
        fetchAllRows<{ id: string; name: string; unit: string | null; category: string | null; sku: string | null; price: number }>((from, to) =>
          supabase.from('products').select('id, name, unit, category, sku, price').neq('status', 'archived').order('name').order('id').range(from, to) as unknown as PromiseLike<{ data: { id: string; name: string; unit: string | null; category: string | null; sku: string | null; price: number }[] | null; error: unknown }>),
        src ? (supabase.from('price_lists').select('*').eq('id', src).maybeSingle() as unknown as PromiseLike<{ data: Record<string, unknown> | null }>) : Promise.resolve({ data: null }),
        src ? fetchListProductPrices(supabase, src) : Promise.resolve(new Map<string, number>()),
      ])
      if (!alive) return
      const list = p.data.map(r => ({ id: r.id, name: r.name, unit: r.unit ?? 'dona', category: r.category ?? '', sku: r.sku ?? '', price: Number(r.price) || 0 }))
      setProducts(list)
      const h = header.data
      if (h) {
        setName(copyFrom ? `${String(h.name ?? '')} (${t('priceLists.copySuffix')})` : String(h.name ?? ''))
        setCurrency(h.currency === 'USD' ? 'USD' : 'UZS')
        setDescription(String(h.description ?? ''))
      }
      // Rows in catalogue order.
      const order = new Map(list.map((x, i) => [x.id, i]))
      const r = [...prices].sort((a, b) => (order.get(a[0]) ?? 0) - (order.get(b[0]) ?? 0)).map(([productId, price]) => ({ productId, price: String(price) }))
      setRows(r)
      setSaved(listId ? prices : new Map())
      setLoading(false)
    })()
    return () => { alive = false }
  }, [listId, copyFrom, t])

  const productById = useMemo(() => new Map(products.map(p => [p.id, p])), [products])
  const inList = useMemo(() => new Set(rows.map(r => r.productId)), [rows])
  const groups = useMemo(() => [...new Set(products.map(p => p.category).filter(Boolean))].sort(), [products])

  function addProducts(list: Product[]) {
    const add = list.filter(p => !inList.has(p.id))
    if (add.length === 0) { toast.info(t('plDoc.nothingToAdd')); return }
    setRows(prev => [...prev, ...add.map(p => ({ productId: p.id, price: p.price > 0 && currency === getBaseCurrency() ? String(p.price) : '' }))])
    toast.success(`${t('plDoc.added')}: ${add.length}`)
  }

  async function importExcel(file: File) {
    try {
      const XLSX = await import('xlsx')
      const wb = XLSX.read(await file.arrayBuffer(), { type: 'array' })
      const data = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[wb.SheetNames[0]], { header: 1, defval: '' })
      const byName = new Map(products.map(p => [norm(p.name), p.id]))
      const found = new Map<string, string>()
      let missing = 0
      for (const r of data) {
        const nm = String(r[0] ?? '').trim()
        const v = parse(String(r[1] ?? ''))
        if (!nm || v === undefined || v === null) continue
        const id = byName.get(norm(nm))
        if (!id) { missing++; continue }
        found.set(id, String(v))
      }
      setRows(prev => {
        const next = prev.map(r => (found.has(r.productId) ? { ...r, price: found.get(r.productId)! } : r))
        for (const [id, price] of found) if (!prev.some(r => r.productId === id)) next.push({ productId: id, price })
        return next
      })
      toast.success(`${t('prodDilbah.importDone')}: ${found.size}${missing ? ` · ${t('prodDilbah.importMissing')}: ${missing}` : ''}`)
    } catch {
      toast.error(t('prodDilbah.importError'))
    }
  }

  // Changes against the saved list (removed rows -> price null).
  const changes = useMemo(() => {
    const out: { product_id: string; price: number | null }[] = []
    for (const r of rows) {
      const v = parse(r.price)
      if (typeof v !== 'number') continue
      if (saved.get(r.productId) !== v) out.push({ product_id: r.productId, price: v })
    }
    for (const id of saved.keys()) if (!inList.has(id)) out.push({ product_id: id, price: null })
    return out
  }, [rows, saved, inList])
  const invalid = rows.some(r => parse(r.price) === undefined)
  const empty = rows.filter(r => parse(r.price) === null).length

  async function save() {
    if (!name.trim()) { toast.error(t('priceLists.nameRequired')); return }
    if (invalid) { toast.error(t('prodSales.priceLists.priceError')); return }
    const at = effMode === 'at' && effAt ? new Date(effAt) : null
    if (effMode === 'at' && (!at || Number.isNaN(at.getTime()) || at.getTime() <= Date.now() + 60_000)) {
      toast.error(t('prodDilbah.effPast'))
      return
    }
    setSaving(true)
    const supabase = createClient()
    const { data: id, error } = await untypedRpc(supabase, 'save_price_list_doc', {
      p_id: listId ?? null, p_name: name.trim(), p_currency: currency, p_description: description,
    })
    if (error || !id) { setSaving(false); toast.error(t('common.error')); return }
    if (changes.length > 0) {
      const { error: e2 } = await supabase.rpc('schedule_price_list_product_prices', {
        p_price_list_id: id as string, p_items: changes, p_effective_from: at ? at.toISOString() : null,
      })
      if (e2) { setSaving(false); toast.error(t('common.error')); return }
    }
    setSaving(false)
    toast.success(at ? t('prodDilbah.effScheduled') : t('plDoc.saved'))
    router.push(`/prays-list/${id as string}`)
  }

  const title = listId ? t('plDoc.editTitle') : t('plDoc.newTitle')
  const backHref = listId ? `/prays-list/${listId}` : '/prays-list'

  if (loading) return <div className="flex h-48 items-center justify-center"><Loader2 className="h-5 w-5 animate-spin text-gray-400" /></div>

  return (
    <div className="space-y-4 pb-4">
      <div className="flex items-center gap-3">
        <Link href={backHref} className="inline-flex items-center gap-1.5 text-sm text-gray-600 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100 transition-colors">
          <ArrowLeft className="h-4 w-4" /> {t('plDoc.back')}
        </Link>
        <h1 className="text-xl font-semibold text-gray-900 dark:text-gray-100">{title}</h1>
      </div>

      <div className={cn(prodCardCls, 'space-y-4 p-5')}>
        <div className="grid gap-4 md:grid-cols-2">
          <label className="block">
            <span className={prodLabelCls}>{t('plDoc.name')} *</span>
            <input value={name} onChange={e => setName(e.target.value)} placeholder={t('priceLists.namePlaceholder')} className={prodFieldCls} />
          </label>
          <div>
            <span className={prodLabelCls}>{t('plDoc.currency')} *</span>
            <div className="grid grid-cols-2 rounded-lg border border-gray-200 dark:border-gray-700 p-0.5">
              {PRICE_LIST_CURRENCIES.map(c => (
                <button key={c} type="button" onClick={() => setCurrency(c)}
                  className={cn('h-8 rounded-md text-sm font-medium transition-colors', currency === c
                    ? 'bg-gray-100 dark:bg-gray-800 text-gray-900 dark:text-gray-100'
                    : 'text-gray-500 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100')}>
                  {c}
                </button>
              ))}
            </div>
            {currency === 'USD' && getBaseCurrency() !== 'USD' && <p className="mt-1 text-[12px] text-gray-400 dark:text-gray-500">{t('prodDilbah.usdHint')}</p>}
          </div>
        </div>

        <div>
          <span className={prodLabelCls}>{t('plDoc.effective')} *</span>
          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex rounded-lg border border-gray-200 dark:border-gray-700 p-0.5">
              <button type="button" onClick={() => setEffMode('now')}
                className={cn('h-8 rounded-md px-3 text-sm font-medium transition-colors', effMode === 'now' ? 'bg-gray-100 dark:bg-gray-800 text-gray-900 dark:text-gray-100' : 'text-gray-500 dark:text-gray-400')}>
                {t('prodDilbah.effNow')}
              </button>
              <button type="button" onClick={() => setEffMode('at')}
                className={cn('inline-flex h-8 items-center gap-1.5 rounded-md px-3 text-sm font-medium transition-colors', effMode === 'at' ? 'bg-gray-100 dark:bg-gray-800 text-gray-900 dark:text-gray-100' : 'text-gray-500 dark:text-gray-400')}>
                <CalendarClock className="h-3.5 w-3.5" /> {t('prodDilbah.effAt')}
              </button>
            </div>
            {effMode === 'at' && <input type="datetime-local" value={effAt} onChange={e => setEffAt(e.target.value)} className={cn(prodFieldCls, 'w-56')} />}
          </div>
        </div>

        {/* Products */}
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium text-gray-900 dark:text-gray-100">{t('plDoc.products')}</span>
            <span className="text-[12px] tabular-nums text-gray-400 dark:text-gray-500">{rows.length}</span>
            {canEdit && (
              <div className="ml-auto flex flex-wrap items-center gap-2">
                <div className="relative">
                  <button type="button" onClick={() => setAddAllOpen(o => !o)}
                    className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-gray-200 dark:border-gray-700 px-3 text-sm font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors">
                    <Plus className="h-3.5 w-3.5" /> {t('plDoc.addAll')} <ChevronDown className="h-3.5 w-3.5 text-gray-400" />
                  </button>
                  {addAllOpen && (
                    <>
                      <div className="fixed inset-0 z-10" aria-hidden="true" onClick={() => setAddAllOpen(false)} />
                      <div className="absolute right-0 z-20 mt-1 max-h-72 w-56 overflow-auto rounded-lg border border-gray-100 dark:border-gray-800 bg-white dark:bg-gray-900 py-1 shadow-md">
                        <button type="button" onClick={() => { setAddAllOpen(false); addProducts(products) }}
                          className="block w-full px-3 py-1.5 text-left text-sm font-medium text-gray-900 dark:text-gray-100 hover:bg-gray-50 dark:hover:bg-gray-800">
                          {t('plDoc.allProducts')}
                        </button>
                        {groups.map(g => (
                          <button key={g} type="button" onClick={() => { setAddAllOpen(false); addProducts(products.filter(p => p.category === g)) }}
                            className="block w-full px-3 py-1.5 text-left text-sm text-gray-600 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-800">
                            {g}
                          </button>
                        ))}
                      </div>
                    </>
                  )}
                </div>
                <div className="w-64">
                  <SearchSelect
                    options={products.filter(p => !inList.has(p.id)).map(p => ({ value: p.id, label: p.name, sublabel: p.sku || undefined }))}
                    value=""
                    onChange={v => { const p = productById.get(v); if (p) addProducts([p]) }}
                    placeholder={t('plDoc.addProduct')}
                  />
                </div>
              </div>
            )}
          </div>

          {canEdit && (
            <div
              onClick={() => fileRef.current?.click()}
              role="button"
              tabIndex={0}
              onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileRef.current?.click() } }}
              onDragOver={e => { e.preventDefault(); setDragOver(true) }}
              onDragLeave={() => setDragOver(false)}
              onDrop={e => { e.preventDefault(); setDragOver(false); const f = e.dataTransfer.files?.[0]; if (f) importExcel(f) }}
              className={cn('flex cursor-pointer items-center justify-center gap-2 rounded-lg border border-dashed px-4 py-3 text-sm transition-colors',
                dragOver ? 'border-gray-400 bg-gray-50 dark:bg-gray-800' : 'border-gray-200 dark:border-gray-700 text-gray-600 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-800/50')}
            >
              <FileSpreadsheet className="h-4 w-4 text-gray-400" />
              {t('plDoc.dropExcel')}
              <span className="text-[12px] text-gray-400 dark:text-gray-500">{t('plDoc.dropExcelHint')}</span>
              <input ref={fileRef} type="file" accept=".xlsx,.xls,.csv" className="hidden"
                onChange={e => { const f = e.target.files?.[0]; if (f) importExcel(f); e.target.value = '' }} />
            </div>
          )}

          <div className="overflow-x-auto rounded-lg border border-gray-100 dark:border-gray-800">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-gray-100 dark:border-gray-800 text-left text-gray-500 dark:text-gray-400">
                  <th className="w-12 px-3 py-2.5 font-medium">#</th>
                  <th className="px-3 py-2.5 font-medium">{t('plDoc.product')}</th>
                  <th className="px-3 py-2.5 text-right font-medium">{t('plDoc.currentPrice')}</th>
                  <th className="w-40 px-3 py-2.5 font-medium">{t('plDoc.price')}</th>
                  <th className="w-10 px-2 py-2.5" />
                </tr>
              </thead>
              <tbody>
                {rows.map((r, i) => {
                  const p = productById.get(r.productId)
                  const cur = saved.get(r.productId)
                  const v = parse(r.price)
                  const st = !listId ? null : cur === undefined ? 'added' : typeof v === 'number' && v !== cur ? 'changed' : null
                  return (
                    <tr key={r.productId} className="border-b border-gray-50 dark:border-gray-800/60 last:border-0">
                      <td className="px-3 py-1.5 tabular-nums text-gray-400">
                        <span className="inline-flex items-center gap-1.5">
                          {st && <span className={cn('h-2 w-2 rounded-full', st === 'changed' ? 'bg-blue-500' : 'bg-amber-400')} />}
                          {i + 1}
                        </span>
                      </td>
                      <td className="px-3 py-1.5 text-gray-900 dark:text-gray-100">
                        {p?.name ?? '—'} <span className="text-gray-400">({unitLabel(p?.unit ?? 'dona', language)})</span>
                      </td>
                      <td className="px-3 py-1.5 text-right tabular-nums text-gray-400 whitespace-nowrap">{cur === undefined ? '—' : fmt(cur)}</td>
                      <td className="px-3 py-1.5">
                        <NumberInput inputMode="decimal" value={r.price} disabled={!canEdit}
                          onChange={e => setRows(prev => prev.map(x => (x.productId === r.productId ? { ...x, price: e.target.value } : x)))}
                          placeholder="—"
                          className={cn(prodFieldCls, 'h-8 tabular-nums', v === undefined && 'border-red-300 dark:border-red-800')} />
                      </td>
                      <td className="px-2 py-1.5 text-center">
                        {canEdit && (
                          <button type="button" onClick={() => setRows(prev => prev.filter(x => x.productId !== r.productId))} aria-label={t('plDoc.remove')}
                            className="inline-flex h-7 w-7 items-center justify-center rounded-lg text-red-500 hover:bg-red-50 dark:hover:bg-red-500/10 transition-colors">
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        )}
                      </td>
                    </tr>
                  )
                })}
                {rows.length === 0 && (
                  <tr><td colSpan={5} className="px-3 py-10 text-center text-sm text-gray-400">{t('plDoc.noProducts')}</td></tr>
                )}
              </tbody>
            </table>
          </div>
          <div className="flex flex-wrap items-center gap-4 text-[12px] text-gray-500 dark:text-gray-400">
            {listId && <span className="inline-flex items-center gap-1.5"><span className="h-2 w-2 rounded-full bg-blue-500" /> {t('plDoc.legendChanged')}</span>}
            {listId && <span className="inline-flex items-center gap-1.5"><span className="h-2 w-2 rounded-full bg-amber-400" /> {t('plDoc.legendAdded')}</span>}
            {empty > 0 && <span className="text-amber-600 dark:text-amber-400">{t('plDoc.emptyPrices')}: {empty}</span>}
          </div>
        </div>

        <label className="block">
          <span className={prodLabelCls}>{t('plDoc.description')}</span>
          <textarea rows={3} value={description} onChange={e => setDescription(e.target.value)} placeholder={t('plDoc.descriptionPh')}
            className={cn(prodFieldCls, 'h-auto resize-y py-2')} />
        </label>

        {canEdit && (
          <div className="flex justify-end gap-2">
            <Link href={backHref} className="inline-flex h-9 items-center rounded-lg border border-gray-200 dark:border-gray-700 px-4 text-sm font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors">
              {t('common.cancel')}
            </Link>
            <button type="button" onClick={save} disabled={saving || invalid}
              className="inline-flex h-9 items-center gap-2 rounded-lg bg-slate-900 hover:bg-slate-800 px-5 text-sm font-medium text-white transition-colors disabled:opacity-50">
              {saving && <Loader2 className="h-4 w-4 animate-spin" />}
              {t('common.save')}{listId && changes.length ? ` (${changes.length})` : ''}
            </button>
          </div>
        )}
      </div>
    </div>
  )
}
