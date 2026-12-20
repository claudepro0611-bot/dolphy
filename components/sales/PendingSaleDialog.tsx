'use client'

import { useState } from 'react'
import { Check, X } from 'lucide-react'
import { toast } from '@/lib/toast'
import { createClient } from '@/lib/supabase/client'
import { untypedRpc } from '@/lib/approvals'
import { useCurrency } from '@/lib/currency/CurrencyContext'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { useSaleSuppliers } from '@/components/sales/SupplierLines'
import { useSession } from '@/lib/session/SessionContext'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'

// A sale waiting for the owner / admin (module "Sotuvni tasdiqlash"), opened
// from its row in Sotuvlar. Not in stock, cash or reports until approved.
interface Line { i: number; name: string; size: string | null; color: string | null; unit: string | null; qty: number; price: number; is_gift: boolean }
export interface SaleRequest {
  id: string; status: 'pending' | 'approved' | 'rejected'; lines: Line[]; total: number; discount: number
  payment_method: string | null; customer_name: string | null; seller_name: string | null; requested_name: string | null
  created_at: string; decided_name: string | null; reason: string | null
  data?: { items?: { supplier_id?: string; supplier_price?: number }[] }
}

const DICT = {
  uz: { title: 'Sotuvni tasdiqlash',seller: 'Sotuvchi', customer: 'Mijoz', discount: 'Chegirma', total: 'Jami', approve: 'Qabul qilish', reject: 'Rad etish', reason: 'Rad etish sababi', confirmReject: 'Rad etishni tasdiqlash', cancel: 'Bekor qilish', done: 'Sotuv qabul qilindi', rejectedDone: 'Sotuv rad etildi', price: 'Narx', gift: "Sovg'a", badPrice: 'Narxni to\'g\'ri kiriting' },
  ru: { title: 'Подтверждение продаж',seller: 'Продавец', customer: 'Клиент', discount: 'Скидка', total: 'Итого', approve: 'Принять', reject: 'Отклонить', reason: 'Причина отклонения', confirmReject: 'Подтвердить отклонение', cancel: 'Отмена', done: 'Продажа принята', rejectedDone: 'Продажа отклонена', price: 'Цена', gift: 'Подарок', badPrice: 'Укажите корректную цену' },
  en: { title: 'Sale approval',seller: 'Seller', customer: 'Customer', discount: 'Discount', total: 'Total', approve: 'Approve', reject: 'Reject', reason: 'Reason', confirmReject: 'Confirm rejection', cancel: 'Cancel', done: 'Sale approved', rejectedDone: 'Sale rejected', price: 'Price', gift: 'Gift', badPrice: 'Enter a valid price' },
}

function errorText(message: string): string {
  if (/already_decided/.test(message)) return "Bu sotuv bo'yicha qaror allaqachon qabul qilingan"
  if (/Insufficient stock|insufficient_stock/.test(message)) return 'Omborda qoldiq yetarli emas'
  if (/price_required/.test(message)) return 'Narx kiritilmagan'
  if (/period_locked/.test(message)) return 'Davr yopilgan'
  return message
}

