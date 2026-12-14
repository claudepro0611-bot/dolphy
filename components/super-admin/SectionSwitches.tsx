'use client'

// "Bo'limlar" block: the per-firm retail / production section switches.
// Used by the firm card (FirmPlanPanel, Bo'limlar tab); persisted through the
// setCompanySections server action.

import { Switch } from '@/components/ui/switch'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import type { BusinessType, CompanyModules } from '@/lib/business-type'

export const SECTION_KEYS = ['retail', 'production'] as const
export type SectionKey = typeof SECTION_KEYS[number]
export const isSectionKey = (key: string): key is SectionKey => (SECTION_KEYS as readonly string[]).includes(key)

export const sectionsEqual = (a: CompanyModules, b: CompanyModules) =>
  a.retail === b.retail && a.production === b.production
export const sectionsBothOff = (s: CompanyModules) => !s.retail && !s.production

interface SectionSwitchesProps {
  sections: CompanyModules
  businessType: BusinessType
  onToggle: (key: SectionKey, next: boolean) => void
  /** Hide the uppercase block title (when the parent card already has one). */
  hideTitle?: boolean
  disabled?: boolean
}

export function SectionSwitches({ sections, businessType, onToggle, hideTitle, disabled }: SectionSwitchesProps) {
  const { t } = useLanguage()
  return (
    <div>
      {!hideTitle && (
        <p className="text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wide mb-1">{t('production.superAdmin.sections.title')}</p>
      )}
      <p className="text-[11px] text-gray-400 dark:text-gray-500 mb-2">
        {t('production.superAdmin.sections.hint')} ({t('production.superAdmin.businessType')}: {businessType === 'production' ? t('production.superAdmin.production') : t('production.superAdmin.retail')})
      </p>
      <div className="grid grid-cols-2 gap-2">
        {SECTION_KEYS.map(key => (
          <div
            key={key}
            className="border border-gray-200 dark:border-gray-700 rounded-lg p-3 hover:border-gray-300 dark:hover:border-gray-600 transition-colors"
          >
            <span className="block text-[13px] font-medium text-gray-800 dark:text-gray-200 mb-0.5">
              {t(key === 'retail' ? 'production.superAdmin.sections.retail' : 'production.superAdmin.sections.production')}
            </span>
            <p className="text-[11px] text-gray-400 dark:text-gray-500 mb-2">
              {t(key === 'retail' ? 'production.superAdmin.sections.retailDesc' : 'production.superAdmin.sections.productionDesc')}
            </p>
            <div className="flex items-center justify-between">
              <span className="text-[11px] text-gray-500 dark:text-gray-400">
                {t(sections[key] ? 'production.superAdmin.sections.on' : 'production.superAdmin.sections.off')}
              </span>
              <Switch checked={sections[key]} disabled={disabled} onCheckedChange={next => onToggle(key, next)} />
            </div>
          </div>
        ))}
      </div>
      {sectionsBothOff(sections) && (
        <p className="mt-2 text-xs text-red-600 dark:text-red-400">{t('production.superAdmin.sections.bothOff')}</p>
      )}
    </div>
  )
}
