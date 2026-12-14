'use client'

// Mijozlar: the customers list — name, phone, Aktiv/Noaktiv status and last
// purchase. Balance, purchase totals and debt movements live on the customer
// card (/customers/[id]) and its debt history.

import { useCallback, useEffect, useMemo, useState } from 'react'
import { useRouter } from 'next/navigation'
import { Download, FileSpreadsheet, UserPlus } from 'lucide-react'
import { createClient } from '@/lib/supabase/client'
import { fetchAllRows } from '@/lib/supabase/helpers'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { formatDate, formatPhone } from '@/lib/utils/formatters'
import { downloadCsv } from '@/components/reports/ReportKit'
import { DataTable, FilterSearchInput, RowActionButton, filterControlCls, toolbarExportCls, toolbarPrimaryCls, type DataTableColumn, type DataTableFilter } from '@/components/ui/data-table'
import { AddCustomerDialog } from '@/components/customers/AddCustomerDialog'
import { CustomerImportDialog } from '@/components/customers/CustomerImportDialog'
import { useDeleteRetailDoc } from '@/lib/retailDocActions'
import { CustomerActivePill, fetchCustomers } from '@/components/customers/customerStatus'
import { useBranchColumn } from '@/components/customers/branchUi'
import { useActiveBranchId, useBranchFilter } from '@/lib/session/useBranch'
import { usePageCache } from '@/lib/pageCache'
import { useCurrency } from '@/lib/currency/CurrencyContext'
import { useSettings } from '@/lib/useSettings'
import { DateRangeFilter, type DateRangeValue } from '@/components/ui/date-range-filter'
import { monthToDate } from '@/components/reports/ReportKit'
import { exportCustomerStatements } from '@/lib/customerAktBulk'
import { toast } from '@/lib/toast'

const PAGE_SIZE = 50
type ActiveFilter = 'all' | 'active' | 'inactive'

interface CustomerRow { id: string; full_name: string; phone: string | null; last_purchase_date: string | null; created_at: string; branch_id?: string | null; is_active?: boolean | null }

interface Row {
  id: string
  name: string
  phone: string
  active: boolean
  lastDate: string
  branchId: string | null
  /** Nasiya balance (posted given - repaid): > 0 debt, < 0 advance. */
  balance: number
}

// Not in translations.ts yet (that file is edited elsewhere): small local dictionary.
const ADVANCES_LABEL = { uz: 'Avanslar', ru: 'Авансы', en: 'Advances' } as const

