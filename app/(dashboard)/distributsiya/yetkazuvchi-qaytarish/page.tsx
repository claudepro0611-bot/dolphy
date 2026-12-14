'use client'

import { useDict } from '@/lib/dist/i18n'
import { DocsList } from '@/components/distribution/catalog/DocsList'

const D = {
  uz: { title: 'Yetkazuvchiga qaytarish', subtitle: 'Yetkazuvchiga qaytarilgan tovarlar' },
  ru: { title: 'Возвраты поставщикам', subtitle: 'Товары, возвращённые поставщикам' },
  en: { title: 'Supplier returns', subtitle: 'Goods returned to suppliers' },
} as const

export default function Page() {
  const d = useDict(D)
  return <DocsList kinds={['supplier_return']} title={d.title} subtitle={d.subtitle} />
}
