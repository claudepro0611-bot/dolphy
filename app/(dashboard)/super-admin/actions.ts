'use server'

import { createClient, supabaseServer } from '@/lib/supabase/server'
import { tashkentYmd } from '@/lib/utils/date'
import { companyModules, toBusinessType, type BusinessType, type CompanyModules, type ModuleFeatureRow } from '@/lib/business-type'
import { resolveRetailConfig, type RetailConfig } from '@/lib/retail-profile'
import { LOGIN_PATTERN, newInternalEmail, normalizeLogin } from '@/lib/auth/login'

const SUPER_ADMIN_EMAIL = 'admin@stylepro.local'

export interface CompanyRow {
  id: string
  name: string
  slug: string | null
  phone: string | null
  address: string | null
  status: 'active' | 'inactive'
  createdAt: string
  login: string | null
  usersCount: number
  userLimit: number
  warehousesCount: number
  warehouseLimit: number
  branchLimit: number
  /** Default of `modules` only; the super admin can change it (updateCompany). */
  businessType: BusinessType
  /** Effective sections (company_features 'retail' / 'production', business_type default). */
  modules: CompanyModules
  /** Names of the active paid modules (firms list badges); empty where not loaded. */
  extraModules?: string[]
  /** When the firm was made inactive (null while active). */
  deactivatedAt: string | null
  /** Earliest moment the firm may be deleted (null while active). */
  deleteAllowedAt: string | null
}

export interface CompanyStats {
  total: number
  active: number
  addedToday: number
}

export interface CreateCompanyInput {
  name: string
  login: string
  password: string
  phone?: string
  address?: string
  status?: 'active' | 'inactive'
  warehouseLimit?: number
  branchLimit?: number
  /** Defaults to 'retail'. Editable later through updateCompany. */
  businessType?: BusinessType
}

export interface UpdateCompanyInput {
  name: string
  phone?: string
  address?: string
  status: 'active' | 'inactive'
  userLimit: number
  warehouseLimit: number
  /** Omitted = unchanged. Only changes the default sections (companyModules). */
  businessType?: BusinessType
}

async function requireSuperAdmin() {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()

  if (!user || user.email?.toLowerCase() !== SUPER_ADMIN_EMAIL) {
    throw new Error('Unauthorized')
  }

  return user
}

export async function getCompanies(): Promise<{ companies: CompanyRow[]; stats: CompanyStats; deleteAfterMonths: number }> {
  await requireSuperAdmin()
  const deleteAfterMonths = await readDeleteAfterMonths()

  const { data: companies, error: companiesError } = await supabaseServer
    .from('companies')
    .select('*')
    .order('created_at', { ascending: false })

  if (companiesError) throw new Error(companiesError.message)

  const { data: users, error: usersError } = await supabaseServer
    .from('users')
    .select('id, company_id, login, role')

  if (usersError) throw new Error(usersError.message)

  const { data: warehouses, error: warehousesError } = await supabaseServer
    .from('warehouses')
    .select('id, company_id')

  if (warehousesError) throw new Error(warehousesError.message)

  // Section switches. Not fatal: on error every firm shows its business_type defaults.
  const { data: sectionRows } = await supabaseServer
    .from('company_features')
    .select('company_id, feature_key, is_active, expires_at')
    .in('feature_key', ['retail', 'production'])
  // Active paid modules per firm, for the badges in the firms list (not fatal).
  const [{ data: activeRows }, { data: defRows }] = await Promise.all([
    supabaseServer.from('company_features').select('company_id, feature_key').eq('is_active', true),
    supabaseServer.from('feature_definitions').select('key, name, is_core'),
  ])
  const defName = new Map((defRows ?? []).filter(d => !d.is_core).map(d => [d.key as string, d.name as string]))
  const extraByCompany = new Map<string, string[]>()
  ;(activeRows ?? []).forEach(r => {
    const name = defName.get(r.feature_key)
    if (!name || r.feature_key === 'retail' || r.feature_key === 'production') return
    const list = extraByCompany.get(r.company_id) ?? []
    list.push(name)
    extraByCompany.set(r.company_id, list)
  })
  const sectionsByCompany = new Map<string, ModuleFeatureRow[]>()
  ;(sectionRows ?? []).forEach(r => {
    const list = sectionsByCompany.get(r.company_id) ?? []
    list.push(r)
    sectionsByCompany.set(r.company_id, list)
  })

  const todayStr = tashkentYmd()

  const rows: CompanyRow[] = (companies ?? []).map(c => {
    const companyUsers = (users ?? []).filter(u => u.company_id === c.id)
    const owner = companyUsers.find(u => u.role === 'owner') ?? companyUsers[0]
    const login = owner?.login ?? null

    return {
      id: c.id,
      name: c.name,
      slug: c.slug,
      phone: c.phone,
      address: c.address,
      status: c.status,
      createdAt: c.created_at,
      login,
      usersCount: companyUsers.length,
      userLimit: c.user_limit ?? 1,
      warehousesCount: (warehouses ?? []).filter(w => w.company_id === c.id).length,
      warehouseLimit: c.warehouse_limit ?? 2,
      branchLimit: c.branch_limit ?? 1,
      businessType: toBusinessType(c.business_type),
      modules: companyModules(c.business_type, sectionsByCompany.get(c.id)),
      extraModules: (extraByCompany.get(c.id) ?? []).sort(),
      deactivatedAt: c.deactivated_at ?? null,
      deleteAllowedAt: c.status === 'inactive' && c.deactivated_at ? addMonthsIso(c.deactivated_at, deleteAfterMonths) : null,
    }
  })

  const stats: CompanyStats = {
    total: rows.length,
    active: rows.filter(r => r.status === 'active').length,
    addedToday: rows.filter(r => r.createdAt && tashkentYmd(new Date(r.createdAt)) === todayStr).length,
  }

  return { companies: rows, stats, deleteAfterMonths }
}

