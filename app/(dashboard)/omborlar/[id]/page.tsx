'use client'

import { Fragment, useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import { useParams } from 'next/navigation'
import { ArrowLeft, BarChart3, Box, ChevronDown, ChevronRight, ChevronsDownUp, ChevronsUpDown, Loader2, Pencil, Warehouse } from 'lucide-react'
import { toast } from '@/lib/toast'
import { cn } from '@/lib/utils'
import { createClient } from '@/lib/supabase/client'
import { fetchAllRows } from '@/lib/supabase/helpers'
import { readPageCache, writePageCache } from '@/lib/pageCache'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { usePageCrumb } from '@/hooks/usePageCrumb'
import { useCurrency } from '@/lib/currency/CurrencyContext'
import { sortSizes } from '@/lib/sizes'
import type { WarehouseType } from '@/lib/warehouses'
import { EditWarehouseDialog, type EditableWarehouse } from '@/components/omborlar/EditWarehouseDialog'
import { useSession } from '@/lib/session/SessionContext'
import { useIsMultiBranch } from '@/lib/session/useBranch'
import { useSettings } from '@/lib/useSettings'
import { formatQty } from '@/lib/qty'

const thCls = 'px-3 py-2.5 text-xs font-medium text-gray-500 dark:text-gray-400 whitespace-nowrap'

interface WarehouseRow { id: string; name: string; type: WarehouseType; created_at: string; branch_id: string | null; show_in_reports?: boolean | null; allow_negative_stock?: boolean | null }
interface SizeRow {
  id: string; product_id: string; size: string; color: string; stock: number
  purchase_price: number | null
}
interface ProductRow { id: string; name: string; sku: string | null; min_stock: number }

interface Line {
  id: string
  productId: string
  name: string
  color: string
  size: string
  variant: string
  sku: string
  stock: number
  minStock: number
  price: number
}

/** Product + color: the size lines below it open on click (like lots in a batch). */
interface Group {
  key: string
  name: string
  color: string
  sku: string
  stock: number
  sum: number
  minStock: number
  lines: Line[]
}

function formatDmy(iso: string): string {
  const d = new Date(iso)
  return `${String(d.getDate()).padStart(2, '0')}.${String(d.getMonth() + 1).padStart(2, '0')}.${d.getFullYear()}`
}

export default function WarehouseDetailPage() {
  const { t } = useLanguage()
  const { formatPrice } = useCurrency()
  const params = useParams<{ id: string }>()
  const id = params.id

  const [warehouse, setWarehouse] = useState<WarehouseRow | null>(null)
  usePageCrumb(warehouse?.name)
  const [lines, setLines] = useState<Line[]>([])
  const [loading, setLoading] = useState(true)
  const [editing, setEditing] = useState<EditableWarehouse | null>(null)
  const { branches } = useSession()
  const multiBranch = useIsMultiBranch()

  useEffect(() => {
    let cancelled = false
    async function load() {
      // Last view of this warehouse: shown at once on return, refreshed in the background.
      const cacheKey = `omborlar/${id}`
      const cached = readPageCache<{ warehouse: WarehouseRow; lines: Line[] }>(cacheKey)
      if (cached) { setWarehouse(cached.warehouse); setLines(cached.lines); setLoading(false) } else setLoading(true)
      const supabase = createClient()
      const { data: whData } = await supabase
        .from('warehouses').select('*').eq('id', id).maybeSingle()
      if (cancelled) return
      if (!whData) {
        // Missing, not in this company (RLS), or a malformed id — all render as "not found".
        setWarehouse(null)
        setLoading(false)
        return
      }
      const [sizesRes, productsRes] = await Promise.all([
        fetchAllRows<SizeRow>((from, to) =>
          supabase.from('product_sizes')
            .select('id, product_id, size, color, stock, purchase_price')
            .eq('warehouse_id', id).order('id').range(from, to)),
        fetchAllRows<ProductRow>((from, to) =>
          supabase.from('products').select('id, name, sku, min_stock').order('id').range(from, to)),
      ])
      if (cancelled) return
      if (sizesRes.error || productsRes.error) toast.error(t('common.error'))

      const productMap = new Map(productsRes.data.map(p => [p.id, p]))
      const sizeRank = new Map(sortSizes(Array.from(new Set(sizesRes.data.map(s => s.size)))).map((s, i) => [s, i]))
      const mapped = sizesRes.data.map(sz => {
        const p = productMap.get(sz.product_id)
        return {
          id: sz.id,
          productId: sz.product_id,
          name: p?.name ?? '—',
          color: sz.color ?? '',
          variant: [sz.color, sz.size].filter(Boolean).join(' / '),
          size: sz.size,
          sku: p?.sku ?? '',
          stock: sz.stock,
          minStock: p?.min_stock ?? 0,
          price: Number(sz.purchase_price ?? 0),
        }
      })
      mapped.sort((a, b) =>
        a.name.localeCompare(b.name)
        || (sizeRank.get(a.size) ?? 0) - (sizeRank.get(b.size) ?? 0)
        || a.variant.localeCompare(b.variant))

      setWarehouse(whData as WarehouseRow)
      setLines(mapped)
      if (!sizesRes.error && !productsRes.error) writePageCache(cacheKey, { warehouse: whData as WarehouseRow, lines: mapped })
      setLoading(false)
    }
    load()
    return () => { cancelled = true }
  }, [id, t])

  const totalSum = lines.reduce((acc, l) => acc + l.stock * l.price, 0)
  const pcs = t('warehouses.detail.pcs')

  // Per-color minimums (Rang bo'yicha qoldiq nazorati); otherwise the product minimum.
  const colorStockOn = useSettings().settings.retail.colorStock
  const [colorMins, setColorMins] = useState<Map<string, number>>(new Map())
  useEffect(() => {
    if (!colorStockOn) return
    let cancelled = false
    void fetchAllRows<{ product_id: string; color: string; min_stock: number }>((from, to) =>
      createClient().from('product_color_min_stock' as never).select('product_id, color, min_stock').order('product_id').range(from, to) as never)
      .then(res => { if (!cancelled && !res.error) setColorMins(new Map(res.data.map(m => [`${m.product_id}|${m.color}`, Number(m.min_stock)]))) })
    return () => { cancelled = true }
  }, [colorStockOn])

  const groups = useMemo<Group[]>(() => {
    const m = new Map<string, Group>()
    for (const l of lines) {
      const key = `${l.productId}|${l.color}`
      const g = m.get(key) ?? { key, name: l.name, color: l.color, sku: l.sku, stock: 0, sum: 0, minStock: colorMins.get(key) ?? l.minStock, lines: [] }
      g.stock += Number(l.stock)
      g.sum += Number(l.stock) * l.price
      g.lines.push(l)
      m.set(key, g)
    }
    return [...m.values()]
  }, [lines, colorMins])

  const [open, setOpen] = useState<Set<string>>(new Set())
  // ?focus=product|color (header low-stock bell): that row opens and is highlighted.
  const [focus, setFocus] = useState<string | null>(null)
  useEffect(() => {
    setFocus(new URLSearchParams(window.location.search).get('focus'))
    const onFocus = (e: Event) => {
      const d = (e as CustomEvent<{ warehouseId: string; focus: string }>).detail
      if (d?.warehouseId === id) setFocus(d.focus)
    }
    window.addEventListener('dolphy-stock-focus', onFocus)
    return () => window.removeEventListener('dolphy-stock-focus', onFocus)
  }, [id])
  useEffect(() => {
    if (!focus || !groups.some(g => g.key === focus)) return
    setOpen(prev => new Set(prev).add(focus))
    const t = window.setTimeout(() => document.getElementById(`grp-${focus}`)?.scrollIntoView({ block: 'center', behavior: 'smooth' }), 50)
    return () => window.clearTimeout(t)
  }, [focus, groups])
  const expandable = groups.filter(g => g.lines.length > 1)
  const allOpen = expandable.length > 0 && expandable.every(g => open.has(g.key))
  const toggle = (key: string) => setOpen(prev => {
    const next = new Set(prev)
    if (next.has(key)) next.delete(key)
    else next.add(key)
    return next
  })

  if (!loading && !warehouse) {
    return (
      <div className="rounded-xl bg-white dark:bg-gray-900 border border-gray-100 dark:border-gray-800 shadow-sm px-4 py-16 flex flex-col items-center gap-3 text-sm text-gray-500 dark:text-gray-400">
        <Warehouse className="h-6 w-6 text-gray-300 dark:text-gray-600" />
        <p className="font-medium text-gray-900 dark:text-gray-100">{t('warehouses.notFound')}</p>
        <Link href="/omborlar" className="inline-flex items-center gap-1.5 text-gray-600 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100 transition-colors">
          <ArrowLeft className="h-4 w-4" />{t('warehouses.backToList')}
        </Link>
      </div>
    )
  }

  return (
    <div className="space-y-4">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <Link
            href="/omborlar"
            aria-label={t('warehouses.backToList')}
            title={t('warehouses.backToList')}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-gray-500 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-800 hover:text-gray-900 dark:hover:text-gray-100 transition-colors"
          >
            <ArrowLeft className="h-4 w-4" />
          </Link>
          <h1 className="text-xl font-semibold text-gray-900 dark:text-gray-100 truncate">
            {warehouse?.name ?? t('common.loading')}
          </h1>
          {warehouse && (
            <span className="shrink-0 rounded-full bg-green-100 dark:bg-green-500/10 px-2 py-0.5 text-xs font-medium text-green-700 dark:text-green-400">
              {t('warehouses.status.active')}
            </span>
          )}
        </div>
        <div className="flex items-center gap-2">
          <Link
            href={`/omborlar/${id}/harakat`}
            className="flex items-center gap-2 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-4 py-2 text-sm font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors"
          >
            <BarChart3 className="h-4 w-4 text-gray-400" />
            {t('stockMove.button')}
          </Link>
          <button
            type="button"
            onClick={() => warehouse && setEditing(warehouse)}
            disabled={!warehouse}
            className="flex items-center gap-2 rounded-lg bg-slate-900 hover:bg-slate-800 dark:bg-slate-100 dark:hover:bg-white px-4 py-2 text-sm font-medium text-white dark:text-slate-900 transition-colors disabled:opacity-50"
          >
            <Pencil className="h-4 w-4" />
            {t('warehouses.edit')}
          </button>
        </div>
      </div>

      {/* Details */}
      <div className="rounded-xl bg-white dark:bg-gray-900 border border-gray-100 dark:border-gray-800 shadow-sm p-6">
        <p className="text-sm font-semibold text-gray-900 dark:text-gray-100">{t('warehouses.detail.details')}</p>
        <div className={cn('mt-4 grid grid-cols-1 gap-4', multiBranch ? 'sm:grid-cols-3' : 'sm:grid-cols-2')}>
          <div>
            <p className="text-sm text-gray-500 dark:text-gray-400">{t('warehouses.table.name')}</p>
            <p className="mt-0.5 text-sm font-medium text-gray-900 dark:text-gray-100">{warehouse?.name ?? '—'}</p>
          </div>
          <div>
            <p className="text-sm text-gray-500 dark:text-gray-400">{t('warehouses.createdAt')}</p>
            <p className="mt-0.5 text-sm font-medium tabular-nums text-gray-900 dark:text-gray-100">
              {warehouse ? formatDmy(warehouse.created_at) : '—'}
            </p>
          </div>
          {multiBranch && (
            <div>
              <p className="text-sm text-gray-500 dark:text-gray-400">{t('branches.branchLabel')}</p>
              <p className="mt-0.5 text-sm font-medium text-gray-900 dark:text-gray-100">
                {branches.find(b => b.id === warehouse?.branch_id)?.name ?? '—'}
              </p>
            </div>
          )}
        </div>
      </div>

      {/* SKU table */}
      <div className="rounded-xl bg-white dark:bg-gray-900 border border-gray-100 dark:border-gray-800 shadow-sm p-6">
        <div className="flex items-center gap-2">
          <Box className="h-4 w-4 text-gray-400" />
          <p className="text-sm font-semibold text-gray-900 dark:text-gray-100">{t('warehouses.detail.skuTitle')}</p>
          {!loading && lines.length > 0 && (
            <span className="rounded-md bg-gray-100 dark:bg-gray-800 px-1.5 py-0.5 text-xs tabular-nums text-gray-500 dark:text-gray-400">{groups.length}</span>
          )}
          {!loading && expandable.length > 0 && (
            <button
              type="button"
              onClick={() => setOpen(allOpen ? new Set() : new Set(expandable.map(g => g.key)))}
              className="ml-auto flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[13px] font-medium text-gray-600 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-800 hover:text-gray-900 dark:hover:text-gray-100 transition-colors"
            >
              {allOpen ? <ChevronsDownUp className="h-4 w-4" /> : <ChevronsUpDown className="h-4 w-4" />}
              {allOpen ? t('warehouses.detail.collapseAll') : t('warehouses.detail.expandAll')}
            </button>
          )}
        </div>

        <div className="mt-4 overflow-hidden rounded-lg border border-gray-100 dark:border-gray-800">
          {loading ? (
            <div className="flex items-center justify-center gap-2 px-4 py-16 text-sm text-gray-400 dark:text-gray-500">
              <Loader2 className="h-4 w-4 animate-spin" />{t('common.loading')}
            </div>
          ) : lines.length === 0 ? (
            <div className="px-4 py-16 text-center text-sm text-gray-400 dark:text-gray-500">{t('warehouses.detail.empty')}</div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full">
                <thead>
                  <tr className="border-b border-gray-100 dark:border-gray-800">
                    <th className={cn(thCls, 'text-left')}>{t('warehouses.detail.table.name')}</th>
                    <th className={cn(thCls, 'text-left')}>{t('warehouses.detail.table.sku')}</th>
                    <th className={cn(thCls, 'text-right')}>{t('warehouses.detail.table.quantity')}</th>
                    <th className={cn(thCls, 'text-right')}>{t('warehouses.detail.table.price')}</th>
                    <th className={cn(thCls, 'text-right')}>{t('warehouses.detail.table.sum')}</th>
                  </tr>
                </thead>
                <tbody>
                  {groups.map(g => {
                    const out = g.stock <= 0
                    const low = !out && g.minStock > 0 && g.stock <= g.minStock
                    const multi = g.lines.length > 1
                    const isOpen = multi && open.has(g.key)
                    const avg = g.stock > 0 ? g.sum / g.stock : g.lines[0]?.price ?? 0
                    const single = !multi ? g.lines[0] : null
                    return (
                      <Fragment key={g.key}>
                        <tr
                          id={`grp-${g.key}`}
                          onClick={multi ? () => toggle(g.key) : undefined}
                          className={cn(
                            'border-b border-gray-100 dark:border-gray-800 text-sm transition-colors',
                            multi && 'cursor-pointer select-none',
                            focus === g.key && 'outline outline-2 -outline-offset-2 outline-amber-400 dark:outline-amber-500',
                            out ? 'bg-red-50 dark:bg-red-500/10'
                              : low ? 'bg-amber-50 dark:bg-amber-500/10'
                                : 'hover:bg-gray-50 dark:hover:bg-gray-800/60',
                          )}
                        >
                          <td className="px-3 py-2.5 text-gray-900 dark:text-gray-100">
                            <span className="flex items-center gap-1.5">
                              {multi
                                ? (isOpen ? <ChevronDown className="h-4 w-4 shrink-0 text-gray-400" /> : <ChevronRight className="h-4 w-4 shrink-0 text-gray-400" />)
                                : <span className="w-4 shrink-0" />}
                              <span className="font-medium">{g.name}</span>
                              {single
                                ? (single.variant && <span className="text-gray-400 dark:text-gray-500">· {single.variant}</span>)
                                : (g.color && <span className="text-gray-500 dark:text-gray-400">· {g.color}</span>)}
                              {multi && (
                                <span className="rounded-md bg-gray-100 dark:bg-gray-800 px-1.5 py-0.5 text-[11px] tabular-nums text-gray-500 dark:text-gray-400">
                                  {g.lines.length} {t('warehouses.detail.sizes')}
                                </span>
                              )}
                            </span>
                          </td>
                          <td className="px-3 py-2.5 font-mono text-xs text-gray-500 dark:text-gray-400 whitespace-nowrap">{g.sku || '—'}</td>
                          <td className={cn(
                            'px-3 py-2.5 text-right tabular-nums whitespace-nowrap font-medium',
                            out ? 'text-red-600 dark:text-red-400'
                              : low ? 'text-amber-600 dark:text-amber-400'
                                : 'text-gray-900 dark:text-gray-100',
                          )}>
                            {formatQty(g.stock)} {pcs}
                          </td>
                          <td className="px-3 py-2.5 text-right tabular-nums whitespace-nowrap text-gray-700 dark:text-gray-300">{formatPrice(avg)}</td>
                          <td className="px-3 py-2.5 text-right tabular-nums whitespace-nowrap text-gray-900 dark:text-gray-100">{formatPrice(g.sum)}</td>
                        </tr>
                        {isOpen && g.lines.map(l => (
                          <tr key={l.id} className="border-b border-gray-100 dark:border-gray-800 bg-gray-50/60 dark:bg-gray-800/30 text-[13px]">
                            <td className="py-2 pl-12 pr-3 text-gray-600 dark:text-gray-400">{l.size && l.size !== '-' ? l.size : (l.variant || '—')}</td>
                            <td className="px-3 py-2" />
                            <td className={cn('px-3 py-2 text-right tabular-nums whitespace-nowrap', Number(l.stock) <= 0 ? 'text-red-600 dark:text-red-400' : 'text-gray-700 dark:text-gray-300')}>
                              {formatQty(l.stock)} {pcs}
                            </td>
                            <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap text-gray-500 dark:text-gray-400">{formatPrice(l.price)}</td>
                            <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap text-gray-700 dark:text-gray-300">{formatPrice(Number(l.stock) * l.price)}</td>
                          </tr>
                        ))}
                      </Fragment>
                    )
                  })}
                </tbody>
                <tfoot>
                  <tr className="bg-gray-50 dark:bg-gray-800/50 text-sm font-semibold text-gray-900 dark:text-gray-100">
                    <td colSpan={4} className="px-3 py-3">{t('warehouses.detail.total')}</td>
                    <td className="px-3 py-3 text-right tabular-nums whitespace-nowrap">{formatPrice(totalSum)}</td>
                  </tr>
                </tfoot>
              </table>
            </div>
          )}
        </div>
      </div>

      <EditWarehouseDialog
        warehouse={editing}
        onOpenChange={open => { if (!open) setEditing(null) }}
        branches={multiBranch ? branches : []}
        onSaved={u => setWarehouse(prev => (prev ? { ...prev, name: u.name, type: u.type, branch_id: u.branch_id ?? prev.branch_id, show_in_reports: u.show_in_reports, allow_negative_stock: u.allow_negative_stock } : prev))}
      />
    </div>
  )
}
