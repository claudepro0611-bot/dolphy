'use client'

import { FirmDocsLink } from '@/components/firm-links/LinkCards'
import { ArxivView } from '@/components/arxiv/ArxivView'
import { ManualSaleButton } from '@/components/sales/ManualSaleButton'

export default function SotuvlarPage() {
  return <ArxivView tabs={['sales']} title="sales.title" subtitle="sales.subtitle" actions={<><FirmDocsLink side="seller" kind="retail" href="/sotuvlar/hamkor" /><ManualSaleButton /></>} />
}
