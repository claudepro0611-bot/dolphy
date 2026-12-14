'use client'

// Client action dialogs: payment (dist_record_payment), visit (dist_record_visit),
// opening balance (dist_set_client_opening). Mount each with a `key` so its
// state starts fresh every time it opens.

import { useEffect, useState } from 'react'
import { Loader2, MapPin } from 'lucide-react'
import { toast } from '@/lib/toast'
import { createClient } from '@/lib/supabase/client'
import { db, fmtMoney, tashkentToday, type DistCashbox, type DistRef } from '@/lib/distribution'
import { useDict, useDistError } from '@/lib/dist/i18n'
import { Field, Modal, NumField, Select, btnOutline, btnPrimary, inputCls, textareaCls } from '@/components/distribution/kit'
import { S } from './strings'
import { getPosition, type ClientOrder, type VisitResult } from './data'
import { DateInput } from '@/components/ui/date-input'

export function PaymentDialog({ open, onClose, onSaved, clientId, clientName, isAdmin, cashboxes, orders }: {
  open: boolean; onClose: () => void; onSaved: () => void
  clientId: string; clientName: string; isAdmin: boolean
  cashboxes: DistCashbox[]
  /** This client's orders; only shipped / delivered sales with an unpaid rest are offered. */
  orders: ClientOrder[]
}) {
  const d = useDict(S)
  const err = useDistError()
  const boxes = cashboxes.filter(b => b.isActive)
  const [amount, setAmount] = useState<number | null>(null)
  const [method, setMethod] = useState<'cash' | 'card' | 'transfer'>('cash')
  const [date, setDate] = useState(tashkentToday())
  const [cashbox, setCashbox] = useState(isAdmin ? boxes.find(b => b.kind === 'cash')?.id ?? boxes[0]?.id ?? '' : '')
  const [orderId, setOrderId] = useState('')
  const [note, setNote] = useState('')
  const [saving, setSaving] = useState(false)
  const open_ = orders.filter(o => o.orderType === 'sale' && (o.status === 'shipped' || o.status === 'delivered') && o.total - o.paid > 0.005)

  function pickOrder(id: string) {
    setOrderId(id)
    const o = open_.find(x => x.id === id)
    if (o && amount === null) setAmount(Math.round((o.total - o.paid) * 100) / 100)
  }

  async function save() {
    if (!amount || amount <= 0) { toast.error(d.required); return }
    setSaving(true)
    const { data, error } = await db(createClient()).rpc('dist_record_payment', {
      p_data: { client_id: clientId, amount, method, pay_date: date, cashbox_id: cashbox || null, order_id: orderId || null, note },
    })
    setSaving(false)
    if (error) { toast.error(err(error)); return }
    toast.success((data as { status?: string } | null)?.status === 'approved' ? d.paymentSaved : d.paymentPending)
    onSaved()
  }

  return (
    <Modal open={open} onClose={onClose} title={`${d.takePayment} · ${clientName}`}
      footer={<>
        <button type="button" className={btnOutline} onClick={onClose}>{d.cancel}</button>
        <button type="button" className={btnPrimary} onClick={save} disabled={saving}>{saving && <Loader2 className="h-4 w-4 animate-spin" />}{d.save}</button>
      </>}>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field label={d.amount} required><NumField value={amount} onChange={setAmount} autoFocus /></Field>
        <Field label={d.date}><DateInput value={date} onChange={e => setDate(e.target.value)} className={inputCls} /></Field>
        <Field label={d.method}>
          <Select value={method} onChange={v => setMethod(v as typeof method)} options={[{ value: 'cash', label: d.cash }, { value: 'card', label: d.cardM }, { value: 'transfer', label: d.transfer }]} />
        </Field>
        <Field label={d.cashbox} hint={cashbox ? undefined : d.cashboxPending}>
          <Select value={cashbox} onChange={setCashbox} placeholder={d.none} disabled={!isAdmin} options={boxes.map(b => ({ value: b.id, label: b.name }))} />
        </Field>
        <Field label={d.order} className="sm:col-span-2">
          <Select value={orderId} onChange={pickOrder} placeholder={d.noOrder}
            options={open_.map(o => ({ value: o.id, label: `#${o.number} · ${o.shipDate ?? o.orderDate} · ${d.left}: ${fmtMoney(o.total - o.paid)}` }))} />
        </Field>
        <Field label={d.note} className="sm:col-span-2"><textarea value={note} onChange={e => setNote(e.target.value)} className={textareaCls} maxLength={500} /></Field>
      </div>
    </Modal>
  )
}

