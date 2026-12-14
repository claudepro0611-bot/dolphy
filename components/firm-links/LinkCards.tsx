'use client'

// Firm link cards (migration 20261206000002).
//   SellerLinkCard — customer card (production or retail): invite the customer's
//                    Dolphy firm by its firm code, see the status, unlink.
//   BuyerInvites   — suppliers page (retail or production): pending invites,
//                    accept (supplier card auto-created / reused) or reject.

import { useFeatures } from '@/lib/features'
import { useCallback, useEffect, useState } from 'react'
import NextLink from 'next/link'
import { Link2, Loader2 } from 'lucide-react'
import { toast } from '@/lib/toast'
import { createClient } from '@/lib/supabase/client'
import { useSession } from '@/lib/session/SessionContext'
import { confirmAction } from '@/lib/confirm'
import { cn } from '@/lib/utils'
import { fetchFirmDocs, fetchFirmLinks, firmLinkError, firmRpc, useFirmLinkText, type FirmKind, type FirmLink } from '@/lib/firmLinks'

const fieldCls = 'h-9 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 text-sm text-gray-900 dark:text-gray-100 placeholder:text-gray-400 outline-none focus:border-gray-400 dark:focus:border-gray-500'
const btnCls = 'inline-flex h-9 items-center gap-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 dark:bg-gray-100 dark:hover:bg-white dark:text-gray-900 px-3 text-sm font-medium text-white transition-colors disabled:opacity-50'
const outlineCls = 'inline-flex h-9 items-center gap-1.5 rounded-lg border border-gray-200 dark:border-gray-700 px-3 text-sm font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors disabled:opacity-50'

function useLinks() {
  const [links, setLinks] = useState<FirmLink[] | null>(null)
  const reload = useCallback(async () => { setLinks(await fetchFirmLinks(createClient())) }, [])
  useEffect(() => { void reload() }, [reload])
  return { links, reload }
}

