'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import { useParams, useRouter } from 'next/navigation'
import { ArrowLeft, Ban, Banknote, Download, Pencil, Plus, Truck } from 'lucide-react'
import { createClient } from '@/lib/supabase/client'
import { toast } from '@/lib/toast'
import { useDict, useDistError } from '@/lib/dist/i18n'
import { db, fetchCashboxes, fetchStaff, fetchSuppliers, fetchWarehouses, fmtMoney, type DistCashbox, type DistStaff, type DistSupplier, type DistWarehouse } from '@/lib/distribution'
import { Empty, Kpi, Modal, Page, PageHeader, Pill, btnDanger, btnOutline, btnPrimary, cardCls, exportXlsx, nameMap, staffName, tdCls, thCls, useDistRole } from '@/components/distribution/kit'
import { cn } from '@/lib/utils'
import { SupplierForm, SupplierPaymentModal } from '@/components/distribution/catalog/SupplierModals'
import { loadDocs, loadSupplierBalances, loadSupplierPayments, type StockDoc, type SupplierBalance, type SupplierPayment } from '@/components/distribution/catalog/data'
import { useCatalogLabels } from '@/components/distribution/catalog/shared'

const D = {
  uz: {
    back: 'Yetkazuvchilar', phone: 'Telefon', inn: 'INN', address: 'Manzil', note: 'Izoh', active: 'Faol', inactive: 'Nofaol',
    received: 'Kirim', returned: 'Qaytarilgan', paid: "To'langan", balance: 'Qarzimiz', statement: 'Hisob-kitob (akt sverka)',
    date: 'Sana', operation: 'Amal', doc: 'Hujjat', warehouse: 'Ombor / kassa', debit: 'Qarz oshdi', credit: 'Qarz kamaydi', running: 'Qoldiq',
    payment: "To'lov", refund: 'Qaytim (pul bizga qaytdi)', by: 'Kiritdi', empty: "Harakatlar yo'q", notFound: 'Yetkazuvchi topilmadi',
    pay: "To'lov qilish", edit: 'Tahrirlash', receipt: 'Yangi kirim', export: 'Excel', cancelPay: "To'lovni bekor qilish",
    cancelText: "To'lov bekor qilinadi va kassaga qaytariladi.", no: "Yo'q", cancel: 'Bekor qilish', cancelled: "To'lov bekor qilindi", total: 'Jami',
  },
  ru: {
    back: 'Поставщики', phone: 'Телефон', inn: 'ИНН', address: 'Адрес', note: 'Комментарий', active: 'Активен', inactive: 'Неактивен',
    received: 'Приход', returned: 'Возвращено', paid: 'Оплачено', balance: 'Наш долг', statement: 'Взаиморасчёты (акт сверки)',
    date: 'Дата', operation: 'Операция', doc: 'Документ', warehouse: 'Склад / касса', debit: 'Долг вырос', credit: 'Долг уменьшился', running: 'Остаток',
    payment: 'Оплата', refund: 'Возврат денег (деньги вернулись нам)', by: 'Создал', empty: 'Движений нет', notFound: 'Поставщик не найден',
    pay: 'Оплатить', edit: 'Редактировать', receipt: 'Новый приход', export: 'Excel', cancelPay: 'Отменить оплату',
    cancelText: 'Оплата будет отменена и возвращена в кассу.', no: 'Нет', cancel: 'Отменить', cancelled: 'Оплата отменена', total: 'Итого',
  },
  en: {
    back: 'Suppliers', phone: 'Phone', inn: 'Tax ID', address: 'Address', note: 'Note', active: 'Active', inactive: 'Inactive',
    received: 'Received', returned: 'Returned', paid: 'Paid', balance: 'We owe', statement: 'Statement',
    date: 'Date', operation: 'Operation', doc: 'Document', warehouse: 'Warehouse / cashbox', debit: 'Debt up', credit: 'Debt down', running: 'Balance',
    payment: 'Payment', refund: 'Refund (money came back to us)', by: 'Created by', empty: 'No movements', notFound: 'Supplier not found',
    pay: 'Pay', edit: 'Edit', receipt: 'New receipt', export: 'Excel', cancelPay: 'Cancel payment',
    cancelText: 'The payment will be cancelled and returned to the cashbox.', no: 'No', cancel: 'Cancel', cancelled: 'Payment cancelled', total: 'Total',
  },
} as const

