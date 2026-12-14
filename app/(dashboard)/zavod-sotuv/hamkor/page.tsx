'use client'

import { PartnerDocs } from '@/components/firm-links/PartnerDocs'
import { useFirmLinkText } from '@/lib/firmLinks'

export default function PartnerDocsPage() {
  const tx = useFirmLinkText()
  return <PartnerDocs kind="prod" backHref="/zavod-sotuv" backLabel={tx.sale} />
}
