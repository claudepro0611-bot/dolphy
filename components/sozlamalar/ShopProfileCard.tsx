'use client'

// Sozlamalar -> Do'kon turi. Owner picks the retail shop profile (preset) and
// fine-tunes the product-attribute modules. Other roles see it read-only.
// ShopProfileEditor is the props-driven UI, also used by the super admin on
// the firm edit page (components/super-admin/EditFirmPageClient.tsx).

import { useEffect, useState } from 'react'
import { Shirt, Footprints, Droplet, Apple, LayoutGrid, Grid3x3, Package, Check, Palette, Award, FlaskConical, SprayCan, Ruler, Scale, Globe, Milk, FileSpreadsheet, BellRing, Plus, Pencil, Trash2, type LucideIcon } from 'lucide-react'
import { toast } from '@/lib/toast'
import { cn } from '@/lib/utils'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import type { TranslationKey } from '@/lib/i18n/translations'
import { saveSettings, useSettings } from '@/lib/useSettings'
import { useFeatures } from '@/lib/features'
import { NAV_ITEMS, PRODUCTION_GROUPS, type NavEntry } from '@/components/layout/Sidebar'
import type { CompanyModules } from '@/lib/business-type'
import {
  ALL_SIZE_TYPES, LOCKED_MENU, RETAIL_PROFILES, presetConfig,
  type RetailConfig, type RetailProfile,
} from '@/lib/retail-profile'
import { customSizeType, isCustomSizeType, newCustomSizeId, parseSizeList, type BuiltinSizeType, type CustomSizeSet, type SizeType } from '@/lib/sizes'

const PROFILE_META: Record<RetailProfile, { icon: LucideIcon; label: TranslationKey; hint: TranslationKey }> = {
  clothing: { icon: Shirt, label: 'settings.shop.profiles.clothing', hint: 'settings.shop.profiles.clothingHint' },
  shoe: { icon: Footprints, label: 'settings.shop.profiles.shoe', hint: 'settings.shop.profiles.shoeHint' },
  perfume: { icon: Droplet, label: 'settings.shop.profiles.perfume', hint: 'settings.shop.profiles.perfumeHint' },
  food: { icon: Apple, label: 'settings.shop.profiles.food', hint: 'settings.shop.profiles.foodHint' },
  tile: { icon: Grid3x3, label: 'settings.shop.profiles.tile', hint: 'settings.shop.profiles.tileHint' },
  mixed: { icon: LayoutGrid, label: 'settings.shop.profiles.mixed', hint: 'settings.shop.profiles.mixedHint' },
}

type BoolModule = 'units' | 'packs' | 'colors' | 'brands' | 'countries' | 'bottles' | 'testers' | 'fatBatches' | 'aktDetailedXlsx' | 'supplierAktXlsx' | 'customerAktBulk' | 'kirimColumnMap' | 'docBackdateUnlimited' | 'colorStock'
const BOOL_MODULES: { key: BoolModule; icon: LucideIcon; label: TranslationKey; hint: TranslationKey }[] = [
  { key: 'units', icon: Scale, label: 'settings.shop.units', hint: 'settings.shop.unitsHint' },
  { key: 'packs', icon: Package, label: 'settings.shop.packs', hint: 'settings.shop.packsHint' },
  { key: 'colors', icon: Palette, label: 'settings.shop.colors', hint: 'settings.shop.colorsHint' },
  { key: 'brands', icon: Award, label: 'settings.shop.brands', hint: 'settings.shop.brandsHint' },
  { key: 'countries', icon: Globe, label: 'settings.shop.countries', hint: 'settings.shop.countriesHint' },
  { key: 'bottles', icon: FlaskConical, label: 'settings.shop.bottles', hint: 'settings.shop.bottlesHint' },
  { key: 'testers', icon: SprayCan, label: 'settings.shop.testers', hint: 'settings.shop.testersHint' },
  { key: 'colorStock', icon: BellRing, label: 'settings.shop.colorStock', hint: 'settings.shop.colorStockHint' },
  { key: 'fatBatches', icon: Milk, label: 'settings.shop.fatBatches', hint: 'settings.shop.fatBatchesHint' },
  { key: 'aktDetailedXlsx', icon: FileSpreadsheet, label: 'settings.shop.aktDetailedXlsx', hint: 'settings.shop.aktDetailedXlsxHint' },
  { key: 'supplierAktXlsx', icon: FileSpreadsheet, label: 'settings.shop.supplierAktXlsx', hint: 'settings.shop.supplierAktXlsxHint' },
  { key: 'customerAktBulk', icon: FileSpreadsheet, label: 'settings.shop.customerAktBulk', hint: 'settings.shop.customerAktBulkHint' },
  { key: 'kirimColumnMap', icon: FileSpreadsheet, label: 'settings.shop.kirimColumnMap', hint: 'settings.shop.kirimColumnMapHint' },
  { key: 'docBackdateUnlimited', icon: FileSpreadsheet, label: 'settings.shop.docBackdateUnlimited', hint: 'settings.shop.docBackdateUnlimitedHint' },
]

