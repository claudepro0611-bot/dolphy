'use client'

import { useState } from 'react'
import { createClient } from '@/lib/supabase/client'
import { toast } from '@/lib/toast'
import { useDict, useDistError } from '@/lib/dist/i18n'
import { db, fmtMoney, tashkentToday, type DistCashbox, type DistSupplier } from '@/lib/distribution'
import { Field, Modal, NumField, Select, btnOutline, btnPrimary, inputCls, textareaCls } from '@/components/distribution/kit'
import { Check } from './shared'
import { DateInput } from '@/components/ui/date-input'

const D = {
  uz: {
    newTitle: 'Yangi yetkazuvchi', editTitle: 'Yetkazuvchini tahrirlash', name: 'Nomi', phone: 'Telefon', inn: 'INN', address: 'Manzil', note: 'Izoh',
    active: 'Faol', save: 'Saqlash', cancel: 'Bekor qilish', saved: 'Saqlandi', nameRequired: 'Nomini kiriting',
    payTitle: "Yetkazuvchiga to'lov", cashbox: 'Kassa', amount: 'Summa', date: 'Sana', refund: "Yetkazuvchidan qaytim (pul bizga qaytdi)",
    pay: "To'lovni saqlash", paid: "To'lov saqlandi", needBox: 'Kassani tanlang', needAmount: 'Summani kiriting', debt: 'Qarzimiz',
  },
  ru: {
    newTitle: 'Новый поставщик', editTitle: 'Редактирование поставщика', name: 'Название', phone: 'Телефон', inn: 'ИНН', address: 'Адрес', note: 'Комментарий',
    active: 'Активен', save: 'Сохранить', cancel: 'Отмена', saved: 'Сохранено', nameRequired: 'Введите название',
    payTitle: 'Оплата поставщику', cashbox: 'Касса', amount: 'Сумма', date: 'Дата', refund: 'Возврат денег от поставщика (деньги вернулись нам)',
    pay: 'Сохранить оплату', paid: 'Оплата сохранена', needBox: 'Выберите кассу', needAmount: 'Введите сумму', debt: 'Наш долг',
  },
  en: {
    newTitle: 'New supplier', editTitle: 'Edit supplier', name: 'Name', phone: 'Phone', inn: 'Tax ID', address: 'Address', note: 'Note',
    active: 'Active', save: 'Save', cancel: 'Cancel', saved: 'Saved', nameRequired: 'Enter the name',
    payTitle: 'Supplier payment', cashbox: 'Cashbox', amount: 'Amount', date: 'Date', refund: 'Refund from the supplier (money came back to us)',
    pay: 'Save payment', paid: 'Payment saved', needBox: 'Choose the cashbox', needAmount: 'Enter the amount', debt: 'We owe',
  },
} as const

export function SupplierForm({ open, supplier, onClose, onSaved }: { open: boolean; supplier: DistSupplier | null; onClose: () => void; onSaved: () => void }) {
  const d = useDict(D)
  const errText = useDistError()
  const [f, setF] = useState({
    name: supplier?.name ?? '', phone: supplier?.phone ?? '', inn: supplier?.inn ?? '', address: supplier?.address ?? '', note: supplier?.note ?? '',
    isActive: supplier?.isActive ?? true,
  })
  const [busy, setBusy] = useState(false)
  const set = (k: keyof typeof f, v: string | boolean) => setF(prev => ({ ...prev, [k]: v }))

  async function save() {
    if (!f.name.trim()) { toast.error(d.nameRequired); return }
    setBusy(true)
    const { error } = await db(createClient()).rpc('dist_save_supplier', {
      p_id: supplier?.id ?? null,
      p_data: { name: f.name.trim(), phone: f.phone, inn: f.inn, address: f.address, note: f.note, is_active: f.isActive },
    })
    setBusy(false)
    if (error) { toast.error(errText(error)); return }
    toast.success(d.saved)
    onSaved()
  }

  return (
    <Modal open={open} onClose={onClose} title={supplier ? d.editTitle : d.newTitle}
      footer={<>
        <button type="button" className={btnOutline} onClick={onClose}>{d.cancel}</button>
        <button type="button" className={btnPrimary} disabled={busy} onClick={() => { void save() }}>{d.save}</button>
      </>}>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field label={d.name} required className="sm:col-span-2"><input className={inputCls} value={f.name} maxLength={200} autoFocus onChange={e => set('name', e.target.value)} /></Field>
        <Field label={d.phone}><input className={inputCls} value={f.phone} maxLength={50} onChange={e => set('phone', e.target.value)} /></Field>
        <Field label={d.inn}><input className={inputCls} value={f.inn} maxLength={20} onChange={e => set('inn', e.target.value)} /></Field>
        <Field label={d.address} className="sm:col-span-2"><input className={inputCls} value={f.address} maxLength={300} onChange={e => set('address', e.target.value)} /></Field>
        <Field label={d.note} className="sm:col-span-2"><textarea className={textareaCls} value={f.note} maxLength={500} onChange={e => set('note', e.target.value)} /></Field>
        <div className="sm:col-span-2"><Check checked={f.isActive} onChange={v => set('isActive', v)} label={d.active} /></div>
      </div>
    </Modal>
  )
}

export function SupplierPaymentModal({ open, supplier, balance, cashboxes, onClose, onSaved }: {
  open: boolean; supplier: DistSupplier; balance: number | null; cashboxes: DistCashbox[]; onClose: () => void; onSaved: () => void
}) {
  const d = useDict(D)
  const errText = useDistError()
  const active = cashboxes.filter(c => c.isActive)
  const [box, setBox] = useState(active[0]?.id ?? '')
  const [amount, setAmount] = useState<number | null>(balance && balance > 0 ? Math.round(balance * 100) / 100 : null)
  const [date, setDate] = useState(() => tashkentToday())
  const [note, setNote] = useState('')
  const [refund, setRefund] = useState(false)
  const [busy, setBusy] = useState(false)

  async function save() {
    if (!box) { toast.error(d.needBox); return }
    if (!amount || amount <= 0) { toast.error(d.needAmount); return }
    setBusy(true)
    const { error } = await db(createClient()).rpc('dist_supplier_payment', {
      p_data: { supplier_id: supplier.id, cashbox_id: box, amount, date, note: note.trim(), refund },
    })
    setBusy(false)
    if (error) { toast.error(errText(error)); return }
    toast.success(d.paid)
    onSaved()
  }

  return (
    <Modal open={open} onClose={onClose} size="sm" title={`${d.payTitle}: ${supplier.name}`}
      footer={<>
        <button type="button" className={btnOutline} onClick={onClose}>{d.cancel}</button>
        <button type="button" className={btnPrimary} disabled={busy} onClick={() => { void save() }}>{d.pay}</button>
      </>}>
      <div className="space-y-3">
        {balance !== null && <p className="text-sm text-gray-500 dark:text-gray-400">{d.debt}: <b className="tabular-nums text-gray-900 dark:text-gray-100">{fmtMoney(balance)}</b></p>}
        <Field label={d.cashbox} required><Select value={box} onChange={setBox} options={active.map(c => ({ value: c.id, label: c.name }))} placeholder="—" /></Field>
        <Field label={d.amount} required><NumField value={amount} onChange={setAmount} autoFocus /></Field>
        <Field label={d.date}><DateInput className={inputCls} value={date} onChange={e => setDate(e.target.value)} /></Field>
        <Field label={d.note}><input className={inputCls} value={note} maxLength={500} onChange={e => setNote(e.target.value)} /></Field>
        <Check checked={refund} onChange={setRefund} label={d.refund} />
      </div>
    </Modal>
  )
}
