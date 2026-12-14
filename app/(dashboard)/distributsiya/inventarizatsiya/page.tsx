'use client'

import { useDict } from '@/lib/dist/i18n'
import { DocsList } from '@/components/distribution/catalog/DocsList'

const D = {
  uz: { title: 'Inventarizatsiya', subtitle: 'Sanash va boshlang\'ich qoldiq kiritish' },
  ru: { title: 'Инвентаризация', subtitle: 'Пересчёт и ввод начальных остатков' },
  en: { title: 'Stock counts', subtitle: 'Counts and opening stock' },
} as const

export default function Page() {
  const d = useDict(D)
  return <DocsList kinds={['count', 'opening']} title={d.title} subtitle={d.subtitle} />
}