export function PendingSaleDialog({ request: r, onClose, onDone }: { request: SaleRequest | null; onClose: () => void; onDone: () => void }) {
  const { language } = useLanguage()
  const tx = DICT[language] ?? DICT.uz
  const { formatPrice } = useCurrency()
  const role = useSession().profile?.role
  const canDecide = role === 'owner' || role === 'admin'
  const [prices, setPrices] = useState<Record<string, string>>({})
  const [reason, setReason] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const suppliers = useSaleSuppliers()

  if (!r) return null
  const supplierOf = (i: number) => {
    const it = r.data?.items?.[i]
    return it?.supplier_id ? `${suppliers.find(s => s.id === it.supplier_id)?.name ?? ''} · ${formatPrice(Number(it.supplier_price))}` : ''
  }
  const priceOf = (l: Line) => prices[`${r.id}:${l.i}`] ?? String(l.price)
  const total = r.lines.reduce((s, l) => s + (l.is_gift ? 0 : (Number(priceOf(l)) - l.price) * l.qty), Number(r.total))
  const close = () => { setPrices({}); setReason(null); onClose() }

  async function decide(fn: 'approve_sale_request' | 'reject_sale_request', args: Record<string, unknown>, done: string) {
    setBusy(true)
    const { error } = await untypedRpc(createClient(), fn, args)
    setBusy(false)
    if (error) toast.error(errorText(error.message ?? ''))
    else { toast.success(done); close() }
    onDone()
  }

  function approve() {
    if (!r) return
    const changed = r.lines.filter(l => !l.is_gift && Number(priceOf(l)) !== Number(l.price))
    if (changed.some(l => !(Number(priceOf(l)) > 0))) { toast.error(tx.badPrice); return }
    void decide('approve_sale_request', { p_id: r.id, p_prices: changed.map(l => ({ i: l.i, price: Number(priceOf(l)) })) }, tx.done)
  }

  return (
    <Dialog open onOpenChange={open => { if (!open) close() }}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg">
        <DialogHeader><DialogTitle>{tx.title}</DialogTitle></DialogHeader>
        <p className="text-xs text-gray-500 dark:text-gray-400">
          {tx.seller}: {r.seller_name ?? r.requested_name ?? '—'} · {tx.customer}: {r.customer_name || '—'} · {r.payment_method}
        </p>
        <div className="divide-y divide-gray-100 dark:divide-gray-800">
          {r.lines.map(l => (
            <div key={l.i} className="flex items-center justify-between gap-3 py-2">
              <div className="min-w-0">
                <p className="truncate text-sm text-gray-900 dark:text-gray-100">{l.name}</p>
                <p className="text-xs text-gray-500 dark:text-gray-400">
                  {[l.color, l.size === '-' ? '' : l.size].filter(Boolean).join(' · ')} · {l.qty} {l.unit ?? ''}
                </p>
                {supplierOf(l.i) && <p className="text-xs text-amber-700 dark:text-amber-400">{supplierOf(l.i)}</p>}
              </div>
              {l.is_gift ? <span className="text-xs text-gray-500">{tx.gift}</span>
                : canDecide ? (
                  <input inputMode="decimal" aria-label={tx.price} value={priceOf(l)}
                    onChange={e => setPrices(p => ({ ...p, [`${r.id}:${l.i}`]: e.target.value.replace(',', '.').replace(/[^\d.]/g, '') }))}
                    className="w-28 shrink-0 rounded-lg border border-gray-200 bg-white px-2 py-1.5 text-right text-sm tabular-nums outline-none focus:border-gray-400 dark:border-gray-700 dark:bg-gray-900 dark:focus:border-gray-500" />
                ) : <span className="shrink-0 text-sm tabular-nums text-gray-700 dark:text-gray-300">{formatPrice(l.price)}</span>}
            </div>
          ))}
        </div>
        <div className="flex items-center justify-between border-t border-gray-100 pt-3 dark:border-gray-800">
          <span className="text-xs text-gray-500">{Number(r.discount) > 0 ? `${tx.discount}: ${formatPrice(Number(r.discount))}` : ''}</span>
          <span className="text-sm font-semibold tabular-nums text-gray-900 dark:text-gray-100">{tx.total}: {formatPrice(total)}</span>
        </div>
        {canDecide && (reason !== null ? (
          <div className="space-y-2">
            <input autoFocus placeholder={tx.reason} value={reason} onChange={e => setReason(e.target.value)}
              className="w-full rounded-lg border border-gray-200 bg-white px-3 py-2 text-sm outline-none focus:border-gray-400 dark:border-gray-700 dark:bg-gray-900" />
            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={() => setReason(null)}>{tx.cancel}</Button>
              <Button variant="destructive" disabled={busy} onClick={() => { void decide('reject_sale_request', { p_id: r.id, p_reason: reason }, tx.rejectedDone) }}>{tx.confirmReject}</Button>
            </div>
          </div>
        ) : (
          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={() => setReason('')} disabled={busy}><X className="h-4 w-4" />{tx.reject}</Button>
            <Button onClick={approve} loading={busy} className="bg-slate-900 text-white hover:bg-slate-800"><Check className="h-4 w-4" />{tx.approve}</Button>
          </div>
        ))}
      </DialogContent>
    </Dialog>
  )
}
