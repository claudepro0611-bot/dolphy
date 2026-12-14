-- Firm deletion safety: a firm can be deleted only after it has been
-- deactivated (status = 'inactive') and stayed inactive for the retention
-- period (default 3 months). Enforced in the database, so it holds for every
-- path (super-admin action, service role, SQL editor via PostgREST).
--
--   companies.deactivated_at  set automatically when status turns 'inactive',
--                             cleared when the firm is reactivated.
--   platform_settings         platform-wide settings (super admin only: RLS on,
--                             no policies -> only the service role reads/writes).
--     key 'company_delete_after_months' -> {"months": 3}
--   BEFORE DELETE trigger     raises 'company_delete_not_allowed' unless the firm
--                             is inactive and deactivated_at + months <= now().
--
-- Existing inactive firms get deactivated_at = now() (their clock starts today).

ALTER TABLE public.companies
  ADD COLUMN IF NOT EXISTS deactivated_at timestamptz NULL;

UPDATE public.companies
SET deactivated_at = now()
WHERE status = 'inactive' AND deactivated_at IS NULL;

CREATE TABLE IF NOT EXISTS public.platform_settings (
  key text PRIMARY KEY,
  value jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.platform_settings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.platform_settings FROM anon, authenticated;

INSERT INTO public.platform_settings (key, value)
VALUES ('company_delete_after_months', '{"months": 3}'::jsonb)
ON CONFLICT (key) DO NOTHING;

-- Retention in months (1..120), default 3 if the row is missing / malformed.
CREATE OR REPLACE FUNCTION public.company_delete_after_months()
RETURNS integer
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT LEAST(120, GREATEST(1, COALESCE(
    (SELECT (value->>'months')::integer FROM public.platform_settings
     WHERE key = 'company_delete_after_months' AND (value->>'months') ~ '^[0-9]{1,3}$'),
    3)))
$$;
REVOKE EXECUTE ON FUNCTION public.company_delete_after_months() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.company_delete_after_months() TO service_role;

-- deactivated_at follows status.
CREATE OR REPLACE FUNCTION public.companies_track_deactivation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.status = 'inactive' THEN
    IF TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM 'inactive' OR NEW.deactivated_at IS NULL THEN
      NEW.deactivated_at := COALESCE(CASE WHEN TG_OP = 'UPDATE' AND OLD.status = 'inactive' THEN OLD.deactivated_at END, now());
    END IF;
  ELSE
    NEW.deactivated_at := NULL;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS companies_track_deactivation ON public.companies;
CREATE TRIGGER companies_track_deactivation
  BEFORE INSERT OR UPDATE OF status, deactivated_at ON public.companies
  FOR EACH ROW EXECUTE FUNCTION public.companies_track_deactivation();

-- Deletion guard.
CREATE OR REPLACE FUNCTION public.companies_guard_delete()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_months integer := public.company_delete_after_months();
  v_allowed timestamptz;
BEGIN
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

DROP TRIGGER IF EXISTS companies_guard_delete ON public.companies;
CREATE TRIGGER companies_guard_delete
  BEFORE DELETE ON public.companies
  FOR EACH ROW EXECUTE FUNCTION public.companies_guard_delete();


-- ── Make firm deletion actually possible ─────────────────────────────────
-- Every company table cascades from companies, but ~115 cross-table FKs
-- (branch / warehouse / product_size / prod_* references) are NO ACTION and
-- get checked mid-cascade, so deleting a firm that has data failed
-- ("... still referenced from table return_items"). They become DEFERRABLE
-- INITIALLY IMMEDIATE: unchanged for everyday writes (checked at once), and
-- super_admin_delete_company() defers them to commit, when the whole firm is
-- gone. The one RESTRICT FK (supplier_adjustments -> suppliers, cannot be
-- deferred) becomes NO ACTION DEFERRABLE: deleting a supplier that has
-- adjustments is still refused (delete_supplier also checks it).
DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT conrelid::regclass AS tbl, conname
    FROM pg_constraint
    WHERE contype = 'f' AND connamespace = 'public'::regnamespace
      AND confdeltype = 'a' AND NOT condeferrable
  LOOP
    EXECUTE format('ALTER TABLE %s ALTER CONSTRAINT %I DEFERRABLE INITIALLY IMMEDIATE', r.tbl, r.conname);
  END LOOP;
END $$;

ALTER TABLE public.supplier_adjustments DROP CONSTRAINT IF EXISTS supplier_adjustments_supplier_id_fkey;
ALTER TABLE public.supplier_adjustments
  ADD CONSTRAINT supplier_adjustments_supplier_id_fkey
  FOREIGN KEY (supplier_id) REFERENCES public.suppliers(id) DEFERRABLE INITIALLY IMMEDIATE;

-- The only deletion path used by the super-admin panel (service role only).
-- The BEFORE DELETE guard above still decides whether it is allowed.
CREATE OR REPLACE FUNCTION public.super_admin_delete_company(p_company_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  SET CONSTRAINTS ALL DEFERRED;
  DELETE FROM public.companies WHERE id = p_company_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'company_not_found';
  END IF;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.super_admin_delete_company(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.super_admin_delete_company(uuid) TO service_role;

NOTIFY pgrst, 'reload schema';
