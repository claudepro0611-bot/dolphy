'use client'

import { useState } from 'react'
import { createClient } from '@/lib/supabase/client'
import { toast } from '@/lib/toast'
import { useDict, useDistError } from '@/lib/dist/i18n'
import { DIST_UNITS, db, type DistGroup, type DistPriceType, type DistProduct, type DistUnit } from '@/lib/distribution'
import { Field, Modal, NumField, Select, btnOutline, btnPrimary, inputCls } from '@/components/distribution/kit'
import { Check, useCatalogLabels } from './shared'

const D = {
  uz: {
    newTitle: 'Yangi mahsulot', editTitle: 'Mahsulotni tahrirlash', name: 'Nomi', code: 'Kodi', barcode: 'Shtrix-kod', group: 'Guruh', noGroup: 'Guruhsiz',
    unit: "O'lchov birligi", packQty: 'Blokdagi soni', weight: "Og'irligi (kg)", minStock: 'Minimal qoldiq', sort: 'Tartib', active: 'Faol',
    prices: 'Narxlar', sale: 'sotuv', purchase: 'xarid', inactive: 'nofaol', save: 'Saqlash', cancel: 'Bekor qilish', saved: 'Saqlandi', nameRequired: 'Nomini kiriting',
    packHint: '1 blok / quti ichidagi dona soni',
  },
  ru: {
    newTitle: 'Новый товар', editTitle: 'Редактирование товара', name: 'Название', code: 'Код', barcode: 'Штрихкод', group: 'Группа', noGroup: 'Без группы',
    unit: 'Единица измерения', packQty: 'Кол-во в блоке', weight: 'Вес (кг)', minStock: 'Минимальный остаток', sort: 'Сортировка', active: 'Активен',
    prices: 'Цены', sale: 'продажа', purchase: 'закупка', inactive: 'неактивен', save: 'Сохранить', cancel: 'Отмена', saved: 'Сохранено', nameRequired: 'Введите название',
    packHint: 'Количество штук в 1 блоке / коробке',
  },
  en: {
    newTitle: 'New product', editTitle: 'Edit product', name: 'Name', code: 'Code', barcode: 'Barcode', group: 'Group', noGroup: 'No group',
    unit: 'Unit', packQty: 'Pieces per pack', weight: 'Weight (kg)', minStock: 'Minimum stock', sort: 'Sort order', active: 'Active',
    prices: 'Prices', sale: 'sale', purchase: 'purchase', inactive: 'inactive', save: 'Save', cancel: 'Cancel', saved: 'Saved', nameRequired: 'Enter the name',
    packHint: 'Pieces in 1 block / box',
  },
} as const

interface Form {
  name: string; code: string; barcode: string; groupId: string; unit: DistUnit; packQty: number | null; weightKg: number | null
  minStock: number | null; sort: number | null; isActive: boolean; prices: Record<string, number | null>
}

function initForm(p: DistProduct | null, types: DistPriceType[], prices: Map<string, Map<string, number>>): Form {
  const pr: Record<string, number | null> = {}
  for (const t of types) pr[t.id] = p ? prices.get(t.id)?.get(p.id) ?? null : null
  return {
    name: p?.name ?? '', code: p?.code ?? '', barcode: p?.barcode ?? '', groupId: p?.groupId ?? '', unit: p?.unit ?? 'dona',
    packQty: p?.packQty ?? 1, weightKg: p?.weightKg ?? 0, minStock: p?.minStock ?? 0, sort: p?.sort ?? 0, isActive: p?.isActive ?? true, prices: pr,
  }
}

