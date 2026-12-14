import { NextResponse, type NextRequest } from 'next/server'
import Anthropic from '@anthropic-ai/sdk'
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod'
import { createClient } from '@/lib/supabase/server'
import { fetchAllRows } from '@/lib/supabase/helpers'
import { VOICE_TEXT_MAX, voiceCommandSchema, type VoiceCommand, type VoiceErrorCode } from '@/lib/voice-command'

// POST { text } -> { result } | { error }. Turns a spoken / typed command into
// a structured draft (components/production/VoiceAssistant.tsx). Read-only:
// the catalog is read with the caller's session (RLS); nothing is written
// here - documents are posted from the browser through the prod_* RPCs.

export const dynamic = 'force-dynamic'

const MODEL = 'claude-opus-5-5'

// Stable instructions first, per-company catalog second (prompt cache).
// Nothing request-specific (date, ids of the request) belongs in here.
const INSTRUCTIONS = `You turn a short spoken command of a dairy / food production company in Uzbekistan into one structured action. Commands are in Uzbek (Latin or Cyrillic, colloquial, speech-to-text errors are common), Russian or English, often mixed. Catalog names may be written in Russian (Cyrillic) or Uzbek (Latin) regardless of the spoken language: match across scripts (e.g. "ayran" = "Айран", "tvorog" = "Творог").

Actions:
- create_receipt: goods arrive from a supplier ("kirim qil", "keldi", "oldik", "qabul qil"). "Jobr'dan" = from supplier Jobr. "8000 so'mdan" = unit price 8000.
- create_sale: goods sold to a customer ("sot", "sotdik", "jo'nat", "Ali do'koniga 20 ta kefir"). payment: "nasiyaga" / "qarzga" / "v dolg" = debt; "naqd" = cash; "karta" / "plastik" = card; "o'tkazma" / "perechisleniye" = transfer; null when not said.
- create_customer_payment: a CUSTOMER pays us money, no goods ("Ali 500 ming to'ladi", "Ali do'konidan 2 million naqd keldi", "Validan 300 ming karta orqali to'lov oldim", "oplata ot Ali 500000"). amount = the paid sum in UZS. method: "naqd" / "naqt" / "nalichnye" = cash; "karta" / "plastik" / "terminal" = card; "o'tkazma" / "perechisleniye" / "bank" = transfer; null when not said. "to'ladik" / "to'ladim" (WE paid a supplier) is NOT this action.
- create_transfer: move goods between warehouses ("o'tkaz", "ko'chir", "X omboridan Y ga").
- create_writeoff: write goods off ("hisobdan chiqar", "buzildi" = spoiled, "muddati o'tdi" = expired, "singan"/"shikastlangan" = damaged, otherwise other).
- ask_question: "... qancha qoldi?" = stock (item_id); "bugun qancha sotdik?" = sales_today; "X ga qancha qarzmiz?" = supplier_debt (supplier_id); "X ning qarzi qancha?" / "X bizdan qancha qarz?" = customer_debt (customer_id).
- unknown: anything else; put a short Uzbek explanation in message.

Ambiguity: "X dan ... keldi / oldim" with only an amount (no goods, no quantity) and X a CUSTOMER name = create_customer_payment; with goods it is create_receipt. Use the catalog to decide: a name found under CUSTOMERS (and not under SUPPLIERS) means a payment, a SUPPLIER name means a receipt. "o'tkazma orqali" is a payment method, not a stock transfer.

Rules:
- Use ONLY ids that appear in the catalog below. If a name does not clearly match one catalog entry, set the id to null and keep the heard name. Never invent or guess ids.
- Match names loosely: ignore case, apostrophes (' ʻ ʼ \` ‘ ’), Uzbek suffixes (-dan, -ga, -ni, -ning, -lar, -ga qarz), Latin/Cyrillic spelling and small speech-to-text errors.
- An item written as "Name (also: a, b)" may be called by any of those names; a word that is an alias of two different items is ambiguous (id null).
- "asosiy" usually means the main warehouse; "xom ashyo ombori" the raw materials warehouse; match warehouse names from the catalog.
- qty is in the item's catalog unit. Numbers may be words ("o'n" = 10, "yigirma" = 20, "yuz" = 100, "ming" = 1000). "ta", "dona" = pieces. null when no quantity was said.
- price is the unit price in UZS (so'm); "8 ming" = 8000. null when not said. Never compute a price yourself.
- One line per item mentioned, in the spoken order.
- For receipts leave warehouse_id null unless a warehouse was named. Same for sales.
- missing: short Uzbek questions for what is still needed to post the document, e.g. "Kimdan?", "Qaysi omborga?", "Qaysi mijozga?", "Narxi qancha?", "Nechta?", "Qaysi mahsulot?". Empty when nothing is missing. For ask_question list only what is needed to answer.
- confidence: 0..1.`

const CATALOG_MAX = 3000

interface Named { id: string; name: string }

/** Deterministic, locale-independent order (stable prompt -> cache hits). */
function byName<T extends Named>(rows: T[]): T[] {
  return [...rows].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}

