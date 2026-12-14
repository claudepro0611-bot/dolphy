-- Retail: manual customer payment entry ("Mijoz to'lovi" / debt repayment).
--
-- WHAT
--   1) nasiya_transactions: 8 new columns (all existing rows stay valid)
--        payment_method text NULL  CHECK ('cash','card','transfer')
--        status         text NOT NULL DEFAULT 'posted' CHECK ('posted','cancelled')
--        cancelled_at   timestamptz NULL
--        cancelled_by   uuid NULL -> auth.users ON DELETE SET NULL
--        cancel_note    text NULL
--        entered_at     timestamptz NULL (real entry time; created_at = pay moment)
--        created_by     uuid NULL -> auth.users ON DELETE SET NULL
--      + CHECK nasiya_transactions_status_coherent:
--          posted    -> cancelled_at IS NULL
--          cancelled -> cancelled_at IS NOT NULL AND type = 'repaid'
--   2) get_customer_nasiya_balance: same signature / errors, now sums
--      status = 'posted' rows only.
--   3) RPC public.record_customer_payment(p_data jsonb) RETURNS jsonb.
--   4) RPC public.cancel_customer_payment(p_id uuid, p_note text) RETURNS void.
--   5) repay_nasiya(uuid, numeric, text): same signature, same gate and error
--      strings; now a thin wrapper over record_customer_payment (method NULL).
--   6) VIEW public.retail_customer_payments_v (security_invoker) for a list page.
--
-- WHY
--   A debt repayment could only be recorded by repay_nasiya: no payment
--   method, no backdating, no author, and a mistaken entry could not be
--   undone (no DELETE / UPDATE for authenticated, by design). Payments are
--   now cancellable by status (append-friendly: the row stays, it just stops
--   counting), carry method / author / entry time, and may be backdated.
--
-- BALANCE MODEL (debt = SUM(given) - SUM(repaid), computed, never stored)
--   The balance is not stored anywhere; it is summed on demand. In SQL the
--   only place is get_customer_nasiya_balance (also used by repay_nasiya /
--   the new RPCs); it now ignores cancelled rows. create_manual_sale /
--   give_nasiya only INSERT 'given' rows and are not affected. No view sums
--   nasiya. CLIENT-SIDE SUMS (customers/page.tsx, reports/moliya/page.tsx,
--   tolovlar/page.tsx, customers/[id]/qarzdorlik-tarixi/page.tsx) read
--   nasiya_transactions directly and must add status = 'posted' before the
--   first payment is cancelled (no row is cancelled until
--   cancel_customer_payment is called, so applying this file alone is safe).
--
--   Advances: when p_data.allow_advance = true and the caller is owner/admin,
--   a payment may exceed the current debt. The excess is represented by a
--   NEGATIVE balance (= customer prepaid / shop owes goods). It needs no new
--   column: the next 'given' row (sale on credit) nets against it. While the
--   balance is <= 0 every non-advance payment is refused (same error).
--
-- LOCKS
--   * ALTER TABLE nasiya_transactions ADD COLUMN (x7) + 3 constraints:
--     ACCESS EXCLUSIVE on nasiya_transactions until COMMIT. Columns with a
--     constant / no default are metadata-only (no rewrite); each CHECK and
--     FK validates with one scan (all new values NULL / 'posted' -> fast).
--     The two FKs take SHARE ROW EXCLUSIVE on auth.users for that window
--     (blocks sign-up / user updates for milliseconds, same as expenses).
--   * CREATE OR REPLACE FUNCTION / CREATE OR REPLACE VIEW: catalog locks only.
--   * Runtime: record_customer_payment locks the customer row FOR NO KEY
--     UPDATE (same lock as sell_cart / create_manual_sale; conflicts with
--     give_nasiya's FOR SHARE and move_customer_branch's FOR UPDATE, so
--     concurrent sale / debt / payment / move on one customer serialize and
--     the balance check is race-free). cancel_customer_payment: customer row
--     FOR NO KEY UPDATE first, then the payment row FOR UPDATE (same order).
--
-- DESTRUCTIVE NOTES
--   None. No DROP of a table, column, view, function or data. All functions
--   are CREATE OR REPLACE with unchanged signatures; the view is new.
--   Behaviour changes of repay_nasiya (same signature) are listed at (5).
--
-- Runs as one transaction (BEGIN/COMMIT).

BEGIN;

-- ─── 1) nasiya_transactions: new columns + constraints ─────────────────────

ALTER TABLE public.nasiya_transactions
  ADD COLUMN IF NOT EXISTS payment_method text,
  ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'posted',
  ADD COLUMN IF NOT EXISTS cancelled_at timestamptz,
  ADD COLUMN IF NOT EXISTS cancelled_by uuid,
  ADD COLUMN IF NOT EXISTS cancel_note text,
  ADD COLUMN IF NOT EXISTS entered_at timestamptz,
  ADD COLUMN IF NOT EXISTS created_by uuid;

