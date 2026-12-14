-- 20261116000002_business_type_superadmin_change.sql
--
-- Lets ONLY the platform (super-admin path) change companies.business_type.
--
-- Background: 20261110000001 made business_type immutable for every role via
-- trigger companies_business_type_immutable. Since 20261116000001 the type is
-- only the DEFAULT for the 'retail' / 'production' module flags
-- (company_features rows override it; retail_enabled() / production_enabled()
-- / has_permission() / assert_business_type() follow the flags), so changing
-- the type no longer orphans data or flips permission semantics silently.
--
-- New rule (same trigger, function body replaced):
--   * no change of business_type            -> pass (unchanged)
--   * new value not 'retail'|'production'   -> 'invalid_input'
--                                              (CHECK constraint stays too)
--   * caller is the super admin             -> allowed (is_super_admin())
--   * current_user is 'authenticated'/'anon' -> 'business_type_immutable'
--   * auth.uid() resolves to a tenant user   -> 'business_type_immutable'
--     (get_company_id() IS NOT NULL; this also covers SECURITY DEFINER RPCs
--      called by tenants, where current_user is the function owner)
--   * otherwise (service_role via PostgREST with the secret key, i.e.
--     supabaseServer; direct postgres / supabase_admin sessions)
--                                            -> allowed
--
-- The function stays SECURITY INVOKER on purpose: it must see the CALLER's
-- current_user (SECURITY DEFINER would always report the owner). It only
-- calls the SECURITY DEFINER helpers is_super_admin() and get_company_id(),
-- both already EXECUTE-able by authenticated. search_path is pinned.
--
-- current_user is used instead of the JWT 'role' claim because current_user
-- cannot be forged (SET ROLE needs membership), whereas a claim is only a
-- GUC. Error text 'business_type_immutable' is kept so the UI translation
-- keeps working.
--
-- CREATE OR REPLACE keeps the existing ACL (EXECUTE revoked from PUBLIC,
-- anon, authenticated) and the trigger binding. Not destructive: no DROP,
-- no data change.

BEGIN;

CREATE OR REPLACE FUNCTION public.companies_business_type_immutable()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.business_type IS NOT DISTINCT FROM OLD.business_type THEN
    RETURN NEW;
  END IF;

  IF NEW.business_type IS NULL
     OR NEW.business_type NOT IN ('retail', 'production') THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  -- Super admin (auth.uid() = admin@stylepro.local users row).
  IF public.is_super_admin() THEN
    RETURN NEW;
  END IF;

  -- API tenant roles: never. Checked before get_company_id() so anon fails
  -- with the domain error, not a privilege error.
  IF current_user IN ('authenticated', 'anon') THEN
    RAISE EXCEPTION 'business_type_immutable';
  END IF;

  -- A tenant user's identity reached us through a SECURITY DEFINER path.
  IF public.get_company_id() IS NOT NULL THEN
    RAISE EXCEPTION 'business_type_immutable';
  END IF;

  -- service_role (supabaseServer) or a direct DB owner/superuser session.
  RETURN NEW;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.companies_business_type_immutable() FROM PUBLIC, anon, authenticated;

COMMENT ON COLUMN public.companies.business_type IS
  'retail | production. Default for the retail/production module flags '
  '(company_features rows override). Changeable only by the platform: '
  'service role, super admin or a direct DB owner session '
  '(trigger companies_business_type_immutable).';

COMMIT;
