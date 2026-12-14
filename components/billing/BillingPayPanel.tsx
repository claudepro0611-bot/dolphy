'use client'

// Firm side of billing: the card to transfer to (from NEXT_PUBLIC_BILLING_CARD_*),
// a suggested amount whose last digits identify the firm, "To'lov qildim"
// (amount, receipt, note) and the firm's last requests with their status.

import { useEffect, useRef, useState } from 'react'
import { Check, Copy, CreditCard, Loader2, Paperclip, Send } from 'lucide-react'
import { toast } from '@/lib/toast'
import { cn } from '@/lib/utils'
import { formatDate, formatDateTime } from '@/lib/utils/formatters'
import { getMyPaymentRequests, submitPaymentRequest, type MyPaymentRequest } from '@/lib/billing/actions'
import { billingCode } from '@/lib/billing/code'

const CARD_NUMBER = (process.env.NEXT_PUBLIC_BILLING_CARD_NUMBER ?? '').replace(/\D/g, '')
const CARD_HOLDER = process.env.NEXT_PUBLIC_BILLING_CARD_HOLDER ?? ''

const ERRORS: Record<string, string> = {
  amount: "Summani to'g'ri kiriting",
  pending_exists: "Oldingi to'lov so'rovingiz hali ko'rib chiqilmoqda",
  receipt_type: 'Chek rasm (JPG, PNG) yoki PDF bo\'lishi kerak',
  receipt_size: "Chek fayli 5 MB dan oshmasin",
  receipt_upload: "Chekni yuklab bo'lmadi",
}

const STATUS: Record<MyPaymentRequest['status'], [string, string]> = {
  pending: ['Tekshirilmoqda', 'bg-amber-100 text-amber-700 dark:bg-amber-500/10 dark:text-amber-400'],
  approved: ['Qabul qilindi', 'bg-green-100 text-green-700 dark:bg-green-500/10 dark:text-green-400'],
  rejected: ['Rad etildi', 'bg-red-100 text-red-700 dark:bg-red-500/10 dark:text-red-400'],
}

/** Phone photos are 3-8 MB: shrink to <=1600 px JPEG before upload (PDFs as is). */
async function shrinkImage(file: File): Promise<File> {
  if (!file.type.startsWith('image/')) return file
  try {
    const bitmap = await createImageBitmap(file)
    const scale = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height))
    const canvas = document.createElement('canvas')
    canvas.width = Math.round(bitmap.width * scale)
    canvas.height = Math.round(bitmap.height * scale)
    canvas.getContext('2d')?.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
    const blob = await new Promise<Blob | null>(res => canvas.toBlob(res, 'image/jpeg', 0.8))
    return blob ? new File([blob], file.name.replace(/\.[^.]+$/, '') + '.jpg', { type: 'image/jpeg' }) : file
  } catch {
    return file
  }
}

const fieldCls = 'h-9 w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 text-sm text-gray-900 dark:text-gray-100 outline-none focus:border-gray-400 dark:focus:border-gray-500'

