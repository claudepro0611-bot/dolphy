'use client'

import { useDict } from '@/lib/dist/i18n'
import { DocsList } from '@/components/distribution/catalog/DocsList'

const D = {
  uz: { title: 'Hisobdan chiqarish', subtitle: 'Buzilgan, yaroqsiz tovarlarni hisobdan chiqarish' },
  ru: { title: 'Списания', subtitle: 'Списание испорченного товара' },
  en: { title: 'Write-offs', subtitle: 'Damaged or expired goods' },
} as const

export default function Page() {
  const d = useDict(D)
  return <DocsList kinds={['writeoff']} title={d.title} subtitle={d.subtitle} />
}
