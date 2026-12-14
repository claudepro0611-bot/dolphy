'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import { Boxes, Plus, Truck, Warehouse } from 'lucide-react'
import { createClient } from '@/lib/supabase/client'
import { toast } from '@/lib/toast'
import { useDict, useDistError } from '@/lib/dist/i18n'
import { fetchStaff, fetchWarehouses, fmtMoney, fmtNum, fmtQty, type DistStaff, type DistWarehouse } from '@/lib/distribution'
import { DataTable, RowActionButton, type DataTableColumn } from '@/components/ui/data-table'
import { Kpi, Page, PageHeader, Pill, btnPrimary, staffName, useDistRole } from '@/components/distribution/kit'
import { WarehouseForm } from '@/components/distribution/catalog/WarehouseForm'
import { loadStock } from '@/components/distribution/catalog/data'
import { sumBy } from '@/components/distribution/catalog/shared'

const D = {
  uz: {
    title: 'Omborlar', subtitle: 'Asosiy omborlar va mashinalar (van-omborlar)', add: "Ombor qo'shish",
    name: 'Nomi', kind: 'Turi', main: 'Asosiy', van: 'Mashina', staff: "Mas'ul", products: 'Mahsulotlar (qoldiqli)', qty: 'Jami miqdor',
    value: 'Qoldiq qiymati', status: 'Holati', active: 'Faol', inactive: 'Nofaol', empty: "Omborlar yo'q", edit: 'Tahrirlash',
    kpiCount: 'Omborlar', kpiVans: 'Mashinalar', kpiValue: 'Jami qoldiq qiymati', stock: "Qoldiqni ko'rish",
  },
  ru: {
    title: 'Склады', subtitle: 'Основные склады и машины (ван-склады)', add: 'Добавить склад',
    name: 'Название', kind: 'Тип', main: 'Основной', van: 'Машина', staff: 'Ответственный', products: 'Товаров (с остатком)', qty: 'Общее кол-во',
    value: 'Стоимость остатка', status: 'Статус', active: 'Активен', inactive: 'Неактивен', empty: 'Складов нет', edit: 'Редактировать',
    kpiCount: 'Склады', kpiVans: 'Машины', kpiValue: 'Общая стоимость остатков', stock: 'Смотреть остатки',
  },
  en: {
    title: 'Warehouses', subtitle: 'Main warehouses and vehicles (van stock)', add: 'Add warehouse',
    name: 'Name', kind: 'Kind', main: 'Main', van: 'Vehicle', staff: 'Responsible', products: 'Products (in stock)', qty: 'Total qty',
    value: 'Stock value', status: 'Status', active: 'Active', inactive: 'Inactive', empty: 'No warehouses', edit: 'Edit',
    kpiCount: 'Warehouses', kpiVans: 'Vehicles', kpiValue: 'Total stock value', stock: 'View stock',
  },
} as const

interface Row extends DistWarehouse { products: number; qty: number; value: number }

