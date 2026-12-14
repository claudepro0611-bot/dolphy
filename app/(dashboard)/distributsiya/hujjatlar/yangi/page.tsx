'use client'

import { Suspense } from 'react'
import { useSearchParams } from 'next/navigation'
import { DocEditor } from '@/components/distribution/catalog/DocEditor'
import { isDocKind } from '@/components/distribution/catalog/shared'

function Inner() {
  const sp = useSearchParams()
  const k = sp.get('kind')
  return <DocEditor initialKind={isDocKind(k) ? k : 'receipt'} initialSupplier={sp.get('supplier') ?? undefined} />
}

export default function NewDocPage() {
  return <Suspense fallback={null}><Inner /></Suspense>
}
