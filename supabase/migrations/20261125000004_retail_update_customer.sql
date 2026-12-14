-- Retail customer edit form (Tamweel model): name, phone, email, address,
-- status and the price list in one call. Same permission / validation as
-- create_customer; branch-scoped.

CREATE OR REPLACE FUNCTION public.update_customer(
  p_id uuid, p_full_name text, p_phone text, p_email text, p_address text, p_status text, p_price_list_id uuid
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid := public.get_company_id();
  v_branch uuid;
  v_status text := COALESCE(NULLIF(btrim(COALESCE(p_status, '')), ''), 'New');
BEGIN
  IF NOT public.has_permission('customers') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;
  IF NULLIF(btrim(COALESCE(p_full_name, '')), '') IS NULL THEN
    RAISE EXCEPTION 'full_name is required';
  END IF;
  IF NULLIF(btrim(COALESCE(p_phone, '')), '') IS NULL THEN
    RAISE EXCEPTION 'phone is required';
  END IF;
  IF v_status NOT IN ('VIP', 'Regular', 'New') THEN
    RAISE EXCEPTION 'Invalid status: %', v_status;
  END IF;
  IF p_price_list_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.price_lists WHERE id = p_price_list_id AND company_id = v_company_id
  ) THEN
    RAISE EXCEPTION 'Price list not found';
  END IF;

  SELECT c.branch_id INTO v_branch FROM public.customers c
  WHERE c.id = p_id AND c.company_id = v_company_id
  FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'customer_not_found';
  END IF;
  PERFORM public.assert_branch_access(v_branch);

  UPDATE public.customers
  SET full_name = btrim(p_full_name),
      phone = btrim(p_phone),
      email = NULLIF(btrim(COALESCE(p_email, '')), ''),
      address = NULLIF(btrim(COALESCE(p_address, '')), ''),
      status = v_status,
      price_list_id = p_price_list_id
  WHERE id = p_id AND company_id = v_company_id;
END;
$$;
REVOKE ALL ON FUNCTION public.update_customer(uuid, text, text, text, text, text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_customer(uuid, text, text, text, text, text, uuid) TO authenticated;
