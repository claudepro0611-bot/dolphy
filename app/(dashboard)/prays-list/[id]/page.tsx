'use client'

// One price list (Tamweel model): header (Rejalashtirish / Nusxa olish /
// Tahrirlash), list details (currency, products, created, prices in force
// since, next change), attached customers and the products with SKU,
// purchase, sale and list price.

import { useCallback, useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import { useParams } from 'next/navigation'
import { ArrowLeft, CalendarClock, Copy, Loader2, Pencil, Search } from 'lucide-react'
import { toast } from '@/lib/toast'
import { createClient } from '@/lib/supabase/client'
import { fetchAllRows } from '@/lib/supabase/helpers'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { useCurrency } from '@/lib/currency/CurrencyContext'
import { useSession } from '@/lib/session/SessionContext'
import { fetchListProductPrices } from '@/lib/suppliers'
import { formatDate, formatDateTime } from '@/lib/utils/formatters'
import { unitLabel } from '@/lib/units'
import { cn } from '@/lib/utils'
import { prodCardCls, prodFieldCls } from '@/components/production/ProdKit'

interface Header { id: string; name: string; currency: string; description: string | null; created_at: string; is_active: boolean }
interface Item { productId: string; name: string; unit: string; sku: string; purchase: number; sale: number; price: number }

const btnCls = 'inline-flex h-9 items-center gap-1.5 rounded-lg border border-gray-200 dark:border-gray-700 px-3 text-sm font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors'

export default function PriceListViewPage() {
  const { t, language } = useLanguage()
  const { formatPrice } = useCurrency()
  const { id } = useParams<{ id: string }>()
  const { canSeeAllBranches: canEdit } = useSession()
  const [header, setHeader] = useState<Header | null>(null)
  const [items, setItems] = useState<Item[]>([])
  const [since, setSince] = useState<string | null>(null)
  const [next, setNext] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [search, setSearch] = useState('')

  const load = useCallback(async () => {
    const supabase = createClient()
    const [h, prices, prods, sizes, vers] = await Promise.all([
      supabase.from('price_lists').select('*').eq('id', id).maybeSingle(),
      fetchListProductPrices(supabase, id),
      fetchAllRows<{ id: string; name: string; unit: string | null; sku: string | null; price: number }>((from, to) => supabase.from('products').select('id, name, unit, sku, price').order('id').range(from, to) as unknown as PromiseLike<{ data: { id: string; name: string; unit: string | null; sku: string | null; price: number }[] | null; error: unknown }>),
      fetchAllRows<{ product_id: string; purchase_price: number | null; sku: string | null }>((from, to) => supabase.from('product_sizes').select('product_id, purchase_price, sku').order('id').range(from, to)),
      supabase.from('price_list_product_versions').select('effective_from, status').eq('price_list_id', id).order('effective_from', { ascending: false }).limit(50),
    ])
    if (!h.data) { toast.error(t('docEdit.err.notFound')); setLoading(false); return }
    setHeader(h.data as unknown as Header)
    const cost = new Map<string, number>()
    const skus = new Map<string, string>()
    for (const s of sizes.data) {
      const pp = Number(s.purchase_price ?? 0)
      if (pp > (cost.get(s.product_id) ?? 0)) cost.set(s.product_id, pp)
      if (s.sku && !skus.has(s.product_id)) skus.set(s.product_id, s.sku)
    }
    const byId = new Map(prods.data.map(p => [p.id, p]))
    setItems([...prices].map(([pid, price]) => {
      const p = byId.get(pid)
      return { productId: pid, name: p?.name ?? '—', unit: p?.unit ?? 'dona', sku: p?.sku || skus.get(pid) || '', purchase: cost.get(pid) ?? 0, sale: Number(p?.price ?? 0), price }
    }).sort((a, b) => a.name.localeCompare(b.name)))
    const v = (vers.data ?? []) as { effective_from: string; status: string }[]
    setSince(v.find(x => x.status === 'applied')?.effective_from ?? (h.data as unknown as Header).created_at)
    setNext([...v].reverse().find(x => x.status === 'pending')?.effective_from ?? null)
    setLoading(false)
  }, [id, t])

  useEffect(() => { void load() }, [load])

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    return q ? items.filter(i => i.name.toLowerCase().includes(q) || i.sku.toLowerCase().includes(q)) : items
  }, [items, search])
  const money = (n: number) => (header?.currency === 'USD' ? `${new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 }).format(n)} USD` : formatPrice(n))

  if (loading) return <div className="flex h-48 items-center justify-center"><Loader2 className="h-5 w-5 animate-spin text-gray-400" /></div>
  if (!header) return null

  const info: [string, React.ReactNode][] = [
    [t('plDoc.name'), header.name],
    [t('plDoc.currency'), <span key="c" className="rounded-md border border-gray-200 dark:border-gray-700 px-1.5 py-0.5 text-[11px] font-medium">{header.currency}</span>],
    [t('plDoc.products'), items.length],
    [t('plDoc.created'), formatDate(header.created_at)],
    [t('plDoc.inForceSince'), since ? formatDateTime(since) : '—'],
    [t('plDoc.nextChange'), next ? formatDateTime(next) : '—'],
  ]

  return (
    <div className="space-y-4 pb-4">
      <div className="flex flex-wrap items-center gap-3">
        <Link href="/prays-list" className="inline-flex items-center gap-1.5 text-sm text-gray-600 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100 transition-colors">
          <ArrowLeft className="h-4 w-4" /> {t('plDoc.back')}
        </Link>
        <h1 className="text-xl font-semibold text-gray-900 dark:text-gray-100">{header.name}</h1>
        {canEdit && (
          <div className="ml-auto flex flex-wrap gap-2">
            <Link href={`/prays-list/${id}/tahrir?schedule=1`} className={btnCls}><CalendarClock className="h-4 w-4 text-gray-400" /> {t('plDoc.schedule')}</Link>
            <Link href={`/prays-list/yangi?from=${id}`} className={btnCls}><Copy className="h-4 w-4 text-gray-400" /> {t('priceLists.copy')}</Link>
            <Link href={`/prays-list/${id}/tahrir`} className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 px-4 text-sm font-medium text-white transition-colors">
              <Pencil className="h-4 w-4" /> {t('priceLists.edit')}
            </Link>
          </div>
        )}
      </div>

      <div className={cn(prodCardCls, 'p-5')}>
        <p className="mb-3 text-sm font-semibold text-gray-900 dark:text-gray-100">{t('plDoc.details')}</p>
        <div className="grid gap-x-6 gap-y-3 sm:grid-cols-3">
          {info.map(([k, v]) => (
            <div key={k}>
              <p className="text-[12px] text-gray-400 dark:text-gray-500">{k}</p>
              <div className="text-sm text-gray-900 dark:text-gray-100">{v}</div>
            </div>
          ))}
        </div>
        {header.description && <p className="mt-3 text-sm text-gray-600 dark:text-gray-400">{header.description}</p>}
      </div>

      <div className={cn(prodCardCls, 'overflow-hidden')}>
        <div className="flex flex-wrap items-center gap-2 border-b border-gray-100 dark:border-gray-800 px-5 py-3">
          <p className="mr-2 text-sm font-semibold text-gray-900 dark:text-gray-100">{t('plDoc.products')}</p>
          <div className="relative ml-auto w-full sm:w-72">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-400" />
            <input value={search} onChange={e => setSearch(e.target.value)} placeholder={t('priceLists.search')} className={cn(prodFieldCls, 'pl-9')} />
          </div>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-gray-100 dark:border-gray-800 text-left text-gray-500 dark:text-gray-400">
                <th className="w-12 px-4 py-2.5 font-medium">#</th>
                <th className="px-4 py-2.5 font-medium">{t('plDoc.product')}</th>
                <th className="px-4 py-2.5 font-medium">SKU</th>
                <th className="px-4 py-2.5 text-right font-medium">{t('plDoc.price')}</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((i, n) => (
                <tr key={i.productId} className="border-b border-gray-50 dark:border-gray-800/60 last:border-0">
                  <td className="px-4 py-2 tabular-nums text-gray-400">{n + 1}</td>
                  <td className="px-4 py-2 text-gray-900 dark:text-gray-100">{i.name} <span className="text-gray-400">({unitLabel(i.unit, language)})</span></td>
                  <td className="px-4 py-2 font-mono text-xs text-gray-500 dark:text-gray-400">{i.sku || '—'}</td>
                  <td className={'px-4 py-2 text-right font-medium tabular-nums whitespace-nowrap text-gray-900 dark:text-gray-100'}>{money(i.price)}</td>
                </tr>
              ))}
              {filtered.length === 0 && <tr><td colSpan={4} className="px-4 py-10 text-center text-gray-400">{t('plDoc.noProducts')}</td></tr>}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  )
}
