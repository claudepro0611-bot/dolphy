'use client'

import { useDict } from '@/lib/dist/i18n'
import { DocsList } from '@/components/distribution/catalog/DocsList'

const D = {
  uz: { title: 'Ko\'chirish', subtitle: 'Omborlar va mashinalar o\'rtasida ko\'chirish' },
  ru: { title: 'Перемещения', subtitle: 'Перемещение между складами и машинами' },
  en: { title: 'Transfers', subtitle: 'Moves between warehouses and vans' },
} as const

export default function Page() {
  const d = useDict(D)
  return <DocsList kinds={['transfer']} title={d.title} subtitle={d.subtitle} />
}
