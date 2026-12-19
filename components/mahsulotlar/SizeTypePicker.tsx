'use client'

// Product's size set. Kirim builds its size grid from it. '' = use the product
// group's size set. Only the size types the shop uses (Sozlamalar -> Do'kon
// turi) are offered; a shop with a single size type (kafel: 'tile') gets no
// picker at all — the product form saves that type automatically.

import { Droplet, Footprints, Grid3x3, LayoutGrid, Ruler, Shirt, type LucideIcon } from 'lucide-react'
import { cn } from '@/lib/utils'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import type { TranslationKey } from '@/lib/i18n/translations'
import { useSettings } from '@/lib/useSettings'
import { PIECE_SIZE_TYPE, customSizeSetOf, getSizesForType, isCustomSizeType, type BuiltinSizeType, type SizeType } from '@/lib/sizes'

const META: Record<BuiltinSizeType, { label: TranslationKey; icon: LucideIcon }> = {
  clothing: { label: 'sizeType.top', icon: Shirt },
  pants: { label: 'sizeType.pants', icon: Shirt },
  shoe: { label: 'sizeType.shoe', icon: Footprints },
  universal: { label: 'settings.shop.sizeTypes.universal', icon: LayoutGrid },
  volume: { label: 'settings.shop.sizeTypes.volume', icon: Droplet },
  tile: { label: 'settings.shop.sizeTypes.tile', icon: Grid3x3 },
}

export function SizeTypePicker({ value: raw, groupType, onChange }: {
  value: SizeType | ''
  /** Size type of the chosen product group (used while the product has none). */
  groupType?: SizeType
  onChange: (v: SizeType | '') => void
}) {
  const { t } = useLanguage()
  const { settings } = useSettings()
  const allowed = settings.retail.sizeTypes
  const piece = raw === PIECE_SIZE_TYPE || (!raw && groupType === PIECE_SIZE_TYPE)
  const value: SizeType | '' = raw === PIECE_SIZE_TYPE ? '' : raw
  // A shop selling by ml also stocks piece goods (bottles): let the product say which it is.
  const unitToggle = allowed.includes('volume') && (
    <div>
      <label className="mb-1 block text-[13px] font-medium text-gray-700 dark:text-gray-300">{t('sizeType.countAs')}</label>
      <div className="grid grid-cols-2 gap-1.5">
        {([[false, 'sizeType.countMl'], [true, 'sizeType.countPiece']] as const).map(([isPieceOption, key]) => (
          <button key={key} type="button" aria-pressed={piece === isPieceOption}
            onClick={() => onChange(isPieceOption ? PIECE_SIZE_TYPE : 'volume')}
            className={cn('flex h-9 items-center justify-center rounded-lg border px-2 text-[13px] font-medium transition-colors',
              piece === isPieceOption
                ? 'border-blue-600 bg-blue-600 text-white'
                : 'border-gray-200 dark:border-gray-700 text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800')}>
            {t(key)}
          </button>
        ))}
      </div>
    </div>
  )
  // A product already set to a type the shop no longer offers still shows it (so it can be cleared).
  const options = value && !allowed.includes(value) ? [...allowed, value] : allowed
  if (piece || options.length <= 1) return unitToggle || null
  return (
    <>
    {unitToggle}
    <div>
      <label className="mb-1 block text-[13px] font-medium text-gray-700 dark:text-gray-300">{t('sizeType.label')}</label>
      <div className={cn('grid gap-1.5', options.length >= 3 ? 'grid-cols-3' : 'grid-cols-2')}>
        {options.map(o => {
          // The shop's own sets are labelled by the name the owner gave them.
          const custom = isCustomSizeType(o)
          const Icon = custom ? Ruler : META[o].icon
          const label = custom ? (customSizeSetOf(o)?.name ?? o) : t(META[o].label)
          return (
            <button key={o} type="button" onClick={() => onChange(value === o ? '' : o)}
              className={cn('flex h-9 min-w-0 items-center justify-center gap-1.5 rounded-lg border px-2 text-[13px] font-medium transition-colors',
                value === o
                  ? 'border-blue-600 bg-blue-600 text-white'
                  : 'border-gray-200 dark:border-gray-700 text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800')}>
              <Icon className="h-3.5 w-3.5" />
              <span className="truncate">{label}</span>
            </button>
          )
        })}
      </div>
      <p className="mt-1 text-[11.5px] text-gray-400 dark:text-gray-500">
        {value ? `${t('sizeType.sizes')}: ${getSizesForType(value).join(' · ')}` : t('sizeType.groupDefault')}
      </p>
    </div>
    </>
  )
}
