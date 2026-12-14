'use client'

// Shared bits of the client-payment pages (SD «Оплаты клиентов» = tolovlar,
// «Подтверждение оплаты» = tasdiqlash): the payment row type + loader, the
// table columns, the select column and the approve dialog (dist_decide_payments).

import { useMemo, useState, useEffect } from 'react'
import Link from 'next/link'
import type { SupabaseClient } from '@supabase/supabase-js'
import { toast } from '@/lib/toast'
import { createClient } from '@/lib/supabase/client'
import { useDict, useDistError } from '@/lib/dist/i18n'
import { db, fmtMoney, type DistCashbox, type DistClient, type DistRef, type DistStaff } from '@/lib/distribution'
import type { DataTableColumn } from '@/components/ui/data-table'
import { Field, Modal, Pill, Select, btnOutline, btnPrimary, nameMap, staffName } from '@/components/distribution/kit'
import { PAY_TONE, fetchByIds, fmtDate, n, useFin, type PayKind, type PayMethod, type PayStatus } from './common'

const D = {
  uz: {
    number: '№', date: 'Sana', kind: 'Turi', client: 'Mijoz', territory: 'Hudud', agent: 'Agent', expeditor: 'Ekspeditor', order: 'Buyurtma',
    amount: 'Summa', method: "To'lov turi", cashbox: 'Kassa', collector: "Kim yig'di", status: 'Holat', note: 'Izoh', created: 'Kiritilgan',
    roleAgent: 'Agent', roleExp: 'Ekspeditor', roleAdmin: 'Admin',
    approveTitle: "To'lovlarni tasdiqlash", selected: 'Tanlangan', keepBox: "To'lovdagi kassa", approve: 'Tasdiqlash',
    needBox: "Ba'zi to'lovlarda kassa yo'q — kassani tanlang", approveHint: "Tasdiqlangan to'lov mijoz qarzidan ayriladi va kassaga kirim bo'ladi.",
    noBoxCount: "kassasiz to'lov", done: 'Bajarildi', skipped: "o'tkazib yuborildi (kassa yo'q)",
  },
  ru: {
    number: '№', date: 'Дата', kind: 'Вид', client: 'Клиент', territory: 'Территория', agent: 'Агент', expeditor: 'Экспедитор', order: 'Заказ',
    amount: 'Сумма', method: 'Тип оплаты', cashbox: 'Касса', collector: 'Кто собрал', status: 'Статус', note: 'Комментарий', created: 'Создан',
    roleAgent: 'Агент', roleExp: 'Экспедитор', roleAdmin: 'Админ',
    approveTitle: 'Подтверждение оплат', selected: 'Выбрано', keepBox: 'Касса из оплаты', approve: 'Подтвердить',
    needBox: 'У некоторых оплат нет кассы — выберите кассу', approveHint: 'Подтверждённая оплата уменьшает долг клиента и приходует деньги в кассу.',
    noBoxCount: 'оплат без кассы', done: 'Выполнено', skipped: 'пропущено (нет кассы)',
  },
  en: {
    number: 'No.', date: 'Date', kind: 'Type', client: 'Client', territory: 'Territory', agent: 'Agent', expeditor: 'Expeditor', order: 'Order',
    amount: 'Amount', method: 'Method', cashbox: 'Cashbox', collector: 'Collected by', status: 'Status', note: 'Note', created: 'Created',
    roleAgent: 'Agent', roleExp: 'Expeditor', roleAdmin: 'Admin',
    approveTitle: 'Approve payments', selected: 'Selected', keepBox: "Payment's own cashbox", approve: 'Approve',
    needBox: 'Some payments have no cashbox — choose one', approveHint: "An approved payment reduces the client's debt and is posted into the cashbox.",
    noBoxCount: 'payments without a cashbox', done: 'Done', skipped: 'skipped (no cashbox)',
  },
} as const
export function usePayDict() { return useDict(D) }

