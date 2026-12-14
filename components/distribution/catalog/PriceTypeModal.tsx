'use client'

import { useState } from 'react'
import { createClient } from '@/lib/supabase/client'
import { toast } from '@/lib/toast'
import { useDict, useDistError } from '@/lib/dist/i18n'
import { db, type DistPriceType } from '@/lib/distribution'
import { Field, Modal, Select, btnOutline, btnPrimary, inputCls } from '@/components/distribution/kit'
import { Check } from './shared'

const D = {
  uz: {
    newTitle: 'Yangi narx turi', editTitle: 'Narx turini tahrirlash', name: 'Nomi', kind: 'Turi', sale: 'Sotuv narxi', purchase: 'Xarid narxi',
    def: "Asosiy (shu turdagi standart narx)", active: 'Faol', save: 'Saqlash', cancel: 'Bekor qilish', saved: 'Saqlandi', nameRequired: 'Nomini kiriting',
    defHint: "Mijozga narx turi biriktirilmagan bo'lsa, asosiy sotuv narxi ishlatiladi; asosiy xarid narxi kirim hujjatida taklif qilinadi.",
  },
  ru: {
    newTitle: 'Новый тип цены', editTitle: 'Редактирование типа цены', name: 'Название', kind: 'Вид', sale: 'Цена продажи', purchase: 'Цена закупки',
    def: 'Основной (по умолчанию для этого вида)', active: 'Активен', save: 'Сохранить', cancel: 'Отмена', saved: 'Сохранено', nameRequired: 'Введите название',
    defHint: 'Если у клиента не указан тип цены, используется основная цена продажи; основная цена закупки подставляется в приход.',
  },
  en: {
    newTitle: 'New price type', editTitle: 'Edit price type', name: 'Name', kind: 'Kind', sale: 'Sale price', purchase: 'Purchase price',
    def: 'Default (for this kind)', active: 'Active', save: 'Save', cancel: 'Cancel', saved: 'Saved', nameRequired: 'Enter the name',
    defHint: 'Clients without a price type use the default sale price; the default purchase price is suggested in receipts.',
  },
} as const

export function PriceTypeModal({ open, type, onClose, onSaved }: { open: boolean; type: DistPriceType | null; onClose: () => void; onSaved: () => void }) {
  const d = useDict(D)
  const errText = useDistError()
  const [name, setName] = useState(type?.name ?? '')
  const [kind, setKind] = useState<'sale' | 'purchase'>(type?.kind ?? 'sale')
  const [isDefault, setIsDefault] = useState(type?.isDefault ?? false)
  const [isActive, setIsActive] = useState(type?.isActive ?? true)
  const [busy, setBusy] = useState(false)

  async function save() {
    if (!name.trim()) { toast.error(d.nameRequired); return }
    setBusy(true)
    const { error } = await db(createClient()).rpc('dist_save_price_type', {
      p_id: type?.id ?? null, p_data: { name: name.trim(), kind, is_default: isDefault, is_active: isActive },
    })
    setBusy(false)
    if (error) { toast.error(errText(error)); return }
    toast.success(d.saved)
    onSaved()
  }

  return (
    <Modal open={open} onClose={onClose} size="sm" title={type ? d.editTitle : d.newTitle}
      footer={<>
        <button type="button" className={btnOutline} onClick={onClose}>{d.cancel}</button>
        <button type="button" className={btnPrimary} disabled={busy} onClick={() => { void save() }}>{d.save}</button>
      </>}>
      <div className="space-y-3">
        <Field label={d.name} required><input className={inputCls} value={name} maxLength={100} autoFocus onChange={e => setName(e.target.value)} /></Field>
        <Field label={d.kind}>
          <Select value={kind} onChange={v => setKind(v as 'sale' | 'purchase')} options={[{ value: 'sale', label: d.sale }, { value: 'purchase', label: d.purchase }]} />
        </Field>
        <div className="flex flex-col gap-2">
          <Check checked={isDefault} onChange={setIsDefault} label={d.def} />
          <Check checked={isActive} onChange={setIsActive} label={d.active} />
        </div>
        <p className="text-xs text-gray-400">{d.defHint}</p>
      </div>
    </Modal>
  )
}
