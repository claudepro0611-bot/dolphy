'use client'

import { useEffect, useState } from 'react'
import { PriceListForm } from '@/components/prays-list/PriceListForm'

// New price list; ?from=<id> = copy of that list (Nusxa olish).
export default function NewPriceListPage() {
  const [from, setFrom] = useState<string | null | undefined>(undefined)
  useEffect(() => { setFrom(new URLSearchParams(window.location.search).get('from')) }, [])
  if (from === undefined) return null
  return <PriceListForm copyFrom={from ?? undefined} />
}
