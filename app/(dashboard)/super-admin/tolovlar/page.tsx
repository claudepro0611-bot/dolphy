'use client'

// Admin panel -> To'lovlar: firms' "To'lov qildim" reports. Approve (months
// to extend, the new due date and balance are previewed) or reject with a
// reason. billing_decide_request does the booking in one transaction.

import { useCallback, useEffect, useMemo, useState } from 'react'
import { Check, ExternalLink, Loader2, Wallet, X } from 'lucide-react'
import { toast } from '@/lib/toast'
import { cn } from '@/lib/utils'
import { formatDate, formatDateTime } from '@/lib/utils/formatters'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { decidePaymentRequest, getPaymentRequests, type AdminPaymentRequest } from '@/app/(dashboard)/super-admin/actions'
import { billingCode } from '@/lib/billing/code'
import { SegmentedFilter } from '@/components/ui/SegmentedFilter'

type Tab = 'pending' | 'approved' | 'rejected' | 'all'
const TABS: [Tab, string][] = [['pending', 'Kutilmoqda'], ['approved', 'Tasdiqlangan'], ['rejected', 'Rad etilgan'], ['all', 'Barchasi']]
const STATUS: Record<AdminPaymentRequest['status'], [string, string]> = {
  pending: ['Kutilmoqda', 'bg-amber-100 text-amber-700 dark:bg-amber-500/10 dark:text-amber-400'],
  approved: ['Tasdiqlangan', 'bg-green-100 text-green-700 dark:bg-green-500/10 dark:text-green-400'],
  rejected: ['Rad etilgan', 'bg-red-100 text-red-700 dark:bg-red-500/10 dark:text-red-400'],
}
const som = (n: number) => `${n.toLocaleString('ru-RU')} so'm`
const fieldCls = 'h-9 w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 text-sm text-gray-900 dark:text-gray-100 outline-none focus:border-gray-400 dark:focus:border-gray-500'

function addMonths(ymd: string, months: number): string {
  const [y, m, d] = ymd.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1 + months, d))
  return dt.toISOString().slice(0, 10)
}

