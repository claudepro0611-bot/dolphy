-- Production: master switch for the approval / control rules of migration 17.
--
-- Why: the owner decided the approval workflow is not needed for now. With
-- prod_control_settings.approvals_enabled = false (the new default for every
-- company):
--   * prod_ctl_require returns at once: no rule raises 'needs_approval'
--     (production_yield, production_no_recipe, separation_loss/fat,
--     processing_recovery, conditional_price, lab_same_user, milk_threshold,
--     payment_over_debt, supply_issue_limit, receipt_zero_price,
--     receipt_no_supplier, expired_lot, manual_pick, backdate);
--   * prod_ctl_cancel skips the self-cancel rule;
--   * prod_save_supplier lets any prod_suppliers user set the milk price.
-- Still enforced (not approvals): antibiotic-positive milk is never
-- accepted, closed periods, future dates, permissions, stock, RLS. The audit
-- log keeps recording master-data changes and cancels. The approval queue
-- tables and RPCs (migration 19) stay; nothing raises needs_approval, so no
-- request is created.
-- prod_set_approvals_enabled(boolean) (owner only) turns it back on.
--
-- Non-destructive: ADD COLUMN with a constant default (metadata-only),
-- CREATE OR REPLACE FUNCTION (same signatures). One transaction.

BEGIN;

ALTER TABLE public.prod_control_settings
  ADD COLUMN approvals_enabled boolean NOT NULL DEFAULT false;

