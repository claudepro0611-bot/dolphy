// Login model: public.users.login is unique across the whole system
// (migration 20261128000006; the firm code is no longer asked at sign-in).
// The auth email is only an internal identifier — never shown, never derived
// from the login for new users. Sign-in resolves (login, firm code) -> email
// through the login_email() RPC (migration 20261127000002).

import type { SupabaseClient } from '@supabase/supabase-js'

export const LOGIN_PATTERN = /^[a-z0-9]+$/

export function normalizeLogin(login: string) {
  return login.trim().toLowerCase()
}

/** Internal auth email for a new account; unrelated to the login so the login can be renamed. */
export function newInternalEmail() {
  return `u${crypto.randomUUID().replace(/-/g, '')}@users.dolphy.internal`
}

export type ResolveLoginResult =
  | { email: string }
  | { error: 'not_found' | 'company_code_required' | 'failed' }

export async function resolveLoginEmail(
  supabase: SupabaseClient,
  login: string,
  companyCode?: string,
): Promise<ResolveLoginResult> {
  const { data, error } = await supabase.rpc('login_email', {
    p_login: normalizeLogin(login),
    p_company: companyCode?.trim() || null,
  })
  if (error) {
    if (error.message.includes('company_code_required')) return { error: 'company_code_required' }
    return { error: 'failed' }
  }
  return typeof data === 'string' && data ? { email: data } : { error: 'not_found' }
}
