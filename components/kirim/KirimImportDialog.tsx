'use client'

// Kirim Excel import preview: every parsed row with its status (ready /
// already exists / skipped with a reason). Nothing is saved until "Saqlash".
// Rows that already exist in the database (same product, date, quantity, price,
// supplier) are left out by default so a file uploaded twice is not doubled.

import { useMemo, useState } from 'react'
import { Download } from 'lucide-react'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import { SearchSelect } from '@/components/ui/SearchSelect'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { useCurrency } from '@/lib/currency/CurrencyContext'
import { formatQty } from '@/lib/qty'
import { cn } from '@/lib/utils'

export type ImportReason = 'product' | 'sized' | 'qty' | 'price' | 'date' | 'old' | 'future' | 'supplier' | 'warehouse'

export interface KirimImportRow {
  line: number
  date: string
  supplierName: string
  productName: string
  qty: number
  price: number
  /** stock_in entry ready to send; null when the row is skipped. */
  entry: Record<string, unknown> | null
  reason: ImportReason | null
  duplicate: boolean
}

const TEXT = {
  uz: {
    title: 'Excel importni tekshirish', template: 'Shablonni yuklab olish',
    hint: "Ustunlar: Sana · Yetkazib beruvchi · Tovar · Miqdor · Narx. Sana: 01.12.2026 yoki 2026-12-01.",
    ready: 'Saqlanadi', dup: 'Allaqachon bor', skip: "O'tkazildi",
    line: 'Qator', date: 'Sana', supplier: 'Yetkazib beruvchi', product: 'Tovar', qty: 'Miqdor', price: 'Narx', sum: 'Summa', status: 'Holati',
    includeDup: 'Allaqachon bor qatorlarni ham saqlash', noHeader: "Sarlavha qatori topilmadi: kamida «Sana» va «Tovar» ustunlari bo'lishi kerak",
    fileSupplier: "Yetkazib beruvchi (ustuni bo'sh qatorlar uchun)", none: 'Tanlanmagan', save: 'Saqlash', cancel: 'Bekor qilish', nothing: 'Saqlanadigan qator yo\'q',
    reasons: {
      product: 'Mahsulot topilmadi', sized: "Mahsulotda o'lchamlar bor", qty: "Miqdor noto'g'ri", price: "Narx noto'g'ri",
      date: "Sana noto'g'ri", old: 'Sana juda eski (31 kundan oldin)', future: 'Sana kelajakda', supplier: 'Yetkazib beruvchi topilmadi', warehouse: 'Ombor topilmadi',
    },
  },
  ru: {
    title: 'Проверка импорта Excel', template: 'Скачать шаблон',
    hint: 'Столбцы: Дата · Поставщик · Товар · Количество · Цена. Дата: 01.12.2026 или 2026-12-01.',
    ready: 'Будет сохранено', dup: 'Уже есть', skip: 'Пропущено',
    line: 'Строка', date: 'Дата', supplier: 'Поставщик', product: 'Товар', qty: 'Кол-во', price: 'Цена', sum: 'Сумма', status: 'Статус',
    includeDup: 'Сохранить и строки, которые уже есть', noHeader: 'Не найдена строка заголовков: нужны хотя бы столбцы «Дата» и «Товар»',
    fileSupplier: 'Поставщик (для строк без поставщика)', none: 'Не выбран', save: 'Сохранить', cancel: 'Отмена', nothing: 'Нет строк для сохранения',
    reasons: {
      product: 'Товар не найден', sized: 'У товара есть размеры', qty: 'Неверное количество', price: 'Неверная цена',
      date: 'Неверная дата', old: 'Слишком старая дата (более 31 дня)', future: 'Дата в будущем', supplier: 'Поставщик не найден', warehouse: 'Склад не найден',
    },
  },
  en: {
    title: 'Check Excel import', template: 'Download template',
    hint: 'Columns: Date · Supplier · Product · Quantity · Price. Date: 01.12.2026 or 2026-12-01.',
    ready: 'Will be saved', dup: 'Already exists', skip: 'Skipped',
    line: 'Row', date: 'Date', supplier: 'Supplier', product: 'Product', qty: 'Qty', price: 'Price', sum: 'Amount', status: 'Status',
    includeDup: 'Also save rows that already exist', noHeader: 'Header row not found: at least "Date" and "Product" columns are needed',
    fileSupplier: 'Supplier (for rows without one)', none: 'Not selected', save: 'Save', cancel: 'Cancel', nothing: 'No rows to save',
    reasons: {
      product: 'Product not found', sized: 'Product has sizes', qty: 'Invalid quantity', price: 'Invalid price',
      date: 'Invalid date', old: 'Date too old (over 31 days)', future: 'Date in the future', supplier: 'Supplier not found', warehouse: 'Warehouse not found',
    },
  },
} as const

