'use client'

// SD «Добавить оплату»: Вид (To'lov / Qarzni hisobdan chiqarish), date, method,
// cashbox for the whole batch, then one or more lines (client, agent,
// expeditor, optional order, amount, comment) -> dist_record_payment, one call
// per line. Admin + cashbox (or a write-off) = approved at once, otherwise the
// payment waits on «To'lovni tasdiqlash».

import { useEffect, useMemo, useRef, useState } from 'react'
import { Plus, Trash2 } from 'lucide-react'
import { toast } from '@/lib/toast'
import { cn } from '@/lib/utils'
import { createClient } from '@/lib/supabase/client'
import { useDict, useDistError } from '@/lib/dist/i18n'
import { db, fmtMoney, tashkentToday, type DistCashbox, type DistClient, type DistStaff } from '@/lib/distribution'
import { Field, Modal, NumField, Select, Tabs, btnOutline, btnPrimary, inputCls } from '@/components/distribution/kit'
import { ClientSelect, PAY_METHODS, fmtDate, n, useFin, type PayKind, type PayMethod } from './common'
import { DateInput } from '@/components/ui/date-input'

const D = {
  uz: {
    title: "To'lov qo'shish", kind: 'Vid', kPayment: "To'lov", kWriteoff: 'Qarzni hisobdan chiqarish',
    client: 'Mijoz', agent: 'Agent', expeditor: 'Ekspeditor', order: 'Buyurtma', noOrder: 'Buyurtmasiz (umumiy qarzga)', rest: 'qoldiq',
    amount: 'Summa', method: "To'lov turi", date: "To'lov sanasi", cashbox: 'Kassa', noCashbox: '— kassasiz (tasdiqlashda tanlanadi)', pickBox: 'Kassani tanlang',
    none: '—', note: 'Izoh', debt: 'Qarz', advance: 'Avans', after: "to'lovdan keyin", addLine: "Yana qo'shish", line: 'Qator', total: 'Jami',
    pendingHint: "To'lov «Kutilmoqda» holatida saqlanadi va «To'lovni tasdiqlash» sahifasida tasdiqlangach kassaga tushadi.",
    approvedHint: "Kassa tanlangan: to'lov darhol tasdiqlanadi, qarzdan ayriladi va kassaga kirim bo'ladi.",
    writeoffHint: "Qarz pulsiz hisobdan chiqariladi: kassaga hech narsa tushmaydi, mijoz qarzi kamayadi.",
    needClient: 'Mijozni tanlang', needAmount: 'Summani kiriting', needBox: 'Kassani tanlang',
    savedApproved: 'tasdiqlandi', savedPending: 'tasdiqlashga yuborildi', failed: 'xato', saving: 'Saqlanmoqda',
  },
  ru: {
    title: 'Добавить оплату', kind: 'Вид', kPayment: 'Оплата', kWriteoff: 'Списание долга',
    client: 'Клиент', agent: 'Агент', expeditor: 'Экспедитор', order: 'Заказ', noOrder: 'Без заказа (в общий долг)', rest: 'остаток',
    amount: 'Сумма', method: 'Тип оплаты', date: 'Дата оплаты', cashbox: 'Касса', noCashbox: '— без кассы (выберут при подтверждении)', pickBox: 'Выберите кассу',
    none: '—', note: 'Комментарий', debt: 'Долг', advance: 'Аванс', after: 'после оплаты', addLine: 'Добавить ещё', line: 'Строка', total: 'Итого',
    pendingHint: 'Оплата сохранится как «Ожидает» и попадёт в кассу после подтверждения на странице «Подтверждение оплаты».',
    approvedHint: 'Касса выбрана: оплата подтверждается сразу, уменьшает долг и приходуется в кассу.',
    writeoffHint: 'Долг списывается без денег: в кассу ничего не поступает, долг клиента уменьшается.',
    needClient: 'Выберите клиента', needAmount: 'Введите сумму', needBox: 'Выберите кассу',
    savedApproved: 'подтверждено', savedPending: 'отправлено на подтверждение', failed: 'ошибка', saving: 'Сохранение',
  },
  en: {
    title: 'Add payment', kind: 'Type', kPayment: 'Payment', kWriteoff: 'Write off debt',
    client: 'Client', agent: 'Agent', expeditor: 'Expeditor', order: 'Order', noOrder: 'No order (general debt)', rest: 'unpaid',
    amount: 'Amount', method: 'Method', date: 'Payment date', cashbox: 'Cashbox', noCashbox: '— no cashbox (chosen on approval)', pickBox: 'Choose a cashbox',
    none: '—', note: 'Note', debt: 'Debt', advance: 'Advance', after: 'after payment', addLine: 'Add another', line: 'Line', total: 'Total',
    pendingHint: 'The payment is saved as "Pending" and reaches the cashbox once approved on the "Payment approval" page.',
    approvedHint: 'A cashbox is chosen: the payment is approved at once, reduces the debt and is posted into the cashbox.',
    writeoffHint: "The debt is written off without money: nothing enters a cashbox, the client's debt decreases.",
    needClient: 'Choose a client', needAmount: 'Enter the amount', needBox: 'Choose a cashbox',
    savedApproved: 'approved', savedPending: 'sent for approval', failed: 'failed', saving: 'Saving',
  },
} as const

