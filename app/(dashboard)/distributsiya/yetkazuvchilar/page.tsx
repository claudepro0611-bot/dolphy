'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import { useRouter } from 'next/navigation'
import { Banknote, Download, Plus, Truck } from 'lucide-react'
import { createClient } from '@/lib/supabase/client'
import { toast } from '@/lib/toast'
import { useDict, useDistError } from '@/lib/dist/i18n'
import { fetchCashboxes, fetchSuppliers, fmtMoney, fmtNum, type DistCashbox, type DistSupplier } from '@/lib/distribution'
import { DataTable, FilterSearchInput, RowActionButton, filterControlCls, type DataTableColumn, type DataTableFilter } from '@/components/ui/data-table'
import { Kpi, Page, PageHeader, Pill, btnOutline, btnPrimary, exportXlsx, useDistRole } from '@/components/distribution/kit'
import { SupplierForm, SupplierPaymentModal } from '@/components/distribution/catalog/SupplierModals'
import { loadSupplierBalances, type SupplierBalance } from '@/components/distribution/catalog/data'
import { sumBy } from '@/components/distribution/catalog/shared'

const D = {
  uz: {
    title: 'Yetkazuvchilar', subtitle: "Tovar yetkazib beruvchilar, kirimlar va hisob-kitob", add: "Yetkazuvchi qo'shish", export: 'Excel',
    name: 'Nomi', phone: 'Telefon', inn: 'INN', address: 'Manzil', received: 'Kirim', returned: 'Qaytarilgan', paid: "To'langan", balance: 'Qarzimiz',
    status: 'Holati', active: 'Faol', inactive: 'Nofaol', all: 'Hammasi', search: 'Qidirish', searchPh: 'Nomi, telefon yoki INN', empty: "Yetkazuvchilar yo'q",
    edit: 'Tahrirlash', pay: "To'lov", kpiDebt: 'Jami qarzimiz', kpiAdvance: "Yetkazuvchilardagi avans", kpiCount: 'Yetkazuvchilar', onlyDebt: 'Faqat qarzi borlar',
    debtFilter: 'Qarz',
  },
  ru: {
    title: 'Поставщики', subtitle: 'Поставщики товара, приходы и взаиморасчёты', add: 'Добавить поставщика', export: 'Excel',
    name: 'Название', phone: 'Телефон', inn: 'ИНН', address: 'Адрес', received: 'Приход', returned: 'Возвращено', paid: 'Оплачено', balance: 'Наш долг',
    status: 'Статус', active: 'Активен', inactive: 'Неактивен', all: 'Все', search: 'Поиск', searchPh: 'Название, телефон или ИНН', empty: 'Поставщиков нет',
    edit: 'Редактировать', pay: 'Оплата', kpiDebt: 'Общий долг', kpiAdvance: 'Авансы у поставщиков', kpiCount: 'Поставщики', onlyDebt: 'Только с долгом',
    debtFilter: 'Долг',
  },
  en: {
    title: 'Suppliers', subtitle: 'Goods suppliers, receipts and settlements', add: 'Add supplier', export: 'Excel',
    name: 'Name', phone: 'Phone', inn: 'Tax ID', address: 'Address', received: 'Received', returned: 'Returned', paid: 'Paid', balance: 'We owe',
    status: 'Status', active: 'Active', inactive: 'Inactive', all: 'All', search: 'Search', searchPh: 'Name, phone or tax ID', empty: 'No suppliers',
    edit: 'Edit', pay: 'Payment', kpiDebt: 'Total we owe', kpiAdvance: 'Advances to suppliers', kpiCount: 'Suppliers', onlyDebt: 'Only with debt',
    debtFilter: 'Debt',
  },
} as const

interface Row extends DistSupplier { b: SupplierBalance }
const ZERO = (id: string): SupplierBalance => ({ supplierId: id, received: 0, returned: 0, paid: 0, balance: 0 })

