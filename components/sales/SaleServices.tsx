'use client'

// Module "Sotuvda xizmat" (KAAF): service lines on a sale, next to the goods.
// Dostavka / O'rnatib berish: the seller types the amount, the executor is the
// employee attached in Sozlamalar. On save the amount is paid in cash by the
// customer and paid out to the executor at once (kassa net 0, both rows show).
// Server side: migration 20261223000004_sale_services.sql.

import { useEffect, useState } from 'react'
import { Trash2, Wrench } from 'lucide-react'
import { cn } from '@/lib/utils'
import { createClient } from '@/lib/supabase/client'
import { untypedRpc } from '@/lib/approvals'
import { useFeatures } from '@/lib/features'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { NumberInput } from '@/components/ui/NumberInput'

export type ServiceKind = 'delivery' | 'install'
export const SERVICE_KINDS: ServiceKind[] = ['delivery', 'install']
/** kind -> amount text; a kind present = that service is on the check. */
export type SaleServicesValue = Partial<Record<ServiceKind, string>>
export interface ServiceOption { kind: ServiceKind; executor_id: string | null; executor_name: string | null }

const DICT = {
  uz: {
    button: "Xizmat ko'rsatish", title: 'Xizmatlar', executor: 'Ijrochi', amount: 'Summa', remove: "Olib tashlash",
    delivery: 'Dostavka', install: "O'rnatib berish",
    noExecutor: "Ijrochi biriktirilmagan (Sozlamalar, Sotuvlar bo'limi)",
    hint: "Xizmat puli chekda naqd olinadi va shu zahoti ijrochiga chiqim bo'ladi. Kassa balansi o'zgarmaydi.",
    executorMissing: "Xizmat ijrochisi biriktirilmagan. Sozlamalar, Sotuvlar bo'limida ijrochini tanlang.",
    amountMissing: 'Xizmat summasini yozing',
    hasServices: "Xizmatli sotuvni tahrirlab yoki qaytarib bo'lmaydi: o'chirib, qayta kiriting",
  },
  ru: {
    button: 'Оказать услугу', title: 'Услуги', executor: 'Исполнитель', amount: 'Сумма', remove: 'Убрать',
    delivery: 'Доставка', install: 'Установка',
    noExecutor: 'Исполнитель не назначен (Настройки, раздел Продажи)',
    hint: 'Оплата услуги принимается наличными в чеке и сразу выплачивается исполнителю. Баланс кассы не меняется.',
    executorMissing: 'Исполнитель услуги не назначен. Выберите его в Настройки, раздел Продажи.',
    amountMissing: 'Укажите сумму услуги',
    hasServices: 'Продажу с услугами нельзя изменить или вернуть: удалите и введите заново',
  },
  en: {
    button: 'Add service', title: 'Services', executor: 'Executor', amount: 'Amount', remove: 'Remove',
    delivery: 'Delivery', install: 'Installation',
    noExecutor: 'No executor attached (Settings, Sales tab)',
    hint: 'The service is paid in cash on the cheque and paid out to the executor at once. The kassa balance does not change.',
    executorMissing: 'The service executor is not set. Pick one in Settings, Sales tab.',
    amountMissing: 'Enter the service amount',
    hasServices: 'A sale with services cannot be edited or returned: delete it and enter it again',
  },
}

export function useServiceText() {
  const { language } = useLanguage()
  return DICT[language] ?? DICT.uz
}

/** Empty while the module is off. */
export function useSaleServiceOptions(): ServiceOption[] {
  const { features } = useFeatures()
  const on = !!features.sale_service
  const [list, setList] = useState<ServiceOption[]>([])
  useEffect(() => {
    if (!on) return
    let alive = true
    void (async () => {
      const { data } = await untypedRpc(createClient(), 'sale_service_options', {})
      if (alive) setList(((data ?? []) as ServiceOption[]).filter(o => SERVICE_KINDS.includes(o.kind)))
    })()
    return () => { alive = false }
  }, [on])
  return on ? list : []
}

export const servicesTotal = (value: SaleServicesValue) =>
  SERVICE_KINDS.reduce((s, k) => s + (value[k] !== undefined ? Number(String(value[k]).replace(/\s/g, '').replace(',', '.')) || 0 : 0), 0)

/** One missing / zero amount on a chosen service. */
export const servicesInvalid = (value: SaleServicesValue) =>
  SERVICE_KINDS.some(k => value[k] !== undefined && !(Number(String(value[k]).replace(/\s/g, '').replace(',', '.')) > 0))