export default function BillingRequestsPage() {
  const [tab, setTab] = useState<Tab>('pending')
  const [all, setAll] = useState<AdminPaymentRequest[]>([])
  const [loading, setLoading] = useState(true)
  const [approve, setApprove] = useState<AdminPaymentRequest | null>(null)
  const [reject, setReject] = useState<AdminPaymentRequest | null>(null)
  const [months, setMonths] = useState('1')
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    // All requests at once: tabs filter in the browser and show counts.
    const res = await getPaymentRequests('all')
    if (res.error) toast.error(res.error)
    setAll(res.requests)
    setLoading(false)
  }, [])
  const rows = useMemo(() => (tab === 'all' ? all : all.filter(r => r.status === tab)), [all, tab])
  const count = (k: Tab) => (k === 'all' ? all.length : all.filter(r => r.status === k).length)
  useEffect(() => { void load() }, [load])

  function openApprove(r: AdminPaymentRequest) {
    const available = r.amount + r.balance - r.totalPenalty
    setMonths(String(r.monthlyFee > 0 ? Math.max(1, Math.floor(available / r.monthlyFee)) : 1))
    setApprove(r)
  }

  const preview = useMemo(() => {
    if (!approve) return null
    const m = Math.max(0, Math.floor(Number(months) || 0))
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Tashkent' })
    const from = approve.paymentDueDate && approve.paymentDueDate.slice(0, 10) > today ? approve.paymentDueDate.slice(0, 10) : today
    return {
      months: m,
      due: m > 0 ? addMonths(from, m) : approve.paymentDueDate?.slice(0, 10) ?? null,
      balance: approve.balance + approve.amount - m * approve.monthlyFee - approve.totalPenalty,
    }
  }, [approve, months])

  async function doApprove() {
    if (!approve || !preview) return
    setBusy(true)
    const res = await decidePaymentRequest(approve.id, true, preview.months, null)
    setBusy(false)
    if (res.error) { toast.error(res.error); return }
    toast.success(`${approve.companyName}: to'lov tasdiqlandi`)
    setApprove(null)
    void load()
  }

  async function doReject() {
    if (!reject) return
    setBusy(true)
    const res = await decidePaymentRequest(reject.id, false, 0, reason.trim() || null)
    setBusy(false)
    if (res.error) { toast.error(res.error); return }
    toast.success("So'rov rad etildi")
    setReject(null); setReason('')
    void load()
  }

  return (
    <div className="space-y-5">
      <div>
        <h1 className="sr-only">To&apos;lovlar</h1>
        <p className="text-sm text-gray-500 dark:text-gray-400">Firmalarning &quot;To&apos;lov qildim&quot; xabarlari. Bankdagi tushum bilan solishtirib tasdiqlang.</p>
      </div>

      <SegmentedFilter value={tab} onChange={setTab} options={TABS.map(([k, label]) => ({ value: k, label, count: count(k) }))} />

      <div className="overflow-x-auto rounded-xl border border-gray-100 dark:border-gray-800 bg-white dark:bg-gray-900 shadow-sm">
        {loading ? (
          <div className="flex h-40 items-center justify-center"><Loader2 className="h-5 w-5 animate-spin text-gray-400" /></div>
        ) : rows.length === 0 ? (
          <div className="flex h-40 flex-col items-center justify-center gap-2 text-sm text-gray-400"><Wallet className="h-6 w-6" /> So&apos;rov yo&apos;q</div>
        ) : (
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-gray-100 dark:border-gray-800 text-left text-gray-500 dark:text-gray-400">
                <th className="px-4 py-2.5 font-medium">Sana</th>
                <th className="px-4 py-2.5 font-medium">Firma</th>
                <th className="px-4 py-2.5 text-right font-medium">Summa</th>
                <th className="px-4 py-2.5 font-medium">Chek / izoh</th>
                <th className="px-4 py-2.5 font-medium">To&apos;lov kuni</th>
                <th className="px-4 py-2.5 font-medium">Holat</th>
                <th className="px-4 py-2.5" />
              </tr>
            </thead>
            <tbody>
              {rows.map(r => (
                <tr key={r.id} className="border-b border-gray-50 dark:border-gray-800/60 last:border-0 align-top">
                  <td className="px-4 py-2.5 tabular-nums text-gray-500 dark:text-gray-400 whitespace-nowrap">{formatDateTime(r.createdAt)}</td>
                  <td className="px-4 py-2.5">
                    <p className="font-medium text-gray-900 dark:text-gray-100">{r.companyName}</p>
                    <p className="text-[12px] text-gray-400">kod {billingCode(r.companyId)} · oylik {som(r.monthlyFee)}{r.createdByName ? ` · ${r.createdByName}` : ''}</p>
                  </td>
                  <td className="px-4 py-2.5 text-right font-semibold tabular-nums text-gray-900 dark:text-gray-100 whitespace-nowrap">{som(r.amount)}</td>
                  <td className="max-w-[260px] px-4 py-2.5">
                    {r.receiptUrl
                      ? <a href={r.receiptUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-gray-700 dark:text-gray-300 underline-offset-2 hover:underline">Chekni ochish <ExternalLink className="h-3 w-3" /></a>
                      : <span className="text-gray-400">Chek yo&apos;q</span>}
                    {r.note && <p className="mt-0.5 truncate text-[12px] text-gray-500" title={r.note}>{r.note}</p>}
                  </td>
                  <td className="px-4 py-2.5 text-[13px] tabular-nums text-gray-600 dark:text-gray-400 whitespace-nowrap">
                    {r.status === 'approved' && r.dueAfter
                      ? <>{r.dueBefore ? formatDate(r.dueBefore) : '—'} → <b className="text-gray-900 dark:text-gray-100">{formatDate(r.dueAfter)}</b></>
                      : r.paymentDueDate ? formatDate(r.paymentDueDate) : '—'}
                  </td>
                  <td className="px-4 py-2.5">
                    <span className={cn('rounded-full px-2 py-0.5 text-xs', STATUS[r.status][1])}>{STATUS[r.status][0]}</span>
                    {r.status === 'rejected' && r.rejectReason && <p className="mt-0.5 text-[12px] text-red-600 dark:text-red-400">{r.rejectReason}</p>}
                  </td>
                  <td className="px-4 py-2.5">
                    {r.status === 'pending' && (
                      <div className="flex justify-end gap-1.5">
                        <button onClick={() => openApprove(r)} className="inline-flex h-8 items-center gap-1 rounded-lg bg-slate-900 hover:bg-slate-800 px-3 text-xs font-medium text-white"><Check className="h-3.5 w-3.5" /> Tasdiqlash</button>
                        <button onClick={() => { setReason(''); setReject(r) }} className="inline-flex h-8 items-center gap-1 rounded-lg border border-gray-200 dark:border-gray-700 px-3 text-xs font-medium text-red-600 hover:bg-red-50 dark:hover:bg-red-500/10"><X className="h-3.5 w-3.5" /> Rad etish</button>
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <Dialog open={approve !== null} onOpenChange={o => { if (!o) setApprove(null) }}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader><DialogTitle>To&apos;lovni tasdiqlash</DialogTitle></DialogHeader>
          {approve && preview && (
            <div className="space-y-3 text-sm">
              <p className="text-gray-600 dark:text-gray-400"><b className="text-gray-900 dark:text-gray-100">{approve.companyName}</b> — {som(approve.amount)}</p>
              <label className="block">
                <span className="mb-1 block text-[13px] font-medium text-gray-700 dark:text-gray-300">Necha oyga uzaytirilsin</span>
                <input inputMode="numeric" value={months} onChange={e => setMonths(e.target.value.replace(/\D/g, '').slice(0, 2))} className={fieldCls} />
              </label>
              <div className="space-y-1 rounded-lg border border-gray-100 dark:border-gray-800 p-3">
                <div className="flex justify-between"><span className="text-gray-500">Yangi to&apos;lov kuni</span><b className="tabular-nums">{preview.due ? formatDate(preview.due) : '—'}</b></div>
                <div className="flex justify-between"><span className="text-gray-500">Jarima olib tashlanadi</span><span className="tabular-nums">{som(approve.totalPenalty)}</span></div>
                <div className="flex justify-between"><span className="text-gray-500">Balans (qoldiq)</span><b className={cn('tabular-nums', preview.balance < 0 && 'text-red-600')}>{som(preview.balance)}</b></div>
              </div>
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setApprove(null)}>Bekor qilish</Button>
            <Button onClick={() => { void doApprove() }} disabled={busy} loading={busy} className="bg-slate-900 hover:bg-slate-800 text-white">Tasdiqlash</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={reject !== null} onOpenChange={o => { if (!o) setReject(null) }}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader><DialogTitle>So&apos;rovni rad etish</DialogTitle></DialogHeader>
          <input value={reason} onChange={e => setReason(e.target.value)} placeholder="Sabab (firmaga ko'rinadi), masalan: to'lov kelmadi" className={fieldCls} />
          <DialogFooter>
            <Button variant="outline" onClick={() => setReject(null)}>Bekor qilish</Button>
            <Button onClick={() => { void doReject() }} disabled={busy} loading={busy} className="bg-red-600 hover:bg-red-700 text-white">Rad etish</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
