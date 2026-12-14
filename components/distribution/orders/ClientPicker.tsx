'use client'

// SD "Выберите клиента": the first step of a new order. Filters (agent,
// territory, client category, visit days), search, the client table with
// balance and a "Выбрать" button that opens the order form for that client.

import { useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { ArrowLeft, ChevronDown, ChevronLeft, ChevronRight, FileWarning, Loader2, Search, Store } from 'lucide-react'
import { cn } from '@/lib/utils'
import { createClient } from '@/lib/supabase/client'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { useCurrency } from '@/lib/currency/CurrencyContext'
import {
  WEEKDAYS, WEEKDAY_SHORT, fetchBalances, fetchClients, fetchRefs, fetchStaff,
  type DistClient, type DistOrderType, type DistRef, type DistStaff,
} from '@/lib/distribution'
import { clientHref } from './data'
import { MultiFilter, PlainMenu, brandBtnCls, outlineBtnCls, tableLinkCls, useStored, type FilterOption } from './parts'

type Key = 'agent' | 'territory' | 'category' | 'days'
const PAGE_SIZES = [10, 20, 50, 100, 200, 500]

export function ClientPicker({ orderType }: { orderType: DistOrderType }) {
  const { t } = useLanguage()
  const { formatPrice } = useCurrency()
  const router = useRouter()
  const [customers, setCustomers] = useState<DistClient[]>([])

  const [balances, setBalances] = useState<Map<string, number>>(new Map())
  const [staff, setStaff] = useState<DistStaff[]>([])
  const [territories, setTerritories] = useState<DistRef[]>([])
  const [categories, setCategories] = useState<DistRef[]>([])
  const [loading, setLoading] = useState(true)
  const [f, setF] = useState<Record<Key, string[]>>({ agent: [], territory: [], category: [], days: [] })
  const [search, setSearch] = useState('')
  const [pageSize, setPageSize] = useStored('dolphy-dist-pick-page-size', 50)
  const [pageState, setPageState] = useState({ key: '', page: 1 })

  useEffect(() => {
    const s = createClient()
    void Promise.all([fetchClients(s), fetchBalances(s), fetchStaff(s), fetchRefs(s, 'dist_territories'), fetchRefs(s, 'dist_client_categories')])
      .then(([cs, bal, st, tr, cat]) => {
        setCustomers(cs.filter(c => c.isActive)); setBalances(bal); setStaff(st); setTerritories(tr); setCategories(cat)
        setLoading(false)
      })
  }, [])

  const nameOf = useMemo(() => new Map(staff.map(s => [s.userId, s.fullName])), [staff])
  const terOf = useMemo(() => new Map(territories.map(x => [x.id, x.name])), [territories])
  const balanceOf = (c: DistClient) => -(balances.get(c.id) ?? 0)
  const daysOf = (c: DistClient) => c.visitDays.slice().sort((a, b) => a - b).map(d => t(WEEKDAY_SHORT[d])).join(', ')

  const options: Record<Key, FilterOption[]> = {
    agent: staff.filter(s => s.isAgent).map(s => ({ value: s.userId, label: s.fullName })),
    territory: territories.filter(x => x.isActive).map(x => ({ value: x.id, label: x.name })),
    category: categories.filter(x => x.isActive).map(x => ({ value: x.id, label: x.name })),
    days: WEEKDAYS.map(d => ({ value: String(d), label: t(WEEKDAY_SHORT[d]) })),
  }
  const labels: Record<Key, string> = {
    agent: t('dist.sd.f.agent'), territory: t('dist.sd.f.territory'), category: t('dist.sd.pick.category'), days: t('dist.sd.pick.days'),
  }

  const rows = useMemo(() => {
    const q = search.trim().toLowerCase()
    return customers.filter(c => {

      if (f.agent.length && !f.agent.includes(c.agentId ?? '')) return false
      if (f.territory.length && !f.territory.includes(c.territoryId ?? '')) return false
      if (f.category.length && !f.category.includes(c.categoryId ?? '')) return false
      if (f.days.length && !f.days.some(d => c.visitDays.includes(Number(d)))) return false
      return !q || `${c.name} ${c.phone} ${c.address} ${c.legalName} ${c.landmark}`.toLowerCase().includes(q)
    })
  }, [customers, f, search])

  const pageKey = `${JSON.stringify(f)}|${search}|${pageSize}`
  const totalPages = Math.max(1, Math.ceil(rows.length / pageSize))
  const page = Math.min(pageState.key === pageKey ? pageState.page : 1, totalPages)
  const setPage = (p: number) => setPageState({ key: pageKey, page: p })
  const paged = rows.slice((page - 1) * pageSize, page * pageSize)

  function choose(c: DistClient) {
    const agent = c.agentId
    router.push(`/distributsiya/buyurtmalar/yangi?client=${c.id}${agent ? `&agent=${agent}` : ''}${orderType === 'shelf_return' ? '&type=shelf_return' : ''}`)
  }

  const border = 'border-gray-200 dark:border-gray-800'
  const th = cn('border-b border-l px-4 py-2 text-left align-middle font-bold', border)
  const td = cn('border-b border-l px-4 py-2 align-middle', border)

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-3 border-b border-gray-200 dark:border-gray-800 pb-3">
        <Link href="/distributsiya/buyurtmalar" aria-label={t('common.back')} className="flex h-9 w-9 items-center justify-center rounded border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-900 text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800">
          <ArrowLeft className="h-4 w-4" />
        </Link>
        <h1 className="text-xl font-bold text-gray-900 dark:text-gray-100">{t('dist.sd.pick.title')}</h1>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {(Object.keys(labels) as Key[]).map(k => (
          <MultiFilter key={k} label={labels[k]} options={options[k]} value={f[k]} onChange={v => setF(prev => ({ ...prev, [k]: v }))}
            searchText={t('dist.sd.f.search')} noDataText={t('dist.sd.f.noData')} />
        ))}
      </div>

      <div className="flex flex-wrap items-center justify-end gap-2">
        <div className="relative w-full max-w-[300px]">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-500" />
          <input value={search} onChange={e => setSearch(e.target.value)} placeholder={t('dist.sd.f.search')}
            className="h-9 w-full rounded border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-900 pl-9 pr-3 text-sm text-gray-900 dark:text-gray-100 outline-none placeholder:text-gray-400 focus:border-primary" />
        </div>
        <PlainMenu align="end" triggerClassName={outlineBtnCls}
          trigger={<>{t('dist.sd.page.showBy').replace('{n}', String(pageSize))}<ChevronDown className="h-4 w-4" /></>}
          items={PAGE_SIZES.map(n => ({ key: String(n), label: String(n), className: n === pageSize ? 'font-semibold text-primary' : '', onClick: () => setPageSize(n) }))} />
      </div>

      <div className={cn('show-scrollbar overflow-x-auto border bg-white dark:bg-gray-900', border)}>
        <table className="w-full border-collapse text-sm text-gray-800 dark:text-gray-200">
          <thead>
            <tr className="h-[52px] bg-gray-50 dark:bg-gray-800/60 text-gray-900 dark:text-gray-100">
              <th className={cn(th, 'border-l-0')}>{t('dist.sd.pick.client')}</th>
              <th className={th}>{t('dist.sd.pick.phone')}</th>
              <th className={th}>{t('dist.sd.pick.agents')}</th>
              <th className={th}>{t('dist.sd.pick.days')}</th>
              <th className={th}>{t('dist.sd.pick.territory')}</th>
              <th className={th}>{t('dist.sd.pick.address')}</th>
              <th className={th}>{t('dist.sd.pick.landmark')}</th>
              <th className={cn(th, 'text-right')}>{t('dist.sd.pick.balance')}</th>
              <th className={th} />
            </tr>
          </thead>
          <tbody>
            {!loading && paged.map(c => {
        
              const b = balanceOf(c)
              return (
                <tr key={c.id} className="hover:bg-[#F2F2F2] dark:hover:bg-gray-800">
                  <td className={cn(td, 'border-l-0')}>
                    <Link href={clientHref(c.id)} target="_blank" className={cn(tableLinkCls, 'inline-flex max-w-[240px] items-start gap-1.5 break-words')}>
                      <Store className="mt-0.5 h-4 w-4 shrink-0 text-gray-700 dark:text-gray-300" />{c.name}
                    </Link>
                  </td>
                  <td className={cn(td, 'whitespace-nowrap')}>{c.phone ? <a href={`tel:${c.phone}`} className={tableLinkCls}>{c.phone}</a> : ''}</td>
                  <td className={td}>{nameOf.get(c.agentId ?? '') ?? ''}</td>
                  <td className={td}>{daysOf(c)}</td>
                  <td className={td}>{terOf.get(c.territoryId ?? '') ?? ''}</td>
                  <td className={td}><span className="inline-block max-w-[260px] break-words">{c.address}</span></td>
                  <td className={td}>{c.landmark}</td>
                  <td className={cn(td, 'whitespace-nowrap text-right tabular-nums', b < 0 && 'text-red-600 dark:text-red-400')}>{formatPrice(b)}</td>
                  <td className={cn(td, 'text-center')}>
                    <button type="button" onClick={() => choose(c)} className={brandBtnCls}>{t('dist.sd.pick.choose')}</button>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
        {loading && <div className="flex h-40 items-center justify-center"><Loader2 className="h-6 w-6 animate-spin text-primary" /></div>}
        {!loading && rows.length === 0 && (
          <div className="flex h-40 items-center justify-center gap-2 text-gray-500 dark:text-gray-400"><FileWarning className="h-5 w-5" />{t('dist.sd.pick.empty')}</div>
        )}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-xs text-gray-600 dark:text-gray-400">
          {t('dist.sd.page.showing').replace('{from}', String(rows.length === 0 ? 0 : (page - 1) * pageSize + 1)).replace('{to}', String(Math.min(page * pageSize, rows.length))).replace('{total}', String(rows.length))}
        </p>
        {totalPages > 1 && (
          <div className="flex items-center gap-1">
            <button type="button" disabled={page === 1} onClick={() => setPage(page - 1)} aria-label="prev" className="flex h-8 w-8 items-center justify-center rounded-full text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-800 disabled:opacity-30"><ChevronLeft className="h-4 w-4" /></button>
            <span className="px-2 text-sm tabular-nums text-gray-700 dark:text-gray-300">{page} / {totalPages}</span>
            <button type="button" disabled={page === totalPages} onClick={() => setPage(page + 1)} aria-label="next" className="flex h-8 w-8 items-center justify-center rounded-full text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-800 disabled:opacity-30"><ChevronRight className="h-4 w-4" /></button>
          </div>
        )}
      </div>
    </div>
  )
}
