// Demo requests from the public landing page -> a Telegram chat of the owner.
// Public (no session): see BYPASS_PATHS in lib/supabase/middleware.ts.
// Needs TELEGRAM_BOT_TOKEN (already used by the webhook) and DEMO_CHAT_ID.

import { NextResponse, type NextRequest } from 'next/server'
import { sendMessage } from '@/lib/telegram'

export const runtime = 'nodejs'

const BUSINESS = ['Chakana savdo', 'Ishlab chiqarish', 'Boshqa']
const WINDOW_MS = 10 * 60 * 1000
const MAX_PER_WINDOW = 3
// Best effort only: the memory is per server instance.
const hits = new Map<string, number[]>()

function limited(ip: string): boolean {
  const now = Date.now()
  const recent = (hits.get(ip) ?? []).filter(t => now - t < WINDOW_MS)
  recent.push(now)
  hits.set(ip, recent)
  if (hits.size > 1000) hits.clear()
  return recent.length > MAX_PER_WINDOW
}

const clean = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '')

export async function POST(request: NextRequest) {
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null
  if (!body) return NextResponse.json({ error: 'invalid' }, { status: 400 })
  // Honeypot: people never see this field, bots fill it.
  if (clean(body.website, 200)) return NextResponse.json({ ok: true })

  const name = clean(body.name, 80)
  const phone = clean(body.phone, 30)
  const business = clean(body.business, 40)
  const note = clean(body.note, 500)
  if (name.length < 2 || !/^\+?[\d\s()-]{7,}$/.test(phone) || !BUSINESS.includes(business)) {
    return NextResponse.json({ error: 'invalid' }, { status: 400 })
  }
  if (limited(request.headers.get('x-forwarded-for')?.split(',')[0] ?? 'unknown')) {
    return NextResponse.json({ error: 'too_many' }, { status: 429 })
  }

  const chatId = process.env.DEMO_CHAT_ID
  if (!chatId) {
    console.error('[demo-request] DEMO_CHAT_ID is not configured')
    return NextResponse.json({ error: 'not_configured' }, { status: 503 })
  }
  const text = [`Yangi demo so'rovi`, `Ism: ${name}`, `Telefon: ${phone}`, `Yo'nalish: ${business}`, note && `Izoh: ${note}`]
    .filter(Boolean)
    .join('\n')
  const sent = await sendMessage(chatId, text)
  if (!sent.ok) return NextResponse.json({ error: 'send_failed' }, { status: 502 })
  return NextResponse.json({ ok: true })
}
