'use client'

import { useRef, useState } from 'react'
import { Download, FileSpreadsheet, Upload } from 'lucide-react'
import { createClient } from '@/lib/supabase/client'
import { toast } from '@/lib/toast'
import { useDict, useDistError } from '@/lib/dist/i18n'
import { db } from '@/lib/distribution'
import { Kpi, Modal, btnOutline, btnPrimary, exportXlsx, readXlsx, thCls, tdCls } from '@/components/distribution/kit'
import { cellNum, cellStr } from './shared'

const D = {
  uz: {
    title: 'Exceldan import', step1: "1. Shablonni yuklab oling va to'ldiring", template: 'Shablon', step2: '2. Faylni tanlang',
    choose: 'Fayl tanlash', rows: 'Qatorlar', run: 'Import qilish', created: 'Yaratildi', updated: 'Yangilandi', skipped: "O'tkazib yuborildi",
    reason: 'Sabab', r_name: "Nomi yo'q yoki juda uzun", r_duplicate: "Takroriy kod / nom yoki noto'g'ri qiymat", close: 'Yopish',
    help: "Mahsulot avval kodi, keyin nomi bo'yicha topiladi va yangilanadi; topilmasa yaratiladi. Guruh nomi bo'yicha yaratiladi. sale_price — asosiy sotuv narxiga, purchase_price — asosiy xarid narxiga yoziladi.",
    noRows: "Faylda qator topilmadi", done: 'Import tugadi', badNumber: "Raqam emas — bo'sh qoldirildi",
  },
  ru: {
    title: 'Импорт из Excel', step1: '1. Скачайте и заполните шаблон', template: 'Шаблон', step2: '2. Выберите файл',
    choose: 'Выбрать файл', rows: 'Строк', run: 'Импортировать', created: 'Создано', updated: 'Обновлено', skipped: 'Пропущено',
    reason: 'Причина', r_name: 'Нет названия или слишком длинное', r_duplicate: 'Дубликат кода / названия или неверное значение', close: 'Закрыть',
    help: 'Товар ищется сначала по коду, затем по названию и обновляется; если не найден — создаётся. Группы создаются по названию. sale_price пишется в основной тип цены продажи, purchase_price — в основной тип закупки.',
    noRows: 'В файле нет строк', done: 'Импорт завершён', badNumber: 'Не число — оставлено пустым',
  },
  en: {
    title: 'Import from Excel', step1: '1. Download and fill in the template', template: 'Template', step2: '2. Choose the file',
    choose: 'Choose file', rows: 'Rows', run: 'Import', created: 'Created', updated: 'Updated', skipped: 'Skipped',
    reason: 'Reason', r_name: 'Missing or too long name', r_duplicate: 'Duplicate code / name or invalid value', close: 'Close',
    help: 'A product is matched by code, then by name, and updated; otherwise it is created. Groups are created by name. sale_price goes to the default sale price type, purchase_price to the default purchase price type.',
    noRows: 'No rows in the file', done: 'Import finished', badNumber: 'Not a number — left empty',
  },
} as const

const COLS = ['name', 'code', 'barcode', 'group', 'unit', 'pack_qty', 'weight_kg', 'sale_price', 'purchase_price'] as const
type ImportRow = Record<(typeof COLS)[number], string | number | null>
const NUMERIC = new Set(['pack_qty', 'weight_kg', 'sale_price', 'purchase_price'])

export function downloadProductTemplate() {
  exportXlsx('mahsulotlar_shablon', [{ name: 'products', rows: [
    { name: 'Coca-Cola 1.5 l', code: 'CC15', barcode: '5449000000000', group: 'Ichimliklar', unit: 'dona', pack_qty: 6, weight_kg: 1.6, sale_price: 14000, purchase_price: 12000 },
  ] }])
}

