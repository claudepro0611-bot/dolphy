'use client'

import { useDict } from '@/lib/dist/i18n'
import { DocsList } from '@/components/distribution/catalog/DocsList'

const D = {
  uz: { title: 'Kirim', subtitle: 'Yetkazuvchidan omborga kelgan tovarlar' },
  ru: { title: 'Поступления', subtitle: 'Товары, поступившие от поставщиков' },
  en: { title: 'Receipts', subtitle: 'Goods received from suppliers' },
} as const

export default function Page() {
  const d = useDict(D)
  return <DocsList kinds={['receipt']} title={d.title} subtitle={d.subtitle} />
}
