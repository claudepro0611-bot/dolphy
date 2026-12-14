'use client'

import { useState } from 'react'
import { Check as CheckIcon, Pencil, Plus, X } from 'lucide-react'
import { createClient } from '@/lib/supabase/client'
import { toast } from '@/lib/toast'
import { useDict, useDistError } from '@/lib/dist/i18n'
import { db, type DistGroup } from '@/lib/distribution'
import { Modal, Pill, btnOutline, btnPrimary, inputCls } from '@/components/distribution/kit'
import { cn } from '@/lib/utils'

const D = {
  uz: {
    title: 'Mahsulot guruhlari', newName: 'Yangi guruh nomi', add: "Qo'shish", empty: "Guruhlar yo'q", active: 'Faol', inactive: 'Nofaol',
    deactivate: "O'chirish", activate: 'Yoqish', rename: 'Nomini o\'zgartirish', saved: 'Saqlandi', close: 'Yopish', products: 'mahsulot',
  },
  ru: {
    title: 'Группы товаров', newName: 'Название новой группы', add: 'Добавить', empty: 'Групп нет', active: 'Активна', inactive: 'Неактивна',
    deactivate: 'Отключить', activate: 'Включить', rename: 'Переименовать', saved: 'Сохранено', close: 'Закрыть', products: 'товаров',
  },
  en: {
    title: 'Product groups', newName: 'New group name', add: 'Add', empty: 'No groups', active: 'Active', inactive: 'Inactive',
    deactivate: 'Deactivate', activate: 'Activate', rename: 'Rename', saved: 'Saved', close: 'Close', products: 'products',
  },
} as const

export function GroupsModal({ open, groups, counts, onClose, onChanged }: {
  open: boolean; groups: DistGroup[]; counts: Map<string, number>; onClose: () => void; onChanged: () => void
}) {
  const d = useDict(D)
  const errText = useDistError()
  const [name, setName] = useState('')
  const [edit, setEdit] = useState<{ id: string; name: string } | null>(null)
  const [busy, setBusy] = useState(false)

  async function save(id: string | null, nm: string, active: boolean | null) {
    if (!nm.trim()) return
    setBusy(true)
    const { error } = await db(createClient()).rpc('dist_save_reference', { p_kind: 'product_group', p_id: id, p_name: nm.trim(), p_is_active: active })
    setBusy(false)
    if (error) { toast.error(errText(error)); return false }
    toast.success(d.saved)
    onChanged()
    return true
  }

  return (
    <Modal open={open} onClose={onClose} title={d.title} footer={<button type="button" className={btnOutline} onClick={onClose}>{d.close}</button>}>
      <form className="mb-4 flex gap-2" onSubmit={e => { e.preventDefault(); void save(null, name, true).then(ok => { if (ok) setName('') }) }}>
        <input className={inputCls} value={name} maxLength={100} placeholder={d.newName} onChange={e => setName(e.target.value)} />
        <button type="submit" className={btnPrimary} disabled={busy || !name.trim()}><Plus className="h-4 w-4" />{d.add}</button>
      </form>
      {groups.length === 0 && <p className="py-6 text-center text-sm text-gray-400">{d.empty}</p>}
      <ul className="divide-y divide-gray-100 dark:divide-gray-800">
        {groups.map(g => (
          <li key={g.id} className="flex items-center gap-2 py-2">
            {edit?.id === g.id ? (
              <form className="flex flex-1 items-center gap-2" onSubmit={e => { e.preventDefault(); void save(g.id, edit.name, null).then(ok => { if (ok) setEdit(null) }) }}>
                <input className={inputCls} value={edit.name} maxLength={100} autoFocus onChange={e => setEdit({ id: g.id, name: e.target.value })} />
                <button type="submit" disabled={busy} className="rounded-md p-1.5 text-gray-500 hover:bg-gray-100 dark:hover:bg-gray-800"><CheckIcon className="h-4 w-4" /></button>
                <button type="button" onClick={() => setEdit(null)} className="rounded-md p-1.5 text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-800"><X className="h-4 w-4" /></button>
              </form>
            ) : (
              <>
                <span className={cn('flex-1 truncate text-sm', g.isActive ? 'text-gray-900 dark:text-gray-100' : 'text-gray-400 line-through')}>{g.name}</span>
                <span className="text-xs tabular-nums text-gray-400">{counts.get(g.id) ?? 0} {d.products}</span>
                <Pill tone={g.isActive ? 'green' : 'gray'}>{g.isActive ? d.active : d.inactive}</Pill>
                <button type="button" title={d.rename} onClick={() => setEdit({ id: g.id, name: g.name })} className="rounded-md p-1.5 text-gray-400 hover:bg-gray-100 hover:text-gray-900 dark:hover:bg-gray-800 dark:hover:text-gray-100"><Pencil className="h-3.5 w-3.5" /></button>
                <button type="button" disabled={busy} onClick={() => { void save(g.id, g.name, !g.isActive) }}
                  className="rounded-md px-2 py-1 text-xs font-medium text-gray-600 hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-gray-800">
                  {g.isActive ? d.deactivate : d.activate}
                </button>
              </>
            )}
          </li>
        ))}
      </ul>
    </Modal>
  )
}
