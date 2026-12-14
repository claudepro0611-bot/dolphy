'use client'

// Distributsiya -> Savdo jamoasi (SD "Торговая команда"): one page per role.
//  agent       ИД / Ф.И.О. / Логин / Телефон / Тип / Код / Супервайзер / Типы цен / Клиенты / Доступ
//  supervisor  Ф.И.О. / Логин / Телефон / Агенты / Доступ
//  expeditor   Ф.И.О. / Логин / Телефон / Машина / Адрес / Доступ к приложению
// Add = new Jamoa user (login + password) or mark an existing one; row = edit;
// SD group processing with checkboxes.

import { useCallback, useEffect, useMemo, useState } from 'react'
import { Plus, Layers, Users } from 'lucide-react'
import { toast } from '@/lib/toast'
import { cn } from '@/lib/utils'
import { createClient } from '@/lib/supabase/client'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { useSession } from '@/lib/session/SessionContext'
import { DataTable, FilterSearchInput, filterControlCls, type DataTableColumn, type DataTableFilter } from '@/components/ui/data-table'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { ActionMenu } from '@/components/distribution/ActionMenu'
import { createDistStaff, setDistStaffStatus, updateDistStaffUser, type StaffKind } from '@/app/(dashboard)/distributsiya/actions'
import { db, distErrorKey, fetchAll, fetchPriceTypes, fetchStaff, type DistPriceType, type DistStaff } from '@/lib/distribution'

const inputCls = 'h-9 w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 text-sm text-gray-900 dark:text-gray-100 outline-none focus:border-gray-400 dark:focus:border-gray-500'
const labelCls = 'mb-1 block text-[13px] font-medium text-gray-700 dark:text-gray-300'
const flagKey: Record<StaffKind, 'isAgent' | 'isSupervisor' | 'isExpeditor'> = { agent: 'isAgent', supervisor: 'isSupervisor', expeditor: 'isExpeditor' }
const flagCol: Record<StaffKind, string> = { agent: 'is_agent', supervisor: 'is_supervisor', expeditor: 'is_expeditor' }
type Grp = 'supervisor' | 'prices' | 'type' | 'activate' | 'deactivate' | 'unassign'

interface Form {
  fullName: string; login: string; password: string; phone: string; branchId: string; code: string; vehicle: string; address: string
  agentType: DistStaff['agentType']; supervisorId: string; priceListIds: string[]; active: boolean
}

