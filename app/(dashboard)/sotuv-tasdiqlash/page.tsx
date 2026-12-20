'use client'

import { useCallback, useEffect, useState } from 'react'
import { Check, X } from 'lucide-react'
import { toast } from '@/lib/toast'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createClient } from '@/lib/supabase/client'
import { untypedRpc } from '@/lib/approvals'
import { useCurrency } from '@/lib/currency/CurrencyContext'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { useSession } from '@/lib/session/SessionContext'
import { Button } from '@/components/ui/button'

// Sales waiting for the owner / admin (module "Sotuvni tasdiqlash"). Nothing
// here is in stock, cash or reports until it is approved.
interface Line { i: number; name: string; size: string | null; color: string | null; unit: string | null; qty: number; price: number; is_gift: boolean }
interface Request {
  id: string; status: 'pending' | 'approved' | 'rejected'; lines: Line[]; total: number; discount: number
  payment_method: string | null; customer_name: string | null; seller_name: string | null; requested_name: string | null
  created_at: string; decided_name: string | null; reason: string | null
}

const DICT = {
  uz: { title: 'Sotuvni tasdiqlash', pending: 'Kutilmoqda', approved: 'Qabul qilingan', rejected: 'Rad etilgan', empty: "Bu yerda sotuv yo'q", seller: 'Sotuvchi', customer: 'Mijoz', discount: 'Chegirma', total: 'Jami', approve: 'Qabul qilish', reject: 'Rad etish', reason: 'Rad etish sababi', confirmReject: 'Rad etishni tasdiqlash', cancel: 'Bekor qilish', done: 'Sotuv qabul qilindi', rejectedDone: 'Sotuv rad etildi', price: 'Narx', gift: "Sovg'a", load: "Yuklab bo'lmadi", badPrice: 'Narxni to\'g\'ri kiriting' },
  ru: { title: 'Подтверждение продаж', pending: 'Ожидают', approved: 'Принятые', rejected: 'Отклонённые', empty: 'Здесь нет продаж', seller: 'Продавец', customer: 'Клиент', discount: 'Скидка', total: 'Итого', approve: 'Принять', reject: 'Отклонить', reason: 'Причина отклонения', confirmReject: 'Подтвердить отклонение', cancel: 'Отмена', done: 'Продажа принята', rejectedDone: 'Продажа отклонена', price: 'Цена', gift: 'Подарок', load: 'Не удалось загрузить', badPrice: 'Укажите корректную цену' },
  en: { title: 'Sale approval', pending: 'Pending', approved: 'Approved', rejected: 'Rejected', empty: 'No sales here', seller: 'Seller', customer: 'Customer', discount: 'Discount', total: 'Total', approve: 'Approve', reject: 'Reject', reason: 'Reason', confirmReject: 'Confirm rejection', cancel: 'Cancel', done: 'Sale approved', rejectedDone: 'Sale rejected', price: 'Price', gift: 'Gift', load: 'Could not load', badPrice: 'Enter a valid price' },
}

const STATUSES = ['pending', 'approved', 'rejected'] as const

function errorText(message: string): string {
  if (/already_decided/.test(message)) return "Bu sotuv bo'yicha qaror allaqachon qabul qilingan"
  if (/Insufficient stock|insufficient_stock/.test(message)) return 'Omborda qoldiq yetarli emas'
  if (/price_required/.test(message)) return 'Narx kiritilmagan'
  if (/period_locked/.test(message)) return 'Davr yopilgan'
  return message
}