export async function getCompany(id: string): Promise<CompanyRow | null> {
  const { companies } = await getCompanies()
  return companies.find(c => c.id === id) ?? null
}

export async function createCompany(data: CreateCompanyInput) {
  await requireSuperAdmin()

  const login = normalizeLogin(data.login)
  if (!LOGIN_PATTERN.test(login)) {
    return { error: "Login faqat harf va raqamlardan iborat bo'lishi kerak" }
  }
  if (data.password.length < 8) {
    return { error: "Parol kamida 8 belgidan iborat bo'lishi kerak" }
  }
  if (!data.name.trim()) {
    return { error: 'Firma nomi kiritilishi shart' }
  }

  // The owner's login doubles as the firm code (companies.slug), which must be unique.
  const { data: taken } = await supabaseServer
    .from('companies')
    .select('id')
    .eq('slug', login)
    .maybeSingle()
  if (taken) {
    return { error: 'Bu login band, boshqasini tanlang' }
  }
  const { data: loginTaken } = await supabaseServer.from('users').select('id').ilike('login', login).limit(1).maybeSingle()
  if (loginTaken) {
    return { error: 'Bu login band, boshqasini tanlang' }
  }

  const { data: authUser, error: authError } = await supabaseServer.auth.admin.createUser({
    email: newInternalEmail(),
    password: data.password,
    email_confirm: true,
  })

  if (authError || !authUser.user) {
    return { error: authError?.message ?? 'Foydalanuvchi yaratilmadi' }
  }

  const { data: company, error: companyError } = await supabaseServer
    .from('companies')
    .insert({
      name: data.name.trim(),
      slug: login,
      phone: data.phone || null,
      address: data.address || null,
      status: data.status ?? 'active',
      warehouse_limit: Math.min(100, Math.max(1, data.warehouseLimit ?? 2)),
      branch_limit: Math.max(1, Math.floor(data.branchLimit ?? 1)),
      business_type: toBusinessType(data.businessType),
    })
    .select()
    .single()

  if (companyError || !company) {
    await supabaseServer.auth.admin.deleteUser(authUser.user.id)
    return { error: companyError?.message ?? 'Firma yaratilmadi' }
  }

  const { error: linkError } = await supabaseServer
    .from('users')
    .update({
      company_id: company.id,
      login,
      full_name: data.name.trim(),
      role: 'owner',
    })
    .eq('id', authUser.user.id)

  if (linkError) {
    return { error: linkError.message }
  }

  return {
    success: true,
    login,
    password: data.password,
  }
}

