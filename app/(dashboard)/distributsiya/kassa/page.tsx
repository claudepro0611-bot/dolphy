'use client'

// Distributsiya -> Kassalar: every cashbox with the period's opening / in / out
// / closing (dist_cash_report), one table of cash moves (dist_cash_moves: client
// payments with the client's name, supplier payments, other income, expenses,
// transfers) and three actions: «Boshqa kirim» (SD «Прочие приходы»),
// «Xarajat» (dist_cash_entry), «Kassalar o'rtasida o'tkazma»
// (dist_cash_transfer). Admins cancel manual moves (dist_cancel_cash_move).

import { useCallback, useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import { ArrowDownLeft, ArrowLeftRight, ArrowUpRight, Ban, Landmark, Pencil, Plus, Wallet } from 'lucide-react'
import { toast } from '@/lib/toast'
import { cn } from '@/lib/utils'
import { createClient } from '@/lib/supabase/client'
import { useDict, useDistError } from '@/lib/dist/i18n'
import { db, fmtMoney, type DistCashbox } from '@/lib/distribution'
import { DataTable, FilterSearchInput, filterControlCls, type DataTableColumn, type DataTableFilter } from '@/components/ui/data-table'
import { DateRange, Page, PageHeader, Pill, btnOutline, cardCls, exportXlsx, nameMap, staffName, useDistRefs, useDistRole } from '@/components/distribution/kit'
import { CASH_KINDS, ConfirmModal, ExcelButton, fetchByIds, fetchPaged, fmtDate, n, thisMonth, useFin, type CashKind } from '@/components/distribution/finance/common'
import { CashEntryModal, CashboxModal, TransferModal } from '@/components/distribution/finance/CashModals'

const D = {
  uz: {
    title: 'Kassalar', subtitle: "Kassalar qoldig'i va barcha pul harakati", income: 'Boshqa kirim', expense: 'Xarajat', transfer: "Kassalar o'rtasida o'tkazma",
    newBox: "Kassa qo'shish", opening: 'Davr boshida', in: 'Kirim', out: 'Chiqim', closing: 'Qoldiq', inactive: 'Nofaol', total: 'Barcha kassalar', period: 'Davr',
    date: 'Sana', cashbox: 'Kassa', operation: 'Operatsiya', category: 'Kategoriya', party: 'Mijoz / yetkazuvchi', amount: 'Summa', note: 'Izoh', user: 'Kiritgan',
    k_client_payment: "Mijoz to'lovi", k_payment_cancel: "To'lov bekor", k_supplier_payment: "Yetkazuvchiga to'lov", k_income: 'Boshqa kirim', k_expense: 'Xarajat', k_transfer: "O'tkazma",
    showCancelled: "Bekor qilinganlarni ko'rsatish", cancelled: 'Bekor qilingan', search: 'Mijoz, kategoriya, izoh', empty: "Davrda pul harakati yo'q",
    cancelMove: 'Bekor qilish', cancelConfirm: "Harakat bekor qilinsinmi? O'tkazmada ikkala tomoni ham bekor bo'ladi.", done: 'Bajarildi', filterHint: 'Bosib jadvalni shu kassa bo\'yicha filtrlang',
    sheetMoves: 'Harakatlar', sheetBoxes: 'Kassalar',
  },
  ru: {
    title: 'Кассы', subtitle: 'Остатки касс и всё движение денег', income: 'Прочий приход', expense: 'Расход', transfer: 'Перемещение между кассами',
    newBox: 'Добавить кассу', opening: 'На начало', in: 'Приход', out: 'Расход', closing: 'Остаток', inactive: 'Неактивна', total: 'Все кассы', period: 'Период',
    date: 'Дата', cashbox: 'Касса', operation: 'Операция', category: 'Категория', party: 'Клиент / поставщик', amount: 'Сумма', note: 'Комментарий', user: 'Кто ввёл',
    k_client_payment: 'Оплата клиента', k_payment_cancel: 'Отмена оплаты', k_supplier_payment: 'Оплата поставщику', k_income: 'Прочий приход', k_expense: 'Расход', k_transfer: 'Перемещение',
    showCancelled: 'Показать отменённые', cancelled: 'Отменён', search: 'Клиент, категория, комментарий', empty: 'Нет движений за период',
    cancelMove: 'Отменить', cancelConfirm: 'Отменить движение? У перемещения отменяются обе части.', done: 'Выполнено', filterHint: 'Нажмите, чтобы отфильтровать таблицу по кассе',
    sheetMoves: 'Движения', sheetBoxes: 'Кассы',
  },
  en: {
    title: 'Cashboxes', subtitle: 'Cashbox balances and every cash move', income: 'Other income', expense: 'Expense', transfer: 'Transfer between cashboxes',
    newBox: 'Add cashbox', opening: 'Opening', in: 'In', out: 'Out', closing: 'Balance', inactive: 'Inactive', total: 'All cashboxes', period: 'Period',
    date: 'Date', cashbox: 'Cashbox', operation: 'Operation', category: 'Category', party: 'Client / supplier', amount: 'Amount', note: 'Note', user: 'Entered by',
    k_client_payment: 'Client payment', k_payment_cancel: 'Payment cancelled', k_supplier_payment: 'Supplier payment', k_income: 'Other income', k_expense: 'Expense', k_transfer: 'Transfer',
    showCancelled: 'Show cancelled', cancelled: 'Cancelled', search: 'Client, category, note', empty: 'No cash moves in the period',
    cancelMove: 'Cancel', cancelConfirm: 'Cancel the move? Both halves of a transfer are cancelled.', done: 'Done', filterHint: 'Click to filter the table by this cashbox',
    sheetMoves: 'Moves', sheetBoxes: 'Cashboxes',
  },
} as const

interface Move {
  id: string; cashboxId: string; date: string; amount: number; kind: CashKind; category: string; paymentId: string | null
  supplierId: string | null; pairId: string | null; note: string; isCancelled: boolean; createdBy: string | null; createdAt: string
}
type MoveRow = { id: string; cashbox_id: string; move_date: string; amount: number; kind: CashKind; category: string | null; payment_id: string | null; supplier_id: string | null; pair_id: string | null; note: string | null; is_cancelled: boolean; created_by: string | null; created_at: string }
interface BoxRep { opening: number; income: number; expense: number; closing: number }
const ZERO: BoxRep = { opening: 0, income: 0, expense: 0, closing: 0 }
const CANCELLABLE: CashKind[] = ['expense', 'income', 'transfer', 'supplier_payment']
const KIND_TONE: Record<CashKind, 'green' | 'red' | 'blue' | 'gray' | 'amber'> = {
  client_payment: 'green', income: 'green', expense: 'red', payment_cancel: 'red', transfer: 'blue', supplier_payment: 'amber',
}

export default function CashPage() {
  const d = useDict(D)
  const f = useFin()
  const err = useDistError()
  const { isAdmin } = useDistRole()
  const { refs, reload: reloadRefs } = useDistRefs(['cashboxes', 'staff', 'suppliers'])
  const [period, setPeriod] = useState(thisMonth)
  const [moves, setMoves] = useState<Move[]>([])
  const [report, setReport] = useState<Map<string, BoxRep>>(new Map())
  const [payClient, setPayClient] = useState<Map<string, { id: string; name: string }>>(new Map())
  const [categories, setCategories] = useState<string[]>([])
  const [loading, setLoading] = useState(true)
  const [showCancelled, setShowCancelled] = useState(false)
  const [boxFilter, setBoxFilter] = useState('')
  const [kindFilter, setKindFilter] = useState('')
  const [search, setSearch] = useState('')
  const [entry, setEntry] = useState<'income' | 'expense' | null>(null)
  const [transfer, setTransfer] = useState(false)
  const [editBox, setEditBox] = useState<{ box: DistCashbox | null } | null>(null)
  const [cancelling, setCancelling] = useState<Move | null>(null)
  const [busy, setBusy] = useState(false)
  const kindLabel = (k: CashKind) => d[`k_${k}`]

  const load = useCallback(async () => {
    setLoading(true)
    const s = createClient()
    try {
      const [rows, rep, cats] = await Promise.all([
        fetchPaged<MoveRow>(s, 'dist_cash_moves', 'id, cashbox_id, move_date, amount, kind, category, payment_id, supplier_id, pair_id, note, is_cancelled, created_by, created_at',
          q => q.gte('move_date', period.from).lte('move_date', period.to).order('move_date', { ascending: false }).order('created_at', { ascending: false })),
        db(s).rpc('dist_cash_report', { p_from: period.from, p_to: period.to }),
        db(s).from('dist_cash_moves').select('category').in('kind', ['expense', 'income']).not('category', 'is', null).order('created_at', { ascending: false }).limit(1000),
      ])
      if (rep.error) toast.error(err(rep.error))
      const list: Move[] = rows.map(r => ({ id: r.id, cashboxId: r.cashbox_id, date: r.move_date, amount: n(r.amount), kind: r.kind, category: r.category ?? '', paymentId: r.payment_id,
        supplierId: r.supplier_id, pairId: r.pair_id, note: r.note ?? '', isCancelled: r.is_cancelled, createdBy: r.created_by, createdAt: r.created_at }))
      // Client payments: payment -> client -> name.
      const pays = await fetchByIds<{ id: string; client_id: string }>(s, 'dist_payments', 'id, client_id', list.map(m => m.paymentId ?? ''))
      const cl = await fetchByIds<{ id: string; name: string }>(s, 'dist_clients', 'id, name', pays.map(p => p.client_id))
      const clName = new Map(cl.map(c => [c.id, c.name]))
      setPayClient(new Map(pays.map(p => [p.id, { id: p.client_id, name: clName.get(p.client_id) ?? '—' }])))
      setMoves(list)
      setReport(new Map(((rep.data ?? []) as { cashbox_id: string; opening: number; income: number; expense: number; closing: number }[])
        .map(r => [r.cashbox_id, { opening: n(r.opening), income: n(r.income), expense: n(r.expense), closing: n(r.closing) }])))
      setCategories([...new Set(((cats.data ?? []) as { category: string }[]).map(c => c.category.trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b)))
    } catch (e) {
      toast.error(err(e as { message?: string }))
    } finally {
      setLoading(false)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [period])
  useEffect(() => { void load() }, [load])

  const boxes = refs.cashboxes
  const boxName = useMemo(() => nameMap(boxes), [boxes])
  const supName = useMemo(() => nameMap(refs.suppliers), [refs.suppliers])
  /** Transfer half -> the other cashbox. */
  const counterpart = useMemo(() => {
    const m = new Map<string, string>()
    const byPair = new Map<string, Move[]>()
    for (const x of moves) if (x.pairId) byPair.set(x.pairId, [...(byPair.get(x.pairId) ?? []), x])
    for (const pair of byPair.values()) for (const x of pair) { const o = pair.find(y => y.id !== x.id); if (o) m.set(x.id, o.cashboxId) }
    return m
  }, [moves])
  const partyOf = useCallback((m: Move) => {
    if (m.paymentId) return payClient.get(m.paymentId)?.name ?? ''
    if (m.supplierId) return supName.get(m.supplierId) ?? ''
    if (m.kind === 'transfer' && counterpart.has(m.id)) return `${m.amount < 0 ? '→' : '←'} ${boxName.get(counterpart.get(m.id)!) ?? ''}`
    return ''
  }, [payClient, supName, counterpart, boxName])

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    return moves.filter(m => (showCancelled || !m.isCancelled) && (!boxFilter || m.cashboxId === boxFilter) && (!kindFilter || m.kind === kindFilter)
      && (!q || `${m.category} ${m.note} ${partyOf(m)}`.toLowerCase().includes(q)))
  }, [moves, showCancelled, boxFilter, kindFilter, search, partyOf])

  const tot = boxes.reduce((a, b) => {
    const r = report.get(b.id)
    return r ? { opening: a.opening + r.opening, income: a.income + r.income, expense: a.expense + r.expense, closing: a.closing + r.closing } : a
  }, ZERO)

  async function doCancel() {
    if (!cancelling) return
    setBusy(true)
    const { error } = await db(createClient()).rpc('dist_cancel_cash_move', { p_id: cancelling.id })
    setBusy(false)
    if (error) { toast.error(err(error)); return }
    toast.success(d.done); setCancelling(null); void load()
  }

  function excel() {
    exportXlsx(`kassa-${period.from}-${period.to}`, [
      { name: d.sheetBoxes, rows: boxes.map(b => { const r = report.get(b.id) ?? ZERO; return { [d.cashbox]: b.name, [d.opening]: r.opening, [d.in]: r.income, [d.out]: r.expense, [d.closing]: r.closing } }) },
      {
        name: d.sheetMoves,
        rows: filtered.map(m => ({
          [d.date]: fmtDate(m.date), [d.cashbox]: boxName.get(m.cashboxId) ?? '', [d.operation]: kindLabel(m.kind), [d.party]: partyOf(m), [d.category]: m.category,
          [d.amount]: m.amount, [d.note]: m.note, [d.user]: m.createdBy ? staffName(refs.staff, m.createdBy) : '', [d.cancelled]: m.isCancelled ? d.cancelled : '',
        })),
      },
    ])
  }

  const columns: DataTableColumn<Move>[] = [
    { id: 'date', label: d.date, render: m => fmtDate(m.date), sortValue: m => m.date, className: 'whitespace-nowrap', hideable: false },
    { id: 'cashbox', label: d.cashbox, render: m => boxName.get(m.cashboxId) ?? '—', sortValue: m => boxName.get(m.cashboxId) ?? '' },
    {
      id: 'kind', label: d.operation, sortValue: m => m.kind,
      render: m => <span className="flex items-center gap-1"><Pill tone={KIND_TONE[m.kind]}>{kindLabel(m.kind)}</Pill>{m.isCancelled && <Pill>{d.cancelled}</Pill>}</span>,
    },
    {
      id: 'party', label: d.party, maxWidth: 240, sortValue: m => partyOf(m),
      render: m => {
        const c = m.paymentId ? payClient.get(m.paymentId) : undefined
        if (c) return <Link href={`/distributsiya/mijozlar/${c.id}`} onClick={e => e.stopPropagation()} className="font-medium text-gray-900 hover:underline dark:text-gray-100">{c.name}</Link>
        if (m.supplierId) return <Link href={`/distributsiya/yetkazuvchilar/${m.supplierId}`} onClick={e => e.stopPropagation()} className="text-gray-700 hover:underline dark:text-gray-300">{supName.get(m.supplierId) ?? '—'}</Link>
        return <span className="text-gray-500 dark:text-gray-400">{partyOf(m) || '—'}</span>
      },
    },
    { id: 'category', label: d.category, render: m => m.category || '—', sortValue: m => m.category },
    {
      id: 'amount', label: d.amount, align: 'right', sortValue: m => m.amount, hideable: false,
      render: m => <span className={cn('tabular-nums font-medium', m.isCancelled ? 'text-gray-400 line-through' : m.amount > 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-red-600 dark:text-red-400')}>{m.amount > 0 ? '+' : '−'}{fmtMoney(Math.abs(m.amount))}</span>,
      sum: rows => fmtMoney(rows.filter(m => !m.isCancelled).reduce((s, m) => s + m.amount, 0)),
    },
    { id: 'note', label: d.note, render: m => m.note || '—', maxWidth: 240, className: 'text-gray-500 dark:text-gray-400' },
    { id: 'user', label: d.user, render: m => (m.createdBy ? staffName(refs.staff, m.createdBy) : '—') },
  ]

  const filters: DataTableFilter[] = [
    { id: 'cashbox', label: d.cashbox, render: () => <select value={boxFilter} onChange={e => setBoxFilter(e.target.value)} className={filterControlCls}><option value="">{f.all}</option>{boxes.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}</select> },
    { id: 'kind', label: d.operation, render: () => <select value={kindFilter} onChange={e => setKindFilter(e.target.value)} className={filterControlCls}><option value="">{f.all}</option>{CASH_KINDS.map(k => <option key={k} value={k}>{kindLabel(k)}</option>)}</select> },
    { id: 'cancelled', label: d.cancelled, render: () => <label className="flex h-9 items-center gap-2 text-sm text-gray-700 dark:text-gray-300"><input type="checkbox" checked={showCancelled} onChange={e => setShowCancelled(e.target.checked)} className="h-4 w-4 accent-slate-900 dark:accent-slate-200" />{d.showCancelled}</label> },
    { id: 'search', label: f.search, wide: true, render: () => <FilterSearchInput value={search} onChange={setSearch} placeholder={d.search} /> },
  ]

  const card = ({ id, title, sub, r, box }: { id: string; title: string; sub?: string; r: BoxRep; box?: DistCashbox }) => {
    const on = boxFilter === id && id !== ''
    return (
      <div key={id || 'all'} role="button" tabIndex={0} title={d.filterHint} onClick={() => setBoxFilter(boxFilter === id ? '' : id)}
        onKeyDown={e => { if (e.key === 'Enter') setBoxFilter(boxFilter === id ? '' : id) }}
        className={cn(cardCls, 'cursor-pointer p-4 transition-all duration-200 hover:shadow-md', on && 'border-gray-400 dark:border-gray-500', box && !box.isActive && 'opacity-60')}>
        <div className="flex items-start justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-gray-50 dark:bg-gray-800">
              {box ? <Wallet className="h-4 w-4 text-gray-400" /> : <Landmark className="h-4 w-4 text-gray-400" />}
            </div>
            <div className="min-w-0">
              <div className="truncate text-sm font-medium text-gray-900 dark:text-gray-100">{title}</div>
              {sub && <div className="text-xs text-gray-500 dark:text-gray-400">{sub}</div>}
            </div>
          </div>
          {box && isAdmin && (
            <button type="button" onClick={e => { e.stopPropagation(); setEditBox({ box }) }} className="rounded-md p-1 text-gray-400 hover:bg-gray-100 hover:text-gray-700 dark:hover:bg-gray-800 dark:hover:text-gray-200"><Pencil className="h-3.5 w-3.5" /></button>
          )}
        </div>
        <div className="mt-2 text-xs text-gray-400">{d.closing}</div>
        <div className="text-xl font-semibold tabular-nums text-gray-900 dark:text-gray-100">{fmtMoney(r.closing)}</div>
        <div className="mt-2 grid grid-cols-3 gap-1 text-xs">
          <div><div className="text-gray-400">{d.opening}</div><div className="tabular-nums text-gray-700 dark:text-gray-300">{fmtMoney(r.opening)}</div></div>
          <div><div className="text-gray-400">{d.in}</div><div className="tabular-nums text-emerald-600 dark:text-emerald-400">+{fmtMoney(r.income)}</div></div>
          <div><div className="text-gray-400">{d.out}</div><div className="tabular-nums text-red-600 dark:text-red-400">−{fmtMoney(r.expense)}</div></div>
        </div>
      </div>
    )
  }

  return (
    <Page>
      <PageHeader title={d.title} subtitle={d.subtitle} icon={Landmark}
        actions={<>
          {isAdmin && <>
            <button type="button" className={btnOutline} onClick={() => setEntry('income')}><ArrowDownLeft className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />{d.income}</button>
            <button type="button" className={btnOutline} onClick={() => setEntry('expense')}><ArrowUpRight className="h-4 w-4 text-red-600 dark:text-red-400" />{d.expense}</button>
            <button type="button" className={btnOutline} onClick={() => setTransfer(true)} disabled={boxes.filter(b => b.isActive).length < 2}><ArrowLeftRight className="h-4 w-4" />{d.transfer}</button>
          </>}
          <ExcelButton onClick={excel} />
        </>} />

      <div className="mb-3 flex flex-wrap items-center gap-3">
        <span className="text-sm text-gray-500 dark:text-gray-400">{d.period}</span>
        <DateRange from={period.from} to={period.to} onChange={(a, b) => { if (a && b) setPeriod({ from: a, to: b }) }} />
      </div>

      <div className="mb-4 grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {boxes.length > 1 && card({ id: '', title: d.total, r: tot })}
        {boxes.map(b => card({ id: b.id, title: b.name, sub: `${f[b.kind]}${b.isActive ? '' : ` · ${d.inactive}`}`, r: report.get(b.id) ?? ZERO, box: b }))}
        {isAdmin && (
          <button type="button" onClick={() => setEditBox({ box: null })}
            className="flex min-h-32 items-center justify-center gap-2 rounded-xl border border-dashed border-gray-200 dark:border-gray-700 text-sm text-gray-500 dark:text-gray-400 hover:bg-white hover:text-gray-900 dark:hover:bg-gray-900 dark:hover:text-gray-100">
            <Plus className="h-4 w-4" />{d.newBox}
          </button>
        )}
      </div>

      <DataTable
        tableId="dist-cash-moves-v2" rows={filtered} columns={columns} getRowId={m => m.id} loading={loading} totals
        emptyIcon={Landmark} emptyText={d.empty} filters={filters}
        resetKey={`${period.from}|${period.to}|${boxFilter}|${kindFilter}|${search}|${showCancelled}`}
        filtersActive={!!(boxFilter || kindFilter || search || showCancelled)}
        onResetFilters={() => { setBoxFilter(''); setKindFilter(''); setSearch(''); setShowCancelled(false) }}
        rowClassName={m => m.isCancelled && 'opacity-60'}
        actions={isAdmin ? m => (CANCELLABLE.includes(m.kind) && !m.isCancelled
          ? <button type="button" title={d.cancelMove} onClick={e => { e.stopPropagation(); setCancelling(m) }} className="rounded-md p-1.5 text-gray-400 hover:bg-gray-100 hover:text-red-600 dark:hover:bg-gray-800 dark:hover:text-red-400"><Ban className="h-4 w-4" /></button>
          : null) : undefined}
      />

      <CashEntryModal kind={entry} cashboxes={boxes} categories={categories} defaultBox={boxFilter} onClose={() => setEntry(null)} onSaved={() => { void load() }} />
      <TransferModal open={transfer} cashboxes={boxes} onClose={() => setTransfer(false)} onSaved={() => { void load() }} />
      <CashboxModal open={!!editBox} box={editBox?.box ?? null} onClose={() => setEditBox(null)} onSaved={() => { void reloadRefs(); void load() }} />
      <ConfirmModal open={!!cancelling} text={`${cancelling ? kindLabel(cancelling.kind) : ''} · ${fmtMoney(Math.abs(cancelling?.amount ?? 0))} — ${d.cancelConfirm}`} danger busy={busy}
        onClose={() => setCancelling(null)} onConfirm={() => { void doCancel() }} />
    </Page>
  )
}