export default function SaleApprovalPage() {
  const { language } = useLanguage()
  const tx = DICT[language] ?? DICT.uz
  const { formatPrice } = useCurrency()
  const role = useSession().profile?.role
  const canDecide = role === 'owner' || role === 'admin'
  const [status, setStatus] = useState<Request['status']>('pending')
  const [rows, setRows] = useState<Request[] | null>(null)
  const [prices, setPrices] = useState<Record<string, string>>({})
  const [rejecting, setRejecting] = useState<{ id: string; reason: string } | null>(null)
  const [busy, setBusy] = useState<string | null>(null)

  const load = useCallback(async () => {
    const { data, error } = await (createClient() as unknown as SupabaseClient)
      .from('sale_requests').select('*').eq('status', status).order('created_at', { ascending: false }).limit(100)
    if (error) toast.error(DICT.uz.load)
    setRows((data ?? []) as Request[])
  }, [status])

  useEffect(() => {
    let alive = true
    void (async () => { if (alive) await load() })()
    // New requests appear without a reload.
    const timer = setInterval(() => { void load() }, 20000)
    return () => { alive = false; clearInterval(timer) }
  }, [load])

  const priceOf = (r: Request, l: Line) => prices[`${r.id}:${l.i}`] ?? String(l.price)
  const totalOf = (r: Request) => r.lines.reduce((s, l) => s + (l.is_gift ? 0 : (Number(priceOf(r, l)) - l.price) * l.qty), Number(r.total))

  async function approve(r: Request) {
    const changed = r.lines.filter(l => !l.is_gift && Number(priceOf(r, l)) !== Number(l.price))
    if (changed.some(l => !(Number(priceOf(r, l)) > 0))) { toast.error(tx.badPrice); return }
    setBusy(r.id)
    const { error } = await untypedRpc(createClient(), 'approve_sale_request', {
      p_id: r.id, p_prices: changed.map(l => ({ i: l.i, price: Number(priceOf(r, l)) })),
    })
    setBusy(null)
    if (error) toast.error(errorText(error.message ?? ''))
    else toast.success(tx.done)
    void load()
  }

  async function reject() {
    if (!rejecting) return
    setBusy(rejecting.id)
    const { error } = await untypedRpc(createClient(), 'reject_sale_request', { p_id: rejecting.id, p_reason: rejecting.reason })
    setBusy(null)
    setRejecting(null)
    if (error) toast.error(errorText(error.message ?? ''))
    else toast.success(tx.rejectedDone)
    void load()
  }

  return (
    <div className="space-y-4">
      <h1 className="text-xl font-semibold text-gray-900 dark:text-gray-100">{tx.title}</h1>
      <div className="inline-flex gap-1 rounded-xl bg-gray-100 p-1 dark:bg-gray-800">
        {STATUSES.map(s => (
          <button key={s} type="button" onClick={() => { setRows(null); setStatus(s) }}
            className={`rounded-lg px-4 py-2 text-sm font-medium transition-colors ${status === s ? 'border border-gray-100 bg-white text-gray-900 shadow-sm dark:border-gray-700 dark:bg-gray-900 dark:text-gray-100' : 'border border-transparent text-gray-600 dark:text-gray-400'}`}>
            {tx[s]}
          </button>
        ))}
      </div>

      {rows !== null && rows.length === 0 && <p className="py-12 text-center text-sm text-gray-400">{tx.empty}</p>}

      <div className="grid gap-3 xl:grid-cols-2">
        {(rows ?? []).map(r => (
          <div key={r.id} className="rounded-xl border border-gray-100 bg-white p-4 shadow-sm dark:border-gray-800 dark:bg-gray-900">
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="text-sm font-medium text-gray-900 dark:text-gray-100">{tx.seller}: {r.seller_name ?? r.requested_name ?? '—'}</p>
                <p className="text-xs text-gray-500 dark:text-gray-400">
                  {new Date(r.created_at).toLocaleString('uz-UZ')} · {tx.customer}: {r.customer_name || '—'} · {r.payment_method}
                </p>
              </div>
              <span className={`rounded-full px-2 py-0.5 text-xs ${r.status === 'pending' ? 'bg-amber-100 text-amber-700' : r.status === 'approved' ? 'bg-green-100 text-green-700' : 'bg-red-100 text-red-700'}`}>{tx[r.status]}</span>
            </div>

            <div className="mt-3 divide-y divide-gray-100 dark:divide-gray-800">
              {r.lines.map(l => (
                <div key={l.i} className="flex items-center justify-between gap-3 py-2">
                  <div className="min-w-0">
                    <p className="truncate text-sm text-gray-900 dark:text-gray-100">{l.name}</p>
                    <p className="text-xs text-gray-500 dark:text-gray-400">
                      {[l.color, l.size === '-' ? '' : l.size].filter(Boolean).join(' · ')} · {l.qty} {l.unit ?? ''}
                    </p>
                  </div>
                  {l.is_gift ? <span className="text-xs text-gray-500">{tx.gift}</span>
                    : r.status === 'pending' && canDecide ? (
                      <input inputMode="decimal" aria-label={tx.price} value={priceOf(r, l)}
                        onChange={e => setPrices(p => ({ ...p, [`${r.id}:${l.i}`]: e.target.value.replace(',', '.').replace(/[^\d.]/g, '') }))}
                        className="w-28 shrink-0 rounded-lg border border-gray-200 bg-white px-2 py-1.5 text-right text-sm tabular-nums outline-none focus:border-gray-400 dark:border-gray-700 dark:bg-gray-900 dark:focus:border-gray-500" />
                    ) : <span className="shrink-0 text-sm tabular-nums text-gray-700 dark:text-gray-300">{formatPrice(l.price)}</span>}
                </div>
              ))}
            </div>

            <div className="mt-2 flex items-center justify-between border-t border-gray-100 pt-3 dark:border-gray-800">
              <span className="text-xs text-gray-500">{Number(r.discount) > 0 ? `${tx.discount}: ${formatPrice(Number(r.discount))}` : ''}</span>
              <span className="text-sm font-semibold tabular-nums text-gray-900 dark:text-gray-100">{tx.total}: {formatPrice(r.status === 'pending' ? totalOf(r) : Number(r.total))}</span>
            </div>
            {r.status !== 'pending' && (
              <p className="mt-1 text-xs text-gray-500">{r.decided_name}{r.reason ? ` · ${r.reason}` : ''}</p>
            )}

            {r.status === 'pending' && canDecide && (rejecting?.id === r.id ? (
              <div className="mt-3 space-y-2">
                <input autoFocus placeholder={tx.reason} value={rejecting.reason} onChange={e => setRejecting({ id: r.id, reason: e.target.value })}
                  className="w-full rounded-lg border border-gray-200 bg-white px-3 py-2 text-sm outline-none focus:border-gray-400 dark:border-gray-700 dark:bg-gray-900" />
                <div className="flex justify-end gap-2">
                  <Button variant="outline" onClick={() => setRejecting(null)}>{tx.cancel}</Button>
                  <Button variant="destructive" onClick={() => { void reject() }} disabled={busy === r.id}>{tx.confirmReject}</Button>
                </div>
              </div>
            ) : (
              <div className="mt-3 flex justify-end gap-2">
                <Button variant="outline" onClick={() => setRejecting({ id: r.id, reason: '' })} disabled={busy !== null}><X className="h-4 w-4" />{tx.reject}</Button>
                <Button onClick={() => { void approve(r) }} disabled={busy !== null} loading={busy === r.id} className="bg-slate-900 text-white hover:bg-slate-800"><Check className="h-4 w-4" />{tx.approve}</Button>
              </div>
            ))}
          </div>
        ))}
      </div>
    </div>
  )
}