/** Create / edit modal. Mount it with a `key` per product so the form re-initialises. */
export function ProductForm({ open, product, groups, priceTypes, prices, onClose, onSaved }: {
  open: boolean; product: DistProduct | null; groups: DistGroup[]; priceTypes: DistPriceType[]; prices: Map<string, Map<string, number>>
  onClose: () => void; onSaved: () => void
}) {
  const d = useDict(D)
  const { unit } = useCatalogLabels()
  const errText = useDistError()
  const [f, setF] = useState<Form>(() => initForm(product, priceTypes, prices))
  const [busy, setBusy] = useState(false)
  const set = <K extends keyof Form>(k: K, v: Form[K]) => setF(prev => ({ ...prev, [k]: v }))

  async function save() {
    if (!f.name.trim()) { toast.error(d.nameRequired); return }
    setBusy(true)
    const { error } = await db(createClient()).rpc('dist_save_product', {
      p_id: product?.id ?? null,
      p_data: {
        name: f.name.trim(), code: f.code.trim(), barcode: f.barcode.trim(), group_id: f.groupId || null, unit: f.unit,
        pack_qty: f.packQty && f.packQty > 0 ? f.packQty : 1, weight_kg: f.weightKg ?? 0, min_stock: f.minStock ?? 0, sort: Math.round(f.sort ?? 0),
        is_active: f.isActive, prices: f.prices,
      },
    })
    setBusy(false)
    if (error) { toast.error(errText(error)); return }
    toast.success(d.saved)
    onSaved()
  }

  const groupOpts = groups.filter(g => g.isActive || g.id === f.groupId).map(g => ({ value: g.id, label: g.name }))
  const types = [...priceTypes].sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === 'sale' ? -1 : 1))

  return (
    <Modal open={open} onClose={onClose} size="lg" title={product ? d.editTitle : d.newTitle}
      footer={<>
        <button type="button" className={btnOutline} onClick={onClose}>{d.cancel}</button>
        <button type="button" className={btnPrimary} disabled={busy} onClick={() => { void save() }}>{d.save}</button>
      </>}>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field label={d.name} required className="sm:col-span-2">
          <input className={inputCls} value={f.name} maxLength={200} autoFocus onChange={e => set('name', e.target.value)} />
        </Field>
        <Field label={d.code}><input className={inputCls} value={f.code} maxLength={50} onChange={e => set('code', e.target.value)} /></Field>
        <Field label={d.barcode}><input className={inputCls} value={f.barcode} maxLength={50} onChange={e => set('barcode', e.target.value)} /></Field>
        <Field label={d.group}><Select value={f.groupId} onChange={v => set('groupId', v)} options={groupOpts} placeholder={d.noGroup} /></Field>
        <Field label={d.unit}>
          <Select value={f.unit} onChange={v => set('unit', v as DistUnit)} options={DIST_UNITS.map(u => ({ value: u, label: unit(u) }))} />
        </Field>
        <Field label={d.packQty} hint={d.packHint}><NumField value={f.packQty} onChange={v => set('packQty', v)} /></Field>
        <Field label={d.weight}><NumField value={f.weightKg} onChange={v => set('weightKg', v)} /></Field>
        <Field label={d.minStock}><NumField value={f.minStock} onChange={v => set('minStock', v)} /></Field>
        <Field label={d.sort}><NumField value={f.sort} onChange={v => set('sort', v)} /></Field>
        <div className="sm:col-span-2"><Check checked={f.isActive} onChange={v => set('isActive', v)} label={d.active} /></div>
      </div>
      {types.length > 0 && (
        <div className="mt-5">
          <p className="mb-2 text-sm font-semibold text-gray-900 dark:text-gray-100">{d.prices}</p>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {types.map(t => (
              <Field key={t.id} label={`${t.name} · ${t.kind === 'sale' ? d.sale : d.purchase}${t.isActive ? '' : ` (${d.inactive})`}`}>
                <NumField value={f.prices[t.id] ?? null} onChange={v => setF(prev => ({ ...prev, prices: { ...prev.prices, [t.id]: v } }))} placeholder="—" />
              </Field>
            ))}
          </div>
        </div>
      )}
    </Modal>
  )
}