interface Entry { key: string; date: string; createdAt: string; op: string; docLink: { href: string; label: string } | null; place: string; debit: number; credit: number; note: string; by: string | null; paymentId: string | null }

export default function SupplierCardPage() {
  const d = useDict(D)
  const { docKind } = useCatalogLabels()
  const errText = useDistError()
  const { isAdmin } = useDistRole()
  const router = useRouter()
  const { id } = useParams<{ id: string }>()
  const [supplier, setSupplier] = useState<DistSupplier | null>(null)
  const [missing, setMissing] = useState(false)
  const [balance, setBalance] = useState<SupplierBalance | null>(null)
  const [docs, setDocs] = useState<StockDoc[]>([])
  const [payments, setPayments] = useState<SupplierPayment[]>([])
  const [warehouses, setWarehouses] = useState<DistWarehouse[]>([])
  const [cashboxes, setCashboxes] = useState<DistCashbox[]>([])
  const [staff, setStaff] = useState<DistStaff[]>([])
  const [editKey, setEditKey] = useState(0)
  const [payKey, setPayKey] = useState(0)
  const [cancelId, setCancelId] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    const s = createClient()
    try {
      const [sup, bal, dc, pay, wh, boxes, st] = await Promise.all([
        fetchSuppliers(s), loadSupplierBalances(s), loadDocs(s, { supplierId: id }), loadSupplierPayments(s, id), fetchWarehouses(s), fetchCashboxes(s), fetchStaff(s),
      ])
      const me = sup.find(x => x.id === id) ?? null
      setSupplier(me); setMissing(!me)
      setBalance(bal.get(id) ?? null)
      setDocs(dc.filter(x => x.status === 'posted' && (x.kind === 'receipt' || x.kind === 'supplier_return')))
      setPayments(pay); setWarehouses(wh); setCashboxes(boxes); setStaff(st)
    } catch (e) {
      toast.error(errText(e as { message?: string }))
    }
  }, [id, errText])
  useEffect(() => { void load() }, [load])

  const whName = useMemo(() => nameMap(warehouses), [warehouses])
  const boxName = useMemo(() => nameMap(cashboxes), [cashboxes])

  const entries = useMemo(() => {
    const out: Entry[] = []
    for (const x of docs) {
      const isReceipt = x.kind === 'receipt'
      out.push({
        key: `d${x.id}`, date: x.docDate, createdAt: x.createdAt, op: docKind(x.kind),
        docLink: { href: `/distributsiya/hujjatlar/${x.id}`, label: `№ ${x.number}` }, place: whName.get(x.warehouseId) ?? '—',
        debit: isReceipt ? x.total : 0, credit: isReceipt ? 0 : x.total, note: x.note, by: x.createdBy, paymentId: null,
      })
    }
    for (const p of payments) {
      // amount < 0 = we paid (debt down); > 0 = refund from the supplier (debt up)
      out.push({
        key: `p${p.id}`, date: p.date, createdAt: p.createdAt, op: p.isRefund ? d.refund : d.payment, docLink: null, place: boxName.get(p.cashboxId) ?? '—',
        debit: p.isRefund ? p.amount : 0, credit: p.isRefund ? 0 : -p.amount, note: p.note, by: p.createdBy, paymentId: p.id,
      })
    }
    out.sort((a, b) => a.date.localeCompare(b.date) || a.createdAt.localeCompare(b.createdAt))
    let run = 0
    return out.map(e => { run += e.debit - e.credit; return { ...e, running: run } })
  }, [docs, payments, whName, boxName, docKind, d.refund, d.payment])

  async function cancelPayment() {
    if (!cancelId) return
    setBusy(true)
    const { error } = await db(createClient()).rpc('dist_cancel_cash_move', { p_id: cancelId })
    setBusy(false)
    if (error) { toast.error(errText(error)); return }
    toast.success(d.cancelled)
    setCancelId(null)
    void load()
  }

  function doExport() {
    if (!supplier) return
    exportXlsx(`akt_${supplier.name}`, [{
      name: d.statement, rows: entries.map(e => ({
        [d.date]: e.date, [d.operation]: e.op, [d.doc]: e.docLink?.label ?? '', [d.warehouse]: e.place,
        [d.debit]: e.debit || null, [d.credit]: e.credit || null, [d.running]: Math.round(e.running * 100) / 100, [d.note]: e.note,
      })),
    }])
  }

  if (missing) return <Page><Empty text={d.notFound} icon={Truck} /></Page>
  if (!supplier) return <Page><div className="py-12 text-center text-sm text-gray-400">…</div></Page>

  const b = balance ?? { received: 0, returned: 0, paid: 0, balance: 0 }
  const info: [string, string][] = ([[d.phone, supplier.phone], [d.inn, supplier.inn], [d.address, supplier.address], [d.note, supplier.note]] as [string, string][]).filter(([, v]) => v)

  return (
    <Page>
      <PageHeader title={supplier.name} icon={Truck}
        subtitle={<Pill tone={supplier.isActive ? 'green' : 'gray'}>{supplier.isActive ? d.active : d.inactive}</Pill>}
        actions={<>
          <Link href="/distributsiya/yetkazuvchilar" className={btnOutline}><ArrowLeft className="h-4 w-4" />{d.back}</Link>
          <button type="button" className={btnOutline} onClick={doExport} disabled={!entries.length}><Download className="h-4 w-4" />{d.export}</button>
          <button type="button" className={btnOutline} onClick={() => router.push(`/distributsiya/hujjatlar/yangi?kind=receipt&supplier=${id}`)}><Plus className="h-4 w-4" />{d.receipt}</button>
          {isAdmin && <button type="button" className={btnOutline} onClick={() => setEditKey(Date.now())}><Pencil className="h-4 w-4" />{d.edit}</button>}
          {isAdmin && <button type="button" className={btnPrimary} onClick={() => setPayKey(Date.now())}><Banknote className="h-4 w-4" />{d.pay}</button>}
        </>} />

      {info.length > 0 && (
        <div className={cn(cardCls, 'mb-4 grid grid-cols-1 gap-x-6 gap-y-2 p-4 sm:grid-cols-2 lg:grid-cols-4')}>
          {info.map(([k, v]) => <div key={k}><p className="text-xs text-gray-500 dark:text-gray-400">{k}</p><p className="text-sm text-gray-900 dark:text-gray-100">{v}</p></div>)}
        </div>
      )}
      <div className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Kpi label={d.received} value={fmtMoney(b.received)} />
        <Kpi label={d.returned} value={fmtMoney(b.returned)} />
        <Kpi label={d.paid} value={fmtMoney(b.paid)} />
        <Kpi label={d.balance} value={fmtMoney(b.balance)} tone={b.balance > 0.005 ? 'red' : b.balance < -0.005 ? 'green' : undefined} />
      </div>

      <div className={cn(cardCls, 'overflow-x-auto')}>
        <div className="border-b border-gray-100 px-4 py-3 text-sm font-semibold text-gray-900 dark:border-gray-800 dark:text-gray-100">{d.statement}</div>
        <table className="w-full min-w-[860px]">
          <thead>
            <tr>
              <th className={thCls}>{d.date}</th>
              <th className={thCls}>{d.operation}</th>
              <th className={thCls}>{d.doc}</th>
              <th className={thCls}>{d.warehouse}</th>
              <th className={cn(thCls, 'text-right')}>{d.debit}</th>
              <th className={cn(thCls, 'text-right')}>{d.credit}</th>
              <th className={cn(thCls, 'text-right')}>{d.running}</th>
              <th className={thCls}>{d.note}</th>
              <th className={thCls}>{d.by}</th>
              {isAdmin && <th className={cn(thCls, 'w-10')} />}
            </tr>
          </thead>
          <tbody>
            {entries.map(e => (
              <tr key={e.key} className="hover:bg-gray-50/60 dark:hover:bg-gray-800/30">
                <td className={cn(tdCls, 'whitespace-nowrap')}>{e.date}</td>
                <td className={tdCls}>{e.op}</td>
                <td className={tdCls}>
                  {e.docLink ? <Link href={e.docLink.href} className="text-gray-600 underline-offset-2 hover:text-gray-900 hover:underline dark:text-gray-400 dark:hover:text-gray-100">{e.docLink.label}</Link> : '—'}
                </td>
                <td className={tdCls}>{e.place}</td>
                <td className={cn(tdCls, 'text-right tabular-nums')}>{e.debit ? fmtMoney(e.debit) : ''}</td>
                <td className={cn(tdCls, 'text-right tabular-nums')}>{e.credit ? fmtMoney(e.credit) : ''}</td>
                <td className={cn(tdCls, 'text-right font-medium tabular-nums', e.running > 0.005 ? 'text-red-600 dark:text-red-400' : e.running < -0.005 ? 'text-emerald-600 dark:text-emerald-400' : '')}>{fmtMoney(e.running)}</td>
                <td className={cn(tdCls, 'max-w-[220px] truncate')} title={e.note || undefined}>{e.note || ''}</td>
                <td className={tdCls}>{staffName(staff, e.by)}</td>
                {isAdmin && (
                  <td className={tdCls}>
                    {e.paymentId && (
                      <button type="button" title={d.cancelPay} onClick={() => setCancelId(e.paymentId)}
                        className="flex h-7 w-7 items-center justify-center rounded-lg text-red-500 hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-500/10"><Ban className="h-3.5 w-3.5" /></button>
                    )}
                  </td>
                )}
              </tr>
            ))}
            {entries.length === 0 && <tr><td colSpan={10} className={cn(tdCls, 'py-10 text-center text-gray-400')}>{d.empty}</td></tr>}
          </tbody>
          {entries.length > 0 && (
            <tfoot>
              <tr className="bg-gray-50/60 dark:bg-gray-800/30">
                <td className={cn(tdCls, 'font-semibold')} colSpan={4}>{d.total}</td>
                <td className={cn(tdCls, 'text-right font-semibold tabular-nums')}>{fmtMoney(entries.reduce((s, e) => s + e.debit, 0))}</td>
                <td className={cn(tdCls, 'text-right font-semibold tabular-nums')}>{fmtMoney(entries.reduce((s, e) => s + e.credit, 0))}</td>
                <td className={cn(tdCls, 'text-right font-semibold tabular-nums')}>{fmtMoney(entries[entries.length - 1].running)}</td>
                <td className={tdCls} colSpan={isAdmin ? 3 : 2} />
              </tr>
            </tfoot>
          )}
        </table>
      </div>

      {editKey > 0 && <SupplierForm key={editKey} open supplier={supplier} onClose={() => setEditKey(0)} onSaved={() => { setEditKey(0); void load() }} />}
      {payKey > 0 && (
        <SupplierPaymentModal key={payKey} open supplier={supplier} balance={b.balance} cashboxes={cashboxes}
          onClose={() => setPayKey(0)} onSaved={() => { setPayKey(0); void load() }} />
      )}
      <Modal open={!!cancelId} onClose={() => setCancelId(null)} size="sm" title={d.cancelPay}
        footer={<>
          <button type="button" className={btnOutline} onClick={() => setCancelId(null)}>{d.no}</button>
          <button type="button" className={btnDanger} disabled={busy} onClick={() => { void cancelPayment() }}><Ban className="h-4 w-4" />{d.cancel}</button>
        </>}>
        <p className="text-sm text-gray-600 dark:text-gray-300">{d.cancelText}</p>
      </Modal>
    </Page>
  )
}
