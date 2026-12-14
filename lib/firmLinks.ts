'use client'

// Firm links (migrations 20261206000002/3): a firm's sale (production or retail)
// arrives in a linked firm (retail kirim or raw-material receipt) as an incoming order; the buyer corrects and accepts it,
// the seller settles the difference (sale return + write-off).

import { createClient } from '@/lib/supabase/client'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { untypedRpc } from '@/lib/approvals'

type Supabase = ReturnType<typeof createClient>

export type FirmKind = 'prod' | 'retail'
export type FirmLinkStatus = 'pending' | 'active' | 'rejected' | 'revoked'
export type FirmDocStatus = 'sent' | 'accepted' | 'diff' | 'disputed' | 'settled' | 'cancelled'

export interface FirmLink {
  id: string
  sellerCompanyId: string
  buyerCompanyId: string
  sellerKind: FirmKind
  buyerKind: FirmKind | null
  /** prod_customers.id (sellerKind 'prod') or customers.id (sellerKind 'retail') */
  sellerCustomerId: string
  buyerSupplierId: string | null
  sellerName: string
  buyerName: string
  status: FirmLinkStatus
  createdAt: string
}

export interface FirmDocLine {
  id: string
  sortOrder: number
  sellerItemId: string
  itemName: string
  unit: string
  sentQty: number
  price: number
  acceptedQty: number | null
  buyerProductId: string | null
  buyerItemId: string | null
  reason: string | null
}

export interface FirmDoc {
  id: string
  linkId: string
  sellerCompanyId: string
  buyerCompanyId: string
  sellerKind: FirmKind
  buyerKind: FirmKind
  saleId: string
  saleNumber: number
  docDate: string
  total: number
  status: FirmDocStatus
  buyerNote: string | null
  sellerNote: string | null
  acceptedAt: string | null
  acceptedByName: string | null
  settledAt: string | null
  settleMode: 'writeoff' | 'restock' | null
  sellerName: string
  buyerName: string
  lines: FirmDocLine[]
}

// The four tables are not in database.types.ts: query them untyped.
interface Loose extends PromiseLike<{ data: unknown[] | null; error: { message: string } | null }> {
  select(cols: string): Loose
  eq(col: string, value: string): Loose
  in(col: string, values: string[]): Loose
  order(col: string, opts?: { ascending: boolean }): Loose
  limit(n: number): Loose
}
const from = (sb: Supabase, table: string) => (sb.from as unknown as (t: string) => Loose)(table)

interface LinkRow {
  id: string; seller_company_id: string; buyer_company_id: string; seller_customer_id: string | null; buyer_supplier_id: string | null
  seller_kind: FirmKind; buyer_kind: FirmKind | null; seller_retail_customer_id: string | null
  seller_name: string; buyer_name: string; status: FirmLinkStatus; created_at: string
}
const mapLink = (r: LinkRow): FirmLink => ({
  id: r.id, sellerCompanyId: r.seller_company_id, buyerCompanyId: r.buyer_company_id, sellerKind: r.seller_kind, buyerKind: r.buyer_kind,
  sellerCustomerId: (r.seller_kind === 'retail' ? r.seller_retail_customer_id : r.seller_customer_id) ?? '',
  buyerSupplierId: r.buyer_supplier_id, sellerName: r.seller_name, buyerName: r.buyer_name, status: r.status, createdAt: r.created_at,
})

/** Links of the current firm (either side), newest first; [] when the migration is not applied. */
export async function fetchFirmLinks(sb: Supabase): Promise<FirmLink[]> {
  const { data, error } = await from(sb, 'firm_links')
    .select('id, seller_company_id, buyer_company_id, seller_kind, buyer_kind, seller_customer_id, seller_retail_customer_id, buyer_supplier_id, seller_name, buyer_name, status, created_at')
    .order('created_at', { ascending: false })
  if (error || !data) return []
  return (data as LinkRow[]).map(mapLink)
}

interface DocRow {
  id: string; link_id: string; seller_company_id: string; buyer_company_id: string; seller_kind: FirmKind; buyer_kind: FirmKind; sale_id: string; sale_number: number; doc_date: string; total: number; status: FirmDocStatus
  buyer_note: string | null; seller_note: string | null; accepted_at: string | null; accepted_by_name: string | null
  settled_at: string | null; settle_mode: 'writeoff' | 'restock' | null
  firm_links: { seller_name: string; buyer_name: string } | null
  firm_link_doc_lines: {
    id: string; sort_order: number; seller_item_id: string; item_name: string; unit: string; sent_qty: number; price: number
    accepted_qty: number | null; buyer_product_id: string | null; buyer_item_id: string | null; reason: string | null
  }[]
}

