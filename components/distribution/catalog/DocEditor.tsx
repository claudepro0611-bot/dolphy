'use client'

import { DOC_LIST_PATH } from '@/components/distribution/catalog/DocsList'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useRouter } from 'next/navigation'
import { ArrowLeft, ListPlus, Send, Trash2 } from 'lucide-react'
import Link from 'next/link'
import { createClient } from '@/lib/supabase/client'
import { toast } from '@/lib/toast'
import { useDict, useDistError } from '@/lib/dist/i18n'
import {
  db, fetchAvail, fetchPriceTypes, fetchProducts, fetchSuppliers, fetchWarehouses, fmtMoney, fmtQty, tashkentToday,
  type DistAvail, type DistPriceType, type DistProduct, type DistSupplier, type DistWarehouse,
} from '@/lib/distribution'
import { Field, NumField, Page, PageHeader, Select, btnOutline, btnPrimary, cardCls, inputCls, tdCls, thCls, useDistRole } from '@/components/distribution/kit'
import { cn } from '@/lib/utils'
import { loadPrices } from './data'
import { DOC_KINDS, ProductPicker, round2, round3, sumBy, useCatalogLabels, type DocKind } from './shared'
import { DateInput } from '@/components/ui/date-input'

const D = {
  uz: {
    title: 'Yangi hujjat', back: 'Hujjatlar', kind: 'Hujjat turi', date: 'Sana', warehouse: 'Ombor', fromWh: 'Qaysi ombordan', toWh: 'Qaysi omborga',
    supplier: 'Yetkazuvchi', note: 'Izoh', choose: 'Tanlang', lines: 'Mahsulotlar', product: 'Mahsulot', unit: 'Birlik', stock: 'Qoldiq',
    available: 'Mavjud', qty: 'Miqdor', price: 'Narx', sum: 'Summa', cost: 'Tannarx', book: 'Hisobda', counted: 'Sanalgan', diff: 'Farq', diffSum: 'Farq summasi',
    total: 'Jami', post: "Hujjatni o'tkazish", posted: "Hujjat o'tkazildi", noLines: "Mahsulot qo'shing", loadStock: "Ombordagi qoldiqli mahsulotlarni yuklash",
    loadAll: 'Barcha faol mahsulotlarni yuklash', clear: 'Tozalash', needWh: 'Omborni tanlang', needTo: 'Qabul qiluvchi omborni tanlang', sameWh: 'Omborlar bir xil bo\'lmasin',
    needSup: 'Yetkazuvchini tanlang', badQty: "Miqdori noto'g'ri", over: 'Qoldiqdan ko\'p', costHint: "Narx kiritilmaydi — o'rtacha tannarx bo'yicha hisoblanadi",
    srHint: "Narx bo'sh qolsa — o'rtacha tannarx olinadi", countHint: "Sanalgan miqdorni kiriting (0 ham mumkin). Farq qoldiqqa avtomatik yoziladi.",
    lineCount: 'qator', remove: "O'chirish", confirmLeave: "Saqlanmagan qatorlar bor. Chiqasizmi?", forbidden: "Bu turdagi hujjatni faqat administrator kiritadi",
  },
  ru: {
    title: 'Новый документ', back: 'Документы', kind: 'Вид документа', date: 'Дата', warehouse: 'Склад', fromWh: 'Со склада', toWh: 'На склад',
    supplier: 'Поставщик', note: 'Комментарий', choose: 'Выберите', lines: 'Товары', product: 'Товар', unit: 'Ед.', stock: 'Остаток',
    available: 'Доступно', qty: 'Кол-во', price: 'Цена', sum: 'Сумма', cost: 'Себестоимость', book: 'По учёту', counted: 'Фактически', diff: 'Разница', diffSum: 'Сумма разницы',
    total: 'Итого', post: 'Провести документ', posted: 'Документ проведён', noLines: 'Добавьте товары', loadStock: 'Загрузить товары с остатком на складе',
    loadAll: 'Загрузить все активные товары', clear: 'Очистить', needWh: 'Выберите склад', needTo: 'Выберите склад-получатель', sameWh: 'Склады не должны совпадать',
    needSup: 'Выберите поставщика', badQty: 'Неверное количество', over: 'Больше остатка', costHint: 'Цена не вводится — считается по средней себестоимости',
    srHint: 'Если цена пустая — берётся средняя себестоимость', countHint: 'Введите фактическое количество (можно 0). Разница автоматически попадёт в остаток.',
    lineCount: 'строк', remove: 'Удалить', confirmLeave: 'Есть несохранённые строки. Выйти?', forbidden: 'Этот вид документа вводит только администратор',
  },
  en: {
    title: 'New document', back: 'Documents', kind: 'Document kind', date: 'Date', warehouse: 'Warehouse', fromWh: 'From warehouse', toWh: 'To warehouse',
    supplier: 'Supplier', note: 'Note', choose: 'Choose', lines: 'Products', product: 'Product', unit: 'Unit', stock: 'Stock',
    available: 'Available', qty: 'Qty', price: 'Price', sum: 'Amount', cost: 'Cost', book: 'Book', counted: 'Counted', diff: 'Difference', diffSum: 'Difference value',
    total: 'Total', post: 'Post document', posted: 'Document posted', noLines: 'Add products', loadStock: 'Load products in stock at the warehouse',
    loadAll: 'Load all active products', clear: 'Clear', needWh: 'Choose the warehouse', needTo: 'Choose the receiving warehouse', sameWh: 'Warehouses must differ',
    needSup: 'Choose the supplier', badQty: 'Invalid quantity', over: 'More than in stock', costHint: 'No price — valued at the average cost',
    srHint: 'Empty price = average cost', countHint: 'Enter the counted quantity (0 allowed). The difference is posted to stock automatically.',
    lineCount: 'lines', remove: 'Remove', confirmLeave: 'There are unsaved lines. Leave?', forbidden: 'Only an administrator can enter this kind of document',
  },
} as const

