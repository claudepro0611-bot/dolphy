'use client'

// Distributsiya -> order card (SD "Заказ #N").
import { useParams } from 'next/navigation'
import { OrderCard } from '@/components/distribution/orders/OrderCard'

export default function DistOrderPage() {
  const { id } = useParams<{ id: string }>()
  return <OrderCard key={id} orderId={id} />
}
