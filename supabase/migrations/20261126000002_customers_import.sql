-- Customers: Aktiv / Noaktiv flag (the UI already reads is_active) and an
-- Excel import (Mijoz | Holati | Telefon | Boshlang'ich qoldiq) in one
-- transaction: new customers, a positive opening balance as nasiya (the customer
-- owes us); duplicates (same phone or name) and negative balances are skipped
-- (an advance written as 'repaid' would show up as cash in the cash ledger).

ALTER TABLE public.customers ADD COLUMN IF NOT EXISTS is_active boolean NOT NULL DEFAULT true;

CREATE OR REPLACE FUNCTION public.import_customers(p_rows jsonb, p_branch_id uuid, p_price_list_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company uuid := public.get_company_id();
  v_uid uuid := auth.uid();
  v_role text;
  v_branch uuid;
  v_row jsonb;
  v_name text;
  v_phone text;
  v_digits text;
  v_active boolean;
  v_balance numeric;
  v_id uuid;
  v_created integer := 0;
  v_skipped jsonb := '[]'::jsonb;
  v_debt numeric := 0;
  v_idx integer := 0;
BEGIN
  IF NOT public.has_permission('customers') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  IF v_company IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;
  IF jsonb_typeof(p_rows) IS DISTINCT FROM 'array' OR jsonb_array_length(p_rows) = 0 THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'rows';
  END IF;
  IF jsonb_array_length(p_rows) > 5000 THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'too_many_rows';
  END IF;
  IF p_price_list_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.price_lists WHERE id = p_price_list_id AND company_id = v_company
  ) THEN
    RAISE EXCEPTION 'Price list not found';
  END IF;
  SELECT u.role INTO v_role FROM public.users u WHERE u.id = v_uid;
  v_branch := public.resolve_branch_id(p_branch_id);

  FOR v_row IN SELECT value FROM jsonb_array_elements(p_rows)
  LOOP
    v_idx := v_idx + 1;
    v_name := NULLIF(btrim(COALESCE(v_row->>'name', '')), '');
    v_phone := NULLIF(btrim(COALESCE(v_row->>'phone', '')), '');
    v_digits := regexp_replace(COALESCE(v_phone, ''), '\D', '', 'g');
    v_active := COALESCE((v_row->>'active')::boolean, true);
    v_balance := COALESCE(NULLIF(v_row->>'balance', '')::numeric, 0);

    IF v_name IS NULL THEN
      v_skipped := v_skipped || jsonb_build_object('row', v_idx, 'name', '', 'reason', 'no_name');
      CONTINUE;
    END IF;
    IF EXISTS (
      SELECT 1 FROM public.customers c
      WHERE c.company_id = v_company
        AND (lower(btrim(c.full_name)) = lower(v_name)
             OR (length(v_digits) >= 7 AND right(regexp_replace(COALESCE(c.phone, ''), '\D', '', 'g'), 9) = right(v_digits, 9)))
    ) THEN
      v_skipped := v_skipped || jsonb_build_object('row', v_idx, 'name', v_name, 'reason', 'duplicate');
      CONTINUE;
    END IF;
    IF v_balance < 0 THEN
      v_skipped := v_skipped || jsonb_build_object('row', v_idx, 'name', v_name, 'reason', 'negative_balance');
      CONTINUE;
    END IF;
    IF v_balance <> 0 AND COALESCE(v_role, '') NOT IN ('owner', 'admin') AND NOT public.has_permission('nasiya') THEN
      RAISE EXCEPTION 'debt_forbidden';
    END IF;

    INSERT INTO public.customers (company_id, branch_id, full_name, phone, status, is_active, price_list_id)
    VALUES (v_company, v_branch, v_name, COALESCE(v_phone, ''), 'New', v_active, p_price_list_id)
    RETURNING id INTO v_id;
    v_created := v_created + 1;

    IF v_balance > 0 THEN
      INSERT INTO public.nasiya_transactions (
        company_id, branch_id, customer_id, type, amount, note, status, entered_at, created_by
      ) VALUES (
        v_company, v_branch, v_id, 'given', round(v_balance, 2), 'Boshlang''ich qoldiq (import)', 'posted', now(), v_uid
      );
      v_debt := v_debt + v_balance;
    END IF;
  END LOOP;

  RETURN jsonb_build_object('created', v_created, 'skipped', v_skipped, 'opening_total', v_debt);
END;
$$;
REVOKE ALL ON FUNCTION public.import_customers(jsonb, uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.import_customers(jsonb, uuid, uuid) TO authenticated;