/** Functions grouped so the list reads by topic (Sozlamalar and the super-admin firm card). */
const MODULE_GROUPS: { label: TranslationKey; keys: BoolModule[] }[] = [
  { label: 'settings.shop.groupProduct', keys: ['units', 'colors', 'brands', 'countries'] },
  { label: 'settings.shop.groupTile', keys: ['packs'] },
  { label: 'settings.shop.groupPerfume', keys: ['bottles', 'testers'] },
  { label: 'settings.shop.groupStock', keys: ['colorStock', 'fatBatches'] },
  { label: 'settings.shop.groupDocs', keys: ['aktDetailedXlsx', 'supplierAktXlsx', 'customerAktBulk', 'kirimColumnMap', 'docBackdateUnlimited'] },
]

export const SIZE_TYPE_LABEL: Record<BuiltinSizeType, TranslationKey> = {
  clothing: 'settings.shop.sizeTypes.clothing',
  pants: 'settings.shop.sizeTypes.pants',
  shoe: 'settings.shop.sizeTypes.shoe',
  universal: 'settings.shop.sizeTypes.universal',
  volume: 'settings.shop.sizeTypes.volume',
  tile: 'settings.shop.sizeTypes.tile',
}

function Toggle({ on, disabled, onClick }: { on: boolean; disabled?: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        'relative h-5 w-9 shrink-0 rounded-full transition-colors disabled:opacity-50',
        on ? 'bg-slate-900 dark:bg-gray-100' : 'bg-gray-200 dark:bg-gray-700',
      )}
    >
      <span
        className={cn(
          'absolute top-0.5 left-0.5 h-4 w-4 rounded-full bg-white dark:bg-gray-900 shadow-sm transition-transform duration-200',
          on && 'translate-x-4',
        )}
      />
    </button>
  )
}

function Chip({ on, disabled, onClick, children }: { on: boolean; disabled?: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      aria-pressed={on}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        'inline-flex h-7 items-center gap-1 rounded-full border px-2.5 text-[12.5px] font-medium transition-colors disabled:cursor-default',
        on
          ? 'bg-blue-600 dark:bg-blue-500 shadow-sm border-blue-600 dark:border-blue-500 text-white dark:text-white'
          : 'border-dashed border-gray-200 dark:border-gray-700 text-gray-400 dark:text-gray-500 line-through decoration-gray-300 dark:decoration-gray-600 hover:text-gray-600 dark:hover:text-gray-300',
      )}
    >
      {on && <Check className="h-3 w-3" />}
      {children}
    </button>
  )
}

/** One tile per nav group; standalone items are collected into a "Boshqa" tile. */
interface MenuGroup { key: string; label: string; icon: LucideIcon; items: { href: string; labelKey: TranslationKey }[] }

/**
 * Retail nav as the owner can configure it: production add-on groups and
 * modules the super admin has not enabled are left out, locked pages too.
 */