export function BillingPayPanel({ monthlyFee, companyId, extra = 0 }: { monthlyFee: number; companyId: string | null; extra?: number }) {
  const suggested = Math.max(0, monthlyFee + extra) + (companyId ? billingCode(companyId) : 0)
  const [copied, setCopied] = useState(false)
  const [amount, setAmount] = useState(String(suggested || ''))
  const [note, setNote] = useState('')
  const [file, setFile] = useState<File | null>(null)
  const [sending, setSending] = useState(false)
  const [requests, setRequests] = useState<MyPaymentRequest[] | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)
  const pretty = CARD_NUMBER.replace(/(.{4})/g, '$1 ').trim()
  const pending = requests?.some(r => r.status === 'pending') ?? false

  useEffect(() => { getMyPaymentRequests().then(r => setRequests(r.requests)) }, [])
  useEffect(() => { setAmount(String(suggested || '')) }, [suggested])

  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1500)
    } catch { toast.error("Nusxa olib bo'lmadi") }
  }

  async function send() {
    const fd = new FormData()
    fd.set('amount', amount)
    fd.set('note', note)
    setSending(true)
    let res: { error?: string; ok?: boolean }
    try {
      if (file) fd.set('receipt', await shrinkImage(file))
      res = await submitPaymentRequest(fd)
    } catch (e) {
      res = { error: e instanceof Error ? e.message : 'network' }
    }
    setSending(false)
    if (res.error) {
      toast.error(ERRORS[res.error] ?? `Xatolik: ${res.error === 'Unauthorized' ? 'tizimga qayta kiring' : res.error}`)
      return
    }
    toast.success("To'lov haqida xabar yuborildi. Tasdiqlangach balans to'ldiriladi")
    setNote(''); setFile(null)
    getMyPaymentRequests().then(r => setRequests(r.requests))
  }

  return (
    <div className="space-y-3 text-left">
      {CARD_NUMBER ? (
        <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-800/60 p-4">
          <p className="mb-2 flex items-center gap-1.5 text-xs text-gray-500 dark:text-gray-400"><CreditCard className="h-3.5 w-3.5" /> To&apos;lovni shu kartaga o&apos;tkazing</p>
          <div className="flex items-center justify-between gap-3">
            <span className="font-mono text-lg font-semibold tracking-wider text-gray-900 dark:text-gray-100">{pretty}</span>
            <button type="button" onClick={() => { void copy(CARD_NUMBER) }}
              className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-2.5 text-xs font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors">
              {copied ? <Check className="h-3.5 w-3.5 text-emerald-600" /> : <Copy className="h-3.5 w-3.5" />}
              {copied ? 'Nusxa olindi' : 'Nusxa olish'}
            </button>
          </div>
          {CARD_HOLDER && <p className="mt-1 text-sm uppercase text-gray-600 dark:text-gray-400">{CARD_HOLDER}</p>}
          {suggested > 0 && (
            <p className="mt-3 text-[12.5px] text-gray-600 dark:text-gray-400">
              O&apos;tkaziladigan summa: <b className="tabular-nums text-gray-900 dark:text-gray-100">{suggested.toLocaleString('ru-RU')} so&apos;m</b>
              <span className="block text-[11.5px] text-gray-400 dark:text-gray-500">Oxirgi ikki raqam — firmangiz kodi, to&apos;lovni tez topishimiz uchun shu summani o&apos;tkazing.</span>
            </p>
          )}
        </div>
      ) : (
        <p className="rounded-lg border border-amber-200 dark:border-amber-900 bg-amber-50 dark:bg-amber-500/10 p-3 text-sm text-amber-700 dark:text-amber-400">
          To&apos;lov ma&apos;lumotlari hali sozlanmagan. Administrator bilan bog&apos;laning.
        </p>
      )}

      {/* "To'lov qildim" */}
      <div className="rounded-xl border border-gray-100 dark:border-gray-800 p-4 space-y-2.5">
        <p className="text-sm font-medium text-gray-900 dark:text-gray-100">To&apos;lov qildim</p>
        {pending ? (
          <p className="text-[13px] text-amber-700 dark:text-amber-400">To&apos;lovingiz tekshirilmoqda. Tasdiqlangach balans va to&apos;lov muddati avtomatik yangilanadi.</p>
        ) : (
          <>
            <div className="grid grid-cols-2 gap-2">
              <input inputMode="numeric" value={amount} onChange={e => setAmount(e.target.value.replace(/[^\d\s]/g, ''))} placeholder="Summa" className={cn(fieldCls, 'tabular-nums')} aria-label="Summa" />
              <button type="button" onClick={() => fileRef.current?.click()}
                className="inline-flex h-9 items-center justify-center gap-1.5 truncate rounded-lg border border-dashed border-gray-300 dark:border-gray-700 px-3 text-sm text-gray-600 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-800">
                <Paperclip className="h-3.5 w-3.5 shrink-0" /> <span className="truncate">{file ? file.name : 'Chek (rasm/PDF)'}</span>
              </button>
              <input ref={fileRef} type="file" accept="image/jpeg,image/png,image/webp,application/pdf" className="hidden" onChange={e => setFile(e.target.files?.[0] ?? null)} />
            </div>
            <input value={note} onChange={e => setNote(e.target.value)} placeholder="Izoh (ixtiyoriy): qaysi kartadan, vaqti..." className={fieldCls} />
            <button type="button" onClick={() => { void send() }} disabled={sending || !amount.trim()}
              className="inline-flex h-9 w-full items-center justify-center gap-2 rounded-lg bg-slate-900 hover:bg-slate-800 px-4 text-sm font-medium text-white transition-colors disabled:opacity-50">
              {sending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />} Yuborish
            </button>
          </>
        )}
      </div>

      {requests && requests.length > 0 && (
        <div className="space-y-1">
          <p className="text-xs text-gray-400 dark:text-gray-500">Oxirgi to&apos;lovlar</p>
          {requests.map(r => (
            <div key={r.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-gray-100 dark:border-gray-800 px-3 py-1.5 text-[13px]">
              <span className="tabular-nums text-gray-500 dark:text-gray-400">{formatDateTime(r.createdAt)}</span>
              <span className="tabular-nums font-medium text-gray-900 dark:text-gray-100">{r.amount.toLocaleString('ru-RU')} so&apos;m</span>
              <span className={cn('rounded-full px-2 py-0.5 text-xs', STATUS[r.status][1])}>{STATUS[r.status][0]}</span>
              {r.status === 'approved' && r.dueAfter && <span className="w-full text-[12px] text-gray-500">Keyingi to&apos;lov kuni: {formatDate(r.dueAfter)}</span>}
              {r.status === 'rejected' && r.rejectReason && <span className="w-full text-[12px] text-red-600 dark:text-red-400">Sabab: {r.rejectReason}</span>}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
