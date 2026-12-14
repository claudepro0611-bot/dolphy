'use client'

// SD "Выберите товары из списка": product groups on the left, a searchable
// list with price, free stock of the order's warehouse and a quantity per row
// on the right (blocks helper for packed products), "Добавить продукты (N)".

import { useEffect, useMemo, useState } from 'react'
import { Folder, FolderOpen, LayoutGrid, Package, Search, Settings2, X } from 'lucide-react'
import { cn } from '@/lib/utils'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { useCurrency } from '@/lib/currency/CurrencyContext'
import { formatQty } from '@/lib/qty'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { NumField } from '@/components/distribution/kit'
import { brandBtnCls, useStored } from './parts'
import { useOrdersDict, useUnitLabel } from './strings'

export interface PickProduct {
  id: string; label: string; groupId: string; group: string; code: string; barcode: string
  unit: string; packQty: number; available: number; price: number | null
}

export function AddProductsDialog({ open, products, taken, checkStock, onClose, onAdd }: {
  open: boolean
  products: PickProduct[]
  /** Products already in the order (shown, not selectable). */
  taken: Set<string>
  /** Sale orders cannot take more than the free stock. */
  checkStock: boolean
  onClose: () => void
  onAdd: (lines: { id: string; qty: number }[]) => void
}) {
  const { t } = useLanguage()
  const d = useOrdersDict()
  const unitLabel = useUnitLabel()
  const { formatPrice } = useCurrency()
  const [group, setGroup] = useState('__all')
  const [groupSearch, setGroupSearch] = useState('')
  const [search, setSearch] = useState('')
  const [qty, setQty] = useState<Map<string, number>>(new Map())
  const [hideStockout, setHideStockout] = useStored('dolphy-dist-add-hide-stockout', false)
  const [sort, setSort] = useState<{ key: 'label' | 'code' | 'price' | 'available'; dir: 1 | -1 }>({ key: 'label', dir: 1 })

  useEffect(() => { if (open) { setQty(new Map()); setSearch(''); setGroupSearch(''); setGroup('__all') } }, [open])

  const groups = useMemo(() => {
    const q = groupSearch.trim().toLowerCase()
    const m = new Map<string, string>()
    for (const p of products) m.set(p.groupId, p.group)
    return [...m.entries()].sort((a, b) => a[1].localeCompare(b[1])).filter(([, n]) => !q || n.toLowerCase().includes(q))
  }, [products, groupSearch])

  const rows = useMemo(() => {
    const q = search.trim().toLowerCase()
    const list = products.filter(p => (group === '__all' || p.groupId === group)
      && (!hideStockout || p.available > 0)
      && (!q || `${p.label} ${p.code} ${p.barcode}`.toLowerCase().includes(q)))
    return [...list].sort((a, b) => {
      const va = a[sort.key] ?? -1, vb = b[sort.key] ?? -1
      return (typeof va === 'number' && typeof vb === 'number' ? va - vb : String(va).localeCompare(String(vb), undefined, { numeric: true })) * sort.dir
    })
  }, [products, group, hideStockout, search, sort])

  const setOne = (id: string, v: number | null) => setQty(prev => {
    const n = new Map(prev)
    if (v === null || v <= 0) n.delete(id); else n.set(id, Math.round(v * 1000) / 1000)
    return n
  })
  const picked = [...qty.entries()].filter(([id, q]) => q > 0 && !taken.has(id))
  const over = (p: PickProduct) => checkStock && (qty.get(p.id) ?? 0) > p.available
  const anyOver = products.some(over)
  const sortBy = (key: typeof sort.key) => setSort(prev => ({ key, dir: prev.key === key && prev.dir === 1 ? -1 : 1 }))
  const arrow = (key: typeof sort.key) => (sort.key === key ? (sort.dir === 1 ? '↑' : '↓') : '↕')

  const groupBtn = (active: boolean) => cn('flex w-full items-center gap-2 rounded px-3 py-2 text-left text-sm transition-colors',
    active ? 'bg-primary/10 font-bold text-primary' : 'bg-gray-100 dark:bg-gray-800 text-gray-900 dark:text-gray-100 hover:bg-gray-200 dark:hover:bg-gray-700')
  const th = 'sticky top-0 z-10 cursor-pointer select-none border-b border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 py-2 text-left font-bold whitespace-nowrap'
  const td = 'border-b border-gray-100 dark:border-gray-800 px-3 py-2'

  return (
    <Dialog open={open} onOpenChange={o => { if (!o) onClose() }}>
      <DialogContent showCloseButton={false} className="flex h-[85vh] flex-col gap-0 overflow-hidden rounded p-0 sm:max-w-[1100px]">
        <DialogHeader className="flex-row items-center justify-between px-4 py-3">
          <DialogTitle className="text-lg font-medium text-gray-900 dark:text-gray-100">{t('dist.sd.add.title')}</DialogTitle>
          <button type="button" onClick={onClose} aria-label={t('dist.sd.dlg.close')} className="flex h-8 w-8 items-center justify-center rounded-full text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-800"><X className="h-5 w-5" /></button>
        </DialogHeader>
        <div className="flex min-h-0 flex-1 border-y border-gray-200 dark:border-gray-700">
          {/* Groups */}
          <div className="flex w-1/4 min-w-[200px] flex-col border-r border-gray-200 dark:border-gray-700">
            <div className="border-b border-gray-200 dark:border-gray-700 p-3">
              <div className="relative">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-400" />
                <input value={groupSearch} onChange={e => setGroupSearch(e.target.value)} placeholder={t('dist.sd.add.searchCategory')}
                  className="h-9 w-full rounded border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-900 pl-8 pr-2 text-sm outline-none focus:border-primary" />
              </div>
            </div>
            <div className="min-h-0 flex-1 space-y-1.5 overflow-y-auto p-3">
              <button type="button" onClick={() => setGroup('__all')} className={groupBtn(group === '__all')}>
                <LayoutGrid className="h-4 w-4 shrink-0 text-amber-600" />{t('dist.sd.add.all')}
              </button>
              {groups.map(([id, name]) => (
                <button key={id} type="button" onClick={() => setGroup(id)} title={name} className={groupBtn(group === id)}>
                  {group === id ? <FolderOpen className="h-4 w-4 shrink-0 text-amber-600" /> : <Folder className="h-4 w-4 shrink-0 text-amber-600" />}
                  <span className="truncate">{name}</span>
                </button>
              ))}
            </div>
          </div>
          {/* Products */}
          <div className="flex min-w-0 flex-1 flex-col">
            <div className="flex items-center gap-2 p-3">
              <div className="relative flex-1">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-400" />
                <input value={search} onChange={e => setSearch(e.target.value)} placeholder={t('dist.sd.add.searchProduct')} autoFocus
                  className="h-9 w-full rounded border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-900 pl-8 pr-2 text-sm outline-none focus:border-primary" />
              </div>
              <DropdownMenu>
                <DropdownMenuTrigger aria-label={t('dist.sd.form.settings')} className="flex h-9 w-9 items-center justify-center rounded border border-gray-300 dark:border-gray-700 text-gray-600 dark:text-gray-300 outline-none hover:bg-gray-50 dark:hover:bg-gray-800">
                  <Settings2 className="h-4 w-4" />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-auto rounded py-1">
                  <DropdownMenuItem closeOnClick={false} onClick={() => setHideStockout(!hideStockout)} className="gap-3 px-3 py-2 text-sm">
                    <span className={cn('relative h-5 w-9 rounded-full transition-colors', hideStockout ? 'bg-primary' : 'bg-gray-300 dark:bg-gray-600')}>
                      <span className={cn('absolute top-0.5 h-4 w-4 rounded-full bg-white shadow transition-[left]', hideStockout ? 'left-[18px]' : 'left-0.5')} />
                    </span>
                    {t('dist.sd.add.hideStockout')}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
            <div className="min-h-0 flex-1 overflow-auto">
              <table className="w-full border-separate border-spacing-0 text-sm text-gray-800 dark:text-gray-200">
                <thead>
                  <tr>
                    <th className={th} onClick={() => sortBy('label')}>{t('dist.sd.form.product')} <span className="text-gray-400">{arrow('label')}</span></th>
                    <th className={th} onClick={() => sortBy('code')}>{t('dist.sd.add.code')} <span className="text-gray-400">{arrow('code')}</span></th>
                    <th className={cn(th, 'text-right')} onClick={() => sortBy('price')}>{t('dist.sd.form.price')} <span className="text-gray-400">{arrow('price')}</span></th>
                    <th className={cn(th, 'text-right')} onClick={() => sortBy('available')}>{t('dist.sd.add.stock')} <span className="text-gray-400">{arrow('available')}</span></th>
                    <th className={cn(th, 'w-28 cursor-default')}>{d.blocks}</th>
                    <th className={cn(th, 'w-32 cursor-default')}>{t('dist.sd.form.qty')}</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map(p => {
                    const isTaken = taken.has(p.id)
                    const q = qty.get(p.id) ?? null
                    const bad = over(p)
                    return (
                      <tr key={p.id} className={cn(isTaken ? 'opacity-50' : q ? 'bg-primary/10' : 'hover:bg-gray-50 dark:hover:bg-gray-800')}>
                        <td className={td}>
                          <span className="block">{p.label}</span>
                          {p.barcode && <span className="block text-xs text-gray-500 dark:text-gray-400">{p.barcode}</span>}
                        </td>
                        <td className={cn(td, 'text-gray-600 dark:text-gray-400')}>{p.code}</td>
                        <td className={cn(td, 'whitespace-nowrap text-right tabular-nums', p.price === null && 'text-red-600 dark:text-red-400')}>
                          {p.price === null ? t('dist.sd.form.noPrice') : formatPrice(p.price)}
                        </td>
                        <td className={cn(td, 'whitespace-nowrap text-right tabular-nums', p.available <= 0 && 'text-red-600 dark:text-red-400')}>
                          {formatQty(p.available)} <span className="text-xs text-gray-500 dark:text-gray-400">{unitLabel(p.unit)}</span>
                        </td>
                        <td className={td}>
                          {p.packQty > 1 && (
                            <div title={d.blockHint.replace('{n}', `${formatQty(p.packQty)} ${unitLabel(p.unit)}`)}>
                              <NumField value={q === null ? null : Math.round((q / p.packQty) * 1000) / 1000} disabled={isTaken} placeholder="0"
                                onChange={v => setOne(p.id, v === null ? null : v * p.packQty)} className="h-8 w-24 text-right" />
                            </div>
                          )}
                        </td>
                        <td className={td}>
                          <NumField value={q} disabled={isTaken} placeholder="0" onChange={v => setOne(p.id, v)}
                            className={cn('h-8 w-28 text-right', bad && 'border-red-500 text-red-600 dark:border-red-500 dark:text-red-400')} />
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
              {rows.length === 0 && (
                <div className="flex flex-col items-center justify-center gap-1 p-8 text-center text-gray-500 dark:text-gray-400">
                  <Package className="mb-1 h-10 w-10" />
                  <p>{t('dist.sd.add.notFound')}</p>
                  <p className="text-xs">{t('dist.sd.add.notFoundHint')}</p>
                </div>
              )}
            </div>
          </div>
        </div>
        <div className="flex items-center justify-end gap-2 px-4 py-3">
          {anyOver && <span className="mr-auto text-sm text-red-600 dark:text-red-400">{t('dist.sd.form.overStock')}</span>}
          <button type="button" onClick={onClose} className="h-9 rounded border border-gray-300 dark:border-gray-700 px-3 text-sm font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800">{t('common.cancel')}</button>
          <button type="button" disabled={picked.length === 0 || anyOver} onClick={() => { onAdd(picked.map(([id, q]) => ({ id, qty: q }))); onClose() }} className={brandBtnCls}>
            {t('dist.sd.add.add')}{picked.length > 0 && <b>({picked.length})</b>}
          </button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
