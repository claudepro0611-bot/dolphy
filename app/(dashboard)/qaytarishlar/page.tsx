'use client'

// Qaytarishlar: POS returns (return of a sale, transaction_id set) and manual
// returns (create_manual_return, /qaytarishlar/yangi: transaction_id NULL,
// source 'manual', customer_id / refund_method on the row, product names via
// return_items -> product_sizes -> products). The manual-return columns come
// with migration 20261113000006; until it is applied the legacy select is used.

import { SaleDetailDialog } from '@/components/sales/SaleDetailDialog'
import { ReturnDetailDialog } from '@/components/sales/ReturnDetailDialog'
import { useEffect, useMemo, useState } from 'react'
import { Download, RotateCcw } from 'lucide-react'
import { createClient } from '@/lib/supabase/client'
import { fetchAllRows } from '@/lib/supabase/helpers'
import { readPageCache, writePageCache } from '@/lib/pageCache'
import { DateRangeFilter, type DateRangeValue } from '@/components/ui/date-range-filter'
import { DataTable, FilterSearchInput, RowActionButton, toolbarExportCls, type DataTableColumn, type DataTableFilter } from '@/components/ui/data-table'
import { useRouter } from 'next/navigation'
import { useDeleteRetailDoc } from '@/lib/retailDocActions'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { useCurrency } from '@/lib/currency/CurrencyContext'
import { formatDateTime } from '@/lib/utils/formatters'
import { inDayRange, localYmd } from '@/lib/utils/date'
import { monthToDate } from '@/components/reports/ReportKit'
import { eqBranch, useWarehouseScope } from '@/lib/branchStock'
import { isManualReturnSource } from '@/lib/manual-return'
import { sizeLabel } from '@/lib/sizes'
import { useProductUnits } from '@/lib/useProductUnits'
import { ManualReturnButton } from '@/components/sales/ManualSaleButton'

interface ReturnRow {
  id: string
  reason: string
  created_at: string
  created_by: string | null
  transaction_id: string | null
  /** Sequential per company (migration 20261114000001). */
  number?: number | null
  branch_id?: string | null
  /** Migration 20261113000006 (absent on the legacy select). */
  source?: string | null
  refund_method?: string | null
  customers?: { full_name: string | null } | null
  transactions: { customer_name: string | null; payment_method: string | null } | null
  return_items: {
    quantity: number
    refund_amount: number
    transaction_items: { product_name: string | null } | null
    product_sizes?: { product_id?: string | null; size: string | null; color: string | null; products: { name: string | null } | null } | null
  }[]
}

const LEGACY_COLS = 'id, reason, created_at, created_by, transaction_id, branch_id, transactions(customer_name, payment_method), return_items(quantity, refund_amount, transaction_items(product_name))'
const FULL_COLS = 'id, number, reason, created_at, created_by, transaction_id, branch_id, source, refund_method, customers(full_name), transactions(customer_name, payment_method), return_items(quantity, refund_amount, transaction_items(product_name), product_sizes(product_id, size, color, products(name)))'

interface ReturnView {
  id: string
  txId: string | null
  manual: boolean
  createdAt: string
  receipt: string
  customer: string
  products: string
  quantity: number
  /** Products of the returned lines (unit label of the quantity); absent in old page caches. */
  productIds?: string[]
  refund: number
  paymentMethod: string
  reason: string
  by: string
  branch: string
}

const fmtQty = (n: number) => new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 3 }).format(n)

function csvCell(value: string): string {
  return `"${value.replace(/"/g, '""')}"`
}

