// Distributsiya -> client card.
import { ClientCard } from '@/components/distribution/clients/ClientCard'

export default async function DistClientCardPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  return <ClientCard id={id} />
}
