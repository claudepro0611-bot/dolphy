'use server'

// Firm side of the semi-automatic billing (migration 20261126000001):
// "To'lov qildim" — amount + receipt + note -> billing_payment_requests,
// Telegram note to the platform admin (BILLING_ADMIN_CHAT_ID, optional).

import { randomUUID } from 'crypto'
import { createClient, supabaseServer } from '@/lib/supabase/server'
import { sendMessage } from '@/lib/telegram'

const MAX_RECEIPT_BYTES = 5 * 1024 * 1024
const RECEIPT_TYPES: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'application/pdf': 'pdf' }

export interface MyPaymentRequest {
  id: string
  amount: number
  status: 'pending' | 'approved' | 'rejected'
  createdAt: string
  months: number | null
  rejectReason: string | null
  dueAfter: string | null
}

async function currentFirm() {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) throw new Error('Unauthorized')
  const { data: me } = await supabaseServer.from('users').select('company_id, full_name').eq('id', user.id).single()
  if (!me?.company_id) throw new Error('Unauthorized')
  return { userId: user.id, companyId: me.company_id as string, name: (me.full_name as string | null) ?? '' }
}

export async function submitPaymentRequest(form: FormData): Promise<{ error?: string; ok?: boolean }> {
  try {
    const { userId, companyId, name } = await currentFirm()
    const amount = Math.round(Number(String(form.get('amount') ?? '').replace(/[\s,]/g, '')) * 100) / 100
    if (!Number.isFinite(amount) || amount <= 0 || amount > 1e10) return { error: 'amount' }
    const note = String(form.get('note') ?? '').trim().slice(0, 500) || null

    // One open request at a time per firm (avoids double reports).
    const { count } = await supabaseServer.from('billing_payment_requests')
      .select('id', { count: 'exact', head: true }).eq('company_id', companyId).eq('status', 'pending')
    if ((count ?? 0) > 0) return { error: 'pending_exists' }

    let receiptPath: string | null = null
    const file = form.get('receipt')
    if (file && typeof file === 'object' && 'size' in file && (file as File).size > 0) {
      const f = file as File
      const ext = RECEIPT_TYPES[f.type]
      if (!ext) return { error: 'receipt_type' }
      if (f.size > MAX_RECEIPT_BYTES) return { error: 'receipt_size' }
      receiptPath = `${companyId}/${randomUUID()}.${ext}`
      const { error: upErr } = await supabaseServer.storage.from('billing-receipts')
        .upload(receiptPath, Buffer.from(await f.arrayBuffer()), { contentType: f.type, upsert: false })
      if (upErr) return { error: 'receipt_upload' }
    }

    const { error } = await supabaseServer.from('billing_payment_requests').insert({
      company_id: companyId, amount, note, receipt_path: receiptPath, created_by: userId, created_by_name: name || null,
    })
    if (error) return { error: error.message }

    const chatId = process.env.BILLING_ADMIN_CHAT_ID
    if (chatId) {
      const { data: co } = await supabaseServer.from('companies').select('name').eq('id', companyId).single()
      const text = [
        "Yangi to'lov so'rovi",
        `Firma: ${co?.name ?? companyId}`,
        `Summa: ${amount.toLocaleString('ru-RU')} so'm`,
        name ? `Yubordi: ${name}` : '',
        note ? `Izoh: ${note}` : '',
        receiptPath ? 'Chek yuklangan' : 'Chek yuklanmagan',
        'Tasdiqlash: Admin panel -> To\'lovlar',
      ].filter(Boolean).join('\n')
      await sendMessage(chatId, text).catch(() => null)
    }
    return { ok: true }
  } catch (e) {
    return { error: e instanceof Error ? e.message : 'error' }
  }
}

export async function getMyPaymentRequests(): Promise<{ requests: MyPaymentRequest[] }> {
  try {
    const { companyId } = await currentFirm()
    const { data } = await supabaseServer.from('billing_payment_requests')
      .select('id, amount, status, created_at, months, reject_reason, due_after')
      .eq('company_id', companyId).order('created_at', { ascending: false }).limit(5)
    return {
      requests: ((data ?? []) as { id: string; amount: number; status: MyPaymentRequest['status']; created_at: string; months: number | null; reject_reason: string | null; due_after: string | null }[])
        .map(r => ({ id: r.id, amount: Number(r.amount), status: r.status, createdAt: r.created_at, months: r.months, rejectReason: r.reject_reason, dueAfter: r.due_after })),
    }
  } catch {
    return { requests: [] }
  }
}