function SellerLinkCardInner({ customerId, kind = 'prod' }: { customerId: string; kind?: FirmKind }) {
  const tx = useFirmLinkText()
  const { profile } = useSession()
  const canManage = profile?.role === 'owner' || profile?.role === 'admin'
  const { links, reload } = useLinks()
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const mine = links?.filter(l => l.sellerKind === kind && l.sellerCustomerId === customerId)
  const link = mine?.find(l => l.status === 'pending' || l.status === 'active') ?? mine?.[0]

  async function invite() {
    if (!code.trim()) return
    setBusy(true)
    const { data, error } = await firmRpc(kind === 'retail' ? 'firm_link_invite_retail' : 'firm_link_invite', { p_customer_id: customerId, p_buyer_code: code.trim() })
    setBusy(false)
    if (error) { toast.error(firmLinkError(tx, error.message ?? '', error.details)); return }
    toast.success(`${tx.pending}: ${(data as { buyer_name?: string } | null)?.buyer_name ?? ''}`)
    setCode('')
    void reload()
  }

  async function revoke(id: string) {
    if (!await confirmAction(tx.revokeConfirm)) return
    setBusy(true)
    const { error } = await firmRpc('firm_link_revoke', { p_link_id: id })
    setBusy(false)
    if (error) { toast.error(firmLinkError(tx, error.message ?? '', error.details)); return }
    void reload()
  }

  if (links === null) return null
  const live = link && (link.status === 'pending' || link.status === 'active')

  return (
    <div className="rounded-xl bg-white dark:bg-gray-900 border border-gray-100 dark:border-gray-800 shadow-sm p-4">
      <div className="flex flex-wrap items-center gap-3">
        <Link2 className="h-4 w-4 text-gray-400" />
        <span className="text-sm font-medium text-gray-900 dark:text-gray-100">{tx.linkTitle}</span>
        {link && (
          <span className={cn('rounded-full px-2 py-0.5 text-xs',
            link.status === 'active' ? 'bg-green-100 text-green-700 dark:bg-green-950/50 dark:text-green-400'
              : link.status === 'pending' ? 'bg-amber-100 text-amber-700 dark:bg-amber-950/50 dark:text-amber-400'
                : 'bg-gray-100 text-gray-600 dark:bg-gray-800 dark:text-gray-400')}>
            {link.status === 'active' ? `${tx.active}: ${link.buyerName}` : link.status === 'pending' ? `${tx.pending} · ${link.buyerName}`
              : link.status === 'rejected' ? `${tx.rejected} · ${link.buyerName}` : `${tx.revoked} · ${link.buyerName}`}
          </span>
        )}
        {live && canManage && (
          <button type="button" disabled={busy} onClick={() => { void revoke(link.id) }} className={cn(outlineCls, 'ml-auto')}>{tx.revoke}</button>
        )}
      </div>
      {!live && (
        <>
          <p className="mt-2 text-xs text-gray-500 dark:text-gray-400">{tx.linkHint}</p>
          {canManage && (
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <input value={code} onChange={e => setCode(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') void invite() }}
                placeholder={tx.firmCode} className={cn(fieldCls, 'w-64')} />
              <button type="button" disabled={busy || !code.trim()} onClick={() => { void invite() }} className={btnCls}>
                {busy && <Loader2 className="h-4 w-4 animate-spin" />}{tx.invite}
              </button>
            </div>
          )}
        </>
      )}
    </div>
  )
}

function BuyerInvitesInner({ onAccepted, kind = 'retail' }: { onAccepted?: () => void; kind?: FirmKind }) {
  const tx = useFirmLinkText()
  const { profile } = useSession()
  const canManage = profile?.role === 'owner' || profile?.role === 'admin'
  const { links, reload } = useLinks()
  const [busy, setBusy] = useState('')
  const pending = (links ?? []).filter(l => l.status === 'pending' && l.buyerCompanyId === profile?.companyId)
  if (!pending.length || !canManage) return null

  async function respond(id: string, accept: boolean) {
    setBusy(id)
    const { error } = await firmRpc('firm_link_respond', { p_link_id: id, p_accept: accept, p_supplier_id: null, p_kind: kind })
    setBusy('')
    if (error) { toast.error(firmLinkError(tx, error.message ?? '', error.details)); return }
    toast.success(tx.saved)
    void reload()
    if (accept) onAccepted?.()
  }

  return (
    <div className="space-y-2">
      {pending.map(l => (
        <div key={l.id} className="flex flex-wrap items-center gap-3 rounded-xl border border-amber-200 dark:border-amber-900/60 bg-amber-50 dark:bg-amber-950/30 px-4 py-3">
          <Link2 className="h-4 w-4 text-amber-600 dark:text-amber-400" />
          <span className="flex-1 text-sm text-amber-900 dark:text-amber-200">{tx.inviteFrom(l.sellerName)}</span>
          <button type="button" disabled={!!busy} onClick={() => { void respond(l.id, false) }} className={outlineCls}>{tx.reject}</button>
          <button type="button" disabled={!!busy} onClick={() => { void respond(l.id, true) }} className={btnCls}>
            {busy === l.id && <Loader2 className="h-4 w-4 animate-spin" />}{tx.accept}
          </button>
        </div>
      ))}
    </div>
  )
}

/** Toolbar link to the firm-link documents page, shown only when the firm has
 *  links on that side; the badge counts documents waiting for this firm
 *  (buyer: incoming orders to accept; seller: differences to settle). */
function FirmDocsLinkInner({ side, kind, href, className }: { side: 'buyer' | 'seller'; kind: FirmKind; href: string; className?: string }) {
  const tx = useFirmLinkText()
  const { profile } = useSession()
  const [state, setState] = useState<{ show: boolean; open: number }>({ show: false, open: 0 })
  useEffect(() => {
    if (!profile?.companyId) return
    let alive = true
    ;(async () => {
      const sb = createClient()
      const links = await fetchFirmLinks(sb)
      const mine = links.filter(l => l.status !== 'rejected' && (side === 'buyer'
        ? l.buyerCompanyId === profile.companyId && l.buyerKind === kind
        : l.sellerCompanyId === profile.companyId && l.sellerKind === kind))
      if (!mine.length) { if (alive) setState({ show: false, open: 0 }); return }
      const docs = await fetchFirmDocs(sb, side === 'buyer' ? ['sent'] : ['diff', 'disputed'])
      const open = docs.filter(d => side === 'buyer'
        ? d.buyerCompanyId === profile.companyId && d.buyerKind === kind
        : d.sellerCompanyId === profile.companyId && d.sellerKind === kind).length
      if (alive) setState({ show: true, open })
    })()
    return () => { alive = false }
  }, [side, kind, profile?.companyId])
  if (!state.show) return null
  return (
    <NextLink href={href} className={cn(outlineCls, className)}>
      <Link2 className="h-4 w-4" /> {side === 'buyer' ? tx.incoming : tx.partnerDocs}
      {state.open > 0 && <span className="rounded-full bg-red-600 px-1.5 py-0.5 text-[11px] font-semibold leading-none text-white">{state.open}</span>}
    </NextLink>
  )
}

/** Module "firm_links" (super admin switches it per firm): hidden when off. */
export function SellerLinkCard(props: Parameters<typeof SellerLinkCardInner>[0]) {
  const { features } = useFeatures()
  return features.firm_links ? <SellerLinkCardInner {...props} /> : null
}

/** Module "firm_links" (super admin switches it per firm): hidden when off. */
export function BuyerInvites(props: Parameters<typeof BuyerInvitesInner>[0]) {
  const { features } = useFeatures()
  return features.firm_links ? <BuyerInvitesInner {...props} /> : null
}

/** Module "firm_links" (super admin switches it per firm): hidden when off. */
export function FirmDocsLink(props: Parameters<typeof FirmDocsLinkInner>[0]) {
  const { features } = useFeatures()
  return features.firm_links ? <FirmDocsLinkInner {...props} /> : null
}