export function ImportModal({ open, onClose, onDone }: { open: boolean; onClose: () => void; onDone: () => void }) {
  const d = useDict(D)
  const errText = useDistError()
  const fileRef = useRef<HTMLInputElement>(null)
  const [rows, setRows] = useState<ImportRow[] | null>(null)
  const [fileName, setFileName] = useState('')
  const [bad, setBad] = useState(0)
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<{ created: number; updated: number; skipped: { row: Record<string, unknown>; reason: string }[] } | null>(null)

  async function onFile(file: File) {
    setResult(null)
    setFileName(file.name)
    const raw = await readXlsx(file)
    let badCount = 0
    const out: ImportRow[] = []
    for (const r of raw) {
      // header names are matched case-insensitively
      const byKey = new Map(Object.entries(r).map(([k, v]) => [k.trim().toLowerCase(), v]))
      const row = {} as ImportRow
      for (const c of COLS) {
        const v = byKey.get(c)
        if (NUMERIC.has(c)) {
          const n = cellNum(v)
          if (n === null && cellStr(v) !== '') badCount++
          row[c] = n
        } else row[c] = cellStr(v)
      }
      if (Object.values(row).some(v => v !== '' && v !== null)) out.push(row)
    }
    setBad(badCount)
    setRows(out)
    if (out.length === 0) toast.error(d.noRows)
  }

  async function run() {
    if (!rows?.length) return
    setBusy(true)
    const { data, error } = await db(createClient()).rpc('dist_import_products', { p_rows: rows })
    setBusy(false)
    if (error) { toast.error(errText(error)); return }
    const res = data as { created: number; updated: number; skipped: { row: Record<string, unknown>; reason: string }[] }
    setResult({ created: Number(res.created ?? 0), updated: Number(res.updated ?? 0), skipped: res.skipped ?? [] })
    toast.success(d.done)
    onDone()
  }

  function close() {
    setRows(null); setResult(null); setFileName(''); setBad(0)
    onClose()
  }

  return (
    <Modal open={open} onClose={close} size="lg" title={d.title}
      footer={<>
        <button type="button" className={btnOutline} onClick={close}>{d.close}</button>
        {!result && <button type="button" className={btnPrimary} disabled={busy || !rows?.length} onClick={() => { void run() }}><Upload className="h-4 w-4" />{d.run}</button>}
      </>}>
      <p className="mb-4 text-sm text-gray-500 dark:text-gray-400">{d.help}</p>
      <div className="space-y-4">
        <div>
          <p className="mb-2 text-sm font-medium text-gray-800 dark:text-gray-200">{d.step1}</p>
          <button type="button" className={btnOutline} onClick={downloadProductTemplate}><Download className="h-4 w-4" />{d.template}</button>
          <p className="mt-1.5 text-xs text-gray-400">{COLS.join(', ')}</p>
        </div>
        <div>
          <p className="mb-2 text-sm font-medium text-gray-800 dark:text-gray-200">{d.step2}</p>
          <input ref={fileRef} type="file" accept=".xlsx,.xls,.csv" className="hidden"
            onChange={e => { const f = e.target.files?.[0]; if (f) void onFile(f); e.target.value = '' }} />
          <div className="flex flex-wrap items-center gap-3">
            <button type="button" className={btnOutline} onClick={() => fileRef.current?.click()}><FileSpreadsheet className="h-4 w-4" />{d.choose}</button>
            {fileName && <span className="text-sm text-gray-600 dark:text-gray-300">{fileName}</span>}
            {rows && <span className="text-sm text-gray-500 dark:text-gray-400">{d.rows}: <b className="tabular-nums">{rows.length}</b></span>}
          </div>
          {bad > 0 && <p className="mt-1.5 text-xs text-amber-600 dark:text-amber-400">{d.badNumber}: {bad}</p>}
        </div>
        {result && (
          <>
            <div className="grid grid-cols-3 gap-3">
              <Kpi label={d.created} value={result.created} tone="green" />
              <Kpi label={d.updated} value={result.updated} />
              <Kpi label={d.skipped} value={result.skipped.length} tone={result.skipped.length ? 'amber' : undefined} />
            </div>
            {result.skipped.length > 0 && (
              <div className="max-h-64 overflow-auto rounded-lg border border-gray-100 dark:border-gray-800">
                <table className="w-full">
                  <thead><tr><th className={thCls}>name</th><th className={thCls}>code</th><th className={thCls}>{d.reason}</th></tr></thead>
                  <tbody>
                    {result.skipped.map((s, i) => (
                      <tr key={i}>
                        <td className={tdCls}>{cellStr(s.row?.name) || '—'}</td>
                        <td className={tdCls}>{cellStr(s.row?.code) || '—'}</td>
                        <td className={tdCls}>{s.reason === 'name' ? d.r_name : d.r_duplicate}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}
      </div>
    </Modal>
  )
}
