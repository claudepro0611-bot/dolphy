'use client'

import { NumberInput } from '@/components/ui/NumberInput'
// Price list editor: name / default / active and an item x price grid with
// search, group filter, bulk % change and "copy from the item sale price".
// id 'yangi' = new list. Saves through prod_save_price_list (items replace).

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { Ban, Copy, FileSpreadsheet, Loader2, Percent, Search } from 'lucide-react'
import { confirmAction } from '@/lib/confirm'
import { formatDateTime } from '@/lib/utils/formatters'
import { toast } from '@/lib/toast'
import { createClient } from '@/lib/supabase/client'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { useCurrency } from '@/lib/currency/CurrencyContext'
import { cn } from '@/lib/utils'
import { Switch } from '@/components/ui/switch'
import {
  BackLink, FormFooter, ItemTypeBadge, PageHeader, prodCardCls, prodFieldCls, prodLabelCls, secondaryBtnCls,
} from '@/components/production/ProdKit'
import { useProdRefs } from '@/components/production/useProdRefs'
import { NotAvailableNote } from '@/components/production/InventoryKit'
import { usePriceLists, useSalesAvailable } from '@/components/production/SalesKit'
import { PROD_ITEM_TYPES, itemTypeKey, prodErrorKey, round2, toInputString, unitKey } from '@/lib/production'
import { parseMoneyOrNull } from '@/lib/inventory'
import { PRICE_LIST_CURRENCIES, type PriceListCurrency } from '@/lib/sales'

interface PriceVersion {
  id: string
  effectiveFrom: string
  status: 'pending' | 'current' | 'archived' | 'cancelled'
  itemsCount: number
  added: number
  changed: number
  removed: number
}

const STATUS_CLS: Record<PriceVersion['status'], string> = {
  current: 'bg-green-100 text-green-700 dark:bg-green-500/10 dark:text-green-400',
  pending: 'bg-amber-100 text-amber-700 dark:bg-amber-500/10 dark:text-amber-400',
  archived: 'bg-gray-100 text-gray-600 dark:bg-gray-800 dark:text-gray-400',
  cancelled: 'bg-red-100 text-red-700 dark:bg-red-500/10 dark:text-red-400',
}
const STATUS_KEY = {
  current: 'prodDilbah.stCurrent', pending: 'prodDilbah.stPending', archived: 'prodDilbah.stArchived', cancelled: 'prodDilbah.stCancelled',
} as const

/** Normalized name for Excel matching: lower case, single spaces. */
const norm = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim()

/**
 * Price list editor. Standalone (/zavod-narxlar/[id]) or embedded in the list
 * page (Dilbah model: pick a list, its prices open in place); embedded it
 * hides the back link / title and reports saves through onSaved.
 */
