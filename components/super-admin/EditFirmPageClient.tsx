'use client'

// Firm card (super admin -> Firmalar -> firm): every setting of one firm in
// one place, split into tabs, each with its own Saqlash:
//   Asosiy            name, phone, address, status, business type
//   Bo'limlar/modullar do'kon / zavod sections + paid modules (FirmPlanPanel)
//   Tarif va to'lov   monthly fee breakdown, balance, due date, contract penalty
//   Limitlar          users / warehouses / branches
//   Menyu va sozlamalar menu modules of every section that is on (both on = one
//                      menu picked from both) + retail shop type / functions
// The tab is kept in ?tab= so a link can open it directly (Firmalar -> Modullar).

import { useState } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import { ArrowLeft, Blocks, Building2, Copy, CreditCard, Eye, EyeOff, Gauge, KeyRound, Store } from 'lucide-react'
import { toast } from '@/lib/toast'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { confirmAction } from '@/lib/confirm'
import { CompanyFormFields, type CompanyFormValues } from '@/components/super-admin/CompanyFormFields'
import { FirmPlanPanel } from '@/components/super-admin/FirmPlanPanel'
import { ShopProfileEditor } from '@/components/sozlamalar/ShopProfileCard'
import {
  resetCompanyOwnerPassword, setCompanyRetailSettings, updateCompany,
  type CompanyRow, type CompanyShopConfig,
} from '@/app/(dashboard)/super-admin/actions'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { toBusinessType } from '@/lib/business-type'
import type { RetailConfig } from '@/lib/retail-profile'

type Tab = 'main' | 'modules' | 'billing' | 'limits' | 'shop'
const TABS: { key: Tab; label: string; icon: typeof Building2 }[] = [
  { key: 'main', label: 'Asosiy', icon: Building2 },
  { key: 'modules', label: "Bo'limlar va modullar", icon: Blocks },
  { key: 'billing', label: "Tarif va to'lov", icon: CreditCard },
  { key: 'limits', label: 'Limitlar', icon: Gauge },
  { key: 'shop', label: "Menyu va sozlamalar", icon: Store },
]
const isTab = (v: string | null): v is Tab => TABS.some(x => x.key === v)