/** Linked documents of the current firm (either side), newest first. */
export async function fetchFirmDocs(sb: Supabase, statuses?: FirmDocStatus[]): Promise<FirmDoc[]> {
  let query = from(sb, 'firm_link_docs')
    .select('id, link_id, seller_company_id, buyer_company_id, seller_kind, buyer_kind, sale_id, sale_number, doc_date, total, status, buyer_note, seller_note, accepted_at, accepted_by_name, settled_at, settle_mode, firm_links(seller_name, buyer_name), firm_link_doc_lines(id, sort_order, seller_item_id, item_name, unit, sent_qty, price, accepted_qty, buyer_product_id, buyer_item_id, reason)')
  if (statuses?.length) query = query.in('status', statuses)
  const { data, error } = await query.order('doc_date', { ascending: false }).limit(500)
  if (error || !data) return []
  return (data as DocRow[]).map(r => ({
    id: r.id, linkId: r.link_id, sellerCompanyId: r.seller_company_id, buyerCompanyId: r.buyer_company_id, sellerKind: r.seller_kind, buyerKind: r.buyer_kind, saleId: r.sale_id, saleNumber: r.sale_number, docDate: r.doc_date, total: Number(r.total),
    status: r.status, buyerNote: r.buyer_note, sellerNote: r.seller_note, acceptedAt: r.accepted_at, acceptedByName: r.accepted_by_name,
    settledAt: r.settled_at, settleMode: r.settle_mode,
    sellerName: r.firm_links?.seller_name ?? '', buyerName: r.firm_links?.buyer_name ?? '',
    lines: [...(r.firm_link_doc_lines ?? [])].sort((a, b) => a.sort_order - b.sort_order).map(l => ({
      id: l.id, sortOrder: l.sort_order, sellerItemId: l.seller_item_id, itemName: l.item_name, unit: l.unit,
      sentQty: Number(l.sent_qty), price: Number(l.price), acceptedQty: l.accepted_qty == null ? null : Number(l.accepted_qty),
      buyerProductId: l.buyer_product_id, buyerItemId: l.buyer_item_id, reason: l.reason,
    })),
  }))
}

export const firmRpc = (fn: string, args: Record<string, unknown>) => untypedRpc(createClient(), fn, args)

/** Lines' difference: sent − accepted (only after acceptance). */
export const docDiff = (d: FirmDoc) => d.lines.reduce((s, l) => s + (l.acceptedQty == null ? 0 : l.sentQty - l.acceptedQty), 0)

