'use client'

// Customer card: header (name, Aktiv / Noaktiv, Akt sverka, Tahrirlash), the
// customer's details, the current balance (get_customer_nasiya_balance:
// > 0 debt, < 0 advance) and a small activity block. Movements are not listed
// here: they are listed on the akt sverka page (akt-sverka).

import { useCallback, useEffect, useState } from 'react'
import Link from 'next/link'
import { useParams } from 'next/navigation'
import { ArrowLeft, Loader2 } from 'lucide-react'
import { createClient } from '@/lib/supabase/client'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { usePageCrumb } from '@/hooks/usePageCrumb'
import { useCurrency } from '@/lib/currency/CurrencyContext'
import { formatDate, formatPhone } from '@/lib/utils/formatters'
import { cn } from '@/lib/utils'
import { useActiveBranchId, useBranchFilter, useIsMultiBranch } from '@/lib/session/useBranch'
import { readPageCache, writePageCache } from '@/lib/pageCache'
import { useBranchColumn } from '@/components/customers/branchUi'
import { AddCustomerDialog } from '@/components/customers/AddCustomerDialog'
import { CustomerPaymentDialog, useCanAcceptCustomerPayment } from '@/components/customers/CustomerPaymentDialog'
import { CustomerActivePill } from '@/components/customers/customerStatus'
import { SellerLinkCard } from '@/components/firm-links/LinkCards'
import { selectPaymentsView } from '@/lib/customer-payment'

interface CustomerRow {
  id: string
  full_name: string
  phone: string | null
  email: string | null
  address: string | null
  status: string
  created_at: string
  price_list_id?: string | null
  vip_discount_percent?: number | null
  telegram_id?: number | null
  branch_id?: string | null
  /** Not in the schema yet; absent = active. */
  is_active?: boolean | null
}

interface Activity {
  lastSale: string | null
  lastReturn: string | null
  lastPayment: string | null
  salesCount: number | null
}

const CARD_CLS = 'rounded-xl bg-white dark:bg-gray-900 border border-gray-100 dark:border-gray-800 shadow-sm'

interface CustomerCardCache {
  customer: CustomerRow
  priceList: string | null
  balance: number
  loyalty: number | null
  activity: Activity
}

const maxDate = (...values: (string | null | undefined)[]) =>
  values.filter((v): v is string => !!v).sort().at(-1) ?? null

