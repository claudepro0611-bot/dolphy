'use client'

// Client create / edit modal -> dist_save_client(p_id, p_data).
// dist_save_client overwrites every column on update, so p_data always carries
// the full record. Non-admins: the agent is fixed to themselves (DB enforces),
// credit limit / payment term / active / opening balance are admin-only.

import { useState } from 'react'
import { Crosshair, Loader2, X } from 'lucide-react'
import { toast } from '@/lib/toast'
import { createClient } from '@/lib/supabase/client'
import { db, tashkentToday, type DistClient } from '@/lib/distribution'
import { useDict, useDistError } from '@/lib/dist/i18n'
import { Field, Modal, NumField, Select, btnOutline, btnPrimary, inputCls, textareaCls, type DistRefs } from '@/components/distribution/kit'
import { DayPicker } from '@/components/distribution/DayPicker'
import { DistMap, parseLocation } from '@/components/distribution/Map'
import { S } from './strings'
import { getPosition } from './data'
import { DateInput } from '@/components/ui/date-input'

interface FormState {
  name: string; legalName: string; inn: string; phone: string; phone2: string; address: string; landmark: string; contactPerson: string
  territoryId: string; categoryId: string; agentId: string; expeditorId: string; priceTypeId: string
  creditLimit: number | null; paymentDays: number | null; visitDays: number[]; visitPeriodWeeks: number
  lat: number | null; lng: number | null; note: string; isActive: boolean; opening: number | null; openingDate: string
}

function initial(c: DistClient | null, agentId: string): FormState {
  return {
    name: c?.name ?? '', legalName: c?.legalName ?? '', inn: c?.inn ?? '', phone: c?.phone ?? '', phone2: c?.phone2 ?? '',
    address: c?.address ?? '', landmark: c?.landmark ?? '', contactPerson: c?.contactPerson ?? '',
    territoryId: c?.territoryId ?? '', categoryId: c?.categoryId ?? '', agentId: c ? c.agentId ?? '' : agentId,
    expeditorId: c?.expeditorId ?? '', priceTypeId: c?.priceTypeId ?? '',
    creditLimit: c?.creditLimit ?? null, paymentDays: c?.paymentDays ?? null, visitDays: c?.visitDays ?? [], visitPeriodWeeks: c?.visitPeriodWeeks ?? 1,
    lat: c?.lat ?? null, lng: c?.lng ?? null, note: c?.note ?? '', isActive: c?.isActive ?? true, opening: null, openingDate: tashkentToday(),
  }
}

