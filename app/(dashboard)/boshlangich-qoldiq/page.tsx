'use client'

import { KirimPageView } from '@/components/kirim/KirimPageView'

// Opening stock: goods that were already in the warehouse before the system was
// started. Same kirim engine (entry_type = 'opening'): no supplier debt, no purchases.
export default function OpeningStockPage() {
  return <KirimPageView openingOnly />
}
