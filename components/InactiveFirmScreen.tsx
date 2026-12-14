'use client'

import { Lock } from 'lucide-react'
import { createClient } from '@/lib/supabase/client'

// Shown instead of the dashboard when the super admin has deactivated the
// firm (companies.status = 'inactive'). The data is kept; only access stops.
export function InactiveFirmScreen({ companyName }: { companyName: string | null }) {
  return (
    <div className="flex min-h-screen items-center justify-center bg-gray-50 dark:bg-gray-950 px-4">
      <div className="w-full max-w-sm rounded-xl border border-gray-100 dark:border-gray-800 bg-white dark:bg-gray-900 p-6 text-center shadow-sm">
        <div className="mx-auto mb-4 flex h-10 w-10 items-center justify-center rounded-lg bg-gray-50 dark:bg-gray-800">
          <Lock className="h-4 w-4 text-gray-400 dark:text-gray-500" />
        </div>
        <h1 className="text-lg font-semibold text-gray-900 dark:text-gray-100">Firma nofaol</h1>
        <p className="mt-2 text-sm text-gray-500 dark:text-gray-400">
          {companyName ? <span className="font-medium text-gray-700 dark:text-gray-300">{companyName}</span> : 'Firmangiz'}{' '}
          administrator tomonidan nofaol qilingan. Ma&apos;lumotlaringiz saqlanadi. Qayta ishlash uchun administrator bilan bog&apos;laning.
        </p>
        <button
          type="button"
          onClick={async () => {
            await createClient().auth.signOut()
            window.location.href = '/login'
          }}
          className="mt-5 w-full rounded-lg bg-slate-900 px-4 py-2 text-sm font-medium text-white hover:bg-slate-800 transition-colors"
        >
          Chiqish
        </button>
      </div>
    </div>
  )
}
