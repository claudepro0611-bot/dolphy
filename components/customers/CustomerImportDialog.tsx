'use client'

// Mijozlar -> Excel import. Template: Mijoz | Holati | Telefon | Boshlang'ich qoldiq.
// Preview in the browser, then one import_customers call (migration
// 20261126000002): duplicates and negative balances are skipped server-side.

import { useBaseCurrency } from '@/lib/currency/base'
import { useEffect, useRef, useState } from 'react'
import { Download, FileSpreadsheet, Loader2, Upload } from 'lucide-react'
import { toast } from '@/lib/toast'
import { createClient } from '@/lib/supabase/client'
import { untypedRpc } from '@/lib/approvals'
import { useSession } from '@/lib/session/SessionContext'
import { useIsMultiBranch, useWriteBranchId } from '@/lib/session/useBranch'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { SearchSelect } from '@/components/ui/SearchSelect'
import { BranchSelect } from '@/components/filiallar/BranchSelect'
import { cn } from '@/lib/utils'

interface Row { name: string; active: boolean; phone: string; balance: number; error?: string }
interface Result { created: number; skipped: { row: number; name: string; reason: string }[]; opening_total: number }

const NO_LIST = '__none__'
const REASON: Record<string, string> = { duplicate: 'mavjud mijoz (nom yoki telefon)', no_name: 'nomi yo\'q', negative_balance: 'manfiy qoldiq (avans) — qo\'lda kiriting' }
const norm = (s: unknown) => String(s ?? '').toLowerCase().replace(/[‘’ʻʼ`´]/g, "'").replace(/\s+/g, ' ').trim()
const toNum = (v: unknown) => {
  if (typeof v === 'number') return v
  const s = String(v ?? '').replace(/[\s ]/g, '').replace(',', '.')
  return s === '' ? 0 : Number(s)
}
const isInactive = (v: unknown) => /^(nofaol|noaktiv|faol emas|aktiv emas|inactive|неактив)/i.test(norm(v))

function parseSheet(rows: unknown[][]): Row[] {
  // Header row: the first row that has "mijoz" or "telefon".
  const h = rows.findIndex(r => r.some(c => /mijoz|telefon/.test(norm(c))))
  const head = (h >= 0 ? rows[h] : ['mijoz', 'holati', 'telefon', "boshlang'ich qoldiq"]).map(norm)
  const col = (re: RegExp, fallback: number) => { const i = head.findIndex(c => re.test(c)); return i >= 0 ? i : fallback }
  const cName = col(/mijoz|nomi|name/, 0)
  const cStatus = col(/holat|status/, 1)
  const cPhone = col(/telefon|phone/, 2)
  const cBal = col(/qoldiq|balans|qarz/, 3)
  return rows.slice(h + 1)
    .filter(r => r.some(c => String(c ?? '').trim() !== ''))
    .map(r => {
      const balance = toNum(r[cBal])
      const name = String(r[cName] ?? '').trim()
      return {
        name,
        active: !isInactive(r[cStatus]),
        phone: String(r[cPhone] ?? '').trim(),
        balance: Number.isFinite(balance) ? Math.round(balance * 100) / 100 : 0,
        error: !name ? 'Nomi yo\'q' : !Number.isFinite(balance) ? 'Qoldiq son emas' : balance < 0 ? 'Manfiy qoldiq o\'tkazib yuboriladi' : undefined,
      }
    })
}

export function CustomerImportDialog({ open, onOpenChange, onDone }: { open: boolean; onOpenChange: (o: boolean) => void; onDone?: () => void }) {
  const usdFirm = useBaseCurrency() === 'USD'
  const { branches, canSeeAllBranches, activeBranchId } = useSession()
  const multiBranch = useIsMultiBranch()
  const writeBranchId = useWriteBranchId()
  const showBranch = multiBranch && canSeeAllBranches && activeBranchId === null
  const [pickedBranch, setPickedBranch] = useState<string | null>(null)
  const branchId = showBranch ? (pickedBranch ?? writeBranchId) : writeBranchId
  const [rows, setRows] = useState<Row[]>([])
  const [fileName, setFileName] = useState('')
  const [lists, setLists] = useState<{ id: string; name: string }[]>([])
  const [listId, setListId] = useState(NO_LIST)
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<Result | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (!open) return
    setRows([]); setFileName(''); setResult(null)
    createClient().from('price_lists').select('id, name, is_active').order('created_at').then(({ data }) => {
      const active = ((data ?? []) as { id: string; name: string; is_active: boolean }[]).filter(l => l.is_active)
      setLists(active)
      setListId(active.find(l => /^(sotuv|продаж|sale)/i.test(l.name.trim()))?.id ?? NO_LIST)
    })
  }, [open])

  async function downloadTemplate() {
    const XLSX = await import('xlsx')
    const ws = XLSX.utils.aoa_to_sheet([
      ['Mijoz', 'Holati', 'Telefon', "Boshlang'ich qoldiq"],
      ["'LYUBIMIYE PIROJKI' MCHJ", 'Aktiv', '+998 97 016-76-96', 500000],
      ['"21-ASR SHASHLIK" OK', 'Aktiv', '+998 93 167-33-33', 1700000],
      ['"ABDURAXIM OTA TRADING" OK', 'Nofaol', '+998 94 313-33-54', 0],
    ])
    ws['!cols'] = [{ wch: 36 }, { wch: 10 }, { wch: 20 }, { wch: 20 }]
    const wb = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(wb, ws, 'Mijozlar')
    XLSX.writeFile(wb, 'mijozlar_shablon.xlsx')
  }

  async function readFile(f: File) {
    try {
      const XLSX = await import('xlsx')
      const wb = XLSX.read(await f.arrayBuffer(), { type: 'array' })
      const data = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[wb.SheetNames[0]], { header: 1, defval: '', raw: true })
      const parsed = parseSheet(data)
      setRows(parsed)
      setFileName(f.name)
      setResult(null)
      if (parsed.length === 0) toast.error('Faylda mijoz topilmadi')
    } catch {
      toast.error("Faylni o'qib bo'lmadi")
    }
  }

  const valid = rows.filter(r => !r.error)

  async function runImport() {
    if (valid.length === 0) return
    setBusy(true)
    const { data, error } = await untypedRpc(createClient(), 'import_customers', {
      p_rows: valid.map(r => ({ name: r.name, phone: r.phone, active: r.active, balance: r.balance })),
      p_branch_id: branchId ?? null,
      p_price_list_id: listId === NO_LIST ? null : listId,
    })
    setBusy(false)
    if (error) {
      toast.error(error.message?.includes('debt_forbidden') ? "Boshlang'ich qoldiq kiritishga huquqingiz yo'q" : error.message?.includes('forbidden') ? "Huquq yo'q" : `Xatolik: ${error.message}`)
      return
    }
    const res = data as Result
    setResult(res)
    toast.success(`${res.created} ta mijoz qo'shildi`)
    onDone?.()
  }

  const total = valid.reduce((s, r) => s + r.balance, 0)

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-3xl">
        <DialogHeader><DialogTitle>Mijozlarni Excel&apos;dan import qilish</DialogTitle></DialogHeader>
        <div className="space-y-4 text-sm">
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" onClick={() => { void downloadTemplate() }}
              className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-gray-200 dark:border-gray-700 px-3 font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800">
              <Download className="h-4 w-4 text-gray-400" /> Shablonni yuklab olish
            </button>
            <span className="text-[12px] text-gray-400">Ustunlar: Mijoz · Holati (Aktiv / Nofaol) · Telefon · Boshlang&apos;ich qoldiq</span>
          </div>

          <div onClick={() => fileRef.current?.click()} role="button" tabIndex={0}
            onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileRef.current?.click() } }}
            onDragOver={e => e.preventDefault()}
            onDrop={e => { e.preventDefault(); const f = e.dataTransfer.files?.[0]; if (f) void readFile(f) }}
            className="flex cursor-pointer items-center justify-center gap-2 rounded-lg border border-dashed border-gray-300 dark:border-gray-700 px-4 py-5 text-gray-600 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-800/50">
            <FileSpreadsheet className="h-5 w-5 text-gray-400" />
            {fileName ? <span><b>{fileName}</b> — {rows.length} qator. Boshqa fayl tanlash uchun bosing</span> : "Excel faylni shu yerga tashlang yoki tanlash uchun bosing"}
            <input ref={fileRef} type="file" accept=".xlsx,.xls,.csv" className="hidden" onChange={e => { const f = e.target.files?.[0]; if (f) void readFile(f); e.target.value = '' }} />
          </div>

          {rows.length > 0 && (
            <>
              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <span className="mb-1 block text-[13px] font-medium text-gray-700 dark:text-gray-300">Narxlar ro&apos;yxati (hammasiga)</span>
                  <SearchSelect options={[{ value: NO_LIST, label: "Narxlar ro'yxatisiz (sotuv narxi)" }, ...lists.map(l => ({ value: l.id, label: l.name }))]}
                    value={listId} onChange={v => setListId(v || NO_LIST)} placeholder="Narxlar ro'yxati" />
                </div>
                {showBranch && <BranchSelect value={branchId ?? ''} onChange={setPickedBranch} options={branches.filter(b => b.isActive)} allBranches={branches} />}
              </div>

              <div className="max-h-[45vh] overflow-auto rounded-lg border border-gray-100 dark:border-gray-800">
                <table className="w-full text-[13px]">
                  <thead className="sticky top-0 bg-gray-50 dark:bg-gray-800">
                    <tr className="text-left text-gray-500 dark:text-gray-400">
                      <th className="px-3 py-2 font-medium">#</th>
                      <th className="px-3 py-2 font-medium">Mijoz</th>
                      <th className="px-3 py-2 font-medium">Holati</th>
                      <th className="px-3 py-2 font-medium">Telefon</th>
                      <th className="px-3 py-2 text-right font-medium">Boshlang&apos;ich qoldiq</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((r, i) => (
                      <tr key={i} className={cn('border-t border-gray-100 dark:border-gray-800', r.error && 'bg-red-50/60 dark:bg-red-500/5')}>
                        <td className="px-3 py-1.5 tabular-nums text-gray-400">{i + 1}</td>
                        <td className="px-3 py-1.5 text-gray-900 dark:text-gray-100">{r.name || '—'}{r.error && <span className="block text-[11.5px] text-red-600">{r.error}</span>}</td>
                        <td className="px-3 py-1.5">{r.active ? 'Aktiv' : 'Nofaol'}</td>
                        <td className="px-3 py-1.5 tabular-nums text-gray-600 dark:text-gray-400">{r.phone || '—'}</td>
                        <td className="px-3 py-1.5 text-right tabular-nums">{r.balance ? r.balance.toLocaleString('ru-RU') : '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <p className="text-[12.5px] text-gray-500">
                Import qilinadi: <b>{valid.length}</b> ta · boshlang&apos;ich qoldiq jami <b className="tabular-nums">{total.toLocaleString('ru-RU')} {usdFirm ? '$' : "so'm"}</b> (mijozlar qarzi sifatida).
                Nomi yoki telefoni mavjud mijozlar o&apos;tkazib yuboriladi.
              </p>
            </>
          )}

          {result && (
            <div className="rounded-lg border border-gray-100 dark:border-gray-800 p-3">
              <p className="font-medium text-gray-900 dark:text-gray-100">Qo&apos;shildi: {result.created} ta mijoz · qoldiq {Number(result.opening_total).toLocaleString('ru-RU')} {usdFirm ? '$' : "so'm"}</p>
              {result.skipped.length > 0 && (
                <div className="mt-2 max-h-40 overflow-auto text-[12.5px] text-gray-600 dark:text-gray-400">
                  <p className="mb-1 text-amber-700 dark:text-amber-400">O&apos;tkazib yuborildi: {result.skipped.length} ta</p>
                  {result.skipped.map(s => <p key={s.row}>{s.row}. {s.name || '—'} — {REASON[s.reason] ?? s.reason}</p>)}
                </div>
              )}
            </div>
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>{result ? 'Yopish' : 'Bekor qilish'}</Button>
          {!result && (
            <Button onClick={() => { void runImport() }} disabled={busy || valid.length === 0} className="bg-slate-900 hover:bg-slate-800 text-white">
              {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Upload className="h-4 w-4" />} Import ({valid.length})
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
