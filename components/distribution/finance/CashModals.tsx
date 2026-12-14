'use client'

// Kassa dialogs: cashbox create / edit (dist_save_cashbox), «Boshqa kirim»
// (SD «Прочие приходы») / «Xarajat» (dist_cash_entry) and a transfer between
// cashboxes (dist_cash_transfer).

import { useEffect, useState } from 'react'
import { toast } from '@/lib/toast'
import { createClient } from '@/lib/supabase/client'
import { useDict, useDistError } from '@/lib/dist/i18n'
import { db, tashkentToday, type DistCashbox } from '@/lib/distribution'
import { Field, Modal, NumField, Select, btnOutline, btnPrimary, inputCls, textareaCls } from '@/components/distribution/kit'
import { useFin } from './common'
import { DateInput } from '@/components/ui/date-input'

const D = {
  uz: {
    newBox: 'Yangi kassa', editBox: 'Kassani tahrirlash', name: 'Nomi', kind: 'Turi', active: 'Faol',
    income: 'Boshqa kirim', expense: 'Xarajat', transfer: "Kassalar o'rtasida o'tkazma", cashbox: 'Kassa', amount: 'Summa', date: 'Sana',
    category: 'Kategoriya', categoryPh: 'Masalan: Yoqilg\'i, Ijara, Oylik', categoryInPh: "Masalan: Ta'sischi puli, Qaytim",
    incomeHint: "Mijoz to'lovi bo'lmagan pul kirimi (mijoz to'lovlari «Mijoz to'lovlari» sahifasida kiritiladi).", expenseHint: 'Kassadan chiqqan xarajat (yetkazuvchiga to\'lov — yetkazuvchi sahifasida).', note: 'Izoh', from: 'Qaysi kassadan', to: 'Qaysi kassaga',
    needName: 'Nomini kiriting', needBox: 'Kassani tanlang', needAmount: 'Summani kiriting', sameBox: 'Kassalar har xil bo\'lishi kerak', saved: 'Saqlandi',
  },
  ru: {
    newBox: 'Новая касса', editBox: 'Редактировать кассу', name: 'Название', kind: 'Тип', active: 'Активна',
    income: 'Прочий приход', expense: 'Расход', transfer: 'Перемещение между кассами', cashbox: 'Касса', amount: 'Сумма', date: 'Дата',
    category: 'Категория', categoryPh: 'Например: Топливо, Аренда, Зарплата', categoryInPh: 'Например: Взнос учредителя, Возврат',
    incomeHint: 'Поступление денег, не являющееся оплатой клиента (оплаты вводятся в «Оплаты клиентов»).', expenseHint: 'Расход из кассы (оплата поставщику — на странице поставщика).', note: 'Комментарий', from: 'Из кассы', to: 'В кассу',
    needName: 'Введите название', needBox: 'Выберите кассу', needAmount: 'Введите сумму', sameBox: 'Кассы должны различаться', saved: 'Сохранено',
  },
  en: {
    newBox: 'New cashbox', editBox: 'Edit cashbox', name: 'Name', kind: 'Type', active: 'Active',
    income: 'Other income', expense: 'Expense', transfer: 'Transfer between cashboxes', cashbox: 'Cashbox', amount: 'Amount', date: 'Date',
    category: 'Category', categoryPh: 'E.g. Fuel, Rent, Salary', categoryInPh: 'E.g. Owner deposit, Refund',
    incomeHint: 'Money in that is not a client payment (client payments go to "Client payments").', expenseHint: 'Money out of the cashbox (supplier payments: on the supplier page).', note: 'Note', from: 'From cashbox', to: 'To cashbox',
    needName: 'Enter a name', needBox: 'Choose a cashbox', needAmount: 'Enter the amount', sameBox: 'The cashboxes must differ', saved: 'Saved',
  },
} as const

function Footer({ onClose, onSave, busy }: { onClose: () => void; onSave: () => void; busy: boolean }) {
  const f = useFin()
  return <>
    <button type="button" className={btnOutline} onClick={onClose}>{f.cancel}</button>
    <button type="button" className={btnPrimary} disabled={busy} onClick={onSave}>{f.save}</button>
  </>
}

export function CashboxModal({ box, open, onClose, onSaved }: { box: DistCashbox | null; open: boolean; onClose: () => void; onSaved: () => void }) {
  const d = useDict(D)
  const f = useFin()
  const err = useDistError()
  const [name, setName] = useState('')
  const [kind, setKind] = useState<DistCashbox['kind']>('cash')
  const [active, setActive] = useState(true)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (!open) return
    setName(box?.name ?? ''); setKind(box?.kind ?? 'cash'); setActive(box?.isActive ?? true)
  }, [open, box])
  async function save() {
    if (!name.trim()) { toast.error(d.needName); return }
    setBusy(true)
    const { error } = await db(createClient()).rpc('dist_save_cashbox', { p_id: box?.id ?? null, p_data: { name: name.trim(), kind, is_active: active } })
    setBusy(false)
    if (error) { toast.error(err(error)); return }
    toast.success(d.saved); onSaved(); onClose()
  }
  return (
    <Modal open={open} onClose={onClose} size="sm" title={box ? d.editBox : d.newBox} footer={<Footer onClose={onClose} onSave={() => { void save() }} busy={busy} />}>
      <div className="space-y-3">
        <Field label={d.name} required><input value={name} onChange={e => setName(e.target.value)} maxLength={100} className={inputCls} autoFocus /></Field>
        <Field label={d.kind}>
          <Select value={kind} onChange={v => setKind(v as DistCashbox['kind'])} options={(['cash', 'card', 'bank'] as const).map(k => ({ value: k, label: f[k] }))} />
        </Field>
        {box && (
          <label className="flex items-center gap-2 text-sm text-gray-700 dark:text-gray-300">
            <input type="checkbox" checked={active} onChange={e => setActive(e.target.checked)} className="h-4 w-4 accent-slate-900" />{d.active}
          </label>
        )}
      </div>
    </Modal>
  )
}

