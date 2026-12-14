'use client'

import { useEffect, useState } from 'react'
import { AlertTriangle } from 'lucide-react'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { settleConfirm, subscribeConfirm, type ConfirmRequest } from '@/lib/confirm'

/** Renders confirmAction() requests as an in-app dialog (see lib/confirm.ts). */
export function ConfirmHost() {
  const { t } = useLanguage()
  const [req, setReq] = useState<ConfirmRequest | null>(null)

  useEffect(() => subscribeConfirm(setReq), [])

  return (
    <Dialog open={!!req} onOpenChange={open => { if (!open && req) settleConfirm(req.id, false) }}>
      <DialogContent showCloseButton={false} className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-start gap-2.5 text-base font-medium leading-snug">
            {req?.destructive && <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-500" />}
            <span className="whitespace-pre-line">{req?.message}</span>
          </DialogTitle>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" onClick={() => req && settleConfirm(req.id, false)}>{t('common.cancel')}</Button>
          <Button
            variant={req?.destructive ? 'destructive' : 'default'}
            autoFocus
            onClick={() => req && settleConfirm(req.id, true)}
          >
            {t('common.confirm')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