// ── Data ────────────────────────────────────────────────────────────────────────
export interface Pay {
  id: string; number: number; kind: PayKind; clientId: string; orderId: string | null; cashboxId: string | null; amount: number; method: PayMethod
  payDate: string; collectorId: string | null; agentId: string | null; expeditorId: string | null; status: PayStatus; note: string
  createdBy: string | null; createdAt: string
}
export type PayRow = {
  id: string; number: number; kind: PayKind | null; client_id: string; order_id: string | null; cashbox_id: string | null; amount: number; method: PayMethod
  pay_date: string; collector_id: string | null; agent_id: string | null; expeditor_id: string | null; status: PayStatus; note: string | null
  created_by: string | null; created_at: string
}
export const PAY_COLS = 'id, number, kind, client_id, order_id, cashbox_id, amount, method, pay_date, collector_id, agent_id, expeditor_id, status, note, created_by, created_at'
export const mapPay = (r: PayRow): Pay => ({
  id: r.id, number: r.number, kind: r.kind ?? 'payment', clientId: r.client_id, orderId: r.order_id, cashboxId: r.cashbox_id, amount: n(r.amount),
  method: r.method, payDate: r.pay_date, collectorId: r.collector_id, agentId: r.agent_id, expeditorId: r.expeditor_id, status: r.status,
  note: r.note ?? '', createdBy: r.created_by, createdAt: r.created_at,
})
/** order id -> order number for the payments' orders. */
export async function fetchOrderNumbers(s: SupabaseClient, pays: Pay[]): Promise<Map<string, number>> {
  const orders = await fetchByIds<{ id: string; number: number }>(s, 'dist_orders', 'id, number', pays.map(p => p.orderId ?? ''))
  return new Map(orders.map(o => [o.id, o.number]))
}

export async function decidePayments(ids: string[], approve: boolean, cashboxId: string | null) {
  return db(createClient()).rpc('dist_decide_payments', { p_ids: ids, p_approve: approve, p_cashbox_id: cashboxId })
}

// ── Columns ─────────────────────────────────────────────────────────────────────
export type PayColId = 'number' | 'date' | 'kind' | 'client' | 'territory' | 'agent' | 'expeditor' | 'order' | 'amount' | 'method' | 'cashbox' | 'collector' | 'status' | 'note'

/** Every payment column by id; pages pick and order the ones they show. */
export function usePayColumns({ clientById, orderNo, staff, cashboxes, territories }: {
  clientById: Map<string, DistClient>; orderNo: Map<string, number>; staff: DistStaff[]; cashboxes: DistCashbox[]; territories: DistRef[]
}): Record<PayColId, DataTableColumn<Pay>> {
  const d = useDict(D)
  const f = useFin()
  return useMemo(() => {
    const boxName = nameMap(cashboxes)
    const terrName = nameMap(territories)
    const terrOf = (p: Pay) => terrName.get(clientById.get(p.clientId)?.territoryId ?? '') ?? ''
    const roleOf = (id: string | null) => {
      const s = staff.find(x => x.userId === id)
      if (!s) return ''
      return s.isExpeditor && !s.isAgent ? d.roleExp : s.isAgent && !s.isExpeditor ? d.roleAgent : s.isAgent ? `${d.roleAgent} / ${d.roleExp}` : d.roleAdmin
    }
    const cols: Record<PayColId, DataTableColumn<Pay>> = {
      number: { id: 'number', label: d.number, render: p => p.number, sortValue: p => p.number, className: 'tabular-nums text-gray-500 dark:text-gray-400' },
      date: { id: 'date', label: d.date, render: p => fmtDate(p.payDate), sortValue: p => p.payDate, className: 'whitespace-nowrap' },
      kind: {
        id: 'kind', label: d.kind, sortValue: p => p.kind,
        render: p => (p.kind === 'writeoff' ? <Pill tone="amber">{f.writeoff}</Pill> : <span className="text-gray-700 dark:text-gray-300">{f.payment}</span>),
      },
      client: {
        id: 'client', label: d.client, hideable: false, maxWidth: 260, sortValue: p => clientById.get(p.clientId)?.name ?? '',
        render: p => <Link href={`/distributsiya/mijozlar/${p.clientId}`} onClick={e => e.stopPropagation()} className="font-medium text-gray-900 hover:underline dark:text-gray-100">{clientById.get(p.clientId)?.name ?? '—'}</Link>,
      },
      territory: { id: 'territory', label: d.territory, render: p => terrOf(p) || '—', sortValue: terrOf },
      agent: { id: 'agent', label: d.agent, render: p => staffName(staff, p.agentId), sortValue: p => staffName(staff, p.agentId) },
      expeditor: { id: 'expeditor', label: d.expeditor, render: p => staffName(staff, p.expeditorId), sortValue: p => staffName(staff, p.expeditorId) },
      order: {
        id: 'order', label: d.order, sortValue: p => orderNo.get(p.orderId ?? '') ?? null,
        render: p => (p.orderId && orderNo.has(p.orderId)
          ? <Link href={`/distributsiya/buyurtmalar/${p.orderId}`} onClick={e => e.stopPropagation()} className="text-gray-600 hover:text-gray-900 hover:underline dark:text-gray-400 dark:hover:text-gray-100">#{orderNo.get(p.orderId)}</Link>
          : '—'),
      },
      amount: {
        id: 'amount', label: d.amount, align: 'right', hideable: false, sortValue: p => p.amount, className: 'tabular-nums font-medium',
        render: p => fmtMoney(p.amount),
        sum: rows => fmtMoney(rows.reduce((s, p) => s + (p.status === 'approved' || p.status === 'pending' ? p.amount : 0), 0)),
      },
      method: { id: 'method', label: d.method, render: p => (p.kind === 'writeoff' ? '—' : f[p.method]), sortValue: p => p.method },
      cashbox: { id: 'cashbox', label: d.cashbox, render: p => boxName.get(p.cashboxId ?? '') ?? '—', sortValue: p => boxName.get(p.cashboxId ?? '') ?? '' },
      collector: {
        id: 'collector', label: d.collector, sortValue: p => staffName(staff, p.collectorId ?? p.createdBy),
        render: p => {
          const id = p.collectorId ?? p.createdBy
          if (!id) return '—'
          const role = roleOf(id)
          return <span className="whitespace-nowrap">{staffName(staff, id)}{role && <span className="ml-1.5 text-xs text-gray-400">{role}</span>}</span>
        },
      },
      status: { id: 'status', label: d.status, render: p => <Pill tone={PAY_TONE[p.status]}>{f[p.status]}</Pill>, sortValue: p => p.status },
      note: { id: 'note', label: d.note, render: p => p.note || '—', maxWidth: 220, className: 'text-gray-500 dark:text-gray-400' },
    }
    return cols
  }, [d, f, clientById, orderNo, staff, cashboxes, territories])
}