export async function updateCompany(id: string, data: UpdateCompanyInput) {
  await requireSuperAdmin()

  if (!data.name.trim()) {
    return { error: 'Firma nomi kiritilishi shart' }
  }

  const { error } = await supabaseServer
    .from('companies')
    .update({
      name: data.name.trim(),
      phone: data.phone || null,
      address: data.address || null,
      status: data.status,
      user_limit: Math.max(1, data.userLimit),
      warehouse_limit: Math.min(100, Math.max(1, data.warehouseLimit)),
      ...(data.businessType !== undefined ? { business_type: toBusinessType(data.businessType) } : {}),
    })
    .eq('id', id)

  // The client maps 'business_type_immutable' (old DB trigger) to its translation.
  if (error) return { error: error.message }
  return { success: true }
}

/**
 * Section switches (company_features 'retail' / 'production'). Writes explicit
 * rows for both, so business_type no longer decides. An already-lapsed
 * expires_at is cleared when the section is switched on (the switch shows the
 * effective state); a future one is kept.
 */
export async function setCompanySections(companyId: string, sections: CompanyModules) {
  try {
    await requireSuperAdmin()
    const next = { retail: sections?.retail === true, production: sections?.production === true }
    // A Distributsiya-only firm may have both retail and production off.
    if (!next.retail && !next.production && sections?.distribution !== true) return { error: 'both_off' }

    const { data: rows, error: readError } = await supabaseServer
      .from('company_features')
      .select('feature_key, expires_at')
      .eq('company_id', companyId)
      .in('feature_key', ['retail', 'production'])
    if (readError) return { error: readError.message }

    const now = Date.now()
    const nowIso = new Date(now).toISOString()
    const updates = (['retail', 'production'] as const).map(key => {
      const prev = (rows ?? []).find(r => r.feature_key === key)?.expires_at ?? null
      const lapsed = prev != null && new Date(prev).getTime() <= now
      return {
        company_id: companyId,
        feature_key: key,
        is_active: next[key],
        activated_at: nowIso,
        expires_at: next[key] && lapsed ? null : prev,
      }
    })

    const { error } = await supabaseServer
      .from('company_features')
      .upsert(updates, { onConflict: 'company_id,feature_key' })
    if (error) return { error: error.message }
    return { success: true }
  } catch (err) {
    return { error: err instanceof Error ? err.message : 'error' }
  }
}

export interface CompanyShopConfig {
  /** company_settings.settings.retail, resolved (missing = 'mixed' preset). */
  retail: RetailConfig
  /** company_features is_active map (same shape as useFeatures()). */
  features: Record<string, boolean>
}

/** Shop profile + feature map of one firm, for the super-admin "Do'kon turi" card. */
export async function getCompanyShopConfig(companyId: string): Promise<CompanyShopConfig> {
  await requireSuperAdmin()

  const [{ data: settingsRow, error: settingsError }, { data: featureRows, error: featuresError }] = await Promise.all([
    supabaseServer.from('company_settings').select('settings').eq('company_id', companyId).maybeSingle(),
    supabaseServer.from('company_features').select('feature_key, is_active').eq('company_id', companyId),
  ])
  if (settingsError) throw new Error(settingsError.message)
  if (featuresError) throw new Error(featuresError.message)

  const settings = settingsRow?.settings && typeof settingsRow.settings === 'object'
    ? (settingsRow.settings as Record<string, unknown>)
    : {}
  const features: Record<string, boolean> = {}
  ;(featureRows ?? []).forEach(f => { features[f.feature_key] = f.is_active === true })

  return { retail: resolveRetailConfig(settings.retail), features }
}

/**
 * Super-admin write of company_settings.settings.retail. Merges into the
 * existing settings JSON (like saveSettings does for the owner) so other
 * sections are kept; inserts the row if the firm has none yet.
 */
export async function setCompanyRetailSettings(companyId: string, retailConfig: RetailConfig) {
  try {
    await requireSuperAdmin()
    const retail = resolveRetailConfig(retailConfig)

    const { data: current, error: readError } = await supabaseServer
      .from('company_settings')
      .select('settings')
      .eq('company_id', companyId)
      .maybeSingle()
    if (readError) return { error: readError.message }

    if (!current) {
      const { error } = await supabaseServer
        .from('company_settings')
        .insert({ company_id: companyId, settings: { retail } as never })
      if (error) return { error: error.message }
      return { success: true, retail }
    }

    const base = current.settings && typeof current.settings === 'object' ? (current.settings as Record<string, unknown>) : {}
    const { error } = await supabaseServer
      .from('company_settings')
      .update({ settings: { ...base, retail } as never })
      .eq('company_id', companyId)
    if (error) return { error: error.message }
    return { success: true, retail }
  } catch (err) {
    return { error: err instanceof Error ? err.message : 'error' }
  }
}

