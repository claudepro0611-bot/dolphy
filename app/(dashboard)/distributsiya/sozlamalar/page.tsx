'use client'

// Distributsiya -> Sozlamalar: reference lists (dist_save_reference) and a short
// description of how the standalone section works.

import { useCallback, useEffect, useMemo, useState } from 'react'
import { Info, Pencil, Plus, Settings } from 'lucide-react'
import { toast } from '@/lib/toast'
import { cn } from '@/lib/utils'
import { createClient } from '@/lib/supabase/client'
import { useDict, useDistError } from '@/lib/dist/i18n'
import { db, fetchRefs, type DistRef } from '@/lib/distribution'
import { useFin } from '@/components/distribution/finance/common'
import { Empty, Field, Modal, Page, PageHeader, Pill, Tabs, btnOutline, btnPrimary, cardCls, inputCls, tdCls, thCls, useDistRole } from '@/components/distribution/kit'

type Kind = 'territory' | 'client_category' | 'reject_reason' | 'extra_status' | 'order_note' | 'product_group'
const TABLE: Record<Kind, Parameters<typeof fetchRefs>[1]> = {
  territory: 'dist_territories', client_category: 'dist_client_categories', reject_reason: 'dist_reject_reasons',
  extra_status: 'dist_extra_statuses', order_note: 'dist_order_notes', product_group: 'dist_product_groups',
}
const KINDS: Kind[] = ['territory', 'client_category', 'reject_reason', 'extra_status', 'order_note', 'product_group']

