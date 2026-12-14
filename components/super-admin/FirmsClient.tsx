'use client'

import { SegmentedFilter } from '@/components/ui/SegmentedFilter'
import { useMemo, useState, useTransition } from 'react'
import { localYmd } from '@/lib/utils/date'
import { useRouter } from 'next/navigation'
import Link from 'next/link'
import { Plus, Edit2, Trash2, AlertTriangle, Building2, Blocks, Power, Search } from 'lucide-react'
import { toast } from '@/lib/toast'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { deleteCompany, setCompanyStatus, type CompanyRow } from '@/app/(dashboard)/super-admin/actions'
import { AddCompanyModal } from '@/components/super-admin/AddCompanyModal'
import { useLanguage } from '@/lib/i18n/LanguageContext'

interface FirmsClientProps {
  companies: CompanyRow[]
}

type StatusFilter = 'all' | 'active' | 'inactive'
type SectionFilter = 'all' | 'retail' | 'production'

function fmtDate(iso: string) {
  return new Date(iso).toLocaleDateString('ru-RU', { timeZone: 'Asia/Tashkent' })
}


export function FirmsClient({ companies }: FirmsClientProps) {
  const router = useRouter()
  const { t } = useLanguage()
  const [isAddOpen, setIsAddOpen] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState<CompanyRow | null>(null)
  const [deleteConfirm, setDeleteConfirm] = useState('')
  const [deleting, setDeleting] = useState(false)
  const [, startTransition] = useTransition()
  const [query, setQuery] = useState('')
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')
  const [sectionFilter, setSectionFilter] = useState<SectionFilter>('all')

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase()
    return companies.filter(c =>
      (statusFilter === 'all' || c.status === statusFilter)
      && (sectionFilter === 'all' || (sectionFilter === 'retail' ? c.modules.retail : c.modules.production))
      && (!q || [c.name, c.login ?? '', c.phone ?? ''].some(v => v.toLowerCase().includes(q))),
    )
  }, [companies, query, statusFilter, sectionFilter])
  const filtered = query.trim() !== '' || statusFilter !== 'all' || sectionFilter !== 'all'
  const [statusTarget, setStatusTarget] = useState<CompanyRow | null>(null)
  async function executeStatusChange() {
    if (!statusTarget) return
    const next = statusTarget.status === 'active' ? 'inactive' : 'active'
    const result = await setCompanyStatus(statusTarget.id, next)
    if ('error' in result && result.error) { toast.error(result.error); return }
    toast.success(next === 'inactive' ? 'Firma nofaol qilindi' : 'Firma qayta faollashtirildi')
    setStatusTarget(null)
    refresh()
  }

  function refresh() {
    startTransition(() => {
      router.refresh()
    })
  }

  async function executeDelete() {
    if (!deleteTarget || deleteConfirm.trim() !== deleteTarget.name.trim()) return
    setDeleting(true)
    const result = await deleteCompany(deleteTarget.id)
    setDeleting(false)

    if ('error' in result && result.error) {
      toast.error(result.error)
      return
    }

    toast.success("Firma o'chirildi")
    setDeleteTarget(null)
    refresh()
  }

  return (
    <div className="space-y-6 max-w-screen-xl">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="sr-only">Firmalar</h1>
          <p className="text-sm text-gray-500 dark:text-gray-400 mt-0.5">Barcha ro&apos;yxatdan o&apos;tgan firmalar</p>
        </div>
        <button
          onClick={() => setIsAddOpen(true)}
          className="flex items-center gap-2 rounded-lg bg-blue-600 px-3.5 py-2 text-[13px] font-medium text-white hover:bg-blue-700 transition-colors"
        >
          <Plus className="h-3.5 w-3.5" />
          Firma qo&apos;shish
        </button>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <div className="relative w-full sm:w-72">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-gray-400 dark:text-gray-500" />
          <input
            value={query}
            onChange={e => setQuery(e.target.value)}
            placeholder="Nomi, login yoki telefon"
            className="h-9 w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 pl-8 pr-3 text-sm text-gray-900 dark:text-gray-100 placeholder:text-gray-400 outline-none focus:border-gray-400 dark:focus:border-gray-500"
          />
        </div>
        <SegmentedFilter
          value={statusFilter}
          onChange={setStatusFilter}
          options={[
            { value: 'all', label: 'Hammasi', count: companies.length },
            { value: 'active', label: 'Faol', count: companies.filter(c => c.status === 'active').length },
            { value: 'inactive', label: 'Nofaol', count: companies.filter(c => c.status === 'inactive').length },
          ]}
        />
        <SegmentedFilter
          value={sectionFilter}
          onChange={setSectionFilter}
          options={[
            { value: 'all', label: "Barcha bo'limlar" },
            { value: 'retail', label: t('production.superAdmin.retail') },
            { value: 'production', label: t('production.superAdmin.production') },
          ]}
        />
        <span className="ml-auto text-sm text-gray-500 dark:text-gray-400 tabular-nums">
          {filtered ? `${visible.length} / ${companies.length}` : companies.length} ta firma
        </span>
      </div>

      <div className="rounded-xl border border-gray-100 dark:border-gray-800 bg-white dark:bg-gray-900 shadow-sm overflow-hidden transition-colors">
        <div className="overflow-x-auto">
          <table className="w-full">
            <thead className="bg-table-header-bg dark:bg-gray-800/50">
              <tr className="border-b border-gray-100 dark:border-gray-800">
                <th className="px-4 py-3 text-left text-sm font-medium text-gray-500 dark:text-gray-400 w-12">№</th>
                <th className="px-4 py-3 text-left text-sm font-medium text-gray-500 dark:text-gray-400">Firma nomi</th>
                <th className="px-4 py-3 text-left text-sm font-medium text-gray-500 dark:text-gray-400">Login</th>
                <th className="px-4 py-3 text-center text-sm font-medium text-gray-500 dark:text-gray-400">Xodimlar</th>
                <th className="px-4 py-3 text-center text-sm font-medium text-gray-500 dark:text-gray-400">Ombor limiti</th>
                <th className="px-4 py-3 text-center text-sm font-medium text-gray-500 dark:text-gray-400">Status</th>
                <th className="px-4 py-3 text-left text-sm font-medium text-gray-500 dark:text-gray-400">Yaratilgan sana</th>
                <th className="px-4 py-3 text-center text-sm font-medium text-gray-500 dark:text-gray-400">Amallar</th>
              </tr>
            </thead>
            <tbody>
              {visible.length === 0 ? (
                <tr>
                  <td colSpan={8} className="px-4 py-12 text-center">
                    <Building2 className="h-8 w-8 text-gray-300 dark:text-gray-600 mx-auto mb-2" />
                    <p className="text-sm text-gray-400 dark:text-gray-500">Firmalar topilmadi</p>
                  </td>
                </tr>
              ) : (
                visible.map((c, i) => (
                  <tr
                    key={c.id}
                    className={`border-b border-gray-100 dark:border-gray-800 hover:bg-gray-50 dark:hover:bg-gray-800/60 transition-colors ${i % 2 !== 0 ? 'bg-gray-50/50 dark:bg-gray-800/30' : ''}`}
                  >
                    <td className="px-4 py-3 text-[13px] text-gray-400 dark:text-gray-500 tabular-nums">{i + 1}</td>
                    <td className="px-4 py-3">
                      <p className="text-sm font-medium text-gray-900 dark:text-gray-100">{c.name}</p>
                      <div className="mt-0.5 flex flex-wrap gap-1">
                        {c.modules.retail && (
                          <span className="inline-flex rounded-full bg-gray-100 dark:bg-gray-800 px-2 py-0.5 text-xs text-gray-600 dark:text-gray-400">
                            {t('production.superAdmin.retail')}
                          </span>
                        )}
                        {c.modules.production && (
                          <span className="inline-flex rounded-full bg-gray-100 dark:bg-gray-800 px-2 py-0.5 text-xs text-gray-600 dark:text-gray-400">
                            {t('production.superAdmin.production')}
                          </span>
                        )}
                        {!c.modules.retail && !c.modules.production && (
                          <span className="inline-flex rounded-full bg-red-100 dark:bg-red-500/10 px-2 py-0.5 text-xs text-red-700 dark:text-red-400">
                            {t('production.superAdmin.sections.none')}
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="px-4 py-3 text-sm text-gray-600 dark:text-gray-400">{c.login ?? '—'}</td>
                    <td className="px-4 py-3 text-center">
                      <span className="inline-flex items-center justify-center rounded-full bg-gray-100 dark:bg-gray-800 px-2.5 py-0.5 text-[12px] font-medium text-gray-700 dark:text-gray-300">
                        {c.usersCount}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-center">
                      <span className={`inline-flex items-center justify-center rounded-full px-2.5 py-0.5 text-[12px] font-medium ${
                        c.warehousesCount >= c.warehouseLimit
                          ? 'bg-amber-100 dark:bg-amber-500/10 text-amber-700 dark:text-amber-400'
                          : 'bg-gray-100 dark:bg-gray-800 text-gray-700 dark:text-gray-300'
                      }`}>
                        {c.warehousesCount}/{c.warehouseLimit}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-center">
                      <span className={`inline-flex items-center justify-center rounded-full px-2.5 py-0.5 text-[12px] font-medium ${
                        c.status === 'active'
                          ? 'bg-green-100 dark:bg-green-500/10 text-green-700 dark:text-green-400'
                          : 'bg-gray-100 dark:bg-gray-800 text-gray-500 dark:text-gray-400'
                      }`}>
                        {c.status === 'active' ? 'Faol' : 'Nofaol'}
                      </span>
                      {c.status === 'inactive' && c.deactivatedAt && (
                        <p className="mt-1 text-[11px] text-gray-400 dark:text-gray-500 tabular-nums">{fmtDate(c.deactivatedAt)} dan</p>
                      )}
                    </td>
                    <td className="px-4 py-3 text-sm text-gray-600 dark:text-gray-400 tabular-nums">
                      {localYmd(new Date(c.createdAt))}
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex items-center justify-center gap-1">
                        <Link
                          href={`/super-admin/firms/${c.id}/edit`}
                          className="flex items-center gap-1 h-7 px-2 rounded-md text-[12px] font-medium text-gray-500 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-800 hover:text-gray-700 dark:hover:text-gray-300 transition-colors"
                        >
                          <Edit2 className="h-3.5 w-3.5" />
                          Tahrirlash
                        </Link>
                        <Link
                          href={`/super-admin/firms/${c.id}/edit?tab=modules`}
                          className="flex items-center gap-1 h-7 px-2 rounded-md text-[12px] font-medium text-gray-500 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-800 hover:text-gray-700 dark:hover:text-gray-300 transition-colors"
                        >
                          <Blocks className="h-3.5 w-3.5" />
                          Modullar
                        </Link>
                        <button
                          onClick={() => setStatusTarget(c)}
                          className="flex items-center gap-1 h-7 px-2 rounded-md text-[12px] font-medium text-gray-500 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-800 hover:text-gray-700 dark:hover:text-gray-300 transition-colors"
                        >
                          <Power className="h-3.5 w-3.5" />
                          {c.status === 'active' ? 'Nofaol qilish' : 'Faollashtirish'}
                        </button>
                        <button
                          onClick={() => { setDeleteConfirm(''); setDeleteTarget(c) }}
                          title="Firmani o'chirish"
                          aria-label="Firmani o'chirish"
                          className="flex h-7 w-7 items-center justify-center rounded-md text-gray-400 dark:text-gray-500 hover:bg-red-50 dark:hover:bg-red-950/30 hover:text-red-500 dark:hover:text-red-400 transition-colors disabled:opacity-30 disabled:hover:bg-transparent disabled:hover:text-gray-400 disabled:cursor-not-allowed"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      <AddCompanyModal open={isAddOpen} onOpenChange={setIsAddOpen} onCreated={refresh} />


      <Dialog open={!!deleteTarget} onOpenChange={open => { if (!open) setDeleteTarget(null) }}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <AlertTriangle className="h-4 w-4 text-red-500" />
              Firmani o&apos;chirish
            </DialogTitle>
          </DialogHeader>
          <div className="mt-2">
            <p className="text-sm text-gray-600 dark:text-gray-400">
              <span className="font-medium text-gray-900 dark:text-gray-100">{deleteTarget?.name}</span> firmasi va uning barcha ma&apos;lumotlari (mahsulotlar, sotuvlar, mijozlar, qarzlar, foydalanuvchilar) butunlay o&apos;chiriladi. Bu amalni orqaga qaytarib bo&apos;lmaydi.
            </p>
            {deleteTarget?.status === 'active' && (
              <p className="mt-2 text-sm font-medium text-red-600 dark:text-red-400">Diqqat: bu firma hozir faol, foydalanuvchilari ishlayapti.</p>
            )}
            <p className="mt-3 text-xs text-gray-500 dark:text-gray-400">Tasdiqlash uchun firma nomini yozing:</p>
            <input
              value={deleteConfirm}
              onChange={e => setDeleteConfirm(e.target.value)}
              placeholder={deleteTarget?.name}
              autoFocus
              className="mt-1 h-9 w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 text-sm text-gray-900 dark:text-gray-100 outline-none focus:border-red-400"
            />
          </div>
          <DialogFooter className="mt-4">
            <Button variant="outline" onClick={() => setDeleteTarget(null)}>Bekor qilish</Button>
            <Button variant="destructive" onClick={executeDelete} disabled={deleting || deleteConfirm.trim() !== (deleteTarget?.name ?? '').trim()}>{deleting ? "O'chirilmoqda..." : "O'chirish"}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!statusTarget} onOpenChange={open => { if (!open) setStatusTarget(null) }}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Power className="h-4 w-4 text-gray-500" />
              {statusTarget?.status === 'active' ? 'Firmani nofaol qilish' : 'Firmani faollashtirish'}
            </DialogTitle>
          </DialogHeader>
          <div className="mt-2 space-y-2 text-sm text-gray-600 dark:text-gray-400">
            {statusTarget?.status === 'active' ? (
              <>
                <p><span className="font-medium text-gray-900 dark:text-gray-100">{statusTarget?.name}</span> foydalanuvchilari tizimga kira olmaydi. Ma&apos;lumotlar saqlanadi.</p>
              </>
            ) : (
              <p><span className="font-medium text-gray-900 dark:text-gray-100">{statusTarget?.name}</span> qayta ishlay boshlaydi.</p>
            )}
          </div>
          <DialogFooter className="mt-4">
            <Button variant="outline" onClick={() => setStatusTarget(null)}>Bekor qilish</Button>
            <Button onClick={executeStatusChange}>{statusTarget?.status === 'active' ? 'Nofaol qilish' : 'Faollashtirish'}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
