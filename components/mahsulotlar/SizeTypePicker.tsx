'use client'

// Product's size set. Kirim builds its size grid from it. '' = use the product
// group's size set. Only the size types the shop uses (Sozlamalar -> Do'kon
// turi) are offered; a shop with a single size type (kafel: 'tile') gets no
// picker at all — the product form saves that type automatically.

import { Droplet, Footprints, Grid3x3, LayoutGrid, Shirt, type LucideIcon } from 'lucide-react'
import { cn } from '@/lib/utils'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import type { TranslationKey } from '@/lib/i18n/translations'
import { useSettings } from '@/lib/useSettings'
import { getSizesForType, type SizeType } from '@/lib/sizes'

const META: Record<SizeType, { label: TranslationKey; icon: LucideIcon }> = {
  clothing: { label: 'sizeType.top', icon: Shirt },
  pants: { label: 'sizeType.pants', icon: Shirt },
  shoe: { label: 'sizeType.shoe', icon: Footprints },
  universal: { label: 'settings.shop.sizeTypes.universal', icon: LayoutGrid },
  volume: { label: 'settings.shop.sizeTypes.volume', icon: Droplet },
  tile: { label: 'settings.shop.sizeTypes.tile', icon: Grid3x3 },
}

export function SizeTypePicker({ value, onChange }: { value: SizeType | ''; onChange: (v: SizeType | '') => void }) {
  const { t } = useLanguage()
  const { settings } = useSettings()
  const allowed = settings.retail.sizeTypes
  // A product already set to a type the shop no longer offers still shows it (so it can be cleared).
  const options = value && !allowed.includes(value) ? [...allowed, value] : allowed
  if (options.length <= 1) return null
  return (
    <div>
      <label className="mb-1 block text-[13px] font-medium text-gray-700 dark:text-gray-300">{t('sizeType.label')}</label>
      <div className={cn('grid gap-1.5', options.length >= 3 ? 'grid-cols-3' : 'grid-cols-2')}>
        {options.map(o => {
          const Icon = META[o].icon
          return (
            <button key={o} type="button" onClick={() => onChange(value === o ? '' : o)}
              className={cn('flex h-9 items-center justify-center gap-1.5 rounded-lg border text-[13px] font-medium transition-colors',
                value === o
                  ? 'border-blue-600 bg-blue-600 text-white'
                  : 'border-gray-200 dark:border-gray-700 text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800')}>
              <Icon className="h-3.5 w-3.5" />
              {t(META[o].label)}
            </button>
          )
        })}
      </div>
      <p className="mt-1 text-[11.5px] text-gray-400 dark:text-gray-500">
        {value ? `${t('sizeType.sizes')}: ${getSizesForType(value).join(' · ')}` : t('sizeType.groupDefault')}
      </p>
    </div>
  )
}
