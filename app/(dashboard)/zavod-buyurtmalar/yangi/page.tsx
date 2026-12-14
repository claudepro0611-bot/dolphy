'use client'

// Yangi buyurtma (customer order, migration 20261110000021). Route guard:
// proxy.ts (PRODUCTION_PREFIXES + ROUTE_PERMISSIONS '/zavod-buyurtmalar' ->
// prod_sales); prod_save_order re-checks.

import { OrderEditor } from '@/components/production/OrderEditor'

export default function NewOrderPage() {
  return <OrderEditor />
}