export default function CustomersHubPage() {
  const { t, language } = useLanguage()
  const { formatPrice } = useCurrency()
  const router = useRouter()
  const [balances, setBalances] = useState<Map<string, number>>(new Map())
  const applyBranch = useBranchFilter()
  const branchCol = useBranchColumn()
  const showBranch = branchCol.show
  // Last list for this branch view: shown at once, refreshed in the background.
  const cache = usePageCache<CustomerRow[]>(`customers|${useActiveBranchId() ?? ''}|${showBranch}`)
  const [customers, setCustomers] = useState<CustomerRow[]>(() => cache.get() ?? [])
  const [loading, setLoading] = useState(() => !cache.get())
  const [search, setSearch] = useState('')
  const [activeFilter, setActiveFilter] = useState<ActiveFilter>('all')
  const [addOpen, setAddOpen] = useState(false)
  const [editId, setEditId] = useState<string | null>(null)
  const [importOpen, setImportOpen] = useState(false)
  // Akt sverka of the ticked customers in one Excel (per-firm setting customerAktBulk).
  const { settings: shopSettings } = useSettings()
  const aktBulk = shopSettings.retail.customerAktBulk
  const [selected, setSelected] = useState<Row[]>([])
  const onSelectionChange = useCallback((list: Row[]) => setSelected(list), [])
  const [aktRange, setAktRange] = useState<DateRangeValue | null>(() => monthToDate())
  const [aktBusy, setAktBusy] = useState(false)
  async function exportAkt() {
    if (!selected.length || !aktRange || aktBusy) return
    setAktBusy(true)
    try {
      await exportCustomerStatements(createClient(), selected.map(r => ({ id: r.id, name: r.name })), aktRange, t)
    } catch {
      toast.error(t('common.error'))
    } finally { setAktBusy(false) }
  }
  const loadCustomers = useCallback(async () => {
    const supabase = createClient()
    // branch_id is only selected when the branch column is shown (multi-branch
    // owner/admin on "All branches"), so single-branch installs send the same query as before.
    const custCols = `id, full_name, phone, last_purchase_date, created_at${showBranch ? ', branch_id' : ''}`
    const custRes = await fetchCustomers<CustomerRow>(custCols, cols => fetchAllRows<CustomerRow>((from, to) => applyBranch(supabase.from('customers').select(cols)).order('id').range(from, to) as unknown as PromiseLike<{ data: CustomerRow[] | null; error: unknown }>))
    setCustomers(custRes)
    cache.put(custRes)
    setLoading(false)
    // Balance per customer: same rule as get_customer_nasiya_balance (posted rows).
    const nasiya = await fetchAllRows<{ customer_id: string | null; type: string; amount: number }>((from, to) =>
      supabase.from('nasiya_transactions').select('customer_id, type, amount').eq('status', 'posted').order('id').range(from, to) as unknown as PromiseLike<{ data: { customer_id: string | null; type: string; amount: number }[] | null; error: unknown }>)
    const bal = new Map<string, number>()
    for (const n of nasiya.data ?? []) {
      if (!n.customer_id) continue
      const d = n.type === 'given' ? Number(n.amount) : n.type === 'repaid' ? -Number(n.amount) : 0
      bal.set(n.customer_id, (bal.get(n.customer_id) ?? 0) + d)
    }
    setBalances(bal)
  }, [applyBranch, showBranch, cache])

  useEffect(() => { void loadCustomers() }, [loadCustomers])
  const customerDelete = useDeleteRetailDoc('customer', () => { void loadCustomers() })

  const rows = useMemo<Row[]>(() => customers.map(c => ({
    id: c.id,
    name: c.full_name,
    phone: c.phone ?? '',
    active: c.is_active !== false,
    lastDate: c.last_purchase_date ?? '',
    branchId: c.branch_id ?? null,
    balance: Math.round((balances.get(c.id) ?? 0) * 100) / 100,
  })), [customers, balances])

  const filtered = useMemo(() => {
    let list = rows
    if (activeFilter !== 'all') list = list.filter(r => r.active === (activeFilter === 'active'))
    const q = search.trim().toLowerCase()
    if (q) list = list.filter(r => r.name.toLowerCase().includes(q) || r.phone.includes(q))
    return [...list].sort((a, b) => a.name.localeCompare(b.name))
  }, [rows, activeFilter, search])

  const activeText = (r: Row) => t(r.active ? 'customerCard.active' : 'customerCard.inactive')

  function exportCsv() {
    downloadCsv('mijozlar', [t('customersReport.customer'), t('customersReport.phone'), t('customersReport.status'), t('customerCard.balanceTitle'), t('customersReport.lastPurchase'), ...(showBranch ? [t('branchCustomers.branchColumn')] : [])],
      filtered.map(r => [r.name, r.phone, activeText(r), String(r.balance), r.lastDate, ...(showBranch ? [branchCol.branchName(r.branchId)] : [])]))
  }

  const columns: DataTableColumn<Row>[] = [
    { id: 'name', label: t('customersReport.customer'), render: r => r.name, sortValue: r => r.name, maxWidth: 260, hideable: false, className: 'font-medium text-gray-900 dark:text-gray-100' },
    { id: 'phone', label: t('customersReport.phone'), render: r => (r.phone ? formatPhone(r.phone) : '—'), sortValue: r => r.phone, className: 'tabular-nums text-gray-500 dark:text-gray-400' },
    { id: 'status', label: t('customersReport.status'), render: r => <CustomerActivePill active={r.active} />, title: activeText, sortValue: activeText },
    {
      id: 'balance', label: t('customerCard.balanceTitle'), align: 'right', sortValue: r => r.balance, 
      // Debt = sum of POSITIVE balances (same as dashboard / retail_owner_summary
      // customers_debt); advances are shown separately, not netted off the debt.
      sum: list => {
        const debt = list.reduce((s, r) => s + Math.max(0, r.balance), 0)
        const advances = list.reduce((s, r) => s + Math.max(0, -r.balance), 0)
        return (
          <span className="inline-flex flex-col items-end leading-tight">
            <span className={debt > 0 ? 'text-red-600 dark:text-red-400' : undefined}>{formatPrice(debt)}</span>
            {advances > 0 && (
              <span className="text-xs font-normal text-emerald-600 dark:text-emerald-400">
                {ADVANCES_LABEL[language] ?? ADVANCES_LABEL.uz}: {formatPrice(advances)}
              </span>
            )}
          </span>
        )
      },
      render: r => (
        <span className={r.balance > 0 ? 'font-semibold text-red-600 dark:text-red-400' : r.balance < 0 ? 'font-semibold text-emerald-600 dark:text-emerald-400' : 'text-gray-400 dark:text-gray-500'}>
          {r.balance === 0 ? '0' : `${r.balance > 0 ? '' : '+'}${formatPrice(Math.abs(r.balance))}`}
        </span>
      ),
      title: r => (r.balance > 0 ? t('customerCard.debt') : r.balance < 0 ? t('customerCard.advance') : t('customerCard.settled')),
      className: 'tabular-nums whitespace-nowrap',
    },
    { id: 'lastDate', label: t('customersReport.lastPurchase'), align: 'right', render: r => (r.lastDate ? formatDate(r.lastDate) : '—'), sortValue: r => r.lastDate, className: 'tabular-nums text-gray-500 dark:text-gray-400' },
    ...(showBranch ? [{ id: 'branch', label: t('branchCustomers.branchColumn'), render: (r: Row) => branchCol.branchName(r.branchId), sortValue: (r: Row) => branchCol.branchName(r.branchId) }] : []),
  ]

  const filters: DataTableFilter[] = [
    {
      id: 'status', label: t('customersReport.status'), render: () => (
        <select value={activeFilter} onChange={e => setActiveFilter(e.target.value as ActiveFilter)} className={filterControlCls}>
          <option value="all">{t('customerCard.allStatuses')}</option>
          <option value="active">{t('customerCard.active')}</option>
          <option value="inactive">{t('customerCard.inactive')}</option>
        </select>
      ),
    },
    { id: 'search', label: t('dataTable.search'), wide: true, render: () => <FilterSearchInput value={search} onChange={setSearch} placeholder={t('customers.searchPlaceholder')} /> },
  ]

  const open = (r: Row) => router.push(`/customers/${r.id}`)

  return (
    <div className="space-y-5">
      <div>
        <h1 className="sr-only">{t('sidebar.customers')}</h1>
        <p className="text-sm text-gray-500 dark:text-gray-400 mt-0.5">{rows.length} {t('customers.countSuffix')}</p>
      </div>

      <DataTable
        tableId="customers"
        rows={filtered}
        columns={columns}
        getRowId={r => r.id}
        loading={loading && customers.length === 0}
        emptyText={t('customers.notFound')}
        onRowClick={open}
        selectable
        onSelectionChange={aktBulk ? onSelectionChange : undefined}
        totals
        pageSize={PAGE_SIZE}
        resetKey={`${activeFilter}|${search}`}
        actions={r => (
          <div className="flex items-center gap-0.5">
            <RowActionButton kind="view" label={t('dataTable.view')} onClick={() => open(r)} />
            <RowActionButton kind="edit" label={t('docEdit.edit')} onClick={() => setEditId(r.id)} />
            {customerDelete.canEdit && (
              <RowActionButton kind="delete" label={t('docEdit.delete')} disabled={customerDelete.busyId === r.id} onClick={() => { void customerDelete.remove(r.id) }} />
            )}
          </div>
        )}
        toolbarLeft={<>
          <button onClick={() => setAddOpen(true)} className={toolbarPrimaryCls}>
            <UserPlus className="h-4 w-4" /> {t('customers.addNew')}
          </button>
          <button onClick={() => setImportOpen(true)} className={toolbarExportCls}>
            <FileSpreadsheet className="h-4 w-4" /> Excel import
          </button>
          <button onClick={exportCsv} className={toolbarExportCls}>
            <Download className="h-4 w-4" /> {t('reportsKit.export')}
          </button>
          {aktBulk && <>
            <DateRangeFilter value={aktRange} onChange={setAktRange} />
            <button type="button" onClick={() => void exportAkt()} disabled={!selected.length || !aktRange || aktBusy} className={toolbarExportCls}>
              <FileSpreadsheet className="h-4 w-4" />
              {aktBusy ? t('common.loading') : `${t('customerAkt.title')}${selected.length ? ` (${selected.length})` : ''}`}
            </button>
          </>}
        </>}
        filters={filters}
        onResetFilters={() => { setActiveFilter('all'); setSearch('') }}
        filtersActive={activeFilter !== 'all' || !!search}
      />

      <CustomerImportDialog open={importOpen} onOpenChange={setImportOpen} onDone={() => { void loadCustomers() }} />
      <AddCustomerDialog open={addOpen} onOpenChange={setAddOpen} onCreated={loadCustomers} />
      <AddCustomerDialog open={editId !== null} onOpenChange={o => { if (!o) setEditId(null) }} customerId={editId} onCreated={loadCustomers} />
    </div>
  )
}
