'use client'

// Read-only cards for the supplier documents, same look as the customer side
// (ReturnDetailDialog / PaymentDetailDialog): a supplier return with its lines
// and a supplier payment. Data comes from the list row; deleting is owned by
// the caller (delete_supplier_return / delete_supplier_payment).

import Link from 'next/link'
import { ArrowUpRight, Pencil, Trash2, Truck } from 'lucide-react'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { useCurrency } from '@/lib/currency/CurrencyContext'
import { formatDate, formatDateTime } from '@/lib/utils/formatters'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Fact } from '@/components/sales/SaleDetailDialog'

const fmtQty = (n: number) => new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 3 }).format(n)

const secondaryBtnCls = 'inline-flex items-center gap-1.5 rounded-lg border border-gray-200 dark:border-gray-700 px-3 py-2 text-[13px] font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors'
const deleteBtnCls = 'inline-flex items-center gap-1.5 rounded-lg border border-gray-200 dark:border-gray-700 px-3 py-2 text-[13px] font-medium text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30 transition-colors disabled:opacity-50'

export interface SupplierReturnDetail {
  number: string
  date: string
  supplierId: string
  supplier: string
  warehouse: string
  note: string
  createdBy: string
  /** `unit`: products.unit label ("kg"), shown after the quantity. */
  lines: { id: string; name: string; variant: string; qty: number; price: number; unit?: string }[]
}