export interface UpdateCompanyBillingInput {
  user_limit?: number
  warehouse_limit?: number
  branch_limit?: number
  balance?: number
  payment_due_date?: string | null
  monthly_fee?: number
  has_contract?: boolean
  daily_penalty?: number
  max_grace_days?: number
  penalty_days?: number
  total_penalty?: number
  grace_period_start?: string | null
}

/** Billing / limits of one firm for the super admin (companies RLS only shows the own firm). */
export async function getCompanyBilling(id: string) {
  try {
    await requireSuperAdmin()
    const { data, error } = await supabaseServer
      .from('companies')
      .select('user_limit, warehouse_limit, branch_limit, balance, payment_due_date, has_contract, daily_penalty, penalty_days, total_penalty, max_grace_days')
      .eq('id', id)
      .single()
    if (error) return { error: error.message }
    return { data }
  } catch (err) {
    return { error: err instanceof Error ? err.message : 'error' }
  }
}

export async function updateCompanyBilling(id: string, data: UpdateCompanyBillingInput) {
  await requireSuperAdmin()

  if (data.branch_limit !== undefined) {
    const n = Math.floor(Number(data.branch_limit))
    if (!Number.isFinite(n) || n < 1) return { error: 'branch_limit >= 1' }
    data = { ...data, branch_limit: n }
  }

  const { error } = await supabaseServer
    .from('companies')
    .update(data)
    .eq('id', id)

  if (error) return { error: error.message }
  return { success: true }
}

// ─── Deactivation & deletion (migration 20261117000003) ────────────────────
// A firm can only be deleted after it was made inactive and stayed inactive
// for `company_delete_after_months` (platform_settings, default 3). The DB
// trigger companies_guard_delete enforces it; these actions only add clear
// messages. Everything here is super-admin only.

const DELETE_MONTHS_KEY = 'company_delete_after_months'

function addMonthsIso(iso: string, months: number): string {
  const d = new Date(iso)
  d.setMonth(d.getMonth() + months)
  return d.toISOString()
}

async function readDeleteAfterMonths(): Promise<number> {
  const { data } = await supabaseServer.from('platform_settings').select('value').eq('key', DELETE_MONTHS_KEY).maybeSingle()
  const n = Number((data?.value as { months?: unknown } | null)?.months)
  return Number.isInteger(n) && n >= 1 && n <= 120 ? n : 3
}

export async function setDeleteAfterMonths(months: number) {
  await requireSuperAdmin()
  if (!Number.isInteger(months) || months < 1 || months > 120) {
    return { error: "Muddat 1 dan 120 oygacha butun son bo'lishi kerak" }
  }
  const { error } = await supabaseServer
    .from('platform_settings')
    .upsert({ key: DELETE_MONTHS_KEY, value: { months }, updated_at: new Date().toISOString() })
  if (error) return { error: error.message }
  return { success: true }
}

/** Active <-> inactive. deactivated_at is set / cleared by a DB trigger. */
/**
 * New password for the firm's owner login (super admin). Passwords are
 * stored hashed by Supabase Auth, so an existing one can never be shown —
 * only replaced.
 */
export async function resetCompanyOwnerPassword(companyId: string, password: string): Promise<{ error?: string; success?: boolean }> {
  await requireSuperAdmin()
  if (!password || password.length < 8) return { error: "Parol kamida 8 belgidan iborat bo'lishi kerak" }
  const { data: owner, error: ownerErr } = await supabaseServer
    .from('users').select('id').eq('company_id', companyId).eq('role', 'owner').limit(1).maybeSingle()
  if (ownerErr) return { error: ownerErr.message }
  if (!owner) return { error: 'Firma egasi topilmadi' }
  const { error } = await supabaseServer.auth.admin.updateUserById(owner.id, { password })
  if (error) return { error: error.message }
  return { success: true }
}

export async function setCompanyStatus(id: string, status: 'active' | 'inactive') {
  await requireSuperAdmin()
  const { error } = await supabaseServer.from('companies').update({ status }).eq('id', id)
  if (error) return { error: error.message }
  return { success: true }
}

function deleteErrorMessage(message: string, details?: string | null): string {
  if (!/company_delete_not_allowed/.test(message)) return message
  if (details?.startsWith('retention:')) {
    const [y, m, d] = details.slice('retention:'.length).split('-')
    return `Firmani hali o'chirib bo'lmaydi: ${d}.${m}.${y} dan keyin mumkin`
  }
  return "Avval firmani nofaol qiling: faol firmani o'chirib bo'lmaydi"
}

