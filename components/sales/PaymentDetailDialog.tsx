'use client'

// Compact read-only card of one money movement on /tolovlar: a sale payment,
// a refund or a customer (debt) payment. The data comes from the list row;
// cancelling a customer payment goes through cancel_customer_payment
// (useCancelRetailPayment, owned by the caller).

import { ArrowDownLeft, ArrowUpRight, Receipt } from 'lucide-react'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { useCurrency } from '@/lib/currency/CurrencyContext'
import { formatDateTime } from '@/lib/utils/formatters'
import { cn } from '@/lib/utils'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'

export interface PaymentDetail {
  kind: 'sale' | 'refund' | 'debt'
  /** '#12' (document number) or '—'. */
  number: string
  at: string
  customer: string
  branch: string
  method: string
  /** Signed: refunds are negative. */
  amount: number
  note: string
  createdBy: string
  enteredAt: string | null
  cancelled: boolean
  cancelledAt: string | null
  cancelledBy: string
  cancelNote: string
  /** Sale behind a sale / refund row (opens the receipt). */
  txId: string | null
  saleNo: string | null
  /** Customer payment id (cancel_customer_payment). */
  paymentId: string | null
}

export function PaymentStatusPill({ cancelled, refund }: { cancelled: boolean; refund?: boolean }) {
  const { t } = useLanguage()
  if (refund && !cancelled) return <span className="rounded-full px-2 py-0.5 text-xs font-normal bg-amber-100 text-amber-700 dark:bg-amber-950/40 dark:text-amber-400">{t('settings.shop.tile.refunded')}</span>
  return cancelled
    ? <span className="rounded-full px-2 py-0.5 text-xs font-normal bg-red-100 text-red-700 dark:bg-red-950/40 dark:text-red-400">{t('paymentsPage.statusLabel.cancelled')}</span>
    : <span className="rounded-full px-2 py-0.5 text-xs font-normal bg-green-100 text-green-700 dark:bg-green-950/40 dark:text-green-400">{t('paymentsPage.statusLabel.posted')}</span>
}

function Row({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="flex justify-between gap-4 border-b border-gray-100 dark:border-gray-800 px-3 py-2 last:border-0">
      <span className="shrink-0 text-gray-500 dark:text-gray-400">{label}</span>
      <span className="text-right text-gray-900 dark:text-gray-100">{value}</span>
    </div>
  )
}

export function PaymentDetailDialog({ payment, onClose, onOpenSale, canCancel, onCancel, cancelBusy }: {
  payment: PaymentDetail | null
  onClose: () => void
  onOpenSale: (transactionId: string) => void
  canCancel: boolean
  onCancel: (paymentId: string) => void
  cancelBusy: boolean
}) {
  const { t } = useLanguage()
  const { formatPrice } = useCurrency()
  const p = payment
  const out = (p?.amount ?? 0) < 0

  return (
    <Dialog open={p !== null} onOpenChange={open => { if (!open) onClose() }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            {p?.kind === 'refund' ? t('paymentsPage.detail.refundTitle') : t('paymentsPage.detail.title')} {p && p.number !== '—' ? p.number : ''}
            {p && <PaymentStatusPill cancelled={p.cancelled} />}
          </DialogTitle>
        </DialogHeader>
        {p && (
          <div className="space-y-3 text-sm">
            <div className="flex items-center justify-between rounded-lg bg-gray-50 dark:bg-gray-800/60 px-4 py-3">
              <span className="text-gray-500 dark:text-gray-400">{t('paymentsPage.amount')}</span>
              <span className={cn(
                'inline-flex items-center gap-1 text-xl font-semibold tabular-nums',
                p.cancelled ? 'text-gray-400 dark:text-gray-500 line-through' : out ? 'text-red-600 dark:text-red-400' : 'text-green-600 dark:text-green-400',
              )}>
                {out ? <ArrowUpRight className="h-4 w-4" /> : <ArrowDownLeft className="h-4 w-4" />}
                {out ? `−${formatPrice(-p.amount)}` : formatPrice(p.amount)}
              </span>
            </div>

            <div className="rounded-lg border border-gray-100 dark:border-gray-800">
              <Row label={t('paymentsPage.date')} value={formatDateTime(p.at)} />
              <Row label={t('paymentsPage.customer')} value={p.customer} />
              <Row label={t('paymentsPage.detail.branch')} value={p.branch} />
              <Row label={t('paymentsPage.detail.method')} value={p.method} />
              {p.saleNo && <Row label={t('paymentsPage.receipt')} value={<span className="font-mono text-[12.5px]">{p.saleNo}</span>} />}
              {p.note && <Row label={t('paymentsPage.detail.note')} value={p.note} />}
              <Row label={t('paymentsPage.detail.createdBy')} value={p.createdBy} />
              {p.enteredAt && <Row label={t('paymentsPage.detail.enteredAt')} value={formatDateTime(p.enteredAt)} />}
              {p.cancelled && <>
                {p.cancelledAt && <Row label={t('paymentsPage.detail.cancelledAt')} value={formatDateTime(p.cancelledAt)} />}
                <Row label={t('paymentsPage.detail.cancelledBy')} value={p.cancelledBy || '—'} />
                <Row label={t('paymentsPage.detail.cancelReason')} value={p.cancelNote || '—'} />
              </>}
            </div>

            {(p.txId || (canCancel && p.paymentId && !p.cancelled)) && (
              <div className="flex flex-wrap justify-end gap-2">
                {p.txId && (
                  <button
                    onClick={() => onOpenSale(p.txId!)}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-gray-200 dark:border-gray-700 px-3 py-2 text-[13px] font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors"
                  >
                    <Receipt className="h-3.5 w-3.5 text-gray-400" />
                    {t('paymentsPage.detail.openReceipt')}
                  </button>
                )}
                {canCancel && p.paymentId && !p.cancelled && (
                  <button
                    onClick={() => onCancel(p.paymentId!)}
                    disabled={cancelBusy}
                    className="rounded-lg border border-gray-200 dark:border-gray-700 px-3 py-2 text-[13px] font-medium text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30 transition-colors disabled:opacity-50"
                  >
                    {t('custPay.cancel')}
                  </button>
                )}
              </div>
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}
