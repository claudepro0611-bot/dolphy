'use client'

import { useEffect, useState } from 'react'
import { toast } from '@/lib/toast'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { createClient } from '@/lib/supabase/client'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import type { WarehouseType } from '@/lib/warehouses'
import { BranchSelect, type BranchSelectOption } from '@/components/filiallar/BranchSelect'
import { branchErrorKey } from '@/lib/branches'
import { useSession } from '@/lib/session/SessionContext'
import { Switch } from '@/components/ui/switch'
import { invalidateHiddenReportWarehouses } from '@/lib/reportWarehouses'

export interface EditableWarehouse {
  id: string; name: string; type: WarehouseType; branch_id?: string | null
  /** warehouses.show_in_reports (migration 20261202000002); undefined = true. */
  show_in_reports?: boolean | null
  /** warehouses.allow_negative_stock: POS may sell below zero stock; undefined = false. */
  allow_negative_stock?: boolean | null
}

interface EditWarehouseDialogProps {
  warehouse: EditableWarehouse | null
  onOpenChange: (open: boolean) => void
  onSaved: (updated: EditableWarehouse) => void
  /** Company branches; pass [] for single-branch companies to hide the field. */
  branches?: BranchSelectOption[]
}

const inputCls = 'w-full h-9 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 text-sm text-gray-900 dark:text-gray-100 placeholder:text-gray-400 outline-none focus:border-gray-400 dark:focus:border-gray-500 transition-colors'

export function EditWarehouseDialog({ warehouse, onOpenChange, onSaved, branches = [] }: EditWarehouseDialogProps) {
  const { t } = useLanguage()
  const [name, setName] = useState('')
  const [branchId, setBranchId] = useState('')
  const [showInReports, setShowInReports] = useState(true)
  const [allowNegative, setAllowNegative] = useState(false)
  const [saving, setSaving] = useState(false)
  const { canSeeAllBranches } = useSession()

  useEffect(() => {
    if (warehouse) { setName(warehouse.name); setBranchId(warehouse.branch_id ?? ''); setShowInReports(warehouse.show_in_reports !== false); setAllowNegative(warehouse.allow_negative_stock === true) }
  }, [warehouse])

  async function save() {
    if (!warehouse || !name.trim()) return
    setSaving(true)
    // Only send p_branch_id when it actually changes: the move is refused
    // server-side for a warehouse that holds stock (warehouse_not_empty).
    const branchChanged = branches.length > 1 && !!branchId && branchId !== (warehouse.branch_id ?? '')
    const { error } = await createClient().rpc('update_warehouse', {
      p_id: warehouse.id, p_name: name.trim(), p_type: warehouse.type, // type is no longer editable; keep the stored value
      ...(branchChanged ? { p_branch_id: branchId } : {}),
      // Report-only flag, sent only when it changes.
      ...(showInReports !== (warehouse.show_in_reports !== false) ? { p_show_in_reports: showInReports } : {}),
      ...(allowNegative !== (warehouse.allow_negative_stock === true) ? { p_allow_negative_stock: allowNegative } : {}),
    })
    setSaving(false)
    if (error) {
      const key = branchErrorKey(error.message, error.code)
      toast.error(key ? t(key) : error.message.includes('forbidden') ? t('common.forbidden') : t('common.error'))
      return
    }
    toast.success(t('warehouses.editSuccess'))
    invalidateHiddenReportWarehouses()
    onSaved({ id: warehouse.id, name: name.trim(), type: warehouse.type, branch_id: branchChanged ? branchId : warehouse.branch_id, show_in_reports: showInReports, allow_negative_stock: allowNegative })
    onOpenChange(false)
  }

  return (
    <Dialog open={!!warehouse} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>{t('warehouses.editTitle')}</DialogTitle>
        </DialogHeader>
        <div className="space-y-4 mt-2">
          <div>
            <label className="block text-[13px] font-medium text-gray-700 dark:text-gray-300 mb-1">{t('inventory.warehouses.nameLabel')}</label>
            <input
              value={name}
              onChange={e => setName(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') save() }}
              className={inputCls}
              placeholder={t('inventory.warehouses.namePlaceholder')}
            />
          </div>
          {branches.length > 1 && (
            // Moving is owner/admin only and only for an empty warehouse
            // (update_warehouse raises warehouse_not_empty otherwise).
            <BranchSelect
              value={branchId}
              onChange={setBranchId}
              options={branches.filter(b => b.isActive)}
              allBranches={branches}
              disabled={!canSeeAllBranches}
            />
          )}
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <label htmlFor="wh-show-in-reports" className="block text-[13px] font-medium text-gray-700 dark:text-gray-300">{t('warehouses.showInReports')}</label>
              <p className="mt-0.5 text-xs text-gray-500 dark:text-gray-400">{t('warehouses.showInReportsHint')}</p>
            </div>
            <Switch
              id="wh-show-in-reports"
              className="mt-0.5"
              checked={showInReports}
              onCheckedChange={v => setShowInReports(!!v)}
              aria-label={t('warehouses.showInReports')}
            />
          </div>
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <label htmlFor="wh-allow-negative" className="block text-[13px] font-medium text-gray-700 dark:text-gray-300">{t('warehouses.allowNegative')}</label>
              <p className="mt-0.5 text-xs text-gray-500 dark:text-gray-400">{t('warehouses.allowNegativeHint')}</p>
            </div>
            <Switch
              id="wh-allow-negative"
              className="mt-0.5"
              checked={allowNegative}
              onCheckedChange={v => setAllowNegative(!!v)}
              aria-label={t('warehouses.allowNegative')}
            />
          </div>
        </div>
        <DialogFooter className="mt-4">
          <Button variant="outline" onClick={() => onOpenChange(false)}>{t('common.cancel')}</Button>
          <Button onClick={save} disabled={saving || !name.trim()} loading={saving}>{t('common.save')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
