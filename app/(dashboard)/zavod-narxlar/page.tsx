'use client'

// Narxlar (price lists of the production module), Dilbah / warehouse style:
// the lists are cards at the top (Asosiy, Vozvrat, Olish narxi ...); clicking
// one opens its item x price grid right below, no separate page. "Yangi"
// opens an empty editor in place. Writes go through prod_save_price_list only.
// /zavod-narxlar/[id] still renders the same editor standalone.

import { useEffect, useMemo, useState } from 'react'
import { ListOrdered, Plus } from 'lucide-react'
import { createClient } from '@/lib/supabase/client'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { formatDateTime } from '@/lib/utils/formatters'
import { cn } from '@/lib/utils'
import { PageHeader, prodCardCls } from '@/components/production/ProdKit'
import { NotAvailableNote } from '@/components/production/InventoryKit'
import { useProdSuppliers } from '@/components/production/SupplierKit'
import { usePriceLists, useProdCustomers, useSalesAvailable } from '@/components/production/SalesKit'
import { PriceListEditor } from '@/components/production/PriceListEditor'

export default function ProdPriceListsPage() {
  const { t } = useLanguage()
  const available = useSalesAvailable()
  const { lists, loading, reload } = usePriceLists()
  const { customers } = useProdCustomers()
  const { suppliers } = useProdSuppliers()
  const [activeId, setActiveId] = useState<string | null>(null)
  const [editorTick, setEditorTick] = useState(0)

  // Next scheduled change per list (migration 20261124000001).
  const [nextChange, setNextChange] = useState<Map<string, string>>(new Map())
  const loadNext = () => {
    createClient().from('prod_price_list_versions').select('price_list_id, effective_from')
      .eq('status', 'pending').order('effective_from')
      .then(({ data, error }) => {
        if (error || !data) return
        const m = new Map<string, string>()
        for (const v of data) if (!m.has(v.price_list_id)) m.set(v.price_list_id, v.effective_from)
        setNextChange(m)
      })
  }
  useEffect(() => { loadNext() }, [])

  const sorted = useMemo(() => [...lists].sort((a, b) =>
    Number(b.isDefault) - Number(a.isDefault) || Number(b.isActive) - Number(a.isActive) || a.name.localeCompare(b.name)), [lists])

  // First open: the default list (else the first one).
  useEffect(() => {
    if (activeId !== null || sorted.length === 0) return
    setActiveId(sorted[0].id)
  }, [sorted, activeId])

  const count = (field: 'customer' | 'supplier', id: string) =>
    (field === 'customer' ? customers.filter(c => c.priceListId === id) : suppliers.filter(s => s.priceListId === id)).length

  return (
    <div className="space-y-5">
      <PageHeader
        title={t('prodSales.priceLists.title')}
        subtitle={t('prodSales.priceLists.subtitle')}
        actionLabel={available ? t('prodSales.priceLists.new') : undefined}
        onAction={() => setActiveId('yangi')}
      />

      {available === false ? <NotAvailableNote /> : loading || available === null ? null : sorted.length === 0 && activeId !== 'yangi' ? (
        <div className={cn(prodCardCls, 'flex flex-col items-center gap-3 px-4 py-16 text-sm text-gray-500 dark:text-gray-400')}>
          <ListOrdered className="h-6 w-6 text-gray-300 dark:text-gray-600" />
          <p>{t('prodSales.priceLists.empty')}</p>
          <button type="button" onClick={() => setActiveId('yangi')} className="inline-flex items-center gap-2 rounded-lg bg-slate-900 hover:bg-slate-800 px-4 py-2 text-sm font-medium text-white transition-colors">
            <Plus className="h-4 w-4" /> {t('prodSales.priceLists.new')}
          </button>
        </div>
      ) : (
        <>
          {/* List cards (warehouse style): click = open its prices below. */}
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
            {sorted.map(l => {
              const active = l.id === activeId
              return (
                <button
                  key={l.id}
                  type="button"
                  onClick={() => setActiveId(l.id)}
                  className={cn(
                    'rounded-xl border p-4 text-left transition-all duration-200',
                    active
                      ? 'bg-white dark:bg-gray-900 shadow-sm border-gray-300 dark:border-gray-600 ring-1 ring-gray-300 dark:ring-gray-600'
                      : 'bg-white dark:bg-gray-900 border-gray-100 dark:border-gray-800 hover:shadow-md',
                    !l.isActive && 'opacity-60',
                  )}
                >
                  <div className="flex items-center justify-between gap-2">
                    <p className="truncate text-sm font-semibold text-gray-900 dark:text-gray-100">{l.name}</p>
                    {l.isDefault && (
                      <span className="shrink-0 rounded-full bg-gray-100 dark:bg-gray-800 px-2 py-0.5 text-xs font-medium text-gray-700 dark:text-gray-300">{t('prodSales.priceLists.defaultBadge')}</span>
                    )}
                  </div>
                  <p className="mt-1 text-[12px] tabular-nums text-gray-500 dark:text-gray-400">
                    {l.rawPrices.size} {t('prodSales.priceLists.itemsCount').toLowerCase()} · {l.currency}
                  </p>
                  <p className="text-[12px] tabular-nums text-gray-400 dark:text-gray-500">
                    {t('prodSales.priceLists.customersCount')}: {count('customer', l.id)} · {t('prodDilbah.suppliersCount')}: {count('supplier', l.id)}
                  </p>
                  {nextChange.get(l.id) && (
                    <p className="mt-0.5 text-[12px] text-amber-700 dark:text-amber-400">{t('prodDilbah.nextChange')}: {formatDateTime(nextChange.get(l.id)!)}</p>
                  )}
                </button>
              )
            })}
            {activeId === 'yangi' && (
              <div className="rounded-xl border border-dashed border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-900 p-4">
                <p className="text-sm font-semibold text-gray-900 dark:text-gray-100">{t('prodSales.priceLists.new')}</p>
              </div>
            )}
          </div>

          {activeId && (
            <PriceListEditor
              key={`${activeId}|${editorTick}`}
              id={activeId}
              embedded
              onSaved={newId => {
                reload()
                loadNext()
                if (activeId === 'yangi') setActiveId(newId)
                else setEditorTick(n => n + 1)
              }}
            />
          )}
        </>
      )}
    </div>
  )
}
