'use client'

// Firm card tabs (super admin -> Firmalar -> firm): "Bo'limlar va modullar",
// "Tarif va to'lov" and "Limitlar". One panel per tab, each with its own
// Saqlash; it (re)loads the firm's features / billing when mounted, so a
// tab always shows what the previous tab saved. monthly_fee is always
// re-synced to the calculated total on save (base fee + active modules).

import { NumberInput } from '@/components/ui/NumberInput'
import { useEffect, useState } from 'react'
import { Loader2 } from 'lucide-react'
import { toast } from '@/lib/toast'
import { Switch } from '@/components/ui/switch'
import { createClient } from '@/lib/supabase/client'
import type { CompanyRow } from '@/app/(dashboard)/super-admin/actions'
import { getCompanyBilling, setCompanySections, updateCompanyBilling } from '@/app/(dashboard)/super-admin/actions'

/** payment_due_date is a timestamptz: show its Asia/Tashkent calendar day (a plain slice shows the day before). */
function tashkentYmd(v: string | null | undefined): string {
  if (!v) return ''
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return v
  const d = new Date(v)
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString('en-CA', { timeZone: 'Asia/Tashkent' })
}
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { companyModules, type CompanyModules } from '@/lib/business-type'
import { SectionSwitches, isSectionKey, sectionsBothOff, sectionsEqual, type SectionKey } from '@/components/super-admin/SectionSwitches'
import { DateInput } from '@/components/ui/date-input'

interface FeatureDefRow {
  key: string
  name: string
  description: string | null
  price_usd: number
  is_core: boolean
  business_types: string[] | null
}

interface CompanyFeatureRow {
  feature_key: string
  is_active: boolean
  expires_at: string | null
}

interface CompanyLimitsRow {
  user_limit: number
  warehouse_limit: number
  branch_limit: number
  balance: number
  payment_due_date: string | null
  has_contract: boolean
  daily_penalty: number
  penalty_days: number
  total_penalty: number
  max_grace_days: number
}

const BASE_FEE = 199000
const MODULE_PRICES_UZS: Record<string, number> = {
  hr: 120000,
  marketing: 120000,
  reports: 60000,
  barcode: 60000,
  excel_import: 60000,
}

interface FeatureCard {
  key: string
  name: string
  description: string
  priceUsd: number
  isCore: boolean
  isActive: boolean
}

export type FirmPlanPart = 'modules' | 'billing' | 'limits'

interface FirmPlanPanelProps {
  company: CompanyRow
  part: FirmPlanPart
  /** Called after a successful save (refresh the page data). */
  onSaved?: () => void
  /** Unsaved changes in this panel (the page warns before switching tabs). */
  onDirtyChange?: (dirty: boolean) => void
}

