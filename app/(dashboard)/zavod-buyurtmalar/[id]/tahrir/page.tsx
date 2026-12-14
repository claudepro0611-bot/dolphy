'use client'

// Edit a customer order (draft / confirmed, nothing delivered). Route guard:
// proxy.ts ('/zavod-buyurtmalar' -> prod_sales); prod_save_order re-checks
// (DETAIL order_locked).

import { useParams } from 'next/navigation'
import { OrderEditor } from '@/components/production/OrderEditor'

export default function EditOrderPage() {
  const { id } = useParams<{ id: string }>()
  return <OrderEditor orderId={id} />
}
