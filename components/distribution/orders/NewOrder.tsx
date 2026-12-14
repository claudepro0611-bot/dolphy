'use client'

// "/distributsiya/buyurtmalar/yangi": without a client the SD client picker,
// with ?client= (or ?copy=) the new-order form.
import type { DistOrderType } from '@/lib/distribution'
import { ClientPicker } from './ClientPicker'
import { OrderEditor } from './OrderEditor'

export function NewOrder({ client, agent, copy, type }: { client: string; agent: string; copy: string; type: string }) {
  const orderType: DistOrderType = type === 'shelf_return' ? 'shelf_return' : 'sale'
  if (!client && !copy) return <ClientPicker orderType={orderType} />
  return <OrderEditor key={`${client}|${copy}|${orderType}`} mode="new" clientId={client || undefined} agentId={agent || undefined} copyId={copy || undefined} orderType={orderType} />
}
