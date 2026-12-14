'use client'

// Clients list tools (admin): group processing -> dist_bulk_clients(p_ids, p_data
// with only the ticked keys) and Excel import -> dist_import_clients(p_rows).

import { useRef, useState, type ReactNode } from 'react'
import { FileSpreadsheet, Loader2, Upload } from 'lucide-react'
import { toast } from '@/lib/toast'
import { cn } from '@/lib/utils'
import { createClient } from '@/lib/supabase/client'
import { db } from '@/lib/distribution'
import { useDict, useDistError } from '@/lib/dist/i18n'
import { Modal, NumField, Select, btnOutline, btnPrimary, exportXlsx, readXlsx, thCls, tdCls, type DistRefs } from '@/components/distribution/kit'
import { DayPicker } from '@/components/distribution/DayPicker'
import { S } from './strings'
import { toNumber } from './data'

type BulkKey = 'agent_id' | 'expeditor_id' | 'territory_id' | 'category_id' | 'price_type_id' | 'visit_days' | 'credit_limit' | 'is_active'

export function BulkDialog({ open, onClose, onDone, ids, refs }: {
  open: boolean; onClose: () => void; onDone: () => void; ids: string[]
  refs: Pick<DistRefs, 'staff' | 'territories' | 'categories' | 'priceTypes'>
}) {
  const d = useDict(S)
  const err = useDistError()
  const [on, setOn] = useState<Set<BulkKey>>(new Set())
  const [v, setV] = useState({ agent_id: '', expeditor_id: '', territory_id: '', category_id: '', price_type_id: '', visit_days: [] as number[], credit_limit: null as number | null, is_active: 'true' })
  const [saving, setSaving] = useState(false)
  const toggle = (k: BulkKey, val?: boolean) => setOn(prev => { const n = new Set(prev); if (val ?? !n.has(k)) n.add(k); else n.delete(k); return n })
  const setVal = <K extends keyof typeof v>(k: K, val: (typeof v)[K]) => { setV(p => ({ ...p, [k]: val })); toggle(k as BulkKey, true) }

  async function apply() {
    if (on.size === 0) return
    const p_data: Record<string, unknown> = {}
    for (const k of on) {
      if (k === 'visit_days') p_data[k] = v.visit_days
      else if (k === 'credit_limit') p_data[k] = v.credit_limit
      else if (k === 'is_active') p_data[k] = v.is_active === 'true'
      else p_data[k] = v[k] || null
    }
    setSaving(true)
    const { data, error } = await db(createClient()).rpc('dist_bulk_clients', { p_ids: ids, p_data })
    setSaving(false)
    if (error) { toast.error(err(error)); return }
    toast.success(d.bulkDone.replace('{n}', String(data ?? 0)))
    onDone()
  }

  const row = (k: BulkKey, label: string, control: ReactNode) => (
    <div className="grid grid-cols-[1.25rem_8.5rem_1fr] items-center gap-2">
      <input type="checkbox" checked={on.has(k)} onChange={() => toggle(k)} className="h-4 w-4 accent-slate-900 dark:accent-gray-100" aria-label={label} />
      <span className={cn('text-sm', on.has(k) ? 'text-gray-900 dark:text-gray-100' : 'text-gray-500 dark:text-gray-400')}>{label}</span>
      <div className="min-w-0">{control}</div>
    </div>
  )
  const opts = (rows: { id: string; name: string; isActive: boolean }[]) => rows.filter(r => r.isActive).map(r => ({ value: r.id, label: r.name }))

  return (
    <Modal open={open} onClose={onClose} title={d.bulkTitle.replace('{n}', String(ids.length))}
      footer={<>
        <button type="button" className={btnOutline} onClick={onClose}>{d.cancel}</button>
        <button type="button" className={btnPrimary} onClick={apply} disabled={saving || on.size === 0}>{saving && <Loader2 className="h-4 w-4 animate-spin" />}{d.apply}</button>
      </>}>
      <p className="mb-3 text-xs text-gray-500 dark:text-gray-400">{d.bulkHint}</p>
      <div className="space-y-2.5">
        {row('agent_id', d.agent, <Select value={v.agent_id} onChange={x => setVal('agent_id', x)} placeholder={d.none} options={refs.staff.filter(s => s.isAgent).map(s => ({ value: s.userId, label: s.fullName }))} />)}
        {row('expeditor_id', d.expeditor, <Select value={v.expeditor_id} onChange={x => setVal('expeditor_id', x)} placeholder={d.none} options={refs.staff.filter(s => s.isExpeditor).map(s => ({ value: s.userId, label: s.fullName }))} />)}
        {row('territory_id', d.territory, <Select value={v.territory_id} onChange={x => setVal('territory_id', x)} placeholder={d.none} options={opts(refs.territories)} />)}
        {row('category_id', d.category, <Select value={v.category_id} onChange={x => setVal('category_id', x)} placeholder={d.none} options={opts(refs.categories)} />)}
        {row('price_type_id', d.priceType, <Select value={v.price_type_id} onChange={x => setVal('price_type_id', x)} placeholder={d.none} options={refs.priceTypes.filter(p => p.kind === 'sale' && p.isActive).map(p => ({ value: p.id, label: p.name }))} />)}
        {row('visit_days', d.visitDays, <DayPicker value={v.visit_days} onChange={x => setVal('visit_days', x)} />)}
        {row('credit_limit', d.creditLimit, <NumField value={v.credit_limit} onChange={x => setVal('credit_limit', x === null ? null : Math.max(0, x))} placeholder={d.noLimit} />)}
        {row('is_active', d.status, <Select value={v.is_active} onChange={x => setVal('is_active', x)} options={[{ value: 'true', label: d.active }, { value: 'false', label: d.inactive }]} />)}
      </div>
    </Modal>
  )
}