export function EditFirmPageClient({ company, shopConfig }: { company: CompanyRow; shopConfig: CompanyShopConfig }) {
  const router = useRouter()
  const params = useSearchParams()
  const { t } = useLanguage()
  const tabs = TABS
  const initialTab = params.get('tab')
  const [tab, setTab] = useState<Tab>(isTab(initialTab) ? initialTab : 'main')
  const [dirty, setDirty] = useState(false)

  const initialForm = (): CompanyFormValues => ({
    name: company.name,
    login: company.login ?? '',
    password: '',
    phone: company.phone ?? '',
    address: company.address ?? '',
    status: company.status,
    userLimit: company.userLimit,
    warehouseLimit: company.warehouseLimit,
    branchLimit: company.branchLimit,
    businessType: company.businessType,
  })
  const [form, setForm] = useState<CompanyFormValues>(initialForm)
  const [submitting, setSubmitting] = useState(false)
  const formDirty = JSON.stringify(form) !== JSON.stringify(initialForm())

  const [retail, setRetail] = useState<RetailConfig>(shopConfig.retail)

  // Login / new password of the firm owner.
  const [newPassword, setNewPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [savingPassword, setSavingPassword] = useState(false)
  async function copy(text: string) {
    try { await navigator.clipboard.writeText(text); toast.success('Nusxalandi') } catch { toast.error(t('common.error')) }
  }
  async function savePassword() {
    if (newPassword.length < 8) { toast.error("Parol kamida 8 belgidan iborat bo'lishi kerak"); return }
    setSavingPassword(true)
    const r = await resetCompanyOwnerPassword(company.id, newPassword)
    setSavingPassword(false)
    if (r.error) { toast.error(r.error); return }
    toast.success("Yangi parol saqlandi — uni firma egasiga bering")
    setShowPassword(true)
  }

  async function switchTab(next: Tab) {
    if (next === tab) return
    if ((dirty || (tab === 'main' && formDirty)) && !await confirmAction("Saqlanmagan o'zgarishlar bor. Ularni bekor qilib boshqa bo'limga o'tasizmi?")) return
    if (tab === 'main') setForm(initialForm())
    setDirty(false)
    setTab(next)
    const url = new URL(window.location.href)
    url.searchParams.set('tab', next)
    window.history.replaceState(null, '', url.toString())
  }

  async function handleSubmit() {
    setSubmitting(true)
    // Limits are edited (and saved) only in the Limitlar tab: send the
    // firm's current ones so this save never overwrites them.
    const result = await updateCompany(company.id, {
      name: form.name,
      phone: form.phone,
      address: form.address,
      status: form.status,
      userLimit: company.userLimit,
      warehouseLimit: company.warehouseLimit,
      businessType: toBusinessType(form.businessType),
    })
    setSubmitting(false)
    if ('error' in result && result.error) {
      toast.error(/business_type_immutable/.test(result.error) ? t('productionErrors.business_type_immutable') : result.error)
      return
    }
    toast.success('Firma yangilandi')
    router.refresh()
  }

  async function handleSaveRetail(cfg: RetailConfig): Promise<{ error?: string }> {
    const result = await setCompanyRetailSettings(company.id, cfg)
    if ('error' in result && result.error) return { error: result.error }
    if ('retail' in result && result.retail) setRetail(result.retail)
    return {}
  }

  const onPlanSaved = () => { setDirty(false); router.refresh() }

  return (
    <div className="w-full space-y-4">
      <button
        onClick={() => router.push('/super-admin/firms')}
        className="flex items-center gap-1.5 text-[13px] font-medium text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-200 transition-colors"
      >
        <ArrowLeft className="h-3.5 w-3.5" />
        Firmalar
      </button>

      <div className="flex flex-wrap items-center gap-3">
        <h1 className="text-xl font-semibold text-gray-900 dark:text-gray-100">{company.name}</h1>
        <span className={cn('rounded-full px-2 py-0.5 text-xs font-medium',
          company.status === 'active' ? 'bg-green-100 text-green-700 dark:bg-green-950/50 dark:text-green-400' : 'bg-gray-100 text-gray-600 dark:bg-gray-800 dark:text-gray-400')}>
          {company.status === 'active' ? 'Faol' : 'Nofaol'}
        </span>
        {company.modules.retail && <span className="rounded-full bg-gray-100 dark:bg-gray-800 px-2 py-0.5 text-xs text-gray-600 dark:text-gray-300">Do&apos;kon</span>}
        {company.modules.production && <span className="rounded-full bg-gray-100 dark:bg-gray-800 px-2 py-0.5 text-xs text-gray-600 dark:text-gray-300">Zavod</span>}
        {company.login && <span className="text-sm text-gray-400 dark:text-gray-500">login: {company.login}</span>}
      </div>

      <div className="flex gap-1 overflow-x-auto rounded-xl border border-gray-100 dark:border-gray-800 bg-gray-50 dark:bg-gray-900/60 p-1">
        {tabs.map(x => (
          <button key={x.key} type="button" onClick={() => { void switchTab(x.key) }}
            className={cn('flex h-9 shrink-0 items-center gap-1.5 rounded-lg border px-3.5 text-[13px] font-medium transition-colors',
              tab === x.key
                ? 'border-gray-100 dark:border-gray-700 bg-white dark:bg-gray-900 text-gray-900 dark:text-gray-100 shadow-sm'
                : 'border-transparent text-gray-500 dark:text-gray-400 hover:text-gray-800 dark:hover:text-gray-200')}>
            <x.icon className="h-4 w-4" />
            {x.label}
          </button>
        ))}
      </div>

      {tab === 'main' && (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-[1fr_380px] items-start">
        <div className="rounded-xl border border-gray-100 dark:border-gray-800 bg-white dark:bg-gray-900 shadow-sm p-6">
          <CompanyFormFields values={form} onChange={setForm} mode="edit" />
          <div className="mt-6 flex items-center justify-between border-t border-gray-100 dark:border-gray-800 pt-4">
            <span className="text-sm text-amber-600 dark:text-amber-400">{formDirty ? "O'zgarishlar saqlanmagan" : ''}</span>
            <div className="flex gap-2">
              {formDirty && <Button variant="outline" onClick={() => setForm(initialForm())}>Bekor qilish</Button>}
              <Button onClick={handleSubmit} disabled={submitting || !formDirty} loading={submitting}>Saqlash</Button>
            </div>
          </div>
        </div>

        <div className="rounded-xl border border-gray-100 dark:border-gray-800 bg-white dark:bg-gray-900 shadow-sm p-6 space-y-4">
          <h3 className="flex items-center gap-2 text-sm font-semibold text-gray-900 dark:text-gray-100"><KeyRound className="h-4 w-4 text-gray-400" /> Kirish ma&apos;lumotlari</h3>
          <div>
            <p className="mb-1 text-[12px] text-gray-500 dark:text-gray-400">Login</p>
            <div className="flex items-center gap-2">
              <span className="flex-1 rounded-lg border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-800/60 px-3 py-2 font-mono text-sm text-gray-900 dark:text-gray-100">{company.login ?? '—'}</span>
              {company.login && (
                <button type="button" onClick={() => { void copy(company.login!) }} title="Nusxalash"
                  className="flex h-9 w-9 items-center justify-center rounded-lg border border-gray-200 dark:border-gray-700 text-gray-500 hover:bg-gray-50 dark:hover:bg-gray-800"><Copy className="h-4 w-4" /></button>
              )}
            </div>
          </div>
          <div>
            <p className="mb-1 text-[12px] text-gray-500 dark:text-gray-400">Yangi parol</p>
            <div className="flex items-center gap-2">
              <div className="relative flex-1">
                <input type={showPassword ? 'text' : 'password'} value={newPassword} onChange={e => setNewPassword(e.target.value)} placeholder="Kamida 8 belgi"
                  autoComplete="new-password"
                  className="h-9 w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 pr-9 font-mono text-sm text-gray-900 dark:text-gray-100 outline-none focus:border-gray-400 dark:focus:border-gray-500" />
                <button type="button" onClick={() => setShowPassword(v => !v)} className="absolute right-2.5 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600">
                  {showPassword ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                </button>
              </div>
              {newPassword && (
                <button type="button" onClick={() => { void copy(newPassword) }} title="Nusxalash"
                  className="flex h-9 w-9 items-center justify-center rounded-lg border border-gray-200 dark:border-gray-700 text-gray-500 hover:bg-gray-50 dark:hover:bg-gray-800"><Copy className="h-4 w-4" /></button>
              )}
            </div>
            <p className="mt-1.5 text-[11.5px] text-gray-400 dark:text-gray-500">Joriy parol shifrlangan holda saqlanadi, uni ko&apos;rib bo&apos;lmaydi. Yangi parol qo&apos;yib, firma egasiga berasiz.</p>
          </div>
          <div className="flex justify-end">
            <Button onClick={savePassword} disabled={savingPassword || newPassword.length < 8} loading={savingPassword}>Parolni o&apos;zgartirish</Button>
          </div>
        </div>
        </div>
      )}

      {(tab === 'modules' || tab === 'billing' || tab === 'limits') && (
        <FirmPlanPanel key={tab} company={company} part={tab} onSaved={onPlanSaved} onDirtyChange={setDirty} />
      )}

      {tab === 'shop' && (
        <ShopProfileEditor value={retail} features={shopConfig.features} modules={company.modules} onSave={handleSaveRetail} />
      )}
    </div>
  )
}