export const servicesPayload = (value: SaleServicesValue) =>
  SERVICE_KINDS.filter(k => value[k] !== undefined).map(k => ({ kind: k, amount: Number(String(value[k]).replace(/\s/g, '').replace(',', '.')) }))

/** "Xizmat ko'rsatish" button with the list of services (beside "Mahsulot qo'shish"). */
export function SaleServiceButton({ options, value, onChange }: {
  options: ServiceOption[]
  value: SaleServicesValue
  onChange: (next: SaleServicesValue) => void
}) {
  const tx = useServiceText()
  const [open, setOpen] = useState(false)
  if (options.length === 0) return null
  return (
    <div className="relative">
      <button type="button" onClick={() => setOpen(o => !o)} aria-expanded={open}
        className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 text-[13px] font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors">
        <Wrench className="h-3.5 w-3.5 text-gray-400" /> {tx.button}
      </button>
      {open && (
        <>
          <div className="fixed inset-0 z-10" onClick={() => setOpen(false)} />
          <div className="absolute right-0 z-20 mt-1 w-64 rounded-xl border border-gray-100 dark:border-gray-800 bg-white dark:bg-gray-900 p-1 shadow-md">
            {options.map(o => {
              const added = value[o.kind] !== undefined
              const disabled = added || !o.executor_id
              return (
                <button key={o.kind} type="button" disabled={disabled}
                  onClick={() => { onChange({ ...value, [o.kind]: '' }); setOpen(false) }}
                  className={cn('block w-full rounded-lg px-3 py-2 text-left text-sm transition-colors',
                    disabled ? 'cursor-not-allowed text-gray-400 dark:text-gray-500' : 'text-gray-900 dark:text-gray-100 hover:bg-gray-50 dark:hover:bg-gray-800')}>
                  {tx[o.kind]}
                  <span className="block text-[11.5px] text-gray-400 dark:text-gray-500">
                    {o.executor_id ? `${tx.executor}: ${o.executor_name ?? ''}` : tx.noExecutor}
                  </span>
                </button>
              )
            })}
          </div>
        </>
      )}
    </div>
  )
}

/** The chosen services: amount per line, the executor shown, remove. */
export function SaleServiceRows({ options, value, onChange }: {
  options: ServiceOption[]
  value: SaleServicesValue
  onChange: (next: SaleServicesValue) => void
}) {
  const tx = useServiceText()
  const chosen = SERVICE_KINDS.filter(k => value[k] !== undefined)
  if (chosen.length === 0) return null
  return (
    <div className="border-t border-gray-100 dark:border-gray-800 px-4 py-2.5">
      <p className="mb-1.5 text-xs font-medium uppercase tracking-wide text-gray-500 dark:text-gray-400">{tx.title}</p>
      <div className="space-y-2">
        {chosen.map(k => {
          const o = options.find(x => x.kind === k)
          const bad = !(Number(String(value[k]).replace(/\s/g, '').replace(',', '.')) > 0)
          return (
            <div key={k} className="flex flex-wrap items-center gap-3">
              <span className="w-32 text-sm font-medium text-gray-900 dark:text-gray-100">{tx[k]}</span>
              <span className="min-w-0 flex-1 truncate text-[12.5px] text-gray-500 dark:text-gray-400">{tx.executor}: {o?.executor_name ?? '—'}</span>
              <NumberInput inputMode="decimal" value={value[k] ?? ''} placeholder={tx.amount} aria-label={`${tx[k]}: ${tx.amount}`}
                onChange={e => onChange({ ...value, [k]: e.target.value })}
                className={cn('h-9 w-36 rounded-lg border bg-white dark:bg-gray-900 px-3 text-right text-sm tabular-nums text-gray-900 dark:text-gray-100 outline-none focus:border-gray-400 dark:focus:border-gray-500',
                  bad ? 'border-red-300 dark:border-red-500/50' : 'border-gray-200 dark:border-gray-700')} />
              <button type="button" aria-label={tx.remove} title={tx.remove}
                onClick={() => { const next = { ...value }; delete next[k]; onChange(next) }}
                className="flex h-8 w-8 items-center justify-center rounded-lg text-gray-400 hover:bg-gray-50 hover:text-gray-900 dark:hover:bg-gray-800 dark:hover:text-gray-100 transition-colors">
                <Trash2 className="h-4 w-4" />
              </button>
            </div>
          )
        })}
      </div>
      <p className="mt-2 text-[11.5px] text-gray-400 dark:text-gray-500">{tx.hint}</p>
    </div>
  )
}