interface OpenOrder { id: string; number: number; shipDate: string | null; total: number; paid: number; expeditorId: string | null }
interface Line { key: number; client: string; agent: string; expeditor: string; order: string; amount: number | null; note: string; error?: string }

const blank = (key: number, c?: DistClient, order = ''): Line => ({
  key, client: c?.id ?? '', agent: c?.agentId ?? '', expeditor: c?.expeditorId ?? '', order, amount: null, note: '',
})

export function PaymentModal({ open, onClose, onSaved, clients, staff, cashboxes, balances, isAdmin, clientId, orderId }: {
  open: boolean; onClose: () => void; onSaved: () => void
  clients: DistClient[]; staff: DistStaff[]; cashboxes: DistCashbox[]; balances?: Map<string, number>; isAdmin: boolean
  /** Preselects (and locks) the client of the first line. */
  clientId?: string
  /** Preselects the order of the first line. */
  orderId?: string
}) {
  const d = useDict(D)
  const f = useFin()
  const err = useDistError()
  const activeBoxes = useMemo(() => cashboxes.filter(c => c.isActive), [cashboxes])
  const clientById = useMemo(() => new Map(clients.map(c => [c.id, c])), [clients])
  const keySeq = useRef(1)
  const [kind, setKind] = useState<PayKind>('payment')
  const [date, setDate] = useState(tashkentToday())
  const [method, setMethod] = useState<PayMethod>('cash')
  const [box, setBox] = useState('')
  const [lines, setLines] = useState<Line[]>([])
  const [saving, setSaving] = useState(false)

  // Reset on every open.
  useEffect(() => {
    if (!open) return
    setKind('payment'); setDate(tashkentToday()); setMethod('cash')
    setBox(isAdmin ? activeBoxes.find(b => b.kind === 'cash')?.id ?? activeBoxes[0]?.id ?? '' : '')
    keySeq.current = 1
    const first = blank(0, clientId ? clientById.get(clientId) : undefined, orderId ?? '')
    setLines([{ ...first, client: clientId ?? '' }])
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, clientId, orderId, isAdmin])
  // Cashboxes can arrive after the dialog opened: admins get the default one then.
  useEffect(() => {
    if (open && isAdmin && !box && activeBoxes.length) setBox(activeBoxes.find(b => b.kind === 'cash')?.id ?? activeBoxes[0].id)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, isAdmin, activeBoxes])

  // Box kind suggests the method.
  function pickBox(id: string) {
    setBox(id)
    const b = activeBoxes.find(x => x.id === id)
    if (b) setMethod(b.kind === 'bank' ? 'transfer' : b.kind)
  }

  const writeoff = kind === 'writeoff'
  const total = lines.reduce((s, l) => s + (l.amount ?? 0), 0)

  const update = (key: number, patch: Partial<Line>) => setLines(prev => prev.map(l => (l.key === key ? { ...l, ...patch, error: undefined } : l)))
  const addLine = () => setLines(prev => [...prev, blank(keySeq.current++)])
  const removeLine = (key: number) => setLines(prev => (prev.length > 1 ? prev.filter(l => l.key !== key) : prev))

  async function save() {
    // Untouched extra lines are ignored.
    const work = lines.filter((l, i) => i === 0 || l.client || l.amount)
    for (const l of work) {
      if (!l.client) { toast.error(d.needClient); return }
      if (!l.amount || l.amount <= 0) { toast.error(`${d.needAmount}: ${clientById.get(l.client)?.name ?? ''}`); return }
    }
    if (!writeoff && isAdmin && !box) { toast.error(d.needBox); return }
    setSaving(true)
    const s = db(createClient())
    let approved = 0
    let pending = 0
    const failed: Line[] = []
    for (const l of work) {
      const { data, error } = await s.rpc('dist_record_payment', {
        p_data: {
          kind, client_id: l.client, amount: l.amount, pay_date: date, order_id: l.order || null,
          method: writeoff ? 'cash' : method, cashbox_id: writeoff ? null : box || null,
          agent_id: l.agent || null, expeditor_id: l.expeditor || null, note: l.note.trim() || null,
        },
      })
      if (error) { failed.push({ ...l, error: err(error) }); continue }
      if ((data as { status?: string } | null)?.status === 'approved') approved++
      else pending++
    }
    setSaving(false)
    const parts = [approved && `${approved} ${d.savedApproved}`, pending && `${pending} ${d.savedPending}`].filter(Boolean).join(' · ')
    if (approved || pending) { toast.success(parts); onSaved() }
    if (failed.length) {
      toast.error(`${failed.length} ${d.failed}: ${failed[0].error ?? ''}`)
      setLines(failed)
      return
    }
    onClose()
  }

  return (
    <Modal open={open} onClose={onClose} title={d.title} size="lg"
      footer={<>
        <span className="mr-auto self-center text-sm text-gray-500 dark:text-gray-400">
          {d.total}: <b className="tabular-nums text-gray-900 dark:text-gray-100">{fmtMoney(total)}</b>
        </span>
        <button type="button" className={btnOutline} onClick={onClose}>{f.cancel}</button>
        <button type="button" className={btnPrimary} disabled={saving} onClick={() => { void save() }}>{saving ? `${d.saving}...` : f.save}</button>
      </>}>
      <div className="space-y-4">
        {isAdmin && (
          <Tabs value={kind} onChange={setKind} items={[{ key: 'payment', label: d.kPayment }, { key: 'writeoff', label: d.kWriteoff }]} />
        )}
        <div className={cn('grid grid-cols-1 gap-3', writeoff ? 'sm:grid-cols-1' : 'sm:grid-cols-3')}>
          <Field label={d.date}><DateInput value={date} onChange={e => setDate(e.target.value || tashkentToday())} className={inputCls} /></Field>
          {!writeoff && <>
            <Field label={d.cashbox} required={isAdmin}>
              <Select value={box} onChange={pickBox} placeholder={isAdmin ? d.pickBox : d.noCashbox} options={activeBoxes.map(b => ({ value: b.id, label: b.name }))} />
            </Field>
            <Field label={d.method}>
              <Select value={method} onChange={v => setMethod(v as PayMethod)} options={PAY_METHODS.map(m => ({ value: m, label: f[m] }))} />
            </Field>
          </>}
        </div>

        {lines.map((l, i) => (
          <PaymentLine key={l.key} line={l} index={i} multi={lines.length > 1} d={d} clients={clients} balances={balances}
            staff={staff} lockClient={i === 0 && !!clientId}
            onChange={patch => update(l.key, patch)} onRemove={() => removeLine(l.key)} clientById={clientById} />
        ))}

        <button type="button" onClick={addLine}
          className="inline-flex items-center gap-1.5 rounded-lg px-2 py-1 text-sm font-medium text-gray-600 hover:bg-gray-100 hover:text-gray-900 dark:text-gray-400 dark:hover:bg-gray-800 dark:hover:text-gray-100">
          <Plus className="h-4 w-4" />{d.addLine}
        </button>

        <p className="rounded-lg bg-gray-50 dark:bg-gray-800/60 px-3 py-2 text-xs text-gray-500 dark:text-gray-400">
          {writeoff ? d.writeoffHint : isAdmin && box ? d.approvedHint : d.pendingHint}
        </p>
      </div>
    </Modal>
  )
}