export async function deleteCompany(id: string) {
  await requireSuperAdmin()

  const { data: users } = await supabaseServer
    .from('users')
    .select('id')
    .eq('company_id', id)

  // One transaction; cross-table checks deferred to commit (see migration).
  const { error } = await supabaseServer.rpc('super_admin_delete_company' as never, { p_company_id: id } as never)

  if (error) return { error: deleteErrorMessage(error.message, error.details) }

  for (const u of users ?? []) {
    await supabaseServer.auth.admin.deleteUser(u.id)
  }

  return { success: true }
}

export interface FeatureDefinitionRow {
  key: string
  name: string
  description: string | null
  priceUsd: number
  isCore: boolean
  companiesUsing: number
  /** Business types the module applies to (feature_definitions.business_types). */
  businessTypes: BusinessType[]
}

export async function getFeatureDefinitions(): Promise<FeatureDefinitionRow[]> {
  await requireSuperAdmin()

  const { data: defs, error: defsError } = await supabaseServer
    .from('feature_definitions')
    .select('key, name, description, price_usd, is_core, business_types')
    .order('is_core', { ascending: false })
    .order('name')

  if (defsError) throw new Error(defsError.message)

  const { data: usage, error: usageError } = await supabaseServer
    .from('company_features')
    .select('feature_key')

  if (usageError) throw new Error(usageError.message)

  const usageCounts = new Map<string, number>()
  ;(usage ?? []).forEach(row => {
    usageCounts.set(row.feature_key, (usageCounts.get(row.feature_key) ?? 0) + 1)
  })

  return (defs ?? []).map(d => ({
    key: d.key,
    name: d.name,
    description: d.description,
    priceUsd: Number(d.price_usd),
    isCore: d.is_core,
    companiesUsing: usageCounts.get(d.key) ?? 0,
    businessTypes: (d.business_types ?? ['retail']).map(toBusinessType),
  }))
}

export interface CreateFeatureDefinitionInput {
  key: string
  name: string
  description?: string
  priceUsd: number
}

export async function createFeatureDefinition(data: CreateFeatureDefinitionInput) {
  await requireSuperAdmin()

  const key = data.key.trim().toLowerCase().replace(/[^a-z0-9_]/g, '_')
  if (!key) return { error: "Kalit (key) kiritilishi shart" }
  if (!data.name.trim()) return { error: 'Modul nomi kiritilishi shart' }
  if (data.priceUsd < 0) return { error: "Narx manfiy bo'lishi mumkin emas" }

  const { error } = await supabaseServer
    .from('feature_definitions')
    .insert({
      key,
      name: data.name.trim(),
      description: data.description?.trim() || null,
      price_usd: data.priceUsd,
      is_core: false,
    })

  if (error) {
    if (error.code === '23505') return { error: 'Bu kalit bilan modul allaqachon mavjud' }
    return { error: error.message }
  }
  return { success: true }
}

export interface UpdateFeatureDefinitionInput {
  name: string
  description?: string
  priceUsd: number
  isCore: boolean
}

export async function updateFeatureDefinition(key: string, data: UpdateFeatureDefinitionInput) {
  await requireSuperAdmin()

  if (!data.name.trim()) return { error: 'Modul nomi kiritilishi shart' }
  if (data.priceUsd < 0) return { error: "Narx manfiy bo'lishi mumkin emas" }

  const { error } = await supabaseServer
    .from('feature_definitions')
    .update({
      name: data.name.trim(),
      description: data.description?.trim() || null,
      price_usd: data.priceUsd,
      is_core: data.isCore,
    })
    .eq('key', key)

  if (error) return { error: error.message }
  return { success: true }
}

export async function deleteFeatureDefinition(key: string) {
  await requireSuperAdmin()

  const { count, error: countError } = await supabaseServer
    .from('company_features')
    .select('id', { count: 'exact', head: true })
    .eq('feature_key', key)

  if (countError) return { error: countError.message }
  if ((count ?? 0) > 0) {
    return { error: `Bu modulni ${count} ta firma ishlatmoqda, o'chirib bo'lmaydi` }
  }

  const { error } = await supabaseServer
    .from('feature_definitions')
    .delete()
    .eq('key', key)

  if (error) return { error: error.message }
  return { success: true }
}