export function CashEntryModal({ kind, cashboxes, categories, defaultBox, onClose, onSaved }: {
  kind: 'income' | 'expense' | null; cashboxes: DistCashbox[]; categories: string[]; defaultBox?: string; onClose: () => void; onSaved: () => void
}) {
  const d = useDict(D)
  const err = useDistError()
  const boxes = cashboxes.filter(b => b.isActive)
  const [box, setBox] = useState('')
  const [amount, setAmount] = useState<number | null>(null)
  const [date, setDate] = useState(tashkentToday())
  const [category, setCategory] = useState('')
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (!kind) return
    setBox(defaultBox || boxes[0]?.id || ''); setAmount(null); setDate(tashkentToday()); setCategory(''); setNote('')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kind])
  async function save() {
    if (!box) { toast.error(d.needBox); return }
    if (!amount || amount <= 0) { toast.error(d.needAmount); return }
    setBusy(true)
    const { error } = await db(createClient()).rpc('dist_cash_entry', { p_data: { kind, cashbox_id: box, amount, date, category: category.trim() || null, note: note.trim() || null } })
    setBusy(false)
    if (error) { toast.error(err(error)); return }
    toast.success(d.saved); onSaved(); onClose()
  }
  return (
    <Modal open={!!kind} onClose={onClose} title={kind === 'income' ? d.income : d.expense} footer={<Footer onClose={onClose} onSave={() => { void save() }} busy={busy} />}>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field label={d.cashbox} required><Select value={box} onChange={setBox} options={boxes.map(b => ({ value: b.id, label: b.name }))} /></Field>
        <Field label={d.date}><DateInput value={date} onChange={e => setDate(e.target.value)} className={inputCls} /></Field>
        <Field label={d.amount} required><NumField value={amount} onChange={setAmount} placeholder="0" autoFocus /></Field>
        <Field label={d.category}>
          <input value={category} onChange={e => setCategory(e.target.value)} list="dist-cash-categories" maxLength={100} placeholder={kind === 'income' ? d.categoryInPh : d.categoryPh} className={inputCls} />
          <datalist id="dist-cash-categories">{categories.map(c => <option key={c} value={c} />)}</datalist>
        </Field>
        <Field label={d.note} className="sm:col-span-2"><textarea value={note} onChange={e => setNote(e.target.value)} maxLength={500} className={textareaCls} /></Field>
      </div>
      <p className="mt-3 rounded-lg bg-gray-50 dark:bg-gray-800/60 px-3 py-2 text-xs text-gray-500 dark:text-gray-400">{kind === 'income' ? d.incomeHint : d.expenseHint}</p>
    </Modal>
  )
}

export function TransferModal({ open, cashboxes, onClose, onSaved }: { open: boolean; cashboxes: DistCashbox[]; onClose: () => void; onSaved: () => void }) {
  const d = useDict(D)
  const err = useDistError()
  const boxes = cashboxes.filter(b => b.isActive)
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [amount, setAmount] = useState<number | null>(null)
  const [date, setDate] = useState(tashkentToday())
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (!open) return
    setFrom(boxes[0]?.id ?? ''); setTo(boxes[1]?.id ?? ''); setAmount(null); setDate(tashkentToday()); setNote('')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])
  async function save() {
    if (!from || !to) { toast.error(d.needBox); return }
    if (from === to) { toast.error(d.sameBox); return }
    if (!amount || amount <= 0) { toast.error(d.needAmount); return }
    setBusy(true)
    const { error } = await db(createClient()).rpc('dist_cash_transfer', { p_data: { from_cashbox_id: from, to_cashbox_id: to, amount, date, note: note.trim() || null } })
    setBusy(false)
    if (error) { toast.error(err(error)); return }
    toast.success(d.saved); onSaved(); onClose()
  }
  const opts = boxes.map(b => ({ value: b.id, label: b.name }))
  return (
    <Modal open={open} onClose={onClose} title={d.transfer} footer={<Footer onClose={onClose} onSave={() => { void save() }} busy={busy} />}>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field label={d.from} required><Select value={from} onChange={setFrom} options={opts} /></Field>
        <Field label={d.to} required><Select value={to} onChange={setTo} options={opts} /></Field>
        <Field label={d.amount} required><NumField value={amount} onChange={setAmount} placeholder="0" autoFocus /></Field>
        <Field label={d.date}><DateInput value={date} onChange={e => setDate(e.target.value)} className={inputCls} /></Field>
        <Field label={d.note} className="sm:col-span-2"><textarea value={note} onChange={e => setNote(e.target.value)} maxLength={500} className={textareaCls} /></Field>
      </div>
    </Modal>
  )
}