export default function SuppliersPage() {
  const d = useDict(D)
  const errText = useDistError()
  const { isAdmin } = useDistRole()
  const router = useRouter()
  const [loading, setLoading] = useState(true)
  const [rows, setRows] = useState<Row[]>([])
  const [cashboxes, setCashboxes] = useState<DistCashbox[]>([])
  const [search, setSearch] = useState('')
  const [activeFilter, setActiveFilter] = useState<'active' | 'inactive' | 'all'>('active')
  const [onlyDebt, setOnlyDebt] = useState(false)
  const [editing, setEditing] = useState<{ s: DistSupplier | null; key: number } | null>(null)
  const [paying, setPaying] = useState<{ row: Row; key: number } | null>(null)

  const load = useCallback(async () => {
    const s = createClient()
    try {
      const [sup, bal, boxes] = await Promise.all([fetchSuppliers(s), loadSupplierBalances(s), fetchCashboxes(s)])
      setRows(sup.map(x => ({ ...x, b: bal.get(x.id) ?? ZERO(x.id) })))
      setCashboxes(boxes)
    } catch (e) {
      toast.error(errText(e as { message?: string }))
    } finally {
      setLoading(false)
    }
  }, [errText])
  useEffect(() => { void load() }, [load])

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    return rows.filter(r => (!q || r.name.toLowerCase().includes(q) || r.phone.toLowerCase().includes(q) || r.inn.toLowerCase().includes(q))
      && (activeFilter === 'all' || (activeFilter === 'active' ? r.isActive : !r.isActive))
      && (!onlyDebt || r.b.balance > 0.005))
  }, [rows, search, activeFilter, onlyDebt])

  const kpi = useMemo(() => ({
    debt: sumBy(rows, r => Math.max(r.b.balance, 0)), advance: sumBy(rows, r => Math.max(-r.b.balance, 0)), count: rows.filter(r => r.isActive).length,
  }), [rows])

  const columns: DataTableColumn<Row>[] = [
    { id: 'name', label: d.name, render: r => <span className="font-medium text-gray-900 dark:text-gray-100">{r.name}</span>, sortValue: r => r.name, maxWidth: 300, title: r => r.name },
    { id: 'phone', label: d.phone, render: r => r.phone || '—', sortValue: r => r.phone },
    { id: 'inn', label: d.inn, render: r => r.inn || '—', sortValue: r => r.inn, defaultVisible: false },
    { id: 'address', label: d.address, render: r => r.address || '—', defaultVisible: false, maxWidth: 260 },
    { id: 'received', label: d.received, align: 'right', render: r => fmtMoney(r.b.received), sortValue: r => r.b.received, sum: rs => fmtMoney(sumBy(rs, r => r.b.received)) },
    { id: 'returned', label: d.returned, align: 'right', render: r => fmtMoney(r.b.returned), sortValue: r => r.b.returned, sum: rs => fmtMoney(sumBy(rs, r => r.b.returned)) },
    { id: 'paid', label: d.paid, align: 'right', render: r => fmtMoney(r.b.paid), sortValue: r => r.b.paid, sum: rs => fmtMoney(sumBy(rs, r => r.b.paid)) },
    {
      id: 'balance', label: d.balance, align: 'right', sortValue: r => r.b.balance, sum: rs => fmtMoney(sumBy(rs, r => r.b.balance)),
      render: r => <span className={r.b.balance > 0.005 ? 'font-semibold text-red-600 dark:text-red-400' : r.b.balance < -0.005 ? 'font-semibold text-emerald-600 dark:text-emerald-400' : 'text-gray-400'}>{fmtMoney(r.b.balance)}</span>,
    },
    { id: 'status', label: d.status, render: r => <Pill tone={r.isActive ? 'green' : 'gray'}>{r.isActive ? d.active : d.inactive}</Pill>, sortValue: r => Number(r.isActive) },
  ]

  const filters: DataTableFilter[] = [
    { id: 'search', label: d.search, wide: true, render: () => <FilterSearchInput value={search} onChange={setSearch} placeholder={d.searchPh} /> },
    {
      id: 'active', label: d.status, render: () => (
        <select value={activeFilter} onChange={e => setActiveFilter(e.target.value as typeof activeFilter)} className={filterControlCls}>
          <option value="active">{d.active}</option><option value="inactive">{d.inactive}</option><option value="all">{d.all}</option>
        </select>
      ),
    },
    {
      id: 'debt', label: d.debtFilter, render: () => (
        <select value={onlyDebt ? '1' : ''} onChange={e => setOnlyDebt(e.target.value === '1')} className={filterControlCls}>
          <option value="">{d.all}</option><option value="1">{d.onlyDebt}</option>
        </select>
      ),
    },
  ]

  function doExport() {
    exportXlsx('yetkazuvchilar', [{
      name: d.title, rows: filtered.map(r => ({
        [d.name]: r.name, [d.phone]: r.phone, [d.inn]: r.inn, [d.address]: r.address,
        [d.received]: r.b.received, [d.returned]: r.b.returned, [d.paid]: r.b.paid, [d.balance]: r.b.balance,
      })),
    }])
  }

  return (
    <Page>
      <PageHeader title={d.title} subtitle={d.subtitle} icon={Truck} />
      <DataTable
        tableId="dist-suppliers" rows={filtered} columns={columns} getRowId={r => r.id} loading={loading} totals
        emptyIcon={Truck} emptyText={d.empty} resetKey={`${search}|${activeFilter}|${onlyDebt}`}
        onRowClick={r => router.push(`/distributsiya/yetkazuvchilar/${r.id}`)}
        summary={
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <Kpi label={d.kpiDebt} value={fmtMoney(kpi.debt)} tone={kpi.debt > 0 ? 'red' : undefined} />
            <Kpi label={d.kpiAdvance} value={fmtMoney(kpi.advance)} tone={kpi.advance > 0 ? 'green' : undefined} />
            <Kpi label={d.kpiCount} value={fmtNum(kpi.count)} />
          </div>
        }
        actions={isAdmin ? r => <>
          <button type="button" title={d.pay} onClick={() => setPaying({ row: r, key: Date.now() })}
            className="flex h-7 w-7 items-center justify-center rounded-lg text-gray-400 hover:bg-gray-100 hover:text-gray-900 dark:hover:bg-gray-800 dark:hover:text-gray-100">
            <Banknote className="h-3.5 w-3.5" />
          </button>
          <RowActionButton kind="edit" label={d.edit} onClick={() => setEditing({ s: r, key: Date.now() })} />
        </> : undefined}
        toolbarLeft={<>
          {isAdmin && <button type="button" className={btnPrimary} onClick={() => setEditing({ s: null, key: Date.now() })}><Plus className="h-4 w-4" />{d.add}</button>}
          <button type="button" className={btnOutline} onClick={doExport} disabled={!filtered.length}><Download className="h-4 w-4" />{d.export}</button>
        </>}
        filters={filters}
        onResetFilters={() => { setSearch(''); setActiveFilter('active'); setOnlyDebt(false) }}
        filtersActive={!!search || activeFilter !== 'active' || onlyDebt}
      />
      {editing && (
        <SupplierForm key={editing.key} open supplier={editing.s} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); void load() }} />
      )}
      {paying && (
        <SupplierPaymentModal key={paying.key} open supplier={paying.row} balance={paying.row.b.balance} cashboxes={cashboxes}
          onClose={() => setPaying(null)} onSaved={() => { setPaying(null); void load() }} />
      )}
    </Page>
  )
}