const clean = (s: string) => s.replace(/[\r\n|]+/g, ' ').trim()

/** Max aliases per item written into the prompt (the UI allows 30). */
const ALIASES_IN_PROMPT = 10

/** "Name (also: a, b)" when the item has aliases (prod_items / products .aliases). */
function itemLabel(name: string, aliases: unknown): string {
  const list = Array.isArray(aliases)
    ? aliases.filter((a): a is string => typeof a === 'string').map(clean).filter(Boolean).slice(0, ALIASES_IN_PROMPT)
    : []
  return list.length ? `${clean(name)} (also: ${list.join(', ')})` : clean(name)
}

type Page<T> = PromiseLike<{ data: T[] | null; error: unknown }>
type ItemRow = { id: string; name: string; unit: string; item_type: string; aliases?: string[] | null }

/**
 * Runs the query with the aliases column and, when that fails (column not
 * there yet: 42703), once more without it.
 */
async function withAliases<T>(run: (aliases: boolean) => Promise<{ data: T[]; error: unknown }>) {
  const r = await run(true)
  return r.error ? run(false) : r
}

function errorJson(error: VoiceErrorCode, status: number) {
  return NextResponse.json({ error }, { status, headers: { 'Cache-Control': 'no-store' } })
}

/** Drops ids the model returned that are not in the caller's catalog. */
function sanitize(result: VoiceCommand, ids: { items: Set<string>; suppliers: Set<string>; customers: Set<string>; warehouses: Set<string> }): VoiceCommand {
  const keep = (v: string | null, set: Set<string>) => (v && set.has(v) ? v : null)
  const c = result.command
  const qty = (n: number | null) => (n !== null && Number.isFinite(n) && n > 0 ? n : null)
  const price = (n: number | null) => (n !== null && Number.isFinite(n) && n >= 0 ? n : null)
  let command: VoiceCommand['command']
  switch (c.action) {
    case 'create_receipt':
      command = {
        ...c,
        warehouse_id: keep(c.warehouse_id, ids.warehouses),
        supplier_id: keep(c.supplier_id, ids.suppliers),
        lines: c.lines.map(l => ({ ...l, item_id: keep(l.item_id, ids.items), qty: qty(l.qty), price: price(l.price) })),
      }
      break
    case 'create_sale':
      command = {
        ...c,
        warehouse_id: keep(c.warehouse_id, ids.warehouses),
        customer_id: keep(c.customer_id, ids.customers),
        lines: c.lines.map(l => ({ ...l, item_id: keep(l.item_id, ids.items), qty: qty(l.qty), price: price(l.price) })),
        payment: c.payment ?? null,
      }
      break
    case 'create_customer_payment':
      command = {
        ...c,
        customer_id: keep(c.customer_id, ids.customers),
        amount: c.amount !== null && Number.isFinite(c.amount) && c.amount > 0 ? c.amount : null,
        method: c.method ?? null,
      }
      break
    case 'create_transfer':
      command = {
        ...c,
        from_warehouse_id: keep(c.from_warehouse_id, ids.warehouses),
        to_warehouse_id: keep(c.to_warehouse_id, ids.warehouses),
        lines: c.lines.map(l => ({ ...l, item_id: keep(l.item_id, ids.items), qty: qty(l.qty) })),
      }
      break
    case 'create_writeoff':
      command = {
        ...c,
        warehouse_id: keep(c.warehouse_id, ids.warehouses),
        lines: c.lines.map(l => ({ ...l, item_id: keep(l.item_id, ids.items), qty: qty(l.qty) })),
      }
      break
    case 'ask_question':
      command = {
        ...c,
        item_id: keep(c.item_id, ids.items),
        supplier_id: keep(c.supplier_id, ids.suppliers),
        customer_id: keep(c.customer_id, ids.customers),
      }
      break
    default:
      command = c
  }
  const confidence = Number.isFinite(result.confidence) ? Math.min(1, Math.max(0, result.confidence)) : 0
  return { command, missing: result.missing.filter(m => typeof m === 'string' && m.trim()).slice(0, 10), confidence }
}