export function StaffPage({ kind }: { kind: StaffKind }) {
  const { t } = useLanguage()
  const { branches, activeBranchId } = useSession()
  const [staff, setStaff] = useState<DistStaff[]>([])
  const [priceLists, setPriceLists] = useState<DistPriceType[]>([])
  const [clientCount, setClientCount] = useState<Map<string, number>>(new Map())
  const [loading, setLoading] = useState(true)
  const [search, setSearch] = useState('')
  const [statusFilter, setStatusFilter] = useState<'active' | 'inactive' | 'all'>('active')
  const [supFilter, setSupFilter] = useState('')
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [mode, setMode] = useState<'new' | 'existing' | 'edit' | null>(null)
  const [editing, setEditing] = useState<DistStaff | null>(null)
  const [existingId, setExistingId] = useState('')
  const [f, setF] = useState<Form | null>(null)
  const [grp, setGrp] = useState<Grp | null>(null)
  const [grpValue, setGrpValue] = useState('')
  const [grpList, setGrpList] = useState<string[]>([])
  const [saving, setSaving] = useState(false)
  const [formError, setFormError] = useState('')
  const set = (patch: Partial<Form>) => setF(prev => (prev ? { ...prev, ...patch } : prev))
  const fail = (m: string) => { setFormError(m); toast.error(m) }
  const activeBranches = branches.filter(b => b.isActive)

  const load = useCallback(async () => {
    setLoading(true)
    const s = createClient()
    // Agent price types = the section's own sale price types (dist_price_types, kind 'sale').
    const [st, pt, cl] = await Promise.all([
      fetchStaff(s), fetchPriceTypes(s),
      fetchAll<{ id: string; agent_id: string | null; is_active: boolean }>(s, 'dist_clients', 'id, agent_id, is_active').catch(() => []),
    ])
    const cc = new Map<string, number>()
    for (const c of cl) if (c.agent_id && c.is_active) cc.set(c.agent_id, (cc.get(c.agent_id) ?? 0) + 1)
    setStaff(st); setPriceLists(pt.filter(p => p.kind === 'sale')); setClientCount(cc); setSelected(new Set()); setLoading(false)
  }, [])
  useEffect(() => { void load() }, [load])

  const mine = useMemo(() => staff.filter(s => s[flagKey[kind]]), [staff, kind])
  const supervisors = useMemo(() => staff.filter(s => s.isSupervisor), [staff])
  const nameOf = useMemo(() => new Map(staff.map(s => [s.userId, s.fullName])), [staff])
  const plOf = useMemo(() => new Map(priceLists.map(p => [p.id, p.name])), [priceLists])
  const agentsOf = useMemo(() => { const m = new Map<string, number>(); for (const s of staff) if (s.isAgent && s.supervisorId) m.set(s.supervisorId, (m.get(s.supervisorId) ?? 0) + 1); return m }, [staff])

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    return mine.filter(s => (statusFilter === 'all' || s.status === statusFilter) && (!supFilter || s.supervisorId === supFilter)
      && (!q || `${s.fullName} ${s.login} ${s.phone} ${s.code} ${s.vehicle}`.toLowerCase().includes(q)))
  }, [mine, search, statusFilter, supFilter])

  const toggle = (id: string) => setSelected(prev => { const n = new Set(prev); if (n.has(id)) n.delete(id); else n.add(id); return n })
  const allOn = filtered.length > 0 && filtered.every(r => selected.has(r.userId))

  function openNew() {
    setFormError(''); setEditing(null); setMode('new')
    setF({ fullName: '', login: '', password: '', phone: '', branchId: activeBranchId ?? activeBranches.find(b => b.isDefault)?.id ?? activeBranches[0]?.id ?? '', code: '', vehicle: '', address: '', agentType: 'agent', supervisorId: '', priceListIds: [], active: true })
  }
  function openEdit(s: DistStaff) {
    setFormError(''); setEditing(s); setMode('edit')
    setF({ fullName: s.fullName, login: s.login, password: '', phone: s.phone, branchId: '', code: s.code, vehicle: s.vehicle, address: s.address, agentType: s.agentType, supervisorId: s.supervisorId ?? '', priceListIds: s.priceListIds, active: s.status === 'active' })
  }

  const distFields = (x: Form) => ({
    code: x.code, ...(kind === 'expeditor' ? { vehicle: x.vehicle, address: x.address } : {}),
    ...(kind === 'agent' ? { agent_type: x.agentType, supervisor_id: x.supervisorId || null, price_list_ids: x.priceListIds } : {}),
  })

  const serverError = (e: string) => (e === 'no_branch' ? t('dist.team.noBranch') : e === 'forbidden' ? t('dist.team.ownerOnly') : e)

  async function save() {
    if (!f) return
    setFormError('')
    if (mode === 'new') {
      if (!f.fullName.trim()) { fail(t('dist.team.needName')); return }
      if (!f.login.trim()) { fail(t('dist.team.needLogin')); return }
      if (f.password.length < 8) { fail(t('dist.team.passwordShort')); return }
    }
    setSaving(true)
    try {
      if (mode === 'new') {
        const r = await createDistStaff({ kind, fullName: f.fullName, login: f.login, password: f.password, phone: f.phone, branchId: f.branchId, code: f.code, vehicle: f.vehicle, address: f.address, agentType: f.agentType, supervisorId: f.supervisorId || null })
        if ('error' in r) { fail(serverError(r.error)); return }
        if (kind === 'agent' && f.priceListIds.length) await db(createClient()).rpc('dist_save_staff_v2', { p_user_ids: [r.userId], p_data: { price_list_ids: f.priceListIds } })
      } else if (mode === 'existing') {
        if (!existingId) { fail(t('dist.team.pickUser')); return }
        const { error } = await db(createClient()).rpc('dist_save_staff_v2', { p_user_ids: [existingId], p_data: { [flagCol[kind]]: true, ...distFields(f) } })
        if (error) { fail(t(distErrorKey(error.message))); return }
      } else if (editing) {
        const u = await updateDistStaffUser(editing.userId, { fullName: f.fullName, phone: f.phone, status: f.active ? 'active' : 'inactive', password: f.password || undefined })
        if ('error' in u) { fail(u.error === 'password_short' ? t('dist.team.passwordShort') : serverError(u.error)); return }
        const { error } = await db(createClient()).rpc('dist_save_staff_v2', { p_user_ids: [editing.userId], p_data: distFields(f) })
        if (error) { fail(t(distErrorKey(error.message))); return }
      }
      toast.success(t('dist.saved'))
      setMode(null)
      void load()
    } catch (e) {
      fail(e instanceof Error ? e.message : t('dist.err.generic'))
    } finally {
      setSaving(false)
    }
  }

  async function runGroup(g: Grp, value?: string) {
    const ids = [...selected]
    if (!ids.length) { toast.error(t('dist.grp.selectFirst')); return }
    if ((g === 'supervisor' || g === 'type' || g === 'prices') && value === undefined) { setGrpValue(g === 'type' ? 'agent' : ''); setGrpList([]); setGrp(g); return }
    setSaving(true)
    try {
      if (g === 'activate' || g === 'deactivate') {
        const r = await setDistStaffStatus(ids, g === 'activate' ? 'active' : 'inactive')
        if ('error' in r) { toast.error(r.error); return }
        toast.success(`${t('dist.saved')}: ${r.count}`)
      } else {
        const data = g === 'supervisor' ? { supervisor_id: value || null } : g === 'type' ? { agent_type: value } : g === 'prices' ? { price_list_ids: grpList } : { [flagCol[kind]]: false }
        const { data: n, error } = await db(createClient()).rpc('dist_save_staff_v2', { p_user_ids: ids, p_data: data })
        if (error) { toast.error(t(distErrorKey(error.message))); return }
        toast.success(`${t('dist.saved')}: ${n}`)
      }
      setGrp(null)
      void load()
    } finally {
      setSaving(false)
    }
  }

  const typeLabel = (x: DistStaff['agentType']) => t(`dist.team.type.${x}` as 'dist.team.type.agent')
  const accessPill = (s: DistStaff) => <span className={cn('rounded-full px-2 py-0.5 text-xs font-medium', s.status === 'active' ? 'bg-green-100 text-green-700 dark:bg-green-500/10 dark:text-green-400' : 'bg-gray-100 text-gray-500 dark:bg-gray-800 dark:text-gray-400')}>{t(s.status === 'active' ? 'dist.team.accessOn' : 'dist.team.accessOff')}</span>

  const columns: DataTableColumn<DistStaff>[] = [
    {
      id: 'sel', label: '', hideable: false,
      header: <input type="checkbox" checked={allOn} onChange={() => setSelected(allOn ? new Set() : new Set(filtered.map(r => r.userId)))} className="h-4 w-4 accent-slate-900" aria-label={t('dist.list.selectAll')} />,
      render: r => <input type="checkbox" checked={selected.has(r.userId)} onClick={e => e.stopPropagation()} onChange={() => toggle(r.userId)} className="h-4 w-4 accent-slate-900" />,
    },
    { id: 'name', label: t('dist.team.fullName'), render: r => r.fullName, sortValue: r => r.fullName, hideable: false, className: 'font-medium text-gray-900 dark:text-gray-100' },
    { id: 'login', label: t('dist.team.login'), render: r => r.login || '—', sortValue: r => r.login, className: 'font-mono text-xs text-gray-600 dark:text-gray-400' },
    { id: 'phone', label: t('dist.col.phone'), render: r => r.phone || '—', className: 'tabular-nums text-gray-500' },
    ...(kind === 'agent' ? [
      { id: 'type', label: t('dist.col.type'), render: (r: DistStaff) => typeLabel(r.agentType), sortValue: (r: DistStaff) => r.agentType },
      { id: 'code', label: t('dist.team.code'), render: (r: DistStaff) => r.code || '—', sortValue: (r: DistStaff) => r.code },
      { id: 'sup', label: t('dist.team.supervisor'), render: (r: DistStaff) => nameOf.get(r.supervisorId ?? '') ?? '—', sortValue: (r: DistStaff) => nameOf.get(r.supervisorId ?? '') ?? '' },
      { id: 'prices', label: t('dist.team.priceTypes'), render: (r: DistStaff) => (r.priceListIds.length ? r.priceListIds.map(id => plOf.get(id)).filter(Boolean).join(', ') : t('dist.team.allPrices')), maxWidth: 220 },
      { id: 'clients', label: t('dist.team.clients'), align: 'right' as const, render: (r: DistStaff) => clientCount.get(r.userId) ?? 0, sortValue: (r: DistStaff) => clientCount.get(r.userId) ?? 0, className: 'tabular-nums' },
    ] : []),
    ...(kind === 'supervisor' ? [
      { id: 'agents', label: t('dist.team.agents'), align: 'right' as const, render: (r: DistStaff) => agentsOf.get(r.userId) ?? 0, sortValue: (r: DistStaff) => agentsOf.get(r.userId) ?? 0, className: 'tabular-nums' },
    ] : []),
    ...(kind === 'expeditor' ? [
      { id: 'vehicle', label: t('dist.set.vehicle'), render: (r: DistStaff) => r.vehicle || '—', sortValue: (r: DistStaff) => r.vehicle },
      { id: 'address', label: t('dist.col.address'), render: (r: DistStaff) => r.address || '—', maxWidth: 200, className: 'text-gray-500' },
    ] : []),
    { id: 'access', label: t('dist.team.access'), render: accessPill, sortValue: r => r.status },
  ]

  const filters: DataTableFilter[] = [
    { id: 'status', label: t('dist.team.access'), render: () => <select value={statusFilter} onChange={e => setStatusFilter(e.target.value as 'active' | 'inactive' | 'all')} className={filterControlCls}><option value="active">{t('dist.team.accessOn')}</option><option value="inactive">{t('dist.team.accessOff')}</option><option value="all">{t('common.all')}</option></select> },
    ...(kind === 'agent' ? [{ id: 'sup', label: t('dist.team.supervisor'), render: () => <select value={supFilter} onChange={e => setSupFilter(e.target.value)} className={filterControlCls}><option value="">{t('common.all')}</option>{supervisors.map(s => <option key={s.userId} value={s.userId}>{s.fullName}</option>)}</select> }] : []),
    { id: 'search', label: t('common.search'), wide: true, render: () => <FilterSearchInput value={search} onChange={setSearch} placeholder={t('dist.team.search')} /> },
  ]

  const groupItems = [
    ...(kind === 'agent' ? [
      { key: 'supervisor', label: t('dist.team.grp.supervisor'), onClick: () => { void runGroup('supervisor') } },
      { key: 'prices', label: t('dist.team.grp.prices'), onClick: () => { void runGroup('prices') } },
      { key: 'type', label: t('dist.team.grp.type'), onClick: () => { void runGroup('type') } },
    ] : []),
    { key: 'activate', label: t('dist.team.grp.activate'), onClick: () => { void runGroup('activate') }, separatorBefore: kind === 'agent' },
    { key: 'deactivate', label: t('dist.team.grp.deactivate'), onClick: () => { void runGroup('deactivate') } },
    { key: 'unassign', label: t(`dist.team.grp.unassign_${kind}` as 'dist.team.grp.unassign_agent'), onClick: () => { void runGroup('unassign', '') }, separatorBefore: true, danger: true },
  ]

  const candidates = staff.filter(s => !s[flagKey[kind]] && s.status === 'active')

  return (
    <div className="space-y-5">
      <h1 className="sr-only">{t(`dist.nav.${kind}s` as 'dist.nav.agents')}</h1>
      <DataTable
        tableId={`dist-team-${kind}`} rows={filtered} columns={columns} getRowId={r => r.userId} loading={loading}
        emptyIcon={Users} emptyText={t('dist.team.empty')} onRowClick={openEdit} resetKey={`${search}|${statusFilter}|${supFilter}`}
        filters={filters}
        beforeTable={<div className="flex flex-wrap items-center gap-2">
          <ActionMenu primary label={t(`dist.team.add_${kind}` as 'dist.team.add_agent')} icon={<Plus className="h-4 w-4" />} items={[
            { key: 'new', label: t('dist.team.addNew'), onClick: openNew },
            { key: 'existing', label: t('dist.team.addExisting'), onClick: () => { setEditing(null); setExistingId(''); setMode('existing'); setF({ fullName: '', login: '', password: '', phone: '', branchId: '', code: '', vehicle: '', address: '', agentType: 'agent', supervisorId: '', priceListIds: [], active: true }) } },
          ]} />
          <ActionMenu label={t('dist.grp.title')} icon={<Layers className="h-4 w-4" />} badge={selected.size} disabled={saving} items={groupItems} />
          {selected.size > 0 && <span className="ml-auto text-sm text-blue-700 dark:text-blue-300">{t('dist.list.selected')}: <b>{selected.size}</b></span>}
        </div>}
      />

      <Dialog open={mode !== null} onOpenChange={o => { if (!o) setMode(null) }}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader><DialogTitle>{mode === 'edit' ? editing?.fullName : t(`dist.team.add_${kind}` as 'dist.team.add_agent')}</DialogTitle></DialogHeader>
          {f && (
            <div className="grid grid-cols-2 gap-3">
              {mode === 'existing' ? (
                <label className="col-span-2 block"><span className={labelCls}>{t('dist.set.user')} *</span>
                  <select value={existingId} onChange={e => setExistingId(e.target.value)} className={inputCls}>
                    <option value="">{t('dist.team.pickUser')}</option>
                    {candidates.map(s => <option key={s.userId} value={s.userId}>{s.fullName} ({s.login})</option>)}
                  </select>
                </label>
              ) : (
                <>
                  <label className="col-span-2 block"><span className={labelCls}>{t('dist.team.fullName')} *</span><input value={f.fullName} onChange={e => set({ fullName: e.target.value })} className={inputCls} /></label>
                  {mode === 'new' && <label className="block"><span className={labelCls}>{t('dist.team.login')} *</span><input value={f.login} onChange={e => set({ login: e.target.value.toLowerCase().replace(/[^a-z0-9]/g, '') })} className={inputCls} /></label>}
                  <label className="block"><span className={labelCls}>{mode === 'new' ? `${t('dist.team.password')} *` : t('dist.team.newPassword')}</span><input type="text" value={f.password} onChange={e => set({ password: e.target.value })} className={inputCls} placeholder={mode === 'new' ? '8+' : t('dist.team.keepPassword')} /></label>
                  <label className="block"><span className={labelCls}>{t('dist.col.phone')}</span><input value={f.phone} onChange={e => set({ phone: e.target.value })} className={inputCls} placeholder="+998" /></label>
                  {mode === 'new' && activeBranches.length > 1 && (
                    <label className="block"><span className={labelCls}>{t('dist.cust.branch')}</span><select value={f.branchId} onChange={e => set({ branchId: e.target.value })} className={inputCls}>{activeBranches.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}</select></label>
                  )}
                  {mode === 'edit' && editing?.role !== 'owner' && (
                    <label className="flex items-center gap-2 pt-6 text-sm text-gray-700 dark:text-gray-300"><input type="checkbox" checked={f.active} onChange={e => set({ active: e.target.checked })} className="h-4 w-4 accent-slate-900" /> {t('dist.team.accessOn')}</label>
                  )}
                </>
              )}
              <label className="block"><span className={labelCls}>{t('dist.team.code')}</span><input value={f.code} onChange={e => set({ code: e.target.value })} className={inputCls} maxLength={30} /></label>
              {kind === 'agent' && (
                <>
                  <label className="block"><span className={labelCls}>{t('dist.col.type')}</span>
                    <select value={f.agentType} onChange={e => set({ agentType: e.target.value as DistStaff['agentType'] })} className={inputCls}>
                      {(['agent', 'van', 'merchandiser'] as const).map(x => <option key={x} value={x}>{typeLabel(x)}</option>)}
                    </select>
                  </label>
                  <label className="col-span-2 block"><span className={labelCls}>{t('dist.team.supervisor')}</span>
                    <select value={f.supervisorId} onChange={e => set({ supervisorId: e.target.value })} className={inputCls}>
                      <option value="">—</option>{supervisors.map(s => <option key={s.userId} value={s.userId}>{s.fullName}</option>)}
                    </select>
                  </label>
                  <div className="col-span-2"><span className={labelCls}>{t('dist.team.priceTypes')}</span>
                    <div className="flex flex-wrap gap-x-4 gap-y-1">
                      {priceLists.filter(p => p.isActive).map(p => (
                        <label key={p.id} className="flex items-center gap-1.5 text-sm text-gray-700 dark:text-gray-300">
                          <input type="checkbox" checked={f.priceListIds.includes(p.id)} onChange={() => set({ priceListIds: f.priceListIds.includes(p.id) ? f.priceListIds.filter(x => x !== p.id) : [...f.priceListIds, p.id] })} className="h-4 w-4 accent-slate-900" /> {p.name}
                        </label>
                      ))}
                    </div>
                    <p className="mt-1 text-[11px] text-gray-400">{t('dist.team.pricesHint')}</p>
                  </div>
                </>
              )}
              {kind === 'expeditor' && (
                <>
                  <label className="block"><span className={labelCls}>{t('dist.set.vehicle')}</span><input value={f.vehicle} onChange={e => set({ vehicle: e.target.value })} className={inputCls} placeholder="01 A 123 BC" maxLength={60} /></label>
                  <label className="col-span-2 block"><span className={labelCls}>{t('dist.col.address')}</span><input value={f.address} onChange={e => set({ address: e.target.value })} className={inputCls} maxLength={200} /></label>
                </>
              )}
            </div>
          )}
          {formError && <p className="rounded-lg bg-red-50 dark:bg-red-500/10 px-3 py-2 text-sm text-red-600 dark:text-red-400">{formError}</p>}
          <DialogFooter className="mt-2">
            <Button variant="outline" onClick={() => setMode(null)}>{t('common.cancel')}</Button>
            <Button onClick={() => { void save() }} disabled={saving} loading={saving}>{t('common.save')}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={grp !== null} onOpenChange={o => { if (!o) setGrp(null) }}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader><DialogTitle>{grp ? t(`dist.team.grp.${grp}` as 'dist.team.grp.supervisor') : ''}</DialogTitle></DialogHeader>
          <p className="text-sm text-gray-500">{t('dist.grp.applyTo')}: <b className="text-gray-900 dark:text-gray-100">{selected.size}</b></p>
          {grp === 'supervisor' && <select value={grpValue} onChange={e => setGrpValue(e.target.value)} className={inputCls}><option value="">— {t('dist.cust.clear')}</option>{supervisors.map(s => <option key={s.userId} value={s.userId}>{s.fullName}</option>)}</select>}
          {grp === 'type' && <select value={grpValue} onChange={e => setGrpValue(e.target.value)} className={inputCls}>{(['agent', 'van', 'merchandiser'] as const).map(x => <option key={x} value={x}>{typeLabel(x)}</option>)}</select>}
          {grp === 'prices' && <div className="flex flex-wrap gap-x-4 gap-y-1">{priceLists.filter(p => p.isActive).map(p => (
            <label key={p.id} className="flex items-center gap-1.5 text-sm"><input type="checkbox" checked={grpList.includes(p.id)} onChange={() => setGrpList(l => (l.includes(p.id) ? l.filter(x => x !== p.id) : [...l, p.id]))} className="h-4 w-4 accent-slate-900" /> {p.name}</label>
          ))}</div>}
          <DialogFooter className="mt-2">
            <Button variant="outline" onClick={() => setGrp(null)}>{t('common.cancel')}</Button>
            <Button onClick={() => { if (grp) void runGroup(grp, grpValue) }} disabled={saving} loading={saving}>{t('dist.grp.apply')}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