const TEXT = {
  uz: {
    linkTitle: 'Dolphy hamkor firma', linkHint: "Mijoz ham Dolphy'da ishlasa, ulang: har bir sotuvingiz unda kelayotgan buyurtma bo'lib tushadi.",
    firmCode: 'Mijoz firmasining kodi', invite: 'Taklif yuborish', pending: 'Taklif yuborildi, javob kutilmoqda', active: 'Ulangan',
    rejected: 'Rad etildi', revoked: 'Uzilgan', revoke: 'Uzish', revokeConfirm: "Bog'lanish uzilsinmi? Yangi sotuvlar endi yuborilmaydi.",
    invites: "Hamkorlik takliflari", inviteFrom: (n: string) => `${n} sizni Dolphy orqali ulanishga taklif qildi. Uning sotuvlari sizda kelayotgan buyurtma bo'lib tushadi.`,
    accept: 'Qabul qilish', reject: 'Rad etish', linkedSupplier: 'Yetkazib beruvchi kartasi', autoSupplier: 'Avtomatik (firma nomi bilan)',
    incoming: 'Kelayotgan buyurtmalar', partnerDocs: 'Hamkor hujjatlari', sale: 'Sotuv', date: 'Sana', firm: 'Firma', total: 'Summa', status: 'Holati',
    product: 'Mahsulot', yourProduct: 'Sizdagi mahsulot', sent: 'Yuborildi', received: 'Qabul qilindi', diff: 'Farq', price: 'Narx', reason: 'Sababi',
    warehouse: 'Ombor', note: 'Izoh', acceptBtn: 'Qabul qilish', rejectAll: 'Butunlay rad etish', rejectConfirm: "Buyurtma butunlay rad etilsinmi? Hech narsa omborga kirmaydi.",
    pickProduct: 'Mahsulotni tanlang', allReceived: 'Hammasi keldi', accepted: 'Qabul qilindi', empty: "Hujjat yo'q",
    writeoff: 'Spisaniya qilish', restock: 'Faqat omborga qaytarish', dispute: "E'tiroz", disputeNote: "E'tiroz sababi", settle: 'Farqni hal qilish',
    writeoffHint: "Farq sotuvdan qaytariladi (mijoz qarzi kamayadi) va shu miqdor spisaniya qilinadi.",
    restockHint: "Farq sotuvdan qaytariladi va omborga kiradi (tovar sizga qaytib kelgan bo'lsa).",
    disputeHint: "Hujjat ochiq qoladi, farqni keyin hal qilasiz.",
    st: { sent: 'Kutilmoqda', accepted: 'Qabul qilindi', diff: 'Farq bor', disputed: "E'tiroz", settled: 'Yopildi', cancelled: 'Bekor qilindi' } as Record<FirmDocStatus, string>,
    filterOpen: 'Ochiq', filterAll: 'Hammasi', saved: 'Saqlandi', needs: (n: number) => `${n} ta farq`,
    errors: {
      firm_not_found: 'Bu kodli firma topilmadi', link_exists: 'Bu mijoz allaqachon ulangan yoki taklif yuborilgan',
      supplier_missing: "Hamkor yetkazib beruvchi kartasi o'chirilgan", product_required: 'Har bir qabul qilingan qatorga mahsulot tanlang',
      product_has_sizes: "O'lchamli mahsulotni tanlab bo'lmaydi", unit_mismatch: "Sotuv birligi mahsulot birligidan farq qiladi — spisaniyani qo'lda qiling",
      forbidden: "Ruxsat yo'q (faqat egasi yoki admin)", linked_doc_accepted: 'Hamkor bu sotuvni qabul qilgan — bekor qilib bo\'lmaydi', self: "O'z firmangizni ulab bo'lmaydi",
    } as Record<string, string>,
  },
  ru: {
    linkTitle: 'Фирма-партнёр Dolphy', linkHint: 'Если клиент тоже работает в Dolphy, подключите его: каждая ваша продажа появится у него как входящий заказ.',
    firmCode: 'Код фирмы клиента', invite: 'Отправить приглашение', pending: 'Приглашение отправлено, ждём ответа', active: 'Подключено',
    rejected: 'Отклонено', revoked: 'Отключено', revoke: 'Отключить', revokeConfirm: 'Отключить связь? Новые продажи больше не будут отправляться.',
    invites: 'Приглашения партнёров', inviteFrom: (n: string) => `${n} приглашает подключиться через Dolphy. Его продажи будут приходить к вам как входящие заказы.`,
    accept: 'Принять', reject: 'Отклонить', linkedSupplier: 'Карточка поставщика', autoSupplier: 'Автоматически (по названию фирмы)',
    incoming: 'Входящие заказы', partnerDocs: 'Документы партнёров', sale: 'Продажа', date: 'Дата', firm: 'Фирма', total: 'Сумма', status: 'Статус',
    product: 'Товар', yourProduct: 'Ваш товар', sent: 'Отправлено', received: 'Принято', diff: 'Разница', price: 'Цена', reason: 'Причина',
    warehouse: 'Склад', note: 'Комментарий', acceptBtn: 'Принять', rejectAll: 'Отклонить полностью', rejectConfirm: 'Отклонить заказ полностью? На склад ничего не поступит.',
    pickProduct: 'Выберите товар', allReceived: 'Всё пришло', accepted: 'Принято', empty: 'Документов нет',
    writeoff: 'Списать', restock: 'Только вернуть на склад', dispute: 'Спор', disputeNote: 'Причина спора', settle: 'Решить разницу',
    writeoffHint: 'Разница возвращается из продажи (долг клиента уменьшается) и списывается.',
    restockHint: 'Разница возвращается из продажи на склад (если товар вернулся к вам).',
    disputeHint: 'Документ останется открытым, решите позже.',
    st: { sent: 'Ожидает', accepted: 'Принято', diff: 'Есть разница', disputed: 'Спор', settled: 'Закрыто', cancelled: 'Отменено' } as Record<FirmDocStatus, string>,
    filterOpen: 'Открытые', filterAll: 'Все', saved: 'Сохранено', needs: (n: number) => `Разниц: ${n}`,
    errors: {
      firm_not_found: 'Фирма с таким кодом не найдена', link_exists: 'Клиент уже подключён или приглашение отправлено',
      supplier_missing: 'Карточка поставщика-партнёра удалена', product_required: 'Выберите товар для каждой принятой строки',
      product_has_sizes: 'Нельзя выбрать товар с размерами', unit_mismatch: 'Единица продажи отличается от единицы товара — спишите вручную',
      forbidden: 'Нет доступа (только владелец или админ)', linked_doc_accepted: 'Партнёр уже принял эту продажу — отменить нельзя', self: 'Нельзя подключить свою фирму',
    } as Record<string, string>,
  },
  en: {
    linkTitle: 'Dolphy partner firm', linkHint: 'If the customer also uses Dolphy, link it: each of your sales arrives there as an incoming order.',
    firmCode: "Customer's firm code", invite: 'Send invite', pending: 'Invite sent, waiting for reply', active: 'Linked',
    rejected: 'Rejected', revoked: 'Unlinked', revoke: 'Unlink', revokeConfirm: 'Unlink? New sales will no longer be sent.',
    invites: 'Partner invites', inviteFrom: (n: string) => `${n} invites you to link via Dolphy. Their sales will arrive here as incoming orders.`,
    accept: 'Accept', reject: 'Reject', linkedSupplier: 'Supplier card', autoSupplier: 'Automatic (firm name)',
    incoming: 'Incoming orders', partnerDocs: 'Partner documents', sale: 'Sale', date: 'Date', firm: 'Firm', total: 'Amount', status: 'Status',
    product: 'Product', yourProduct: 'Your product', sent: 'Sent', received: 'Received', diff: 'Difference', price: 'Price', reason: 'Reason',
    warehouse: 'Warehouse', note: 'Note', acceptBtn: 'Accept', rejectAll: 'Reject all', rejectConfirm: 'Reject the whole order? Nothing will be received.',
    pickProduct: 'Pick a product', allReceived: 'All received', accepted: 'Accepted', empty: 'No documents',
    writeoff: 'Write off', restock: 'Return to stock only', dispute: 'Dispute', disputeNote: 'Dispute reason', settle: 'Settle difference',
    writeoffHint: 'The difference is returned from the sale (customer debt goes down) and written off.',
    restockHint: 'The difference is returned from the sale back to stock (if the goods came back).',
    disputeHint: 'The document stays open; settle it later.',
    st: { sent: 'Waiting', accepted: 'Accepted', diff: 'Difference', disputed: 'Disputed', settled: 'Closed', cancelled: 'Cancelled' } as Record<FirmDocStatus, string>,
    filterOpen: 'Open', filterAll: 'All', saved: 'Saved', needs: (n: number) => `${n} differences`,
    errors: {
      firm_not_found: 'No firm with this code', link_exists: 'This customer is already linked or invited',
      supplier_missing: 'The partner supplier card was deleted', product_required: 'Pick a product for every received line',
      product_has_sizes: 'A product with sizes cannot be used', unit_mismatch: 'Sale unit differs from the item unit — write off manually',
      forbidden: 'Not allowed (owner or admin only)', linked_doc_accepted: 'The partner already accepted this sale — it cannot be cancelled', self: 'You cannot link your own firm',
    } as Record<string, string>,
  },
} as const

export function useFirmLinkText() {
  const { language } = useLanguage()
  return TEXT[language as keyof typeof TEXT] ?? TEXT.uz
}

/** Maps an RPC error to a readable message (falls back to the raw text). */
export function firmLinkError(tx: ReturnType<typeof useFirmLinkText>, message: string, details?: string | null): string {
  for (const [key, text] of Object.entries(tx.errors)) {
    if (message.includes(key) || details?.includes(key)) return text
  }
  return message
}

export const docStatusCls: Record<FirmDocStatus, string> = {
  sent: 'bg-amber-100 text-amber-700 dark:bg-amber-950/50 dark:text-amber-400',
  accepted: 'bg-green-100 text-green-700 dark:bg-green-950/50 dark:text-green-400',
  diff: 'bg-red-100 text-red-700 dark:bg-red-950/50 dark:text-red-400',
  disputed: 'bg-red-100 text-red-700 dark:bg-red-950/50 dark:text-red-400',
  settled: 'bg-gray-100 text-gray-600 dark:bg-gray-800 dark:text-gray-400',
  cancelled: 'bg-gray-100 text-gray-500 dark:bg-gray-800 dark:text-gray-500',
}