DO $constraints$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                 WHERE conname = 'nasiya_transactions_payment_method_check'
                   AND conrelid = 'public.nasiya_transactions'::regclass) THEN
    ALTER TABLE public.nasiya_transactions
      ADD CONSTRAINT nasiya_transactions_payment_method_check
      CHECK (payment_method IN ('cash', 'card', 'transfer'));
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                 WHERE conname = 'nasiya_transactions_status_check'
                   AND conrelid = 'public.nasiya_transactions'::regclass) THEN
    ALTER TABLE public.nasiya_transactions
      ADD CONSTRAINT nasiya_transactions_status_check
      CHECK (status IN ('posted', 'cancelled'));
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                 WHERE conname = 'nasiya_transactions_status_coherent'
                   AND conrelid = 'public.nasiya_transactions'::regclass) THEN
    ALTER TABLE public.nasiya_transactions
      ADD CONSTRAINT nasiya_transactions_status_coherent
      CHECK ((status = 'posted' AND cancelled_at IS NULL)
          OR (status = 'cancelled' AND cancelled_at IS NOT NULL AND type = 'repaid'));
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                 WHERE conname = 'nasiya_transactions_created_by_fkey'
                   AND conrelid = 'public.nasiya_transactions'::regclass) THEN
    ALTER TABLE public.nasiya_transactions
      ADD CONSTRAINT nasiya_transactions_created_by_fkey
      FOREIGN KEY (created_by) REFERENCES auth.users(id) ON DELETE SET NULL;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                 WHERE conname = 'nasiya_transactions_cancelled_by_fkey'
                   AND conrelid = 'public.nasiya_transactions'::regclass) THEN
    ALTER TABLE public.nasiya_transactions
      ADD CONSTRAINT nasiya_transactions_cancelled_by_fkey
      FOREIGN KEY (cancelled_by) REFERENCES auth.users(id) ON DELETE SET NULL;
  END IF;
END
$constraints$;

-- Payments list (type = 'repaid') by company / branch / pay moment.
CREATE INDEX IF NOT EXISTS nasiya_transactions_repaid_created_idx
  ON public.nasiya_transactions (company_id, branch_id, created_at DESC)
  WHERE type = 'repaid';

COMMENT ON COLUMN public.nasiya_transactions.payment_method IS
  'repaid rows: cash | card | transfer. NULL = unspecified (legacy rows, repay_nasiya, given rows).';
COMMENT ON COLUMN public.nasiya_transactions.status IS
  'posted = counts in the balance; cancelled = kept for audit, excluded from every balance. Only repaid rows can be cancelled.';
COMMENT ON COLUMN public.nasiya_transactions.entered_at IS
  'When the row was actually entered. created_at holds the (possibly backdated) payment / debt moment. NULL on legacy rows.';
COMMENT ON COLUMN public.nasiya_transactions.created_by IS
  'auth user who entered the row (record_customer_payment). NULL on legacy rows.';

-- Unchanged posture, re-asserted: no direct writes for clients.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.nasiya_transactions FROM authenticated, anon;

-- ─── 2) get_customer_nasiya_balance: posted rows only ──────────────────────
-- Body from 20261109000006; only "AND status = 'posted'" added.

CREATE OR REPLACE FUNCTION public.get_customer_nasiya_balance(p_customer_id uuid)
RETURNS numeric
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
STABLE
AS $$
DECLARE
  v_company_id uuid;
  v_branch_id uuid;
  v_balance numeric;
BEGIN
  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;

  SELECT branch_id INTO v_branch_id
  FROM public.customers
  WHERE id = p_customer_id AND company_id = v_company_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Invalid customer_id for this company';
  END IF;

  PERFORM public.assert_branch_access(v_branch_id);

  SELECT COALESCE(SUM(CASE WHEN type = 'given' THEN amount WHEN type = 'repaid' THEN -amount END), 0)
  INTO v_balance
  FROM public.nasiya_transactions
  WHERE customer_id = p_customer_id AND company_id = v_company_id
    AND status = 'posted';

  RETURN v_balance;
END;
$$;

GRANT EXECUTE ON FUNCTION public.get_customer_nasiya_balance(uuid) TO authenticated;

