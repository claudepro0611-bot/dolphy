import { getCompanies } from '@/app/(dashboard)/super-admin/actions'
import { FirmsClient } from '@/components/super-admin/FirmsClient'

export default async function FirmsPage() {
  const { companies } = await getCompanies()

  return <FirmsClient companies={companies} />
}
