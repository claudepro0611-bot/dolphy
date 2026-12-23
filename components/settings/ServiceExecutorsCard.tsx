'use client'

// Sozlamalar, Sotuvlar: who performs each service (module "Sotuvda xizmat").
// The sale screen pays that employee out automatically.

import { useEffect, useState } from 'react'
import { toast } from '@/lib/toast'
import { createClient } from '@/lib/supabase/client'
import { untypedRpc } from '@/lib/approvals'
import { useFeatures } from '@/lib/features'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { SettingRow } from '@/components/settings/SettingRow'
import { SERVICE_KINDS, useServiceText, type ServiceKind, type ServiceOption } from '@/components/sales/SaleServices'

const DICT = {
  uz: { title: 'Xizmat ijrochilari', desc: "Dostavka va o'rnatib berish uchun doimiy ijrochi. Sotuvda xizmat qo'shilganda, xizmat puli shu xodimga avtomatik chiqim bo'ladi.", none: 'Biriktirilmagan', saved: 'Saqlandi', error: 'Xatolik' },
  ru: { title: 'Исполнители услуг', desc: 'Постоянный исполнитель доставки и установки. Когда в продаже есть услуга, её сумма автоматически выплачивается этому сотруднику.', none: 'Не назначен', saved: 'Сохранено', error: 'Ошибка' },
  en: { title: 'Service executors', desc: 'The permanent person for delivery and installation. When a sale carries a service, its amount is paid out to this employee automatically.', none: 'Not attached', saved: 'Saved', error: 'Error' },
}

const selectCls = 'h-10 w-full max-w-xs rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 text-sm text-gray-900 dark:text-gray-100 outline-none focus:border-gray-400 dark:focus:border-gray-500 transition-colors'

export function ServiceExecutorsCard() {
  const { features } = useFeatures()
  const { language } = useLanguage()
  const d = DICT[language] ?? DICT.uz
  const tx = useServiceText()
  const [employees, setEmployees] = useState<{ id: string; name: string }[]>([])
  const [current, setCurrent] = useState<Partial<Record<ServiceKind, string>>>({})
  const on = !!features.sale_service

  useEffect(() => {
    if (!on) return
    let alive = true
    void (async () => {
      const supabase = createClient()
      const [emp, opt] = await Promise.all([
        supabase.from('employees_safe').select('id, first_name, last_name, status').order('first_name'),
        untypedRpc(supabase, 'sale_service_options', {}),
      ])
      if (!alive) return
      setEmployees(((emp.data ?? []) as { id: string; first_name: string | null; last_name: string | null; status: string | null }[])
        .filter(e => !e.status || e.status === 'active')
        .map(e => ({ id: e.id, name: [e.first_name, e.last_name].filter(Boolean).join(' ') || '—' })))
      const cur: Partial<Record<ServiceKind, string>> = {}
      for (const o of ((opt.data ?? []) as ServiceOption[])) if (o.executor_id) cur[o.kind] = o.executor_id
      setCurrent(cur)
    })()
    return () => { alive = false }
  }, [on])

  if (!on) return null

  async function change(kind: ServiceKind, id: string) {
    const prev = current
    setCurrent(c => ({ ...c, [kind]: id || undefined }))
    const { error } = await untypedRpc(createClient(), 'set_sale_service_executor', { p_kind: kind, p_employee_id: id || null })
    if (error) { setCurrent(prev); toast.error(d.error); return }
    toast.success(d.saved)
  }

  return (
    <SettingRow title={d.title} description={d.desc}>
      {SERVICE_KINDS.map(k => (
        <div key={k}>
          <label className="mb-1.5 block text-[13px] font-medium text-gray-700 dark:text-gray-300">{tx[k]}</label>
          <select value={current[k] ?? ''} onChange={e => void change(k, e.target.value)} className={selectCls}>
            <option value="">{d.none}</option>
            {employees.map(e => <option key={e.id} value={e.id}>{e.name}</option>)}
          </select>
        </div>
      ))}
    </SettingRow>
  )
}
