'use client'

import { NumberInput } from '@/components/ui/NumberInput'
import { useEffect, useState } from 'react'
import { toast } from '@/lib/toast'
import { createClient } from '@/lib/supabase/client'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { useCurrency } from '@/lib/currency/CurrencyContext'
import { SomConverter } from '@/components/ui/SomConverter'
import { localYmd } from '@/lib/utils/date'
import { cn } from '@/lib/utils'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import { SearchSelect } from '@/components/ui/SearchSelect'
import { CurrencyAmountField, emptyCurrencyAmount, fxNote, toBase, type CurrencyAmount } from '@/components/ui/CurrencyAmountField'
import {
  SUPPLIER_PAYMENT_METHODS, fetchSupplierGroups, supplierErrorKey, type Supplier, type SupplierGroup, type SupplierPaymentMethod,
} from '@/lib/suppliers'
import { Pencil, Plus } from 'lucide-react'
import { DateInput } from '@/components/ui/date-input'

/** Supplier groups manager (retail): add / rename / (de)activate via save_supplier_group. */
export function SupplierGroupsDialog({ open, onOpenChange, groups, counts, onChanged }: {
  open: boolean
  onOpenChange: (open: boolean) => void
  groups: SupplierGroup[]
  counts: Map<string, number>
  onChanged: () => void
}) {
  const { t } = useLanguage()
  const [newName, setNewName] = useState('')
  const [editId, setEditId] = useState<string | null>(null)
  const [editName, setEditName] = useState('')
  const [saving, setSaving] = useState(false)

  useEffect(() => { if (open) { setNewName(''); setEditId(null) } }, [open])

  async function save(id: string | null, name: string, isActive: boolean) {
    if (!name.trim()) { toast.error(t('suppliersPage.nameRequired')); return }
    setSaving(true)
    const { error } = await createClient().rpc('save_supplier_group', { p_id: id, p_name: name.trim(), p_is_active: isActive })
    setSaving(false)
    if (error) { toast.error(t(supplierErrorKey(error.message))); return }
    setEditId(null)
    if (!id) setNewName('')
    onChanged()
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t('prodDilbah.groupsTitle')}</DialogTitle>
        </DialogHeader>
        <div className="space-y-3">
          <div className="flex gap-2">
            <input value={newName} onChange={e => setNewName(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') save(null, newName, true) }}
              placeholder={t('prodDilbah.groupName')} className={supplierFieldCls} />
            <Button onClick={() => save(null, newName, true)} disabled={saving || !newName.trim()} className="bg-slate-900 hover:bg-slate-800 text-white">
              <Plus className="h-4 w-4" /> {t('prodDilbah.groupNew')}
            </Button>
          </div>
          {groups.length === 0 ? (
            <p className="py-6 text-center text-sm text-gray-400 dark:text-gray-500">{t('prodDilbah.groupsEmpty')}</p>
          ) : (
            <ul className="divide-y divide-gray-100 dark:divide-gray-800 rounded-lg border border-gray-100 dark:border-gray-800">
              {groups.map(g => (
                <li key={g.id} className={cn('flex items-center gap-2 px-3 py-2', !g.isActive && 'opacity-60')}>
                  {editId === g.id ? (
                    <input autoFocus value={editName} onChange={e => setEditName(e.target.value)}
                      onKeyDown={e => { if (e.key === 'Enter') save(g.id, editName, g.isActive); if (e.key === 'Escape') setEditId(null) }}
                      onBlur={() => { if (editName.trim() && editName.trim() !== g.name) save(g.id, editName, g.isActive); else setEditId(null) }}
                      className={cn(supplierFieldCls, 'h-8')} />
                  ) : (
                    <span className="flex-1 truncate text-sm text-gray-900 dark:text-gray-100">{g.name}</span>
                  )}
                  <span className="text-[12px] tabular-nums text-gray-400 dark:text-gray-500">{counts.get(g.id) ?? 0}</span>
                  <button type="button" onClick={() => { setEditId(g.id); setEditName(g.name) }} aria-label={t('suppliersPage.edit')}
                    className="flex h-7 w-7 items-center justify-center rounded-lg text-gray-400 hover:text-gray-900 dark:hover:text-gray-100 transition-colors">
                    <Pencil className="h-3.5 w-3.5" />
                  </button>
                  <Switch checked={g.isActive} disabled={saving} onCheckedChange={v => save(g.id, g.name, v)} />
                </li>
              ))}
            </ul>
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>{t('common.cancel')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
import { confirmAction } from '@/lib/confirm'

export const supplierFieldCls = 'w-full h-9 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 text-sm text-gray-900 dark:text-gray-100 placeholder:text-gray-400 dark:placeholder:text-gray-500 outline-none focus:border-gray-400 dark:focus:border-gray-500 transition-colors'
const labelCls = 'mb-1 block text-[13px] font-medium text-gray-700 dark:text-gray-300'

const emptyForm = { name: '', phone: '', companyName: '', inn: '', address: '', note: '', isActive: true }

/** Create (supplier = null) or edit a supplier. onSaved receives the id. */
export function SupplierFormDialog({
  open, onOpenChange, supplier, initialName, onSaved, onDeleted,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  supplier: Supplier | null
  initialName?: string
  onSaved: (id: string, name: string) => void
  onDeleted?: () => void
}) {
  const { t } = useLanguage()
  const [form, setForm] = useState(emptyForm)
  const [opening, setOpening] = useState<CurrencyAmount>(emptyCurrencyAmount)
  const [saving, setSaving] = useState(false)
  // Purchase price list (Dilbah model, migration 20261124000003).
  const [priceListId, setPriceListId] = useState('')
  const [priceLists, setPriceLists] = useState<{ id: string; name: string; is_active: boolean }[]>([])
  // Group + VAT payer (migration 20261124000005); groups null = not available.
  const [groupId, setGroupId] = useState('')
  const [vatPayer, setVatPayer] = useState(false)
  const [groups, setGroups] = useState<SupplierGroup[] | null>(null)

  useEffect(() => {
    if (!open) return
    setPriceListId(supplier?.priceListId ?? '')
    setGroupId(supplier?.groupId ?? '')
    setVatPayer(supplier?.vatPayer ?? false)
    createClient().from('price_lists').select('id, name, is_active').order('name')
      .then(({ data }) => setPriceLists(data ?? []))
    fetchSupplierGroups(createClient()).then(setGroups)
  }, [open, supplier])

  useEffect(() => {
    if (!open) return
    setForm(supplier
      ? {
          name: supplier.name, phone: supplier.phone, companyName: supplier.companyName, inn: supplier.inn,
          address: supplier.address, note: supplier.note,
          isActive: supplier.isActive,
        }
      : { ...emptyForm, name: initialName ?? '' })
    setOpening({ ...emptyCurrencyAmount(), amount: supplier?.openingBalance ? String(supplier.openingBalance) : '' })
  }, [open, supplier, initialName])

  const set = (k: keyof typeof emptyForm) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
    setForm(f => ({ ...f, [k]: e.target.value }))

  async function save() {
    if (!form.name.trim()) { toast.error(t('suppliersPage.nameRequired')); return }
    if (opening.currency === 'USD' && opening.amount && !(Number(opening.rate) > 0)) { toast.error(t('currencyField.rateRequired')); return }
    // USD opening balance: stored in UZS at the rate, the original amount is kept in the note.
    const fx = fxNote(opening)
    const fxLine = fx ? `${t('suppliersPage.openingBalance')}: ${fx}` : ''
    const note = fxLine && !form.note.includes(fxLine) ? [form.note.trim(), fxLine].filter(Boolean).join('\n') : form.note
    const payload = {
      name: form.name.trim(), phone: form.phone, company_name: form.companyName, inn: form.inn,
      address: form.address, note, opening_balance: String(toBase(opening)), is_active: form.isActive,
      price_list_id: priceListId || null,
      ...(groups !== null ? { group_id: groupId || null, vat_payer: vatPayer } : {}),
    }
    setSaving(true)
    const supabase = createClient()
    let id = supplier?.id ?? ''
    let errorMsg: string | null = null
    if (supplier) {
      const { error } = await supabase.rpc('update_supplier', { p_id: supplier.id, p_data: payload })
      errorMsg = error?.message ?? null
    } else {
      const { data, error } = await supabase.rpc('create_supplier', { p_data: payload })
      errorMsg = error?.message ?? null
      id = (data as string | null) ?? ''
    }
    setSaving(false)
    if (errorMsg) { toast.error(t(supplierErrorKey(errorMsg))); return }
    toast.success(t('suppliersPage.saved'))
    onSaved(id, form.name.trim())
  }

  async function remove() {
    if (!supplier || !await confirmAction(t('suppliersPage.deleteConfirm'))) return
    setSaving(true)
    const { error } = await createClient().rpc('delete_supplier', { p_id: supplier.id })
    setSaving(false)
    if (error) { toast.error(t(supplierErrorKey(error.message))); return }
    toast.success(t('suppliersPage.deleted'))
    onDeleted?.()
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{supplier ? t('suppliersPage.edit') : t('suppliersPage.add')}</DialogTitle>
        </DialogHeader>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <label className="block sm:col-span-2">
            <span className={labelCls}>{t('suppliersPage.name')} *</span>
            <input autoFocus value={form.name} onChange={set('name')} className={supplierFieldCls} />
          </label>
          <label className="block">
            <span className={labelCls}>{t('suppliersPage.phone')}</span>
            <input value={form.phone} onChange={set('phone')} placeholder="+998" className={supplierFieldCls} />
          </label>
          <label className="block">
            <span className={labelCls}>{t('suppliersPage.companyName')}</span>
            <input value={form.companyName} onChange={set('companyName')} className={supplierFieldCls} />
          </label>
          <label className="block">
            <span className={labelCls}>{t('suppliersPage.inn')}</span>
            <input value={form.inn} onChange={set('inn')} inputMode="numeric" className={supplierFieldCls} />
          </label>
          <label className="block">
            <span className={labelCls}>{t('prodDilbah.priceList')}</span>
            <select value={priceListId} onChange={e => setPriceListId(e.target.value)} className={supplierFieldCls}>
              <option value="">{t('prodDilbah.noPriceList')}</option>
              {priceLists.filter(l => l.is_active || l.id === priceListId).map(l => <option key={l.id} value={l.id}>{l.name}</option>)}
            </select>
            <span className="mt-1 block text-xs text-gray-400 dark:text-gray-500">{t('prodDilbah.priceListHint')}</span>
          </label>
          {groups !== null && (
            <label className="block">
              <span className={labelCls}>{t('prodDilbah.group')}</span>
              <select value={groupId} onChange={e => setGroupId(e.target.value)} className={supplierFieldCls}>
                <option value="">{t('prodDilbah.noGroup')}</option>
                {groups.filter(g => g.isActive || g.id === groupId).map(g => <option key={g.id} value={g.id}>{g.name}</option>)}
              </select>
            </label>
          )}
          {groups !== null && (
            <label className="sm:col-span-2 flex items-center justify-between gap-3 rounded-lg border border-gray-100 dark:border-gray-800 px-3 py-2.5">
              <span className="text-sm text-gray-700 dark:text-gray-300">{t('prodDilbah.vatPayer')}</span>
              <Switch checked={vatPayer} onCheckedChange={setVatPayer} />
            </label>
          )}
          <div className="sm:col-span-2">
            <span className={labelCls}>{t('suppliersPage.openingBalance')}</span>
            <CurrencyAmountField value={opening} onChange={setOpening} allowNegative className={supplierFieldCls} />
          </div>
          <p className="sm:col-span-2 -mt-1 text-xs text-gray-400 dark:text-gray-500">{t('suppliersPage.openingBalanceHint')}</p>
          <label className="block sm:col-span-2">
            <span className={labelCls}>{t('suppliersPage.address')}</span>
            <input value={form.address} onChange={set('address')} className={supplierFieldCls} />
          </label>
          <label className="block sm:col-span-2">
            <span className={labelCls}>{t('suppliersPage.note')}</span>
            <textarea value={form.note} onChange={set('note')} rows={2} className={cn(supplierFieldCls, 'h-auto py-2')} />
          </label>
          {supplier && (
            <div className="sm:col-span-2 flex items-center justify-between rounded-lg border border-gray-100 dark:border-gray-800 px-3 py-2">
              <span className="text-sm text-gray-700 dark:text-gray-300">{form.isActive ? t('suppliersPage.active') : t('suppliersPage.inactive')}</span>
              <Switch checked={form.isActive} onCheckedChange={checked => setForm(f => ({ ...f, isActive: checked }))} />
            </div>
          )}
        </div>
        <DialogFooter className="mt-2 sm:justify-between">
          {supplier && onDeleted ? (
            <button type="button" onClick={remove} disabled={saving} className="text-sm text-red-600 dark:text-red-400 hover:text-red-700 dark:hover:text-red-300 disabled:opacity-50 transition-colors">
              {t('suppliersPage.delete')}
            </button>
          ) : <span />}
          <div className="flex items-center gap-2">
            <Button variant="outline" onClick={() => onOpenChange(false)}>{t('suppliersPage.cancel')}</Button>
            <Button onClick={save} disabled={saving} loading={saving}>{t('suppliersPage.save')}</Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

// Overpayment warning — not in translations.ts yet (that file is edited elsewhere).
const OVERPAY_TEXT = {
  uz: { warn: (debt: string, pay: string) => `To'lov qarzdan katta: qarz ${debt}, to'lov ${pay}. To'g'rimi?`, hint: "Tasdiqlash uchun yana bir marta bosing.", confirm: "Ha, saqlash" },
  ru: { warn: (debt: string, pay: string) => `Оплата больше долга: долг ${debt}, оплата ${pay}. Всё верно?`, hint: 'Нажмите ещё раз для подтверждения.', confirm: 'Да, сохранить' },
  en: { warn: (debt: string, pay: string) => `Payment exceeds the debt: debt ${debt}, payment ${pay}. Is this correct?`, hint: 'Click again to confirm.', confirm: 'Yes, save' },
} as const

export interface SupplierPaymentEdit { id: string; supplierId: string; amount: number; method: SupplierPaymentMethod; date: string; note: string }

export function SupplierPaymentDialog({
  open, onOpenChange, supplierId: fixedSupplierId, supplierName: fixedName, balance: fixedBalance, onSaved, choices, edit,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  supplierId: string | null
  supplierName: string
  balance: number
  onSaved: () => void
  /** When given and no supplier is fixed, the dialog shows a supplier picker. */
  choices?: { id: string; name: string; phone: string; balance: number }[]
  /** Edit an existing payment (update_supplier_payment) instead of creating one. */
  edit?: SupplierPaymentEdit | null
}) {
  const { t, language } = useLanguage()
  const { formatPrice } = useCurrency()
  const [pickedId, setPickedId] = useState('')
  const picked = choices?.find(c => c.id === pickedId)
  const supplierId = fixedSupplierId ?? (pickedId || null)
  const supplierName = fixedSupplierId ? fixedName : picked?.name ?? ''
  const balance = fixedSupplierId ? fixedBalance : picked?.balance ?? 0
  const [amount, setAmount] = useState('')
  const [method, setMethod] = useState<SupplierPaymentMethod>('cash')
  const [date, setDate] = useState(localYmd())
  const [note, setNote] = useState('')
  const [saving, setSaving] = useState(false)
  // Overpayment guard: the amount the user already confirmed once ("supplier|amount").
  const [overpayConfirmed, setOverpayConfirmed] = useState('')

  useEffect(() => {
    if (!open) return
    setOverpayConfirmed('')
    setPickedId(edit?.supplierId ?? '')
    setAmount(edit ? String(edit.amount) : '')
    setMethod(edit?.method ?? 'cash')
    setDate(edit?.date.slice(0, 10) ?? localYmd())
    setNote(edit?.note ?? '')
  }, [open, edit])

  const methodLabel: Record<SupplierPaymentMethod, string> = {
    cash: t('suppliersPage.cash'), card: t('suppliersPage.card'), transfer: t('suppliersPage.transfer'),
  }

  // Debt this payment can cover: current balance (same source as the supplier
  // list), plus the payment's own old amount when editing it for the same supplier.
  const amountValue = Number(amount) || 0
  const payableDebt = Math.max(0, balance + (edit && edit.supplierId === supplierId ? Number(edit.amount) : 0))
  const overpay = !!supplierId && amountValue > 0 && amountValue > payableDebt
  const overpayKey = `${supplierId ?? ''}|${amountValue}`
  const overpayArmed = overpay && overpayConfirmed === overpayKey
  const overpayText = OVERPAY_TEXT[language] ?? OVERPAY_TEXT.uz

  async function save() {
    const value = Number(amount)
    if (!supplierId) { toast.error(t('suppliersPage.selectSupplierFirst')); return }
    if (!value || value <= 0) { toast.error(t('suppliersPage.invalidAmount')); return }
    // Paying more than the debt needs an explicit second click (likely a typo).
    if (overpay && !overpayArmed) { setOverpayConfirmed(overpayKey); return }
    setSaving(true)
    const { error } = edit
      ? await createClient().rpc('update_supplier_payment' as never, {
        p_id: edit.id, p_supplier_id: supplierId, p_amount: value, p_payment_method: method, p_date: date, p_note: note.trim() || null,
      } as never)
      : await createClient().rpc('create_supplier_payment', {
        p_supplier_id: supplierId, p_amount: value, p_payment_method: method, p_date: date, p_note: note.trim() || null,
      })
    setSaving(false)
    if (error) { toast.error(t(supplierErrorKey(error.message))); return }
    toast.success(t(edit ? 'suppliersPage.paymentUpdated' : 'suppliersPage.paymentSaved'))
    onSaved()
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t(edit ? 'suppliersPage.editPaymentTitle' : 'suppliersPage.payTitle')}</DialogTitle>
        </DialogHeader>
        <div className="space-y-3">
          {!fixedSupplierId && choices && (
            <div>
              <span className={labelCls}>{t('suppliersPage.supplier')} *</span>
              <SearchSelect
                options={choices.map(c => ({ value: c.id, label: c.name, sublabel: c.phone || undefined }))}
                value={pickedId}
                onChange={setPickedId}
                placeholder={t('suppliersPage.select')}
              />
            </div>
          )}
          {supplierId && <div className="flex items-center justify-between rounded-lg bg-gray-50 dark:bg-gray-800/60 px-3 py-2.5 text-sm">
            <span className="font-medium text-gray-900 dark:text-gray-100">{supplierName}</span>
            <span className={cn('tabular-nums', balance > 0 ? 'text-red-600 dark:text-red-400' : 'text-gray-500 dark:text-gray-400')}>
              {t('suppliersPage.balance')}: {formatPrice(Math.max(0, balance))}
            </span>
          </div>}
          <label className="block">
            <span className={labelCls}>{t('suppliersPage.amount')} *</span>
            <NumberInput autoFocus inputMode="decimal" min={0} value={amount} onChange={e => setAmount(e.target.value)} className={supplierFieldCls} />
            {balance > 0 && (
              <button type="button" onClick={() => setAmount(String(balance))} className="mt-1 text-xs text-gray-600 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100 transition-colors">
                {t('suppliersPage.payAll')} ({formatPrice(balance)})
              </button>
            )}
            <div className="mt-2 empty:hidden"><SomConverter actions={[{ onApply: usd => setAmount(String(usd)) }]} /></div>
            {overpay && (
              <div
                role="alert"
                className={cn(
                  'mt-2 rounded-lg border px-3 py-2 text-xs',
                  overpayArmed
                    ? 'border-red-300 dark:border-red-800 bg-red-50 dark:bg-red-950/40 text-red-700 dark:text-red-300'
                    : 'border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-300',
                )}
              >
                <p className="font-medium">{overpayText.warn(formatPrice(payableDebt), formatPrice(amountValue))}</p>
                {overpayArmed && <p className="mt-0.5">{overpayText.hint}</p>}
              </div>
            )}
          </label>
          <div>
            <span className={labelCls}>{t('suppliersPage.method')}</span>
            <div className="inline-flex rounded-lg bg-gray-100 dark:bg-gray-800 p-0.5">
              {SUPPLIER_PAYMENT_METHODS.map(m => (
                <button
                  key={m}
                  type="button"
                  onClick={() => setMethod(m)}
                  className={cn(
                    'rounded-md px-3 py-1.5 text-xs font-medium transition-colors',
                    method === m
                      ? 'bg-blue-600 dark:bg-blue-500 shadow-sm border border-blue-600 dark:border-blue-500 text-white dark:text-white'
                      : 'border border-transparent text-gray-500 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100',
                  )}
                >
                  {methodLabel[m]}
                </button>
              ))}
            </div>
          </div>
          <label className="block">
            <span className={labelCls}>{t('suppliersPage.date')}</span>
            <DateInput value={date} onChange={e => setDate(e.target.value)} className={supplierFieldCls} />
          </label>
          <label className="block">
            <span className={labelCls}>{t('suppliersPage.note')}</span>
            <input value={note} onChange={e => setNote(e.target.value)} className={supplierFieldCls} />
          </label>
        </div>
        <DialogFooter className="mt-2">
          {(!supplierId || !(Number(amount) > 0)) && (
            <p className="mr-auto self-center text-xs text-amber-600 dark:text-amber-400">{t('ux.missing').replace('{list}', [!supplierId && t('ux.mSupplier'), !(Number(amount) > 0) && t('ux.mAmount')].filter(Boolean).join(', '))}</p>
          )}
          <Button variant="outline" onClick={() => onOpenChange(false)}>{t('suppliersPage.cancel')}</Button>
          <Button
            onClick={save}
            disabled={saving || !supplierId || !(Number(amount) > 0)}
            loading={saving}
            className={overpayArmed ? 'bg-red-600 hover:bg-red-700 text-white dark:bg-red-600 dark:hover:bg-red-700' : undefined}
          >
            {overpayArmed ? overpayText.confirm : t('suppliersPage.save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** Signed balance correction (supplier_adjustments, migration 20261115000002):
 *  "+" raises what we owe (e.g. a retro-bonus the supplier added), "−" lowers it.
 *  Affects the supplier balance and akt sverka only, never stock. */
export function SupplierAdjustmentDialog({
  open, onOpenChange, supplierId, supplierName, balance, onSaved,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  supplierId: string
  supplierName: string
  balance: number
  onSaved: () => void
}) {
  const { t } = useLanguage()
  const [direction, setDirection] = useState<'increase' | 'decrease'>('increase')
  const [amount, setAmount] = useState('')
  const [date, setDate] = useState(localYmd())
  const [note, setNote] = useState('')
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (!open) return
    setDirection('increase')
    setAmount('')
    setDate(localYmd())
    setNote('')
  }, [open])

  const value = Number(amount) || 0
  const signed = direction === 'increase' ? value : -value

  async function save() {
    if (!value || value <= 0) { toast.error(t('suppliersPage.invalidAmount')); return }
    if (!note.trim()) { toast.error(t('supplierAdjustment.noteRequired')); return }
    setSaving(true)
    const { error } = await (createClient().rpc as unknown as (fn: string, args: object) => PromiseLike<{ error: { message: string } | null }>)('create_supplier_adjustment', {
      p_supplier_id: supplierId, p_amount: signed, p_date: date, p_note: note.trim(),
    })
    setSaving(false)
    if (error) {
      toast.error(error.message.includes('create_supplier_adjustment') ? t('supplierAdjustment.notAvailable') : t(supplierErrorKey(error.message)))
      return
    }
    toast.success(t('supplierAdjustment.saved'))
    onSaved()
  }

  const segCls = (active: boolean) => cn(
    'rounded-md px-3 py-1.5 text-xs font-medium transition-colors',
    active
      ? 'bg-blue-600 dark:bg-blue-500 shadow-sm border border-blue-600 dark:border-blue-500 text-white dark:text-white'
      : 'border border-transparent text-gray-500 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100',
  )

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t('supplierAdjustment.title')}</DialogTitle>
        </DialogHeader>
        <div className="space-y-3">
          <div className="flex items-center justify-between rounded-lg bg-gray-50 dark:bg-gray-800/60 px-3 py-2.5 text-sm">
            <span className="font-medium text-gray-900 dark:text-gray-100">{supplierName}</span>
            <BalanceBadge balance={balance} />
          </div>
          <div>
            <span className={labelCls}>{t('supplierAdjustment.direction')}</span>
            <div className="inline-flex rounded-lg bg-gray-100 dark:bg-gray-800 p-0.5">
              <button type="button" onClick={() => setDirection('increase')} className={segCls(direction === 'increase')}>{t('supplierAdjustment.increase')}</button>
              <button type="button" onClick={() => setDirection('decrease')} className={segCls(direction === 'decrease')}>{t('supplierAdjustment.decrease')}</button>
            </div>
          </div>
          <label className="block">
            <span className={labelCls}>{t('suppliersPage.amount')} *</span>
            <NumberInput autoFocus inputMode="decimal" min={0} value={amount} onChange={e => setAmount(e.target.value)} className={supplierFieldCls} />
          </label>
          <label className="block">
            <span className={labelCls}>{t('suppliersPage.date')}</span>
            <DateInput value={date} onChange={e => setDate(e.target.value)} className={supplierFieldCls} />
          </label>
          <label className="block">
            <span className={labelCls}>{t('suppliersPage.note')} *</span>
            <input value={note} onChange={e => setNote(e.target.value)} placeholder={t('supplierAdjustment.notePlaceholder')} className={supplierFieldCls} />
          </label>
          {value > 0 && (
            <div className="flex items-center justify-between text-sm text-gray-500 dark:text-gray-400">
              <span>{t('supplierAdjustment.after')}</span>
              <BalanceBadge balance={balance + signed} />
            </div>
          )}
          <p className="text-xs text-gray-400 dark:text-gray-500">{t('supplierAdjustment.hint')}</p>
        </div>
        <DialogFooter className="mt-2">
          <Button variant="outline" onClick={() => onOpenChange(false)}>{t('suppliersPage.cancel')}</Button>
          <Button onClick={save} disabled={saving} loading={saving}>{t('suppliersPage.save')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** Supplier balance from OUR side: balance = what we owe, shown as
 *  −X red (we owe) or +X green (prepaid, the supplier owes us). */
export function BalanceBadge({ balance }: { balance: number }) {
  const { t } = useLanguage()
  const { formatPrice } = useCurrency()
  if (Math.abs(balance) < 0.5) {
    return <span className="rounded-full px-2 py-0.5 text-xs bg-green-100 text-green-700 dark:bg-green-950/50 dark:text-green-400">{t('suppliersPage.settled')}</span>
  }
  if (balance < 0) {
    return <span className="font-semibold tabular-nums text-emerald-600 dark:text-emerald-400">+{formatPrice(-balance)}</span>
  }
  return <span className="font-semibold tabular-nums text-red-600 dark:text-red-400">−{formatPrice(balance)}</span>
}
