'use client'

// Edit / delete of retail documents (migration 20261125000001): sales,
// returns, customers. Owner / admin only (the RPCs check it again).

import { useState } from 'react'
import { toast } from '@/lib/toast'
import { createClient } from '@/lib/supabase/client'
import { untypedRpc } from '@/lib/approvals'
import { confirmAction } from '@/lib/confirm'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { useSession } from '@/lib/session/SessionContext'
import type { TranslationKey } from '@/lib/i18n/translations'

export type RetailDocKind = 'sale' | 'return' | 'customer'

const RPC: Record<RetailDocKind, string> = {
  sale: 'delete_sale',
  return: 'delete_return',
  customer: 'delete_customer',
}

const CONFIRM: Record<RetailDocKind, TranslationKey> = {
  sale: 'docEdit.confirmDeleteSale',
  return: 'docEdit.confirmDeleteReturn',
  customer: 'docEdit.confirmDeleteCustomer',
}

/** RPC error -> translation key (edit / delete RPCs of migration 20261125000001). */
export function docEditErrorKey(message: string | null | undefined): TranslationKey {
  const m = message ?? ''
  if (m.includes('sale_has_returns')) return 'docEdit.err.saleHasReturns'
  if (m.includes('return_linked_to_sale')) return 'docEdit.err.returnLinked'
  if (m.includes('customer_has_history')) return 'docEdit.err.customerHasHistory'
  if (m.includes('insufficient_stock')) return 'docEdit.err.insufficientStock'
  if (m.includes('period_locked')) return 'docEdit.err.periodLocked'
  if (m.includes('payment_from_return')) return 'docEdit.err.paymentFromReturn'
  if (m.includes('forbidden')) return 'common.forbidden'
  if (m.includes('not_found')) return 'docEdit.err.notFound'
  return 'common.error'
}

export function useIsRetailAdmin(): boolean {
  const { profile } = useSession()
  return profile?.role === 'owner' || profile?.role === 'admin'
}

export function useDeleteRetailDoc(kind: RetailDocKind, onDone: () => void) {
  const { t } = useLanguage()
  const canEdit = useIsRetailAdmin()
  const [busyId, setBusyId] = useState<string | null>(null)

  async function remove(id: string) {
    if (!canEdit || busyId) return
    if (!await confirmAction(t(CONFIRM[kind]))) return
    setBusyId(id)
    const { error } = await untypedRpc(createClient(), RPC[kind], { p_id: id })
    setBusyId(null)
    if (error) { toast.error(t(docEditErrorKey(error.message))); return }
    toast.success(t('docEdit.deleted'))
    onDone()
  }

  return { canEdit, remove, busyId }
}
