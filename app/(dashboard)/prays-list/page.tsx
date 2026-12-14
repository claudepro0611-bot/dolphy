'use client'

// Narxlar ro'yxati (Tamweel model): all price lists in one table — name,
// currency, number of products, attached customers, created date; view /
// edit / delete. A list opens on /prays-list/[id]; customers get a list on
// their card (or on the list page).

import { useCallback, useEffect, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { ListOrdered, Plus } from 'lucide-react'
import { toast } from '@/lib/toast'
import { createClient } from '@/lib/supabase/client'
import { fetchAllRows } from '@/lib/supabase/helpers'
import { confirmAction } from '@/lib/confirm'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { useSession } from '@/lib/session/SessionContext'
import { branchAwareErrorKey } from '@/lib/branchStock'
import { formatDate } from '@/lib/utils/formatters'
import { DataTable, RowActionButton, toolbarPrimaryCls, type DataTableColumn } from '@/components/ui/data-table'

interface ListRow { id: string; name: string; currency: string; isActive: boolean; createdAt: string; products: number; customers: number }

export default function PriceListsPage() {
  const { t } = useLanguage()
  const router = useRouter()
  const { canSeeAllBranches: canEdit } = useSession()
  const [rows, setRows] = useState<ListRow[]>([])
  const [loading, setLoading] = useState(true)

  const load = useCallback(async () => {
    const supabase = createClient()
    const [lists, pp, cust] = await Promise.all([
      supabase.from('price_lists').select('*').order('created_at', { ascending: false }),
      fetchAllRows<{ price_list_id: string }>((from, to) => supabase.from('price_list_product_prices').select('price_list_id').order('price_list_id').order('product_id').range(from, to)),
      fetchAllRows<{ price_list_id: string | null }>((from, to) => supabase.from('customers').select('price_list_id').not('price_list_id', 'is', null).order('id').range(from, to)),
    ])
    if (lists.error) { toast.error(t('common.error')); setLoading(false); return }
    const count = (arr: { price_list_id: string | null }[]) => arr.reduce((m, r) => (r.price_list_id ? m.set(r.price_list_id, (m.get(r.price_list_id) ?? 0) + 1) : m), new Map<string, number>())
    const pc = count(pp.data)
    const cc = count(cust.data)
    setRows(((lists.data ?? []) as Record<string, unknown>[]).map(l => ({
      id: String(l.id), name: String(l.name ?? ''), currency: String(l.currency ?? 'UZS'), isActive: l.is_active !== false,
      createdAt: String(l.created_at ?? ''), products: pc.get(String(l.id)) ?? 0, customers: cc.get(String(l.id)) ?? 0,
    })))
    setLoading(false)
  }, [t])

  useEffect(() => { void load() }, [load])

  async function remove(r: ListRow) {
    if (!await confirmAction(t('priceLists.deleteConfirm'))) return
    const { error } = await createClient().rpc('delete_price_list', { p_id: r.id })
    if (error) { toast.error(t(branchAwareErrorKey(error.message))); return }
    toast.success(t('priceLists.deleted'))
    void load()
  }

  const columns: DataTableColumn<ListRow>[] = [
    {
      id: 'name', label: t('plDoc.name'), hideable: false, sortValue: r => r.name,
      render: r => <span className={r.isActive ? 'font-medium text-gray-900 dark:text-gray-100' : 'text-gray-400'}>{r.name}</span>,
    },
    { id: 'currency', label: t('plDoc.currency'), sortValue: r => r.currency, render: r => <span className="rounded-md border border-gray-200 dark:border-gray-700 px-1.5 py-0.5 text-[11px] font-medium text-gray-600 dark:text-gray-400">{r.currency}</span> },
    { id: 'products', label: t('plDoc.products'), sortValue: r => r.products, className: 'tabular-nums', render: r => r.products },
    { id: 'created', label: t('plDoc.created'), sortValue: r => r.createdAt, className: 'tabular-nums text-gray-500 dark:text-gray-400', render: r => (r.createdAt ? formatDate(r.createdAt) : '—') },
  ]

  return (
    <div className="space-y-5">
      <h1 className="sr-only">{t('priceLists.title')}</h1>
      <DataTable
        tableId="price-lists"
        rows={rows}
        columns={columns}
        getRowId={r => r.id}
        loading={loading}
        emptyIcon={ListOrdered}
        emptyText={t('priceLists.emptyTitle')}
        onRowClick={r => router.push(`/prays-list/${r.id}`)}
        actions={r => (
          <div className="flex items-center gap-0.5">
            <RowActionButton kind="view" label={t('dataTable.view')} onClick={() => router.push(`/prays-list/${r.id}`)} />
            {canEdit && <RowActionButton kind="edit" label={t('priceLists.edit')} onClick={() => router.push(`/prays-list/${r.id}/tahrir`)} />}
            {canEdit && <RowActionButton kind="delete" label={t('priceLists.delete')} onClick={() => { void remove(r) }} />}
          </div>
        )}
        toolbarLeft={<>
          {canEdit && (
            <Link href="/prays-list/yangi" className={toolbarPrimaryCls}>
              <Plus className="h-4 w-4" /> {t('plDoc.add')}
            </Link>
          )}
        </>}
      />
    </div>
  )
}
