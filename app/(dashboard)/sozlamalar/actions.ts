'use server'

import { createClient as createAuthClient } from '@supabase/supabase-js'
import { createClient, supabaseServer } from '@/lib/supabase/server'
import { LOGIN_PATTERN, normalizeLogin } from '@/lib/auth/login'

/** Error codes, translated client-side as settings.login.err.<code>. */
export type ChangeLoginError = 'unauthorized' | 'notOwner' | 'format' | 'tooShort' | 'same' | 'wrongPassword' | 'taken' | 'generic'

export async function getOwnLogin(): Promise<{ login: string; isOwner: boolean } | { error: ChangeLoginError }> {
  try {
    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) return { error: 'unauthorized' }
    const { data: me } = await supabaseServer.from('users').select('login, role').eq('id', user.id).single()
    if (!me) return { error: 'unauthorized' }
    return { login: me.login ?? '', isOwner: me.role === 'owner' }
  } catch {
    return { error: 'generic' }
  }
}

/**
 * Firm owner renames their own login. The owner's login doubles as the firm
 * code (companies.slug, see createCompany), so the slug follows it and must
 * stay unique across firms. The current password is re-checked first.
 */
export async function changeOwnLogin(newLoginRaw: string, currentPassword: string): Promise<{ success: true; login: string } | { error: ChangeLoginError }> {
  try {
    return await changeOwnLoginInternal(newLoginRaw, currentPassword)
  } catch {
    return { error: 'generic' }
  }
}

async function changeOwnLoginInternal(newLoginRaw: string, currentPassword: string): Promise<{ success: true; login: string } | { error: ChangeLoginError }> {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user?.email) return { error: 'unauthorized' }

  const { data: me } = await supabaseServer.from('users').select('id, company_id, login, role').eq('id', user.id).single()
  if (!me || !me.company_id) return { error: 'unauthorized' }
  if (me.role !== 'owner') return { error: 'notOwner' }

  const login = normalizeLogin(newLoginRaw)
  if (!LOGIN_PATTERN.test(login)) return { error: 'format' }
  if (login.length < 3) return { error: 'tooShort' }
  if (login === me.login) return { error: 'same' }

  // Verify the password on a throwaway client so the caller's session cookies are untouched.
  const verifier = createAuthClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!, {
    auth: { persistSession: false, autoRefreshToken: false },
  })
  const { error: pwError } = await verifier.auth.signInWithPassword({ email: user.email, password: currentPassword })
  if (pwError) return { error: 'wrongPassword' }

  // Logins are unique across the whole system.
  const { data: taken } = await supabaseServer.from('users').select('id').ilike('login', login).neq('id', me.id).limit(1).maybeSingle()
  if (taken) return { error: 'taken' }
  const { data: slugTaken } = await supabaseServer.from('companies').select('id').eq('slug', login).neq('id', me.company_id).maybeSingle()
  if (slugTaken) return { error: 'taken' }

  const { error: userError } = await supabaseServer.from('users').update({ login }).eq('id', me.id)
  if (userError) return { error: userError.code === '23505' ? 'taken' : 'generic' }

  const { error: slugError } = await supabaseServer.from('companies').update({ slug: login }).eq('id', me.company_id)
  if (slugError) {
    await supabaseServer.from('users').update({ login: me.login }).eq('id', me.id)
    return { error: slugError.code === '23505' ? 'taken' : 'generic' }
  }

  return { success: true, login }
}
