'use client'

// Yetkazuvchilarga to'lovlar: same layout as the customer payments page
// (/tolovlar) — DataTable with a filter panel, a row opens a compact payment
// card, the trash icon deletes the payment (delete_supplier_payment).

import { useCallback, useEffect, useMemo, useState } from 'react'
import { Download, Plus, Wallet } from 'lucide-react'
import { toast } from '@/lib/toast'
import { createClient } from '@/lib/supabase/client'
import { fetchAllRows } from '@/lib/supabase/helpers'
import { readPageCache, writePageCache } from '@/lib/pageCache'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { useCurrency } from '@/lib/currency/CurrencyContext'
import { formatDate } from '@/lib/utils/formatters'
import { DateRangeFilter, type DateRangeValue } from '@/components/ui/date-range-filter'
import { SearchSelect } from '@/components/ui/SearchSelect'
import { DataTable, FilterSearchInput, RowActionButton, filterControlCls, toolbarExportCls, toolbarPrimaryCls, type DataTableColumn, type DataTableFilter } from '@/components/ui/data-table'
import { downloadCsv, monthToDate } from '@/components/reports/ReportKit'
import { SupplierPaymentDialog, type SupplierPaymentEdit } from '@/components/suppliers/SupplierDialogs'
import { SupplierPaymentDetailDialog, type SupplierPaymentDetail } from '@/components/suppliers/SupplierDetailDialogs'
import { SUPPLIER_PAYMENT_METHODS, fetchSuppliersWithBalance, supplierErrorKey, type SupplierPaymentMethod, type SupplierWithBalance } from '@/lib/suppliers'
import { confirmAction } from '@/lib/confirm'

interface PaymentRow {
  id: string
  supplier_id: string
  amount: number
  payment_method: SupplierPaymentMethod
  date: string
  note: string | null
  created_by_name: string | null
  created_at: string | null
}

interface PaymentView extends SupplierPaymentDetail {
  id: string
  methodKey: SupplierPaymentMethod
}

