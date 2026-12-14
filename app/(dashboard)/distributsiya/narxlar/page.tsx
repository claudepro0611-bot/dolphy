'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import { ChevronLeft, ChevronRight, Download, Pencil, Percent, Plus, RotateCcw, Save, Tags } from 'lucide-react'
import { createClient } from '@/lib/supabase/client'
import { toast } from '@/lib/toast'
import { useDict, useDistError } from '@/lib/dist/i18n'
import { db, fetchGroups, fetchPriceTypes, fetchProducts, fmtMoney, fmtNum, type DistGroup, type DistPriceType, type DistProduct } from '@/lib/distribution'
import { Page, PageHeader, Pill, Select, btnOutline, btnPrimary, cardCls, exportXlsx, inputCls, tdCls, thCls, useDistRole } from '@/components/distribution/kit'
import { cn } from '@/lib/utils'
import { PriceTypeModal } from '@/components/distribution/catalog/PriceTypeModal'
import { BulkPriceModal } from '@/components/distribution/catalog/BulkPriceModal'
import { loadPrices } from '@/components/distribution/catalog/data'
import { Check, SearchInput, productMatches, useCatalogLabels } from '@/components/distribution/catalog/shared'

const D = {
  uz: {
    title: 'Narxlar', subtitle: "Narx turlari va mahsulotlar bo'yicha narxlar jadvali",
    types: 'Narx turlari', addType: "Narx turi qo'shish", sale: 'Sotuv', purchase: 'Xarid', def: 'Asosiy', active: 'Faol', inactive: 'Nofaol',
    edit: 'Tahrirlash', grid: 'Narxlar jadvali', search: 'Mahsulot qidirish...', allGroups: 'Barcha guruhlar', noGroup: 'Guruhsiz',
    showInactive: "Nofaol narx turlarini ko'rsatish", product: 'Mahsulot', code: 'Kodi', unit: 'Birlik',
    save: 'Saqlash', reset: 'Bekor qilish', bulk: "Ommaviy o'zgartirish", export: 'Excel', changed: "o'zgartirilgan katak",
    saved: 'Narxlar saqlandi', badNumber: "Noto'g'ri narx", empty: "Mahsulotlar yo'q", noTypes: "Narx turlari yo'q — avval narx turi qo'shing",
    readOnly: "Faqat ko'rish (narxlarni administrator o'zgartiradi)", page: 'Sahifa', leave: "Saqlanmagan o'zgarishlar bor",
  },
  ru: {
    title: 'Цены', subtitle: 'Типы цен и таблица цен по товарам',
    types: 'Типы цен', addType: 'Добавить тип цены', sale: 'Продажа', purchase: 'Закупка', def: 'Основной', active: 'Активен', inactive: 'Неактивен',
    edit: 'Редактировать', grid: 'Таблица цен', search: 'Поиск товара...', allGroups: 'Все группы', noGroup: 'Без группы',
    showInactive: 'Показывать неактивные типы цен', product: 'Товар', code: 'Код', unit: 'Ед.',
    save: 'Сохранить', reset: 'Отменить', bulk: 'Массовое изменение', export: 'Excel', changed: 'изменённых ячеек',
    saved: 'Цены сохранены', badNumber: 'Неверная цена', empty: 'Товаров нет', noTypes: 'Типов цен нет — сначала добавьте тип цены',
    readOnly: 'Только просмотр (цены меняет администратор)', page: 'Страница', leave: 'Есть несохранённые изменения',
  },
  en: {
    title: 'Prices', subtitle: 'Price types and the price grid by product',
    types: 'Price types', addType: 'Add price type', sale: 'Sale', purchase: 'Purchase', def: 'Default', active: 'Active', inactive: 'Inactive',
    edit: 'Edit', grid: 'Price grid', search: 'Search product...', allGroups: 'All groups', noGroup: 'No group',
    showInactive: 'Show inactive price types', product: 'Product', code: 'Code', unit: 'Unit',
    save: 'Save', reset: 'Discard', bulk: 'Bulk change', export: 'Excel', changed: 'changed cells',
    saved: 'Prices saved', badNumber: 'Invalid price', empty: 'No products', noTypes: 'No price types — add one first',
    readOnly: 'Read only (prices are changed by an administrator)', page: 'Page', leave: 'There are unsaved changes',
  },
} as const

