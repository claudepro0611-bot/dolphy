'use client'

import { DOC_LIST_PATH } from '@/components/distribution/catalog/DocsList'
import { useCallback, useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import { useParams } from 'next/navigation'
import { ArrowLeft, Ban, FileText, Printer } from 'lucide-react'
import { createClient } from '@/lib/supabase/client'
import { toast } from '@/lib/toast'
import { useSession } from '@/lib/session/SessionContext'
import { useDict, useDistError } from '@/lib/dist/i18n'
import {
  db, fetchProducts, fetchStaff, fetchSuppliers, fetchWarehouses, fmtMoney, fmtQty,
  type DistProduct, type DistStaff, type DistSupplier, type DistWarehouse,
} from '@/lib/distribution'
import { Empty, Modal, Page, PageHeader, Pill, btnDanger, btnOutline, cardCls, nameMap, staffName, tdCls, thCls, useDistRole } from '@/components/distribution/kit'
import { cn } from '@/lib/utils'
import { loadDoc, type DocItem, type StockDoc } from '@/components/distribution/catalog/data'
import { PRINT_CSS, sumBy, useCatalogLabels } from '@/components/distribution/catalog/shared'

const D = {
  uz: {
    back: 'Hujjatlar', date: 'Sana', warehouse: 'Ombor', fromWh: 'Qaysi ombordan', toWh: 'Qaysi omborga', supplier: 'Yetkazuvchi', note: 'Izoh',
    status: 'Holati', posted: "O'tkazilgan", cancelled: 'Bekor qilingan', createdBy: 'Kiritdi', createdAt: 'Kiritilgan vaqt', cancelledBy: 'Bekor qildi',
    product: 'Mahsulot', code: 'Kodi', unit: 'Birlik', qty: 'Miqdor', price: 'Narx', cost: 'Tannarx', sum: 'Summa', book: 'Hisobda', counted: 'Sanalgan', diff: 'Farq',
    total: 'Jami', print: 'Chop etish', cancel: 'Bekor qilish', cancelTitle: 'Hujjatni bekor qilish', no: "Yo'q",
    cancelText: "Hujjat bekor qilinadi va uning barcha qoldiq harakatlari teskari yoziladi. Agar tovar allaqachon sotilgan / ko'chirilgan bo'lsa, bekor qilib bo'lmaydi.",
    cancelDone: 'Hujjat bekor qilindi', notFound: 'Hujjat topilmadi', given: 'Topshirdi', received: 'Qabul qildi', approved: 'Tasdiqladi', printedAt: 'Chop etildi',
  },
  ru: {
    back: 'Документы', date: 'Дата', warehouse: 'Склад', fromWh: 'Со склада', toWh: 'На склад', supplier: 'Поставщик', note: 'Комментарий',
    status: 'Статус', posted: 'Проведён', cancelled: 'Отменён', createdBy: 'Создал', createdAt: 'Создан', cancelledBy: 'Отменил',
    product: 'Товар', code: 'Код', unit: 'Ед.', qty: 'Кол-во', price: 'Цена', cost: 'Себестоимость', sum: 'Сумма', book: 'По учёту', counted: 'Фактически', diff: 'Разница',
    total: 'Итого', print: 'Печать', cancel: 'Отменить', cancelTitle: 'Отмена документа', no: 'Нет',
    cancelText: 'Документ будет отменён, все его движения по остаткам будут сторнированы. Если товар уже продан / перемещён, отменить нельзя.',
    cancelDone: 'Документ отменён', notFound: 'Документ не найден', given: 'Сдал', received: 'Принял', approved: 'Утвердил', printedAt: 'Напечатано',
  },
  en: {
    back: 'Documents', date: 'Date', warehouse: 'Warehouse', fromWh: 'From warehouse', toWh: 'To warehouse', supplier: 'Supplier', note: 'Note',
    status: 'Status', posted: 'Posted', cancelled: 'Cancelled', createdBy: 'Created by', createdAt: 'Created at', cancelledBy: 'Cancelled by',
    product: 'Product', code: 'Code', unit: 'Unit', qty: 'Qty', price: 'Price', cost: 'Cost', sum: 'Amount', book: 'Book', counted: 'Counted', diff: 'Difference',
    total: 'Total', print: 'Print', cancel: 'Cancel', cancelTitle: 'Cancel document', no: 'No',
    cancelText: 'The document will be cancelled and all its stock movements reversed. It cannot be cancelled if the goods were already sold / moved.',
    cancelDone: 'Document cancelled', notFound: 'Document not found', given: 'Handed over', received: 'Received', approved: 'Approved', printedAt: 'Printed',
  },
} as const

const fmtDt = (iso: string | null) => (iso ? new Date(iso).toLocaleString('ru-RU', { timeZone: 'Asia/Tashkent', dateStyle: 'short', timeStyle: 'short' }) : '—')

export default function DocViewPage() {
  const d = useDict(D)
  const { docKind, unit } = useCatalogLabels()
  const errText = useDistError()
  const { isAdmin } = useDistRole()
  const { company } = useSession()
  const params = useParams<{ id: string }>()
  const id = params.id
  const [doc, setDoc] = useState<StockDoc | null>(null)
  const [items, setItems] = useState<DocItem[]>([])
  const [missing, setMissing] = useState(false)
  const [products, setProducts] = useState<DistProduct[]>([])
  const [warehouses, setWarehouses] = useState<DistWarehouse[]>([])
  const [suppliers, setSuppliers] = useState<DistSupplier[]>([])
  const [staff, setStaff] = useState<DistStaff[]>([])
  const [confirm, setConfirm] = useState(false)
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    const s = createClient()
    try {
      const [r, p, w, sp, st] = await Promise.all([loadDoc(s, id), fetchProducts(s), fetchWarehouses(s), fetchSuppliers(s), fetchStaff(s)])
      setProducts(p); setWarehouses(w); setSuppliers(sp); setStaff(st)
      if (!r) setMissing(true)
      else { setDoc(r.doc); setItems(r.items) }
    } catch (e) {
      toast.error(errText(e as { message?: string }))
    }
  }, [id, errText])
  useEffect(() => { void load() }, [load])

  const productById = useMemo(() => new Map(products.map(p => [p.id, p])), [products])
  const whName = useMemo(() => nameMap(warehouses), [warehouses])
  const supName = useMemo(() => nameMap(suppliers), [suppliers])

  async function cancelDoc() {
    setBusy(true)
    const { error } = await db(createClient()).rpc('dist_cancel_doc', { p_id: id })
    setBusy(false)
    if (error) { toast.error(errText(error)); return }
    toast.success(d.cancelDone)
    setConfirm(false)
    void load()
  }

  if (missing) return <Page><Empty text={d.notFound} icon={FileText} /></Page>
  if (!doc) return <Page><div className="py-12 text-center text-sm text-gray-400">…</div></Page>

  const isCount = doc.kind === 'count'
  const priceLabel = doc.kind === 'receipt' || doc.kind === 'opening' || doc.kind === 'supplier_return' ? d.price : d.cost
  const title = `${docKind(doc.kind)} № ${doc.number}`
  const head: [string, string][] = [
    [d.date, doc.docDate],
    [doc.kind === 'transfer' ? d.fromWh : d.warehouse, whName.get(doc.warehouseId) ?? '—'],
    ...(doc.kind === 'transfer' ? [[d.toWh, doc.toWarehouseId ? whName.get(doc.toWarehouseId) ?? '—' : '—'] as [string, string]] : []),
    ...(doc.supplierId ? [[d.supplier, supName.get(doc.supplierId) ?? '—'] as [string, string]] : []),
    ...(doc.note ? [[d.note, doc.note] as [string, string]] : []),
  ]
  const lines = items.map((it, i) => ({ it, i, p: productById.get(it.productId) }))
  const totalQty = sumBy(items, it => it.qty)
  const totalDiff = sumBy(items, it => it.qty - (it.bookQty ?? 0))

  return (
    <Page>
      <style>{PRINT_CSS}</style>
      {/* Screen */}
      <div className="print:hidden">
        <PageHeader title={title} icon={FileText}
          subtitle={<Pill tone={doc.status === 'posted' ? 'green' : 'red'}>{doc.status === 'posted' ? d.posted : d.cancelled}</Pill>}
          actions={<>
            <Link href={DOC_LIST_PATH[doc.kind]} className={btnOutline}><ArrowLeft className="h-4 w-4" />{d.back}</Link>
            <button type="button" className={btnOutline} onClick={() => window.print()}><Printer className="h-4 w-4" />{d.print}</button>
            {isAdmin && doc.status === 'posted' && <button type="button" className={btnDanger} onClick={() => setConfirm(true)}><Ban className="h-4 w-4" />{d.cancel}</button>}
          </>} />
        <div className={cn(cardCls, 'mb-4 grid grid-cols-1 gap-x-6 gap-y-3 p-4 sm:grid-cols-2 lg:grid-cols-4')}>
          {head.map(([k, v]) => (
            <div key={k}><p className="text-xs text-gray-500 dark:text-gray-400">{k}</p><p className="text-sm font-medium text-gray-900 dark:text-gray-100">{v}</p></div>
          ))}
          <div><p className="text-xs text-gray-500 dark:text-gray-400">{d.createdBy}</p><p className="text-sm text-gray-900 dark:text-gray-100">{staffName(staff, doc.createdBy)} · {fmtDt(doc.createdAt)}</p></div>
          {doc.status === 'cancelled' && (
            <div><p className="text-xs text-gray-500 dark:text-gray-400">{d.cancelledBy}</p><p className="text-sm text-gray-900 dark:text-gray-100">{staffName(staff, doc.cancelledBy)} · {fmtDt(doc.cancelledAt)}</p></div>
          )}
        </div>
        <div className={cn(cardCls, 'overflow-x-auto')}>
          <table className="w-full min-w-[640px]">
            <thead>
              <tr>
                <th className={cn(thCls, 'w-10')}>#</th>
                <th className={thCls}>{d.product}</th>
                <th className={thCls}>{d.unit}</th>
                {isCount && <th className={cn(thCls, 'text-right')}>{d.book}</th>}
                <th className={cn(thCls, 'text-right')}>{isCount ? d.counted : d.qty}</th>
                {isCount && <th className={cn(thCls, 'text-right')}>{d.diff}</th>}
                <th className={cn(thCls, 'text-right')}>{priceLabel}</th>
                <th className={cn(thCls, 'text-right')}>{d.sum}</th>
              </tr>
            </thead>
            <tbody>
              {lines.map(({ it, i, p }) => {
                const diff = it.qty - (it.bookQty ?? 0)
                return (
                  <tr key={it.id}>
                    <td className={cn(tdCls, 'text-gray-400 tabular-nums')}>{i + 1}</td>
                    <td className={tdCls}>
                      <div className="font-medium text-gray-900 dark:text-gray-100">{p?.name ?? '—'}</div>
                      {p?.code && <div className="text-xs text-gray-400">{p.code}</div>}
                    </td>
                    <td className={cn(tdCls, 'text-gray-500 dark:text-gray-400')}>{p ? unit(p.unit) : ''}</td>
                    {isCount && <td className={cn(tdCls, 'text-right tabular-nums')}>{fmtQty(it.bookQty)}</td>}
                    <td className={cn(tdCls, 'text-right tabular-nums')}>{fmtQty(it.qty)}</td>
                    {isCount && (
                      <td className={cn(tdCls, 'text-right font-medium tabular-nums', diff > 0 ? 'text-emerald-600 dark:text-emerald-400' : diff < 0 ? 'text-red-600 dark:text-red-400' : 'text-gray-400')}>
                        {diff > 0 ? '+' : ''}{fmtQty(diff)}
                      </td>
                    )}
                    <td className={cn(tdCls, 'text-right tabular-nums')}>{fmtMoney(it.price)}</td>
                    <td className={cn(tdCls, 'text-right font-medium tabular-nums')}>{fmtMoney(it.amount)}</td>
                  </tr>
                )
              })}
            </tbody>
            <tfoot>
              <tr className="bg-gray-50/60 dark:bg-gray-800/30">
                <td className={cn(tdCls, 'font-semibold')} colSpan={isCount ? 4 : 3}>{d.total}</td>
                <td className={cn(tdCls, 'text-right font-semibold tabular-nums')}>{isCount ? '' : fmtQty(totalQty)}</td>
                {isCount && <td className={cn(tdCls, 'text-right font-semibold tabular-nums')}>{totalDiff > 0 ? '+' : ''}{fmtQty(totalDiff)}</td>}
                <td className={tdCls} />
                <td className={cn(tdCls, 'text-right font-semibold tabular-nums')}>{fmtMoney(doc.total)}</td>
              </tr>
            </tfoot>
          </table>
        </div>
      </div>

      {/* Paper */}
      <div className="hidden text-[12px] leading-snug text-black print:block">
        <div className="flex items-start justify-between border-b border-black pb-2">
          <p className="text-[13px] font-semibold">{company?.name ?? ''}</p>
          <p className="text-[11px]">{d.printedAt}: {fmtDt(new Date().toISOString())}</p>
        </div>
        <p className="mt-4 text-center text-base font-semibold uppercase">{title}</p>
        {doc.status === 'cancelled' && <p className="text-center font-semibold">{d.cancelled}</p>}
        <table className="mt-3">
          <tbody>
            {head.map(([k, v]) => <tr key={k}><td className="pr-4 py-0.5">{k}:</td><td className="py-0.5 font-semibold">{v}</td></tr>)}
          </tbody>
        </table>
        <table className="mt-3 w-full border-collapse">
          <thead>
            <tr>
              {['#', d.product, d.unit, ...(isCount ? [d.book, d.counted, d.diff] : [d.qty]), priceLabel, d.sum].map((h, i) => (
                <th key={i} className="border border-black px-1.5 py-1 text-left font-semibold">{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {lines.map(({ it, i, p }) => (
              <tr key={it.id}>
                <td className="border border-black px-1.5 py-0.5">{i + 1}</td>
                <td className="border border-black px-1.5 py-0.5">{p?.name ?? ''}</td>
                <td className="border border-black px-1.5 py-0.5">{p ? unit(p.unit) : ''}</td>
                {isCount && <td className="border border-black px-1.5 py-0.5 text-right">{fmtQty(it.bookQty)}</td>}
                <td className="border border-black px-1.5 py-0.5 text-right">{fmtQty(it.qty)}</td>
                {isCount && <td className="border border-black px-1.5 py-0.5 text-right">{fmtQty(it.qty - (it.bookQty ?? 0))}</td>}
                <td className="border border-black px-1.5 py-0.5 text-right">{fmtMoney(it.price)}</td>
                <td className="border border-black px-1.5 py-0.5 text-right">{fmtMoney(it.amount)}</td>
              </tr>
            ))}
            <tr>
              <td className="border border-black px-1.5 py-1 font-semibold" colSpan={isCount ? 6 : 4}>{d.total}{isCount ? '' : `: ${fmtQty(totalQty)}`}</td>
              <td className="border border-black px-1.5 py-1" />
              <td className="border border-black px-1.5 py-1 text-right font-semibold">{fmtMoney(doc.total)}</td>
            </tr>
          </tbody>
        </table>
        <div className="mt-10 grid grid-cols-3 gap-8">
          {(isCount ? [d.approved, d.given, d.received] : [d.given, d.received, d.approved]).map(l => (
            <div key={l}><p>{l}:</p><p className="mt-6 border-b border-black" /></div>
          ))}
        </div>
      </div>

      <Modal open={confirm} onClose={() => setConfirm(false)} size="sm" title={d.cancelTitle}
        footer={<>
          <button type="button" className={btnOutline} onClick={() => setConfirm(false)}>{d.no}</button>
          <button type="button" className={btnDanger} disabled={busy} onClick={() => { void cancelDoc() }}><Ban className="h-4 w-4" />{d.cancel}</button>
        </>}>
        <p className="text-sm text-gray-600 dark:text-gray-300">{d.cancelText}</p>
      </Modal>
    </Page>
  )
}
