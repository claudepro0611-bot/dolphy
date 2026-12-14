'use client'

import { useParams } from 'next/navigation'
import { PriceListEditor } from '@/components/production/PriceListEditor'

export default function PriceListEditorPage() {
  const { id } = useParams<{ id: string }>()
  return <PriceListEditor id={id} />
}
