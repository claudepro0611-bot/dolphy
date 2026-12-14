'use client'

// Read-only view of one return (POS return of a sale or a manual return from
// /qaytarishlar/yangi): header facts and every returned line. POS returns get
// a button to open the original sale (SaleDetailDialog, owned by the caller).

import { useEffect, useState } from 'react'
import { Loader2, Receipt } from 'lucide-react'
import { createClient } from '@/lib/supabase/client'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { useCurrency } from '@/lib/currency/CurrencyContext'
import { formatDateTime } from '@/lib/utils/formatters'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { useWarehouseScope } from '@/lib/branchStock'
import { isManualReturnSource } from '@/lib/manual-return'
import { Fact, receiptNo } from '@/components/sales/SaleDetailDialog'

interface ReturnRow {
  id: string
  number?: number | null
  reason: string | null
  note?: string | null
  created_at: string
  created_by: string | null
  transaction_id: string | null
  branch_id?: string | null
  source?: string | null
  refund_method?: string | null
  customers?: { full_name: string | null } | null
  transactions: { number?: number | null; customer_name: string | null; payment_method: string | null } | null
  return_items: {
    quantity: number
    refund_amount: number
    transaction_items: { product_name: string | null } | null
    product_sizes?: { size: string | null; color: string | null; products: { name: string | null } | null } | null
  }[]
}

// Same column sets as the list (manual-return columns from migration 20261113000006).
const FULL_COLS = 'id, number, reason, note, created_at, created_by, transaction_id, branch_id, source, refund_method, customers(full_name), transactions(number, customer_name, payment_method), return_items(quantity, refund_amount, transaction_items(product_name), product_sizes(size, color, products(name)))'
const LEGACY_COLS = 'id, reason, created_at, created_by, transaction_id, branch_id, transactions(customer_name, payment_method), return_items(quantity, refund_amount, transaction_items(product_name))'

interface Line { name: string; variant: string; qty: number; amount: number }

interface ReturnView {
  number: string
  txId: string | null
  saleNo: string | null
  at: string
  customer: string
  branchId: string | null
  method: string
  reason: string
  note: string
  by: string
  lines: Line[]
}

const fmtQty = (n: number) => new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 3 }).format(n)