/** Checkbox column (header = select all of `rows`). */
export function selectColumn(rows: Pay[], selected: Set<string>, setSelected: (s: Set<string>) => void): DataTableColumn<Pay> {
  const allOn = rows.length > 0 && rows.every(p => selected.has(p.id))
  const toggle = (id: string) => { const x = new Set(selected); if (x.has(id)) x.delete(id); else x.add(id); setSelected(x) }
  return {
    id: 'sel', label: '', hideable: false,
    header: <input type="checkbox" checked={allOn} onChange={() => setSelected(allOn ? new Set() : new Set(rows.map(p => p.id)))} className="h-4 w-4 accent-slate-900 dark:accent-slate-200" />,
    render: p => <input type="checkbox" checked={selected.has(p.id)} onClick={e => e.stopPropagation()} onChange={() => toggle(p.id)} className="h-4 w-4 accent-slate-900 dark:accent-slate-200" />,
  }
}

// ── Approve dialog ──────────────────────────────────────────────────────────────
/** Approves pending payments; asks for a cashbox when some of them have none. */
export function ApproveModal({ ids, pays, cashboxes, onClose, onDone }: {
  ids: string[] | null; pays: Pay[]; cashboxes: DistCashbox[]; onClose: () => void; onDone: () => void
}) {
  const d = useDict(D)
  const f = useFin()
  const err = useDistError()
  const [box, setBox] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => { if (ids) setBox('') }, [ids])
  const list = useMemo(() => pays.filter(p => ids?.includes(p.id)), [pays, ids])
  const noBox = list.filter(p => !p.cashboxId && p.kind !== 'writeoff').length

  async function save() {
    if (!ids) return
    if (noBox && !box) { toast.error(d.needBox); return }
    setBusy(true)
    const { data, error } = await decidePayments(ids, true, box || null)
    setBusy(false)
    if (error) { toast.error(err(error)); return }
    const r = data as { done: number; skipped: number }
    toast.success(`${d.done}: ${r.done}${r.skipped ? ` · ${r.skipped} ${d.skipped}` : ''}`)
    onClose(); onDone()
  }

  return (
    <Modal open={!!ids} onClose={onClose} title={d.approveTitle} size="sm"
      footer={<>
        <button type="button" className={btnOutline} onClick={onClose}>{f.cancel}</button>
        <button type="button" className={btnPrimary} disabled={busy} onClick={() => { void save() }}>{d.approve}</button>
      </>}>
      <div className="space-y-3">
        <p className="text-sm text-gray-600 dark:text-gray-300">
          {d.selected}: <b>{list.length}</b> · <b className="tabular-nums">{fmtMoney(list.reduce((s, p) => s + p.amount, 0))}</b>
          {noBox > 0 && <span className="ml-1 text-xs text-amber-600 dark:text-amber-400">({noBox} {d.noBoxCount})</span>}
        </p>
        <Field label={d.cashbox} required={noBox > 0}>
          <Select value={box} onChange={setBox} placeholder={noBox ? '—' : d.keepBox} options={cashboxes.filter(b => b.isActive).map(b => ({ value: b.id, label: b.name }))} />
        </Field>
        {noBox > 0 && !box && <p className="text-xs text-amber-600 dark:text-amber-400">{d.needBox}</p>}
        <p className="text-xs text-gray-500 dark:text-gray-400">{d.approveHint}</p>
      </div>
    </Modal>
  )
}
