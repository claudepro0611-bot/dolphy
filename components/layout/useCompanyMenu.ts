'use client'

// Company-level menu hiding (super admin -> firm -> Menyu va sozlamalar).
// Applies to every section: a firm with both retail and production on gets
// one menu assembled from the modules picked in both.
// The super admin (no company) is never affected.

import { useCallback, useEffect } from 'react'
import { usePathname, useRouter } from 'next/navigation'
import { useSession } from '@/lib/session/SessionContext'
import { useSettings } from '@/lib/useSettings'
import { isCompanyHiddenPath } from '@/lib/retail-profile'

export function useCompanyHiddenPath() {
  const { company, isSuperAdmin } = useSession()
  const { settings, loading } = useSettings()
  const active = !isSuperAdmin && !!company
  const retail = settings.retail
  const isHidden = useCallback(
    (href: string) => active && isCompanyHiddenPath(retail, href),
    [active, retail],
  )
  return { isHidden, loading }
}

/** Redirects a direct URL hit on a hidden section to the dashboard. */
export function CompanyMenuGuard() {
  const pathname = usePathname()
  const router = useRouter()
  const { isHidden, loading } = useCompanyHiddenPath()
  const blocked = !loading && isHidden(pathname)
  useEffect(() => {
    if (blocked) router.replace('/dashboard')
  }, [blocked, router])
  return null
}