export default function WarehousesPage() {
  const d = useDict(D)
  const errText = useDistError()
  const { isAdmin } = useDistRole()
  const [loading, setLoading] = useState(true)
  const [rows, setRows] = useState<Row[]>([])
  const [staff, setStaff] = useState<DistStaff[]>([])
  const [editing, setEditing] = useState<{ wh: DistWarehouse | null; key: number } | null>(null)

  const load = useCallback(async () => {
    const s = createClient()
    try {
      const [wh, st, people] = await Promise.all([fetchWarehouses(s), loadStock(s), fetchStaff(s)])
      const agg = new Map<string, { products: number; qty: number; value: number }>()
      for (const r of st) {
        if (r.qty === 0) continue
        const a = agg.get(r.warehouseId) ?? { products: 0, qty: 0, value: 0 }
        a.products += 1; a.qty += r.qty; a.value += r.qty * r.avgCost
        agg.set(r.warehouseId, a)
      }
      setRows(wh.map(w => ({ ...w, ...(agg.get(w.id) ?? { products: 0, qty: 0, value: 0 }) })))
      setStaff(people)
    } catch (e) {
      toast.error(errText(e as { message?: string }))
    } finally {
      setLoading(false)
    }
  }, [errText])
  useEffect(() => { void load() }, [load])

  const totals = useMemo(() => ({ count: rows.filter(r => r.isActive).length, vans: rows.filter(r => r.isActive && r.kind === 'van').length, value: sumBy(rows, r => r.value) }), [rows])

  const columns: DataTableColumn<Row>[] = [
    { id: 'name', label: d.name, render: r => <span className="font-medium text-gray-900 dark:text-gray-100">{r.name}</span>, sortValue: r => r.name },
    {
      id: 'kind', label: d.kind, sortValue: r => r.kind,
      render: r => <span className="inline-flex items-center gap-1.5 text-gray-600 dark:text-gray-300">{r.kind === 'van' ? <Truck className="h-3.5 w-3.5 text-gray-400" /> : <Warehouse className="h-3.5 w-3.5 text-gray-400" />}{r.kind === 'van' ? d.van : d.main}</span>,
    },
    { id: 'staff', label: d.staff, render: r => staffName(staff, r.staffId), sortValue: r => staffName(staff, r.staffId) },
    { id: 'products', label: d.products, align: 'right', render: r => fmtNum(r.products), sortValue: r => r.products, sum: rs => fmtNum(sumBy(rs, r => r.products)) },
    { id: 'qty', label: d.qty, align: 'right', render: r => fmtQty(r.qty), sortValue: r => r.qty, sum: rs => fmtQty(sumBy(rs, r => r.qty)) },
    { id: 'value', label: d.value, align: 'right', render: r => fmtMoney(r.value), sortValue: r => r.value, sum: rs => fmtMoney(sumBy(rs, r => r.value)) },
    { id: 'status', label: d.status, render: r => <Pill tone={r.isActive ? 'green' : 'gray'}>{r.isActive ? d.active : d.inactive}</Pill>, sortValue: r => Number(r.isActive) },
  ]

  return (
    <Page>
      <PageHeader title={d.title} subtitle={d.subtitle} icon={Warehouse} />
      <div className="mb-4 grid grid-cols-1 gap-3 sm:grid-cols-3">
        <Kpi label={d.kpiCount} value={fmtNum(totals.count)} icon={Warehouse} />
        <Kpi label={d.kpiVans} value={fmtNum(totals.vans)} icon={Truck} />
        <Kpi label={d.kpiValue} value={fmtMoney(totals.value)} icon={Boxes} />
      </div>
      <DataTable
        tableId="dist-warehouses" rows={rows} columns={columns} getRowId={r => r.id} loading={loading} totals
        emptyIcon={Warehouse} emptyText={d.empty}
        onRowClick={isAdmin ? r => setEditing({ wh: r, key: Date.now() }) : undefined}
        actions={r => (
          <div className="flex items-center justify-end gap-1">
            <Link href={`/distributsiya/qoldiq?warehouse=${r.id}`} title={d.stock} onClick={e => e.stopPropagation()}
              className="flex h-7 w-7 items-center justify-center rounded-lg text-gray-400 hover:bg-gray-100 hover:text-gray-900 dark:hover:bg-gray-800 dark:hover:text-gray-100">
              <Boxes className="h-3.5 w-3.5" />
            </Link>
            {isAdmin && <RowActionButton kind="edit" label={d.edit} onClick={() => setEditing({ wh: r, key: Date.now() })} />}
          </div>
        )}
        toolbarLeft={isAdmin ? <button type="button" className={btnPrimary} onClick={() => setEditing({ wh: null, key: Date.now() })}><Plus className="h-4 w-4" />{d.add}</button> : undefined}
      />
      {editing && (
        <WarehouseForm key={editing.key} open warehouse={editing.wh} staff={staff}
          onClose={() => setEditing(null)} onSaved={() => { setEditing(null); void load() }} />
      )}
    </Page>
  )
}
