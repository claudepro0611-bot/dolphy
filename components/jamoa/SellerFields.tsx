'use client'

// Role (seller / manager), commission percent and responsible manager of a
// team member. Shared by the add and edit dialogs.

import { useLanguage } from '@/lib/i18n/LanguageContext'

export interface SellerFieldsValue {
  role: 'staff' | 'manager'
  /** '' = no commission. */
  sellerPercent: string
  /** '' = no manager. */
  managerId: string
}

const fieldCls = 'w-full h-9 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 text-sm text-gray-900 dark:text-gray-100 outline-none focus:border-gray-400 dark:focus:border-gray-500 transition-colors'
const labelCls = 'block text-[13px] font-medium text-gray-700 dark:text-gray-300 mb-1'

export function SellerFields({ value, managers, onChange }: {
  value: SellerFieldsValue
  managers: { id: string; fullName: string }[]
  onChange: (patch: Partial<SellerFieldsValue>) => void
}) {
  const { t } = useLanguage()
  return (
    <>
      <div>
        <label className={labelCls}>{t('sellers.role')}</label>
        <div className="flex gap-2">
          {(['staff', 'manager'] as const).map(r => (
            <button key={r} type="button" aria-pressed={value.role === r}
              onClick={() => onChange(r === 'manager' ? { role: r, managerId: '' } : { role: r })}
              className={`flex-1 h-9 rounded-lg text-[13px] font-medium border transition-colors ${
                value.role === r
                  ? 'bg-blue-600 text-white border-blue-600'
                  : 'border-gray-200 dark:border-gray-700 text-gray-600 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-800'
              }`}>
              {t(r === 'staff' ? 'sellers.roleSeller' : 'sellers.roleManager')}
            </button>
          ))}
        </div>
      </div>
      <div className={value.role === 'staff' && managers.length > 0 ? 'grid grid-cols-2 gap-3' : ''}>
        <div>
          <label className={labelCls}>{t('sellers.percent')}</label>
          <input value={value.sellerPercent} inputMode="decimal" placeholder="0" className={fieldCls}
            onChange={e => onChange({ sellerPercent: e.target.value.replace(',', '.').replace(/[^\d.]/g, '') })} />
        </div>
        {value.role === 'staff' && managers.length > 0 && (
          <div>
            <label className={labelCls}>{t('sellers.manager')}</label>
            <select value={value.managerId} onChange={e => onChange({ managerId: e.target.value })} className={fieldCls}>
              <option value="">—</option>
              {managers.map(m => <option key={m.id} value={m.id}>{m.fullName}</option>)}
            </select>
          </div>
        )}
      </div>
    </>
  )
}
