'use client'

// "Balans" -> top-up: monthly fee, the card to transfer to and "To'lov
// qildim" (BillingPayPanel). The super admin approves the report in
// Admin panel -> To'lovlar; approval updates the balance and due date.

import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { useSession } from '@/lib/session/SessionContext'
import { BillingPayPanel } from '@/components/billing/BillingPayPanel'

interface PaymentModalProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  monthlyFee: number
  onSuccess?: () => void
}

export function PaymentModal({ open, onOpenChange, monthlyFee }: PaymentModalProps) {
  const { profile, company } = useSession()
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Balansni to&apos;ldirish</DialogTitle>
        </DialogHeader>
        <div className="mt-2 space-y-3">
          <div className="flex items-center justify-between rounded-lg border border-gray-100 dark:border-gray-800 p-3 text-sm">
            <span className="text-gray-500 dark:text-gray-400">Oylik to&apos;lov</span>
            <span className="font-semibold text-gray-900 dark:text-gray-100 tabular-nums">{monthlyFee.toLocaleString('ru-RU')} UZS</span>
          </div>
          {company?.paymentDueDate && (
            <div className="flex items-center justify-between rounded-lg border border-gray-100 dark:border-gray-800 p-3 text-sm">
              <span className="text-gray-500 dark:text-gray-400">To&apos;lov kuni</span>
              <span className="font-medium text-gray-900 dark:text-gray-100 tabular-nums">{company.paymentDueDate.slice(0, 10).split('-').reverse().join('.')}</span>
            </div>
          )}
          {open && <BillingPayPanel monthlyFee={monthlyFee} extra={company?.totalPenalty ?? 0} companyId={profile?.companyId ?? null} />}
        </div>
      </DialogContent>
    </Dialog>
  )
}