export function ReturnDetailDialog({ returnId, onClose, onOpenSale }: { returnId: string | null; onClose: () => void; onOpenSale: (transactionId: string) => void }) {
  const { t } = useLanguage()
  const { formatPrice } = useCurrency()
  const { branchName } = useWarehouseScope()
  const [view, setView] = useState<ReturnView | null>(null)
  const [loading, setLoading] = useState(false)

  useEffect(() => {
    if (!returnId) { setView(null); return }
    let cancelled = false
    ;(async () => {
      setLoading(true)
      const supabase = createClient()
      const run = (cols: string) => supabase.from('returns').select(cols).eq('id', returnId).maybeSingle() as unknown as PromiseLike<{ data: ReturnRow | null; error: unknown }>
      const full = await run(FULL_COLS)
      const { data: r } = full.error ? await run(LEGACY_COLS) : full
      if (cancelled) return
      if (!r) { setView(null); setLoading(false); return }
      let by = '—'
      if (r.created_by) {
        const { data: u } = await supabase.from('users').select('full_name').eq('id', r.created_by).maybeSingle()
        by = (u?.full_name as string | null | undefined) || '—'
      }
      if (cancelled) return
      const manual = isManualReturnSource(r.source) || !r.transaction_id
      const m = manual ? r.refund_method : r.transactions?.payment_method
      const method = m === 'credit' ? t('returnsPage.manual.credit')
        : m === 'cash' || m === 'card' || m === 'transfer' ? t(`sales.manual.pay.${m}`)
          : m || '—'
      setView({
        number: r.number ? `#${r.number}` : `#${r.id.slice(0, 8).toUpperCase()}`,
        txId: r.transaction_id,
        saleNo: r.transaction_id ? (r.transactions?.number ? `#${r.transactions.number}` : receiptNo(r.transaction_id)) : null,
        at: r.created_at,
        customer: (manual ? r.customers?.full_name : r.transactions?.customer_name) || '—',
        branchId: r.branch_id ?? null,
        method,
        reason: r.reason || '—',
        note: r.note || '',
        by,
        lines: r.return_items.map(i => {
          const ps = i.product_sizes
          return {
            name: i.transaction_items?.product_name || ps?.products?.name || '—',
            variant: [ps?.size, ps?.color].filter(Boolean).join(' · '),
            qty: Number(i.quantity),
            amount: Number(i.refund_amount),
          }
        }),
      })
      setLoading(false)
    })()
    return () => { cancelled = true }
  }, [returnId, t])

  const total = view?.lines.reduce((s, l) => s + l.amount, 0) ?? 0
  const totalQty = view?.lines.reduce((s, l) => s + l.qty, 0) ?? 0

  return (
    <Dialog open={returnId !== null} onOpenChange={open => { if (!open) onClose() }}>
      <DialogContent className="sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>{t('returnsPage.detail.title')} {view?.number ?? ''}</DialogTitle>
        </DialogHeader>

        {loading || !view ? (
          <div className="flex h-48 items-center justify-center">
            {loading ? <Loader2 className="h-5 w-5 animate-spin text-gray-400" /> : <span className="text-sm text-gray-400 dark:text-gray-500">{t('returnsPage.detail.notFound')}</span>}
          </div>
        ) : (
          <div className="space-y-4 text-sm">
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              <Fact label={t('returnsPage.date')} value={formatDateTime(view.at)} />
              <Fact label={t('returnsPage.customer')} value={view.customer} />
              <Fact label={t('returnsPage.detail.branch')} value={branchName(view.branchId) || '—'} />
              <Fact label={t('returnsPage.detail.refundMethod')} value={view.method} />
              <Fact label={t('returnsPage.reason')} value={view.reason} />
              <Fact label={t('returnsPage.detail.createdBy')} value={view.by} />
              {view.saleNo && <Fact label={t('returnsPage.receipt')} value={view.saleNo} className="font-mono" />}
              {view.note && <Fact label={t('returnsPage.detail.note')} value={view.note} />}
            </div>

            <div className="max-h-[45vh] overflow-y-auto rounded-lg border border-gray-100 dark:border-gray-800">
              <table className="w-full text-[13px]">
                <thead className="sticky top-0 bg-white dark:bg-gray-900">
                  <tr className="border-b border-gray-100 dark:border-gray-800 text-gray-500 dark:text-gray-400">
                    <th className="px-3 py-2 text-left font-medium">№</th>
                    <th className="px-3 py-2 text-left font-medium">{t('returnsPage.detail.product')}</th>
                    <th className="px-3 py-2 text-right font-medium">{t('returnsPage.detail.qty')}</th>
                    <th className="px-3 py-2 text-right font-medium">{t('returnsPage.detail.price')}</th>
                    <th className="px-3 py-2 text-right font-medium">{t('returnsPage.detail.lineTotal')}</th>
                  </tr>
                </thead>
                <tbody>
                  {view.lines.map((l, i) => (
                    <tr key={i} className="border-b border-gray-50 dark:border-gray-800/60 last:border-0 align-top">
                      <td className="px-3 py-2 text-gray-400 dark:text-gray-500">{i + 1}</td>
                      <td className="px-3 py-2">
                        <p className="text-gray-900 dark:text-gray-100">{l.name}</p>
                        {l.variant && <p className="text-xs text-gray-400 dark:text-gray-500">{l.variant}</p>}
                      </td>
                      <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap text-gray-700 dark:text-gray-300">{fmtQty(l.qty)}</td>
                      <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap text-gray-700 dark:text-gray-300">{l.qty > 0 ? formatPrice(l.amount / l.qty) : '—'}</td>
                      <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap font-medium text-gray-900 dark:text-gray-100">{formatPrice(l.amount)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3">
              {view.txId ? (
                <button
                  onClick={() => onOpenSale(view.txId!)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-gray-200 dark:border-gray-700 px-3 py-2 text-[13px] font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors"
                >
                  <Receipt className="h-3.5 w-3.5 text-gray-400" />
                  {t('returnsPage.detail.openSale')} {view.saleNo}
                </button>
              ) : <span />}
              <div className="w-full max-w-xs space-y-1.5 sm:w-auto sm:min-w-64">
                <div className="flex justify-between text-gray-500 dark:text-gray-400"><span>{t('returnsPage.quantity')}</span><span className="tabular-nums">{fmtQty(totalQty)}</span></div>
                <div className="flex justify-between border-t border-gray-100 dark:border-gray-800 pt-1.5 font-semibold text-red-600 dark:text-red-400"><span>{t('returnsPage.detail.total')}</span><span className="tabular-nums">−{formatPrice(total)}</span></div>
              </div>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}