function configurableMenu(features: Record<string, boolean>, source: NavEntry[] = NAV_ITEMS, dropRetailOwn = false): NavEntry[] {
  return source.reduce<NavEntry[]>((acc, item) => {
    if (item.section === 'production') return acc
    if (item.featureKey && !features[item.featureKey]) return acc
    if (item.children) {
      const children = item.children.filter(c => (!c.featureKey || features[c.featureKey]) && !LOCKED_MENU.includes(c.href) && !(dropRetailOwn && c.retailHasOwn))
      if (children.length) acc.push({ ...item, children })
    } else if (!LOCKED_MENU.includes(item.href)) {
      acc.push(item)
    }
    return acc
  }, [])
}

export function ShopProfileCard({ isOwner }: { isOwner: boolean }) {
  const { features } = useFeatures()
  const { settings, loading } = useSettings()
  return (
    <ShopProfileEditor
      value={settings.retail}
      features={features}
      loading={loading}
      readOnly={!isOwner}
      onSave={cfg => saveSettings({ retail: cfg })}
    />
  )
}

interface ShopProfileEditorProps {
  /** Saved config; the editor keeps a local draft and resets to this on change. */
  value: RetailConfig
  /** company_features is_active map of the firm (menu tiles of disabled modules are left out). */
  features: Record<string, boolean>
  loading?: boolean
  readOnly?: boolean
  /** Persists the draft. On success the caller must pass the new `value`. */
  onSave: (cfg: RetailConfig) => Promise<{ error?: string }>
  /**
   * Firm sections. The menu picker lists the modules of every section that is
   * on, so a firm with both sections gets one menu built from both; the shop
   * profile / functions cards are retail-only. Default: retail only.
   */
  modules?: CompanyModules
}

interface MenuSection { key: string; title: TranslationKey | null; groups: MenuGroup[] }

