// Distributsiya -> new order: the SD client picker, then the order form.
// Server page so the query (?client=, ?agent=, ?copy=, ?type=) reaches the
// client component on every navigation. ?customer= is the old name of ?client=.
import { NewOrder } from '@/components/distribution/orders/NewOrder'

type Search = Record<string, string | string[] | undefined>
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? ''

export default async function NewDistOrderPage({ searchParams }: { searchParams: Promise<Search> }) {
  const sp = await searchParams
  return <NewOrder client={one(sp.client) || one(sp.customer)} agent={one(sp.agent)} copy={one(sp.copy)} type={one(sp.type)} />
}