export function VisitDialog({ open, onClose, onSaved, clientId, clientName, reasons, date, agentId }: {
  open: boolean; onClose: () => void; onSaved: () => void
  clientId: string; clientName: string; reasons: DistRef[]
  /** Visit date (default today). */
  date?: string
  /** Admins may record a visit for another agent (ignored by the DB for others). */
  agentId?: string | null
}) {
  const d = useDict(S)
  const err = useDistError()
  const [result, setResult] = useState<Exclude<VisitResult, 'order'>>('no_order')
  const [reasonId, setReasonId] = useState('')
  const [note, setNote] = useState('')
  const [pos, setPos] = useState<{ lat: number; lng: number } | null>(null)
  const [locating, setLocating] = useState(true)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    let live = true
    void getPosition(8000).then(p => { if (live) { setPos(p); setLocating(false) } })
    return () => { live = false }
  }, [])

  async function save() {
    setSaving(true)
    const { error } = await db(createClient()).rpc('dist_record_visit', {
      p_data: { client_id: clientId, result, reason_id: reasonId || null, note, date: date ?? tashkentToday(), agent_id: agentId || null, lat: pos?.lat ?? null, lng: pos?.lng ?? null },
    })
    setSaving(false)
    if (error) { toast.error(err(error)); return }
    toast.success(d.visitSaved)
    onSaved()
  }

  return (
    <Modal open={open} onClose={onClose} title={`${d.visitTitle} · ${clientName}`}
      footer={<>
        <button type="button" className={btnOutline} onClick={onClose}>{d.cancel}</button>
        <button type="button" className={btnPrimary} onClick={save} disabled={saving}>{saving && <Loader2 className="h-4 w-4 animate-spin" />}{d.save}</button>
      </>}>
      <div className="space-y-3">
        <Field label={d.result}>
          <div className="flex gap-2">
            {(['no_order', 'closed'] as const).map(r => (
              <button key={r} type="button" onClick={() => setResult(r)}
                className={r === result
                  ? 'flex-1 rounded-lg border border-gray-100 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 py-2 text-sm font-medium text-gray-900 dark:text-gray-100 shadow-sm ring-1 ring-gray-900/10 dark:ring-gray-100/20'
                  : 'flex-1 rounded-lg border border-gray-200 dark:border-gray-700 px-3 py-2 text-sm text-gray-600 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-800'}>
                {r === 'no_order' ? d.rNoOrder : d.rClosed}
              </button>
            ))}
          </div>
        </Field>
        <Field label={d.rejectReason}>
          <Select value={reasonId} onChange={setReasonId} placeholder={d.none} options={reasons.filter(r => r.isActive).map(r => ({ value: r.id, label: r.name }))} />
        </Field>
        <Field label={d.note}><textarea value={note} onChange={e => setNote(e.target.value)} className={textareaCls} maxLength={500} /></Field>
        <p className="flex items-center gap-1.5 text-xs text-gray-500 dark:text-gray-400">
          {locating ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <MapPin className="h-3.5 w-3.5" />}
          {locating ? d.currentLocation : pos ? `${d.gpsAttached}: ${pos.lat}, ${pos.lng}` : d.gpsMissing}
        </p>
      </div>
    </Modal>
  )
}

export function OpeningDialog({ open, onClose, onSaved, clientId, clientName, current }: {
  open: boolean; onClose: () => void; onSaved: () => void; clientId: string; clientName: string; current?: { amount: number; date: string } | null
}) {
  const d = useDict(S)
  const err = useDistError()
  const [amount, setAmount] = useState<number | null>(current?.amount ?? null)
  const [date, setDate] = useState(current?.date ?? tashkentToday())
  const [saving, setSaving] = useState(false)

  async function save() {
    setSaving(true)
    const { error } = await db(createClient()).rpc('dist_set_client_opening', { p_client: clientId, p_amount: amount ?? 0, p_date: date || null })
    setSaving(false)
    if (error) { toast.error(err(error)); return }
    toast.success(d.openingSaved)
    onSaved()
  }

  return (
    <Modal open={open} onClose={onClose} size="sm" title={`${d.openingBalance} · ${clientName}`}
      footer={<>
        <button type="button" className={btnOutline} onClick={onClose}>{d.cancel}</button>
        <button type="button" className={btnPrimary} onClick={save} disabled={saving}>{saving && <Loader2 className="h-4 w-4 animate-spin" />}{d.save}</button>
      </>}>
      <div className="space-y-3">
        <Field label={d.amount} hint={d.openingHint}><NumField value={amount} onChange={setAmount} autoFocus /></Field>
        <Field label={d.openingDate}><DateInput value={date} onChange={e => setDate(e.target.value)} className={inputCls} /></Field>
      </div>
    </Modal>
  )
}