export default function QaytarishlarPage() {
  const [openTx, setOpenTx] = useState<string | null>(null)
  const [openReturn, setOpenReturn] = useState<string | null>(null)
  const { t } = useLanguage()
  const { formatPrice } = useCurrency()
  const { labelOf: unitLabelOf } = useProductUnits()
  const [loading, setLoading] = useState(true)
  const [rows, setRows] = useState<ReturnView[]>([])
  // Current month by default; the range is applied in the query.
  const [range, setRange] = useState<DateRangeValue | null>(monthToDate)
  const rangeFrom = range?.from ?? null
  const rangeTo = range?.to ?? null
  const [search, setSearch] = useState('')
  // Header branch filter; multi-branch owner/admin on "All" get a Branch column.
  const { showBranch: showBranchCol, branchName, activeBranchId } = useWarehouseScope()

  const router = useRouter()
  const [reloadKey, setReloadKey] = useState(0)
  const returnDelete = useDeleteRetailDoc('return', () => setReloadKey(k => k + 1))

  useEffect(() => {
    let active = true
    ;(async () => {
      // Rows per period + branch: shown at once on return, refreshed in the background.
      const cacheKey = `qaytarishlar|${rangeFrom}|${rangeTo}|${activeBranchId ?? ''}`
      const cached = readPageCache<ReturnView[]>(cacheKey)
      if (cached) { setRows(cached); setLoading(false) } else setLoading(true)
      const supabase = createClient()
      const period = rangeFrom && rangeTo ? { from: rangeFrom, to: rangeTo } : null
      const run = (cols: string) => fetchAllRows<ReturnRow>((from, to) =>
        eqBranch(inDayRange(supabase.from('returns').select(cols), 'created_at', period), activeBranchId)
          .order('id')
          .range(from, to) as unknown as PromiseLike<{ data: ReturnRow[] | null; error: unknown }>,
      )
      const [fullRes, usersRes] = await Promise.all([run(FULL_COLS), supabase.from('users').select('id, full_name')])
      // Before migration 20261113000006 the new columns do not exist: legacy select.
      const { data: returnsData, error: returnsError } = fullRes.error ? await run(LEGACY_COLS) : fullRes
      if (!active) return
      const methodLabel = (m: string | null | undefined) =>
        m === 'credit' ? t('returnsPage.manual.credit')
          : m === 'cash' || m === 'card' || m === 'transfer' ? t(`sales.manual.pay.${m}`)
            : '—'
      const userName = new Map((usersRes.data ?? []).map(u => [u.id as string, (u.full_name as string | null) ?? '']))
      const views = returnsData.map<ReturnView>(r => {
        const manual = isManualReturnSource(r.source) || !r.transaction_id
        const names = Array.from(new Set(r.return_items.map(i => {
          if (i.transaction_items?.product_name) return i.transaction_items.product_name
          const ps = i.product_sizes
          const name = ps?.products?.name
          if (!name) return '—'
          const variant = [sizeLabel(ps?.size), ps?.color].filter(Boolean).join(' · ')
          return variant ? `${name} (${variant})` : name
        })))
        return {
          id: r.id,
          txId: r.transaction_id,
          manual,
          createdAt: r.created_at,
          receipt: r.number ? `#${r.number}` : `#${(r.transaction_id ?? r.id).slice(0, 8).toUpperCase()}`,
          customer: (manual ? r.customers?.full_name : r.transactions?.customer_name) ?? '—',
          products: names.join(', '),
          quantity: r.return_items.reduce((s, i) => s + Number(i.quantity), 0),
          productIds: Array.from(new Set(r.return_items.map(i => i.product_sizes?.product_id).filter((x): x is string => !!x))),
          refund: r.return_items.reduce((s, i) => s + Number(i.refund_amount), 0),
          paymentMethod: manual ? methodLabel(r.refund_method) : r.transactions?.payment_method ?? '—',
          reason: r.reason,
          by: (r.created_by && userName.get(r.created_by)) || '—',
          branch: branchName(r.branch_id) || '—',
        }
      })
      views.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      setRows(views)
      if (!returnsError) writePageCache(cacheKey, views)
      setLoading(false)
    })()
    return () => { active = false }
  }, [activeBranchId, branchName, t, rangeFrom, rangeTo, reloadKey])

  const filtered = useMemo(() => {
    let list = rows
    if (range) {
      list = list.filter(r => {
        const day = localYmd(new Date(r.createdAt))
        return day >= range.from && day <= range.to
      })
    }
    if (search.trim()) {
      const q = search.trim().toLowerCase()
      list = list.filter(r =>
        r.customer.toLowerCase().includes(q) ||
        r.receipt.toLowerCase().includes(q) ||
        r.products.toLowerCase().includes(q) ||
        r.reason.toLowerCase().includes(q),
      )
    }
    return list
  }, [rows, range, search])

  function exportCSV() {
    const headers = [t('returnsPage.date'), t('returnsPage.receipt'), t('returnsPage.customer'), t('returnsPage.products'), t('returnsPage.quantity'), t('returnsPage.refund'), t('returnsPage.payment'), t('returnsPage.reason'), t('returnsPage.by'), ...(showBranchCol ? [t('branches.branchLabel')] : [])]
    const data = filtered.map(r => [formatDateTime(r.createdAt), r.receipt, r.customer, r.products, String(r.quantity), String(r.refund), r.paymentMethod, r.reason, r.by, ...(showBranchCol ? [r.branch] : [])])
    const csv = [headers, ...data].map(r => r.map(csvCell).join(',')).join('\n')
    const blob = new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8;' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `qaytarishlar_${localYmd()}.csv`
    a.click()
    URL.revokeObjectURL(url)
  }

  // Unit label only when every line of the row(s) shares one unit ("2,5 kg").
  const qtyUnit = (list: ReturnView[]) => {
    const labels = new Set(list.flatMap(r => (r.productIds ?? []).map(unitLabelOf)))
    return labels.size === 1 ? ` ${[...labels][0]}` : ''
  }
  const sumQty = (list: ReturnView[]) => `${fmtQty(list.reduce((s, r) => s + r.quantity, 0))}${qtyUnit(list)}`
  const sumRefund = (list: ReturnView[]) => (
    <span className="text-red-600 dark:text-red-400">−{formatPrice(list.reduce((s, r) => s + r.refund, 0))}</span>
  )

  const columns: DataTableColumn<ReturnView>[] = [
    { id: 'date', label: t('returnsPage.date'), render: r => formatDateTime(r.createdAt), sortValue: r => r.createdAt, className: 'tabular-nums' },
    {
      id: 'receipt', label: t('returnsPage.receipt'), sortValue: r => r.receipt, className: 'font-mono text-[12.5px]',
      render: r => r.receipt,
    },
    { id: 'customer', label: t('returnsPage.customer'), render: r => r.customer, sortValue: r => r.customer, maxWidth: 200, className: 'text-gray-900 dark:text-gray-100' },
    ...(showBranchCol ? [{ id: 'branch', label: t('branches.branchLabel'), render: (r: ReturnView) => r.branch, sortValue: (r: ReturnView) => r.branch }] : []),
    { id: 'quantity', label: t('returnsPage.quantity'), align: 'right', render: r => `${fmtQty(r.quantity)}${qtyUnit([r])}`, sortValue: r => r.quantity, className: 'tabular-nums whitespace-nowrap text-gray-900 dark:text-gray-100', sum: sumQty },
    { id: 'refund', label: t('returnsPage.refund'), align: 'right', render: r => `−${formatPrice(r.refund)}`, sortValue: r => r.refund, className: 'tabular-nums font-medium text-red-600 dark:text-red-400', sum: sumRefund },
    { id: 'payment', label: t('returnsPage.payment'), render: r => r.paymentMethod, sortValue: r => r.paymentMethod },
    { id: 'reason', label: t('returnsPage.reason'), render: r => r.reason, sortValue: r => r.reason, maxWidth: 240, className: 'text-gray-500 dark:text-gray-400' },
    { id: 'by', label: t('returnsPage.by'), render: r => r.by, sortValue: r => r.by },
  ]

  const filters: DataTableFilter[] = [
    { id: 'date', label: t('returnsPage.date'), render: () => <DateRangeFilter value={range} onChange={setRange} className="w-full" /> },
    { id: 'search', label: t('dataTable.search'), wide: true, render: () => <FilterSearchInput value={search} onChange={setSearch} placeholder={t('returnsPage.search')} /> },
  ]

  return (
    <div className="space-y-5">
      <h1 className="sr-only">{t('returnsPage.title')}</h1>

      <DataTable
        tableId="returns"
        rows={filtered}
        columns={columns}
        getRowId={r => r.id}
        loading={loading}
        emptyIcon={RotateCcw}
        emptyText={t('returnsPage.empty')}
        onRowClick={r => setOpenReturn(r.id)}
        actions={returnDelete.canEdit ? r => (
          <div className="flex items-center gap-0.5">
            {r.manual && !r.txId && (
              <RowActionButton kind="edit" label={t('docEdit.edit')} onClick={() => router.push(`/qaytarishlar/yangi?edit=${r.id}`)} />
            )}
            <RowActionButton kind="delete" label={t('docEdit.delete')} disabled={returnDelete.busyId === r.id} onClick={() => { void returnDelete.remove(r.id) }} />
          </div>
        ) : undefined}
        selectable
        totals
        resetKey={`${range?.from}|${range?.to}|${search}|${activeBranchId ?? ''}`}
        toolbarLeft={<>
          <ManualReturnButton />
          <button onClick={exportCSV} disabled={filtered.length === 0} className={toolbarExportCls}>
            <Download className="h-4 w-4" /> {t('returnsPage.export')}
          </button>
        </>}
        filters={filters}
        onResetFilters={() => { setRange(null); setSearch('') }}
        filtersActive={!!range || !!search}
      />

      <ReturnDetailDialog returnId={openReturn} onClose={() => setOpenReturn(null)} onOpenSale={id => { setOpenReturn(null); setOpenTx(id) }} />
      <SaleDetailDialog transactionId={openTx} onClose={() => setOpenTx(null)} />
    </div>
  )
}
