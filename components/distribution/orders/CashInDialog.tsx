'use client'

// SD "Приход в кассу" (group action of the orders list / the order card): the
// unpaid remainder of shipped / delivered sale orders, one payment per order
// (dist_record_payment with order_id). Admins pick a cashbox and the payments
// are posted at once; others may leave it empty -> pending until approved.

import { useEffect, useState } from 'react'
import { Loader2 } from 'lucide-react'
import { toast } from '@/lib/toast'
import { cn } from '@/lib/utils'
import { createClient } from '@/lib/supabase/client'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { useCurrency } from '@/lib/currency/CurrencyContext'
import { useDistError } from '@/lib/dist/i18n'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { NumField, useDistRole } from '@/components/distribution/kit'
import { db, fetchCashboxes, tashkentToday, type DistCashbox } from '@/lib/distribution'
import { brandBtnCls, fieldCls } from './parts'
import { useOrdersDict } from './strings'
import { DateInput } from '@/components/ui/date-input'

export interface CashInOrder { id: string; number: number; clientId: string; clientName: string; remaining: number; expeditorId: string | null }
type Method = 'cash' | 'card' | 'transfer'

export function CashInDialog({ orders, onClose, onDone }: { orders: CashInOrder[] | null; onClose: () => void; onDone: () => void }) {
  const { t } = useLanguage()
  const d = useOrdersDict()
  const err = useDistError()
  const { isAdmin } = useDistRole()
  const { formatPrice } = useCurrency()
  const [cashboxes, setCashboxes] = useState<DistCashbox[]>([])
  const [amounts, setAmounts] = useState<Map<string, number | null>>(new Map())
  const [method, setMethod] = useState<Method>('cash')
  const [date, setDate] = useState(tashkentToday())
  const [cashbox, setCashbox] = useState('')
  const [note, setNote] = useState('')
  const [saving, setSaving] = useState(false)
  const [errors, setErrors] = useState<string[]>([])
  const open = orders !== null

  useEffect(() => {
    if (!orders) return
    setAmounts(new Map(orders.map(o => [o.id, o.remaining])))
    setMethod('cash'); setDate(tashkentToday()); setNote(''); setErrors([])
    let alive = true
    void fetchCashboxes(createClient()).then(list => {
      if (!alive) return
      const live = list.filter(c => c.isActive)
      setCashboxes(live)
      setCashbox(isAdmin && live.length === 1 ? live[0].id : '')
    })
    return () => { alive = false }
  }, [orders, isAdmin])

  const list = orders ?? []
  const amountOf = (o: CashInOrder) => amounts.get(o.id) ?? 0
  const overOne = (o: CashInOrder) => amountOf(o) > o.remaining + 0.001
  const toPay = list.filter(o => amountOf(o) > 0)
  const sum = toPay.reduce((a, o) => a + amountOf(o), 0)
  const reason = list.length === 0 ? d.cashInEmpty
    : list.some(overOne) ? d.overRemaining
    : isAdmin && !cashbox ? d.needCashbox
    : toPay.length === 0 ? d.amount
    : ''

  async function submit() {
    if (reason) { toast.error(reason); return }
    setSaving(true); setErrors([])
    const s = createClient()
    let posted = 0, pending = 0
    const failed: string[] = []
    const done: string[] = []
    for (const o of toPay) {
      const { data, error } = await db(s).rpc('dist_record_payment', {
        p_data: {
          client_id: o.clientId, order_id: o.id, amount: amountOf(o), method, pay_date: date, cashbox_id: cashbox || null,
          note: note.trim() || null, ...(isAdmin && o.expeditorId ? { collector_id: o.expeditorId } : {}),
        },
      })
      if (error) { failed.push(`№${o.number}: ${err(error)}`); continue }
      done.push(o.id)
      if ((data as { status?: string } | null)?.status === 'approved') posted++
      else pending++
    }
    setSaving(false)
    if (posted > 0) toast.success(d.paymentsDone.replace('{n}', String(posted)))
    if (pending > 0) toast.success(d.paymentsPending.replace('{n}', String(pending)))
    if (posted + pending > 0) onDone()
    if (failed.length > 0) {
      // Recorded ones are cleared so a retry does not pay them twice.
      setAmounts(prev => { const n = new Map(prev); for (const id of done) n.set(id, null); return n })
      setErrors(failed)
    }
    else onClose()
  }

  const cell = 'border-b border-gray-200 dark:border-gray-700 px-3 py-2'
  return (
    <Dialog open={open} onOpenChange={o => { if (!o && !saving) onClose() }}>
      <DialogContent showCloseButton={false} className="gap-4 rounded p-5 sm:max-w-3xl">
        <DialogHeader><DialogTitle className="text-lg font-medium text-gray-900 dark:text-gray-100">{d.cashIn}</DialogTitle></DialogHeader>
        {list.length === 0 ? (
          <p className="text-sm text-gray-600 dark:text-gray-300">{d.cashInEmpty}</p>
        ) : (
          <>
            <div className="max-h-[45vh] overflow-auto rounded border border-gray-200 dark:border-gray-700">
              <table className="w-full border-collapse text-sm text-gray-800 dark:text-gray-200">
                <thead>
                  <tr className="bg-gray-50 dark:bg-gray-800/60 text-left font-bold text-gray-900 dark:text-gray-100">
                    <th className={cell}>{d.order}</th>
                    <th className={cell}>{d.client}</th>
                    <th className={cn(cell, 'text-right')}>{d.remaining}</th>
                    <th className={cn(cell, 'w-44 text-right')}>{d.amount}</th>
                  </tr>
                </thead>
                <tbody>
                  {list.map(o => (
                    <tr key={o.id}>
                      <td className={cn(cell, 'whitespace-nowrap')}>№{o.number}</td>
                      <td className={cell}>{o.clientName}</td>
                      <td className={cn(cell, 'whitespace-nowrap text-right tabular-nums')}>{formatPrice(o.remaining)}</td>
                      <td className={cell}>
                        <NumField value={amounts.get(o.id) ?? null} onChange={v => setAmounts(prev => new Map(prev).set(o.id, v))}
                          className={cn('h-9 text-right', overOne(o) && 'border-red-500 text-red-600 dark:border-red-500 dark:text-red-400')} />
                      </td>
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  <tr className="bg-gray-50 dark:bg-gray-800/60 font-bold text-gray-900 dark:text-gray-100">
                    <td className="px-3 py-2" colSpan={3}>{t('dist.sd.form.total')}</td>
                    <td className="whitespace-nowrap px-3 py-2 text-right tabular-nums">{formatPrice(sum)}</td>
                  </tr>
                </tfoot>
              </table>
            </div>
            <div className="grid gap-3 sm:grid-cols-3">
              <label className="space-y-1 text-xs text-gray-500 dark:text-gray-400">
                <span>{d.method}</span>
                <select value={method} onChange={e => setMethod(e.target.value as Method)} className={fieldCls}>
                  <option value="cash">{d.cash}</option>
                  <option value="card">{d.card}</option>
                  <option value="transfer">{d.transfer}</option>
                </select>
              </label>
              <label className="space-y-1 text-xs text-gray-500 dark:text-gray-400">
                <span>{d.payDate}</span>
                <DateInput value={date} max={tashkentToday()} onChange={e => setDate(e.target.value || tashkentToday())} className={fieldCls} />
              </label>
              <label className="space-y-1 text-xs text-gray-500 dark:text-gray-400">
                <span>{isAdmin ? d.cashbox : d.cashboxOptional}{isAdmin && <span className="text-red-500"> *</span>}</span>
                <select value={cashbox} onChange={e => setCashbox(e.target.value)} className={fieldCls}>
                  <option value="">—</option>
                  {cashboxes.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
                </select>
              </label>
            </div>
            <input value={note} onChange={e => setNote(e.target.value)} maxLength={500} placeholder={d.note} className={fieldCls} />
            {!isAdmin && <p className="text-xs text-gray-500 dark:text-gray-400">{d.pendingHint}</p>}
          </>
        )}
        {errors.length > 0 && (
          <div className="rounded bg-amber-100 dark:bg-amber-500/10 px-4 py-3 text-sm text-amber-900 dark:text-amber-200">
            <p className="font-semibold">{d.paymentsFailed}</p>
            {errors.map((x, i) => <p key={i}>{x}</p>)}
          </div>
        )}
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} disabled={saving} className="h-9 rounded border border-gray-300 dark:border-gray-700 px-3 text-sm font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800">{t('common.cancel')}</button>
          {list.length > 0 && (
            <button type="button" onClick={() => { void submit() }} disabled={saving || !!reason} title={reason || undefined} className={brandBtnCls}>
              {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}{d.cashIn}
            </button>
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}
