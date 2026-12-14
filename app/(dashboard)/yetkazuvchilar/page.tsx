'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import { useRouter } from 'next/navigation'
import { Download, Plus, Tag, Truck } from 'lucide-react'
import { createClient } from '@/lib/supabase/client'
import { readPageCache, writePageCache } from '@/lib/pageCache'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { useCurrency } from '@/lib/currency/CurrencyContext'
import { formatDate } from '@/lib/utils/formatters'
import { cn } from '@/lib/utils'
import { toast } from '@/lib/toast'
import { DataTable, FilterSearchInput, RowActionButton, filterControlCls, toolbarExportCls, toolbarPrimaryCls, type DataTableColumn, type DataTableFilter } from '@/components/ui/data-table'
import { BalanceBadge, SupplierFormDialog, SupplierGroupsDialog, SupplierPaymentDialog } from '@/components/suppliers/SupplierDialogs'
import { fetchSupplierAdjustmentsForIds, fetchSupplierGroups, fetchSuppliersWithBalance, setSupplierActive, supplierErrorKey, type SupplierGroup, type SupplierWithBalance } from '@/lib/suppliers'
import { confirmAction } from '@/lib/confirm'
import { BuyerInvites } from '@/components/firm-links/LinkCards'
import { DateRangeFilter, type DateRangeValue } from '@/components/ui/date-range-filter'
import { monthToDate } from '@/components/reports/ReportKit'
import { fetchAllRows } from '@/lib/supabase/helpers'
import { sheetName } from '@/lib/customerAktBulk'
import { useSettings } from '@/lib/useSettings'

const PAGE_SIZE = 50

type StatusFilter = 'all' | 'active' | 'inactive'

interface StatementPurchase {
  supplier_id: string | null; product_name: string | null; size: string | null; color: string | null
  quantity: number; purchase_price: number | null; total_amount: number | null; date: string; created_at: string
}
interface StatementPayment { supplier_id: string | null; amount: number; date: string; created_at: string }
interface StatementReturn {
  supplier_id: string | null; date: string; created_at: string
  supplier_return_items: { product_name: string; size: string; color: string; quantity: number; price: number }[]
}
interface StatementEvent {
  date: string; at: string; type: string; product: string; qty: number | ''; price: number | ''
  debit: number; credit: number
}

