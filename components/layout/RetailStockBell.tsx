'use client'

// Header bell for retail firms with "Rang bo'yicha qoldiq nazorati"
// (settings.retail.colorStock): product colors whose stock, summed over all
// sizes and warehouses of a branch, is at or below the color's minimum
// (retail_low_stock_colors, migration 20261128000002). Opened rows are
// remembered per user by content (product|color|branch|stock) and leave the
// badge until the stock changes.

import { useCallback, useEffect, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { Bell, ChevronRight } from 'lucide-react'
import { createClient } from '@/lib/supabase/client'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { cn } from '@/lib/utils'
import { formatQty } from '@/lib/qty'
import { useSession } from '@/lib/session/SessionContext'
import { useActiveBranchId } from '@/lib/session/useBranch'

interface LowColorRow {
  product_id: string
  product_name: string
  color: string
  branch_id: string
  branch_name: string | null
  stock: number
  min_stock: number
}

const POLL_MS = 120_000
const keyOf = (r: LowColorRow) => `${r.product_id}|${r.color}|${r.branch_id}`
const sigOf = (r: LowColorRow) => String(Number(r.stock))

export function RetailStockBell() {
  const { t } = useLanguage()
  const { profile, branches } = useSession()
  const branchId = useActiveBranchId()
  const router = useRouter()
  const [rows, setRows] = useState<LowColorRow[]>([])
  const [open, setOpen] = useState(false)
  const [showSeen, setShowSeen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)

  const seenKey = `dolphy-color-stock-seen:${profile?.companyId ?? 'anon'}:${profile?.fullName ?? ''}`
  const [seen, setSeen] = useState<Record<string, string>>({})
  useEffect(() => {
    try { setSeen(JSON.parse(window.localStorage.getItem(seenKey) || '{}') || {}) } catch { setSeen({}) }
  }, [seenKey])
  const saveSeen = useCallback((next: Record<string, string>) => {
    setSeen(next)
    try { window.localStorage.setItem(seenKey, JSON.stringify(next)) } catch {}
  }, [seenKey])

  const load = useCallback(async () => {
    const { data, error } = await createClient().rpc('retail_low_stock_colors' as never, { p_branch_id: branchId, p_limit: 300 } as never)
    if (error) return
    setRows(((data ?? []) as unknown as LowColorRow[]).map(r => ({ ...r, stock: Number(r.stock), min_stock: Number(r.min_stock) })))
  }, [branchId])

  useEffect(() => {
    void load()
    const id = window.setInterval(() => { if (document.visibilityState === 'visible') void load() }, POLL_MS)
    return () => window.clearInterval(id)
  }, [load])

  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false) }
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false) }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  const isSeen = (r: LowColorRow) => seen[keyOf(r)] === sigOf(r)
  const markSeen = (list: LowColorRow[]) => {
    const next: Record<string, string> = {}
    // Keep only rows still in the feed so the stored map does not grow forever.
    for (const r of rows) if (seen[keyOf(r)]) next[keyOf(r)] = seen[keyOf(r)]
    for (const r of list) next[keyOf(r)] = sigOf(r)
    saveSeen(next)
  }

  // Warehouse of this branch holding most of the color; its page opens with the
  // product · color row expanded (?focus=product|color, plus an event when the
  // page is already open).
  const openInWarehouse = async (r: LowColorRow) => {
    markSeen([r])
    setOpen(false)
    const { data } = await createClient().from('product_sizes').select('warehouse_id, stock')
      .eq('product_id', r.product_id).eq('color', r.color).eq('branch_id' as never, r.branch_id as never)
      .order('stock', { ascending: false }).limit(1)
    const wh = (data as { warehouse_id: string | null }[] | null)?.[0]?.warehouse_id
    if (!wh) { router.push('/omborlar'); return }
    const focus = `${r.product_id}|${r.color}`
    router.push(`/omborlar/${wh}?focus=${encodeURIComponent(focus)}`)
    window.dispatchEvent(new CustomEvent('dolphy-stock-focus', { detail: { warehouseId: wh, focus } }))
  }

  const unseen = rows.filter(r => !isSeen(r))
  const anyOut = unseen.some(r => r.stock <= 0)
  // Seen rows leave the list (back only when their stock changes); 'Ko'rilganlar' shows them again.
  const seenCount = rows.length - unseen.length
  const sorted = (showSeen ? rows : unseen).slice().sort((a, b) => Number(isSeen(a)) - Number(isSeen(b)) || Number(b.stock <= 0) - Number(a.stock <= 0))
  const showBranch = !branchId && branches.filter(b => b.isActive).length > 1

  return (
    <div className="relative" ref={ref}>
      <button
        type="button"
        onClick={() => { setOpen(v => !v); if (!open) { setShowSeen(false); void load() } }}
        aria-label={t('colorStock.title')}
        title={t('colorStock.title')}
        className="relative flex h-8 w-8 items-center justify-center rounded-md hover:bg-gray-100 dark:hover:bg-gray-800 transition-colors"
      >
        <Bell className="h-4 w-4 text-gray-500 dark:text-gray-400" />
        {unseen.length > 0 && (
          <span className={cn(
            'absolute -top-0.5 -right-0.5 min-w-4 h-4 rounded-full px-1 text-[10px] font-semibold leading-4 text-white text-center ring-2 ring-white dark:ring-gray-900',
            anyOut ? 'bg-red-500' : 'bg-amber-500',
          )}>
            {unseen.length > 99 ? '99+' : unseen.length}
          </span>
        )}
      </button>

      {open && (
        <div className="absolute right-0 top-10 z-50 w-80 max-w-[calc(100vw-2rem)] rounded-xl bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-700 shadow-xl overflow-hidden">
          <div className="flex items-center justify-between border-b border-gray-100 dark:border-gray-800 px-4 py-3">
            <span className="text-sm font-semibold text-gray-900 dark:text-gray-100">{t('colorStock.title')}</span>
            {unseen.length > 0 && (
              <button
                type="button"
                onClick={() => markSeen(rows)}
                className="text-[12px] text-gray-500 hover:text-gray-900 dark:text-gray-400 dark:hover:text-gray-100 transition-colors"
              >
                {t('prodShell.notif.markAllRead')}
              </button>
            )}
          </div>
          {sorted.length === 0 ? (
            <p className="px-4 py-6 text-center text-[13px] text-gray-500 dark:text-gray-400">{t('colorStock.empty')}</p>
          ) : (
            <ul className="max-h-[420px] overflow-y-auto py-1">
              {sorted.map(r => {
                const out = r.stock <= 0
                return (
                  <li key={keyOf(r)}>
                    <button
                      type="button"
                      onClick={() => { void openInWarehouse(r) }}
                      className={cn('flex w-full items-start gap-2.5 px-4 py-2.5 text-left hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors', isSeen(r) && 'opacity-50')}
                    >
                      <span className={cn('mt-1.5 h-2 w-2 shrink-0 rounded-full', out ? 'bg-red-500' : 'bg-amber-500')} />
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center gap-2">
                          <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-gray-900 dark:text-gray-100">
                            {r.product_name} · {r.color || t('colorStock.noColor')}
                          </span>
                          <span className={cn(
                            'rounded-full px-2 py-0.5 text-xs font-medium',
                            out ? 'bg-red-100 dark:bg-red-500/10 text-red-700 dark:text-red-400' : 'bg-amber-100 dark:bg-amber-500/10 text-amber-700 dark:text-amber-400',
                          )}>
                            {out ? t('colorStock.out') : t('colorStock.low')}
                          </span>
                        </span>
                        <span className="mt-0.5 block truncate text-[12px] text-gray-500 dark:text-gray-400 tabular-nums">
                          {t('colorStock.left')}: {formatQty(r.stock)} · {t('colorStock.min')}: {formatQty(r.min_stock)}
                          {showBranch && r.branch_name ? ` · ${r.branch_name}` : ''}
                        </span>
                      </span>
                      <ChevronRight className="mt-1 h-3.5 w-3.5 shrink-0 text-gray-400" />
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
          {seenCount > 0 && (
            <button
              type="button"
              onClick={() => setShowSeen(v => !v)}
              className="w-full border-t border-gray-100 dark:border-gray-800 px-4 py-2.5 text-center text-[12px] text-gray-500 hover:text-gray-900 dark:text-gray-400 dark:hover:text-gray-100 transition-colors"
            >
              {showSeen ? t('colorStock.hideSeen') : `${t('colorStock.showSeen')} (${seenCount})`}
            </button>
          )}
        </div>
      )}
    </div>
  )
}
