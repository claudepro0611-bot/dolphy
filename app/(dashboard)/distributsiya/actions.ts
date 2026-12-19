'use server'

// Distributsiya "Savdo jamoasi": agents / supervisors / expeditors are Jamoa
// users (login + password) with dist_staff flags and the 'distribution'
// permission. Owner only, like Jamoa.

import { createClient, supabaseServer } from '@/lib/supabase/server'
import { DEFAULT_PERMISSIONS, withDefaultPermissions, type Permissions } from '@/lib/permissions'
import { normalizeLogin } from '@/lib/auth/login'
import { createTeamUser } from '@/app/(dashboard)/jamoa/actions'

export type StaffKind = 'agent' | 'supervisor' | 'expeditor'

async function requireOwner(): Promise<{ companyId: string }> {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) throw new Error('Unauthorized')
  const { data: me } = await supabaseServer.from('users').select('company_id, role').eq('id', user.id).single()
  if (!me?.company_id || me.role !== 'owner') throw new Error('forbidden')
  return { companyId: me.company_id as string }
}

export interface CreateStaffInput {
  kind: StaffKind
  fullName: string
  login: string
  password: string
  phone: string
  branchId: string
  code?: string
  vehicle?: string
  address?: string
  agentType?: 'agent' | 'van' | 'merchandiser'
  supervisorId?: string | null
}

export async function createDistStaff(input: CreateStaffInput): Promise<{ success: true; userId: string } | { error: string }> {
  try {
    const { companyId } = await requireOwner()
    // No branch chosen (single-branch / plant firms have no branch picker): the firm's default branch.
    let branchId = input.branchId
    if (!branchId) {
      const { data: b } = await supabaseServer.from('branches').select('id, is_default').eq('company_id', companyId).eq('is_active', true)
        .order('is_default', { ascending: false }).limit(1).maybeSingle()
      branchId = (b?.id as string | undefined) ?? ''
    }
    if (!branchId) return { error: 'no_branch' }
    const created = await createTeamUser({ fullName: input.fullName, login: input.login, password: input.password, status: 'active', branchId, role: 'staff', sellerPercent: '', managerId: '' })
    if ('error' in created && created.error) return { error: created.error }
    const { data: u } = await supabaseServer.from('users').select('id, permissions').eq('company_id', companyId).ilike('login', normalizeLogin(input.login)).maybeSingle()
    if (!u) return { error: 'not_found' }
    const perms = { ...withDefaultPermissions((u.permissions ?? DEFAULT_PERMISSIONS) as Partial<Permissions>), distribution: true }
    await supabaseServer.from('users').update({ phone: input.phone.trim() || null, permissions: perms }).eq('id', u.id)
    const { error } = await supabaseServer.from('dist_staff').upsert({
      user_id: u.id,
      company_id: companyId,
      is_agent: input.kind === 'agent',
      is_supervisor: input.kind === 'supervisor',
      is_expeditor: input.kind === 'expeditor',
      code: input.code?.trim() || null,
      vehicle: input.vehicle?.trim() || null,
      address: input.address?.trim() || null,
      agent_type: input.agentType ?? 'agent',
      supervisor_id: input.supervisorId || null,
      updated_at: new Date().toISOString(),
    }, { onConflict: 'user_id' })
    if (error) return { error: error.message }
    return { success: true, userId: u.id as string }
  } catch (e) {
    return { error: e instanceof Error ? e.message : 'error' }
  }
}

export interface UpdateStaffUserInput { fullName: string; phone: string; status: 'active' | 'inactive'; password?: string }

export async function updateDistStaffUser(userId: string, input: UpdateStaffUserInput): Promise<{ success: true } | { error: string }> {
  try {
    const { companyId } = await requireOwner()
    const { data: u } = await supabaseServer.from('users').select('id, role').eq('id', userId).eq('company_id', companyId).maybeSingle()
    if (!u) return { error: 'not_found' }
    if (!input.fullName.trim()) return { error: 'invalid_input' }
    if (input.password && input.password.length < 8) return { error: 'password_short' }
    const { error } = await supabaseServer.from('users').update({
      full_name: input.fullName.trim(), phone: input.phone.trim() || null, ...(u.role === 'owner' ? {} : { status: input.status }),
    }).eq('id', userId)
    if (error) return { error: error.message }
    if (input.password) {
      const { error: pe } = await supabaseServer.auth.admin.updateUserById(userId, { password: input.password })
      if (pe) return { error: pe.message }
    }
    return { success: true }
  } catch (e) {
    return { error: e instanceof Error ? e.message : 'error' }
  }
}

/** Group: activate / deactivate app access (SD "Удалить доступ"). The owner is never deactivated. */
export async function setDistStaffStatus(userIds: string[], status: 'active' | 'inactive'): Promise<{ success: true; count: number } | { error: string }> {
  try {
    const { companyId } = await requireOwner()
    const { data, error } = await supabaseServer.from('users').update({ status }).in('id', userIds).eq('company_id', companyId).neq('role', 'owner').select('id')
    if (error) return { error: error.message }
    return { success: true, count: (data ?? []).length }
  } catch (e) {
    return { error: e instanceof Error ? e.message : 'error' }
  }
}
