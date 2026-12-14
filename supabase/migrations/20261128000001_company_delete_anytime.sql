-- Super admin can delete a firm at any time (active or inactive, no retention
-- wait). super_admin_delete_company() sets a transaction-local flag that the
-- BEFORE DELETE guard honours; every other path (SQL editor, service role
-- DELETE on companies) is still refused by the guard as before.

CREATE OR REPLACE FUNCTION public.companies_guard_delete()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_months integer;
  v_allowed timestamptz;
BEGIN
  IF current_setting('dolphy.super_admin_company_delete', true) = 'on' THEN
    RETURN OLD;
  END IF;
  v_months := public.company_delete_after_months();
  IF OLD.status IS DISTINCT FROM 'inactive' OR OLD.deactivated_at IS NULL THEN
    RAISE EXCEPTION 'company_delete_not_allowed' USING DETAIL = 'active';
  END IF;
  v_allowed := OLD.deactivated_at + make_interval(months => v_months);
  IF v_allowed > now() THEN
    RAISE EXCEPTION 'company_delete_not_allowed'
      USING DETAIL = 'retention:' || to_char(v_allowed AT TIME ZONE 'Asia/Tashkent', 'YYYY-MM-DD');
  END IF;
  RETURN OLD;
END;
$$;

CREATE OR REPLACE FUNCTION public.super_admin_delete_company(p_company_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  SET CONSTRAINTS ALL DEFERRED;
  PERFORM set_config('dolphy.super_admin_company_delete', 'on', true);
  DELETE FROM public.companies WHERE id = p_company_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'company_not_found';
  END IF;
  PERFORM set_config('dolphy.super_admin_company_delete', 'off', true);
END;
$$;
REVOKE EXECUTE ON FUNCTION public.super_admin_delete_company(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.super_admin_delete_company(uuid) TO service_role;

NOTIFY pgrst, 'reload schema';