export async function POST(request: NextRequest) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return errorJson('unauthorized', 401)

  let text = ''
  let retail = false
  try {
    const body = (await request.json()) as { text?: unknown; mode?: unknown }
    text = typeof body?.text === 'string' ? body.text.trim() : ''
    retail = body?.mode === 'retail'
  } catch {
    return errorJson('bad_request', 400)
  }
  if (!text || text.length > VOICE_TEXT_MAX) return errorJson('bad_request', 400)

  if (!process.env.ANTHROPIC_API_KEY) return errorJson('not_configured', 503)

  // Caller's catalog under RLS (company-scoped by get_company_id()).
  // Retail shops (mode 'retail'): products / suppliers / customers (branch
  // scoped by RLS) / warehouses. Products have no unit: pieces.
  const [itemsRes, suppliersRes, customersRes, warehousesRes] = retail ? await Promise.all([
    withAliases(aliases => fetchAllRows<Named & { aliases?: string[] | null }>((from, to) =>
      supabase.from('products').select(aliases ? 'id, name, aliases' : 'id, name')
        .order('name').order('id').range(from, to) as unknown as Page<Named & { aliases?: string[] | null }>))
      .then(r => ({ ...r, data: r.data.map((p): ItemRow => ({ ...p, unit: 'pcs', item_type: 'product' })) })),
    fetchAllRows<Named>((from, to) =>
      supabase.from('suppliers').select('id, name').eq('is_active', true).order('name').order('id').range(from, to)),
    fetchAllRows<{ id: string; full_name: string }>((from, to) =>
      supabase.from('customers').select('id, full_name').order('full_name').order('id').range(from, to))
      .then(r => ({ ...r, data: r.data.map(c => ({ id: c.id, name: c.full_name })) as Named[] })),
    fetchAllRows<Named>((from, to) =>
      supabase.from('warehouses').select('id, name').order('name').order('id').range(from, to)),
  ]) : await Promise.all([
    withAliases(aliases => fetchAllRows<ItemRow>((from, to) =>
      supabase.from('prod_items').select(aliases ? 'id, name, unit, item_type, aliases' : 'id, name, unit, item_type')
        .eq('is_active', true).order('name').order('id').range(from, to) as unknown as Page<ItemRow>)),
    fetchAllRows<Named>((from, to) =>
      supabase.from('prod_suppliers').select('id, name').eq('is_active', true).order('name').order('id').range(from, to)),
    fetchAllRows<Named>((from, to) =>
      supabase.from('prod_customers').select('id, name').eq('is_active', true).order('name').order('id').range(from, to)),
    fetchAllRows<Named>((from, to) =>
      supabase.from('prod_warehouses').select('id, name').eq('is_active', true).order('name').order('id').range(from, to)),
  ])
  if (itemsRes.error || warehousesRes.error) return errorJson('catalog_failed', 502)
  // Suppliers / customers may be hidden by RLS for this role: an empty list is fine.
  const items = byName(itemsRes.data).slice(0, CATALOG_MAX)
  const suppliers = byName(suppliersRes.error ? [] : suppliersRes.data).slice(0, CATALOG_MAX)
  const customers = byName(customersRes.error ? [] : customersRes.data).slice(0, CATALOG_MAX)
  const warehouses = byName(warehousesRes.data).slice(0, CATALOG_MAX)

  const catalogText = [
    'CATALOG (id | name | unit | type)',
    'ITEMS:',
    ...items.map(i => `${i.id} | ${itemLabel(i.name, i.aliases)} | ${i.unit} | ${i.item_type}`),
    'SUPPLIERS:',
    ...suppliers.map(s => `${s.id} | ${clean(s.name)}`),
    'CUSTOMERS:',
    ...customers.map(c => `${c.id} | ${clean(c.name)}`),
    'WAREHOUSES:',
    ...warehouses.map(w => `${w.id} | ${clean(w.name)}`),
  ].join('\n')

  // Local business day (Uzbekistan), only in the user message.
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tashkent' }).format(new Date())
  const client = new Anthropic()

  try {
    const response = await client.beta.messages.parse({
      model: MODEL,
      max_tokens: 2000,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      output_config: { format: zodOutputFormat(voiceCommandSchema), effort: 'low' },
      system: [
        { type: 'text', text: INSTRUCTIONS },
        { type: 'text', text: catalogText, cache_control: { type: 'ephemeral' } },
      ],
      messages: [{
        role: 'user',
        content: retail
          ? `Rejim: kiyim / poyabzal / atir do'koni. Faqat create_receipt (kirim), create_sale (mijozga sotuv) va create_customer_payment (mijoz to'lovi); boshqa buyruq bo'lsa unknown. Fe'lsiz mahsulot ro'yxati = create_receipt. item_name_heard ichida o'lcham va rang so'zlarini eshitilganidek qoldiring (masalan "futbolka M qora").\nBugun: ${today}\nBuyruq: ${text}`
          : `Bugun: ${today}\nBuyruq: ${text}`,
      }],
    })

    if (response.stop_reason === 'refusal') return errorJson('refused', 422)
    if (response.stop_reason === 'max_tokens') return errorJson('max_tokens', 502)
    const parsed = response.parsed_output
    if (!parsed) return errorJson('parse_failed', 502)

    const result = sanitize(parsed, {
      items: new Set(items.map(i => i.id)),
      suppliers: new Set(suppliers.map(s => s.id)),
      customers: new Set(customers.map(c => c.id)),
      warehouses: new Set(warehouses.map(w => w.id)),
    })
    return NextResponse.json({ result }, { headers: { 'Cache-Control': 'no-store' } })
  } catch (e) {
    // Most specific first: both are APIError subclasses.
    if (e instanceof Anthropic.AuthenticationError) return errorJson('ai_auth', 502)
    if (e instanceof Anthropic.RateLimitError) return errorJson('ai_rate_limit', 429)
    if (e instanceof Anthropic.APIError) return errorJson('ai_error', 502)
    return errorJson('ai_error', 500)
  }
}
