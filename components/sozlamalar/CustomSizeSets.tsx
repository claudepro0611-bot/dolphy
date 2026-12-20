'use client'

// The firm's own size sets (e.g. 110/100, 120/110), stored in
// company_settings.settings.retail.customSizeSets and offered as a size type
// ('custom:<id>') when a product is created. Two places use the same editor:
//  - Sozlamalar -> Do'kon sozlamalari (CustomSizeSetsCard): the owner manages
//    the firm's sets himself, nothing else of the shop profile is touched;
//  - the super-admin firm editor (inside ShopProfileEditor).

import { useEffect, useState } from 'react'
import { Pencil, Plus, Trash2 } from 'lucide-react'
import { toast } from '@/lib/toast'
import { cn } from '@/lib/utils'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { saveSettings, useSettings } from '@/lib/useSettings'
import type { RetailConfig } from '@/lib/retail-profile'
import { SettingRow } from '@/components/settings/SettingRow'
import { customSizeType, isCustomSizeType, newCustomSizeId, parseSizeList, type CustomSizeSet } from '@/lib/sizes'

interface EditorProps {
  cfg: RetailConfig
  /** Functional update of the draft config the parent keeps. */
  update: (fn: (c: RetailConfig) => RetailConfig) => void
  readOnly?: boolean
  disabled?: boolean
  /** Root classes; the default separates the block from the size-type chips above it. */
  className?: string
  /** The surrounding layout already shows the title and hint. */
  hideHeader?: boolean
}

export function CustomSizeSetsEditor({ cfg, update, readOnly = false, disabled = false, className = 'mt-3 border-t border-gray-100 dark:border-gray-800 pt-3', hideHeader = false }: EditorProps) {
  const { t } = useLanguage()
  // Set being created (id null) or edited; sizes is the raw text.
  const [setDraft, setSetDraft] = useState<{ id: string | null; name: string; sizes: string } | null>(null)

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
    update(c => editId
      ? { ...c, customSizeSets: c.customSizeSets.map(x => (x.id === editId ? { ...x, name, sizes } : x)) }
      : { ...c, customSizeSets: [...c.customSizeSets, { id: newId, name, sizes }], sizeTypes: [...c.sizeTypes, customSizeType(newId)] })
    setSetDraft(null)
  }

  function removeSet(set: CustomSizeSet) {
    if (readOnly) return
    update(c => {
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

  return (
    <div className={cn('space-y-2', className)}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          {!hideHeader && (
            <>
              <p className="text-[12.5px] font-medium text-gray-600 dark:text-gray-400">{t('settings.shop.customSetsLabel')}</p>
              <p className="mt-0.5 text-[12px] text-gray-400 dark:text-gray-500">{t('settings.shop.customSetsHint')}</p>
            </>
          )}
        </div>
        {!readOnly && !setDraft && (
          <button
            type="button"
            disabled={disabled}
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
  )
}

/** Sozlamalar card: the owner creates / edits / deletes the firm's own size sets and saves them. */
export function CustomSizeSetsCard() {
  const { t } = useLanguage()
  const { settings, loading } = useSettings()
  const saved = settings.retail
  const [cfg, setCfg] = useState<RetailConfig>(saved)
  const [saving, setSaving] = useState(false)
  useEffect(() => setCfg(saved), [saved])

  // The size module is off for this firm (grocery): there is nothing to offer sets for.
  if (!saved.sizes) return null

  const dirty = JSON.stringify(cfg.customSizeSets) !== JSON.stringify(saved.customSizeSets)
    || JSON.stringify(cfg.sizeTypes.filter(isCustomSizeType)) !== JSON.stringify(saved.sizeTypes.filter(isCustomSizeType))

  async function save() {
    setSaving(true)
    // Only the sets (and their entries in sizeTypes) change; the rest of retail stays as saved.
    const retail: RetailConfig = {
      ...saved,
      customSizeSets: cfg.customSizeSets,
      sizeTypes: [...saved.sizeTypes.filter(x => !isCustomSizeType(x)), ...cfg.sizeTypes.filter(isCustomSizeType)],
    }
    const { error } = await saveSettings({ retail })
    setSaving(false)
    if (error) toast.error(error === 'forbidden' ? t('common.forbidden') : t('common.error'))
    else toast.success(t('settings.shop.saved'))
  }

  return (
    <SettingRow title={t('settings.shop.customSetsLabel')} description={t('settings.shop.customSetsHint')}>
      <CustomSizeSetsEditor cfg={cfg} update={setCfg} disabled={loading || saving} className="" hideHeader />
      <div className="flex justify-end">
        <button
          type="button"
          onClick={save}
          disabled={!dirty || saving || loading}
          className="rounded-lg bg-slate-900 hover:bg-slate-800 text-white px-4 py-2 text-sm font-medium transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
        >
          {t('common.save')}
        </button>
      </div>
    </SettingRow>
  )
}
