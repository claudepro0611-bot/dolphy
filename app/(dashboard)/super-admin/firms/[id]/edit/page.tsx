import { notFound } from 'next/navigation'
import { getCompany, getCompanyShopConfig } from '@/app/(dashboard)/super-admin/actions'
import { EditFirmPageClient } from '@/components/super-admin/EditFirmPageClient'

export default async function EditFirmPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const company = await getCompany(id)

  if (!company) notFound()

  const shopConfig = await getCompanyShopConfig(id)

  return <EditFirmPageClient company={company} shopConfig={shopConfig} />
}