export default function SuppliersPage() {
  const { t } = useLanguage()
  const { formatPrice } = useCurrency()
  const router = useRouter()

  // Last list: shown at once on return, refreshed in the background.
  const [suppliers, setSuppliers] = useState<SupplierWithBalance[]>(() => readPageCache<SupplierWithBalance[]>('suppliers') ?? [])
  const [loading, setLoading] = useState(() => !readPageCache('suppliers'))
  const [search, setSearch] = useState('')
  const [onlyDebt, setOnlyDebt] = useState(false)
  const [status, setStatus] = useState<StatusFilter>('all')
  const [formOpen, setFormOpen] = useState(false)
  const [editing, setEditing] = useState<SupplierWithBalance | null>(null)
  const [paying, setPaying] = useState<SupplierWithBalance | null>(null)
  const [deletingId, setDeletingId] = useState<string | null>(null)
  // Supplier groups (migration 20261124000005); null = not available.
  const [groups, setGroups] = useState<SupplierGroup[] | null>(null)
  const [groupFilter, setGroupFilter] = useState('')
  const [groupsOpen, setGroupsOpen] = useState(false)
  // Multi-supplier akt sverka Excel: per-firm setting (Sozlamalar > supplierAktXlsx).
  const { settings: shopSettings } = useSettings()
  const aktXlsx = shopSettings.retail.supplierAktXlsx
  const [selectedSuppliers, setSelectedSuppliers] = useState<SupplierWithBalance[]>([])
  const [statementRange, setStatementRange] = useState<DateRangeValue | null>(() => monthToDate())
  const [exportingStatement, setExportingStatement] = useState(false)
  const loadGroups = useCallback(async () => { setGroups(await fetchSupplierGroups(createClient())) }, [])
  useEffect(() => { loadGroups() }, [loadGroups])
  const groupName = useMemo(() => new Map((groups ?? []).map(g => [g.id, g.name])), [groups])
  const groupCounts = useMemo(() => {
    const m = new Map<string, number>()
    for (const s of suppliers) if (s.groupId) m.set(s.groupId, (m.get(s.groupId) ?? 0) + 1)
    return m
  }, [suppliers])

  const load = useCallback(async () => {
    const list = await fetchSuppliersWithBalance(createClient())
    setSuppliers(list)
    writePageCache('suppliers', list)
    setLoading(false)
  }, [])

  const getSupplierId = useCallback((s: SupplierWithBalance) => s.id, [])
  const onSelectionChange = useCallback((rows: SupplierWithBalance[]) => setSelectedSuppliers(rows), [])

  async function exportSelectedStatements() {
    if (!selectedSuppliers.length || !statementRange || exportingStatement) return
    setExportingStatement(true)
    try {
      const supabase = createClient()
      const ids = selectedSuppliers.map(s => s.id)
      const [purchases, payments, returns, adjustments] = await Promise.all([
        fetchAllRows<StatementPurchase>((from, to) => supabase.from('stock_in_entries')
          .select('supplier_id, product_name, size, color, quantity, purchase_price, total_amount, date, created_at')
          .in('supplier_id', ids).eq('entry_type', 'purchase').order('id').range(from, to)),
        fetchAllRows<StatementPayment>((from, to) => supabase.from('supplier_payments')
          .select('supplier_id, amount, date, created_at').in('supplier_id', ids).order('id').range(from, to)),
        fetchAllRows<StatementReturn>((from, to) => supabase.from('supplier_returns')
          .select('supplier_id, date, created_at, supplier_return_items(product_name, size, color, quantity, price)')
          .in('supplier_id', ids).order('id').range(from, to)),
        fetchSupplierAdjustmentsForIds(supabase, ids),
      ])
      if (purchases.error || payments.error || returns.error) throw new Error('statement_load_failed')

      const eventsBySupplier = new Map<string, StatementEvent[]>()
      for (const supplier of selectedSuppliers) eventsBySupplier.set(supplier.id, [])
      const addEvent = (supplierId: string, event: StatementEvent) => eventsBySupplier.get(supplierId)?.push(event)
      for (const row of purchases.data) {
        if (!row.supplier_id) continue
        const amount = Number(row.total_amount ?? 0) > 0
          ? Number(row.total_amount)
          : Number(row.quantity) * Number(row.purchase_price ?? 0)
        const qty = Number(row.quantity)
        addEvent(row.supplier_id, {
          date: row.date, at: row.created_at, type: 'Xarid',
          product: [row.product_name ?? '—', row.color, row.size].filter(Boolean).join(' / '),
          qty, price: row.purchase_price != null ? Number(row.purchase_price) : qty > 0 && amount > 0 ? amount / qty : '', debit: amount, credit: 0,
        })
      }
      for (const row of payments.data) if (row.supplier_id) addEvent(row.supplier_id, {
        date: row.date, at: row.created_at, type: "To'lov", product: '', qty: '', price: '', debit: 0, credit: Number(row.amount),
      })
      for (const row of returns.data) {
        if (!row.supplier_id) continue
        for (const item of row.supplier_return_items ?? []) addEvent(row.supplier_id, {
          date: row.date, at: row.created_at, type: 'Qaytarish',
          product: [item.product_name, item.color, item.size].filter(Boolean).join(' / '),
          qty: Number(item.quantity), price: Number(item.price), debit: 0, credit: Number(item.quantity) * Number(item.price),
        })
      }
      for (const item of adjustments) addEvent(item.supplierId, {
        date: item.date, at: item.createdAt, type: 'Tuzatish', product: item.note, qty: '', price: '',
        debit: item.amount > 0 ? item.amount : 0, credit: item.amount < 0 ? -item.amount : 0,
      })

      // Same layout as the customer statement Excel, one sheet per supplier.
      const XLSX = await import('xlsx')
      const wb = XLSX.utils.book_new()
      const used = new Set<string>()
      const r2 = (n: number) => Math.round(n * 100) / 100
      for (const supplier of selectedSuppliers) {
        const events = (eventsBySupplier.get(supplier.id) ?? []).sort((a, b) => a.date.localeCompare(b.date) || a.at.localeCompare(b.at))
        let balance = events.filter(e => e.date < statementRange.from)
          .reduce((sum, e) => sum + e.debit - e.credit, supplier.openingBalance)
        const data: (string | number)[][] = [
          [t('customerAkt.dateTime'), t('customerAkt.type'), t('customerAkt.number'), t('customerAkt.item'), t('customerAkt.qty'), t('customerAkt.price'), t('customerAkt.debit'), t('customerAkt.credit'), t('customerAkt.runningBalance')],
          ['', t('customerAkt.openingBalance'), '', '', '', '', '', '', r2(balance)],
        ]
        let debit = 0, credit = 0
        for (const event of events.filter(e => e.date >= statementRange.from && e.date <= statementRange.to)) {
          balance += event.debit - event.credit
          debit += event.debit; credit += event.credit
          data.push([formatDate(event.date), event.type, '', event.product || '—', event.qty === '' ? 1 : event.qty,
            event.price === '' ? r2(event.debit || event.credit) : r2(Number(event.price)),
            event.debit ? r2(event.debit) : '', event.credit ? r2(event.credit) : '', r2(balance)])
        }
        data.push([t('customerAkt.total'), '', '', '', '', '', r2(debit), r2(credit), r2(balance)])
        const ws = XLSX.utils.aoa_to_sheet(data)
        ws['!cols'] = [{ wch: 14 }, { wch: 20 }, { wch: 10 }, { wch: 36 }, { wch: 10 }, { wch: 14 }, { wch: 16 }, { wch: 16 }, { wch: 16 }]
        XLSX.utils.book_append_sheet(wb, ws, sheetName(supplier.name, used))
      }
      XLSX.writeFile(wb, `yetkazuvchilar_akt_sverka_${statementRange.from}_${statementRange.to}.xlsx`)
    } catch {
      toast.error(t('common.error'))
    } finally {
      setExportingStatement(false)
    }
  }

  useEffect(() => { load() }, [load])

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    return suppliers
      .filter(s => !onlyDebt || s.balance > 0.5)
      .filter(s => status === 'all' || (status === 'active') === s.isActive)
      .filter(s => !q || s.name.toLowerCase().includes(q) || s.phone.toLowerCase().includes(q) || s.companyName.toLowerCase().includes(q) || s.inn.toLowerCase().includes(q))
      .filter(s => !groupFilter || (groupFilter === 'none' ? !s.groupId : s.groupId === groupFilter))
      .sort((a, b) => Number(b.isActive) - Number(a.isActive) || b.balance - a.balance || a.name.localeCompare(b.name))
  }, [suppliers, search, onlyDebt, status, groupFilter])

  // Same RPC, confirm and error mapping as the delete button in SupplierFormDialog.
  async function remove(s: SupplierWithBalance) {
    if (!await confirmAction(t('suppliersPage.deleteConfirm'))) return
    setDeletingId(s.id)
    const { error } = await createClient().rpc('delete_supplier', { p_id: s.id })
    if (error && supplierErrorKey(error.message) === 'suppliersPage.hasHistory' && s.isActive) {
      // Has history: cannot be deleted, offer to make it inactive instead.
      if (await confirmAction(t('suppliersPage.makeInactiveConfirm'))) {
        const err = await setSupplierActive(createClient(), s, false)
        setDeletingId(null)
        if (err) { toast.error(t(supplierErrorKey(err))); return }
        toast.success(t('suppliersPage.madeInactive'))
        load()
        return
      }
      setDeletingId(null)
      return
    }
    setDeletingId(null)
    if (error) { toast.error(t(supplierErrorKey(error.message))); return }
    toast.success(t('suppliersPage.deleted'))
    load()
  }

  const money = (key: 'purchases' | 'returned' | 'paid') => (list: SupplierWithBalance[]) => formatPrice(list.reduce((s, x) => s + x[key], 0))

  const columns: DataTableColumn<SupplierWithBalance>[] = [
    { id: 'name', label: t('suppliersPage.name'), render: s => s.name, sortValue: s => s.name, maxWidth: 240, hideable: false, className: 'font-medium text-gray-900 dark:text-gray-100' },
    ...(groups !== null ? [{
      id: 'group', label: t('prodDilbah.group'), render: (s: SupplierWithBalance) => (s.groupId ? groupName.get(s.groupId) ?? '—' : '—'),
      sortValue: (s: SupplierWithBalance) => (s.groupId ? groupName.get(s.groupId) ?? '' : ''), className: 'text-gray-500 dark:text-gray-400',
    } as DataTableColumn<SupplierWithBalance>] : []),
    { id: 'company', label: t('suppliersPage.companyName'), render: s => s.companyName || '—', sortValue: s => s.companyName, maxWidth: 200 },
    { id: 'inn', label: t('suppliersPage.inn'), render: s => s.inn || '—', sortValue: s => s.inn, className: 'tabular-nums' },
    { id: 'phone', label: t('suppliersPage.phone'), render: s => s.phone || '—', sortValue: s => s.phone, className: 'tabular-nums text-gray-500 dark:text-gray-400' },
    { id: 'purchases', label: t('suppliersPage.purchases'), align: 'right', render: s => formatPrice(s.purchases), sortValue: s => s.purchases, className: 'tabular-nums text-gray-900 dark:text-gray-100', sum: money('purchases') },
    { id: 'returned', label: t('suppliersPage.returned'), align: 'right', render: s => (s.returned ? formatPrice(s.returned) : '—'), sortValue: s => s.returned, className: 'tabular-nums text-gray-500 dark:text-gray-400', sum: money('returned') },
    { id: 'paid', label: t('suppliersPage.paid'), align: 'right', render: s => formatPrice(s.paid), sortValue: s => s.paid, className: 'tabular-nums text-gray-500 dark:text-gray-400', sum: money('paid') },
    {
      id: 'balance', label: t('suppliersPage.position'), align: 'right', render: s => <BalanceBadge balance={s.balance} />, title: s => formatPrice(s.balance), sortValue: s => s.balance,
      sum: list => formatPrice(list.reduce((sum, x) => sum + x.balance, 0)),
    },
    { id: 'lastPurchase', label: t('suppliersPage.lastPurchase'), render: s => (s.lastPurchase ? formatDate(s.lastPurchase) : '—'), sortValue: s => s.lastPurchase, className: 'tabular-nums text-gray-500 dark:text-gray-400' },
    {
      id: 'status', label: t('dataTable.status'), sortValue: s => Number(s.isActive), title: s => (s.isActive ? t('dataTable.active') : t('dataTable.inactive')),
      render: s => (
        <span className={cn('rounded-full px-2 py-0.5 text-xs', s.isActive
          ? 'bg-green-100 text-green-700 dark:bg-green-500/10 dark:text-green-400'
          : 'bg-gray-100 text-gray-600 dark:bg-gray-800 dark:text-gray-400')}>
          {s.isActive ? t('dataTable.active') : t('dataTable.inactive')}
        </span>
      ),
    },
  ]

  const filters: DataTableFilter[] = [
    { id: 'search', label: t('dataTable.search'), wide: true, render: () => <FilterSearchInput value={search} onChange={setSearch} placeholder={t('suppliersPage.search')} /> },
    ...(groups !== null ? [{
      id: 'group', label: t('prodDilbah.group'), render: () => (
        <select value={groupFilter} onChange={e => setGroupFilter(e.target.value)} className={filterControlCls}>
          <option value="">{t('prodDilbah.allGroups')}</option>
          {groups.map(g => <option key={g.id} value={g.id}>{g.name}</option>)}
          <option value="none">{t('prodDilbah.noGroup')}</option>
        </select>
      ),
    }] : []),
    {
      id: 'debt', label: t('suppliersPage.balance'), render: () => (
        <select value={onlyDebt ? 'debt' : 'all'} onChange={e => setOnlyDebt(e.target.value === 'debt')} className={filterControlCls}>
          <option value="all">{t('dataTable.all')}</option>
          <option value="debt">{t('suppliersPage.withDebt')}</option>
        </select>
      ),
    },
    {
      id: 'status', label: t('dataTable.status'), render: () => (
        <select value={status} onChange={e => setStatus(e.target.value as StatusFilter)} className={filterControlCls}>
          <option value="all">{t('dataTable.all')}</option>
          <option value="active">{t('dataTable.active')}</option>
          <option value="inactive">{t('dataTable.inactive')}</option>
        </select>
      ),
    },
  ]

  return (
    <div className="space-y-5">
      <h1 className="sr-only">{t('suppliersPage.title')}</h1>

      <BuyerInvites onAccepted={() => { void load() }} />

      <DataTable
        tableId="suppliers"
        rows={filtered}
        columns={columns}
        getRowId={getSupplierId}
        onSelectionChange={aktXlsx ? onSelectionChange : undefined}
        loading={loading}
        emptyIcon={Truck}
        emptyText={t('suppliersPage.empty')}
        onRowClick={s => router.push(`/yetkazuvchilar/${s.id}`)}
        rowClassName={s => !s.isActive && 'opacity-60'}
        selectable
        totals
        pageSize={PAGE_SIZE}
        resetKey={`${search}|${onlyDebt}|${status}`}
        actions={s => (
          <>
            <button
              onClick={() => setPaying(s)}
              className="mr-1 rounded-lg border border-gray-200 dark:border-gray-700 px-2.5 py-0.5 text-xs font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors"
            >
              {t('suppliersPage.pay')}
            </button>
            <RowActionButton kind="edit" label={t('suppliersPage.edit')} onClick={() => { setEditing(s); setFormOpen(true) }} />
            <RowActionButton kind="delete" label={t('suppliersPage.delete')} disabled={deletingId === s.id} onClick={() => { void remove(s) }} />
          </>
        )}
        toolbarLeft={<>
          <button onClick={() => { setEditing(null); setFormOpen(true) }} className={toolbarPrimaryCls}>
            <Plus className="h-4 w-4" /> {t('suppliersPage.add')}
          </button>
          {groups !== null && (
            <button onClick={() => setGroupsOpen(true)} className="inline-flex h-9 items-center gap-2 rounded-lg border border-gray-200 dark:border-gray-700 px-4 text-sm font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors">
              <Tag className="h-4 w-4" /> {t('prodDilbah.groups')}
            </button>
          )}
          {aktXlsx && <>
            <DateRangeFilter value={statementRange} onChange={setStatementRange} />
            <button type="button" onClick={() => void exportSelectedStatements()} disabled={!selectedSuppliers.length || !statementRange || exportingStatement} className={toolbarExportCls}>
              <Download className="h-4 w-4" />
              {exportingStatement ? t('common.loading') : `${t('aktSverka.title')}${selectedSuppliers.length ? ` (${selectedSuppliers.length})` : ''}`}
            </button>
          </>}
        </>}
        filters={filters}
        onResetFilters={() => { setSearch(''); setOnlyDebt(false); setStatus('all'); setGroupFilter('') }}
        filtersActive={!!search || onlyDebt || status !== 'all' || !!groupFilter}
      />

      {groups !== null && (
        <SupplierGroupsDialog open={groupsOpen} onOpenChange={setGroupsOpen} groups={groups} counts={groupCounts} onChanged={loadGroups} />
      )}

      <SupplierFormDialog
        open={formOpen}
        onOpenChange={setFormOpen}
        supplier={editing}
        onSaved={() => { setFormOpen(false); load() }}
      />
      <SupplierPaymentDialog
        open={paying !== null}
        onOpenChange={open => { if (!open) setPaying(null) }}
        supplierId={paying?.id ?? null}
        supplierName={paying?.name ?? ''}
        balance={paying?.balance ?? 0}
        onSaved={() => { setPaying(null); load() }}
      />
    </div>
  )
}