const D = {
  uz: {
    title: 'Sozlamalar', subtitle: "Distributsiya ma'lumotnomalari", territory: 'Hududlar', client_category: 'Mijoz kategoriyalari', reject_reason: 'Rad etish sabablari',
    extra_status: "Qo'shimcha holatlar", order_note: 'Buyurtma izohlari', product_group: 'Mahsulot guruhlari',
    name: 'Nomi', status: 'Holat', active: 'Faol', inactive: 'Nofaol', add: "Qo'shish", rename: 'Tahrirlash', activate: 'Faollashtirish', deactivate: "O'chirish",
    newPh: 'Yangi nom', empty: "Ro'yxat bo'sh", saved: 'Saqlandi', needName: 'Nomini kiriting', adminOnly: "O'zgartirish faqat administrator uchun",
    howTitle: 'Bo\'lim qanday ishlaydi',
    how1: "Distributsiya — alohida tizim: o'z mahsulotlari, narx turlari, omborlari, qoldig'i, mijozlari, kassasi va qarzlari bor; chakana do'kon ma'lumotlari ishlatilmaydi.",
    how2: "Buyurtma «Yangi» holatida faqat qoldiqni band qiladi. «Jo'natildi» holatiga o'tganda tovar ombordan chiqadi (o'rtacha tannarx bilan) va summa mijoz qarziga yoziladi.",
    how3: "«Yetkazildi» faqat holatni belgilaydi. «Qaytarish» yoki «Yangi»ga qaytarish ombor va qarz yozuvlarini teskari qiladi. Javondan qaytarish (shelf return) tovarni omborga kirim qiladi va qarzni kamaytiradi.",
    how4: "To'lovlar: administrator kassani tanlab kiritsa darhol tasdiqlanadi; agent / ekspeditor kiritgan to'lov «Kutilmoqda» bo'ladi va tasdiqlangach qarzdan ayriladi va kassaga tushadi.",
    how5: "Qarzlar FIFO tartibida yopiladi: to'lov va qaytarishlar eng eski qarzni birinchi yopadi. Mijozning to'lov muddati (kun) oshsa qarz muddati o'tgan hisoblanadi.",
    how6: "Ombor qoldig'i faqat hujjatlar orqali o'zgaradi: kirim, yetkazuvchiga qaytarish, ko'chirish, hisobdan chiqarish, inventarizatsiya, boshlang'ich qoldiq.",
  },
  ru: {
    title: 'Настройки', subtitle: 'Справочники дистрибуции', territory: 'Территории', client_category: 'Категории клиентов', reject_reason: 'Причины отказа',
    extra_status: 'Доп. статусы', order_note: 'Комментарии к заказу', product_group: 'Группы товаров',
    name: 'Название', status: 'Статус', active: 'Активен', inactive: 'Неактивен', add: 'Добавить', rename: 'Изменить', activate: 'Активировать', deactivate: 'Отключить',
    newPh: 'Новое название', empty: 'Список пуст', saved: 'Сохранено', needName: 'Введите название', adminOnly: 'Изменять может только администратор',
    howTitle: 'Как работает раздел',
    how1: 'Дистрибуция — отдельная система: свои товары, типы цен, склады, остатки, клиенты, касса и долги; данные розничного магазина не используются.',
    how2: 'Заказ в статусе «Новый» только резервирует остаток. При переходе в «Отгружен» товар списывается со склада (по средней себестоимости), а сумма ложится в долг клиента.',
    how3: '«Доставлен» только отмечает статус. «Возврат» или возврат в «Новый» сторнирует движения склада и долга. Возврат с полки приходует товар на склад и уменьшает долг.',
    how4: 'Оплаты: администратор с выбранной кассой проводит оплату сразу; оплата агента / экспедитора «Ожидает» и после подтверждения уменьшает долг и приходуется в кассу.',
    how5: 'Долги закрываются по FIFO: оплаты и возвраты гасят самые старые долги. Если превышен срок оплаты клиента (дни), долг считается просроченным.',
    how6: 'Остатки склада меняются только документами: приход, возврат поставщику, перемещение, списание, инвентаризация, начальные остатки.',
  },
  en: {
    title: 'Settings', subtitle: 'Distribution reference lists', territory: 'Territories', client_category: 'Client categories', reject_reason: 'Reject reasons',
    extra_status: 'Extra statuses', order_note: 'Order notes', product_group: 'Product groups',
    name: 'Name', status: 'Status', active: 'Active', inactive: 'Inactive', add: 'Add', rename: 'Edit', activate: 'Activate', deactivate: 'Deactivate',
    newPh: 'New name', empty: 'The list is empty', saved: 'Saved', needName: 'Enter a name', adminOnly: 'Only an admin can change these',
    howTitle: 'How the section works',
    how1: 'Distribution is a standalone system: its own products, price types, warehouses, stock, clients, cash and debts; retail store data is not used.',
    how2: 'A "New" order only reserves stock. On "Shipped" the goods leave the warehouse (at average cost) and the amount is added to the client\'s debt.',
    how3: '"Delivered" only marks the status. "Returned" or back to "New" reverses the stock and debt entries. A shelf return brings goods into stock and reduces the debt.',
    how4: 'Payments: an admin with a cashbox posts at once; a payment entered by an agent / expeditor is "Pending" and reduces the debt and enters the cashbox once approved.',
    how5: 'Debts are closed FIFO: payments and returns close the oldest debts first. A debt older than the client\'s payment terms (days) is overdue.',
    how6: 'Stock changes only through documents: receipt, supplier return, transfer, write-off, count, opening stock.',
  },
} as const

