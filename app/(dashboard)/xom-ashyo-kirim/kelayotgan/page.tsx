'use client'

import { IncomingDocs } from '@/components/firm-links/IncomingDocs'
import { useLanguage } from '@/lib/i18n/LanguageContext'

export default function ProdIncomingOrdersPage() {
  const { t } = useLanguage()
  return <IncomingDocs kind="prod" backHref="/xom-ashyo-kirim" backLabel={t('production.nav.receipts')} />
}