export function FirmPlanPanel({ company, part, onSaved, onDirtyChange }: FirmPlanPanelProps) {
  const open = true
  const { t } = useLanguage()
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [features, setFeatures] = useState<FeatureCard[]>([])
  const [pendingChanges, setPendingChanges] = useState<Record<string, boolean>>({})
  const [companyLimits, setCompanyLimits] = useState<CompanyLimitsRow | null>(null)
  const [pendingLimits, setPendingLimits] = useState<{
    user_limit?: number; warehouse_limit?: number; branch_limit?: number; balance?: number; payment_due_date?: string
    has_contract?: boolean; daily_penalty?: number; max_grace_days?: number
  }>({})
  const [clearingPenalty, setClearingPenalty] = useState(false)
  // Effective sections as loaded (companyModules) and as edited.
  const [initialSections, setInitialSections] = useState<CompanyModules | null>(null)
  const [sections, setSections] = useState<CompanyModules | null>(null)
  // Distributsiya lives in the Bo'limlar block (company_features 'distribution').
  const [initialDistribution, setInitialDistribution] = useState(false)
  const [distribution, setDistribution] = useState(false)

  useEffect(() => {
    if (!open || !company) return

    let cancelled = false
    async function load() {
      if (!company) return
      setLoading(true)
      setPendingChanges({})
      setPendingLimits({})
      const supabase = createClient()
      const [{ data: defs, error: defsError }, { data: cf, error: cfError }, { data: companyData }] = await Promise.all([
        supabase.from('feature_definitions').select('key, name, description, price_usd, is_core, business_types').order('is_core', { ascending: false }),
        supabase.from('company_features').select('feature_key, is_active, expires_at').eq('company_id', company.id),
        // Server action (service role): the browser client only sees the own firm.
        getCompanyBilling(company.id).then(r => ({ data: 'data' in r ? r.data : null })),
      ])
      if (defsError || cfError || !defs) {
        setLoading(false)
        toast.error('Xatolik yuz berdi')
        return
      }

      const cfRows = (cf as CompanyFeatureRow[] | null) ?? []
      const activeMap = new Map(cfRows.map(row => [row.feature_key, row.is_active]))
      const loadedSections = companyModules(company.businessType, cfRows)
      // Only modules that apply to this firm's business type; the section
      // switches ('retail' / 'production') have their own block above.
      const cards: FeatureCard[] = (defs as FeatureDefRow[])
        .filter(d => !isSectionKey(d.key) && d.key !== 'distribution')
        .filter(d => (d.business_types ?? ['retail']).includes(company.businessType))
        .map(d => ({
        key: d.key,
        name: d.name,
        description: d.description ?? '',
        priceUsd: Number(d.price_usd),
        isCore: d.is_core,
        isActive: d.is_core ? true : (activeMap.get(d.key) ?? false),
      }))

      if (!cancelled) {
        setFeatures(cards)
        setInitialSections(loadedSections)
        setSections(loadedSections)
        setInitialDistribution(activeMap.get('distribution') ?? false)
        setDistribution(activeMap.get('distribution') ?? false)
        setCompanyLimits((companyData as CompanyLimitsRow | null) ?? null)
        setLoading(false)
      }
    }
    load()
    return () => { cancelled = true }
  }, [open, company])

  function handleToggle(featureKey: string, next: boolean) {
    setFeatures(prev => prev.map(f => (f.key === featureKey ? { ...f, isActive: next } : f)))
    setPendingChanges(prev => ({ ...prev, [featureKey]: next }))
  }

  function handleSectionToggle(key: SectionKey, next: boolean) {
    setSections(prev => (prev ? { ...prev, [key]: next } : prev))
  }

  const distributionChanged = distribution !== initialDistribution
  const sectionsChanged = (!!sections && !!initialSections && !sectionsEqual(sections, initialSections)) || distributionChanged
  const sectionsInvalid = !!sections && sectionsBothOff(sections) && !distribution

  const activeModules = features.filter(f => f.isActive && MODULE_PRICES_UZS[f.key])
  const calculatedFee = BASE_FEE + activeModules.reduce((sum, f) => sum + MODULE_PRICES_UZS[f.key], 0)

  async function handleSave() {
    if (!company) return
    if (sectionsInvalid) { toast.error(t('production.superAdmin.sections.bothOff')); return }
    const hasFeatureChanges = Object.keys(pendingChanges).length > 0 || sectionsChanged
    const limitEntries = Object.keys(pendingLimits)
    if (!hasFeatureChanges && limitEntries.length === 0) return

    setSaving(true)
    const supabase = createClient()
    let hasError = false
    // The dollar module refuses a firm that already has amounts (they are not converted).
    let currencyBlocked = false

    // Upsert every non-core feature (not just the ones toggled this
    // session) so every company always has a row per feature — a missing
    // row and an explicit is_active: false row were previously
    // indistinguishable, which made "is this feature really off, or just
    // never touched" impossible to answer from the data alone.
    if (hasFeatureChanges) {
      const allFeatureUpdates = features
        .filter(f => !f.isCore)
        .map(f => ({
          company_id: company.id,
          feature_key: f.key,
          is_active: f.isActive,
          activated_at: new Date().toISOString(),
        }))

      if (allFeatureUpdates.length > 0) {
        const { error } = await supabase
          .from('company_features')
          .upsert(allFeatureUpdates, { onConflict: 'company_id,feature_key' })
        if (error) {
          hasError = true
          currencyBlocked = error.message.includes('currency_has_data')
        }
      }
    }

    // Section switches: explicit rows for both (setCompanySections keeps a
    // future expires_at and clears a lapsed one when switching on).
    if (sectionsChanged && sections && initialSections && !sectionsEqual(sections, initialSections)) {
      const result = await setCompanySections(company.id, { ...sections, distribution })
      if ('error' in result && result.error) hasError = true
    }
    if (distributionChanged) {
      const { error } = await supabase
        .from('company_features')
        .upsert([{ company_id: company.id, feature_key: 'distribution', is_active: distribution, activated_at: new Date().toISOString() }], { onConflict: 'company_id,feature_key' })
      if (error) hasError = true
      else setInitialDistribution(distribution)
    }

    // monthly_fee always auto-syncs to the calculated total, whether a
    // feature toggle or a limit/balance edit is what triggered this save.
    // Goes through a server action (service-role client) because the
    // browser client's RLS policy on companies only allows a user to
    // update their own company row, not an arbitrary one as super admin.
    if (limitEntries.length > 0 || hasFeatureChanges) {
      const result = await updateCompanyBilling(company.id, {
        ...pendingLimits,
        monthly_fee: calculatedFee,
      })
      if (result?.error) hasError = true
    }

    setSaving(false)

    if (hasError) {
      toast.error(currencyBlocked
        ? "Bu firmada narx, savdo yoki qarz bor: valyutani almashtirib bo'lmaydi. Avval summalarni o'girish kerak."
        : 'Xatolik yuz berdi')
      return
    }
    toast.success("O'zgarishlar saqlandi")
    setCompanyLimits(prev => (prev ? { ...prev, ...pendingLimits } : prev))
    setPendingChanges({})
    setPendingLimits({})
    setInitialSections(sections)
    onSaved?.()
  }

  async function handleClearPenalty() {
    if (!company) return
    setClearingPenalty(true)
    const result = await updateCompanyBilling(company.id, {
      penalty_days: 0,
      total_penalty: 0,
      grace_period_start: null,
    })
    setClearingPenalty(false)

    if (result?.error) {
      toast.error('Xatolik yuz berdi')
      return
    }
    toast.success('Jarima tozalandi')
    setCompanyLimits(prev => (prev ? { ...prev, penalty_days: 0, total_penalty: 0 } : prev))
  }

  const pendingCount = Object.keys(pendingChanges).length + Object.keys(pendingLimits).length + (sectionsChanged ? 1 : 0)
  useEffect(() => { onDirtyChange?.(pendingCount > 0) }, [pendingCount, onDirtyChange])
  function resetPending() {
    setFeatures(prev => prev.map(f => (f.key in pendingChanges ? { ...f, isActive: !pendingChanges[f.key] } : f)))
    setPendingChanges({})
    setPendingLimits({})
    setSections(initialSections)
  }

  if (loading) return <div className="rounded-xl border border-gray-100 dark:border-gray-800 bg-white dark:bg-gray-900 shadow-sm p-6 py-12 text-center text-sm text-gray-400 dark:text-gray-500">Yuklanmoqda...</div>

  return (
    <div className="rounded-xl border border-gray-100 dark:border-gray-800 bg-white dark:bg-gray-900 shadow-sm p-6">
      {part === 'modules' && (
        <div className="space-y-6">
          <div>
            <h3 className="text-sm font-semibold text-gray-900 dark:text-gray-100">Bo&apos;limlar</h3>
            <div className="mt-2" />
              {sections && (
                <div className="mb-3">
                  <SectionSwitches hideTitle sections={sections} businessType={company.businessType} onToggle={handleSectionToggle} />
                </div>
              )}

          </div>
          {sections && (
            <div>
              <h3 className="text-sm font-semibold text-gray-900 dark:text-gray-100">{t('dist.superAdmin.title')}</h3>
              <div className="mt-2 flex items-center justify-between gap-3 rounded-lg border border-gray-200 dark:border-gray-700 px-3 py-3 hover:border-gray-300 dark:hover:border-gray-600 transition-colors">
                <div className="min-w-0">
                  <p className="text-[13px] font-medium text-gray-800 dark:text-gray-200">{t('dist.nav.group')}</p>
                  <p className="text-[11px] text-gray-400 dark:text-gray-500">{t('production.superAdmin.sections.distributionDesc')}</p>
                </div>
                <span className="flex shrink-0 items-center gap-2.5">
                  <span className="text-[11px] text-gray-500 dark:text-gray-400">
                    {t(distribution ? 'production.superAdmin.sections.on' : 'production.superAdmin.sections.off')}
                  </span>
                  <Switch checked={distribution} onCheckedChange={setDistribution} />
                </span>
              </div>
            </div>
          )}
          <div>
            <h3 className="text-sm font-semibold text-gray-900 dark:text-gray-100">Qo&apos;shimcha modullar</h3>
            <div className="mt-2" />
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {features.map(f => (
                  <div
                    key={f.key}
                    title={f.description || undefined}
                    className="flex items-center justify-between gap-3 border border-gray-200 dark:border-gray-700 rounded-lg px-3 py-2.5 hover:border-gray-300 dark:hover:border-gray-600 transition-colors"
                  >
                    <span className="min-w-0 truncate text-[13px] font-medium text-gray-800 dark:text-gray-200">{f.name}</span>
                    <span className="flex shrink-0 items-center gap-2.5">
                      <span className="text-[11px] text-gray-400 dark:text-gray-500">{f.isCore ? 'Bepul' : `$${f.priceUsd}/oy`}</span>
                      {!f.isCore && <Switch checked={f.isActive} onCheckedChange={next => handleToggle(f.key, next)} />}
                    </span>
                  </div>
                ))}
              </div>

              <div className="mt-3 flex items-center justify-between rounded-lg border border-gray-100 dark:border-gray-800 bg-gray-50 dark:bg-gray-800/50 px-4 py-3">
                <span className="text-sm font-medium text-gray-700 dark:text-gray-300">Jami</span>
                <span className="text-base font-bold text-gray-900 dark:text-gray-100 tabular-nums">{calculatedFee.toLocaleString()} UZS/oy</span>
              </div>

          </div>
        </div>
      )}
      {part === 'billing' && (
        <div className="space-y-6">
              <div className="">
                <p className="text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wide mb-2">To&apos;lov</p>

                <div className="border border-gray-200 dark:border-gray-700 rounded-lg p-3 bg-gray-50 dark:bg-gray-800/50 mb-2">
                  <div className="flex items-center justify-between mb-1">
                    <span className="text-xs text-gray-600 dark:text-gray-400">Asosiy to&apos;lov</span>
                    <span className="text-xs font-medium text-gray-800 dark:text-gray-200">{BASE_FEE.toLocaleString()} UZS</span>
                  </div>
                  {activeModules.map(m => (
                    <div key={m.key} className="flex items-center justify-between text-xs text-gray-500 dark:text-gray-400 mb-0.5">
                      <span>+ {m.name}</span>
                      <span>{MODULE_PRICES_UZS[m.key].toLocaleString()} UZS</span>
                    </div>
                  ))}
                  <div className="border-t border-gray-200 dark:border-gray-700 mt-1.5 pt-1.5 flex items-center justify-between">
                    <span className="font-semibold text-gray-800 dark:text-gray-200 text-sm">Oylik to&apos;lov</span>
                    <span className="font-bold text-gray-900 dark:text-gray-100 text-base">{calculatedFee.toLocaleString()} UZS</span>
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-2">
                  <div className="border border-gray-200 dark:border-gray-700 rounded-lg p-3">
                    <p className="text-xs text-gray-500 dark:text-gray-400 mb-1">Balans (UZS)</p>
                    <NumberInput
                      value={pendingLimits.balance ?? companyLimits?.balance ?? 0}
                      onChange={e => setPendingLimits(prev => ({ ...prev, balance: Number(e.target.value) }))}
                      className="w-full bg-transparent text-sm font-medium text-gray-800 dark:text-gray-200 outline-none"
                    />
                  </div>

                  <div className="border border-gray-200 dark:border-gray-700 rounded-lg p-3">
                    <p className="text-xs text-gray-500 dark:text-gray-400 mb-1">To&apos;lov kuni</p>
                    <DateInput
                      value={pendingLimits.payment_due_date ?? tashkentYmd(companyLimits?.payment_due_date)}
                      onChange={e => setPendingLimits(prev => ({ ...prev, payment_due_date: e.target.value }))}
                      className="w-full bg-transparent text-sm font-medium text-gray-800 dark:text-gray-200 outline-none"
                    />
                  </div>
                </div>
              </div>
              <div className="">
                <p className="text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wide mb-2">Shartnoma</p>

                <div className="border border-gray-200 dark:border-gray-700 rounded-lg p-3 mb-2">
                  <div className="flex items-center justify-between mb-0.5">
                    <span className="text-[13px] font-medium text-gray-800 dark:text-gray-200">Shartnoma jarimasi</span>
                    <Switch
                      checked={pendingLimits.has_contract ?? companyLimits?.has_contract ?? false}
                      onCheckedChange={next => setPendingLimits(prev => ({ ...prev, has_contract: next }))}
                    />
                  </div>
                  <p className="text-[11px] text-gray-400 dark:text-gray-500">
                    Blok bo&apos;lganda N kun ishlaydi, jarima yig&apos;iladi
                  </p>
                </div>

                <div className="grid grid-cols-2 gap-2">
                  <div className="border border-gray-200 dark:border-gray-700 rounded-lg p-3">
                    <p className="text-xs text-gray-500 dark:text-gray-400 mb-1">Kunlik jarima (UZS)</p>
                    <NumberInput
                      value={pendingLimits.daily_penalty ?? companyLimits?.daily_penalty ?? 33000}
                      onChange={e => setPendingLimits(prev => ({ ...prev, daily_penalty: Number(e.target.value) }))}
                      className="w-full bg-transparent text-sm font-medium text-gray-800 dark:text-gray-200 outline-none"
                    />
                  </div>

                  <div className="border border-gray-200 dark:border-gray-700 rounded-lg p-3">
                    <p className="text-xs text-gray-500 dark:text-gray-400 mb-1">Maksimal kun</p>
                    <NumberInput
                      min={1}
                      max={30}
                      value={pendingLimits.max_grace_days ?? companyLimits?.max_grace_days ?? 5}
                      onChange={e => setPendingLimits(prev => ({ ...prev, max_grace_days: Number(e.target.value) }))}
                      className="w-full bg-transparent text-sm font-medium text-gray-800 dark:text-gray-200 outline-none"
                    />
                  </div>
                </div>

                {(companyLimits?.penalty_days ?? 0) > 0 && (
                  <div className="mt-2 flex items-center justify-between rounded-lg border border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-950/20 px-4 py-3">
                    <span className="text-sm font-medium text-red-700 dark:text-red-400">
                      {companyLimits?.penalty_days} kun — {(companyLimits?.total_penalty ?? 0).toLocaleString()} UZS
                    </span>
                    <button
                      onClick={handleClearPenalty}
                      disabled={clearingPenalty}
                      className="flex items-center gap-1.5 border border-red-300 dark:border-red-800 text-red-700 dark:text-red-400 rounded-lg px-3 py-1.5 text-[12px] font-medium hover:bg-red-100 dark:hover:bg-red-900/30 transition-colors disabled:opacity-50"
                    >
                      {clearingPenalty && <Loader2 className="h-3 w-3 animate-spin" />}
                      Tozalash
                    </button>
                  </div>
                )}
              </div>

        </div>
      )}
      {part === 'limits' && (
        <div>
              <div className="">
                <p className="text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wide mb-2">Limitlar</p>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  <div className="border border-gray-200 dark:border-gray-700 rounded-lg p-3">
                    <p className="text-xs text-gray-500 dark:text-gray-400 mb-1">Foydalanuvchi limiti</p>
                    <NumberInput
                      min={1}
                      max={100}
                      value={pendingLimits.user_limit ?? companyLimits?.user_limit ?? company.userLimit ?? 10}
                      onChange={e => setPendingLimits(prev => ({ ...prev, user_limit: Number(e.target.value) }))}
                      className="w-full bg-transparent text-sm font-medium text-gray-800 dark:text-gray-200 outline-none"
                    />
                  </div>

                  <div className="border border-gray-200 dark:border-gray-700 rounded-lg p-3">
                    <p className="text-xs text-gray-500 dark:text-gray-400 mb-1">Ombor limiti</p>
                    <NumberInput
                      min={1}
                      max={20}
                      value={pendingLimits.warehouse_limit ?? companyLimits?.warehouse_limit ?? company.warehouseLimit ?? 2}
                      onChange={e => setPendingLimits(prev => ({ ...prev, warehouse_limit: Number(e.target.value) }))}
                      className="w-full bg-transparent text-sm font-medium text-gray-800 dark:text-gray-200 outline-none"
                    />
                  </div>

                  <div className="border border-gray-200 dark:border-gray-700 rounded-lg p-3">
                    <p className="text-xs text-gray-500 dark:text-gray-400 mb-1">{t('branches.superAdminLimit')}</p>
                    <NumberInput
                      min={1}
                      value={pendingLimits.branch_limit ?? companyLimits?.branch_limit ?? company.branchLimit ?? 1}
                      onChange={e => setPendingLimits(prev => ({ ...prev, branch_limit: Math.max(1, Math.floor(Number(e.target.value) || 1)) }))}
                      className="w-full bg-transparent text-sm font-medium text-gray-800 dark:text-gray-200 outline-none"
                    />
                  </div>
                </div>
              </div>

        </div>
      )}
        <div className="mt-5 flex items-center justify-between border-t border-gray-100 dark:border-gray-800 pt-4">
          <span className="text-sm text-amber-600 dark:text-amber-400">
            {pendingCount > 0 ? `${pendingCount} ta o'zgarish saqlanmagan` : ''}
          </span>
          <div className="flex gap-2">
            {pendingCount > 0 && (
              <button onClick={resetPending} disabled={saving}
                className="border border-gray-200 dark:border-gray-700 text-gray-700 dark:text-gray-300 rounded-lg px-4 py-2 text-[13px] font-medium hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors disabled:opacity-50">
                Bekor qilish
              </button>
            )}
            <button onClick={handleSave} disabled={saving || sectionsInvalid || pendingCount === 0}
              className="flex items-center gap-1.5 bg-slate-900 hover:bg-slate-800 text-white rounded-lg px-4 py-2 text-[13px] font-medium transition-colors disabled:opacity-50">
              {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              Saqlash
            </button>
          </div>
        </div>
    </div>
  )
}
