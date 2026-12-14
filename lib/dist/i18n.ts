'use client'

// Distributsiya module strings. Every page / component keeps its own small
// dictionary next to it (no edits to the huge lib/i18n/translations.ts):
//
//   const D = { uz: { title: 'Mahsulotlar' }, ru: { title: 'Товары' }, en: { title: 'Products' } } as const
//   const d = useDict(D)      // d.title
//
// The language comes from the app's LanguageProvider (uz default).

import { useCallback, useMemo } from 'react'
import { useLanguage } from '@/lib/i18n/LanguageContext'

export type Dict<T extends Record<string, string>> = { uz: T; ru: { [K in keyof T]: string }; en: { [K in keyof T]: string } }

export function useDict<T extends Record<string, string>>(dict: Dict<T>): T {
  const { language } = useLanguage()
  return useMemo(() => ({ ...dict.uz, ...(dict[language] ?? {}) }) as T, [dict, language])
}

const ERR = {
  uz: {
    insufficient_stock: "Omborda yetarli qoldiq yo'q",
    credit_limit: 'Mijozning kredit limiti oshib ketadi',
    ship_date_required: "Avval jo'natish sanasini belgilang",
    ship_date_before_order: "Jo'natish sanasi buyurtma sanasidan oldin bo'lishi mumkin emas",
    order_paid: "Buyurtmaga to'lov biriktirilgan — avval to'lovni bekor qiling",
    sale_has_returns: 'Bu buyurtma asosida qaytarish bor',
    return_over_sold: "Qaytarish sotilgan miqdordan ko'p",
    wrong_status: "Bu holatda bu amal mumkin emas",
    order_locked: "Buyurtmani o'zgartirib bo'lmaydi (faqat «Yangi» holatda)",
    duplicate_name: 'Bunday nom allaqachon bor',
    forbidden: "Bu amal uchun ruxsat yo'q",
    no_price: "Mahsulotning narxi kiritilmagan",
    client_inactive: 'Mijoz nofaol',
    not_found: 'Topilmadi',
    invalid_input: "Ma'lumot noto'g'ri",
    generic: "Xatolik yuz berdi",
  },
  ru: {
    insufficient_stock: 'Недостаточно остатка на складе',
    credit_limit: 'Превышен кредитный лимит клиента',
    ship_date_required: 'Сначала укажите дату отгрузки',
    ship_date_before_order: 'Дата отгрузки не может быть раньше даты заказа',
    order_paid: 'К заказу привязана оплата — сначала отмените её',
    sale_has_returns: 'По этому заказу есть возврат',
    return_over_sold: 'Возврат больше проданного',
    wrong_status: 'В этом статусе действие недоступно',
    order_locked: 'Заказ нельзя изменить (только в статусе «Новый»)',
    duplicate_name: 'Такое название уже есть',
    forbidden: 'Нет прав на это действие',
    no_price: 'Не указана цена товара',
    client_inactive: 'Клиент неактивен',
    not_found: 'Не найдено',
    invalid_input: 'Неверные данные',
    generic: 'Произошла ошибка',
  },
  en: {
    insufficient_stock: 'Not enough stock in the warehouse',
    credit_limit: "The client's credit limit would be exceeded",
    ship_date_required: 'Set the ship date first',
    ship_date_before_order: 'The ship date cannot be before the order date',
    order_paid: 'A payment is linked to the order — cancel it first',
    sale_has_returns: 'There is a return based on this order',
    return_over_sold: 'Return exceeds the sold quantity',
    wrong_status: 'Not allowed in this status',
    order_locked: 'The order cannot be changed (only while "New")',
    duplicate_name: 'This name already exists',
    forbidden: 'You have no permission for this',
    no_price: 'The product has no price',
    client_inactive: 'The client is inactive',
    not_found: 'Not found',
    invalid_input: 'Invalid data',
    generic: 'Something went wrong',
  },
} as const

type ErrCode = keyof typeof ERR.uz

/** RPC error (message + optional DETAIL) -> a readable sentence. Stock shortages list the products. */
export function distErrorText(err: { message?: string; details?: string | null } | string | null | undefined, language: string): string {
  const L = (ERR as Record<string, Record<ErrCode, string>>)[language] ?? ERR.uz
  const message = typeof err === 'string' ? err : err?.message ?? ''
  const details = typeof err === 'string' ? '' : err?.details ?? ''
  const code = (Object.keys(L) as ErrCode[]).find(k => k !== 'generic' && message.includes(k)) ?? 'generic'
  let text = L[code]
  if (code === 'insufficient_stock' && details) {
    try {
      const parsed = JSON.parse(details) as { name: string; available: number; need: number } | { name: string; available: number; need: number }[]
      const list = Array.isArray(parsed) ? parsed : [parsed]
      text += ': ' + list.map(x => `${x.name} (${Number(x.available)} / ${Number(x.need)})`).join(', ')
    } catch { /* plain */ }
  } else if ((code === 'no_price' || code === 'return_over_sold') && details) {
    text += ': ' + details
  } else if (code === 'generic' && message) {
    text += ': ' + message
  }
  return text
}

/**
 * Hook form: const err = useDistError(); toast.error(err(error)).
 * Stable between renders (pages put it in effect / callback deps; a new
 * function each render made those effects reload forever).
 */
export function useDistError() {
  const { language } = useLanguage()
  return useCallback(
    (e: { message?: string; details?: string | null } | string | null | undefined) => distErrorText(e, language),
    [language],
  )
}