export function PriceListEditor({ id, embedded = false, onSaved }: {
  id: string
  embedded?: boolean
  onSaved?: (id: string) => void
}) {
  const isNew = id === 'yangi'
  const { t } = useLanguage()
  const { formatPrice } = useCurrency()
  const router = useRouter()
  const available = useSalesAvailable()
  const { items, groups, loading: refsLoading } = useProdRefs()
  const { lists, loading: listsLoading, reload: reloadLists } = usePriceLists()

  const [name, setName] = useState('')
  const [isDefault, setIsDefault] = useState(false)
  const [isActive, setIsActive] = useState(true)
  // List currency (migration 20261124000002): USD prices convert to so'm at the company rate.
  const [currency, setCurrency] = useState<PriceListCurrency>('UZS')
  const { usdRate } = useCurrency()
  const isUsd = currency === 'USD'
  /** A price in the list currency, for display. */
  const fmtList = (v: number) => (isUsd ? `$${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : formatPrice(v))
  const [prices, setPrices] = useState<Record<string, string>>({})
  const [loaded, setLoaded] = useState(false)
  const [search, setSearch] = useState('')
  const [groupId, setGroupId] = useState('')
  const [itemType, setItemType] = useState('finished')
  const [onlyPriced, setOnlyPriced] = useState(false)
  const [pct, setPct] = useState('')
  const [saving, setSaving] = useState(false)
  // Versions (migration 20261124000001): effective time + history; null = not available.
  const [effMode, setEffMode] = useState<'now' | 'at'>('now')
  const [effAt, setEffAt] = useState('')
  const [versions, setVersions] = useState<PriceVersion[] | null>(null)
  const [cancelBusy, setCancelBusy] = useState<string | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)

  const loadVersions = useCallback(async () => {
    if (isNew) return
    const { data, error } = await createClient().from('prod_price_list_versions')
      .select('id, effective_from, status, items, added_count, changed_count, removed_count')
      .eq('price_list_id', id)
      .order('effective_from', { ascending: false })
      .limit(50)
    if (error) { setVersions(null); return }
    setVersions((data ?? []).map(v => ({
      id: v.id,
      effectiveFrom: v.effective_from,
      status: v.status as PriceVersion['status'],
      itemsCount: Array.isArray(v.items) ? v.items.length : 0,
      added: v.added_count,
      changed: v.changed_count,
      removed: v.removed_count,
    })))
  }, [id, isNew])
  useEffect(() => { loadVersions() }, [loadVersions])

  const list = isNew ? null : lists.find(l => l.id === id) ?? null
  // Only one default per company: saving this one as default silently unsets the other.
  const otherDefault = lists.find(l => l.isDefault && l.id !== list?.id) ?? null

  useEffect(() => {
    if (loaded || listsLoading) return
    if (list) {
      setName(list.name)
      setIsDefault(list.isDefault)
      setIsActive(list.isActive)
      setCurrency(list.currency === 'USD' ? 'USD' : 'UZS')
      setPrices(Object.fromEntries([...list.rawPrices].map(([k, v]) => [k, toInputString(v) || '0'])))
    } else if (isNew) {
      setIsDefault(lists.length === 0)
    }
    setLoaded(true)
  }, [list, lists.length, isNew, listsLoading, loaded])

  const visible = useMemo(() => {
    const q = search.trim().toLowerCase()
    return items
      .filter(i => i.isActive || prices[i.id] !== undefined)
      .filter(i => !itemType || i.itemType === itemType)
      .filter(i => !groupId || i.groupId === groupId)
      .filter(i => !q || i.name.toLowerCase().includes(q) || i.sku.toLowerCase().includes(q))
      .filter(i => !onlyPriced || (prices[i.id] ?? '').trim() !== '')
  }, [items, itemType, groupId, search, onlyPriced, prices])

  const pricedCount = Object.values(prices).filter(v => v.trim() !== '').length
  const invalidIds = Object.entries(prices).filter(([, v]) => parseMoneyOrNull(v) === undefined).map(([k]) => k)

  function setPrice(itemId: string, v: string) {
    setPrices(prev => ({ ...prev, [itemId]: v }))
  }

  function applyPct() {
    const p = Number(pct.replace(',', '.'))
    if (!Number.isFinite(p) || p <= -100 || p === 0) { toast.error(t('prodSales.priceLists.pctError')); return }
    setPrices(prev => {
      const next = { ...prev }
      for (const i of visible) {
        const cur = parseMoneyOrNull(prev[i.id] ?? '')
        if (cur === null || cur === undefined) continue
        next[i.id] = toInputString(round2(cur * (1 + p / 100))) || '0'
      }
      return next
    })
    setPct('')
  }

  function copyFromSalePrice() {
    let n = 0
    setPrices(prev => {
      const next = { ...prev }
      for (const i of visible) {
        if (i.salePrice == null) continue
        // Sale price is in so'm: a USD list gets it converted at the current rate.
        next[i.id] = toInputString(isUsd ? round2(i.salePrice / usdRate) : i.salePrice) || '0'
        n++
      }
      return next
    })
    toast.success(`${t('prodSales.priceLists.copied')}: ${n}`)
  }

  /** Row marker vs the saved (current) prices: new item / changed price. */
  function rowState(itemId: string): 'added' | 'changed' | null {
    if (isNew || !list) return null
    const v = parseMoneyOrNull(prices[itemId] ?? '')
    if (typeof v !== 'number') return null
    const cur = list.rawPrices.get(itemId)
    if (cur === undefined) return 'added'
    return cur !== v ? 'changed' : null
  }
  const changedCount = useMemo(() => items.filter(i => rowState(i.id) === 'changed').length,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [items, prices, list])
  const addedCount = useMemo(() => items.filter(i => rowState(i.id) === 'added').length,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [items, prices, list])

  // Excel import (as in Dilbah): column A = item name, column B = price.
  async function importExcel(file: File) {
    try {
      const XLSX = await import('xlsx')
      const wb = XLSX.read(await file.arrayBuffer(), { type: 'array' })
      const rows = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[wb.SheetNames[0]], { header: 1, defval: '' })
      const byName = new Map<string, string>()
      for (const i of items) {
        byName.set(norm(i.name), i.id)
        if (i.sku) byName.set(norm(i.sku), i.id)
      }
      const next: Record<string, string> = {}
      const missing: string[] = []
      for (const r of rows) {
        const nameCell = String(r[0] ?? '').trim()
        const raw = String(r[1] ?? '').replace(/\s/g, '').replace(',', '.')
        if (!nameCell || raw === '' || !Number.isFinite(Number(raw)) || Number(raw) < 0) continue
        const itemId = byName.get(norm(nameCell))
        if (!itemId) { missing.push(nameCell); continue }
        next[itemId] = toInputString(round2(Number(raw))) || '0'
      }
      setPrices(prev => ({ ...prev, ...next }))
      const n = Object.keys(next).length
      toast.success(`${t('prodDilbah.importDone')}: ${n}${missing.length ? ` · ${t('prodDilbah.importMissing')}: ${missing.length}` : ''}`)
      if (missing.length) console.warn('[price import] not found:', missing)
    } catch {
      toast.error(t('prodDilbah.importError'))
    }
  }

  async function cancelVersion(vid: string) {
    if (!await confirmAction(t('prodDilbah.cancelVersionConfirm'))) return
    setCancelBusy(vid)
    const { error } = await createClient().rpc('prod_cancel_price_version', { p_id: vid })
    setCancelBusy(null)
    if (error) { toast.error(t(prodErrorKey(error))); return }
    loadVersions()
  }

  async function save() {
    if (!name.trim()) { toast.error(t('production.common.nameRequired')); return }
    if (invalidIds.length) { toast.error(t('prodSales.priceLists.priceError')); return }
    const scheduled = !isNew && versions !== null && effMode === 'at'
    const effDate = scheduled && effAt ? new Date(effAt) : null
    if (scheduled && (!effDate || Number.isNaN(effDate.getTime()) || effDate.getTime() <= Date.now() + 60_000)) {
      toast.error(t('prodDilbah.effPast'))
      return
    }
    const payloadItems = Object.entries(prices)
      .map(([itemId, v]) => ({ item_id: itemId, price: parseMoneyOrNull(v) }))
      .filter((x): x is { item_id: string; price: number } => typeof x.price === 'number')
    setSaving(true)
    const { data, error } = await createClient().rpc('prod_save_price_list', {
      p_id: isNew ? null : id,
      p_data: {
        name: name.trim(), is_default: isDefault, is_active: isActive, items: payloadItems, currency,
        ...(effDate ? { effective_from: effDate.toISOString() } : {}),
      },
    })
    setSaving(false)
    if (error) { toast.error(t(prodErrorKey(error))); return }
    toast.success(effDate ? t('prodDilbah.effScheduled') : t('production.common.saved'))
    if (embedded) {
      reloadLists()
      loadVersions()
      onSaved?.(typeof data === 'string' ? data : id)
      return
    }
    if (isNew && typeof data === 'string') router.replace(`/zavod-narxlar/${data}`)
    else router.push('/zavod-narxlar')
  }

  if (available === false) {
    return (
      <div className="space-y-5">
        <BackLink href="/zavod-narxlar" label={t('prodSales.priceLists.title')} />
        <NotAvailableNote />
      </div>
    )
  }
  if (available === null || listsLoading || refsLoading || !loaded) {
    return <div className="flex h-64 items-center justify-center"><Loader2 className="h-5 w-5 animate-spin text-gray-400" /></div>
  }
  if (!isNew && !list) {
    return (
      <div className="space-y-5">
        <BackLink href="/zavod-narxlar" label={t('prodSales.priceLists.title')} />
        <p className="text-sm text-gray-500 dark:text-gray-400">{t('productionErrors.not_found')}</p>
      </div>
    )
  }

  return (
    <div className="space-y-5">
      {!embedded && <BackLink href="/zavod-narxlar" label={t('prodSales.priceLists.title')} />}
      {!embedded && <PageHeader title={isNew ? t('prodSales.priceLists.new') : t('prodSales.priceLists.editTitle')} subtitle={t('prodSales.priceLists.editorHint')} />}

      <div className={cn(prodCardCls, 'p-6 grid grid-cols-1 md:grid-cols-3 gap-4 items-end')}>
        <label className="block">
          <span className={prodLabelCls}>{t('production.common.name')}</span>
          <input value={name} onChange={e => setName(e.target.value)} placeholder={t('prodSales.priceLists.namePlaceholder')} className={prodFieldCls} />
        </label>
        <div className="md:col-span-2">
          <span className={prodLabelCls}>{t('prodDilbah.currency')}</span>
          <div className="flex flex-wrap items-center gap-3">
            <div className="inline-flex rounded-lg bg-gray-100 dark:bg-gray-800 p-1">
              {PRICE_LIST_CURRENCIES.map(c => (
                <button
                  key={c}
                  type="button"
                  onClick={() => setCurrency(c)}
                  className={cn('rounded-md px-4 py-1 text-sm font-medium transition-colors', currency === c
                    ? 'bg-blue-600 dark:bg-blue-500 shadow-sm border border-blue-600 dark:border-blue-500 text-white dark:text-white'
                    : 'border border-transparent text-gray-500 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100')}
                >
                  {c}
                </button>
              ))}
            </div>
            {isUsd && (
              <span className="text-[12px] text-gray-500 dark:text-gray-400">{t('prodDilbah.usdHint')}: 1 $ = {formatPrice(usdRate)}</span>
            )}
            {!isNew && list && list.currency !== currency && list.rawPrices.size > 0 && (
              <span className="text-[12px] text-amber-700 dark:text-amber-400">{t('prodDilbah.currencyChangeWarn')}</span>
            )}
          </div>
        </div>
        <label className="flex items-center justify-between gap-3 rounded-lg border border-gray-100 dark:border-gray-800 px-3 py-2">
          <span>
            <span className="block text-sm text-gray-700 dark:text-gray-300">{t('prodSales.priceLists.isDefault')}</span>
            <span className="block text-[11px] text-gray-400 dark:text-gray-500">{t('prodSales.priceLists.defaultHint')}</span>
            {isDefault && otherDefault && (
              <span className="mt-0.5 block text-[11px] text-amber-600 dark:text-amber-400">{t('prodSales.priceLists.defaultTakeover')}: {otherDefault.name}</span>
            )}
          </span>
          <Switch checked={isDefault} onCheckedChange={setIsDefault} />
        </label>
        <label className="flex items-center justify-between gap-3 rounded-lg border border-gray-100 dark:border-gray-800 px-3 py-2.5">
          <span className="text-sm text-gray-700 dark:text-gray-300">{t('production.common.active')}</span>
          <Switch checked={isActive} onCheckedChange={setIsActive} />
        </label>
        {!isNew && versions !== null && (
          <div className="md:col-span-3">
            <span className={prodLabelCls}>{t('prodDilbah.effective')}</span>
            <div className="flex flex-wrap items-center gap-2">
              <div className="inline-flex rounded-lg bg-gray-100 dark:bg-gray-800 p-1">
                {(['now', 'at'] as const).map(m => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => setEffMode(m)}
                    className={cn('rounded-md px-3 py-1 text-sm font-medium transition-colors', effMode === m
                      ? 'bg-blue-600 dark:bg-blue-500 shadow-sm border border-blue-600 dark:border-blue-500 text-white dark:text-white'
                      : 'border border-transparent text-gray-500 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100')}
                  >
                    {m === 'now' ? t('prodDilbah.effNow') : t('prodDilbah.effAt')}
                  </button>
                ))}
              </div>
              {effMode === 'at' && (
                <input type="datetime-local" value={effAt} onChange={e => setEffAt(e.target.value)} className={cn(prodFieldCls, 'w-56')} />
              )}
              {(changedCount > 0 || addedCount > 0) && (
                <span className="text-[12px] text-gray-500 dark:text-gray-400">
                  {changedCount > 0 && <span className="mr-3 text-amber-700 dark:text-amber-400">{t('prodDilbah.changed')}: {changedCount}</span>}
                  {addedCount > 0 && <span className="text-emerald-700 dark:text-emerald-400">{t('prodDilbah.added')}: {addedCount}</span>}
                </span>
              )}
            </div>
          </div>
        )}
      </div>

      <div className={cn(prodCardCls, 'overflow-hidden')}>
        <div className="flex flex-wrap items-center gap-2 border-b border-gray-100 dark:border-gray-800 px-4 py-3">
          <h2 className="mr-2 text-sm font-semibold text-gray-900 dark:text-gray-100">{t('prodSales.priceLists.priceGrid')}</h2>
          <span className="text-[12px] tabular-nums text-gray-500 dark:text-gray-400">{t('prodSales.priceLists.itemsCount')}: {pricedCount}</span>
          <div className="ml-auto flex flex-wrap items-center gap-2">
            <div className="flex items-center gap-1.5">
              <NumberInput
                inputMode="decimal"
                value={pct}
                onChange={e => setPct(e.target.value.replace(/[^\d.,-]/g, '').slice(0, 7))}
                placeholder="+10 / -5"
                aria-label={t('prodSales.priceLists.bulkPct')}
                className={cn(prodFieldCls, 'w-28 tabular-nums')}
              />
              <button type="button" onClick={applyPct} disabled={!pct.trim()} className={cn(secondaryBtnCls, 'disabled:opacity-50')} title={t('prodSales.priceLists.bulkHint')}>
                <Percent className="h-3.5 w-3.5" /> {t('prodSales.priceLists.bulkApply')}
              </button>
            </div>
            <button type="button" onClick={copyFromSalePrice} className={secondaryBtnCls} title={t('prodSales.priceLists.copyHint')}>
              <Copy className="h-3.5 w-3.5" /> {t('prodSales.priceLists.copyFromSale')}
            </button>
            <button type="button" onClick={() => fileRef.current?.click()} className={secondaryBtnCls} title={t('prodDilbah.importHint')}>
              <FileSpreadsheet className="h-3.5 w-3.5" /> {t('prodDilbah.importExcel')}
            </button>
            <input
              ref={fileRef}
              type="file"
              accept=".xlsx,.xls,.csv"
              className="hidden"
              onChange={e => { const f = e.target.files?.[0]; if (f) importExcel(f); e.target.value = '' }}
            />
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2 border-b border-gray-100 dark:border-gray-800 px-4 py-3">
          <div className="relative w-full sm:w-64">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-400" />
            <input value={search} onChange={e => setSearch(e.target.value)} placeholder={t('production.common.search')} className={cn(prodFieldCls, 'pl-9')} />
          </div>
          <select value={itemType} onChange={e => setItemType(e.target.value)} className={cn(prodFieldCls, 'w-44')}>
            <option value="">{t('prodReports.common.allItems')}</option>
            {PROD_ITEM_TYPES.map(x => <option key={x} value={x}>{t(itemTypeKey(x))}</option>)}
          </select>
          <select value={groupId} onChange={e => setGroupId(e.target.value)} className={cn(prodFieldCls, 'w-44')}>
            <option value="">{t('prodReports.common.allGroups')}</option>
            {groups.map(g => <option key={g.id} value={g.id}>{g.name}</option>)}
          </select>
          <label className="flex h-9 cursor-pointer items-center gap-2 rounded-lg border border-gray-200 dark:border-gray-700 px-3 text-sm text-gray-700 dark:text-gray-300">
            <input type="checkbox" checked={onlyPriced} onChange={e => setOnlyPriced(e.target.checked)} className="h-3.5 w-3.5 accent-slate-900 dark:accent-gray-100" />
            {t('prodSales.priceLists.onlyPriced')}
          </label>
          <span className="ml-auto text-[12px] text-gray-400 dark:text-gray-500">{t('prodSales.priceLists.bulkHint')}</span>
        </div>
        {visible.length === 0 ? (
          <div className="flex h-32 items-center justify-center text-sm text-gray-400 dark:text-gray-500">
            {search.trim() || itemType || groupId || onlyPriced ? t('prodUx.picker.emptyFiltered') : t('prodReports.common.empty')}
          </div>
        ) : (
          <div className="max-h-[65vh] overflow-auto">
            <table className="w-full text-sm">
              <thead className="sticky top-0 z-10 bg-white dark:bg-gray-900">
                <tr className="border-b border-gray-100 dark:border-gray-800 text-gray-500 dark:text-gray-400">
                  <th className="px-4 py-2.5 text-left font-medium">{t('production.common.item')}</th>
                  <th className="px-4 py-2.5 text-left font-medium">{t('production.items.group')}</th>
                  <th className="px-4 py-2.5 text-left font-medium">{t('production.stock.type')}</th>
                  <th className="px-4 py-2.5 text-right font-medium">{t('prodInventory.items.salePrice')}</th>
                  {!isNew && <th className="px-4 py-2.5 text-right font-medium">{t('prodDilbah.currentPrice')}</th>}
                  <th className="px-4 py-2.5 text-right font-medium w-48">{t('prodSales.priceLists.priceCol')}, {currency}</th>
                </tr>
              </thead>
              <tbody>
                {visible.map(i => {
                  const v = prices[i.id] ?? ''
                  const bad = v.trim() !== '' && parseMoneyOrNull(v) === undefined
                  const st = rowState(i.id)
                  const cur = list?.rawPrices.get(i.id)
                  const typed = parseMoneyOrNull(v)
                  return (
                    <tr key={i.id} className={cn('border-b border-gray-50 dark:border-gray-800/60 last:border-0',
                      st === 'changed' && 'bg-amber-50/60 dark:bg-amber-500/5', st === 'added' && 'bg-emerald-50/60 dark:bg-emerald-500/5')}>
                      <td className="px-4 py-2">
                        <p className="text-gray-900 dark:text-gray-100">{i.name}</p>
                        <p className="text-[12px] text-gray-400 dark:text-gray-500">{i.sku ? `${i.sku} · ` : ''}{t(unitKey(i.unit))}</p>
                      </td>
                      <td className="px-4 py-2 text-gray-500 dark:text-gray-400">{i.groupId ? groups.find(g => g.id === i.groupId)?.name ?? '—' : '—'}</td>
                      <td className="px-4 py-2"><ItemTypeBadge type={i.itemType} /></td>
                      <td className="px-4 py-2 text-right tabular-nums whitespace-nowrap text-gray-500 dark:text-gray-400">{i.salePrice == null ? '—' : formatPrice(i.salePrice)}</td>
                      {!isNew && (
                        <td className="px-4 py-2 text-right tabular-nums whitespace-nowrap text-gray-500 dark:text-gray-400">
                          {cur === undefined ? '—' : fmtList(cur)}
                          {st && (
                            <span className={cn('ml-2 inline-flex rounded-full px-2 py-0.5 text-xs font-medium',
                              st === 'changed' ? 'bg-amber-100 text-amber-700 dark:bg-amber-500/10 dark:text-amber-400' : 'bg-green-100 text-green-700 dark:bg-green-500/10 dark:text-green-400')}>
                              {st === 'changed' ? t('prodDilbah.changed') : t('prodDilbah.added')}
                            </span>
                          )}
                        </td>
                      )}
                      <td className="px-4 py-2">
                        <NumberInput
                          inputMode="decimal"
                          value={v}
                          onChange={e => setPrice(i.id, e.target.value)}
                          placeholder="—"
                          className={cn(prodFieldCls, 'text-right tabular-nums', bad && 'border-red-300 dark:border-red-800')}
                        />
                        {isUsd && typeof typed === 'number' && (
                          <p className="mt-0.5 text-right text-[11px] tabular-nums text-gray-400 dark:text-gray-500">≈ {formatPrice(round2(typed * usdRate))}</p>
                        )}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {!isNew && versions !== null && (
        <div className={cn(prodCardCls, 'overflow-hidden')}>
          <div className="border-b border-gray-100 dark:border-gray-800 px-4 py-3">
            <h2 className="text-sm font-semibold text-gray-900 dark:text-gray-100">{t('prodDilbah.versions')}</h2>
          </div>
          {versions.length === 0 ? (
            <div className="flex h-20 items-center justify-center text-sm text-gray-400 dark:text-gray-500">{t('prodDilbah.versionsEmpty')}</div>
          ) : (
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-gray-100 dark:border-gray-800 text-gray-500 dark:text-gray-400">
                  <th className="px-4 py-2.5 text-left font-medium">{t('prodDilbah.effective')}</th>
                  <th className="px-4 py-2.5 text-left font-medium">{t('production.common.status')}</th>
                  <th className="px-4 py-2.5 text-right font-medium">{t('prodSales.priceLists.itemsCount')}</th>
                  <th className="px-4 py-2.5 text-right font-medium">{t('prodDilbah.added')}</th>
                  <th className="px-4 py-2.5 text-right font-medium">{t('prodDilbah.changed')}</th>
                  <th className="px-4 py-2.5 text-right font-medium">{t('prodDilbah.removed')}</th>
                  <th className="px-4 py-2.5 text-right font-medium">{t('production.common.actions')}</th>
                </tr>
              </thead>
              <tbody>
                {versions.map(v => (
                  <tr key={v.id} className="border-b border-gray-50 dark:border-gray-800/60 last:border-0">
                    <td className="px-4 py-2 whitespace-nowrap text-gray-900 dark:text-gray-100">{formatDateTime(v.effectiveFrom)}</td>
                    <td className="px-4 py-2">
                      <span className={cn('inline-flex rounded-full px-2 py-0.5 text-xs font-medium', STATUS_CLS[v.status])}>{t(STATUS_KEY[v.status])}</span>
                    </td>
                    <td className="px-4 py-2 text-right tabular-nums text-gray-700 dark:text-gray-300">{v.itemsCount}</td>
                    <td className="px-4 py-2 text-right tabular-nums text-gray-500 dark:text-gray-400">{v.status === 'pending' ? '—' : v.added}</td>
                    <td className="px-4 py-2 text-right tabular-nums text-gray-500 dark:text-gray-400">{v.status === 'pending' ? '—' : v.changed}</td>
                    <td className="px-4 py-2 text-right tabular-nums text-gray-500 dark:text-gray-400">{v.status === 'pending' ? '—' : v.removed}</td>
                    <td className="px-4 py-2">
                      {v.status === 'pending' && (
                        <div className="flex justify-end">
                          <button
                            type="button"
                            onClick={() => cancelVersion(v.id)}
                            disabled={cancelBusy === v.id}
                            title={t('prodDilbah.cancelVersion')}
                            aria-label={t('prodDilbah.cancelVersion')}
                            className="flex h-7 w-7 items-center justify-center rounded-lg text-gray-400 hover:text-red-600 dark:hover:text-red-400 disabled:opacity-40 transition-colors"
                          >
                            {cancelBusy === v.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Ban className="h-3.5 w-3.5" />}
                          </button>
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}

      <FormFooter
        onCancel={() => (embedded ? setLoaded(false) : router.push('/zavod-narxlar'))}
        onSave={save}
        saving={saving}
        disabled={invalidIds.length > 0}
        disabledReason={invalidIds.length > 0 ? `${t('prodSales.priceLists.priceError')} (${invalidIds.length})` : undefined}
      />
    </div>
  )
}
