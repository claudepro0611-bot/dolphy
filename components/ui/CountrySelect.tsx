'use client'

// Country of origin picker with flags (clothing shops). Flags are small PNGs
// from flagcdn.com: Windows does not draw flag emojis.

import { useEffect, useMemo, useRef, useState } from 'react'
import { ChevronDown, Search, X } from 'lucide-react'
import { cn } from '@/lib/utils'
import { useLanguage } from '@/lib/i18n/LanguageContext'

/** Countries clothing is usually brought from (Uzbek / Russian / English names). */
export const COUNTRIES: { code: string; uz: string; ru: string; en: string }[] = [
  { code: 'UZ', uz: "O'zbekiston", ru: 'Узбекистан', en: 'Uzbekistan' },
  { code: 'TR', uz: 'Turkiya', ru: 'Турция', en: 'Turkey' },
  { code: 'CN', uz: 'Xitoy', ru: 'Китай', en: 'China' },
  { code: 'RU', uz: 'Rossiya', ru: 'Россия', en: 'Russia' },
  { code: 'KZ', uz: "Qozog'iston", ru: 'Казахстан', en: 'Kazakhstan' },
  { code: 'KG', uz: "Qirg'iziston", ru: 'Киргизия', en: 'Kyrgyzstan' },
  { code: 'TJ', uz: 'Tojikiston', ru: 'Таджикистан', en: 'Tajikistan' },
  { code: 'IN', uz: 'Hindiston', ru: 'Индия', en: 'India' },
  { code: 'BD', uz: 'Bangladesh', ru: 'Бангладеш', en: 'Bangladesh' },
  { code: 'PK', uz: 'Pokiston', ru: 'Пакистан', en: 'Pakistan' },
  { code: 'VN', uz: 'Vyetnam', ru: 'Вьетнам', en: 'Vietnam' },
  { code: 'ID', uz: 'Indoneziya', ru: 'Индонезия', en: 'Indonesia' },
  { code: 'TH', uz: 'Tailand', ru: 'Таиланд', en: 'Thailand' },
  { code: 'KR', uz: 'Janubiy Koreya', ru: 'Южная Корея', en: 'South Korea' },
  { code: 'JP', uz: 'Yaponiya', ru: 'Япония', en: 'Japan' },
  { code: 'AE', uz: 'BAA', ru: 'ОАЭ', en: 'UAE' },
  { code: 'IR', uz: 'Eron', ru: 'Иран', en: 'Iran' },
  { code: 'IT', uz: 'Italiya', ru: 'Италия', en: 'Italy' },
  { code: 'FR', uz: 'Fransiya', ru: 'Франция', en: 'France' },
  { code: 'DE', uz: 'Germaniya', ru: 'Германия', en: 'Germany' },
  { code: 'ES', uz: 'Ispaniya', ru: 'Испания', en: 'Spain' },
  { code: 'PT', uz: 'Portugaliya', ru: 'Португалия', en: 'Portugal' },
  { code: 'GB', uz: 'Buyuk Britaniya', ru: 'Великобритания', en: 'United Kingdom' },
  { code: 'PL', uz: 'Polsha', ru: 'Польша', en: 'Poland' },
  { code: 'BY', uz: 'Belarus', ru: 'Беларусь', en: 'Belarus' },
  { code: 'UA', uz: 'Ukraina', ru: 'Украина', en: 'Ukraine' },
  { code: 'US', uz: 'AQSH', ru: 'США', en: 'USA' },
  { code: 'EG', uz: 'Misr', ru: 'Египет', en: 'Egypt' },
  { code: 'MA', uz: 'Marokash', ru: 'Марокко', en: 'Morocco' },
  { code: 'AZ', uz: 'Ozarbayjon', ru: 'Азербайджан', en: 'Azerbaijan' },
  { code: 'GE', uz: 'Gruziya', ru: 'Грузия', en: 'Georgia' },
]

export function countryName(code: string | null | undefined, lang: string): string {
  const c = COUNTRIES.find(x => x.code === code)
  if (!c) return code ?? ''
  return lang === 'ru' ? c.ru : lang === 'en' ? c.en : c.uz
}

export function Flag({ code, className }: { code: string; className?: string }) {
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img src={`/flags/${code.toLowerCase()}.png`} alt={code} loading="lazy"
      className={cn('inline-block h-3.5 w-5 shrink-0 rounded-[2px] object-cover ring-1 ring-black/10', className)} />
  )
}

export function CountrySelect({ value, onChange, placeholder }: { value: string; onChange: (code: string) => void; placeholder?: string }) {
  const { language, t } = useLanguage()
  const [open, setOpen] = useState(false)
  const [q, setQ] = useState('')
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const close = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false) }
    document.addEventListener('mousedown', close)
    return () => document.removeEventListener('mousedown', close)
  }, [open])

  const list = useMemo(() => {
    const s = q.trim().toLowerCase()
    return s ? COUNTRIES.filter(c => [c.code, c.uz, c.ru, c.en].some(v => v.toLowerCase().includes(s))) : COUNTRIES
  }, [q])

  return (
    <div ref={ref} className="relative">
      <button type="button" onClick={() => setOpen(o => !o)}
        className="flex h-9 w-full items-center gap-2 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 text-left text-sm text-gray-900 dark:text-gray-100 outline-none focus:border-gray-400">
        {value ? <><Flag code={value} /><span className="truncate">{countryName(value, language)}</span></> : <span className="truncate text-gray-400">{placeholder ?? t('country.placeholder')}</span>}
        <span className="ml-auto flex items-center gap-1">
          {value && (
            <span role="button" tabIndex={0} aria-label={t('country.clear')} onClick={e => { e.stopPropagation(); onChange('') }}
              onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); onChange('') } }}
              className="rounded p-0.5 text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-800"><X className="h-3.5 w-3.5" /></span>
          )}
          <ChevronDown className="h-4 w-4 text-gray-400" />
        </span>
      </button>
      {open && (
        <div className="absolute z-50 mt-1 w-full overflow-hidden rounded-lg border border-gray-100 dark:border-gray-800 bg-white dark:bg-gray-900 shadow-lg">
          <div className="relative border-b border-gray-100 dark:border-gray-800 p-2">
            <Search className="pointer-events-none absolute left-4 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-gray-400" />
            <input autoFocus value={q} onChange={e => setQ(e.target.value)} placeholder={t('country.search')}
              className="h-8 w-full rounded-md border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 pl-7 pr-2 text-sm outline-none focus:border-gray-400" />
          </div>
          <div className="max-h-60 overflow-y-auto py-1">
            {list.map(c => (
              <button key={c.code} type="button" onClick={() => { onChange(c.code); setOpen(false); setQ('') }}
                className={cn('flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm hover:bg-gray-50 dark:hover:bg-gray-800',
                  value === c.code ? 'font-medium text-gray-900 dark:text-gray-100' : 'text-gray-700 dark:text-gray-300')}>
                <Flag code={c.code} /> {language === 'ru' ? c.ru : language === 'en' ? c.en : c.uz}
              </button>
            ))}
            {list.length === 0 && <p className="px-3 py-3 text-sm text-gray-400">—</p>}
          </div>
        </div>
      )}
    </div>
  )
}
