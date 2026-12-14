'use client'

import { PartnerDocs } from '@/components/firm-links/PartnerDocs'
import { useFirmLinkText } from '@/lib/firmLinks'

export default function RetailPartnerDocsPage() {
  const tx = useFirmLinkText()
  return <PartnerDocs kind="retail" backHref="/sotuvlar" backLabel={tx.sale} />
}