interface Line { productId: string; qty: number | null; price: number | null }

const OUT_KINDS: DocKind[] = ['supplier_return', 'transfer', 'writeoff']
const PRICED: DocKind[] = ['receipt', 'opening', 'supplier_return']

export function DocEditor({ initialKind, initialSupplier }: { initialKind: DocKind; initialSupplier?: string }) {
  const d = useDict(D)
  const { docKind, unit } = useCatalogLabels()
  const errText = useDistError()
  const router = useRouter()
  const { isAdmin, role } = useDistRole()
  const [kind, setKind] = useState<DocKind>(initialKind)
  const [date, setDate] = useState(() => tashkentToday())
  const [wh, setWh] = useState('')
  const [toWh, setToWh] = useState('')
  const [supplier, setSupplier] = useState(initialSupplier ?? '')
  const [note, setNote] = useState('')
  const [lines, setLines] = useState<Line[]>([])
  const [lastAdded, setLastAdded] = useState<string | null>(null)
  const [products, setProducts] = useState<DistProduct[]>([])
  const [warehouses, setWarehouses] = useState<DistWarehouse[]>([])
  const [suppliers, setSuppliers] = useState<DistSupplier[]>([])
  const [types, setTypes] = useState<DistPriceType[]>([])
  const [prices, setPrices] = useState<Map<string, Map<string, number>>>(new Map())
  const [avail, setAvail] = useState<Map<string, DistAvail>>(new Map())
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    const s = createClient()
    Promise.all([fetchProducts(s), fetchWarehouses(s), fetchSuppliers(s), fetchPriceTypes(s), loadPrices(s)])
      .then(([p, w, sp, t, pr]) => {
        setProducts(p); setWarehouses(w); setSuppliers(sp); setTypes(t); setPrices(pr)
        const active = w.filter(x => x.isActive)
        const main = active.find(x => x.kind === 'main') ?? active[0]
        if (main) setWh(prev => prev || main.id)
      })
      .catch(e => toast.error(errText(e as { message?: string })))
  }, [errText])

  const loadAvail = useCallback(async (id: string) => {
    if (!id) { setAvail(new Map()); return }
    try { setAvail(await fetchAvail(createClient(), id)) } catch (e) { toast.error(errText(e as { message?: string })) }
  }, [errText])
  useEffect(() => { void loadAvail(wh) }, [wh, loadAvail])

  // Warn before leaving with lines.
  useEffect(() => {
    if (!lines.length) return
    const h = (e: BeforeUnloadEvent) => { e.preventDefault() }
    window.addEventListener('beforeunload', h)
    return () => window.removeEventListener('beforeunload', h)
  }, [lines.length])

  const productById = useMemo(() => new Map(products.map(p => [p.id, p])), [products])
  const purchaseType = types.find(t => t.kind === 'purchase' && t.isDefault && t.isActive) ?? types.find(t => t.kind === 'purchase' && t.isActive)
  const defaultPrice = (pid: string) => (purchaseType ? prices.get(purchaseType.id)?.get(pid) ?? null : null)
  const inLines = useMemo(() => new Set(lines.map(l => l.productId)), [lines])

  const priced = PRICED.includes(kind)
  const isOut = OUT_KINDS.includes(kind)
  const isCount = kind === 'count'
  const needSupplier = kind === 'receipt' || kind === 'supplier_return'
  const allowedKinds = DOC_KINDS.filter(k => isAdmin || (k !== 'count' && k !== 'opening'))
  const kindForbidden = role !== null && !allowedKinds.includes(kind)

  function changeKind(k: DocKind) {
    setKind(k)
    // prices of receipt-like docs follow the purchase price; other kinds drop them
    setLines(prev => prev.map(l => ({ ...l, price: k === 'receipt' || k === 'opening' ? l.price ?? defaultPrice(l.productId) : k === 'supplier_return' ? l.price : null })))
  }

  function addProduct(p: DistProduct) {
    if (inLines.has(p.id)) return
    const book = avail.get(p.id)?.qty ?? 0
    setLines(prev => [...prev, {
      productId: p.id,
      qty: isCount ? book : null,
      price: kind === 'receipt' || kind === 'opening' ? defaultPrice(p.id) : null,
    }])
    setLastAdded(p.id)
  }

  function loadMany(onlyStock: boolean) {
    const add: Line[] = []
    for (const p of products) {
      if (inLines.has(p.id)) continue
      const a = avail.get(p.id)
      if (onlyStock ? !a || a.qty === 0 : !p.isActive) continue
      add.push({ productId: p.id, qty: a?.qty ?? 0, price: null })
    }
    add.sort((x, y) => (productById.get(x.productId)?.name ?? '').localeCompare(productById.get(y.productId)?.name ?? ''))
    setLines(prev => [...prev, ...add])
  }

  const setLine = (pid: string, patch: Partial<Line>) => setLines(prev => prev.map(l => (l.productId === pid ? { ...l, ...patch } : l)))
  const removeLine = (pid: string) => setLines(prev => prev.filter(l => l.productId !== pid))

  const calc = lines.map(l => {
    const a = avail.get(l.productId)
    const book = a?.qty ?? 0
    const cost = a?.avgCost ?? 0
    const qty = l.qty ?? 0
    const unitPrice = priced ? (l.price ?? (kind === 'supplier_return' ? cost : 0)) : cost
    const diff = isCount ? qty - book : 0
    const amount = isCount ? diff * cost : qty * unitPrice
    return { line: l, book, cost, qty, unitPrice, diff, amount, over: isOut && qty > book }
  })
  const totalQty = sumBy(calc, c => c.qty)
  const totalAmount = sumBy(calc, c => c.amount)
  const totalDiff = sumBy(calc, c => c.diff)

  async function post() {
    if (!wh) { toast.error(d.needWh); return }
    if (kind === 'transfer' && !toWh) { toast.error(d.needTo); return }
    if (kind === 'transfer' && toWh === wh) { toast.error(d.sameWh); return }
    if (needSupplier && !supplier) { toast.error(d.needSup); return }
    if (!lines.length) { toast.error(d.noLines); return }
    for (const c of calc) {
      const q = c.line.qty
      if (q === null || q < 0 || (!isCount && q === 0)) {
        toast.error(`${d.badQty}: ${productById.get(c.line.productId)?.name ?? ''}`)
        return
      }
    }
    setBusy(true)
    const { data, error } = await db(createClient()).rpc('dist_post_doc', {
      p_data: {
        kind, doc_date: date, warehouse_id: wh, to_warehouse_id: kind === 'transfer' ? toWh : null,
        supplier_id: needSupplier ? supplier : null, note: note.trim(),
        items: lines.map(l => ({ product_id: l.productId, qty: round3(l.qty ?? 0), price: priced && l.price !== null ? round2(l.price) : null })),
      },
    })
    setBusy(false)
    if (error) { toast.error(errText(error)); return }
    const res = data as { id: string; number: number }
    toast.success(`${d.posted}: № ${res.number}`)
    setLines([])
    router.push(`/distributsiya/hujjatlar/${res.id}`)
  }

  const whOpts = warehouses.filter(w => w.isActive).map(w => ({ value: w.id, label: w.name }))
  const supOpts = suppliers.filter(s => s.isActive || s.id === supplier).map(s => ({ value: s.id, label: s.name }))

  return (
    <Page>
      <PageHeader title={`${d.title}: ${docKind(kind)}`}
        actions={<Link href={DOC_LIST_PATH[kind]} className={btnOutline}
          onClick={e => { if (lines.length && !window.confirm(d.confirmLeave)) e.preventDefault() }}><ArrowLeft className="h-4 w-4" />{d.back}</Link>} />

      {kindForbidden && <p className="mb-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-700 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-300">{d.forbidden}</p>}

      <div className={cn(cardCls, 'mb-4 grid grid-cols-1 gap-3 p-4 sm:grid-cols-2 lg:grid-cols-4')}>
        <Field label={d.kind}>
          <Select value={kind} onChange={v => changeKind(v as DocKind)} options={allowedKinds.map(k => ({ value: k, label: docKind(k) }))} />
        </Field>
        <Field label={d.date} required><DateInput className={inputCls} value={date} onChange={e => setDate(e.target.value)} /></Field>
        <Field label={kind === 'transfer' ? d.fromWh : d.warehouse} required>
          <Select value={wh} onChange={setWh} options={whOpts} placeholder={d.choose} />
        </Field>
        {kind === 'transfer' && (
          <Field label={d.toWh} required><Select value={toWh} onChange={setToWh} options={whOpts.filter(o => o.value !== wh)} placeholder={d.choose} /></Field>
        )}
        {needSupplier && (
          <Field label={d.supplier} required><Select value={supplier} onChange={setSupplier} options={supOpts} placeholder={d.choose} /></Field>
        )}
        <Field label={d.note} className={cn(kind === 'transfer' || needSupplier ? 'sm:col-span-2 lg:col-span-4' : 'sm:col-span-2 lg:col-span-1')}>
          <input className={inputCls} value={note} maxLength={500} onChange={e => setNote(e.target.value)} />
        </Field>
      </div>

      <div className={cn(cardCls, 'p-4')}>
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <h2 className="mr-2 text-sm font-semibold text-gray-900 dark:text-gray-100">{d.lines}</h2>
          <div className="min-w-0 flex-1 basis-72">
            <ProductPicker products={products} exclude={inLines} onPick={addProduct} disabled={!wh}
              info={p => { const a = avail.get(p.id); return `${d.stock}: ${fmtQty(a?.qty ?? 0)}` }} />
          </div>
          {(isCount || isOut) && (
            <button type="button" className={btnOutline} disabled={!wh} onClick={() => loadMany(true)}><ListPlus className="h-4 w-4" />{d.loadStock}</button>
          )}
          {isCount && <button type="button" className={btnOutline} disabled={!wh} onClick={() => loadMany(false)}><ListPlus className="h-4 w-4" />{d.loadAll}</button>}
          {lines.length > 0 && <button type="button" className={btnOutline} onClick={() => setLines([])}>{d.clear}</button>}
        </div>
        {(kind === 'transfer' || kind === 'writeoff') && <p className="mb-2 text-xs text-gray-400">{d.costHint}</p>}
        {kind === 'supplier_return' && <p className="mb-2 text-xs text-gray-400">{d.srHint}</p>}
        {isCount && <p className="mb-2 text-xs text-gray-400">{d.countHint}</p>}

        <div className="overflow-x-auto">
          <table className="w-full min-w-[760px]">
            <thead>
              <tr>
                <th className={cn(thCls, 'w-10')}>#</th>
                <th className={thCls}>{d.product}</th>
                <th className={thCls}>{d.unit}</th>
                {isCount ? (
                  <>
                    <th className={cn(thCls, 'text-right')}>{d.book}</th>
                    <th className={cn(thCls, 'text-right')}>{d.counted}</th>
                    <th className={cn(thCls, 'text-right')}>{d.diff}</th>
                    <th className={cn(thCls, 'text-right')}>{d.cost}</th>
                    <th className={cn(thCls, 'text-right')}>{d.diffSum}</th>
                  </>
                ) : (
                  <>
                    <th className={cn(thCls, 'text-right')}>{isOut ? d.available : d.stock}</th>
                    <th className={cn(thCls, 'text-right')}>{d.qty}</th>
                    <th className={cn(thCls, 'text-right')}>{priced ? d.price : d.cost}</th>
                    <th className={cn(thCls, 'text-right')}>{d.sum}</th>
                  </>
                )}
                <th className={cn(thCls, 'w-10')} />
              </tr>
            </thead>
            <tbody>
              {calc.map((c, i) => {
                const p = productById.get(c.line.productId)
                const a = avail.get(c.line.productId)
                return (
                  <tr key={c.line.productId}>
                    <td className={cn(tdCls, 'text-gray-400 tabular-nums')}>{i + 1}</td>
                    <td className={cn(tdCls, 'max-w-[320px]')}>
                      <div className="truncate font-medium text-gray-900 dark:text-gray-100" title={p?.name}>{p?.name ?? '—'}</div>
                      {p?.code && <div className="text-xs text-gray-400">{p.code}</div>}
                    </td>
                    <td className={cn(tdCls, 'text-gray-500 dark:text-gray-400')}>{p ? unit(p.unit) : ''}</td>
                    {isCount ? (
                      <>
                        <td className={cn(tdCls, 'text-right tabular-nums')}>{fmtQty(c.book)}</td>
                        <td className={cn(tdCls, 'py-1 text-right')}>
                          <NumField value={c.line.qty} onChange={v => setLine(c.line.productId, { qty: v })} className="ml-auto h-8 w-28 text-right" autoFocus={lastAdded === c.line.productId} />
                        </td>
                        <td className={cn(tdCls, 'text-right font-medium tabular-nums', c.diff > 0 ? 'text-emerald-600 dark:text-emerald-400' : c.diff < 0 ? 'text-red-600 dark:text-red-400' : 'text-gray-400')}>
                          {c.diff > 0 ? '+' : ''}{fmtQty(c.diff)}
                        </td>
                        <td className={cn(tdCls, 'text-right tabular-nums text-gray-500 dark:text-gray-400')}>{fmtMoney(c.cost)}</td>
                        <td className={cn(tdCls, 'text-right tabular-nums')}>{fmtMoney(c.amount)}</td>
                      </>
                    ) : (
                      <>
                        <td className={cn(tdCls, 'text-right tabular-nums', c.over && 'text-red-600 dark:text-red-400')}>
                          {fmtQty(c.book)}
                          {isOut && a && a.reserved > 0 && <div className="text-xs text-gray-400">{d.available}: {fmtQty(a.available)}</div>}
                        </td>
                        <td className={cn(tdCls, 'py-1 text-right')}>
                          <NumField value={c.line.qty} onChange={v => setLine(c.line.productId, { qty: v })} autoFocus={lastAdded === c.line.productId}
                            className={cn('ml-auto h-8 w-28 text-right', c.over && 'border-red-400 dark:border-red-700')} />
                          {c.over && <div className="mt-0.5 text-xs text-red-600 dark:text-red-400">{d.over}</div>}
                        </td>
                        <td className={cn(tdCls, 'py-1 text-right')}>
                          {priced
                            ? <NumField value={c.line.price} onChange={v => setLine(c.line.productId, { price: v })} className="ml-auto h-8 w-32 text-right"
                                placeholder={kind === 'supplier_return' ? fmtMoney(c.cost) : '0'} />
                            : <span className="tabular-nums text-gray-500 dark:text-gray-400">{fmtMoney(c.cost)}</span>}
                        </td>
                        <td className={cn(tdCls, 'text-right font-medium tabular-nums')}>{fmtMoney(c.amount)}</td>
                      </>
                    )}
                    <td className={tdCls}>
                      <button type="button" title={d.remove} onClick={() => removeLine(c.line.productId)}
                        className="flex h-7 w-7 items-center justify-center rounded-lg text-red-500 hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-500/10"><Trash2 className="h-3.5 w-3.5" /></button>
                    </td>
                  </tr>
                )
              })}
              {lines.length === 0 && <tr><td colSpan={9} className={cn(tdCls, 'py-10 text-center text-gray-400')}>{d.noLines}</td></tr>}
            </tbody>
            {lines.length > 0 && (
              <tfoot>
                <tr className="bg-gray-50/60 dark:bg-gray-800/30">
                  <td className={cn(tdCls, 'font-semibold')} colSpan={3}>{d.total} · {lines.length} {d.lineCount}</td>
                  {isCount ? (
                    <>
                      <td className={tdCls} />
                      <td className={tdCls} />
                      <td className={cn(tdCls, 'text-right font-semibold tabular-nums')}>{totalDiff > 0 ? '+' : ''}{fmtQty(totalDiff)}</td>
                      <td className={tdCls} />
                      <td className={cn(tdCls, 'text-right font-semibold tabular-nums')}>{fmtMoney(totalAmount)}</td>
                    </>
                  ) : (
                    <>
                      <td className={tdCls} />
                      <td className={cn(tdCls, 'text-right font-semibold tabular-nums')}>{fmtQty(totalQty)}</td>
                      <td className={tdCls} />
                      <td className={cn(tdCls, 'text-right font-semibold tabular-nums')}>{fmtMoney(totalAmount)}</td>
                    </>
                  )}
                  <td className={tdCls} />
                </tr>
              </tfoot>
            )}
          </table>
        </div>
        <div className="mt-4 flex justify-end">
          <button type="button" className={btnPrimary} disabled={busy || !lines.length || kindForbidden} onClick={() => { void post() }}>
            <Send className="h-4 w-4" />{d.post}
          </button>
        </div>
      </div>
    </Page>
  )
}