export default function CustomerDetailPage() {
  const { id } = useParams<{ id: string }>()
  const { t } = useLanguage()
  const { formatPrice } = useCurrency()
  const applyBranch = useBranchFilter()
  const isMultiBranch = useIsMultiBranch()
  const { branchName } = useBranchColumn()
  const activeBranchId = useActiveBranchId()

  const [loading, setLoading] = useState(true)
  const [customer, setCustomer] = useState<CustomerRow | null>(null)
  usePageCrumb(customer?.full_name)
  const [priceList, setPriceList] = useState<string | null>(null)
  const [balance, setBalance] = useState(0)
  const [loyalty, setLoyalty] = useState<number | null>(null)
  const [payOpen, setPayOpen] = useState(false)
  const canPay = useCanAcceptCustomerPayment()
  const [activity, setActivity] = useState<Activity>({ lastSale: null, lastReturn: null, lastPayment: null, salesCount: null })
  const [editOpen, setEditOpen] = useState<string | null>(null)

  const load = useCallback(async () => {
    // Last card per customer + branch: shown at once on return, refreshed in the background.
    const cacheKey = `customers/[id]|${id}|${activeBranchId ?? ''}`
    const cached = readPageCache<CustomerCardCache>(cacheKey)
    if (cached) {
      setCustomer(cached.customer)
      setPriceList(cached.priceList)
      setBalance(cached.balance)
      setLoyalty(cached.loyalty)
      setActivity(cached.activity)
      setLoading(false)
    }
    const supabase = createClient()
    const { data } = await supabase.from('customers').select('*').eq('id', id).maybeSingle()
    const c = (data as CustomerRow | null) ?? null
    if (!c) { setCustomer(null); setLoading(false); return }

    const one = <T,>(q: PromiseLike<{ data: T[] | null; error: unknown }>) =>
      Promise.resolve(q).then(r => (r.error ? null : (r.data ?? [])[0] ?? null))

    const [plRes, balRes, loyRes, lastSale, countRes, manualRet, posRet, lastPay] = await Promise.all([
      c.price_list_id ? supabase.from('price_lists').select('name').eq('id', c.price_list_id).maybeSingle() : Promise.resolve({ data: null }),
      supabase.rpc('get_customer_nasiya_balance', { p_customer_id: c.id }),
      supabase.rpc('get_customer_loyalty_balance', { p_customer_id: c.id }),
      one(applyBranch(supabase.from('transactions').select('created_at').eq('customer_id', c.id).eq('status', 'completed'))
        .order('created_at', { ascending: false }).limit(1)),
      applyBranch(supabase.from('transactions').select('id', { count: 'exact', head: true }).eq('customer_id', c.id).eq('status', 'completed')),
      // Manual returns carry customer_id (migration 20261113000006); POS returns go through the sale.
      one(applyBranch(supabase.from('returns').select('created_at').eq('customer_id', c.id))
        .order('created_at', { ascending: false }).limit(1)),
      one(applyBranch(supabase.from('returns').select('created_at, transactions!inner(customer_id)').eq('transactions.customer_id', c.id))
        .order('created_at', { ascending: false }).limit(1)),
      one(applyBranch(selectPaymentsView<{ paid_at: string }>(supabase, 'paid_at').eq('customer_id', c.id).eq('status', 'posted'))
        .order('paid_at', { ascending: false }).range(0, 0))
        .then(async v => v ?? one(applyBranch(supabase.from('nasiya_transactions').select('created_at').eq('customer_id', c.id).eq('type', 'repaid'))
          .order('created_at', { ascending: false }).limit(1)).then(n => (n ? { paid_at: n.created_at } : null))),
    ])

    const fresh: CustomerCardCache = {
      customer: c,
      priceList: (plRes.data as { name: string } | null)?.name ?? null,
      balance: Number(balRes.data ?? 0),
      loyalty: loyRes.error ? null : Number(loyRes.data ?? 0),
      activity: {
        lastSale: lastSale?.created_at ?? null,
        lastReturn: maxDate(manualRet?.created_at, posRet?.created_at),
        lastPayment: lastPay?.paid_at ?? null,
        salesCount: countRes.error ? null : countRes.count ?? 0,
      },
    }
    setCustomer(fresh.customer)
    setPriceList(fresh.priceList)
    setBalance(fresh.balance)
    setLoyalty(fresh.loyalty)
    setActivity(fresh.activity)
    writePageCache(cacheKey, fresh)
    setLoading(false)
  }, [id, applyBranch, activeBranchId])

  useEffect(() => { void load() }, [load])

  if (loading || !customer) {
    return (
      <div className="space-y-6">
        <BackLink label={t('customerCard.back')} />
        <p className="text-center text-sm text-gray-400 dark:text-gray-500 py-12">
          {loading ? <><Loader2 className="h-4 w-4 animate-spin inline-block mr-2" />{t('common.loading')}</> : t('customerCard.notFound')}
        </p>
      </div>
    )
  }

  const dash = '—'
  const fields: [string, React.ReactNode][] = [
    [t('customerCard.name'), customer.full_name],
    [t('customerCard.phone'), customer.phone ? formatPhone(customer.phone) : dash],
    [t('customerCard.email'), customer.email || dash],
    [t('customerCard.address'), customer.address || dash],
    [t('customerCard.createdAt'), formatDate(customer.created_at)],
    ...(isMultiBranch ? [[t('customerCard.branch'), branchName(customer.branch_id)] as [string, React.ReactNode]] : []),
    [t('customerCard.priceList'), priceList ?? t('customerCard.retailPrice')],
    [t('customerCard.category'), customer.status === 'New' ? t('customers.statusNew') : customer.status],
    ...(customer.vip_discount_percent && Number(customer.vip_discount_percent) > 0
      ? [[t('customerCard.vipDiscount'), `${Number(customer.vip_discount_percent)}%`] as [string, React.ReactNode]] : []),
    ...(loyalty !== null && loyalty > 0 ? [[t('customerCard.loyalty'), new Intl.NumberFormat('ru-RU').format(loyalty)] as [string, React.ReactNode]] : []),
    [t('customerCard.telegram'), customer.telegram_id ? t('customerCard.telegramLinked') : t('customerCard.telegramNotLinked')],
  ]

  const tiles: [string, string][] = [
    [t('customerCard.lastSale'), activity.lastSale ? formatDate(activity.lastSale) : dash],
    [t('customerCard.lastReturn'), activity.lastReturn ? formatDate(activity.lastReturn) : dash],
    [t('customerCard.lastPayment'), activity.lastPayment ? formatDate(activity.lastPayment) : dash],
    [t('customerCard.salesCount'), activity.salesCount === null ? dash : String(activity.salesCount)],
  ]

  return (
    <div className="space-y-5">
      <BackLink label={t('customerCard.back')} />

      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="text-2xl font-semibold text-gray-900 dark:text-gray-100">{customer.full_name}</h1>
          <CustomerActivePill active={customer.is_active !== false} />
        </div>
        <div className="flex flex-wrap gap-2">
          <Link
            href={`/customers/${customer.id}/sotuv-tarixi`}
            className="rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-4 py-2 text-sm font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors"
          >
            {t('customers.karta.salesHistory')}
          </Link>
          <Link
            href={`/customers/${customer.id}/qarzdorlik-tarixi`}
            className="rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-4 py-2 text-sm font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors"
          >
            {t('customers.karta.nasiyaHistory')}
          </Link>
          <Link
            href={`/customers/${customer.id}/akt-sverka`}
            className="rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-4 py-2 text-sm font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors"
          >
            {t('customerCard.aktSverka')}
          </Link>
          <button
            onClick={() => setEditOpen(customer.id)}
            className="rounded-lg bg-slate-900 hover:bg-slate-800 dark:bg-gray-100 dark:hover:bg-white dark:text-gray-900 text-white px-4 py-2 text-sm font-medium transition-colors"
          >
            {t('customerCard.edit')}
          </button>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-5 items-start">
        <div className="lg:col-span-2 space-y-5">
          <section className={cn(CARD_CLS, 'p-5')}>
            <h2 className="mb-2 text-sm font-semibold text-gray-900 dark:text-gray-100">{t('customerCard.infoTitle')}</h2>
            <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-8">
              {fields.map(([label, value]) => (
                <div key={label} className="flex justify-between gap-4 border-b border-gray-100 dark:border-gray-800 py-2.5 text-sm">
                  <dt className="shrink-0 text-gray-500 dark:text-gray-400">{label}</dt>
                  <dd className="truncate text-right font-medium text-gray-900 dark:text-gray-100">{value}</dd>
                </div>
              ))}
            </dl>
          </section>

          <section className={cn(CARD_CLS, 'p-5')}>
            <h2 className="mb-3 text-sm font-semibold text-gray-900 dark:text-gray-100">{t('customerCard.activityTitle')}</h2>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              {tiles.map(([label, value]) => (
                <div key={label} className="rounded-lg bg-gray-50 dark:bg-gray-800/60 px-3 py-2.5">
                  <p className="text-xs text-gray-500 dark:text-gray-400">{label}</p>
                  <p className="mt-0.5 text-sm font-medium tabular-nums text-gray-900 dark:text-gray-100">{value}</p>
                </div>
              ))}
            </div>
          </section>

          <SellerLinkCard customerId={id} kind="retail" />
        </div>

        <section className={cn(CARD_CLS, 'p-5')}>
          <h2 className="text-sm font-semibold text-gray-900 dark:text-gray-100">{t('customerCard.balanceTitle')}</h2>
          <p className="mt-3 text-xs text-gray-500 dark:text-gray-400">
            {balance > 0 ? t('customerCard.debt') : balance < 0 ? t('customerCard.advance') : t('customerCard.settled')}
          </p>
          <p className={cn(
            'mt-0.5 text-2xl font-semibold tabular-nums',
            balance > 0 ? 'text-red-600 dark:text-red-400' : balance < 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-gray-900 dark:text-gray-100',
          )}>
            {formatPrice(Math.abs(balance))}
          </p>
          {canPay && (
            <button type="button" onClick={() => setPayOpen(true)}
              className="mt-4 w-full rounded-lg bg-slate-900 hover:bg-slate-800 dark:bg-gray-100 dark:hover:bg-white dark:text-gray-900 text-white px-4 py-2 text-sm font-medium transition-colors">
              {t('customers.karta.acceptPayment')}
            </button>
          )}
        </section>
      </div>

      <CustomerPaymentDialog open={payOpen} onOpenChange={setPayOpen} customerId={customer.id} onSaved={() => { void load() }} />
      <AddCustomerDialog open={editOpen !== null} onOpenChange={o => { if (!o) setEditOpen(null) }} customerId={editOpen} onCreated={() => { void load() }} />
    </div>
  )
}

function BackLink({ label }: { label: string }) {
  return (
    <Link
      href="/customers"
      className="flex items-center gap-1.5 text-[13px] font-medium text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-200 transition-colors w-fit"
    >
      <ArrowLeft className="h-3.5 w-3.5" />
      {label}
    </Link>
  )
}
