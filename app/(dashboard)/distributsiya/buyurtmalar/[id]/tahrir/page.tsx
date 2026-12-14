'use client'

// Distributsiya -> edit an order (SD "Редактирование").
import { useParams } from 'next/navigation'
import { OrderEditor } from '@/components/distribution/orders/OrderEditor'

export default function DistOrderEditPage() {
  const { id } = useParams<{ id: string }>()
  return <OrderEditor key={id} mode="edit" orderId={id} />
}