const IMPORT_COLS = ['name', 'phone', 'address', 'legal_name', 'inn', 'territory', 'category', 'agent', 'lat', 'lng', 'opening_balance'] as const

export function downloadImportTemplate() {
  exportXlsx('mijozlar_shablon', [{
    name: 'clients',
    rows: [{ name: 'Baraka market', phone: '+998901234567', address: 'Chilonzor 5-kvartal', legal_name: 'Baraka MChJ', inn: '301234567', territory: 'Chilonzor', category: 'Market', agent: 'agent1', lat: 41.2856, lng: 69.2034, opening_balance: 0 }],
  }])
}

type Skipped = { row: Record<string, unknown>; reason: string }

export function ImportDialog({ open, onClose, onDone }: { open: boolean; onClose: () => void; onDone: () => void }) {
  const d = useDict(S)
  const err = useDistError()
  const fileRef = useRef<HTMLInputElement>(null)
  const [rows, setRows] = useState<Record<string, string | number | null>[]>([])
  const [fileName, setFileName] = useState('')
  const [running, setRunning] = useState(false)
  const [result, setResult] = useState<{ created: number; skipped: Skipped[] } | null>(null)

  async function pick(file: File | undefined) {
    if (!file) return
    setResult(null)
    setFileName(file.name)
    const raw = await readXlsx(file)
    // Header names: case-insensitive, spaces -> underscores. Numbers are cleaned
    // here because a non-numeric opening_balance would abort the whole RPC.
    const out = raw.map(r => {
      const norm: Record<string, unknown> = {}
      for (const [k, val] of Object.entries(r)) norm[k.trim().toLowerCase().replace(/\s+/g, '_')] = val
      const o: Record<string, string | number | null> = {}
      for (const c of IMPORT_COLS) {
        const val = norm[c]
        if (c === 'lat' || c === 'lng' || c === 'opening_balance') o[c] = toNumber(val)
        else o[c] = val === undefined || val === null ? '' : String(val).trim()
      }
      return o
    }).filter(o => Object.values(o).some(x => x !== '' && x !== null))
    setRows(out)
  }

  async function run() {
    if (rows.length === 0) return
    setRunning(true)
    let created = 0
    const skipped: Skipped[] = []
    for (let i = 0; i < rows.length; i += 5000) {
      const { data, error } = await db(createClient()).rpc('dist_import_clients', { p_rows: rows.slice(i, i + 5000) })
      if (error) { setRunning(false); toast.error(err(error)); return }
      const r = data as { created: number; skipped: Skipped[] }
      created += r.created
      skipped.push(...(r.skipped ?? []))
    }
    setRunning(false)
    setResult({ created, skipped })
    if (created > 0) onDone()
  }

  const reasonText = (r: string) => (r === 'name' ? d.reasonName : r === 'duplicate' ? d.reasonDuplicate : d.reasonInvalid)

  return (
    <Modal open={open} onClose={onClose} size="lg" title={d.importTitle}
      footer={<>
        <button type="button" className={btnOutline} onClick={onClose}>{d.close}</button>
        {!result && <button type="button" className={btnPrimary} onClick={run} disabled={running || rows.length === 0}>{running && <Loader2 className="h-4 w-4 animate-spin" />}{d.runImport}</button>}
      </>}>
      <div className="space-y-3">
        <p className="text-sm text-gray-600 dark:text-gray-400">{d.importHint}</p>
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className={btnOutline} onClick={downloadImportTemplate}><FileSpreadsheet className="h-4 w-4" />{d.template}</button>
          <button type="button" className={btnOutline} onClick={() => fileRef.current?.click()}><Upload className="h-4 w-4" />{d.chooseFile}</button>
          <input ref={fileRef} type="file" accept=".xlsx,.xls,.csv" className="hidden" onChange={e => { void pick(e.target.files?.[0]); e.target.value = '' }} />
          {fileName && <span className="text-sm text-gray-500 dark:text-gray-400">{fileName} · {d.rowsRead.replace('{n}', String(rows.length))}</span>}
        </div>
        {result && (
          <div className="space-y-2">
            <div className="flex gap-4 text-sm">
              <span className="text-emerald-600 dark:text-emerald-400">{d.created}: <b>{result.created}</b></span>
              <span className={result.skipped.length ? 'text-amber-600 dark:text-amber-400' : 'text-gray-500 dark:text-gray-400'}>{d.skipped}: <b>{result.skipped.length}</b></span>
            </div>
            {result.skipped.length > 0 && (
              <div className="max-h-72 overflow-auto rounded-lg border border-gray-100 dark:border-gray-800">
                <table className="w-full">
                  <thead><tr><th className={thCls}>{d.name}</th><th className={thCls}>{d.phone}</th><th className={thCls}>{d.reason}</th></tr></thead>
                  <tbody>
                    {result.skipped.map((s, i) => (
                      <tr key={i}>
                        <td className={tdCls}>{String(s.row?.name ?? '') || '—'}</td>
                        <td className={tdCls}>{String(s.row?.phone ?? '') || '—'}</td>
                        <td className={tdCls}>{reasonText(s.reason)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </div>
    </Modal>
  )
}