export function ShopProfileEditor({ value, features, loading = false, readOnly = false, onSave, modules = { retail: true, production: false } }: ShopProfileEditorProps) {
  const { t } = useLanguage()
  const retailOn = modules.retail
  const combined = modules.retail && modules.production
  const toGroups = (menu: NavEntry[], otherKey: string): MenuGroup[] => {
    const standalone = menu.filter(i => !i.children)
    return [
      ...menu.filter(i => i.children).map(i => ({ key: i.href, label: t(i.labelKey), icon: i.icon, items: i.children ?? [] })),
      ...(standalone.length ? [{ key: otherKey, label: t('settings.shop.menuOther'), icon: LayoutGrid, items: standalone }] : []),
    ]
  }
  const menuSections: MenuSection[] = [
    ...(modules.retail ? [{ key: 'retail', title: combined ? 'settings.shop.menuRetail' as const : null, groups: toGroups(configurableMenu(features), '__other') }] : []),
    // Shared pages the retail menu already lists (Xarajatlar, Valyuta kurslari) are dropped from the production part.
    ...(modules.production ? [{ key: 'production', title: combined ? 'settings.shop.menuProduction' as const : null, groups: toGroups(configurableMenu(features, PRODUCTION_GROUPS, modules.retail), '__other_prod') }] : []),
  ]
  const allLeaves = Array.from(new Set(menuSections.flatMap(s => s.groups.flatMap(g => g.items.map(c => c.href)))))
  const [cfg, setCfg] = useState<RetailConfig>(value)
  const [saving, setSaving] = useState(false)
  // Custom size set being created (id null) or edited; sizes is the raw text.
  const [setDraft, setSetDraft] = useState<{ id: string | null; name: string; sizes: string } | null>(null)

  useEffect(() => setCfg(value), [value])

  const dirty = JSON.stringify(cfg) !== JSON.stringify(value)
  const menuTotal = allLeaves.length
  const menuOn = allLeaves.filter(h => !cfg.hiddenMenu.includes(h)).length

  function pickProfile(p: RetailProfile) {
    if (readOnly) return
    // The shop's own size sets survive a profile switch (and stay as enabled as they were).
    setCfg(c => ({ ...presetConfig(p), customSizeSets: c.customSizeSets, sizeTypes: [...presetConfig(p).sizeTypes, ...c.sizeTypes.filter(isCustomSizeType)] }))
  }

  function toggleSizeType(s: SizeType) {
    if (readOnly) return
    setCfg(c => {
      const has = c.sizeTypes.includes(s)
      // Keep at least one: a product group needs some size type.
      if (has && c.sizeTypes.length === 1) {
        toast.error(t('settings.shop.atLeastOne'))
        return c
      }
      const next = has ? c.sizeTypes.filter(x => x !== s) : [...c.sizeTypes, s]
      return { ...c, sizeTypes: [...ALL_SIZE_TYPES.filter(x => next.includes(x)), ...next.filter(isCustomSizeType)] }
    })
  }

  function applySetDraft() {
    if (!setDraft || readOnly) return
    const name = setDraft.name.trim().slice(0, 40)
    const sizes = parseSizeList(setDraft.sizes)
    if (!name || sizes.length === 0) {
      toast.error(t('settings.shop.customSetInvalid'))
      return
    }
    const editId = setDraft.id
    const newId = newCustomSizeId()
    setCfg(c => editId
      ? { ...c, customSizeSets: c.customSizeSets.map(x => (x.id === editId ? { ...x, name, sizes } : x)) }
      : { ...c, customSizeSets: [...c.customSizeSets, { id: newId, name, sizes }], sizeTypes: [...c.sizeTypes, customSizeType(newId)] })
    setSetDraft(null)
  }

  function removeSet(set: CustomSizeSet) {
    if (readOnly) return
    setCfg(c => {
      const left = c.sizeTypes.filter(x => x !== customSizeType(set.id))
      // Keep at least one size type: a product group needs some.
      if (left.length === 0) {
        toast.error(t('settings.shop.atLeastOne'))
        return c
      }
      return { ...c, customSizeSets: c.customSizeSets.filter(x => x.id !== set.id), sizeTypes: left }
    })
    setSetDraft(d => (d?.id === set.id ? null : d))
  }

  function setHidden(hrefs: string[], hide: boolean) {
    if (readOnly) return
    setCfg(c => {
      const set = new Set(c.hiddenMenu)
      hrefs.forEach(h => (hide ? set.add(h) : set.delete(h)))
      return { ...c, hiddenMenu: Array.from(set) }
    })
  }

  async function handleSave() {
    setSaving(true)
    const { error } = await onSave(cfg)
    setSaving(false)
    if (error) toast.error(error === 'forbidden' ? t('common.forbidden') : t('common.error'))
    else toast.success(t('settings.shop.saved'))
  }

  return (
    <div className="space-y-4">
      {/* Wide screens: profile + modules on the left, menu sections on the right. */}
      <div className={cn('grid grid-cols-1 gap-4 items-start', retailOn && 'xl:grid-cols-2')}>
      {retailOn && (
      <div className="space-y-4">
      <div className="rounded-xl bg-white dark:bg-gray-900 border border-gray-100 dark:border-gray-800 shadow-sm p-6 space-y-4">
        <div>
          <h3 className="text-sm font-semibold text-gray-900 dark:text-gray-100">{t('settings.shop.title')}</h3>
          <p className="text-[12.5px] text-gray-400 dark:text-gray-500 mt-0.5">{t('settings.shop.description')}</p>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          {RETAIL_PROFILES.map(p => {
            const meta = PROFILE_META[p]
            const active = cfg.profile === p
            return (
              <button
                key={p}
                type="button"
                disabled={readOnly || loading}
                onClick={() => pickProfile(p)}
                className={cn(
                  'flex items-start gap-3 rounded-lg border p-3.5 text-left transition-all duration-200 disabled:cursor-default',
                  active
                    ? 'bg-white dark:bg-gray-900 shadow-sm border-gray-300 dark:border-gray-600'
                    : 'border-gray-100 dark:border-gray-800 hover:border-gray-200 dark:hover:border-gray-700',
                )}
              >
                <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-gray-50 dark:bg-gray-800">
                  <meta.icon className={cn('h-4 w-4', active ? 'text-gray-900 dark:text-gray-100' : 'text-gray-400')} />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex items-center justify-between gap-2">
                    <span className="text-sm font-medium text-gray-900 dark:text-gray-100">{t(meta.label)}</span>
                    {active && <Check className="h-4 w-4 text-gray-900 dark:text-gray-100" />}
                  </span>
                  <span className="mt-0.5 block text-[12px] text-gray-400 dark:text-gray-500">{t(meta.hint)}</span>
                </span>
              </button>
            )
          })}
        </div>
      </div>

      <div className="rounded-xl bg-white dark:bg-gray-900 border border-gray-100 dark:border-gray-800 shadow-sm p-6 space-y-4">
        <div>
          <h3 className="text-sm font-semibold text-gray-900 dark:text-gray-100">{t('settings.shop.modulesTitle')}</h3>
          <p className="text-[12.5px] text-gray-400 dark:text-gray-500 mt-0.5">{t('settings.shop.modulesDescription')}</p>
        </div>

        <div className="rounded-lg border border-gray-100 dark:border-gray-800 px-3.5 py-2.5 space-y-2.5">
          <div className="flex items-center justify-between gap-3">
            <span className="flex min-w-0 items-center gap-2.5" title={t('settings.shop.sizesHint')}>
              <Ruler className={cn('h-4 w-4 shrink-0', cfg.sizes ? 'text-gray-900 dark:text-gray-100' : 'text-gray-400')} />
              <span className="text-sm text-gray-700 dark:text-gray-300">{t('settings.shop.sizes')}</span>
            </span>
            <Toggle on={cfg.sizes} disabled={readOnly || loading} onClick={() => !readOnly && setCfg(c => ({ ...c, sizes: !c.sizes }))} />
          </div>
          {cfg.sizes && (
            <div>
              <p className="text-[12.5px] font-medium text-gray-600 dark:text-gray-400 mb-2">{t('settings.shop.sizeTypesLabel')}</p>
              <div className="flex flex-wrap gap-1.5">
                {ALL_SIZE_TYPES.map(s => (
                  <Chip key={s} on={cfg.sizeTypes.includes(s)} disabled={readOnly || loading} onClick={() => toggleSizeType(s)}>
                    {t(SIZE_TYPE_LABEL[s])}
                  </Chip>
                ))}
                {cfg.customSizeSets.map(set => (
                  <Chip key={set.id} on={cfg.sizeTypes.includes(customSizeType(set.id))} disabled={readOnly || loading} onClick={() => toggleSizeType(customSizeType(set.id))}>
                    {set.name}
                  </Chip>
                ))}
              </div>

              <div className="mt-3 space-y-2 border-t border-gray-100 dark:border-gray-800 pt-3">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-[12.5px] font-medium text-gray-600 dark:text-gray-400">{t('settings.shop.customSetsLabel')}</p>
                    <p className="mt-0.5 text-[12px] text-gray-400 dark:text-gray-500">{t('settings.shop.customSetsHint')}</p>
                  </div>
                  {!readOnly && !setDraft && (
                    <button
                      type="button"
                      disabled={loading}
                      onClick={() => setSetDraft({ id: null, name: '', sizes: '' })}
                      className="flex shrink-0 items-center gap-1.5 rounded-lg border border-gray-200 dark:border-gray-700 px-3 py-1.5 text-[13px] font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors disabled:opacity-50"
                    >
                      <Plus className="h-3.5 w-3.5" />
                      {t('settings.shop.customSetAdd')}
                    </button>
                  )}
                </div>

                {cfg.customSizeSets.map(set => (
                  <div key={set.id} className="flex items-start justify-between gap-2 rounded-lg border border-gray-100 dark:border-gray-800 px-3 py-2">
                    <div className="min-w-0">
                      <p className="break-words text-sm text-gray-700 dark:text-gray-300">{set.name}</p>
                      <p className="break-words text-[12px] tabular-nums text-gray-400 dark:text-gray-500">{set.sizes.join(' · ')}</p>
                    </div>
                    {!readOnly && (
                      <div className="flex shrink-0 items-center gap-1">
                        <button type="button" aria-label={t('common.edit')} onClick={() => setSetDraft({ id: set.id, name: set.name, sizes: set.sizes.join(', ') })}
                          className="flex h-7 w-7 items-center justify-center rounded-lg text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-800 hover:text-gray-900 dark:hover:text-gray-100 transition-colors">
                          <Pencil className="h-3.5 w-3.5" />
                        </button>
                        <button type="button" aria-label={t('common.delete')} onClick={() => removeSet(set)}
                          className="flex h-7 w-7 items-center justify-center rounded-lg text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-800 hover:text-red-600 transition-colors">
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    )}
                  </div>
                ))}

                {setDraft && !readOnly && (
                  <div className="space-y-2 rounded-lg border border-gray-200 dark:border-gray-700 p-3">
                    <div>
                      <label className="mb-1 block text-[12.5px] font-medium text-gray-600 dark:text-gray-400">{t('settings.shop.customSetName')}</label>
                      <input
                        value={setDraft.name}
                        maxLength={40}
                        placeholder={t('settings.shop.customSetNamePh')}
                        onChange={e => setSetDraft(d => d && { ...d, name: e.target.value })}
                        className="h-9 w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 text-sm text-gray-900 dark:text-gray-100 placeholder:text-gray-400 dark:placeholder:text-gray-500 outline-none focus:border-gray-400 dark:focus:border-gray-500 transition-colors"
                      />
                    </div>
                    <div>
                      <label className="mb-1 block text-[12.5px] font-medium text-gray-600 dark:text-gray-400">{t('settings.shop.customSetSizes')}</label>
                      <textarea
                        value={setDraft.sizes}
                        rows={3}
                        placeholder={t('settings.shop.customSetSizesPh')}
                        onChange={e => setSetDraft(d => d && { ...d, sizes: e.target.value })}
                        className="w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 py-2 text-sm text-gray-900 dark:text-gray-100 placeholder:text-gray-400 dark:placeholder:text-gray-500 outline-none focus:border-gray-400 dark:focus:border-gray-500 transition-colors"
                      />
                      <p className="mt-1 text-[12px] tabular-nums text-gray-400 dark:text-gray-500">{parseSizeList(setDraft.sizes).join(' · ')}</p>
                    </div>
                    <div className="flex justify-end gap-2">
                      <button type="button" onClick={() => setSetDraft(null)}
                        className="rounded-lg px-3 py-1.5 text-[13px] font-medium text-gray-600 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100 transition-colors">
                        {t('common.cancel')}
                      </button>
                      <button type="button" onClick={applySetDraft}
                        className="rounded-lg bg-slate-900 hover:bg-slate-800 text-white px-4 py-1.5 text-[13px] font-medium transition-colors">
                        {t('settings.shop.customSetDone')}
                      </button>
                    </div>
                  </div>
                )}

                {cfg.customSizeSets.length > 0 && !readOnly && (
                  <p className="text-[12px] text-gray-400 dark:text-gray-500">{t('settings.shop.customSetDeleteHint')}</p>
                )}
              </div>
            </div>
          )}
        </div>

        {MODULE_GROUPS.map(g => (
        <div key={g.label}>
        <p className="mb-1.5 text-[12px] font-medium uppercase tracking-wide text-gray-400 dark:text-gray-500">{t(g.label)}</p>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
          {BOOL_MODULES.filter(m => g.keys.includes(m.key)).map(m => (
            <div key={m.key} title={t(m.hint)} className="flex items-center justify-between gap-3 rounded-lg border border-gray-100 dark:border-gray-800 px-3.5 py-2.5">
              <span className="flex min-w-0 items-center gap-2.5">
                <m.icon className={cn('h-4 w-4 shrink-0', cfg[m.key] ? 'text-gray-900 dark:text-gray-100' : 'text-gray-400')} />
                <span className="truncate text-sm text-gray-700 dark:text-gray-300">{t(m.label)}</span>
              </span>
              <Toggle on={cfg[m.key]} disabled={readOnly || loading} onClick={() => !readOnly && setCfg(c => ({ ...c, [m.key]: !c[m.key] }))} />
            </div>
          ))}
        </div>
        </div>
        ))}

        <p className="text-[12px] text-gray-400 dark:text-gray-500">{t('settings.shop.dataSafe')}</p>
      </div>
      </div>
      )}

      <div className="rounded-xl bg-white dark:bg-gray-900 border border-gray-100 dark:border-gray-800 shadow-sm p-6 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h3 className="text-sm font-semibold text-gray-900 dark:text-gray-100">{t('settings.shop.menuLabel')}</h3>
            <p className="text-[12.5px] text-gray-400 dark:text-gray-500 mt-0.5 max-w-xl">{t('settings.shop.menuHint')}</p>
            {combined && <p className="text-[12.5px] text-gray-500 dark:text-gray-400 mt-1 max-w-xl">{t('settings.shop.menuCombinedHint')}</p>}
          </div>
          <div className="flex items-center gap-3">
            <span className="rounded-full bg-gray-100 dark:bg-gray-800 px-2 py-0.5 text-xs tabular-nums text-gray-600 dark:text-gray-400">
              {menuOn} / {menuTotal}
            </span>
            {!readOnly && cfg.hiddenMenu.length > 0 && (
              <button
                type="button"
                onClick={() => setCfg(c => ({ ...c, hiddenMenu: [] }))}
                className="text-[12.5px] font-medium text-gray-600 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100 transition-colors"
              >
                {t('settings.shop.enableAll')}
              </button>
            )}
          </div>
        </div>

        {menuSections.map(section => (
        <div key={section.key} className="space-y-2">
        {section.title && (
          <p className="text-[12px] font-medium uppercase tracking-wide text-gray-400 dark:text-gray-500">{t(section.title)}</p>
        )}
        <div className={cn('grid grid-cols-1 md:grid-cols-2 gap-3', !retailOn && 'xl:grid-cols-3')}>
          {section.groups.map(group => {
            const leaves = group.items.map(c => c.href)
            const onCount = leaves.filter(h => !cfg.hiddenMenu.includes(h)).length
            const anyOn = onCount > 0
            return (
              <div
                key={`${section.key}:${group.key}`}
                className={cn(
                  'rounded-lg border p-3 transition-colors',
                  anyOn
                    ? 'border-gray-100 dark:border-gray-800'
                    : 'border-dashed border-gray-200 dark:border-gray-700 bg-gray-50/60 dark:bg-gray-800/30',
                )}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="flex min-w-0 items-center gap-2">
                    <group.icon className={cn('h-4 w-4 shrink-0', anyOn ? 'text-gray-900 dark:text-gray-100' : 'text-gray-400')} />
                    <span className={cn('truncate text-[13px] font-medium', anyOn ? 'text-gray-900 dark:text-gray-100' : 'text-gray-400 dark:text-gray-500')}>
                      {group.label}
                    </span>
                    <span className="shrink-0 text-[11px] tabular-nums text-gray-400 dark:text-gray-500">{onCount}/{leaves.length}</span>
                  </span>
                  <Toggle on={anyOn} disabled={readOnly || loading} onClick={() => setHidden(leaves, anyOn)} />
                </div>
                <div className="mt-2.5 flex flex-wrap gap-1.5">
                  {group.items.map(c => {
                    const on = !cfg.hiddenMenu.includes(c.href)
                    return (
                      <Chip key={c.href} on={on} disabled={readOnly || loading} onClick={() => setHidden([c.href], on)}>
                        {t(c.labelKey)}
                      </Chip>
                    )
                  })}
                </div>
              </div>
            )
          })}
        </div>
        </div>
        ))}
      </div>
      </div>

      {readOnly ? (
        <p className="text-[12px] text-gray-500 dark:text-gray-400">{t('settings.shop.ownerOnly')}</p>
      ) : dirty && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-gray-100 dark:border-gray-800 bg-white/95 dark:bg-gray-900/95 px-4 py-3 shadow-md backdrop-blur">
          <span className="text-[13px] text-gray-600 dark:text-gray-400">{t('settings.shop.unsaved')}</span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setCfg(value)}
              className="flex h-9 items-center rounded-lg border border-gray-200 dark:border-gray-700 px-3.5 text-sm font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors"
            >
              {t('common.cancel')}
            </button>
            <button
              onClick={handleSave}
              disabled={saving}
              className="flex h-9 items-center rounded-lg bg-slate-900 hover:bg-slate-800 dark:bg-gray-100 dark:hover:bg-white px-4 text-sm font-medium text-white dark:text-gray-900 transition-colors disabled:opacity-50"
            >
              {t('common.save')}
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
