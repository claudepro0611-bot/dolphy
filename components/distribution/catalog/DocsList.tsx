'use client'

// Stock document list (dist_stock_docs) for one or several kinds. The Sklad
// pages (Kirim, Ko'chirish, Hisobdan chiqarish, Inventarizatsiya, Yetkazuvchiga
// qaytarish) are thin wrappers around it, like the retail section.

import { Suspense, useCallback, useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { ArrowRight, Download, FileText, Plus } from 'lucide-react'
import { createClient } from '@/lib/supabase/client'
import { toast } from '@/lib/toast'
import { useDict, useDistError } from '@/lib/dist/i18n'
import { fetchStaff, fetchSuppliers, fetchWarehouses, fmtMoney, fmtNum, tashkentToday, type DistStaff, type DistSupplier, type DistWarehouse } from '@/lib/distribution'
import { DataTable, FilterSearchInput, filterControlCls, type DataTableColumn, type DataTableFilter } from '@/components/ui/data-table'
import { DateRange, Page, PageHeader, Pill, Tabs, btnOutline, btnPrimary, exportXlsx, nameMap, staffName, useDistRole } from '@/components/distribution/kit'
import { loadDocs, type StockDoc } from '@/components/distribution/catalog/data'
import { sumBy, useCatalogLabels, type DocKind } from '@/components/distribution/catalog/shared'

const D = {
  uz: {
    title: 'Ombor hujjatlari', subtitle: "Kirim, qaytarish, ko'chirish, hisobdan chiqarish, inventarizatsiya", all: 'Hammasi',
    add: 'Yangi', number: '№', date: 'Sana', kind: 'Turi', warehouse: 'Ombor', supplier: 'Yetkazuvchi', total: 'Summa', status: 'Holati',
    note: 'Izoh', createdBy: 'Kiritdi', posted: "O'tkazilgan", cancelled: 'Bekor qilingan', empty: "Hujjatlar yo'q", export: 'Excel',
    search: 'Qidirish', searchPh: '№ yoki izoh', allWh: 'Barcha omborlar', allSup: 'Barcha yetkazuvchilar', allStatus: 'Barcha holatlar', period: 'Davr',
  },
  ru: {
    title: 'Складские документы', subtitle: 'Приход, возврат, перемещение, списание, инвентаризация', all: 'Все',
    add: 'Создать', number: '№', date: 'Дата', kind: 'Вид', warehouse: 'Склад', supplier: 'Поставщик', total: 'Сумма', status: 'Статус',
    note: 'Комментарий', createdBy: 'Создал', posted: 'Проведён', cancelled: 'Отменён', empty: 'Документов нет', export: 'Excel',
    search: 'Поиск', searchPh: '№ или комментарий', allWh: 'Все склады', allSup: 'Все поставщики', allStatus: 'Все статусы', period: 'Период',
  },
  en: {
    title: 'Stock documents', subtitle: 'Receipts, returns, transfers, write-offs, stock counts', all: 'All',
    add: 'New', number: 'No.', date: 'Date', kind: 'Kind', warehouse: 'Warehouse', supplier: 'Supplier', total: 'Amount', status: 'Status',
    note: 'Note', createdBy: 'Created by', posted: 'Posted', cancelled: 'Cancelled', empty: 'No documents', export: 'Excel',
    search: 'Search', searchPh: 'No. or note', allWh: 'All warehouses', allSup: 'All suppliers', allStatus: 'All statuses', period: 'Period',
  },
} as const

type TabKey = DocKind | 'all'

/** The Sklad page that lists documents of a kind. */
export const DOC_LIST_PATH: Record<DocKind, string> = {
  receipt: '/distributsiya/kirim',
  supplier_return: '/distributsiya/yetkazuvchi-qaytarish',
  transfer: '/distributsiya/kochirish',
  writeoff: '/distributsiya/hisobdan-chiqarish',
  count: '/distributsiya/inventarizatsiya',
  opening: '/distributsiya/inventarizatsiya',
}

function DocsInner({ kinds, title, subtitle }: { kinds: DocKind[]; title: string; subtitle?: string }) {
  const d = useDict(D)
  const { docKind } = useCatalogLabels()
  const errText = useDistError()
  const { isAdmin } = useDistRole()
  const router = useRouter()
  const [tab, setTab] = useState<TabKey>(kinds[0])
  const [from, setFrom] = useState(() => tashkentToday().slice(0, 8) + '01')
  const [to, setTo] = useState(() => tashkentToday())
  const [docs, setDocs] = useState<StockDoc[]>([])
  const [loading, setLoading] = useState(true)
  const [warehouses, setWarehouses] = useState<DistWarehouse[]>([])
  const [suppliers, setSuppliers] = useState<DistSupplier[]>([])
  const [staff, setStaff] = useState<DistStaff[]>([])
  const [search, setSearch] = useState('')
  const [whFilter, setWhFilter] = useState('')
  const [supFilter, setSupFilter] = useState('')
  const [statusFilter, setStatusFilter] = useState<'' | 'posted' | 'cancelled'>('')

  useEffect(() => {
    const s = createClient()
    Promise.all([fetchWarehouses(s), fetchSuppliers(s), fetchStaff(s)])
      .then(([w, sp, st]) => { setWarehouses(w); setSuppliers(sp); setStaff(st) })
      .catch(e => toast.error(errText(e as { message?: string })))
  }, [errText])

  const load = useCallback(async () => {
    setLoading(true)
    try {
      setDocs(await loadDocs(createClient(), { kind: tab === 'all' ? undefined : tab, from, to }))
    } catch (e) {
      toast.error(errText(e as { message?: string }))
    } finally {
      setLoading(false)
    }
  }, [tab, from, to, errText])
  useEffect(() => { void load() }, [load])

  const whName = useMemo(() => nameMap(warehouses), [warehouses])
  const supName = useMemo(() => nameMap(suppliers), [suppliers])

  const rows = useMemo(() => {
    const q = search.trim().toLowerCase()
    return docs.filter(x => (!q || String(x.number) === q.replace('№', '').trim() || x.note.toLowerCase().includes(q))
      && (!whFilter || x.warehouseId === whFilter || x.toWarehouseId === whFilter)
      && (!supFilter || x.supplierId === supFilter)
      && (!statusFilter || x.status === statusFilter))
  }, [docs, search, whFilter, supFilter, statusFilter])

  const whLabel = (x: StockDoc) => x.kind === 'transfer'
    ? <span className="inline-flex items-center gap-1">{whName.get(x.warehouseId) ?? '—'}<ArrowRight className="h-3 w-3 text-gray-400" />{x.toWarehouseId ? whName.get(x.toWarehouseId) ?? '—' : '—'}</span>
    : whName.get(x.warehouseId) ?? '—'

  const columns: DataTableColumn<StockDoc>[] = [
    { id: 'number', label: d.number, render: x => <span className="font-medium text-gray-900 dark:text-gray-100">{x.number}</span>, sortValue: x => x.number },
    { id: 'date', label: d.date, render: x => <span className="whitespace-nowrap tabular-nums">{x.docDate.split("-").reverse().join(".")}</span>, sortValue: x => x.docDate },
    ...(kinds.length > 1 ? [{ id: 'kind', label: d.kind, render: (x: StockDoc) => docKind(x.kind), sortValue: (x: StockDoc) => x.kind }] : []),
    { id: 'warehouse', label: d.warehouse, render: whLabel, sortValue: x => whName.get(x.warehouseId) ?? '' },
    ...(kinds.some(k => k === 'receipt' || k === 'supplier_return') ? [{ id: 'supplier', label: d.supplier, render: (x: StockDoc) => (x.supplierId ? supName.get(x.supplierId) : null) ?? '—', sortValue: (x: StockDoc) => (x.supplierId ? supName.get(x.supplierId) : '') ?? '' }] : []),
    {
      id: 'total', label: d.total, align: 'right', sortValue: x => x.total,
      render: x => <span className={x.status === 'cancelled' ? 'text-gray-400 line-through' : 'tabular-nums'}>{fmtMoney(x.total)}</span>,
      sum: rs => fmtMoney(sumBy(rs.filter(x => x.status === 'posted'), x => x.total)),
    },
    { id: 'status', label: d.status, render: x => <Pill tone={x.status === 'posted' ? 'green' : 'red'}>{x.status === 'posted' ? d.posted : d.cancelled}</Pill>, sortValue: x => x.status },
    { id: 'note', label: d.note, render: x => x.note || '—', maxWidth: 260, title: x => x.note || undefined },
    { id: 'createdBy', label: d.createdBy, render: x => staffName(staff, x.createdBy), sortValue: x => staffName(staff, x.createdBy) },
  ]

  const filters: DataTableFilter[] = [
    { id: 'search', label: d.search, render: () => <FilterSearchInput value={search} onChange={setSearch} placeholder={d.searchPh} /> },
    {
      id: 'warehouse', label: d.warehouse, render: () => (
        <select value={whFilter} onChange={e => setWhFilter(e.target.value)} className={filterControlCls}>
          <option value="">{d.allWh}</option>{warehouses.map(w => <option key={w.id} value={w.id}>{w.name}</option>)}
        </select>
      ),
    },
    ...(kinds.some(k => k === 'receipt' || k === 'supplier_return') ? [{
      id: 'supplier', label: d.supplier, render: () => (
        <select value={supFilter} onChange={e => setSupFilter(e.target.value)} className={filterControlCls}>
          <option value="">{d.allSup}</option>{suppliers.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
        </select>
      ),
    }] : []),
    {
      id: 'status', label: d.status, render: () => (
        <select value={statusFilter} onChange={e => setStatusFilter(e.target.value as typeof statusFilter)} className={filterControlCls}>
          <option value="">{d.allStatus}</option><option value="posted">{d.posted}</option><option value="cancelled">{d.cancelled}</option>
        </select>
      ),
    },
  ]

  const canCreate = (k: DocKind) => isAdmin || (k !== 'count' && k !== 'opening')
  const newKind: DocKind = tab === 'all' ? 'receipt' : tab

  function doExport() {
    exportXlsx(`${title}_${from}_${to}`, [{
      name: title, rows: rows.map(x => ({
        [d.number]: x.number, [d.date]: x.docDate, [d.kind]: docKind(x.kind), [d.warehouse]: whName.get(x.warehouseId) ?? '',
        '→': x.toWarehouseId ? whName.get(x.toWarehouseId) ?? '' : '', [d.supplier]: (x.supplierId ? supName.get(x.supplierId) : '') ?? '',
        [d.total]: x.total, [d.status]: x.status === 'posted' ? d.posted : d.cancelled, [d.note]: x.note, [d.createdBy]: staffName(staff, x.createdBy),
      })),
    }])
  }

  return (
    <Page>
      <PageHeader title={title} subtitle={subtitle} icon={FileText}
        actions={canCreate(newKind) ? <Link href={`/distributsiya/hujjatlar/yangi?kind=${newKind}`} className={btnPrimary}><Plus className="h-4 w-4" />{d.add}{kinds.length > 1 ? `: ${docKind(newKind)}` : ''}</Link> : undefined} />
      {kinds.length > 1 && (
        <div className="mb-3 overflow-x-auto">
          <Tabs value={tab} onChange={k => setTab(k)} items={kinds.map(k => ({ key: k as TabKey, label: docKind(k) }))} />
        </div>
      )}
      <DataTable
        tableId={`dist-stock-docs-${kinds.join('-')}`} rows={rows} columns={columns} getRowId={x => x.id} loading={loading} totals
        emptyIcon={FileText} emptyText={d.empty} resetKey={`${tab}|${from}|${to}|${search}|${whFilter}|${supFilter}|${statusFilter}`}
        onRowClick={x => router.push(`/distributsiya/hujjatlar/${x.id}`)}
        rowClassName={x => x.status === 'cancelled' && 'opacity-60'}
        toolbarLeft={<>
          <DateRange from={from} to={to} onChange={(f, t) => { setFrom(f); setTo(t) }} />
          <button type="button" className={btnOutline} onClick={doExport} disabled={!rows.length}><Download className="h-4 w-4" />{d.export}</button>
          <span className="text-sm tabular-nums text-gray-500 dark:text-gray-400">{fmtNum(rows.length)}</span>
        </>}
        filters={filters}
        onResetFilters={() => { setSearch(''); setWhFilter(''); setSupFilter(''); setStatusFilter('') }}
        filtersActive={!!search || !!whFilter || !!supFilter || !!statusFilter}
      />
    </Page>
  )
}

export function DocsList(props: { kinds: DocKind[]; title: string; subtitle?: string }) {
  return <Suspense fallback={null}><DocsInner key={props.kinds.join(',')} {...props} /></Suspense>
}