export default function SupplierPaymentsPage() {
  const { t } = useLanguage()
  const { formatPrice } = useCurrency()

  const [range, setRange] = useState<DateRangeValue | null>(monthToDate)
  const [supplierFilter, setSupplierFilter] = useState('')
  const [methodFilter, setMethodFilter] = useState<'all' | SupplierPaymentMethod>('all')
  const [search, setSearch] = useState('')
  const [loading, setLoading] = useState(true)
  const [payments, setPayments] = useState<PaymentRow[]>([])
  const [suppliers, setSuppliers] = useState<SupplierWithBalance[]>([])
  const [payOpen, setPayOpen] = useState(false)
  const [openId, setOpenId] = useState<string | null>(null)
  const [deletingId, setDeletingId] = useState<string | null>(null)
  const [editPay, setEditPay] = useState<SupplierPaymentEdit | null>(null)

  // Same list + key as /yetkazuvchilar (fetchSuppliersWithBalance).
  const loadSuppliers = useCallback(async () => {
    const cached = readPageCache<SupplierWithBalance[]>('suppliers')
    if (cached) setSuppliers(cached)
    const list = await fetchSuppliersWithBalance(createClient())
    setSuppliers(list)
    writePageCache('suppliers', list)
  }, [])
  useEffect(() => { loadSuppliers() }, [loadSuppliers])

  const loadPayments = useCallback(async () => {
    // Rows per period: shown at once on return, refreshed in the background.
    const cacheKey = `yetkazuvchi-tolovlar|${range?.from ?? ''}|${range?.to ?? ''}`
    const cached = readPageCache<PaymentRow[]>(cacheKey)
    if (cached) { setPayments(cached); setLoading(false) } else setLoading(true)
    const supabase = createClient()
    const { data, error } = await fetchAllRows((from, to) => {
      let q = supabase.from('supplier_payments')
        .select('id, supplier_id, amount, payment_method, date, note, created_by_name, created_at')
      if (range) q = q.gte('date', range.from).lte('date', range.to)
      return q.order('date', { ascending: false }).order('created_at', { ascending: false }).order('id').range(from, to)
    })
    const list = data as PaymentRow[]
    setPayments(list)
    if (!error) writePageCache(cacheKey, list)
    setLoading(false)
  }, [range])
  useEffect(() => { loadPayments() }, [loadPayments])

  const methodLabel = useMemo<Record<SupplierPaymentMethod, string>>(() => ({
    cash: t('suppliersPage.cash'), card: t('suppliersPage.card'), transfer: t('suppliersPage.transfer'),
  }), [t])

  const rows = useMemo<PaymentView[]>(() => {
    const names = new Map(suppliers.map(s => [s.id, s.name]))
    return payments.map(p => ({
      id: p.id,
      date: p.date,
      createdAt: p.created_at,
      supplierId: p.supplier_id,
      supplier: names.get(p.supplier_id) ?? '—',
      methodKey: p.payment_method,
      method: methodLabel[p.payment_method] ?? p.payment_method,
      amount: Number(p.amount),
      note: p.note ?? '',
      createdBy: p.created_by_name ?? '',
    }))
  }, [payments, suppliers, methodLabel])

  const filtered = useMemo(() => {
    let list = rows
    if (supplierFilter) list = list.filter(r => r.supplierId === supplierFilter)
    if (methodFilter !== 'all') list = list.filter(r => r.methodKey === methodFilter)
    const q = search.trim().toLowerCase()
    if (q) list = list.filter(r => r.supplier.toLowerCase().includes(q) || r.note.toLowerCase().includes(q) || r.createdBy.toLowerCase().includes(q))
    return list
  }, [rows, supplierFilter, methodFilter, search])
  const openRow = useMemo(() => rows.find(r => r.id === openId) ?? null, [rows, openId])

  function startEdit(p: PaymentView) {
    setOpenId(null)
    setEditPay({ id: p.id, supplierId: p.supplierId, amount: p.amount, method: p.methodKey, date: p.date, note: p.note })
  }

  async function remove(p: PaymentView) {
    if (!await confirmAction(t('suppliersPage.deleteConfirm'))) return
    setDeletingId(p.id)
    const { error } = await createClient().rpc('delete_supplier_payment', { p_id: p.id })
    setDeletingId(null)
    if (error) { toast.error(t(supplierErrorKey(error.message))); return }
    toast.success(t('suppliersPage.paymentDeleted'))
    setOpenId(null)
    loadPayments()
    loadSuppliers()
  }

  function exportCsv() {
    downloadCsv('yetkazuvchi_tolovlar', [t('suppliersPage.date'), t('suppliersPage.supplier'), t('suppliersPage.amount'), t('suppliersPage.method'), t('suppliersPage.note'), t('suppliersPage.by')],
      filtered.map(p => [p.date, p.supplier, p.amount, p.method, p.note, p.createdBy]))
  }

  const columns: DataTableColumn<PaymentView>[] = [
    { id: 'date', label: t('suppliersPage.date'), render: p => formatDate(p.date), sortValue: p => `${p.date}|${p.createdAt ?? ''}`, className: 'tabular-nums' },
    { id: 'supplier', label: t('suppliersPage.supplier'), render: p => p.supplier, sortValue: p => p.supplier, maxWidth: 220, hideable: false, className: 'text-gray-900 dark:text-gray-100' },
    {
      id: 'amount', label: t('suppliersPage.amount'), align: 'right', render: p => formatPrice(p.amount), sortValue: p => p.amount,
      className: 'tabular-nums font-medium text-gray-900 dark:text-gray-100', sum: list => formatPrice(list.reduce((s, p) => s + p.amount, 0)),
    },
    { id: 'method', label: t('suppliersPage.method'), render: p => p.method, sortValue: p => p.method },
    { id: 'note', label: t('suppliersPage.note'), render: p => p.note || '—', sortValue: p => p.note, maxWidth: 240, className: 'text-gray-500 dark:text-gray-400' },
    { id: 'by', label: t('suppliersPage.by'), render: p => p.createdBy || '—', sortValue: p => p.createdBy, defaultVisible: false },
  ]

  const filters: DataTableFilter[] = [
    { id: 'date', label: t('suppliersPage.date'), render: () => <DateRangeFilter value={range} onChange={setRange} className="w-full" /> },
    {
      id: 'supplier', label: t('suppliersPage.supplier'), render: () => (
        <SearchSelect
          options={[{ value: '', label: t('suppliersPage.allSuppliers') }, ...suppliers.map(s => ({ value: s.id, label: s.name, sublabel: s.phone || undefined }))]}
          value={supplierFilter}
          onChange={setSupplierFilter}
          placeholder={t('suppliersPage.allSuppliers')}
        />
      ),
    },
    {
      id: 'method', label: t('suppliersPage.method'), render: () => (
        <select value={methodFilter} onChange={e => setMethodFilter(e.target.value as 'all' | SupplierPaymentMethod)} className={filterControlCls}>
          <option value="all">{t('paymentsPage.allMethods')}</option>
          {SUPPLIER_PAYMENT_METHODS.map(m => <option key={m} value={m}>{methodLabel[m]}</option>)}
        </select>
      ),
    },
    { id: 'search', label: t('dataTable.search'), wide: true, render: () => <FilterSearchInput value={search} onChange={setSearch} placeholder={t('suppliersPage.docSearch')} /> },
  ]

  return (
    <div className="space-y-5">
      <h1 className="sr-only">{t('suppliersPage.paymentsTitle')}</h1>

      <DataTable
        tableId="supplier-payments"
        rows={filtered}
        columns={columns}
        getRowId={p => p.id}
        loading={loading}
        emptyIcon={Wallet}
        emptyText={t('suppliersPage.noPaymentsList')}
        onRowClick={p => setOpenId(p.id)}
        selectable
        totals
        resetKey={`${range?.from}|${range?.to}|${supplierFilter}|${methodFilter}|${search}`}
        actions={p => (
          <div className="flex items-center gap-0.5">
            <RowActionButton kind="edit" label={t('docEdit.edit')} onClick={() => startEdit(p)} />
            <RowActionButton kind="delete" label={t('suppliersPage.delete')} disabled={deletingId === p.id} onClick={() => { void remove(p) }} />
          </div>
        )}
        toolbarLeft={<>
          <button onClick={() => setPayOpen(true)} className={toolbarPrimaryCls}>
            <Plus className="h-4 w-4" /> {t('suppliersPage.newPayment')}
          </button>
          <button onClick={exportCsv} disabled={filtered.length === 0} className={toolbarExportCls}>
            <Download className="h-4 w-4" /> {t('reportsKit.export')}
          </button>
        </>}
        filters={filters}
        onResetFilters={() => { setRange(null); setSupplierFilter(''); setMethodFilter('all'); setSearch('') }}
        filtersActive={!!range || !!supplierFilter || methodFilter !== 'all' || !!search}
      />

      <SupplierPaymentDetailDialog
        data={openRow}
        onClose={() => setOpenId(null)}
        onDelete={openRow ? () => { void remove(openRow) } : undefined}
        onEdit={openRow ? () => startEdit(openRow) : undefined}
        deleting={deletingId !== null}
      />
      <SupplierPaymentDialog
        open={payOpen}
        onOpenChange={setPayOpen}
        supplierId={null}
        supplierName=""
        balance={0}
        choices={suppliers.filter(s => s.isActive).map(s => ({ id: s.id, name: s.name, phone: s.phone, balance: s.balance }))}
        onSaved={() => { setPayOpen(false); loadPayments(); loadSuppliers() }}
      />
      <SupplierPaymentDialog
        open={editPay !== null}
        onOpenChange={o => { if (!o) setEditPay(null) }}
        supplierId={null}
        supplierName=""
        balance={0}
        edit={editPay}
        choices={suppliers.map(s => ({ id: s.id, name: s.name, phone: s.phone, balance: s.balance }))}
        onSaved={() => { setEditPay(null); loadPayments(); loadSuppliers() }}
      />
    </div>
  )
}