CREATE OR REPLACE FUNCTION public.prod_approvals_on(p_company_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT COALESCE((SELECT s.approvals_enabled FROM public.prod_control_settings s WHERE s.company_id = p_company_id), false)
$$;
REVOKE EXECUTE ON FUNCTION public.prod_approvals_on(uuid) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.prod_set_approvals_enabled(p_on boolean)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid := public.get_company_id();
BEGIN
  IF v_company_id IS NULL OR p_on IS NULL THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  PERFORM public.assert_business_type('production');
  IF COALESCE(public.prod_ctl_role(), '') <> 'owner' THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  PERFORM public.prod_ctl_settings(v_company_id); -- creates the row lazily
  UPDATE public.prod_control_settings SET approvals_enabled = p_on, updated_at = now()
  WHERE company_id = v_company_id;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.prod_set_approvals_enabled(boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.prod_set_approvals_enabled(boolean) TO authenticated;

CREATE OR REPLACE FUNCTION public.prod_ctl_require(
  p_company_id uuid, p_rule text, p_ctl jsonb, p_entity text, p_entity_id uuid, p_info jsonb
)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_override boolean := false;
  v_note text;
  v_role text;
BEGIN
  -- Master switch (migration 20): approvals off -> every overridable rule passes.
  IF NOT public.prod_approvals_on(p_company_id) THEN
    RETURN;
  END IF;
  IF p_ctl IS NOT NULL AND jsonb_typeof(p_ctl) = 'object' THEN
    v_override := COALESCE(public.prod_jbool(p_ctl, 'override'), false);
  END IF;
  v_role := public.prod_ctl_role();
  IF NOT v_override OR v_role IS NULL OR v_role NOT IN ('owner', 'admin') THEN
    RAISE EXCEPTION 'needs_approval' USING DETAIL = p_rule;
  END IF;
  v_note := public.prod_jtext(p_ctl, 'override_note', 500);
  IF v_note IS NULL OR char_length(v_note) < 5 THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'override_note';
  END IF;
  -- now() is the transaction start: one row per (transaction, entity, rule).
  IF NOT EXISTS (
    SELECT 1 FROM public.prod_audit_log
    WHERE company_id = p_company_id AND action = 'override' AND rule = p_rule
      AND entity = COALESCE(p_entity, 'unknown') AND entity_id IS NOT DISTINCT FROM p_entity_id
      AND at = now() AND user_id IS NOT DISTINCT FROM auth.uid()
  ) THEN
    PERFORM public.prod_audit_write(p_company_id, COALESCE(p_entity, 'unknown'), p_entity_id, 'override',
                                    NULL, p_info, p_rule, v_note);
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.prod_ctl_cancel(
  p_company_id uuid, p_entity text, p_id uuid, p_date date, p_creators uuid[], p_doc_type text
)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_set public.prod_control_settings%ROWTYPE;
BEGIN
  PERFORM public.prod_assert_date(p_company_id, p_date, 'cancel');
  v_set := public.prod_ctl_settings(p_company_id);
  IF public.prod_approvals_on(p_company_id) AND NOT v_set.self_cancel_allowed
     AND COALESCE(public.prod_ctl_role(), '') <> 'owner'
     AND auth.uid() IS NOT NULL
     AND auth.uid() = ANY (p_creators) THEN
    RAISE EXCEPTION 'self_cancel';
  END IF;
  PERFORM public.prod_audit_write(p_company_id, p_entity, p_id, 'cancel', NULL,
    jsonb_build_object('doc_type', p_doc_type, 'doc_date', p_date), NULL, NULL);
END;
$$;

CREATE OR REPLACE FUNCTION public.prod_save_supplier(p_id uuid, p_data jsonb)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid;
  v_id uuid;
  v_name text;
  v_old_name text;
  v_old_price numeric;
  v_phone text;
  v_address text;
  v_note text;
  v_active boolean;
  v_has_milk_price boolean;
  v_milk_price numeric;
  v_has_terms boolean;
  v_terms numeric;
  v_role text;
BEGIN
  PERFORM public.assert_business_type('production');
  IF NOT public.has_permission('prod_suppliers') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  IF p_data IS NULL OR jsonb_typeof(p_data) <> 'object' THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  v_name := public.prod_jtext(p_data, 'name', 200);
  v_phone := public.prod_jtext(p_data, 'phone', 30);
  v_address := public.prod_jtext(p_data, 'address', 300);
  v_note := public.prod_jtext(p_data, 'note', 500);
  v_active := public.prod_jbool(p_data, 'is_active');
  v_has_milk_price := p_data ? 'milk_price_per_kg';
  v_milk_price := public.prod_jnum(p_data, 'milk_price_per_kg', 2);
  v_has_terms := p_data ? 'payment_terms_days';
  v_terms := public.prod_jnum(p_data, 'payment_terms_days', 3);
  v_role := public.prod_ctl_role();

  IF v_name IS NULL OR (v_milk_price IS NOT NULL AND v_milk_price < 0)
     OR (v_terms IS NOT NULL AND (v_terms <> trunc(v_terms) OR v_terms NOT BETWEEN 0 AND 365)) THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('prod_supplier_save:' || v_company_id::text, 0));

  IF p_id IS NOT NULL THEN
    SELECT name, milk_price_per_kg INTO v_old_name, v_old_price
    FROM public.prod_suppliers
    WHERE id = p_id AND company_id = v_company_id
    FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'not_found';
    END IF;
  END IF;

  IF public.prod_approvals_on(v_company_id) AND COALESCE(v_role, '') NOT IN ('owner', 'admin') AND (
       (p_id IS NULL AND v_milk_price IS NOT NULL)
    OR (p_id IS NOT NULL AND v_has_milk_price AND v_milk_price IS DISTINCT FROM v_old_price)
  ) THEN
    RAISE EXCEPTION 'forbidden' USING DETAIL = 'supplier_price_change';
  END IF;

  IF (p_id IS NULL OR lower(btrim(v_old_name)) <> lower(v_name)) AND EXISTS (
    SELECT 1 FROM public.prod_suppliers
    WHERE company_id = v_company_id AND lower(btrim(name)) = lower(v_name)
      AND (p_id IS NULL OR id <> p_id)
  ) THEN
    RAISE EXCEPTION 'duplicate' USING DETAIL = 'name';
  END IF;

  BEGIN
    IF p_id IS NULL THEN
      INSERT INTO public.prod_suppliers (company_id, name, phone, address, note, is_active, milk_price_per_kg,
                                         payment_terms_days)
      VALUES (v_company_id, v_name, v_phone, v_address, v_note, COALESCE(v_active, true), v_milk_price,
              v_terms::integer)
      RETURNING id INTO v_id;
    ELSE
      UPDATE public.prod_suppliers
      SET name = v_name,
          phone = v_phone,
          address = v_address,
          note = v_note,
          is_active = COALESCE(v_active, is_active),
          milk_price_per_kg = CASE WHEN v_has_milk_price THEN v_milk_price ELSE milk_price_per_kg END,
          payment_terms_days = CASE WHEN v_has_terms THEN v_terms::integer ELSE payment_terms_days END,
          updated_at = now()
      WHERE id = p_id AND company_id = v_company_id
      RETURNING id INTO v_id;
    END IF;
  EXCEPTION
    WHEN unique_violation THEN
      RAISE EXCEPTION 'duplicate' USING DETAIL = 'name';
  END;

  RETURN v_id;
END;
$$;

COMMIT;
