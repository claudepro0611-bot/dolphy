'use client'

import { useState } from 'react'
import { createClient } from '@/lib/supabase/client'
import { toast } from '@/lib/toast'
import { useDict, useDistError } from '@/lib/dist/i18n'
import { db, type DistStaff, type DistWarehouse } from '@/lib/distribution'
import { Field, Modal, Select, btnOutline, btnPrimary, inputCls } from '@/components/distribution/kit'
import { Check } from './shared'

const D = {
  uz: {
    newTitle: 'Yangi ombor', editTitle: 'Omborni tahrirlash', name: 'Nomi', kind: 'Turi', main: 'Asosiy ombor', van: 'Mashina (van-ombor)',
    staff: "Mas'ul xodim (ekspeditor / agent)", noStaff: 'Biriktirilmagan', active: 'Faol', save: 'Saqlash', cancel: 'Bekor qilish', saved: 'Saqlandi',
    nameRequired: 'Nomini kiriting', vanHint: "Van-ombor — mashinadagi tovar; ekspeditor yoki van-agentga biriktiriladi.",
  },
  ru: {
    newTitle: 'Новый склад', editTitle: 'Редактирование склада', name: 'Название', kind: 'Тип', main: 'Основной склад', van: 'Машина (ван-склад)',
    staff: 'Ответственный (экспедитор / агент)', noStaff: 'Не назначен', active: 'Активен', save: 'Сохранить', cancel: 'Отмена', saved: 'Сохранено',
    nameRequired: 'Введите название', vanHint: 'Ван-склад — товар в машине; привязывается к экспедитору или ван-агенту.',
  },
  en: {
    newTitle: 'New warehouse', editTitle: 'Edit warehouse', name: 'Name', kind: 'Kind', main: 'Main warehouse', van: 'Vehicle (van stock)',
    staff: 'Responsible (expeditor / agent)', noStaff: 'Not assigned', active: 'Active', save: 'Save', cancel: 'Cancel', saved: 'Saved',
    nameRequired: 'Enter the name', vanHint: 'A van warehouse is the stock in a vehicle, assigned to an expeditor or van agent.',
  },
} as const

export function WarehouseForm({ open, warehouse, staff, onClose, onSaved }: {
  open: boolean; warehouse: DistWarehouse | null; staff: DistStaff[]; onClose: () => void; onSaved: () => void
}) {
  const d = useDict(D)
  const errText = useDistError()
  const [name, setName] = useState(warehouse?.name ?? '')
  const [kind, setKind] = useState<'main' | 'van'>(warehouse?.kind ?? 'main')
  const [staffId, setStaffId] = useState(warehouse?.staffId ?? '')
  const [isActive, setIsActive] = useState(warehouse?.isActive ?? true)
  const [busy, setBusy] = useState(false)

  const people = staff.filter(s => (s.isExpeditor || s.isAgent || s.userId === staffId) && (s.status === 'active' || s.userId === staffId))

  async function save() {
    if (!name.trim()) { toast.error(d.nameRequired); return }
    setBusy(true)
    const { error } = await db(createClient()).rpc('dist_save_warehouse', {
      p_id: warehouse?.id ?? null, p_data: { name: name.trim(), kind, staff_id: staffId || null, is_active: isActive },
    })
    setBusy(false)
    if (error) { toast.error(errText(error)); return }
    toast.success(d.saved)
    onSaved()
  }

  return (
    <Modal open={open} onClose={onClose} size="sm" title={warehouse ? d.editTitle : d.newTitle}
      footer={<>
        <button type="button" className={btnOutline} onClick={onClose}>{d.cancel}</button>
        <button type="button" className={btnPrimary} disabled={busy} onClick={() => { void save() }}>{d.save}</button>
      </>}>
      <div className="space-y-3">
        <Field label={d.name} required><input className={inputCls} value={name} maxLength={100} autoFocus onChange={e => setName(e.target.value)} /></Field>
        <Field label={d.kind} hint={kind === 'van' ? d.vanHint : undefined}>
          <Select value={kind} onChange={v => setKind(v as 'main' | 'van')} options={[{ value: 'main', label: d.main }, { value: 'van', label: d.van }]} />
        </Field>
        <Field label={d.staff}>
          <Select value={staffId} onChange={setStaffId} placeholder={d.noStaff} options={people.map(s => ({ value: s.userId, label: s.fullName }))} />
        </Field>
        <Check checked={isActive} onChange={setIsActive} label={d.active} />
      </div>
    </Modal>
  )
}