/** Mount with a `key` per client so the form starts fresh each time it opens. */
export function ClientForm({ open, client, onClose, onSaved, refs, isAdmin, userId }: {
  open: boolean
  client: DistClient | null
  onClose: () => void
  onSaved: (id: string) => void
  refs: Pick<DistRefs, 'staff' | 'territories' | 'categories' | 'priceTypes'>
  isAdmin: boolean
  userId: string | null
}) {
  const d = useDict(S)
  const err = useDistError()
  const [f, setF] = useState<FormState>(() => initial(client, isAdmin ? '' : userId ?? ''))
  const [paste, setPaste] = useState('')
  const [locating, setLocating] = useState(false)
  const [saving, setSaving] = useState(false)
  const set = (p: Partial<FormState>) => setF(prev => ({ ...prev, ...p }))

  const agents = refs.staff.filter(s => s.isAgent || s.userId === f.agentId)
  const expeditors = refs.staff.filter(s => s.isExpeditor || s.userId === f.expeditorId)
  const refOpts = (rows: { id: string; name: string; isActive: boolean }[], cur: string) =>
    rows.filter(r => r.isActive || r.id === cur).map(r => ({ value: r.id, label: r.name }))
  const priceOpts = refs.priceTypes.filter(p => (p.kind === 'sale' && p.isActive) || p.id === f.priceTypeId).map(p => ({ value: p.id, label: p.name }))

  async function locate() {
    setLocating(true)
    const p = await getPosition()
    setLocating(false)
    if (!p) { toast.error(d.noGps); return }
    set(p)
  }

  async function save() {
    if (!f.name.trim()) { toast.error(d.required); return }
    setSaving(true)
    const p_data: Record<string, unknown> = {
      name: f.name.trim(), legal_name: f.legalName, inn: f.inn, phone: f.phone, phone2: f.phone2, address: f.address, landmark: f.landmark,
      contact_person: f.contactPerson, territory_id: f.territoryId || null, category_id: f.categoryId || null,
      agent_id: f.agentId || null, expeditor_id: f.expeditorId || null, price_type_id: f.priceTypeId || null,
      credit_limit: f.creditLimit, payment_days: f.paymentDays, visit_days: f.visitDays, visit_period_weeks: f.visitPeriodWeeks,
      lat: f.lat, lng: f.lng, note: f.note, is_active: f.isActive,
    }
    if (isAdmin && !client && f.opening !== null && f.opening !== 0) {
      p_data.opening_balance = f.opening
      p_data.opening_date = f.openingDate || null
    }
    const { data, error } = await db(createClient()).rpc('dist_save_client', { p_id: client?.id ?? null, p_data })
    setSaving(false)
    if (error) { toast.error(err(error)); return }
    toast.success(d.saved)
    onSaved(data as string)
  }

  const point = f.lat !== null && f.lng !== null ? { lat: f.lat, lng: f.lng } : null

  return (
    <Modal open={open} onClose={onClose} size="lg" title={client ? `${d.editClient} · ${client.name}` : d.newClient}
      footer={<>
        <button type="button" className={btnOutline} onClick={onClose}>{d.cancel}</button>
        <button type="button" className={btnPrimary} onClick={save} disabled={saving}>{saving && <Loader2 className="h-4 w-4 animate-spin" />}{d.save}</button>
      </>}>
      <div className="grid grid-cols-1 gap-x-4 gap-y-3 md:grid-cols-2">
        <Field label={d.name} required className="md:col-span-2">
          <input value={f.name} onChange={e => set({ name: e.target.value })} className={inputCls} maxLength={200} autoFocus />
        </Field>
        <Field label={d.legalName}><input value={f.legalName} onChange={e => set({ legalName: e.target.value })} className={inputCls} maxLength={200} /></Field>
        <Field label={d.inn}><input value={f.inn} onChange={e => set({ inn: e.target.value.replace(/\D/g, '') })} className={inputCls} maxLength={20} inputMode="numeric" /></Field>
        <Field label={d.phone}><input value={f.phone} onChange={e => set({ phone: e.target.value })} className={inputCls} placeholder="+998" maxLength={50} inputMode="tel" /></Field>
        <Field label={d.phone2}><input value={f.phone2} onChange={e => set({ phone2: e.target.value })} className={inputCls} placeholder="+998" maxLength={50} inputMode="tel" /></Field>
        <Field label={d.address}><input value={f.address} onChange={e => set({ address: e.target.value })} className={inputCls} maxLength={300} /></Field>
        <Field label={d.landmark}><input value={f.landmark} onChange={e => set({ landmark: e.target.value })} className={inputCls} maxLength={200} /></Field>
        <Field label={d.contactPerson}><input value={f.contactPerson} onChange={e => set({ contactPerson: e.target.value })} className={inputCls} maxLength={100} /></Field>
        <Field label={d.territory}><Select value={f.territoryId} onChange={v => set({ territoryId: v })} placeholder={d.none} options={refOpts(refs.territories, f.territoryId)} /></Field>
        <Field label={d.category}><Select value={f.categoryId} onChange={v => set({ categoryId: v })} placeholder={d.none} options={refOpts(refs.categories, f.categoryId)} /></Field>
        <Field label={d.agent} hint={isAdmin ? undefined : d.agentSelf}>
          <Select value={f.agentId} onChange={v => set({ agentId: v })} placeholder={d.none} disabled={!isAdmin}
            options={agents.map(s => ({ value: s.userId, label: s.fullName }))} />
        </Field>
        <Field label={d.expeditor}><Select value={f.expeditorId} onChange={v => set({ expeditorId: v })} placeholder={d.none} options={expeditors.map(s => ({ value: s.userId, label: s.fullName }))} /></Field>
        <Field label={d.priceType}><Select value={f.priceTypeId} onChange={v => set({ priceTypeId: v })} placeholder={d.none} options={priceOpts} /></Field>
        {isAdmin && (
          <div className="grid grid-cols-2 gap-3">
            <Field label={d.creditLimit}><NumField value={f.creditLimit} onChange={v => set({ creditLimit: v === null ? null : Math.max(0, v) })} placeholder={d.noLimit} /></Field>
            <Field label={d.paymentDays}><NumField value={f.paymentDays} onChange={v => set({ paymentDays: v === null ? null : Math.min(365, Math.max(0, Math.round(v))) })} /></Field>
          </div>
        )}
        <Field label={d.visitDays} className="md:col-span-2">
          <div className="flex flex-wrap items-center gap-3">
            <DayPicker value={f.visitDays} onChange={v => set({ visitDays: v })} />
            <select value={f.visitPeriodWeeks} onChange={e => set({ visitPeriodWeeks: Number(e.target.value) })} className={inputCls + ' w-44'} aria-label={d.visitPeriod}>
              {[1, 2, 3, 4, 5, 6, 7, 8].map(n => <option key={n} value={n}>{n === 1 ? d.everyWeek : d.everyNWeeks.replace('{n}', String(n))}</option>)}
            </select>
          </div>
        </Field>

        <div className="md:col-span-2 space-y-2">
          <span className="text-xs font-medium text-gray-600 dark:text-gray-400">{d.location}</span>
          <div className="flex flex-wrap items-center gap-2">
            <input value={paste} placeholder={d.pasteLocation} className={inputCls + ' min-w-0 flex-1'}
              onChange={e => { setPaste(e.target.value); const p = parseLocation(e.target.value); if (p) set(p) }} />
            <button type="button" className={btnOutline} onClick={locate} disabled={locating}>
              {locating ? <Loader2 className="h-4 w-4 animate-spin" /> : <Crosshair className="h-4 w-4" />}{d.currentLocation}
            </button>
            {point && <button type="button" className={btnOutline} onClick={() => { set({ lat: null, lng: null }); setPaste('') }}><X className="h-4 w-4" />{d.clearLocation}</button>}
          </div>
          <p className="text-xs text-gray-400">{point ? `${point.lat}, ${point.lng}` : d.pickOnMap}</p>
          {open && <DistMap value={point} onPick={(lat, lng) => set({ lat, lng })} height={240} />}
        </div>

        <Field label={d.note} className="md:col-span-2"><textarea value={f.note} onChange={e => set({ note: e.target.value })} className={textareaCls} maxLength={500} /></Field>

        {isAdmin && (
          <label className="flex items-center gap-2 text-sm text-gray-700 dark:text-gray-300">
            <input type="checkbox" checked={f.isActive} onChange={e => set({ isActive: e.target.checked })} className="h-4 w-4 accent-slate-900 dark:accent-gray-100" />
            {d.active}
          </label>
        )}
        {isAdmin && !client && (
          <div className="md:col-span-2 grid grid-cols-1 gap-3 rounded-lg border border-gray-100 dark:border-gray-800 p-3 sm:grid-cols-2">
            <Field label={d.openingBalance} hint={d.openingHint}><NumField value={f.opening} onChange={v => set({ opening: v })} /></Field>
            <Field label={d.openingDate}><DateInput value={f.openingDate} onChange={e => set({ openingDate: e.target.value })} className={inputCls} /></Field>
          </div>
        )}
      </div>
    </Modal>
  )
}