function PaymentLine({ line, index, multi, d, clients, clientById, balances, staff, lockClient, onChange, onRemove }: {
  line: Line; index: number; multi: boolean; d: typeof D.uz
  clients: DistClient[]; clientById: Map<string, DistClient>; balances?: Map<string, number>; staff: DistStaff[]
  lockClient: boolean; onChange: (patch: Partial<Line>) => void; onRemove: () => void
}) {
  const [orders, setOrders] = useState<OpenOrder[]>([])

  // Open (unpaid) sale orders of the client.
  useEffect(() => {
    if (!line.client) { setOrders([]); return }
    let alive = true
    void (async () => {
      const { data } = await db(createClient()).from('dist_orders').select('id, number, ship_date, total, paid_amount, expeditor_id')
        .eq('client_id', line.client).eq('order_type', 'sale').in('status', ['shipped', 'delivered']).order('ship_date', { ascending: false }).limit(300)
      if (!alive) return
      type R = { id: string; number: number; ship_date: string | null; total: number; paid_amount: number; expeditor_id: string | null }
      setOrders(((data ?? []) as R[])
        .map(r => ({ id: r.id, number: r.number, shipDate: r.ship_date, total: n(r.total), paid: n(r.paid_amount), expeditorId: r.expeditor_id }))
        .filter(r => r.total - r.paid > 0.005))
    })()
    return () => { alive = false }
  }, [line.client])

  function pickClient(id: string) {
    const c = clientById.get(id)
    onChange({ client: id, agent: c?.agentId ?? '', expeditor: c?.expeditorId ?? '', order: '' })
  }
  function pickOrder(id: string) {
    const o = orders.find(x => x.id === id)
    onChange(o ? { order: id, amount: Math.round((o.total - o.paid) * 100) / 100, expeditor: o.expeditorId ?? line.expeditor } : { order: id })
  }

  const bal = line.client ? balances?.get(line.client) ?? 0 : null
  const after = bal === null ? null : bal - (line.amount ?? 0)
  const opts = (flag: 'isAgent' | 'isExpeditor', id: string) =>
    staff.filter(s => s[flag] && (s.status === 'active' || s.userId === id)).map(s => ({ value: s.userId, label: s.fullName }))

  return (
    <div className={cn('rounded-xl border p-3', line.error ? 'border-red-200 dark:border-red-900' : 'border-gray-100 dark:border-gray-800')}>
      {multi && (
        <div className="mb-2 flex items-center justify-between">
          <span className="text-xs font-medium text-gray-500 dark:text-gray-400">{d.line} {index + 1}</span>
          <button type="button" onClick={onRemove} className="rounded-md p-1 text-gray-400 hover:bg-gray-100 hover:text-red-600 dark:hover:bg-gray-800"><Trash2 className="h-3.5 w-3.5" /></button>
        </div>
      )}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field label={d.client} required className="sm:col-span-2">
          <ClientSelect clients={clients} value={line.client} balances={balances} onChange={pickClient} disabled={lockClient} />
          {bal !== null && (
            <span className="text-xs text-gray-500 dark:text-gray-400">
              {bal === 0 ? '0' : <span className={bal > 0 ? 'text-red-600 dark:text-red-400' : 'text-emerald-600 dark:text-emerald-400'}>{bal > 0 ? d.debt : d.advance}: {fmtMoney(Math.abs(bal))}</span>}
              {after !== null && line.amount ? <> · {d.after}: <span className={after > 0 ? 'text-red-600 dark:text-red-400' : 'text-emerald-600 dark:text-emerald-400'}>{after > 0 ? d.debt : d.advance} {fmtMoney(Math.abs(after))}</span></> : null}
            </span>
          )}
        </Field>
        <Field label={d.agent}>
          <Select value={line.agent} onChange={v => onChange({ agent: v })} placeholder={d.none} options={opts('isAgent', line.agent)} />
        </Field>
        <Field label={d.expeditor}>
          <Select value={line.expeditor} onChange={v => onChange({ expeditor: v })} placeholder={d.none} options={opts('isExpeditor', line.expeditor)} />
        </Field>
        <Field label={d.order} className="sm:col-span-2">
          <Select value={line.order} onChange={pickOrder} placeholder={d.noOrder} disabled={!line.client}
            options={orders.map(o => ({ value: o.id, label: `#${o.number} · ${fmtDate(o.shipDate)} · ${fmtMoney(o.total)} (${d.rest} ${fmtMoney(o.total - o.paid)})` }))} />
        </Field>
        <Field label={d.amount} required><NumField value={line.amount} onChange={v => onChange({ amount: v })} placeholder="0" /></Field>
        <Field label={d.note}><input value={line.note} onChange={e => onChange({ note: e.target.value })} maxLength={500} className={inputCls} /></Field>
      </div>
      {line.error && <p className="mt-2 text-xs text-red-600 dark:text-red-400">{line.error}</p>}
    </div>
  )
}
