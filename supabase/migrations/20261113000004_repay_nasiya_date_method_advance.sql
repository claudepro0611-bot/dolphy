-- Retail customer payments: payment account label + extended repay_nasiya.
--
-- Why (owner request, Sales Doctor import): repay_nasiya must take the payment
-- date and the payment method/account, and accept payments above the debt
-- (balance goes negative = advance). Sales Doctor accounts: "Наличный Сум",
-- "Bank NewTeam", "Bank Alsafi" - two different banks, so the method alone
-- (cash/card/transfer) is not enough: a free-text payment_account keeps the
-- account name.
--
--   1) nasiya_transactions.payment_account text NULL (1..80 chars).
--   2) record_customer_payment(p_data) accepts optional "account" (stored,
--      returned). Same signature / errors otherwise (body = 20261113000002).
--   3) retail_customer_payments_v gains payment_account (appended column).
--   4) repay_nasiya(p_customer_id, p_amount, p_note, p_date, p_method,
--      p_account, p_allow_advance) RETURNS jsonb. DROP FUNCTION of the old
--      (uuid, numeric, text) RETURNS void - signature + return type change.
--      Old 3-argument calls keep working (defaults) with the old behaviour.
--      p_method: cash|card|transfer or a free label (nal/naqd/cash -> cash,
--      bank/perech/transfer -> transfer, kart/card -> card); a non-canonical
--      label is also stored as payment_account (unless p_account is given).
--      p_date = business date (owner/admin up to 31 days back, others 1).
--      p_allow_advance = true lets owner/admin accept more than the debt
--      (negative balance = advance); others get advance_forbidden.

BEGIN;

ALTER TABLE public.nasiya_transactions
  ADD COLUMN payment_account text NULL;
ALTER TABLE public.nasiya_transactions
  ADD CONSTRAINT nasiya_transactions_payment_account_check
  CHECK (payment_account IS NULL OR char_length(btrim(payment_account)) BETWEEN 1 AND 80);

