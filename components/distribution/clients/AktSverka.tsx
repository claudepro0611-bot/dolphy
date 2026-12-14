'use client'

// /distributsiya/akt-sverka — client reconciliation act, shaped after SD
// "Акт сверки с клиентом": client list with search on the left, the act on the
// right (date, document, debit = debt, credit = payment, running balance,
// comment), whole period by default, agent filter, Excel and print.
// The running balance is shown like SD: negative = the client owes us.

import { Suspense, useCallback, useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import { useRouter, useSearchParams } from 'next/navigation'
import { ExternalLink, FileSpreadsheet, Loader2, Printer, Search } from 'lucide-react'
import { toast } from '@/lib/toast'
import { cn } from '@/lib/utils'
import { createClient } from '@/lib/supabase/client'
import { db, fetchBalances, fetchClients, fmtMoney, tashkentToday, type DistClient } from '@/lib/distribution'
import { useDict, useDistError } from '@/lib/dist/i18n'
import { DateRange, Select, btnOutline, btnPrimary, cardCls, exportXlsx, inputCls, tdCls, thCls, useDistRefs } from '@/components/distribution/kit'
import { S } from './strings'
import type { Statement, StatementRow } from './data'

const D = {
  uz: {
    title: 'Akt sverka', search: 'Qidirish', pick: "Akt sverkani ko'rish uchun mijozni tanlang yoki ro'yxatdan qidiring",
    allAgents: 'Barcha agentlar', allPeriod: 'Butun davr', load: 'Yuklash', debit: 'Debet (qarz)', credit: "Kredit (to'lov)",
    balance: 'Oraliq balans', comment: 'Izoh', total: 'Jami', final: 'Yakuniy qoldiq', owes: 'mijoz qarzi', advance: 'avans',
    writeoff: 'Qarz hisobdan chiqarildi #{n}', cancelPay: "To'lov #{n} bekor qilindi", cancelOrder: 'Buyurtma #{n} bekor qilindi',
    client: 'Mijoz', noClients: "Mijoz topilmadi",
  },
  ru: {
    title: 'Акт сверки', search: 'Поиск', pick: 'Чтобы увидеть акт сверки — выберите клиента или найдите его в списке',
    allAgents: 'Все агенты', allPeriod: 'Весь период', load: 'Загрузить', debit: 'Дебет (долг)', credit: 'Кредит (оплата)',
    balance: 'Промежуточный баланс', comment: 'Комментарий', total: 'Итого', final: 'Итоговый остаток', owes: 'долг клиента', advance: 'аванс',
    writeoff: 'Списание долга #{n}', cancelPay: 'Отмена оплаты #{n}', cancelOrder: 'Отмена заказа #{n}',
    client: 'Клиент', noClients: 'Клиенты не найдены',
  },
  en: {
    title: 'Reconciliation act', search: 'Search', pick: 'Choose a client or find one in the list to see the act',
    allAgents: 'All agents', allPeriod: 'Whole period', load: 'Load', debit: 'Debit (debt)', credit: 'Credit (payment)',
    balance: 'Running balance', comment: 'Comment', total: 'Total', final: 'Final balance', owes: 'client owes', advance: 'advance',
    writeoff: 'Debt written off #{n}', cancelPay: 'Payment #{n} cancelled', cancelOrder: 'Order #{n} cancelled',
    client: 'Client', noClients: 'No clients found',
  },
} as const

const ALL_FROM = '2000-01-01'

function AktInner() {
  const d = useDict(D)
  const s = useDict(S)
  const err = useDistError()
  const router = useRouter()
  const params = useSearchParams()
  const { refs } = useDistRefs(['staff'])
  const [clients, setClients] = useState<DistClient[]>([])
  const [balances, setBalances] = useState<Map<string, number>>(new Map())
  const [q, setQ] = useState('')
  const [agent, setAgent] = useState('')
  const [clientId, setClientId] = useState(params.get('client') ?? '')
  const [allPeriod, setAllPeriod] = useState(true)
  const [range, setRange] = useState({ from: tashkentToday().slice(0, 8) + '01', to: tashkentToday() })
  const [stmt, setStmt] = useState<Statement | null>(null)
  const [loading, setLoading] = useState(false)

  useEffect(() => {
    const sb = createClient()
    Promise.all([fetchClients(sb), fetchBalances(sb)])
      .then(([cs, bs]) => { setClients(cs); setBalances(bs) })
      .catch(e => toast.error(err(e as { message?: string })))
  }, [err])

  const load = useCallback(async (id: string, all: boolean, from: string, to: string) => {
    if (!id) return
    setLoading(true)
    const { data, error } = await db(createClient()).rpc('dist_client_statement', { p_client: id, p_from: all ? ALL_FROM : from, p_to: all ? tashkentToday() : to })
    setLoading(false)
    if (error) { toast.error(err(error)); return }
    const r = data as { opening: number; closing: number; rows: StatementRow[] }
    setStmt({ opening: Number(r.opening), closing: Number(r.closing), rows: (r.rows ?? []).map(x => ({ ...x, amount: Number(x.amount) })) })
  }, [err])

  // Loads the act whenever the client changes (period changes need "Yuklash", like SD).
  useEffect(() => { void load(clientId, allPeriod, range.from, range.to) }, [clientId]) // eslint-disable-line react-hooks/exhaustive-deps

  const agents = useMemo(() => refs.staff.filter(x => x.isAgent), [refs.staff])
  const list = useMemo(() => {
    const t = q.trim().toLowerCase()
    return clients.filter(c => (!agent || c.agentId === agent)
      && (!t || c.name.toLowerCase().includes(t) || c.legalName.toLowerCase().includes(t) || c.phone.includes(t) || String(c.number) === t))
  }, [clients, q, agent])
  const client = clients.find(c => c.id === clientId) ?? null

  function pick(id: string) {
    setClientId(id)
    router.replace(`/distributsiya/akt-sverka?client=${id}`)
  }

  const docLabel = (r: StatementRow): string => {
    const n = String(r.order_number ?? '')
    const p = String(r.payment_number ?? '')
    const method = r.method === 'card' ? s.cardM : r.method === 'transfer' ? s.transfer : s.cash
    switch (r.kind) {
      case 'opening': return s.docOpening
      case 'shipment': return s.docOrder.replace('{n}', n)
      case 'return': return (r.order_type === 'shelf_return' ? s.docShelfReturn : s.docReturn).replace('{n}', n)
      case 'payment': return `${s.docPayment.replace('{n}', p)} (${method})`
      case 'reversal': return r.payment_id ? d.cancelPay.replace('{n}', p) : d.cancelOrder.replace('{n}', n)
      case 'adjust': return r.payment_id ? d.writeoff.replace('{n}', p) : (r.note || s.docAdjust)
      default: return r.note || s.docAdjust
    }
  }
  // SD sign: the balance is negative while the client owes.
  const rows = useMemo(() => {
    if (!stmt) return []
    let run = stmt.opening
    return stmt.rows.map(r => { run += r.amount; return { ...r, bal: -run } })
  }, [stmt])
  const debit = stmt?.rows.reduce((a, r) => a + (r.amount > 0 ? r.amount : 0), 0) ?? 0
  const credit = stmt?.rows.reduce((a, r) => a + (r.amount < 0 ? -r.amount : 0), 0) ?? 0
  const periodLabel = allPeriod ? d.allPeriod : `${range.from} — ${range.to}`
  const comment = (r: StatementRow) => (r.kind === 'opening' || r.kind === 'adjust' || r.kind === 'reversal' ? '' : r.note ?? '')

  function doExport() {
    if (!stmt || !client) return
    exportXlsx(`akt_sverka_${client.number}`, [{
      name: d.title,
      rows: [
        ...(!allPeriod ? [{ [s.date]: range.from, [s.document]: s.openingRow, [d.debit]: null, [d.credit]: null, [d.balance]: -stmt.opening, [d.comment]: '' }] : []),
        ...rows.map(r => ({ [s.date]: r.date, [s.document]: docLabel(r), [d.debit]: r.amount > 0 ? r.amount : null, [d.credit]: r.amount < 0 ? -r.amount : null, [d.balance]: Math.round(r.bal * 100) / 100, [d.comment]: comment(r) })),
        { [s.date]: '', [s.document]: d.total, [d.debit]: debit, [d.credit]: credit, [d.balance]: -stmt.closing, [d.comment]: '' },
      ],
    }])
  }

  function doPrint() {
    if (!stmt || !client) return
    const esc = (x: string) => x.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c] as string))
    const m = (v: number | null) => (v === null ? '' : fmtMoney(v))
    const body = rows.map(r => `<tr><td>${r.date}</td><td>${esc(docLabel(r))}</td><td class="n">${m(r.amount > 0 ? r.amount : null)}</td><td class="n">${m(r.amount < 0 ? -r.amount : null)}</td><td class="n">${m(r.bal)}</td><td>${esc(comment(r))}</td></tr>`).join('')
    const html = `<!doctype html><html><head><meta charset="utf-8"><title>${esc(d.title)} — ${esc(client.name)}</title>
<style>body{font:13px system-ui,sans-serif;margin:24px;color:#111}h1{font-size:18px;margin:0 0 4px}p{margin:0 0 12px;color:#555}table{width:100%;border-collapse:collapse}th,td{border:1px solid #ccc;padding:4px 6px;text-align:left}th{background:#f3f4f6}.n{text-align:right;white-space:nowrap}tfoot td{font-weight:600}.sig{display:flex;justify-content:space-between;margin-top:40px}</style></head><body>
<h1>${esc(d.title)}: ${esc(client.name)}</h1><p>${esc(s.period)}: ${esc(periodLabel)}${client.legalName ? ' · ' + esc(client.legalName) : ''}${client.inn ? ' · ' + esc(s.inn) + ' ' + esc(client.inn) : ''}</p>
<table><thead><tr><th>${esc(s.date)}</th><th>${esc(s.document)}</th><th class="n">${esc(d.debit)}</th><th class="n">${esc(d.credit)}</th><th class="n">${esc(d.balance)}</th><th>${esc(d.comment)}</th></tr></thead>
<tbody>${!allPeriod ? `<tr><td>${range.from}</td><td>${esc(s.openingRow)}</td><td></td><td></td><td class="n">${m(-stmt.opening)}</td><td></td></tr>` : ''}${body}</tbody>
<tfoot><tr><td></td><td>${esc(d.total)}</td><td class="n">${m(debit)}</td><td class="n">${m(credit)}</td><td class="n">${m(-stmt.closing)}</td><td></td></tr></tfoot></table>
<div class="sig"><span>________________</span><span>________________</span></div></body></html>`
    const w = window.open('', '_blank', 'width=900,height=700')
    if (!w) return
    w.document.write(html)
    w.document.close()
    w.focus()
    w.print()
  }

  return (
    <div className="flex h-[calc(100dvh-4rem)] flex-col gap-4 px-4 py-4 sm:px-6 lg:flex-row">
      {/* Client list */}
      <aside className={cn(cardCls, 'flex max-h-72 shrink-0 flex-col overflow-hidden lg:max-h-none lg:w-80')}>
        <div className="space-y-2 border-b border-gray-100 dark:border-gray-800 p-3">
          <div className="relative">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-400" />
            <input value={q} onChange={e => setQ(e.target.value)} placeholder={d.search} className={cn(inputCls, 'pl-9')} />
          </div>
          <Select value={agent} onChange={setAgent} placeholder={d.allAgents} options={agents.map(a => ({ value: a.userId, label: a.fullName }))} />
        </div>
        <div className="flex-1 overflow-y-auto">
          {list.length === 0 && <p className="p-4 text-center text-sm text-gray-400">{d.noClients}</p>}
          {list.map(c => {
            const b = balances.get(c.id) ?? 0
            return (
              <button key={c.id} type="button" onClick={() => pick(c.id)}
                className={cn('flex w-full items-start justify-between gap-2 border-b border-gray-50 dark:border-gray-800/60 px-3 py-2.5 text-left transition-colors',
                  c.id === clientId ? 'bg-primary text-primary-foreground' : 'hover:bg-gray-50 dark:hover:bg-gray-800/50')}>
                <span className="min-w-0">
                  <span className="block truncate text-sm font-semibold">{c.name}</span>
                  <span className={cn('block truncate text-xs', c.id === clientId ? 'text-primary-foreground/80' : 'text-gray-500 dark:text-gray-400')}>{c.legalName || c.phone || `№${c.number}`}</span>
                </span>
                {Math.abs(b) > 0.005 && (
                  <span className={cn('shrink-0 text-xs tabular-nums', c.id === clientId ? '' : b > 0 ? 'text-red-600 dark:text-red-400' : 'text-emerald-600 dark:text-emerald-400')}>{fmtMoney(-b)}</span>
                )}
              </button>
            )
          })}
        </div>
      </aside>

      {/* Act */}
      <section className={cn(cardCls, 'flex min-w-0 flex-1 flex-col overflow-hidden')}>
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-gray-100 dark:border-gray-800 p-4">
          <h1 className="text-xl font-semibold text-gray-900 dark:text-gray-100">
            {d.title}{client && <>: <Link href={`/distributsiya/mijozlar/${client.id}`} className="inline-flex items-center gap-1 underline underline-offset-4 hover:no-underline">{client.name}<ExternalLink className="h-4 w-4" /></Link></>}
          </h1>
          <div className="flex flex-wrap items-center gap-2">
            <label className="inline-flex items-center gap-2 text-sm text-gray-700 dark:text-gray-300">
              <input type="checkbox" checked={allPeriod} onChange={e => setAllPeriod(e.target.checked)} className="h-4 w-4 accent-primary" />{d.allPeriod}
            </label>
            {!allPeriod && <DateRange from={range.from} to={range.to} onChange={(from, to) => setRange({ from, to })} />}
            <button type="button" className={btnPrimary} disabled={!clientId || loading} onClick={() => void load(clientId, allPeriod, range.from, range.to)}>
              {loading && <Loader2 className="h-4 w-4 animate-spin" />}{d.load}
            </button>
          </div>
        </div>

        {!client ? (
          <div className="flex flex-1 items-center justify-center p-8 text-center text-sm text-gray-500 dark:text-gray-400">{d.pick}</div>
        ) : (
          <div className="flex-1 overflow-auto">
            <div className="flex justify-end gap-2 p-3">
              <button type="button" className={btnOutline} onClick={doExport} disabled={!stmt}><FileSpreadsheet className="h-4 w-4" />Excel</button>
              <button type="button" className={btnOutline} onClick={doPrint} disabled={!stmt}><Printer className="h-4 w-4" />{s.print}</button>
            </div>
            <table className="w-full min-w-[760px]">
              <thead><tr>
                <th className={thCls}>{s.date}</th><th className={thCls}>{s.document}</th>
                <th className={cn(thCls, 'text-right')}>{d.debit}</th><th className={cn(thCls, 'text-right')}>{d.credit}</th>
                <th className={cn(thCls, 'text-right')}>{d.balance}</th><th className={thCls}>{d.comment}</th>
              </tr></thead>
              <tbody>
                {stmt && !allPeriod && (
                  <tr className="bg-gray-50/70 dark:bg-gray-800/40 font-medium">
                    <td className={tdCls}>{range.from}</td><td className={tdCls}>{s.openingRow}</td><td className={tdCls} /><td className={tdCls} />
                    <td className={cn(tdCls, 'text-right tabular-nums')}>{fmtMoney(-stmt.opening)}</td><td className={tdCls} />
                  </tr>
                )}
                {stmt && rows.length === 0 && <tr><td colSpan={6} className={cn(tdCls, 'py-10 text-center text-gray-400')}>{s.noRows}</td></tr>}
                {rows.map((r, i) => (
                  <tr key={i} className="hover:bg-gray-50 dark:hover:bg-gray-800/40">
                    <td className={cn(tdCls, 'whitespace-nowrap tabular-nums')}>{r.date.split('-').reverse().join('.')}</td>
                    <td className={tdCls}>
                      {r.order_id && (r.kind === 'shipment' || r.kind === 'return')
                        ? <Link href={`/distributsiya/buyurtmalar/${r.order_id}`} className="underline decoration-dashed underline-offset-4 hover:no-underline">{docLabel(r)}</Link>
                        : docLabel(r)}
                    </td>
                    <td className={cn(tdCls, 'text-right tabular-nums')}>{r.amount > 0 ? fmtMoney(r.amount) : ''}</td>
                    <td className={cn(tdCls, 'text-right tabular-nums')}>{r.amount < 0 ? fmtMoney(-r.amount) : ''}</td>
                    <td className={cn(tdCls, 'text-right tabular-nums', r.bal < -0.005 && 'text-red-600 dark:text-red-400')}>{fmtMoney(r.bal)}</td>
                    <td className={cn(tdCls, 'text-gray-500 dark:text-gray-400')}>{comment(r)}</td>
                  </tr>
                ))}
              </tbody>
              {stmt && (
                <tfoot>
                  <tr className="bg-gray-100 dark:bg-gray-800 font-semibold">
                    <td className={tdCls} /><td className={tdCls}>{d.total}</td>
                    <td className={cn(tdCls, 'text-right tabular-nums')}>{fmtMoney(debit)}</td>
                    <td className={cn(tdCls, 'text-right tabular-nums')}>{fmtMoney(credit)}</td>
                    <td className={cn(tdCls, 'text-right tabular-nums', stmt.closing > 0.005 && 'text-red-600 dark:text-red-400')}>{fmtMoney(-stmt.closing)}</td>
                    <td className={cn(tdCls, 'text-xs font-normal text-gray-500')}>{stmt.closing > 0.005 ? d.owes : stmt.closing < -0.005 ? d.advance : ''}</td>
                  </tr>
                </tfoot>
              )}
            </table>
          </div>
        )}
      </section>
    </div>
  )
}

export function AktSverka() {
  return <Suspense fallback={null}><AktInner /></Suspense>
}
