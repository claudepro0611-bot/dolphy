'use client'

import { useState } from 'react'
import { Sidebar } from '@/components/layout/Sidebar'
import { Header } from '@/components/layout/Header'
import { PaymentBlockScreen } from '@/components/PaymentBlockScreen'
import { InactiveFirmScreen } from '@/components/InactiveFirmScreen'
import { usePenaltyStatus } from '@/lib/usePenaltyStatus'
import { SessionProvider, useSession } from '@/lib/session/SessionContext'
import { CompanyMenuGuard } from '@/components/layout/useCompanyMenu'

export default function DashboardLayout({ children }: { children: React.ReactNode }) {
  return (
    <SessionProvider>
      <DashboardShell>{children}</DashboardShell>
    </SessionProvider>
  )
}

function DashboardShell({ children }: { children: React.ReactNode }) {
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const { status, monthlyFee, penaltyDays, totalPenalty } = usePenaltyStatus()
  const { isSuperAdmin, company } = useSession()

  // Deactivated by the super admin: the firm is locked out until reactivated.
  if (company?.status === 'inactive' && !isSuperAdmin) {
    return <InactiveFirmScreen companyName={company.name} />
  }

  if (status === 'blocked' && !isSuperAdmin) {
    return <PaymentBlockScreen status="blocked" monthlyFee={monthlyFee} penaltyDays={penaltyDays} totalPenalty={totalPenalty} />
  }

  return (
    <div className="relative flex h-screen bg-page-bg dark:bg-gray-950 overflow-hidden transition-colors duration-200">
      {/* Desktop sidebar */}
      <div className="hidden lg:flex relative z-10 border-r border-gray-100 dark:border-gray-800">
        <Sidebar />
      </div>

      {/* Mobile sidebar */}
      {sidebarOpen && (
        <div className="fixed inset-0 z-40 flex lg:hidden">
          <div
            className="fixed inset-0 bg-black/50"
            aria-hidden="true"
            onClick={() => setSidebarOpen(false)}
          />
          <div className="relative z-50">
            <Sidebar forceExpanded />
          </div>
        </div>
      )}

      {/* Main area */}
      <div className="flex flex-1 flex-col min-w-0">
        <Header onMenuClick={() => setSidebarOpen(true)} />
        {status === 'grace' && !isSuperAdmin && (
          <PaymentBlockScreen status="grace" monthlyFee={monthlyFee} penaltyDays={penaltyDays} totalPenalty={totalPenalty} />
        )}
        <main data-app-main className="relative flex-1 overflow-y-auto px-6 py-5">
          <CompanyMenuGuard />
          {children}
        </main>
      </div>
    </div>
  )
}