export async function impersonateCompany(id: string) {
  await requireSuperAdmin()

  const { data: users, error: usersError } = await supabaseServer
    .from('users')
    .select('id, email, role')
    .eq('company_id', id)

  if (usersError) return { error: usersError.message }

  const owner = (users ?? []).find(u => u.role === 'owner') ?? (users ?? [])[0]
  if (!owner?.email) {
    return { error: "Firma uchun foydalanuvchi topilmadi" }
  }

  const { data: link, error: linkError } = await supabaseServer.auth.admin.generateLink({
    type: 'magiclink',
    email: owner.email,
  })

  if (linkError || !link) {
    return { error: linkError?.message ?? 'Havola yaratilmadi' }
  }

  return {
    success: true,
    email: owner.email,
    tokenHash: link.properties.hashed_token,
  }
}


// ─── Billing payment requests (migration 20261126000001) ────────────────────

export interface AdminPaymentRequest {
  id: string
  companyId: string
  companyName: string
  amount: number
  status: 'pending' | 'approved' | 'rejected'
  note: string | null
  receiptUrl: string | null
  createdAt: string
  createdByName: string | null
  months: number | null
  rejectReason: string | null
  decidedAt: string | null
  dueBefore: string | null
  dueAfter: string | null
  monthlyFee: number
  balance: number
  totalPenalty: number
  paymentDueDate: string | null
}

export async function getPaymentRequests(status: 'pending' | 'approved' | 'rejected' | 'all') {
  try {
    await requireSuperAdmin()
    let q = supabaseServer.from('billing_payment_requests')
      .select('id, company_id, amount, status, note, receipt_path, created_at, created_by_name, months, reject_reason, decided_at, due_before, due_after')
      .order('created_at', { ascending: false }).limit(300)
    if (status !== 'all') q = q.eq('status', status)
    const { data, error } = await q
    if (error) return { error: error.message, requests: [] as AdminPaymentRequest[] }
    const rows = (data ?? []) as Record<string, unknown>[]
    const ids = [...new Set(rows.map(r => String(r.company_id)))]
    const { data: cos } = ids.length
      ? await supabaseServer.from('companies').select('id, name, monthly_fee, balance, total_penalty, payment_due_date').in('id', ids)
      : { data: [] as Record<string, unknown>[] }
    const coMap = new Map(((cos ?? []) as Record<string, unknown>[]).map(c => [String(c.id), c]))
    const requests: AdminPaymentRequest[] = []
    for (const r of rows) {
      const co = coMap.get(String(r.company_id)) ?? {}
      let receiptUrl: string | null = null
      if (r.receipt_path) {
        const { data: signed } = await supabaseServer.storage.from('billing-receipts').createSignedUrl(String(r.receipt_path), 3600)
        receiptUrl = signed?.signedUrl ?? null
      }
      requests.push({
        id: String(r.id), companyId: String(r.company_id), companyName: String(co.name ?? '—'),
        amount: Number(r.amount), status: r.status as AdminPaymentRequest['status'], note: (r.note as string | null) ?? null,
        receiptUrl, createdAt: String(r.created_at), createdByName: (r.created_by_name as string | null) ?? null,
        months: (r.months as number | null) ?? null, rejectReason: (r.reject_reason as string | null) ?? null,
        decidedAt: (r.decided_at as string | null) ?? null, dueBefore: (r.due_before as string | null) ?? null, dueAfter: (r.due_after as string | null) ?? null,
        monthlyFee: Number(co.monthly_fee ?? 0), balance: Number(co.balance ?? 0), totalPenalty: Number(co.total_penalty ?? 0),
        paymentDueDate: (co.payment_due_date as string | null) ?? null,
      })
    }
    return { requests }
  } catch (err) {
    return { error: err instanceof Error ? err.message : 'error', requests: [] as AdminPaymentRequest[] }
  }
}

export async function decidePaymentRequest(id: string, approve: boolean, months: number, reason: string | null) {
  try {
    const admin = await requireSuperAdmin()
    const { data, error } = await supabaseServer.rpc('billing_decide_request' as never, {
      p_id: id, p_approve: approve, p_months: months, p_reason: reason, p_admin: admin.email ?? 'admin',
    } as never)
    if (error) return { error: error.message }
    return { success: true, data }
  } catch (err) {
    return { error: err instanceof Error ? err.message : 'error' }
  }
}