CREATE OR REPLACE FUNCTION public.record_customer_payment(p_data jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  c_uuid_re constant text := '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
  c_money_re constant text := '^[0-9]{1,12}(\.[0-9]{1,6})?$';
  c_max_money constant numeric := 999999999999;   -- numeric(14,2) headroom
  v_company_id uuid;
  v_uid uuid := auth.uid();
  v_role text;
  v_account text;
  v_status text;
  v_business_type text;
  v_is_admin boolean;
  v_txt text;
  v_customer_id uuid;
  v_req_branch uuid;
  v_branch_id uuid;
  v_amount numeric;
  v_method text;
  v_note text;
  v_advance boolean := false;
  v_today date;
  v_pay_at timestamptz;
  v_pay_day date;
  v_back_days integer;
  v_balance numeric;
  v_id uuid;
  v_created_at timestamptz;
BEGIN
  -- ── Caller, company, permission ──────────────────────────────────────
  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;

  SELECT u.role, u.status, COALESCE(c.business_type, 'retail')
    INTO v_role, v_status, v_business_type
  FROM public.users u
  JOIN public.companies c ON c.id = u.company_id
  WHERE u.id = v_uid AND u.company_id = v_company_id;

  IF NOT FOUND OR v_status IS DISTINCT FROM 'active' OR v_business_type = 'production' THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  v_is_admin := v_role IN ('owner', 'admin');
  IF NOT v_is_admin AND NOT public.has_permission('nasiya') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  IF p_data IS NULL OR jsonb_typeof(p_data) <> 'object' THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'p_data';
  END IF;

  -- ── Fields ───────────────────────────────────────────────────────────
  v_txt := NULLIF(btrim(p_data->>'customer_id'), '');
  IF v_txt IS NULL OR v_txt !~ c_uuid_re THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'customer_id';
  END IF;
  v_customer_id := v_txt::uuid;

  v_txt := NULLIF(btrim(p_data->>'branch_id'), '');
  IF v_txt IS NOT NULL AND v_txt !~ c_uuid_re THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'branch_id';
  END IF;
  v_req_branch := v_txt::uuid;

  v_txt := NULLIF(btrim(p_data->>'amount'), '');
  IF v_txt IS NULL OR v_txt !~ c_money_re OR v_txt::numeric > c_max_money
     OR round(v_txt::numeric, 2) <= 0 THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'amount';
  END IF;
  v_amount := round(v_txt::numeric, 2);

  IF NOT (p_data ? 'method') THEN
    v_method := 'cash';
  ELSIF jsonb_typeof(p_data->'method') = 'null' THEN
    v_method := NULL;                       -- unspecified (repay_nasiya)
  ELSE
    v_method := p_data->>'method';
    IF jsonb_typeof(p_data->'method') <> 'string' OR v_method NOT IN ('cash', 'card', 'transfer') THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'method';
    END IF;
  END IF;

  v_note := NULLIF(btrim(p_data->>'note'), '');
  IF length(v_note) > 1000 THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'note';
  END IF;

  IF p_data ? 'allow_advance' AND jsonb_typeof(p_data->'allow_advance') <> 'null' THEN
    IF jsonb_typeof(p_data->'allow_advance') <> 'boolean' THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'allow_advance';
    END IF;
    v_advance := (p_data->>'allow_advance')::boolean;
  END IF;
  IF v_advance AND NOT v_is_admin THEN
    RAISE EXCEPTION 'advance_forbidden';
  END IF;

  -- ── Pay date (business day = Asia/Tashkent, as create_manual_sale) ───
  v_today := (now() AT TIME ZONE 'Asia/Tashkent')::date;
  v_txt := NULLIF(btrim(p_data->>'pay_date'), '');
  IF v_txt IS NULL THEN
    v_pay_at := now();
  ELSE
    BEGIN
      IF v_txt ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN
        v_pay_day := v_txt::date;
        v_pay_at := CASE WHEN v_pay_day = v_today THEN now()
                         ELSE (v_pay_day + time '12:00') AT TIME ZONE 'Asia/Tashkent' END;
      ELSE
        v_pay_at := v_txt::timestamptz;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'pay_date';
    END;
    IF v_pay_at IS NULL OR NOT isfinite(v_pay_at) THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'pay_date';
    END IF;
  END IF;
  v_pay_day := (v_pay_at AT TIME ZONE 'Asia/Tashkent')::date;

  v_back_days := CASE WHEN v_is_admin THEN 31 ELSE 1 END;
  IF v_pay_day < v_today - v_back_days THEN
    RAISE EXCEPTION 'pay_date_out_of_range' USING DETAIL = 'too_old';
  END IF;
  IF v_pay_day > v_today + 1 THEN
    RAISE EXCEPTION 'pay_date_out_of_range' USING DETAIL = 'future';
  END IF;

  -- ── Customer: lock (same lock as sell_cart / create_manual_sale) ─────
  SELECT c.branch_id INTO v_branch_id
  FROM public.customers c
  WHERE c.id = v_customer_id AND c.company_id = v_company_id
  FOR NO KEY UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'customer_not_found';
  END IF;

  -- Branch: like repay_nasiya (caller must see the customer's branch).
  IF v_req_branch IS NOT NULL THEN
    PERFORM public.assert_branch_access(v_req_branch);
  END IF;
  PERFORM public.assert_branch_access(v_branch_id);
  IF v_req_branch IS NOT NULL AND v_req_branch <> v_branch_id THEN
    RAISE EXCEPTION 'customer_wrong_branch';
  END IF;

  -- ── Balance under the row lock (posted rows only) ────────────────────
  SELECT COALESCE(SUM(CASE WHEN n.type = 'given' THEN n.amount WHEN n.type = 'repaid' THEN -n.amount END), 0)
    INTO v_balance
  FROM public.nasiya_transactions n
  WHERE n.company_id = v_company_id AND n.customer_id = v_customer_id
    AND n.status = 'posted';

  IF v_amount > v_balance AND NOT v_advance THEN
    RAISE EXCEPTION 'Repayment amount % exceeds outstanding nasiya balance %', v_amount, v_balance;
  END IF;

  -- Payment account label (cash desk / bank name), migration 20261113000004.
  IF p_data ? 'account' AND jsonb_typeof(p_data->'account') NOT IN ('null', 'string') THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'account';
  END IF;
  v_account := NULLIF(btrim(COALESCE(p_data->>'account', '')), '');
  IF v_account IS NOT NULL AND char_length(v_account) > 80 THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'account';
  END IF;

  -- ── Write ────────────────────────────────────────────────────────────
  INSERT INTO public.nasiya_transactions (
    company_id, branch_id, customer_id, type, amount, note,
    payment_method, payment_account, status, entered_at, created_by, created_at
  ) VALUES (
    v_company_id, v_branch_id, v_customer_id, 'repaid', v_amount, v_note,
    v_method, v_account, 'posted', now(), v_uid, v_pay_at
  )
  RETURNING id, created_at INTO v_id, v_created_at;

  RETURN jsonb_build_object(
    'id', v_id,
    'number', upper(left(v_id::text, 8)),
    'amount', v_amount,
    'balance_before', v_balance,
    'balance_after', v_balance - v_amount,
    'method', v_method,
    'account', v_account,
    'pay_date', to_char(v_pay_day, 'YYYY-MM-DD'),
    'created_at', v_created_at,
    'customer_id', v_customer_id,
    'branch_id', v_branch_id
  );
END;
$$;

REVOKE ALL ON FUNCTION public.record_customer_payment(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_customer_payment(jsonb) TO authenticated;

CREATE OR REPLACE VIEW public.retail_customer_payments_v
WITH (security_invoker = true) AS
SELECT
  n.id,
  upper(left(n.id::text, 8)) AS number,
  n.company_id,
  n.branch_id,
  b.name AS branch_name,
  n.customer_id,
  c.full_name AS customer_name,
  c.phone AS customer_phone,
  n.amount,
  n.payment_method,
  n.status,
  n.note,
  n.created_at AS paid_at,
  (n.created_at AT TIME ZONE 'Asia/Tashkent')::date AS pay_date,
  n.entered_at,
  n.created_by,
  cu.full_name AS created_by_name,
  n.cancelled_at,
  n.cancelled_by,
  xu.full_name AS cancelled_by_name,
  n.cancel_note,
  n.payment_account
FROM public.nasiya_transactions n
JOIN public.customers c ON c.id = n.customer_id AND c.company_id = n.company_id
LEFT JOIN public.branches b ON b.id = n.branch_id AND b.company_id = n.company_id
LEFT JOIN public.users cu ON cu.id = n.created_by
LEFT JOIN public.users xu ON xu.id = n.cancelled_by
WHERE n.type = 'repaid';

GRANT SELECT ON public.retail_customer_payments_v TO authenticated, service_role;

DROP FUNCTION public.repay_nasiya(uuid, numeric, text);

CREATE FUNCTION public.repay_nasiya(
  p_customer_id uuid,
  p_amount numeric,
  p_note text DEFAULT NULL,
  p_date date DEFAULT NULL,
  p_method text DEFAULT NULL,
  p_account text DEFAULT NULL,
  p_allow_advance boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid;
  v_branch_id uuid;
  v_label text := NULLIF(btrim(COALESCE(p_method, '')), '');
  v_low text;
  v_method text := NULL;
  v_account text := NULLIF(btrim(COALESCE(p_account, '')), '');
  v_data jsonb;
BEGIN
  IF NOT public.has_permission('nasiya') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;

  IF p_customer_id IS NULL THEN
    RAISE EXCEPTION 'customer_id is required';
  END IF;

  SELECT branch_id INTO v_branch_id
  FROM public.customers
  WHERE id = p_customer_id AND company_id = v_company_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Invalid customer_id for this company';
  END IF;

  PERFORM public.assert_branch_access(v_branch_id);

  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'p_amount must be a positive number';
  END IF;

  IF v_label IS NOT NULL THEN
    v_low := lower(v_label);
    IF v_low IN ('cash', 'card', 'transfer') THEN
      v_method := v_low;
    ELSE
      IF v_low ~ '(нал|naqd|naqt|cash|kassa|касс)' THEN
        v_method := 'cash';
      ELSIF v_low ~ '(bank|банк|perech|перечисл|transfer|o.?tkazma)' THEN
        v_method := 'transfer';
      ELSIF v_low ~ '(kart|карт|card|plastik|пластик|terminal|терминал)' THEN
        v_method := 'card';
      ELSE
        RAISE EXCEPTION 'invalid_input' USING DETAIL = 'method';
      END IF;
      v_account := COALESCE(v_account, v_label);
    END IF;
  END IF;

  v_data := jsonb_build_object(
    'customer_id', p_customer_id,
    'amount', round(p_amount, 2)::text,
    'method', v_method,
    'note', p_note
  );
  IF v_account IS NOT NULL THEN
    v_data := v_data || jsonb_build_object('account', v_account);
  END IF;
  IF p_date IS NOT NULL THEN
    v_data := v_data || jsonb_build_object('pay_date', to_char(p_date, 'YYYY-MM-DD'));
  END IF;
  IF p_allow_advance THEN
    v_data := v_data || jsonb_build_object('allow_advance', true);
  END IF;

  RETURN public.record_customer_payment(v_data);
END;
$$;

COMMENT ON FUNCTION public.repay_nasiya(uuid, numeric, text, date, text, text, boolean) IS
  'Retail debt repayment; extended 20261113000004 with date, method/account label and advance (owner/admin).';
REVOKE ALL ON FUNCTION public.repay_nasiya(uuid, numeric, text, date, text, text, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.repay_nasiya(uuid, numeric, text, date, text, text, boolean) TO authenticated;

COMMIT;
