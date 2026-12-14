'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import { Download, FolderTree, Package, Plus, Upload } from 'lucide-react'
import { createClient } from '@/lib/supabase/client'
import { toast } from '@/lib/toast'
import { useDict, useDistError } from '@/lib/dist/i18n'
import { fetchGroups, fetchPriceTypes, fetchProducts, fmtMoney, fmtNum, fmtQty, type DistGroup, type DistPriceType, type DistProduct } from '@/lib/distribution'
import { DataTable, FilterSearchInput, RowActionButton, filterControlCls, type DataTableColumn, type DataTableFilter } from '@/components/ui/data-table'
import { Page, PageHeader, Pill, btnOutline, btnPrimary, exportXlsx, nameMap, useDistRole } from '@/components/distribution/kit'
import { ProductForm } from '@/components/distribution/catalog/ProductForm'
import { GroupsModal } from '@/components/distribution/catalog/GroupsModal'
import { ImportModal } from '@/components/distribution/catalog/ImportModal'
import { loadPrices, loadStock } from '@/components/distribution/catalog/data'
import { productMatches, sumBy, useCatalogLabels } from '@/components/distribution/catalog/shared'

const D = {
  uz: {
    title: 'Mahsulotlar', subtitle: 'Distributsiya katalogi: guruhlar, birliklar, narxlar va qoldiq',
    add: "Mahsulot qo'shish", groups: 'Guruhlar', import: 'Import', export: 'Excel',
    code: 'Kodi', name: 'Nomi', group: 'Guruh', unit: 'Birlik', pack: 'Blokda', weight: "Og'irlik, kg", stock: 'Qoldiq', status: 'Holati',
    barcode: 'Shtrix-kod', active: 'Faol', inactive: 'Nofaol', all: 'Hammasi', noGroup: 'Guruhsiz', search: 'Qidirish', searchPh: 'Nomi, kodi yoki shtrix-kodi',
    empty: "Mahsulotlar yo'q", edit: 'Tahrirlash', loadErr: "Ma'lumotlarni yuklab bo'lmadi", minStock: 'Min. qoldiq',
  },
  ru: {
    title: 'Товары', subtitle: 'Каталог дистрибуции: группы, единицы, цены и остатки',
    add: 'Добавить товар', groups: 'Группы', import: 'Импорт', export: 'Excel',
    code: 'Код', name: 'Название', group: 'Группа', unit: 'Ед.', pack: 'В блоке', weight: 'Вес, кг', stock: 'Остаток', status: 'Статус',
    barcode: 'Штрихкод', active: 'Активен', inactive: 'Неактивен', all: 'Все', noGroup: 'Без группы', search: 'Поиск', searchPh: 'Название, код или штрихкод',
    empty: 'Товаров нет', edit: 'Редактировать', loadErr: 'Не удалось загрузить данные', minStock: 'Мин. остаток',
  },
  en: {
    title: 'Products', subtitle: 'Distribution catalog: groups, units, prices and stock',
    add: 'Add product', groups: 'Groups', import: 'Import', export: 'Excel',
    code: 'Code', name: 'Name', group: 'Group', unit: 'Unit', pack: 'Per pack', weight: 'Weight, kg', stock: 'Stock', status: 'Status',
    barcode: 'Barcode', active: 'Active', inactive: 'Inactive', all: 'All', noGroup: 'No group', search: 'Search', searchPh: 'Name, code or barcode',
    empty: 'No products', edit: 'Edit', loadErr: 'Could not load data', minStock: 'Min. stock',
  },
} as const

