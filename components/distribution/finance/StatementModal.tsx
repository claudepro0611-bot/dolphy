'use client'

// Akt sverka (client statement) for a period: opening, every ledger entry with
// a running balance, closing. Print + Excel.

import { useCallback, useEffect, useMemo, useState } from 'react'
import { Printer } from 'lucide-react'
import { toast } from '@/lib/toast'
import { createClient } from '@/lib/supabase/client'
import { useDict, useDistError } from '@/lib/dist/i18n'
import { db, fmtMoney, tashkentToday, type DistClient } from '@/lib/distribution'
import { DateRange, Empty, Modal, btnOutline, exportXlsx, tdCls, thCls } from '@/components/distribution/kit'
import { ExcelButton, fmtDate, monthStart, n, useFin } from './common'

const D = {
  uz: {
    title: 'Akt sverka', date: 'Sana', doc: 'Hujjat', debit: 'Debet (qarz +)', credit: 'Kredit (qarz −)', balance: 'Qoldiq',
    opening: 'Davr boshiga qoldiq', closing: 'Davr oxiriga qoldiq', turnover: 'Davr aylanmasi', print: 'Chop etish', empty: "Davrda harakat yo'q",
    opening_k: "Boshlang'ich qoldiq", shipment: 'Sotuv', return: 'Qaytarish', payment: "To'lov", reversal: 'Storno', adjust: "To'g'rilash",
    order: 'buyurtma', pay: "to'lov", owes: 'Mijoz qarzi', advance: 'Mijoz avansi', client: 'Mijoz', period: 'Davr',
  },
  ru: {
    title: 'Акт сверки', date: 'Дата', doc: 'Документ', debit: 'Дебет (долг +)', credit: 'Кредит (долг −)', balance: 'Остаток',
    opening: 'Сальдо на начало', closing: 'Сальдо на конец', turnover: 'Обороты за период', print: 'Печать', empty: 'Нет движений за период',
    opening_k: 'Начальный остаток', shipment: 'Продажа', return: 'Возврат', payment: 'Оплата', reversal: 'Сторно', adjust: 'Корректировка',
    order: 'заказ', pay: 'оплата', owes: 'Долг клиента', advance: 'Аванс клиента', client: 'Клиент', period: 'Период',
  },
  en: {
    title: 'Reconciliation statement', date: 'Date', doc: 'Document', debit: 'Debit (debt +)', credit: 'Credit (debt −)', balance: 'Balance',
    opening: 'Opening balance', closing: 'Closing balance', turnover: 'Period turnover', print: 'Print', empty: 'No entries in the period',
    opening_k: 'Opening balance', shipment: 'Sale', return: 'Return', payment: 'Payment', reversal: 'Reversal', adjust: 'Adjustment',
    order: 'order', pay: 'payment', owes: 'Client owes', advance: 'Client advance', client: 'Client', period: 'Period',
  },
} as const

interface Row {
  date: string; kind: 'opening' | 'shipment' | 'return' | 'payment' | 'reversal' | 'adjust'; amount: number; note: string | null
  order_number: number | null; payment_number: number | null; method: string | null
}

const esc = (s: string) => s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c] as string))

