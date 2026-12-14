-- Warehouse "show in reports" switch (report-only filter).
--
-- 1) warehouses.show_in_reports boolean NOT NULL DEFAULT true.
--    Every existing warehouse gets true, so nothing changes until an owner
--    turns a warehouse off. Nothing is deleted or rewritten.
-- 2) update_warehouse gains p_show_in_reports boolean DEFAULT NULL
--    (NULL = keep the current value). Same permission, branch-move rules and
--    error strings as 20261109000004; only the new column is added. The old
--    4-argument overload is dropped so named calls stay unambiguous; callers
--    that do not pass the new argument keep working unchanged.
--
-- The flag is read only by report pages and the dashboard stock cards. Stock,
-- POS, kirim, chiqim, transfers, stock counts and every other RPC ignore it.

ALTER TABLE public.warehouses
  ADD COLUMN IF NOT EXISTS show_in_reports boolean NOT NULL DEFAULT true;

COMMENT ON COLUMN public.warehouses.show_in_reports IS
  'false = leave this warehouse out of reports and dashboard stock totals. Report-only: stock and operations are not affected.';

DROP FUNCTION IF EXISTS public.update_warehouse(uuid, text, text, uuid);

CREATE FUNCTION public.update_warehouse(
  p_id uuid,
  p_name text,
  p_type text,
  p_branch_id uuid DEFAULT NULL,
  p_show_in_reports boolean DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid;
  v_current_branch uuid;
  v_target_branch uuid;
BEGIN
  IF NOT public.has_permission('inventory') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;

  IF p_name IS NULL OR trim(p_name) = '' THEN
    RAISE EXCEPTION 'Warehouse name is required';
  END IF;

  SELECT w.branch_id INTO v_current_branch
  FROM public.warehouses w
  WHERE w.id = p_id AND w.company_id = v_company_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Warehouse not found';
  END IF;

  v_target_branch := v_current_branch;

  IF p_branch_id IS NOT NULL AND p_branch_id <> v_current_branch THEN
    PERFORM public.assert_branch_access(v_current_branch);
    v_target_branch := public.resolve_branch_id(p_branch_id);

    IF v_target_branch <> v_current_branch THEN
      IF EXISTS (SELECT 1 FROM public.product_sizes ps
                 WHERE ps.warehouse_id = p_id AND ps.company_id = v_company_id)
         OR EXISTS (SELECT 1 FROM public.stock_counts sc
                    WHERE sc.warehouse_id = p_id AND sc.company_id = v_company_id)
         OR EXISTS (SELECT 1 FROM public.supplier_returns sr
                    WHERE sr.warehouse_id = p_id AND sr.company_id = v_company_id)
         OR EXISTS (SELECT 1 FROM public.stock_transfers st
                    WHERE st.company_id = v_company_id
                      AND (st.from_warehouse_id = p_id OR st.to_warehouse_id = p_id))
      THEN
        RAISE EXCEPTION 'warehouse_not_empty';
      END IF;
    END IF;
  END IF;

  UPDATE public.warehouses
  SET name = trim(p_name),
      type = COALESCE(p_type, type),
      branch_id = v_target_branch,
      show_in_reports = COALESCE(p_show_in_reports, show_in_reports)
  WHERE id = p_id AND company_id = v_company_id;
END;
$$;

REVOKE ALL ON FUNCTION public.update_warehouse(uuid, text, text, uuid, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_warehouse(uuid, text, text, uuid, boolean) TO authenticated;

NOTIFY pgrst, 'reload schema';
