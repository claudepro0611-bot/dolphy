-- Retail customer opening debt can be changed after creation (customer edit form).
--
-- The opening debt is a manual nasiya "given" row (no related sale) whose note
-- starts with the opening label: "Boshlang'ich ..." (create form / Excel import),
-- "Начальный долг" or "Opening debt". set_customer_opening_debt updates the
-- oldest such row, inserts one when there is none, or deletes it when the new
-- amount is 0. The customer balance is computed from nasiya_transactions, so
-- nothing else needs to change. Owner / admin only.

CREATE OR REPLACE FUNCTION public.customer_opening_debt_id(p_company uuid, p_customer uuid)
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT n.id
  FROM public.nasiya_transactions n
  WHERE n.company_id = p_company AND n.customer_id = p_customer
    AND n.type = 'given' AND n.related_transaction_id IS NULL AND n.status = 'posted'
    AND (n.note ILIKE 'Boshlang''ich%' OR n.note ILIKE 'Начальный долг%' OR n.note ILIKE 'Opening debt%')
  ORDER BY n.created_at, n.id
  LIMIT 1
$$;
REVOKE ALL ON FUNCTION public.customer_opening_debt_id(uuid, uuid) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.set_customer_opening_debt(p_customer_id uuid, p_amount numeric, p_note text DEFAULT NULL)
RETURNS numeric
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company uuid := public.get_company_id();
  v_role text;
  v_branch uuid;
  v_id uuid;
  v_amount numeric := round(COALESCE(p_amount, 0), 2);
BEGIN
  IF v_company IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;
  SELECT u.role INTO v_role FROM public.users u WHERE u.id = auth.uid();
  IF COALESCE(v_role, '') NOT IN ('owner', 'admin') OR NOT public.has_permission('nasiya') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  IF v_amount < 0 THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'amount';
  END IF;

  SELECT branch_id INTO v_branch
  FROM public.customers
  WHERE id = p_customer_id AND company_id = v_company
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not_found';
  END IF;
  PERFORM public.assert_branch_access(v_branch);

  v_id := public.customer_opening_debt_id(v_company, p_customer_id);

  IF v_id IS NULL THEN
    IF v_amount > 0 THEN
      INSERT INTO public.nasiya_transactions (company_id, branch_id, customer_id, type, amount, note, status, entered_at, created_by)
      VALUES (v_company, v_branch, p_customer_id, 'given', v_amount,
              COALESCE(NULLIF(btrim(p_note), ''), 'Boshlang''ich qarz'), 'posted', now(), auth.uid());
    END IF;
  ELSIF v_amount = 0 THEN
    DELETE FROM public.nasiya_transactions WHERE id = v_id AND company_id = v_company;
  ELSE
    UPDATE public.nasiya_transactions
    SET amount = v_amount,
        note = COALESCE(NULLIF(btrim(p_note), ''), note)
    WHERE id = v_id AND company_id = v_company;
  END IF;

  RETURN v_amount;
END;
$$;
REVOKE ALL ON FUNCTION public.set_customer_opening_debt(uuid, numeric, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_customer_opening_debt(uuid, numeric, text) TO authenticated;