-- ─── 3) record_customer_payment ────────────────────────────────────────────
-- p_data: { customer_id (required), amount (> 0), method ('cash'|'card'|
--   'transfer'; key absent -> 'cash'; JSON null -> unspecified/NULL),
--   pay_date ('YYYY-MM-DD' or ISO timestamptz; default now), note (<= 1000),
--   branch_id (optional; must be the customer's branch), allow_advance
--   (boolean, owner/admin only) }
-- Returns { id, number, amount, balance_before, balance_after, method,
--   pay_date, created_at, customer_id, branch_id }.
-- Errors: message = code, DETAIL = field. Over-payment keeps repay_nasiya's
--   exact text 'Repayment amount X exceeds outstanding nasiya balance Y'.
-- Access: active user of a non-production company; owner/admin, or
--   has_permission('nasiya'). Backdate: owner/admin 31 business days, others
--   1; never more than 1 business day ahead (Asia/Tashkent).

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

  -- ── Write ────────────────────────────────────────────────────────────
  INSERT INTO public.nasiya_transactions (
    company_id, branch_id, customer_id, type, amount, note,
    payment_method, status, entered_at, created_by, created_at
  ) VALUES (
    v_company_id, v_branch_id, v_customer_id, 'repaid', v_amount, v_note,
    v_method, 'posted', now(), v_uid, v_pay_at
  )
  RETURNING id, created_at INTO v_id, v_created_at;

  RETURN jsonb_build_object(
    'id', v_id,
    'number', upper(left(v_id::text, 8)),
    'amount', v_amount,
    'balance_before', v_balance,
    'balance_after', v_balance - v_amount,
    'method', v_method,
    'pay_date', to_char(v_pay_day, 'YYYY-MM-DD'),
    'created_at', v_created_at,
    'customer_id', v_customer_id,
    'branch_id', v_branch_id
  );
END;
$$;

COMMENT ON FUNCTION public.record_customer_payment(jsonb) IS
  'Retail customer debt repayment (nasiya repaid row) with method, backdating, author; '
  'over-payment refused unless allow_advance by owner/admin (negative balance = advance).';

REVOKE ALL ON FUNCTION public.record_customer_payment(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_customer_payment(jsonb) TO authenticated;

-- ─── 4) cancel_customer_payment ────────────────────────────────────────────
-- Owner/admin only (active, non-production company). Only posted 'repaid'
-- rows. Sets status = 'cancelled' (+ cancelled_at / cancelled_by /
-- cancel_note); never deletes. Errors: forbidden, invalid_input (DETAIL
-- p_id / note), payment_not_found, not_a_payment, already_cancelled,
-- branch_forbidden, invariant_violation.
-- Invariants: cancelling a repayment can only RAISE the debt by exactly its
-- amount, so no lower bound can break (an advance just becomes smaller).
-- The function re-reads the balance before and after under the customer
-- lock and aborts unless after = before + amount; the table CHECK
-- nasiya_transactions_status_coherent guarantees only repaid rows can ever
-- be cancelled.

CREATE OR REPLACE FUNCTION public.cancel_customer_payment(p_id uuid, p_note text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid;
  v_uid uuid := auth.uid();
  v_role text;
  v_status text;
  v_business_type text;
  v_note text;
  v_customer_id uuid;
  v_row public.nasiya_transactions%ROWTYPE;
  v_before numeric;
  v_after numeric;
BEGIN
  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;

  SELECT u.role, u.status, COALESCE(c.business_type, 'retail')
    INTO v_role, v_status, v_business_type
  FROM public.users u
  JOIN public.companies c ON c.id = u.company_id
  WHERE u.id = v_uid AND u.company_id = v_company_id;

  IF NOT FOUND OR v_status IS DISTINCT FROM 'active' OR v_business_type = 'production'
     OR v_role NOT IN ('owner', 'admin') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  IF p_id IS NULL THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'p_id';
  END IF;
  v_note := NULLIF(btrim(p_note), '');
  IF length(v_note) > 1000 THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'note';
  END IF;

  SELECT n.customer_id INTO v_customer_id
  FROM public.nasiya_transactions n
  WHERE n.id = p_id AND n.company_id = v_company_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'payment_not_found';
  END IF;

  -- Customer first (same order as record_customer_payment), then the row.
  PERFORM 1 FROM public.customers c
  WHERE c.id = v_customer_id AND c.company_id = v_company_id
  FOR NO KEY UPDATE;

  SELECT * INTO v_row
  FROM public.nasiya_transactions n
  WHERE n.id = p_id AND n.company_id = v_company_id
  FOR UPDATE;
  IF NOT FOUND OR v_row.customer_id IS DISTINCT FROM v_customer_id THEN
    RAISE EXCEPTION 'payment_not_found';
  END IF;

  PERFORM public.assert_branch_access(v_row.branch_id);

  IF v_row.type <> 'repaid' THEN
    RAISE EXCEPTION 'not_a_payment';
  END IF;
  IF v_row.status = 'cancelled' THEN
    RAISE EXCEPTION 'already_cancelled';
  END IF;

  SELECT COALESCE(SUM(CASE WHEN n.type = 'given' THEN n.amount WHEN n.type = 'repaid' THEN -n.amount END), 0)
    INTO v_before
  FROM public.nasiya_transactions n
  WHERE n.company_id = v_company_id AND n.customer_id = v_customer_id AND n.status = 'posted';

  UPDATE public.nasiya_transactions
  SET status = 'cancelled',
      cancelled_at = now(),
      cancelled_by = v_uid,
      cancel_note = v_note
  WHERE id = p_id AND company_id = v_company_id AND status = 'posted' AND type = 'repaid';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'already_cancelled';
  END IF;

  SELECT COALESCE(SUM(CASE WHEN n.type = 'given' THEN n.amount WHEN n.type = 'repaid' THEN -n.amount END), 0)
    INTO v_after
  FROM public.nasiya_transactions n
  WHERE n.company_id = v_company_id AND n.customer_id = v_customer_id AND n.status = 'posted';

  IF v_after <> v_before + v_row.amount THEN
    RAISE EXCEPTION 'invariant_violation' USING DETAIL = 'balance';
  END IF;
END;
$$;

COMMENT ON FUNCTION public.cancel_customer_payment(uuid, text) IS
  'Owner/admin: cancel a posted repaid nasiya row (status = cancelled, row kept). Debt rises by its amount.';

REVOKE ALL ON FUNCTION public.cancel_customer_payment(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cancel_customer_payment(uuid, text) TO authenticated;

-- ─── 5) repay_nasiya: thin wrapper (same signature, gate, error strings) ───
-- Legacy checks and messages are kept in front ('forbidden' via
-- has_permission('nasiya') exactly as before, 'customer_id is required',
-- 'Invalid customer_id for this company', 'branch_forbidden',
-- 'p_amount must be a positive number', and the over-payment text from
-- record_customer_payment). Row now also gets payment_method NULL,
-- entered_at, created_by. Differences vs the old body (documented):
--   * the customer is locked FOR NO KEY UPDATE (was FOR SHARE + advisory
--     lock 2) - strictly stronger;
--   * inactive users get 'forbidden';
--   * amount is rounded to 2 decimals before the balance check (the column
--     was numeric(14,2) anyway); an amount that rounds to 0, or a note over
--     1000 chars, now fails with 'invalid_input' (DETAIL amount / note);
--   * blank note is stored as NULL.

CREATE OR REPLACE FUNCTION public.repay_nasiya(
  p_customer_id uuid,
  p_amount numeric,
  p_note text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid;
  v_branch_id uuid;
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

  PERFORM public.record_customer_payment(jsonb_build_object(
    'customer_id', p_customer_id,
    'amount', round(p_amount, 2)::text,
    'method', NULL,
    'note', p_note
  ));
END;
$$;

GRANT EXECUTE ON FUNCTION public.repay_nasiya(uuid, numeric, text) TO authenticated;

-- ─── 6) retail_customer_payments_v ─────────────────────────────────────────
-- Read-only list of payments (repaid rows, posted and cancelled).
-- security_invoker: caller's RLS applies (nasiya_transactions / customers
-- branch-scoped; users "view colleagues"; branches company-scoped).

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
  n.cancel_note
FROM public.nasiya_transactions n
JOIN public.customers c ON c.id = n.customer_id AND c.company_id = n.company_id
LEFT JOIN public.branches b ON b.id = n.branch_id AND b.company_id = n.company_id
LEFT JOIN public.users cu ON cu.id = n.created_by
LEFT JOIN public.users xu ON xu.id = n.cancelled_by
WHERE n.type = 'repaid';

COMMENT ON VIEW public.retail_customer_payments_v IS
  'Customer payments (nasiya repaid rows) with customer / branch / author names. '
  'security_invoker: honours the caller''s RLS. paid_at = payment moment, entered_at = entry time.';

REVOKE ALL ON public.retail_customer_payments_v FROM anon, authenticated;
GRANT SELECT ON public.retail_customer_payments_v TO authenticated;
GRANT SELECT ON public.retail_customer_payments_v TO service_role;

COMMIT;

-- ─── Verification (run manually after applying) ────────────────────────────
-- SELECT status, payment_method, count(*) FROM public.nasiya_transactions GROUP BY 1, 2;  -- all 'posted', NULL
-- SELECT conname FROM pg_constraint WHERE conrelid = 'public.nasiya_transactions'::regclass;
-- SELECT has_function_privilege('anon', 'public.record_customer_payment(jsonb)', 'EXECUTE');  -- false
-- SELECT reloptions FROM pg_class WHERE oid = 'public.retail_customer_payments_v'::regclass;  -- {security_invoker=true}