export default function ProductsPage() {
  const d = useDict(D)
  const { unit } = useCatalogLabels()
  const errText = useDistError()
  const { isAdmin } = useDistRole()
  const [loading, setLoading] = useState(true)
  const [products, setProducts] = useState<DistProduct[]>([])
  const [groups, setGroups] = useState<DistGroup[]>([])
  const [types, setTypes] = useState<DistPriceType[]>([])
  const [prices, setPrices] = useState<Map<string, Map<string, number>>>(new Map())
  const [stock, setStock] = useState<Map<string, number>>(new Map())
  const [search, setSearch] = useState('')
  const [groupFilter, setGroupFilter] = useState('')
  const [activeFilter, setActiveFilter] = useState<'active' | 'inactive' | 'all'>('active')
  const [editing, setEditing] = useState<{ product: DistProduct | null; key: number } | null>(null)
  const [groupsOpen, setGroupsOpen] = useState(false)
  const [importOpen, setImportOpen] = useState(false)

  const load = useCallback(async () => {
    const s = createClient()
    try {
      const [p, g, t, pr, st] = await Promise.all([fetchProducts(s), fetchGroups(s), fetchPriceTypes(s), loadPrices(s), loadStock(s)])
      const byProduct = new Map<string, number>()
      for (const r of st) byProduct.set(r.productId, (byProduct.get(r.productId) ?? 0) + r.qty)
      setProducts(p); setGroups(g); setTypes(t); setPrices(pr); setStock(byProduct)
    } catch (e) {
      toast.error(`${d.loadErr}: ${errText(e as { message?: string })}`)
    } finally {
      setLoading(false)
    }
  }, [d.loadErr, errText])
  useEffect(() => { void load() }, [load])

  const groupName = useMemo(() => nameMap(groups), [groups])
  const saleTypes = useMemo(() => types.filter(t => t.kind === 'sale' && t.isActive).sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || a.name.localeCompare(b.name)), [types])
  const groupCounts = useMemo(() => {
    const m = new Map<string, number>()
    for (const p of products) if (p.groupId) m.set(p.groupId, (m.get(p.groupId) ?? 0) + 1)
    return m
  }, [products])

  const rows = useMemo(() => products.filter(p =>
    productMatches(p, search)
    && (!groupFilter || (groupFilter === '__none' ? !p.groupId : p.groupId === groupFilter))
    && (activeFilter === 'all' || (activeFilter === 'active' ? p.isActive : !p.isActive)),
  ), [products, search, groupFilter, activeFilter])

  const columns: DataTableColumn<DistProduct>[] = [
    { id: 'code', label: d.code, render: p => p.code || '—', sortValue: p => p.code },
    { id: 'name', label: d.name, render: p => <span className="font-medium text-gray-900 dark:text-gray-100">{p.name}</span>, sortValue: p => p.name, maxWidth: 360, title: p => p.name },
    { id: 'barcode', label: d.barcode, render: p => p.barcode || '—', sortValue: p => p.barcode, defaultVisible: false },
    { id: 'group', label: d.group, render: p => (p.groupId ? groupName.get(p.groupId) : null) ?? '—', sortValue: p => (p.groupId ? groupName.get(p.groupId) : '') ?? '' },
    { id: 'unit', label: d.unit, render: p => unit(p.unit), sortValue: p => p.unit },
    { id: 'pack', label: d.pack, align: 'right', render: p => fmtQty(p.packQty), sortValue: p => p.packQty },
    { id: 'weight', label: d.weight, align: 'right', render: p => fmtQty(p.weightKg), sortValue: p => p.weightKg },
    { id: 'minStock', label: d.minStock, align: 'right', render: p => fmtQty(p.minStock), sortValue: p => p.minStock, defaultVisible: false },
    ...saleTypes.map<DataTableColumn<DistProduct>>(t => ({
      id: `price_${t.id}`, label: t.name, align: 'right',
      render: p => { const v = prices.get(t.id)?.get(p.id); return v === undefined ? <span className="text-gray-300 dark:text-gray-600">—</span> : fmtMoney(v) },
      sortValue: p => prices.get(t.id)?.get(p.id) ?? null,
    })),
    {
      id: 'stock', label: d.stock, align: 'right',
      render: p => {
        const q = stock.get(p.id) ?? 0
        const low = p.minStock > 0 && q < p.minStock
        return <span className={low ? 'font-medium text-amber-600 dark:text-amber-400' : q <= 0 ? 'text-gray-400' : ''}>{fmtQty(q)}</span>
      },
      sortValue: p => stock.get(p.id) ?? 0,
      sum: rs => fmtQty(sumBy(rs, p => stock.get(p.id) ?? 0)),
    },
    { id: 'status', label: d.status, render: p => <Pill tone={p.isActive ? 'green' : 'gray'}>{p.isActive ? d.active : d.inactive}</Pill>, sortValue: p => Number(p.isActive) },
  ]

  const filters: DataTableFilter[] = [
    { id: 'search', label: d.search, wide: true, render: () => <FilterSearchInput value={search} onChange={setSearch} placeholder={d.searchPh} /> },
    {
      id: 'group', label: d.group, render: () => (
        <select value={groupFilter} onChange={e => setGroupFilter(e.target.value)} className={filterControlCls}>
          <option value="">{d.all}</option>
          <option value="__none">{d.noGroup}</option>
          {groups.map(g => <option key={g.id} value={g.id}>{g.name}</option>)}
        </select>
      ),
    },
    {
      id: 'active', label: d.status, render: () => (
        <select value={activeFilter} onChange={e => setActiveFilter(e.target.value as typeof activeFilter)} className={filterControlCls}>
          <option value="active">{d.active}</option><option value="inactive">{d.inactive}</option><option value="all">{d.all}</option>
        </select>
      ),
    },
  ]

  function doExport() {
    exportXlsx('mahsulotlar', [{
      name: d.title, rows: rows.map(p => {
        const r: Record<string, string | number | null> = {
          [d.code]: p.code, [d.name]: p.name, [d.barcode]: p.barcode, [d.group]: (p.groupId ? groupName.get(p.groupId) : '') ?? '',
          [d.unit]: unit(p.unit), [d.pack]: p.packQty, [d.weight]: p.weightKg, [d.minStock]: p.minStock,
        }
        for (const t of types.filter(x => x.isActive)) r[t.name] = prices.get(t.id)?.get(p.id) ?? null
        r[d.stock] = stock.get(p.id) ?? 0
        r[d.status] = p.isActive ? d.active : d.inactive
        return r
      }),
    }])
  }

  return (
    <Page>
      <PageHeader title={d.title} subtitle={d.subtitle} icon={Package} />
      <DataTable
        tableId="dist-products" rows={rows} columns={columns} getRowId={p => p.id} loading={loading}
        emptyIcon={Package} emptyText={d.empty} totals
        resetKey={`${search}|${groupFilter}|${activeFilter}`}
        onRowClick={isAdmin ? p => setEditing({ product: p, key: Date.now() }) : undefined}
        actions={isAdmin ? p => <RowActionButton kind="edit" label={d.edit} onClick={() => setEditing({ product: p, key: Date.now() })} /> : undefined}
        toolbarLeft={<>
          {isAdmin && <button type="button" className={btnPrimary} onClick={() => setEditing({ product: null, key: Date.now() })}><Plus className="h-4 w-4" />{d.add}</button>}
          {isAdmin && <button type="button" className={btnOutline} onClick={() => setGroupsOpen(true)}><FolderTree className="h-4 w-4" />{d.groups}</button>}
          {isAdmin && <button type="button" className={btnOutline} onClick={() => setImportOpen(true)}><Upload className="h-4 w-4" />{d.import}</button>}
          <button type="button" className={btnOutline} onClick={doExport} disabled={!rows.length}><Download className="h-4 w-4" />{d.export}</button>
          <span className="text-sm text-gray-500 dark:text-gray-400 tabular-nums">{fmtNum(rows.length)}</span>
        </>}
        filters={filters}
        onResetFilters={() => { setSearch(''); setGroupFilter(''); setActiveFilter('active') }}
        filtersActive={!!search || !!groupFilter || activeFilter !== 'active'}
      />
      {editing && (
        <ProductForm key={editing.key} open product={editing.product} groups={groups} priceTypes={types} prices={prices}
          onClose={() => setEditing(null)} onSaved={() => { setEditing(null); void load() }} />
      )}
      <GroupsModal open={groupsOpen} groups={groups} counts={groupCounts} onClose={() => setGroupsOpen(false)} onChanged={() => { void load() }} />
      <ImportModal open={importOpen} onClose={() => setImportOpen(false)} onDone={() => { void load() }} />
    </Page>
  )
}
