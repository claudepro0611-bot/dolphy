'use client'

import { useEffect, useState } from 'react'
import { toast } from '@/lib/toast'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { createClient } from '@/lib/supabase/client'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { useSession } from '@/lib/session/SessionContext'
import { useIsMultiBranch, useWriteBranchId } from '@/lib/session/useBranch'
import { BranchSelect } from '@/components/filiallar/BranchSelect'
import { branchRpcErrorKey } from '@/components/customers/branchUi'
import { CurrencyAmountField, emptyCurrencyAmount, fxNote, toBase, type CurrencyAmount } from '@/components/ui/CurrencyAmountField'
import type { Customer } from '@/lib/types'
import { SearchSelect } from '@/components/ui/SearchSelect'
import { untypedRpc } from '@/lib/approvals'
import { normalizeUzPhone } from '@/lib/utils/formatters'

// '' = no price list: the customer buys at the regular sale price.
const NO_LIST = '__none__'
/** Default list for a new customer: the one named "Sotuv..." (sale), else none. */
const isSaleList = (name: string) => /^(sotuv|продаж|sale)/i.test(name.trim())

/** Customer form (Tamweel model): create, or edit when customerId is set. */
export function AddCustomerDialog({ open, onOpenChange, onCreated, customerId }: { open: boolean; onOpenChange: (open: boolean) => void; onCreated?: (id?: string) => void; customerId?: string | null }) {
  const editing = !!customerId
  const { t } = useLanguage()
  const { branches, canSeeAllBranches, activeBranchId, profile } = useSession()
  const isMultiBranch = useIsMultiBranch()
  const writeBranchId = useWriteBranchId()
  // Owner/admin on "All branches" pick the branch explicitly; everyone else
  // writes to the active (or own) branch.
  const showBranchSelect = isMultiBranch && canSeeAllBranches && activeBranchId === null
  const activeBranches = branches.filter(b => b.isActive)
  const [pickedBranchId, setPickedBranchId] = useState<string | null>(null)
  const branchId = showBranchSelect ? (pickedBranchId ?? writeBranchId) : writeBranchId
  const [saving, setSaving] = useState(false)
  // Optional opening debt (the customer already owes us), UZS or USD.
  const [openingDebt, setOpeningDebt] = useState<CurrencyAmount>(emptyCurrencyAmount)
  // Edit: current opening debt (UZS) from nasiya; owner/admin may change it
  // (set_customer_opening_debt, migration 20261206000001). null = not loaded.
  const [openingLoaded, setOpeningLoaded] = useState<number | null>(null)
  const canEditOpening = profile?.role === 'owner' || profile?.role === 'admin'
  const [form, setForm] = useState({
    fullName: '', phone: '', email: '', address: '', status: 'New' as Customer['status'],
  })
  const setIsAddOpen = onOpenChange
  const isAddOpen = open
  const fetchCustomers = (id?: string) => onCreated?.(id)
  // Price list ("Narxlar ro'yxati"): picked here, not on the price list page.
  const [lists, setLists] = useState<{ id: string; name: string }[]>([])
  const [priceListId, setPriceListId] = useState('')
  // VIP discount % (set_customer_vip): empty = no discount.
  const [vip, setVip] = useState('')
  const [vipLoaded, setVipLoaded] = useState('')

  useEffect(() => {
    if (!open) return
    let alive = true
    const supabase = createClient()
    ;(async () => {
      const { data: pl } = await supabase.from('price_lists').select('id, name, is_active').order('created_at')
      const active = ((pl ?? []) as { id: string; name: string; is_active: boolean }[]).filter(l => l.is_active)
      if (!alive) return
      setLists(active)
      if (customerId) {
        const { data: c } = await supabase.from('customers').select('full_name, phone, email, address, status, price_list_id, vip_discount_percent').eq('id', customerId).maybeSingle()
        if (!alive || !c) return
        const row = c as { full_name: string; phone: string | null; email: string | null; address: string | null; status: string; price_list_id: string | null; vip_discount_percent: number | null }
        const v = row.vip_discount_percent && Number(row.vip_discount_percent) > 0 ? String(Number(row.vip_discount_percent)) : ''
        setVip(v)
        setVipLoaded(v)
        setForm({ fullName: row.full_name, phone: row.phone ?? '', email: row.email ?? '', address: row.address ?? '', status: (row.status as Customer['status']) || 'New' })
        setPriceListId(row.price_list_id ?? NO_LIST)
        const { data: op } = await supabase.from('nasiya_transactions').select('amount')
          .eq('customer_id', customerId).eq('type', 'given').eq('status', 'posted').is('related_transaction_id', null)
          .or("note.ilike.Boshlang'ich*,note.ilike.Начальный долг*,note.ilike.Opening debt*")
          .order('created_at').order('id').limit(1)
        if (!alive) return
        const amount = Number((op as { amount: number }[] | null)?.[0]?.amount ?? 0)
        setOpeningLoaded(amount)
        setOpeningDebt({ ...emptyCurrencyAmount(), amount: amount ? String(amount) : '' })
      } else {
        setOpeningLoaded(null)
        setOpeningDebt(emptyCurrencyAmount)
        setForm({ fullName: '', phone: '', email: '', address: '', status: 'New' })
        setVip('')
        setVipLoaded('')
        setPriceListId(active.find(l => isSaleList(l.name))?.id ?? NO_LIST)
      }
    })()
    return () => { alive = false }
  }, [open, customerId])

  const listValue = priceListId === NO_LIST || !priceListId ? null : priceListId
  const vipNum = vip.trim() === '' ? null : Number(vip.replace(',', '.'))
  const vipInvalid = vipNum !== null && (!Number.isFinite(vipNum) || vipNum < 0 || vipNum > 100)

  async function saveVip(id: string): Promise<boolean> {
    if (vip.trim() === vipLoaded.trim()) return true
    const { error } = await createClient().rpc('set_customer_vip', { p_customer_id: id, p_vip_discount_percent: vipNum && vipNum > 0 ? vipNum : null } as never)
    if (error) { toast.error(error.message.includes('forbidden') ? t('custForm.vipForbidden') : t('common.error')); return false }
    return true
  }

  async function saveEdit() {
    if (!customerId) return
    if (!form.fullName.trim() || !form.phone.trim()) { toast.error(t('customers.requiredError')); return }
    if (vipInvalid) { toast.error(t('custForm.vipInvalid')); return }
    setSaving(true)
    const { error } = await untypedRpc(createClient(), 'update_customer', {
      p_id: customerId, p_full_name: form.fullName.trim(), p_phone: normalizeUzPhone(form.phone),
      p_email: form.email.trim() || null, p_address: form.address.trim() || null, p_status: form.status, p_price_list_id: listValue,
    })
    setSaving(false)
    if (error) { toast.error(t(branchRpcErrorKey(error.message) ?? 'common.error')); return }
    if (!await saveVip(customerId)) return
    if (canEditOpening && openingLoaded !== null) {
      const next = openingDebt.amount ? toBase(openingDebt) : 0
      if (openingDebt.amount && next <= 0) { toast.error(t(openingDebt.currency === 'USD' ? 'currencyField.rateRequired' : 'customers.karta.requiredAmountError')); return }
      if (Math.abs(next - openingLoaded) >= 0.01) {
        const fx = fxNote(openingDebt)
        const { error: opError } = await untypedRpc(createClient(), 'set_customer_opening_debt', {
          p_customer_id: customerId, p_amount: next, p_note: [t('currencyField.openingDebt'), fx].filter(Boolean).join(': '),
        })
        if (opError) { toast.error(`${t('currencyField.openingDebtFailed')}: ${t(branchRpcErrorKey(opError.message) ?? 'common.error')}`); return }
      }
    }
    setIsAddOpen(false)
    toast.success(t('custForm.saved'))
    fetchCustomers()
  }

  async function addCustomer() {
    if (!form.fullName.trim() || !form.phone.trim()) {
      toast.error(t('customers.requiredError'))
      return
    }
    const debtUzs = toBase(openingDebt)
    if (openingDebt.amount && debtUzs <= 0) {
      toast.error(t(openingDebt.currency === 'USD' ? 'currencyField.rateRequired' : 'customers.karta.requiredAmountError'))
      return
    }
    setSaving(true)
    const supabase = createClient()

    // p_branch_id is only sent in multi-branch companies so single-branch
    // installs keep working against the pre-branch create_customer signature.
    const args = {
      p_full_name: form.fullName.trim(),
      p_phone: normalizeUzPhone(form.phone),
      p_email: form.email.trim() || null,
      p_address: form.address.trim() || null,
      p_status: form.status,
      ...(isMultiBranch && branchId ? { p_branch_id: branchId } : {}),
    }
    const { data: newId, error } = await supabase.rpc('create_customer', args as { p_full_name: string; p_phone: string; p_email: string | null; p_address: string | null; p_status?: string })

    if (error) {
      setSaving(false)
      toast.error(t(branchRpcErrorKey(error.message) ?? 'common.error'))
      return
    }

    if (newId && vipNum && vipNum > 0 && !vipInvalid) await saveVip(newId as string)
    if (newId && listValue) {
      const { error: plError } = await supabase.rpc('set_customer_price_list', { p_customer_id: newId as string, p_price_list_id: listValue })
      if (plError) toast.error(t(branchRpcErrorKey(plError.message) ?? 'common.error'))
    }

    // Opening debt = one manual nasiya ("given") on the new customer.
    if (debtUzs > 0 && newId) {
      const fx = fxNote(openingDebt)
      const { error: debtError } = await supabase.rpc('give_nasiya', {
        p_customer_id: newId as string,
        p_amount: debtUzs,
        p_related_transaction_id: null as unknown as string,
        p_note: [t('currencyField.openingDebt'), fx].filter(Boolean).join(': '),
      })
      if (debtError) toast.error(`${t('currencyField.openingDebtFailed')}: ${t(branchRpcErrorKey(debtError.message) ?? 'common.error')}`)
    }

    setSaving(false)

    setForm({ fullName: '', phone: '', email: '', address: '', status: 'New' })
    setOpeningDebt(emptyCurrencyAmount)
    setPickedBranchId(null)
    setIsAddOpen(false)
    toast.success(t('customers.addSuccess'))
    fetchCustomers((newId as string | null) ?? undefined)
  }

  return (
      <Dialog open={isAddOpen} onOpenChange={setIsAddOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{editing ? t('custForm.editTitle') : t('customers.addTitle')}</DialogTitle>
          </DialogHeader>
          <div className="space-y-3 mt-2">
            {[
              { label: t('customers.fullNameLabel'), key: 'fullName', placeholder: t('customers.fullNamePlaceholder') },
              { label: t('customers.phoneLabel'), key: 'phone', placeholder: t('customers.phonePlaceholder') },
              { label: t('customers.emailLabel'), key: 'email', placeholder: t('customers.emailPlaceholder') },
              { label: t('customers.addressLabel'), key: 'address', placeholder: t('customers.addressPlaceholder') },
            ].map(({ label, key, placeholder }) => (
              <div key={key}>
                <label className="block text-[13px] font-medium text-gray-700 dark:text-gray-300 mb-1">{label}</label>
                <input
                  type="text"
                  placeholder={placeholder}
                  value={form[key as keyof typeof form] as string}
                  onChange={e => setForm(prev => ({ ...prev, [key]: e.target.value }))}
                  className="w-full h-9 rounded-lg border border-gray-200 dark:border-gray-700 px-3 text-sm text-gray-900 dark:text-gray-100 placeholder:text-gray-400 outline-none focus:border-gray-400 dark:focus:border-gray-500 transition-colors"
                />
              </div>
            ))}
            <div>
              <label className="block text-[13px] font-medium text-gray-700 dark:text-gray-300 mb-1">{t('customers.statusLabel')}</label>
              <select
                value={form.status}
                onChange={e => setForm(prev => ({ ...prev, status: e.target.value as Customer['status'] }))}
                className="w-full h-9 rounded-lg border border-gray-200 dark:border-gray-700 px-3 text-sm text-gray-900 dark:text-gray-100 outline-none focus:border-gray-400 dark:focus:border-gray-500 bg-white dark:bg-gray-900"
              >
                <option value="New">{t('customers.statusNew')}</option>
                <option value="Regular">Regular</option>
                <option value="VIP">VIP</option>
              </select>
            </div>
            <div>
              <label className="block text-[13px] font-medium text-gray-700 dark:text-gray-300 mb-1">{t('custForm.priceList')}</label>
              <SearchSelect
                options={[{ value: NO_LIST, label: t('custForm.noList') }, ...lists.map(l => ({ value: l.id, label: l.name }))]}
                value={priceListId}
                onChange={v => setPriceListId(v || NO_LIST)}
                placeholder={t('custForm.priceListPh')}
              />
              <p className="mt-1 text-xs text-gray-400 dark:text-gray-500">{t('custForm.priceListHint')}</p>
            </div>
            <div>
              <label className="block text-[13px] font-medium text-gray-700 dark:text-gray-300 mb-1">{t('custForm.vip')}</label>
              <div className="relative">
                <input inputMode="decimal" value={vip} onChange={e => setVip(e.target.value.replace(/[^\d.,]/g, '').slice(0, 5))} placeholder="0"
                  className={`w-full h-9 rounded-lg border ${vipInvalid ? 'border-red-300 dark:border-red-500/50' : 'border-gray-200 dark:border-gray-700'} bg-white dark:bg-gray-900 pl-3 pr-8 text-sm text-gray-900 dark:text-gray-100 outline-none focus:border-gray-400 dark:focus:border-gray-500`} />
                <span className="absolute right-3 top-1/2 -translate-y-1/2 text-sm text-gray-400">%</span>
              </div>
              <p className="mt-1 text-xs text-gray-400 dark:text-gray-500">{t('custForm.vipHint')}</p>
            </div>
            {(!editing || (canEditOpening && openingLoaded !== null)) && (<div>
              <label className="block text-[13px] font-medium text-gray-700 dark:text-gray-300 mb-1">{t('currencyField.openingDebt')}</label>
              <CurrencyAmountField
                value={openingDebt}
                onChange={setOpeningDebt}
                className="w-full h-9 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 text-sm text-gray-900 dark:text-gray-100 placeholder:text-gray-400 outline-none focus:border-gray-400 dark:focus:border-gray-500 transition-colors"
              />
              <p className="mt-1 text-xs text-gray-400 dark:text-gray-500">{t('currencyField.openingDebtHint')}</p>
            </div>)}
            {showBranchSelect && !editing && (
              <BranchSelect value={branchId ?? ''} onChange={setPickedBranchId} options={activeBranches} allBranches={branches} />
            )}
          </div>
          <DialogFooter className="mt-4">
            <Button variant="outline" onClick={() => setIsAddOpen(false)}>{t('common.cancel')}</Button>
            <Button onClick={editing ? saveEdit : addCustomer} disabled={saving} loading={saving}>
              {t('common.save')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
  )
}
