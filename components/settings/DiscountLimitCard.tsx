'use client'

import { useEffect, useState } from 'react'
import { toast } from '@/lib/toast'
import { createClient } from '@/lib/supabase/client'
import { getCompanyId } from '@/lib/supabase/helpers'
import { saveSettings } from '@/lib/useSettings'
import { useLanguage } from '@/lib/i18n/LanguageContext'

const DICT = {
  uz: {
    title: 'Kassir chegirmasi limiti',
    desc: "Xodim POS'da chekka beradigan eng katta chegirma, chek summasidan foizda. Bo'sh qoldirilsa, cheklov yo'q. Ega va admin uchun limit qo'llanmaydi.",
    placeholder: 'Cheklovsiz', save: 'Saqlash', saved: 'Saqlandi', error: 'Xatolik', bad: '0 dan 100 gacha son kiriting',
  },
  ru: {
    title: 'Лимит скидки кассира',
    desc: 'Максимальная скидка на чек, которую сотрудник может дать в POS, в процентах от суммы чека. Пусто — без ограничения. На владельца и админа не действует.',
    placeholder: 'Без ограничения', save: 'Сохранить', saved: 'Сохранено', error: 'Ошибка', bad: 'Введите число от 0 до 100',
  },
  en: {
    title: 'Cashier discount limit',
    desc: 'The largest cheque discount staff can give in POS, as a percent of the cheque. Empty means no limit. Owner and admins are not limited.',
    placeholder: 'No limit', save: 'Save', saved: 'Saved', error: 'Error', bad: 'Enter a number from 0 to 100',
  },
}

const inputCls = 'h-10 w-32 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 text-sm text-gray-900 dark:text-gray-100 tabular-nums outline-none focus:border-gray-400 dark:focus:border-gray-500 transition-colors'

/** company_settings.settings.retail.maxDiscountPct, read by sell_cart (migration 20261201000002). */
export function DiscountLimitCard() {
  const { language } = useLanguage()
  const d = DICT[language as keyof typeof DICT] ?? DICT.uz
  const [value, setValue] = useState('')
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    createClient().from('company_settings').select('settings').maybeSingle().then(({ data }) => {
      const raw = (data?.settings as { retail?: { maxDiscountPct?: unknown } } | null)?.retail?.maxDiscountPct
      if (raw !== undefined && raw !== null && raw !== '') setValue(String(raw))
    })
  }, [])

  async function save() {
    const v = value.trim().replace(',', '.')
    if (v !== '' && !(/^\d{1,3}(\.\d+)?$/.test(v) && Number(v) <= 100)) { toast.error(d.bad); return }
    setSaving(true)
    // Merge into the stored retail object as it is now (other keys such as
    // scalePrefix are not part of the resolved config and must survive).
    const supabase = createClient()
    const companyId = await getCompanyId(supabase)
    const { data } = await supabase.from('company_settings').select('settings').eq('company_id', companyId ?? '').maybeSingle()
    const retail = { ...((data?.settings as { retail?: Record<string, unknown> } | null)?.retail ?? {}) }
    if (v === '') delete retail.maxDiscountPct
    else retail.maxDiscountPct = v
    const { error } = await saveSettings({ retail } as never)
    setSaving(false)
    if (error) toast.error(`${d.error}: ${error}`)
    else toast.success(d.saved)
  }

  return (
    <div className="rounded-xl bg-white dark:bg-gray-900 border border-gray-100 dark:border-gray-800 shadow-sm p-6 space-y-4">
      <div>
        <h3 className="text-sm font-semibold text-gray-900 dark:text-gray-100">{d.title}</h3>
        <p className="text-[12.5px] text-gray-400 dark:text-gray-500 mt-0.5">{d.desc}</p>
      </div>
      <div className="flex items-center gap-2">
        <input id="max-discount-pct" inputMode="decimal" value={value} onChange={e => setValue(e.target.value)} placeholder={d.placeholder} className={inputCls} />
        <span className="text-sm text-gray-500 dark:text-gray-400">%</span>
        <button type="button" onClick={save} disabled={saving}
          className="ml-auto flex h-9 items-center rounded-lg bg-blue-600 px-4 text-sm font-medium text-white transition-colors hover:bg-blue-700 disabled:opacity-50">
          {d.save}
        </button>
      </div>
    </div>
  )
}
