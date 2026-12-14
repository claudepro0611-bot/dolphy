'use client'

// Shown when the subscription is overdue: grace banner (contract firms) or a
// full-screen block with the amount due, the card to transfer to and
// "To'lov qildim" (BillingPayPanel). The admin's approval lifts the block.

import { createClient } from '@/lib/supabase/client'
import { useSession } from '@/lib/session/SessionContext'
import { BillingPayPanel } from '@/components/billing/BillingPayPanel'

interface PaymentBlockScreenProps {
  status: 'grace' | 'blocked'
  monthlyFee: number
  penaltyDays: number
  totalPenalty: number
}

export function PaymentBlockScreen({ status, monthlyFee, penaltyDays, totalPenalty }: PaymentBlockScreenProps) {
  const { profile } = useSession()

  if (status === 'grace') {
    return (
      <div className="bg-red-50 dark:bg-red-950/30 border-b border-red-200 dark:border-red-900 px-4 py-2 text-center text-sm font-medium text-red-700 dark:text-red-400">
        Shartnoma asosida ishlayapsiz. Jarima: {penaltyDays} kun — {totalPenalty.toLocaleString()} UZS
      </div>
    )
  }

  const totalAmount = monthlyFee + totalPenalty

  return (
    <div className="fixed inset-0 z-[9999] overflow-y-auto bg-white dark:bg-gray-950">
      <div className="mx-auto flex min-h-full max-w-md flex-col justify-center p-6 text-center">
        <h1 className="mb-2 text-xl font-semibold text-gray-900 dark:text-gray-100">Tizim bloklangan</h1>
        <p className="mb-6 text-gray-500 dark:text-gray-400">To&apos;lov muddati tugadi</p>

        <div className="mb-3 rounded-xl border border-gray-200 dark:border-gray-700 p-4 text-left">
          <div className="mb-2 flex justify-between">
            <span className="text-sm text-gray-500 dark:text-gray-400">Oylik to&apos;lov</span>
            <span className="text-sm font-semibold text-gray-900 dark:text-gray-100">{monthlyFee.toLocaleString()} UZS</span>
          </div>
          {totalPenalty > 0 && (
            <div className="flex justify-between">
              <span className="text-sm text-gray-500 dark:text-gray-400">Jarima ({penaltyDays} kun)</span>
              <span className="text-sm font-semibold text-red-600 dark:text-red-400">+{totalPenalty.toLocaleString()} UZS</span>
            </div>
          )}
          <div className="mt-2 flex justify-between border-t border-gray-100 dark:border-gray-800 pt-2">
            <span className="text-sm font-medium text-gray-700 dark:text-gray-300">Jami to&apos;lov</span>
            <span className="text-sm font-bold text-gray-900 dark:text-gray-100">{totalAmount.toLocaleString()} UZS</span>
          </div>
        </div>

        <BillingPayPanel monthlyFee={monthlyFee} extra={totalPenalty} companyId={profile?.companyId ?? null} />

        <button
          onClick={async () => {
            await createClient().auth.signOut()
            window.location.href = '/login'
          }}
          className="mt-5 text-sm text-gray-400 underline hover:text-gray-600"
        >
          Chiqish
        </button>
      </div>
    </div>
  )
}
