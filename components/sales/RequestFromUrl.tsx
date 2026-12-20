'use client'

import { useEffect } from 'react'
import { useSearchParams } from 'next/navigation'

/** /sotuvlar?request=<id> opens that waiting sale (the mobile app links here). */
export function RequestFromUrl({ onId }: { onId: (id: string) => void }) {
  const id = useSearchParams().get('request')
  useEffect(() => { if (id) onId(id) }, [id, onId])
  return null
}