export function useKirimImportText() {
  const { language } = useLanguage()
  return TEXT[language as keyof typeof TEXT] ?? TEXT.uz
}

/** Template with the expected header row and one example line. */
export async function downloadKirimTemplate() {
  const XLSX = await import('xlsx')
  const ws = XLSX.utils.aoa_to_sheet([
    ['Sana', 'Yetkazib beruvchi', 'Tovar', 'Miqdor', 'Narx'],
    ['01.12.2026', '', 'Mahsulot nomi', 10, 12000],
  ])
  ws['!cols'] = [{ wch: 12 }, { wch: 24 }, { wch: 32 }, { wch: 10 }, { wch: 12 }]
  const wb = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(wb, ws, 'Kirim')
  XLSX.writeFile(wb, 'kirim_shablon.xlsx')
}

export function KirimImportDialog({ rows, suppliers, saving, onCancel, onSave }: {
  rows: KirimImportRow[] | null
  /** Picker for rows whose file has no supplier (inactive ones are hidden). */
  suppliers: { id: string; name: string; isActive: boolean }[]
  saving: boolean
  onCancel: () => void
  onSave: (entries: Record<string, unknown>[]) => void
}) {
  const tx = useKirimImportText()
  const { formatPrice } = useCurrency()
  const [includeDup, setIncludeDup] = useState(false)
  const [fileSupplierId, setFileSupplierId] = useState('')
  const list = useMemo(() => rows ?? [], [rows])

  const ready = list.filter(r => r.entry && !r.duplicate)
  const dups = list.filter(r => r.entry && r.duplicate)
  const skipped = list.filter(r => !r.entry)
  const toSave = includeDup ? [...ready, ...dups] : ready
  const total = toSave.reduce((s, r) => s + r.qty * r.price, 0)
  const needsSupplier = list.some(r => r.entry && !r.entry.supplier_id)
  const fileSupplier = suppliers.find(s => s.id === fileSupplierId)
  const reset = () => { setIncludeDup(false); setFileSupplierId('') }
  const entriesToSave = () => toSave.map(r => r.entry!.supplier_id || !fileSupplier
    ? r.entry!
    : { ...r.entry!, supplier_id: fileSupplier.id, supplier: fileSupplier.name })

  const statusOf = (r: KirimImportRow) => !r.entry
    ? <span className="rounded-full px-2 py-0.5 text-xs bg-red-100 text-red-700 dark:bg-red-950/50 dark:text-red-400">{tx.reasons[r.reason ?? 'product']}</span>
    : r.duplicate
      ? <span className="rounded-full px-2 py-0.5 text-xs bg-amber-100 text-amber-700 dark:bg-amber-950/50 dark:text-amber-400">{tx.dup}</span>
      : <span className="rounded-full px-2 py-0.5 text-xs bg-green-100 text-green-700 dark:bg-green-950/50 dark:text-green-400">{tx.ready}</span>

  return (
    <Dialog open={rows !== null} onOpenChange={open => { if (!open && !saving) { reset(); onCancel() } }}>
      <DialogContent className="sm:max-w-5xl">
        <DialogHeader>
          <DialogTitle>{tx.title}</DialogTitle>
        </DialogHeader>
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span className="rounded-full px-2.5 py-1 text-xs bg-green-100 text-green-700 dark:bg-green-950/50 dark:text-green-400">{tx.ready}: {ready.length}</span>
          {dups.length > 0 && <span className="rounded-full px-2.5 py-1 text-xs bg-amber-100 text-amber-700 dark:bg-amber-950/50 dark:text-amber-400">{tx.dup}: {dups.length}</span>}
          {skipped.length > 0 && <span className="rounded-full px-2.5 py-1 text-xs bg-red-100 text-red-700 dark:bg-red-950/50 dark:text-red-400">{tx.skip}: {skipped.length}</span>}
          <span className="ml-auto font-medium tabular-nums text-gray-900 dark:text-gray-100">{tx.sum}: {formatPrice(total)}</span>
        </div>
        <div className="max-h-[55vh] overflow-auto rounded-lg border border-gray-100 dark:border-gray-800">
          <table className="w-full text-sm">
            <thead className="sticky top-0 bg-gray-50 dark:bg-gray-800">
              <tr className="text-left text-gray-500 dark:text-gray-400">
                <th className="px-3 py-2 font-medium">{tx.line}</th>
                <th className="px-3 py-2 font-medium">{tx.date}</th>
                <th className="px-3 py-2 font-medium">{tx.supplier}</th>
                <th className="px-3 py-2 font-medium">{tx.product}</th>
                <th className="px-3 py-2 font-medium text-right">{tx.qty}</th>
                <th className="px-3 py-2 font-medium text-right">{tx.price}</th>
                <th className="px-3 py-2 font-medium text-right">{tx.sum}</th>
                <th className="px-3 py-2 font-medium">{tx.status}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100 dark:divide-gray-800">
              {list.map(r => (
                <tr key={r.line} className={cn(!r.entry && 'bg-red-50/40 dark:bg-red-950/20', r.entry && r.duplicate && !includeDup && 'opacity-60')}>
                  <td className="px-3 py-1.5 tabular-nums text-gray-400">{r.line}</td>
                  <td className="px-3 py-1.5 tabular-nums text-gray-700 dark:text-gray-300">{r.date || '—'}</td>
                  <td className="px-3 py-1.5 text-gray-700 dark:text-gray-300">{r.supplierName || (r.entry && fileSupplier?.name) || '—'}</td>
                  <td className="px-3 py-1.5 text-gray-900 dark:text-gray-100">{r.productName || '—'}</td>
                  <td className="px-3 py-1.5 text-right tabular-nums">{Number.isFinite(r.qty) ? formatQty(r.qty) : '—'}</td>
                  <td className="px-3 py-1.5 text-right tabular-nums">{Number.isFinite(r.price) ? formatPrice(r.price) : '—'}</td>
                  <td className="px-3 py-1.5 text-right tabular-nums">{Number.isFinite(r.qty * r.price) ? formatPrice(r.qty * r.price) : '—'}</td>
                  <td className="px-3 py-1.5">{statusOf(r)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {needsSupplier && (
          <div className="flex flex-wrap items-center gap-3">
            <span className="text-sm text-gray-700 dark:text-gray-300">{tx.fileSupplier}</span>
            <div className="w-72">
              <SearchSelect
                options={[{ value: '', label: tx.none }, ...suppliers.filter(s => s.isActive).map(s => ({ value: s.id, label: s.name }))]}
                value={fileSupplierId}
                onChange={setFileSupplierId}
                placeholder={tx.none}
              />
            </div>
          </div>
        )}
        {dups.length > 0 && (
          <label className="flex items-center justify-between gap-3 rounded-lg border border-gray-100 dark:border-gray-800 px-3 py-2">
            <span className="text-sm text-gray-700 dark:text-gray-300">{tx.includeDup} ({dups.length})</span>
            <Switch checked={includeDup} onCheckedChange={setIncludeDup} />
          </label>
        )}
        <DialogFooter className="sm:justify-between">
          <button type="button" onClick={() => { void downloadKirimTemplate() }} className="inline-flex items-center gap-1.5 text-sm text-gray-600 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100 transition-colors">
            <Download className="h-4 w-4" /> {tx.template}
          </button>
          <div className="flex items-center gap-2">
            <Button variant="outline" disabled={saving} onClick={() => { reset(); onCancel() }}>{tx.cancel}</Button>
            <Button disabled={saving || toSave.length === 0} loading={saving}
              onClick={() => { onSave(entriesToSave()); reset() }}>
              {toSave.length ? `${tx.save} (${toSave.length})` : tx.nothing}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
