'use client'

import { useEffect, useState } from 'react'
import { useParams } from 'next/navigation'
import { PriceListForm } from '@/components/prays-list/PriceListForm'

// Edit a price list; ?schedule=1 opens with "from a set time" (Rejalashtirish).
export default function EditPriceListPage() {
  const { id } = useParams<{ id: string }>()
  const [schedule, setSchedule] = useState<boolean | null>(null)
  useEffect(() => { setSchedule(new URLSearchParams(window.location.search).get('schedule') === '1') }, [])
  if (schedule === null) return null
  return <PriceListForm listId={id} schedule={schedule} />
}
