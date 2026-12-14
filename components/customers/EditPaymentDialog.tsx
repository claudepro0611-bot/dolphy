'use client'

// Edit a customer payment (nasiya 'repaid' row): amount, method, date, note.
// update_customer_payment (migration 20261125000001), owner / admin only.

import { useEffect, useState } from 'react'
import { NumberInput } from '@/components/ui/NumberInput'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { NoteField, Segmented, prodFieldCls, prodLabelCls } from '@/components/production/ProdKit'
import { toast } from '@/lib/toast'
import { createClient } from '@/lib/supabase/client'
import { untypedRpc } from '@/lib/approvals'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { localYmd } from '@/lib/utils/date'
import { cn } from '@/lib/utils'
import { PAY_METHOD_KEY, RETAIL_PAY_METHODS, type RetailPayMethod } from '@/lib/customer-payment'
import { docEditErrorKey } from '@/lib/retailDocActions'
import { DateInput } from '@/components/ui/date-input'

export interface EditablePayment {
  id: string
  amount: number
  /** 'cash' | 'card' | 'transfer' (null = unknown -> cash). */
  method: RetailPayMethod | null
  at: string
  note: string
}

export function EditPaymentDialog({ payment, onClose, onSaved }: {
  payment: EditablePayment | null
  onClose: () => void
  onSaved: () => void
}) {
  const { t } = useLanguage()
  const [amount, setAmount] = useState('')
  const [method, setMethod] = useState<RetailPayMethod>('cash')
  const [date, setDate] = useState('')
  const [note, setNote] = useState('')
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (!payment) return
    setAmount(String(payment.amount))
    setMethod(payment.method ?? 'cash')
    setDate(localYmd(new Date(payment.at)))
    setNote(payment.note ?? '')
  }, [payment])

  const today = localYmd()
  const amountNum = Number(amount.replace(',', '.'))
  const amountOk = Number.isFinite(amountNum) && amountNum > 0
  const valid = amountOk && !!date && date <= today

  async function save() {
    if (!payment || !valid || saving) return
    setSaving(true)
    const { error } = await untypedRpc(createClient(), 'update_customer_payment', {
      p_id: payment.id,
      p_data: { amount: String(amountNum), method, pay_date: date, note },
    })
    setSaving(false)
    if (error) { toast.error(t(docEditErrorKey(error.message))); return }
    toast.success(t('docEdit.saved'))
    onSaved()
    onClose()
  }

  return (
    <Dialog open={payment !== null} onOpenChange={o => { if (!o) onClose() }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t('docEdit.editPayment')}</DialogTitle>
        </DialogHeader>
        <div className="space-y-4">
          <label className="block">
            <span className={prodLabelCls}>{t('custPay.amount')}</span>
            <NumberInput
              inputMode="decimal"
              value={amount}
              onChange={e => setAmount(e.target.value)}
              placeholder="0"
              className={cn(prodFieldCls, 'text-right tabular-nums', amount.trim() !== '' && !amountOk && 'border-red-300 dark:border-red-500/50')}
            />
          </label>
          <div>
            <span className={prodLabelCls}>{t('custPay.methodLabel')}</span>
            <Segmented
              options={RETAIL_PAY_METHODS.map(m => ({ value: m, label: t(PAY_METHOD_KEY[m]) }))}
              value={method}
              onChange={setMethod}
            />
          </div>
          <label className="block">
            <span className={prodLabelCls}>{t('custPay.date')}</span>
            <DateInput value={date} max={today} onChange={e => setDate(e.target.value)} className={prodFieldCls} />
          </label>
          <NoteField value={note} onChange={setNote} />
        </div>
        <DialogFooter className="mt-2">
          <Button variant="outline" onClick={onClose}>{t('customers.karta.cancel')}</Button>
          <Button onClick={() => void save()} disabled={!valid || saving} loading={saving}>{t('customers.karta.save')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
