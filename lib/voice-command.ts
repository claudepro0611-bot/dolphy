// Voice command assistant (production module): the structured output schema
// Claude fills from a spoken / typed Uzbek command (app/api/voice-command),
// plus the shared request / response types. Client code imports types only.
// Every nullable id must be one of the catalog ids sent in the prompt; the
// route nulls out anything else, so the UI never sees an invented id.

import * as z from 'zod/v4'

const id = () => z.string().nullable()

const lineSchema = z.object({
  item_id: id().describe('Catalog item id, null when not sure'),
  item_name_heard: z.string().describe('Item name as heard'),
  qty: z.number().nullable().describe("Quantity in the item's unit; null when not said"),
  price: z.number().nullable().describe('Unit price in UZS; null when not said'),
})

const qtyLineSchema = z.object({
  item_id: id().describe('Catalog item id, null when not sure'),
  item_name_heard: z.string().describe('Item name as heard'),
  qty: z.number().nullable().describe("Quantity in the item's unit; null when not said"),
})

export const VOICE_WRITEOFF_REASONS = ['spoiled', 'expired', 'damaged', 'other'] as const
export const VOICE_QUESTIONS = ['stock', 'sales_today', 'supplier_debt', 'customer_debt'] as const
/** Customer payment method (naqd / karta / o'tkazma). */
export const VOICE_PAY_METHODS = ['cash', 'card', 'transfer'] as const
/** How a retail sale is paid; 'debt' = nasiya. */
export const VOICE_SALE_PAYMENTS = ['cash', 'card', 'transfer', 'debt'] as const

export const voiceCommandSchema = z.object({
  command: z.discriminatedUnion('action', [
    z.object({
      action: z.literal('create_receipt'),
      warehouse_id: id(),
      supplier_id: id(),
      supplier_name_heard: z.string().nullable(),
      lines: z.array(lineSchema),
    }),
    z.object({
      action: z.literal('create_sale'),
      customer_id: id(),
      customer_name_heard: z.string().nullable(),
      warehouse_id: id(),
      lines: z.array(lineSchema),
      payment: z.enum(VOICE_SALE_PAYMENTS).nullable().describe("How it is paid: debt = nasiya / qarzga; null when not said"),
    }),
    z.object({
      action: z.literal('create_customer_payment'),
      customer_id: id(),
      customer_name_heard: z.string().nullable(),
      amount: z.number().nullable().describe('Paid amount in UZS; null when not said'),
      method: z.enum(VOICE_PAY_METHODS).nullable().describe("naqd = cash, karta / plastik = card, o'tkazma / perechisleniye = transfer; null when not said"),
    }),
    z.object({
      action: z.literal('create_transfer'),
      from_warehouse_id: id(),
      to_warehouse_id: id(),
      lines: z.array(qtyLineSchema),
    }),
    z.object({
      action: z.literal('create_writeoff'),
      warehouse_id: id(),
      reason: z.enum(VOICE_WRITEOFF_REASONS),
      lines: z.array(qtyLineSchema),
    }),
    z.object({
      action: z.literal('ask_question'),
      question: z.enum(VOICE_QUESTIONS),
      item_id: id(),
      supplier_id: id(),
      customer_id: id(),
    }),
    z.object({
      action: z.literal('unknown'),
      message: z.string().describe('Short Uzbek explanation of what was not understood'),
    }),
  ]),
  missing: z.array(z.string()).describe('Fields still needed, short Uzbek phrases (e.g. "Kimdan?")'),
  confidence: z.number().describe('0..1, how sure the interpretation is'),
})

export type VoiceCommand = z.infer<typeof voiceCommandSchema>
export type VoiceAction = VoiceCommand['command']

/** Error codes of POST /api/voice-command (mapped to voice.errors.* in the UI). */
export type VoiceErrorCode =
  | 'unauthorized' | 'bad_request' | 'not_configured' | 'refused' | 'max_tokens'
  | 'parse_failed' | 'ai_auth' | 'ai_rate_limit' | 'ai_error' | 'catalog_failed'

export type VoiceResponse = { result: VoiceCommand } | { error: VoiceErrorCode }

export const VOICE_TEXT_MAX = 1000