export function StatementModal({ client, onClose, firmName }: { client: DistClient | null; onClose: () => void; firmName?: string }) {
  const d = useDict(D)
  const f = useFin()
  const err = useDistError()
  const [from, setFrom] = useState(monthStart(tashkentToday()))
  const [to, setTo] = useState(tashkentToday())
  const [data, setData] = useState<{ opening: number; closing: number; rows: Row[] } | null>(null)
  const [loading, setLoading] = useState(false)

  const load = useCallback(async () => {
    if (!client) return
    setLoading(true)
    const { data: r, error } = await db(createClient()).rpc('dist_client_statement', { p_client: client.id, p_from: from, p_to: to })
    setLoading(false)
    if (error) { toast.error(err(error)); setData(null); return }
    const j = r as { opening: number; closing: number; rows: Row[] }
    setData({ opening: n(j.opening), closing: n(j.closing), rows: (j.rows ?? []).map(x => ({ ...x, amount: n(x.amount) })) })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, from, to])
  useEffect(() => { void load() }, [load])

  const lines = useMemo(() => {
    if (!data) return []
    let run = data.opening
    return data.rows.map(r => {
      run += r.amount
      const k = r.kind === 'opening' ? d.opening_k : d[r.kind]
      const doc = r.order_number ? `${k} · ${d.order} #${r.order_number}` : r.payment_number ? `${k} · ${d.pay} #${r.payment_number}${r.method ? ` (${f[r.method as 'cash'] ?? r.method})` : ''}` : k
      return { ...r, doc: r.note && !r.order_number && !r.payment_number ? `${doc} — ${r.note}` : doc, debit: r.amount > 0 ? r.amount : 0, credit: r.amount < 0 ? -r.amount : 0, run }
    })
  }, [data, d, f])
  const totDebit = lines.reduce((s, r) => s + r.debit, 0)
  const totCredit = lines.reduce((s, r) => s + r.credit, 0)

  function excel() {
    if (!client || !data) return
    exportXlsx(`akt-sverka-${client.number}-${from}-${to}`, [{
      name: d.title,
      rows: [
        { [d.date]: fmtDate(from), [d.doc]: d.opening, [d.debit]: null, [d.credit]: null, [d.balance]: data.opening },
        ...lines.map(r => ({ [d.date]: fmtDate(r.date), [d.doc]: r.doc, [d.debit]: r.debit || null, [d.credit]: r.credit || null, [d.balance]: r.run })),
        { [d.date]: '', [d.doc]: d.turnover, [d.debit]: totDebit, [d.credit]: totCredit, [d.balance]: null },
        { [d.date]: fmtDate(to), [d.doc]: d.closing, [d.debit]: null, [d.credit]: null, [d.balance]: data.closing },
      ],
    }])
  }

  function print() {
    if (!client || !data) return
    const w = window.open('', '_blank', 'width=900,height=700')
    if (!w) return
    const tr = (cells: string[], bold = false) => `<tr${bold ? ' style="font-weight:600;background:#f5f5f5"' : ''}>${cells.map((c, i) => `<td${i >= 2 ? ' class="r"' : ''}>${c}</td>`).join('')}</tr>`
    w.document.write(`<!doctype html><html><head><meta charset="utf-8"><title>${esc(d.title)} — ${esc(client.name)}</title>
<style>body{font-family:Arial,sans-serif;font-size:12px;margin:24px;color:#111}h1{font-size:18px;margin:0 0 4px}table{width:100%;border-collapse:collapse;margin-top:12px}
td,th{border:1px solid #bbb;padding:4px 6px;text-align:left}th{background:#eee}.r{text-align:right;white-space:nowrap}.sig{display:flex;justify-content:space-between;margin-top:40px}</style></head><body>
<h1>${esc(d.title)}</h1>
<div>${esc(d.client)}: <b>${esc(client.name)}</b>${client.legalName ? ` (${esc(client.legalName)})` : ''}${client.inn ? ` · INN ${esc(client.inn)}` : ''}</div>
<div>${esc(d.period)}: ${fmtDate(from)} — ${fmtDate(to)}${firmName ? ` · ${esc(firmName)}` : ''}</div>
<table><thead><tr><th>${esc(d.date)}</th><th>${esc(d.doc)}</th><th class="r">${esc(d.debit)}</th><th class="r">${esc(d.credit)}</th><th class="r">${esc(d.balance)}</th></tr></thead><tbody>
${tr([fmtDate(from), esc(d.opening), '', '', fmtMoney(data.opening)], true)}
${lines.map(r => tr([fmtDate(r.date), esc(r.doc), r.debit ? fmtMoney(r.debit) : '', r.credit ? fmtMoney(r.credit) : '', fmtMoney(r.run)])).join('')}
${tr(['', esc(d.turnover), fmtMoney(totDebit), fmtMoney(totCredit), ''], true)}
${tr([fmtDate(to), esc(d.closing), '', '', fmtMoney(data.closing)], true)}
</tbody></table>
<p>${esc(data.closing >= 0 ? d.owes : d.advance)}: <b>${fmtMoney(Math.abs(data.closing))}</b></p>
<div class="sig"><div>__________________ ${firmName ? esc(firmName) : ''}</div><div>__________________ ${esc(client.name)}</div></div>
<script>window.onload=function(){window.print()}</script></body></html>`)
    w.document.close()
  }

  return (
    <Modal open={!!client} onClose={onClose} size="lg" title={<>{d.title}{client ? ` — ${client.name}` : ''}</>}
      footer={<>
        <button type="button" className={btnOutline} onClick={onClose}>{f.close}</button>
        <button type="button" className={btnOutline} onClick={print} disabled={!data}><Printer className="h-4 w-4" />{d.print}</button>
        <ExcelButton onClick={excel} disabled={!data} />
      </>}>
      <div className="mb-3"><DateRange from={from} to={to} onChange={(a, b) => { setFrom(a); setTo(b) }} /></div>
      {loading && !data ? <Empty text="…" /> : data && (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[560px]">
            <thead><tr>
              <th className={thCls}>{d.date}</th><th className={thCls}>{d.doc}</th>
              <th className={`${thCls} text-right`}>{d.debit}</th><th className={`${thCls} text-right`}>{d.credit}</th><th className={`${thCls} text-right`}>{d.balance}</th>
            </tr></thead>
            <tbody>
              <tr className="bg-gray-50 dark:bg-gray-800/50 font-medium">
                <td className={tdCls}>{fmtDate(from)}</td><td className={tdCls}>{d.opening}</td><td className={tdCls} /><td className={tdCls} />
                <td className={`${tdCls} text-right tabular-nums`}>{fmtMoney(data.opening)}</td>
              </tr>
              {lines.length === 0 && <tr><td colSpan={5} className={`${tdCls} text-center text-gray-400`}>{d.empty}</td></tr>}
              {lines.map((r, i) => (
                <tr key={i}>
                  <td className={`${tdCls} whitespace-nowrap`}>{fmtDate(r.date)}</td>
                  <td className={tdCls}>{r.doc}</td>
                  <td className={`${tdCls} text-right tabular-nums`}>{r.debit ? fmtMoney(r.debit) : ''}</td>
                  <td className={`${tdCls} text-right tabular-nums text-emerald-700 dark:text-emerald-400`}>{r.credit ? fmtMoney(r.credit) : ''}</td>
                  <td className={`${tdCls} text-right tabular-nums`}>{fmtMoney(r.run)}</td>
                </tr>
              ))}
              <tr className="bg-gray-50 dark:bg-gray-800/50 font-medium">
                <td className={tdCls} /><td className={tdCls}>{d.turnover}</td>
                <td className={`${tdCls} text-right tabular-nums`}>{fmtMoney(totDebit)}</td><td className={`${tdCls} text-right tabular-nums`}>{fmtMoney(totCredit)}</td><td className={tdCls} />
              </tr>
              <tr className="bg-gray-50 dark:bg-gray-800/50 font-semibold">
                <td className={tdCls}>{fmtDate(to)}</td><td className={tdCls}>{d.closing}</td><td className={tdCls} /><td className={tdCls} />
                <td className={`${tdCls} text-right tabular-nums ${data.closing > 0 ? 'text-red-600 dark:text-red-400' : ''}`}>{fmtMoney(data.closing)}</td>
              </tr>
            </tbody>
          </table>
        </div>
      )}
    </Modal>
  )
}
