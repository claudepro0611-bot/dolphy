-- Edit a retail supplier payment (Yetkazuvchilarga to'lovlar): supplier,
-- amount, method, date, note. Same rules as create_supplier_payment; both the
-- old and the new date must be open (period lock / back-date window).
-- The kassa and supplier balances read supplier_payments directly, so the
-- edited row is picked up everywhere without extra bookkeeping.

CREATE OR REPLACE FUNCTION public.update_supplier_payment(
  p_id uuid, p_supplier_id uuid, p_amount numeric, p_payment_method text, p_date date, p_note text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid;
  v_p public.supplier_payments%ROWTYPE;
BEGIN
  IF NOT public.has_permission('yetkazuvchilar') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;

  SELECT * INTO v_p FROM public.supplier_payments
  WHERE id = p_id AND company_id = v_company_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Payment not found';
  END IF;
  IF v_p.branch_id IS NOT NULL THEN
    PERFORM public.assert_branch_access(v_p.branch_id);
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.suppliers WHERE id = p_supplier_id AND company_id = v_company_id) THEN
    RAISE EXCEPTION 'Supplier not found';
  END IF;
  IF p_amount IS NULL OR p_amount = 'NaN'::numeric OR p_amount <= 0 OR p_amount > 99999999999 THEN
    RAISE EXCEPTION 'Invalid amount';
  END IF;
  IF COALESCE(p_payment_method, 'cash') NOT IN ('cash', 'card', 'transfer') THEN
    RAISE EXCEPTION 'Invalid payment method';
  END IF;
  IF p_date IS NULL THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'date';
  END IF;

  PERFORM public.retail_check_doc_date(v_p.date::date, 'document');
  PERFORM public.retail_check_doc_date(p_date, 'document');

  UPDATE public.supplier_payments
  SET supplier_id = p_supplier_id,
      amount = round(p_amount, 2),
      payment_method = COALESCE(p_payment_method, 'cash'),
      date = p_date,
      note = NULLIF(trim(COALESCE(p_note, '')), '')
  WHERE id = p_id AND company_id = v_company_id;
END;
$$;
REVOKE ALL ON FUNCTION public.update_supplier_payment(uuid, uuid, numeric, text, date, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_supplier_payment(uuid, uuid, numeric, text, date, text) TO authenticated;

NOTIFY pgrst, 'reload schema';