const PAGE = 100
const key = (typeId: string, productId: string) => `${typeId}|${productId}`
const parse = (s: string): number | null | 'bad' => {
  const c = s.replace(/\s/g, '').replace(',', '.')
  if (c === '') return null
  const n = Number(c)
  return Number.isFinite(n) && n >= 0 ? n : 'bad'
}

export default function PricesPage() {
  const d = useDict(D)
  const { unit } = useCatalogLabels()
  const errText = useDistError()
  const { isAdmin } = useDistRole()
  const [products, setProducts] = useState<DistProduct[]>([])
  const [groups, setGroups] = useState<DistGroup[]>([])
  const [types, setTypes] = useState<DistPriceType[]>([])
  const [prices, setPrices] = useState<Map<string, Map<string, number>>>(new Map())
  const [loading, setLoading] = useState(true)
  const [edits, setEdits] = useState<Map<string, string>>(new Map())
  const [search, setSearch] = useState('')
  const [group, setGroup] = useState('')
  const [showInactive, setShowInactive] = useState(false)
  const [pageNo, setPageNo] = useState(1)
  const [typeModal, setTypeModal] = useState<{ type: DistPriceType | null; key: number } | null>(null)
  const [bulkKey, setBulkKey] = useState(0)
  const [saving, setSaving] = useState(false)

  const load = useCallback(async () => {
    const s = createClient()
    try {
      const [p, g, t, pr] = await Promise.all([fetchProducts(s), fetchGroups(s), fetchPriceTypes(s), loadPrices(s)])
      setProducts(p.filter(x => x.isActive)); setGroups(g); setTypes(t); setPrices(pr)
    } catch (e) {
      toast.error(errText(e as { message?: string }))
    } finally {
      setLoading(false)
    }
  }, [errText])
  useEffect(() => { void load() }, [load])

  // Warn before leaving with unsaved cells.
  useEffect(() => {
    if (!edits.size) return
    const h = (e: BeforeUnloadEvent) => { e.preventDefault() }
    window.addEventListener('beforeunload', h)
    return () => window.removeEventListener('beforeunload', h)
  }, [edits.size])

  const sortedTypes = useMemo(() => [...types].sort((a, b) =>
    (a.kind === b.kind ? 0 : a.kind === 'sale' ? -1 : 1) || Number(b.isDefault) - Number(a.isDefault) || a.name.localeCompare(b.name)), [types])
  const gridTypes = sortedTypes.filter(t => t.isActive || showInactive)

  const rows = useMemo(() => products.filter(p => productMatches(p, search) && (!group || (group === '__none' ? !p.groupId : p.groupId === group))), [products, search, group])
  const pages = Math.max(1, Math.ceil(rows.length / PAGE))
  const curPage = Math.min(pageNo, pages)
  const paged = rows.slice((curPage - 1) * PAGE, curPage * PAGE)

  const orig = (typeId: string, productId: string) => prices.get(typeId)?.get(productId) ?? null
  const isDirty = (typeId: string, productId: string) => {
    const e = edits.get(key(typeId, productId))
    if (e === undefined) return false
    const v = parse(e)
    return v === 'bad' || v !== orig(typeId, productId)
  }
  const dirtyKeys = [...edits.keys()].filter(k => { const [t, p] = k.split('|'); return isDirty(t, p) })

  function setCell(typeId: string, productId: string, text: string) {
    setEdits(prev => { const n = new Map(prev); n.set(key(typeId, productId), text); return n })
  }

  async function save() {
    const byType = new Map<string, { product_id: string; price: number | null }[]>()
    for (const k of dirtyKeys) {
      const [t, p] = k.split('|')
      const v = parse(edits.get(k) ?? '')
      if (v === 'bad') { toast.error(`${d.badNumber}: ${products.find(x => x.id === p)?.name ?? ''}`); return }
      if (!byType.has(t)) byType.set(t, [])
      byType.get(t)!.push({ product_id: p, price: v })
    }
    if (!byType.size) return
    setSaving(true)
    const s = createClient()
    for (const [t, list] of byType) {
      const { error } = await db(s).rpc('dist_set_prices', { p_price_type_id: t, p_rows: list })
      if (error) {
        setSaving(false)
        toast.error(`${types.find(x => x.id === t)?.name ?? ''}: ${errText(error)}`)
        // types saved before this one already dropped their edits; the rest stay for a retry
        await load()
        return
      }
      setEdits(prev => new Map([...prev].filter(([k]) => !k.startsWith(`${t}|`))))
    }
    setSaving(false)
    toast.success(d.saved)
    await load()
  }

  function doExport() {
    exportXlsx('narxlar', [{
      name: d.title, rows: rows.map(p => {
        const r: Record<string, string | number | null> = { [d.code]: p.code, [d.product]: p.name, [d.unit]: unit(p.unit) }
        for (const t of gridTypes) r[t.name] = orig(t.id, p.id)
        return r
      }),
    }])
  }

  return (
    <Page>
      <PageHeader title={d.title} subtitle={d.subtitle} icon={Tags} />

      {/* Price types */}
      <div className={cn(cardCls, 'mb-4 p-4')}>
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-gray-900 dark:text-gray-100">{d.types}</h2>
          {isAdmin && <button type="button" className={btnOutline} onClick={() => setTypeModal({ type: null, key: Date.now() })}><Plus className="h-4 w-4" />{d.addType}</button>}
        </div>
        {!loading && types.length === 0 && <p className="text-sm text-gray-400">{d.noTypes}</p>}
        <div className="flex flex-wrap gap-2">
          {sortedTypes.map(t => (
            <div key={t.id} className={cn('flex items-center gap-2 rounded-lg border border-gray-100 dark:border-gray-800 bg-gray-50 dark:bg-gray-800/40 px-3 py-2', !t.isActive && 'opacity-60')}>
              <span className="text-sm font-medium text-gray-900 dark:text-gray-100">{t.name}</span>
              <Pill tone={t.kind === 'sale' ? 'blue' : 'gray'}>{t.kind === 'sale' ? d.sale : d.purchase}</Pill>
              {t.isDefault && <Pill tone="green">{d.def}</Pill>}
              {!t.isActive && <Pill>{d.inactive}</Pill>}
              <span className="text-xs tabular-nums text-gray-400">{fmtNum(prices.get(t.id)?.size ?? 0)}</span>
              {isAdmin && (
                <button type="button" title={d.edit} onClick={() => setTypeModal({ type: t, key: Date.now() })}
                  className="rounded-md p-1 text-gray-400 hover:bg-gray-100 hover:text-gray-900 dark:hover:bg-gray-800 dark:hover:text-gray-100"><Pencil className="h-3.5 w-3.5" /></button>
              )}
            </div>
          ))}
        </div>
      </div>

      {/* Grid toolbar */}
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <SearchInput value={search} onChange={v => { setSearch(v); setPageNo(1) }} placeholder={d.search} className="w-full sm:w-72" />
        <Select value={group} onChange={v => { setGroup(v); setPageNo(1) }} className="w-full sm:w-56"
          options={[{ value: '__none', label: d.noGroup }, ...groups.map(g => ({ value: g.id, label: g.name }))]} placeholder={d.allGroups} />
        <Check checked={showInactive} onChange={setShowInactive} label={d.showInactive} />
        <div className="ml-auto flex flex-wrap items-center gap-2">
          {isAdmin && dirtyKeys.length > 0 && <span className="text-sm text-amber-600 dark:text-amber-400 tabular-nums">{dirtyKeys.length} {d.changed}</span>}
          {isAdmin && <button type="button" className={btnOutline} disabled={!edits.size || saving} onClick={() => setEdits(new Map())}><RotateCcw className="h-4 w-4" />{d.reset}</button>}
          {isAdmin && <button type="button" className={btnOutline} disabled={types.length < 2} onClick={() => setBulkKey(Date.now())}><Percent className="h-4 w-4" />{d.bulk}</button>}
          <button type="button" className={btnOutline} onClick={doExport} disabled={!rows.length}><Download className="h-4 w-4" />{d.export}</button>
          {isAdmin && <button type="button" className={btnPrimary} disabled={!dirtyKeys.length || saving} onClick={() => { void save() }}><Save className="h-4 w-4" />{d.save}</button>}
        </div>
      </div>
      {!isAdmin && <p className="mb-2 text-xs text-gray-400">{d.readOnly}</p>}

      <div className={cn(cardCls, 'overflow-x-auto')}>
        <table className="w-full min-w-[640px]">
          <thead>
            <tr>
              <th className={cn(thCls, 'sticky left-0 z-10 bg-white dark:bg-gray-900')}>{d.product}</th>
              <th className={thCls}>{d.unit}</th>
              {gridTypes.map(t => (
                <th key={t.id} className={cn(thCls, 'text-right')}>
                  {t.name}
                  <span className="ml-1 font-normal normal-case text-gray-400">{t.kind === 'sale' ? d.sale : d.purchase}</span>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {paged.map(p => (
              <tr key={p.id} className="hover:bg-gray-50/60 dark:hover:bg-gray-800/30">
                <td className={cn(tdCls, 'sticky left-0 z-10 max-w-[320px] bg-white dark:bg-gray-900')}>
                  <div className="truncate font-medium text-gray-900 dark:text-gray-100" title={p.name}>{p.name}</div>
                  {p.code && <div className="text-xs text-gray-400">{p.code}</div>}
                </td>
                <td className={cn(tdCls, 'text-gray-500 dark:text-gray-400')}>{unit(p.unit)}</td>
                {gridTypes.map(t => {
                  const o = orig(t.id, p.id)
                  const e = edits.get(key(t.id, p.id))
                  const dirty = isDirty(t.id, p.id)
                  const bad = e !== undefined && parse(e) === 'bad'
                  return (
                    <td key={t.id} className={cn(tdCls, 'py-1 text-right')}>
                      {isAdmin ? (
                        <input inputMode="decimal" value={e ?? (o === null ? '' : String(o))} placeholder="—"
                          onChange={ev => setCell(t.id, p.id, ev.target.value)}
                          className={cn(inputCls, 'h-8 w-32 text-right tabular-nums',
                            dirty && 'border-amber-300 bg-amber-50 dark:border-amber-700 dark:bg-amber-950/40',
                            bad && 'border-red-400 bg-red-50 dark:border-red-700 dark:bg-red-950/40')} />
                      ) : (
                        <span className="tabular-nums">{o === null ? <span className="text-gray-300 dark:text-gray-600">—</span> : fmtMoney(o)}</span>
                      )}
                    </td>
                  )
                })}
              </tr>
            ))}
            {!loading && paged.length === 0 && (
              <tr><td colSpan={2 + gridTypes.length} className={cn(tdCls, 'py-10 text-center text-gray-400')}>{d.empty}</td></tr>
            )}
          </tbody>
        </table>
      </div>
      {pages > 1 && (
        <div className="mt-3 flex items-center justify-end gap-2 text-sm text-gray-600 dark:text-gray-300">
          <button type="button" className={cn(btnOutline, 'h-8 px-2')} disabled={curPage <= 1} onClick={() => setPageNo(curPage - 1)}><ChevronLeft className="h-4 w-4" /></button>
          <span className="tabular-nums">{d.page} {curPage} / {pages}</span>
          <button type="button" className={cn(btnOutline, 'h-8 px-2')} disabled={curPage >= pages} onClick={() => setPageNo(curPage + 1)}><ChevronRight className="h-4 w-4" /></button>
        </div>
      )}

      {typeModal && (
        <PriceTypeModal key={typeModal.key} open type={typeModal.type} onClose={() => setTypeModal(null)}
          onSaved={() => { setTypeModal(null); void load() }} />
      )}
      {bulkKey > 0 && (
        <BulkPriceModal key={bulkKey} open types={types} products={rows} prices={prices}
          onClose={() => setBulkKey(0)} onSaved={() => { setBulkKey(0); void load() }} />
      )}
    </Page>
  )
}