export function SupplierReturnDetailDialog({ data, onClose, onDelete, deleting }: {
  data: SupplierReturnDetail | null
  onClose: () => void
  onDelete?: () => void
  deleting?: boolean
}) {
  const { t } = useLanguage()
  const { formatPrice } = useCurrency()
  const total = data?.lines.reduce((s, l) => s + l.qty * l.price, 0) ?? 0
  const totalQty = data?.lines.reduce((s, l) => s + l.qty, 0) ?? 0

  return (
    <Dialog open={data !== null} onOpenChange={open => { if (!open) onClose() }}>
      <DialogContent className="sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>{t('suppliersPage.returnDetailTitle')} {data?.number ?? ''}</DialogTitle>
        </DialogHeader>
        {data && (
          <div className="space-y-4 text-sm">
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              <Fact label={t('suppliersPage.date')} value={formatDate(data.date)} />
              <Fact label={t('suppliersPage.supplier')} value={data.supplier} />
              <Fact label={t('suppliersPage.warehouse')} value={data.warehouse} />
              <Fact label={t('suppliersPage.by')} value={data.createdBy || '—'} />
              {data.note && <Fact label={t('suppliersPage.note')} value={data.note} className="sm:col-span-4" />}
            </div>

            <div className="max-h-[45vh] overflow-y-auto rounded-lg border border-gray-100 dark:border-gray-800">
              <table className="w-full text-[13px]">
                <thead className="sticky top-0 bg-white dark:bg-gray-900">
                  <tr className="border-b border-gray-100 dark:border-gray-800 text-gray-500 dark:text-gray-400">
                    <th className="px-3 py-2 text-left font-medium">№</th>
                    <th className="px-3 py-2 text-left font-medium">{t('suppliersPage.product')}</th>
                    <th className="px-3 py-2 text-right font-medium">{t('suppliersPage.qty')}</th>
                    <th className="px-3 py-2 text-right font-medium">{t('suppliersPage.price')}</th>
                    <th className="px-3 py-2 text-right font-medium">{t('suppliersPage.sum')}</th>
                  </tr>
                </thead>
                <tbody>
                  {data.lines.map((l, i) => (
                    <tr key={l.id} className="border-b border-gray-50 dark:border-gray-800/60 last:border-0 align-top">
                      <td className="px-3 py-2 text-gray-400 dark:text-gray-500">{i + 1}</td>
                      <td className="px-3 py-2">
                        <p className="text-gray-900 dark:text-gray-100">{l.name}</p>
                        {l.variant && <p className="text-xs text-gray-400 dark:text-gray-500">{l.variant}</p>}
                      </td>
                      <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap text-gray-700 dark:text-gray-300">{fmtQty(l.qty)}{l.unit ? ` ${l.unit}` : ''}</td>
                      <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap text-gray-700 dark:text-gray-300">{formatPrice(l.price)}</td>
                      <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap font-medium text-gray-900 dark:text-gray-100">{formatPrice(l.qty * l.price)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap gap-2">
                <Link href={`/yetkazuvchilar/${data.supplierId}`} className={secondaryBtnCls}>
                  <Truck className="h-3.5 w-3.5 text-gray-400" /> {t('suppliersPage.openSupplier')}
                </Link>
                {onDelete && (
                  <button type="button" onClick={onDelete} disabled={deleting} className={deleteBtnCls}>
                    <Trash2 className="h-3.5 w-3.5" /> {t('suppliersPage.delete')}
                  </button>
                )}
              </div>
              <div className="w-full max-w-xs space-y-1.5 sm:w-auto sm:min-w-64">
                <div className="flex justify-between text-gray-500 dark:text-gray-400"><span>{t('suppliersPage.qty')}</span><span className="tabular-nums">{fmtQty(totalQty)}</span></div>
                <div className="flex justify-between border-t border-gray-100 dark:border-gray-800 pt-1.5 font-semibold text-gray-900 dark:text-gray-100"><span>{t('reportsKit.total')}</span><span className="tabular-nums">{formatPrice(total)}</span></div>
              </div>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}

export interface SupplierPaymentDetail {
  date: string
  createdAt: string | null
  supplierId: string
  supplier: string
  method: string
  amount: number
  note: string
  createdBy: string
}

function Row({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="flex justify-between gap-4 border-b border-gray-100 dark:border-gray-800 px-3 py-2 last:border-0">
      <span className="shrink-0 text-gray-500 dark:text-gray-400">{label}</span>
      <span className="text-right text-gray-900 dark:text-gray-100">{value}</span>
    </div>
  )
}

export function SupplierPaymentDetailDialog({ data, onClose, onDelete, onEdit, deleting }: {
  data: SupplierPaymentDetail | null
  onClose: () => void
  onDelete?: () => void
  onEdit?: () => void
  deleting?: boolean
}) {
  const { t } = useLanguage()
  const { formatPrice } = useCurrency()

  return (
    <Dialog open={data !== null} onOpenChange={open => { if (!open) onClose() }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t('suppliersPage.paymentDetailTitle')}</DialogTitle>
        </DialogHeader>
        {data && (
          <div className="space-y-3 text-sm">
            <div className="flex items-center justify-between rounded-lg bg-gray-50 dark:bg-gray-800/60 px-4 py-3">
              <span className="text-gray-500 dark:text-gray-400">{t('suppliersPage.amount')}</span>
              <span className="inline-flex items-center gap-1 text-xl font-semibold tabular-nums text-red-600 dark:text-red-400">
                <ArrowUpRight className="h-4 w-4" /> {formatPrice(data.amount)}
              </span>
            </div>

            <div className="rounded-lg border border-gray-100 dark:border-gray-800">
              <Row label={t('suppliersPage.date')} value={formatDate(data.date)} />
              <Row label={t('suppliersPage.supplier')} value={data.supplier} />
              <Row label={t('suppliersPage.method')} value={data.method} />
              {data.note && <Row label={t('suppliersPage.note')} value={data.note} />}
              <Row label={t('suppliersPage.by')} value={data.createdBy || '—'} />
              {data.createdAt && <Row label={t('paymentsPage.detail.enteredAt')} value={formatDateTime(data.createdAt)} />}
            </div>

            <div className="flex flex-wrap justify-end gap-2">
              <Link href={`/yetkazuvchilar/${data.supplierId}`} className={secondaryBtnCls}>
                <Truck className="h-3.5 w-3.5 text-gray-400" /> {t('suppliersPage.openSupplier')}
              </Link>
              {onEdit && (
                <button type="button" onClick={onEdit} className={secondaryBtnCls}>
                  <Pencil className="h-3.5 w-3.5 text-gray-400" /> {t('docEdit.edit')}
                </button>
              )}
              {onDelete && (
                <button type="button" onClick={onDelete} disabled={deleting} className={deleteBtnCls}>
                  <Trash2 className="h-3.5 w-3.5" /> {t('suppliersPage.delete')}
                </button>
              )}
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}