export default function SettingsPage() {
  const d = useDict(D)
  const f = useFin()
  const err = useDistError()
  const { isAdmin } = useDistRole()
  const [kind, setKind] = useState<Kind>('territory')
  const [lists, setLists] = useState<Partial<Record<Kind, DistRef[]>>>({})
  const [loading, setLoading] = useState(true)
  const [newName, setNewName] = useState('')
  const [editing, setEditing] = useState<DistRef | null>(null)
  const [editName, setEditName] = useState('')
  const [busy, setBusy] = useState(false)

  const load = useCallback(async (k: Kind) => {
    setLoading(true)
    const rows = await fetchRefs(createClient(), TABLE[k])
    setLists(prev => ({ ...prev, [k]: rows }))
    setLoading(false)
  }, [])
  useEffect(() => { void load(kind) }, [kind, load])

  const list = useMemo(() => [...(lists[kind] ?? [])].sort((a, b) => Number(b.isActive) - Number(a.isActive) || a.name.localeCompare(b.name)), [lists, kind])

  async function save(id: string | null, name: string, isActive: boolean | null) {
    if (!name.trim()) { toast.error(d.needName); return false }
    setBusy(true)
    const { error } = await db(createClient()).rpc('dist_save_reference', { p_kind: kind, p_id: id, p_name: name.trim(), p_is_active: isActive })
    setBusy(false)
    if (error) { toast.error(err(error)); return false }
    toast.success(d.saved)
    void load(kind)
    return true
  }

  return (
    <Page>
      <PageHeader title={d.title} subtitle={isAdmin ? d.subtitle : `${d.subtitle} · ${d.adminOnly}`} icon={Settings} />
      <div className="mb-4 overflow-x-auto"><Tabs value={kind} onChange={k => { setKind(k); setNewName('') }} items={KINDS.map(k => ({ key: k, label: d[k] }))} /></div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-[1fr_380px]">
        <div className={cn(cardCls, 'overflow-hidden')}>
          {isAdmin && (
            <form className="flex gap-2 border-b border-gray-100 dark:border-gray-800 p-3" onSubmit={async e => { e.preventDefault(); if (await save(null, newName, true)) setNewName('') }}>
              <input value={newName} onChange={e => setNewName(e.target.value)} placeholder={d.newPh} maxLength={100} className={inputCls} />
              <button type="submit" className={btnPrimary} disabled={busy || !newName.trim()}><Plus className="h-4 w-4" />{d.add}</button>
            </form>
          )}
          {!loading && list.length === 0 ? <Empty text={d.empty} /> : (
            <div className="overflow-x-auto">
              <table className="w-full">
                <thead><tr><th className={thCls}>{d.name}</th><th className={thCls}>{d.status}</th>{isAdmin && <th className={thCls} />}</tr></thead>
                <tbody>
                  {list.map(r => (
                    <tr key={r.id} className={cn(!r.isActive && 'opacity-60')}>
                      <td className={cn(tdCls, 'font-medium')}>{r.name}</td>
                      <td className={tdCls}><Pill tone={r.isActive ? 'green' : 'gray'}>{r.isActive ? d.active : d.inactive}</Pill></td>
                      {isAdmin && (
                        <td className={cn(tdCls, 'text-right whitespace-nowrap')}>
                          <button type="button" title={d.rename} onClick={() => { setEditing(r); setEditName(r.name) }} className="rounded-md p-1.5 text-gray-400 hover:bg-gray-100 hover:text-gray-700 dark:hover:bg-gray-800"><Pencil className="h-4 w-4" /></button>
                          <button type="button" disabled={busy} onClick={() => { void save(r.id, r.name, !r.isActive) }} className="ml-1 rounded-md px-2 py-1 text-xs text-gray-500 hover:bg-gray-100 hover:text-gray-900 dark:hover:bg-gray-800 dark:hover:text-gray-100">
                            {r.isActive ? d.deactivate : d.activate}
                          </button>
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <div className={cn(cardCls, 'h-fit p-4')}>
          <h3 className="mb-2 flex items-center gap-2 text-sm font-semibold text-gray-900 dark:text-gray-100"><Info className="h-4 w-4 text-gray-400" />{d.howTitle}</h3>
          <ul className="list-disc space-y-2 pl-4 text-sm text-gray-600 dark:text-gray-400">
            {[d.how1, d.how2, d.how3, d.how4, d.how5, d.how6].map((t, i) => <li key={i}>{t}</li>)}
          </ul>
        </div>
      </div>

      <Modal open={!!editing} onClose={() => setEditing(null)} title={d.rename} size="sm"
        footer={<>
          <button type="button" className={btnOutline} onClick={() => setEditing(null)}>{f.cancel}</button>
          <button type="button" className={btnPrimary} disabled={busy} onClick={async () => { if (editing && await save(editing.id, editName, null)) setEditing(null) }}>{d.rename}</button>
        </>}>
        <Field label={d.name} required><input value={editName} onChange={e => setEditName(e.target.value)} maxLength={100} className={inputCls} autoFocus /></Field>
      </Modal>
    </Page>
  )
}
