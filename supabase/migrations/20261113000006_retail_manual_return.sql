-- Retail: MANUAL customer returns (not linked to a sale / receipt).
--
-- WHAT
--   1) public.returns
--        transaction_id         DROP NOT NULL (NULL = manual return)
--        + source         text NOT NULL DEFAULT 'pos'  CHECK ('pos','manual')
--        + customer_id    uuid NULL -> customers ON DELETE SET NULL
--        + note           text NULL (<= 1000)
--        + refund_method  text NULL  CHECK ('cash','card','transfer','credit')
--                         (manual returns only; POS returns keep NULL = the
--                         sale's own payment method, as before)
--        + entered_at     timestamptz NULL (real entry time; created_at = the
--                         possibly backdated return moment, as manual sales)
--        + CHECK returns_source_link: pos <-> transaction_id NOT NULL,
--                manual <-> transaction_id NULL
--   2) public.return_items
--        transaction_item_id    DROP NOT NULL (NULL = manual return line)
--        + CHECK return_items_line_ref: transaction_item_id or
--                product_size_id must be set
--   3) public.nasiya_transactions
--        + return_id uuid NULL -> returns ON DELETE SET NULL, unique when set.
--          Marks the customer-credit row of a manual return.
--   4) retail_customer_payments_v: excludes return-credit rows (they are not
--      money received). Same columns.
--   5) cancel_customer_payment: refuses return-credit rows ('not_a_payment',
--      DETAIL 'return_credit'). Otherwise the body of 20261113000002.
--   6) Grants on returns / return_items tightened (see GRANTS).
--   7) RPC public.create_manual_return(p_data jsonb) RETURNS jsonb.
--
-- CUSTOMER CREDIT (owner decision: the returned amount reduces the debt and
-- may go negative = advance)
--   One nasiya_transactions row type = 'repaid', amount = return total,
--   payment_method NULL, note 'Qaytarish' (+ ': ' reason), return_id = the
--   return, created_at = return moment, created_by / entered_at set. Being a
--   plain posted 'repaid' row, every existing balance computation already
--   counts it: get_customer_nasiya_balance, record_customer_payment's
--   over-payment check, and the client-side sums that read
--   nasiya_transactions directly (customers page, debt history, moliya,
--   tolovlar legacy path). It is kept out of retail_customer_payments_v and
--   cannot be cancelled as a payment (the goods are back in stock; undoing
--   it would need a return cancellation, which does not exist yet).
--   A total of 0 (all lines priced 0) writes no nasiya row (amount > 0 CHECK).
--
-- create_manual_return CONTRACT
--   p_data = {
--     customer_id uuid (optional; must belong to the branch),
--     branch_id uuid (optional; resolve_branch_id, as create_manual_sale),
--     date 'YYYY-MM-DD' (today -> now(), other day -> 12:00 Tashkent) or ISO
--          timestamptz; default now(). Owner/admin up to 31 business days
--          back, others 1; at most 1 day ahead,
--     reason text <= 500 (default 'Qo''lda qaytarish'), note text <= 1000,
--     refund_method 'cash'|'card'|'transfer' (optional, only without a
--          customer; default 'cash'); with a customer it is 'credit',
--     lines: [ 1..200 x { size_id uuid (product_sizes row of the branch),
--              quantity integer 1..1000000, price number >= 0 (2 dp) } ]
--   }
--   returns { id, number (first 8 hex of id, upper), total, return_date,
--             created_at, branch_id, customer_id, refund_method,
--             balance_before / balance_after (customer only, else null) }
--   Errors (message / DETAIL):
--     'No company for current user'; forbidden; credit_forbidden (customer
--     given, caller is not owner/admin and lacks 'nasiya');
--     invalid_input (DETAIL p_data / branch_id / customer_id / reason /
--     note / refund_method / date / lines / size_id / quantity / price);
--     return_date_out_of_range (DETAIL too_old / future);
--     branch_forbidden / no_default_branch (resolve_branch_id);
--     customer_not_found; customer_wrong_branch;
--     product_size_not_found (DETAIL size id); wrong_branch (DETAIL size id).
--   Permission: owner/admin, or has_permission('pos') (= return_items);
--     crediting a customer additionally needs 'nasiya' for non-admins (same
--     gate as recording a payment, which has the same balance effect).
--   Stock: product_sizes.stock += quantity per row (rows locked in id order),
--     a stock_in_entries row (entry_type 'return') per line.
--
-- LOCKS
--   * ALTER TABLE returns / return_items / nasiya_transactions: ACCESS
--     EXCLUSIVE until COMMIT. ADD COLUMN with constant / no default is
--     metadata-only; each CHECK / FK validates with one scan (small tables,
--     new values NULL / 'pos'). FKs take SHARE ROW EXCLUSIVE on customers /
--     returns for that window.
--   * Runtime: customer FOR NO KEY UPDATE first (as sell_cart /
--     create_manual_sale / record_customer_payment), then product_sizes FOR
--     UPDATE in id order (as create_manual_sale).
--
-- GRANTS
--   returns / return_items had Supabase default grants: anon ALL and
--   authenticated TRUNCATE / REFERENCES / TRIGGER (TRUNCATE ignores RLS).
--   Now: anon nothing, authenticated SELECT only (RLS unchanged). The app
--   only SELECTs these tables; writes go through SECURITY DEFINER RPCs.
--
-- DESTRUCTIVE NOTES
--   None. No DROP of a table, column, view, function or data. DROP NOT NULL
--   only widens; new columns are additive; existing rows get source = 'pos'
--   and NULL elsewhere. The grant REVOKEs remove privileges nobody uses.
--
-- CLIENT SAFETY
--   Safe to apply before any client deploy: no existing row changes and no
--   existing RPC signature changes. Pages that read returns assume a
--   transaction (qaytarishlar: transactions(...) / transaction_items(...)
--   embeds; moliya: counts only returns of completed sales; tolovlar: refund
--   method from transactions.payment_method) and will show manual returns
--   without customer / product names until they read the new columns. No
--   manual return exists until the UI calls create_manual_return.
--
-- Runs as one transaction (BEGIN/COMMIT).

BEGIN;

-- ─── 1) returns ────────────────────────────────────────────────────────────

ALTER TABLE public.returns ALTER COLUMN transaction_id DROP NOT NULL;

ALTER TABLE public.returns
  ADD COLUMN source text NOT NULL DEFAULT 'pos',
  ADD COLUMN customer_id uuid NULL,
  ADD COLUMN note text NULL,
  ADD COLUMN refund_method text NULL,
  ADD COLUMN entered_at timestamptz NULL;

ALTER TABLE public.returns
  ADD CONSTRAINT returns_source_check CHECK (source IN ('pos', 'manual')),
  ADD CONSTRAINT returns_source_link_check
    CHECK ((source = 'pos' AND transaction_id IS NOT NULL) OR (source = 'manual' AND transaction_id IS NULL)),
  ADD CONSTRAINT returns_refund_method_check
    CHECK (refund_method IS NULL OR refund_method IN ('cash', 'card', 'transfer', 'credit')),
  ADD CONSTRAINT returns_note_check CHECK (note IS NULL OR length(note) <= 1000),
  ADD CONSTRAINT returns_customer_id_fkey
    FOREIGN KEY (customer_id) REFERENCES public.customers(id) ON DELETE SET NULL;

CREATE INDEX returns_customer_idx ON public.returns (customer_id) WHERE customer_id IS NOT NULL;

COMMENT ON COLUMN public.returns.transaction_id IS
  'Returned sale (POS return_items). NULL = manual return (create_manual_return).';
COMMENT ON COLUMN public.returns.source IS
  'pos = return of a sale (return_items RPC, transaction_id set); manual = create_manual_return (no sale).';
COMMENT ON COLUMN public.returns.customer_id IS
  'Manual returns: customer credited (nasiya repaid row with return_id = this return). NULL on POS returns (see transactions.customer_id).';
COMMENT ON COLUMN public.returns.refund_method IS
  'Manual returns: cash | card | transfer (money paid back) or credit (customer nasiya balance reduced). NULL on POS returns.';
COMMENT ON COLUMN public.returns.entered_at IS
  'When the row was actually entered (manual returns). created_at holds the (possibly backdated) return moment.';

-- ─── 2) return_items ───────────────────────────────────────────────────────

ALTER TABLE public.return_items ALTER COLUMN transaction_item_id DROP NOT NULL;

ALTER TABLE public.return_items
  ADD CONSTRAINT return_items_line_ref_check
    CHECK (transaction_item_id IS NOT NULL OR product_size_id IS NOT NULL);

COMMENT ON COLUMN public.return_items.transaction_item_id IS
  'Returned sale line. NULL = manual return line (product_size_id is then required).';

-- ─── 3) nasiya_transactions.return_id ──────────────────────────────────────

ALTER TABLE public.nasiya_transactions
  ADD COLUMN return_id uuid NULL;
ALTER TABLE public.nasiya_transactions
  ADD CONSTRAINT nasiya_transactions_return_id_fkey
    FOREIGN KEY (return_id) REFERENCES public.returns(id) ON DELETE SET NULL;
CREATE UNIQUE INDEX nasiya_transactions_return_id_key
  ON public.nasiya_transactions (return_id) WHERE return_id IS NOT NULL;

COMMENT ON COLUMN public.nasiya_transactions.return_id IS
  'Set on the repaid row that credits a customer for a manual return (create_manual_return). '
  'Not a payment: excluded from retail_customer_payments_v, not cancellable by cancel_customer_payment.';

REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.nasiya_transactions FROM authenticated, anon;

-- ─── 4) retail_customer_payments_v: no return credits ──────────────────────
-- Body = live definition (20261113000004) + "AND n.return_id IS NULL".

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
WHERE n.type = 'repaid'
  AND n.return_id IS NULL;

REVOKE ALL ON public.retail_customer_payments_v FROM anon;
GRANT SELECT ON public.retail_customer_payments_v TO authenticated, service_role;

-- ─── 5) cancel_customer_payment: refuse return credits ─────────────────────
-- Body = live definition (20261113000002) + the return_id check.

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
  IF v_row.return_id IS NOT NULL THEN
    RAISE EXCEPTION 'not_a_payment' USING DETAIL = 'return_credit';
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
  WHERE id = p_id AND company_id = v_company_id AND status = 'posted' AND type = 'repaid'
    AND return_id IS NULL;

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

REVOKE ALL ON FUNCTION public.cancel_customer_payment(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cancel_customer_payment(uuid, text) TO authenticated;

-- ─── 6) Grants: returns / return_items read-only for clients ───────────────

REVOKE ALL ON public.returns FROM anon;
REVOKE ALL ON public.return_items FROM anon;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON public.returns FROM authenticated;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON public.return_items FROM authenticated;
GRANT SELECT ON public.returns TO authenticated;
GRANT SELECT ON public.return_items TO authenticated;

-- ─── 7) create_manual_return ───────────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.create_manual_return(p_data jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  c_uuid_re constant text := '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
  c_money_re constant text := '^[0-9]{1,12}(\.[0-9]{1,6})?$';
  c_max_money constant numeric := 99999999999;     -- per price
  c_max_total constant numeric := 999999999999;    -- numeric(14,2) headroom
  c_default_reason constant text := 'Qo''lda qaytarish';
  v_company_id uuid;
  v_uid uuid := auth.uid();
  v_role text;
  v_status text;
  v_business_type text;
  v_is_admin boolean;
  v_txt text;
  v_today date;
  v_ret_at timestamptz;
  v_ret_day date;
  v_back_days integer;
  v_branch_id uuid;
  v_customer_id uuid;
  v_customer_branch uuid;
  v_reason text;
  v_note text;
  v_refund_method text;
  v_item jsonb;
  v_n integer;
  v_ids uuid[] := '{}';
  v_qtys integer[] := '{}';
  v_prices numeric[] := '{}';
  v_r record;
  v_distinct integer := 0;
  v_updated integer;
  v_total numeric := 0;
  v_balance numeric;
  v_return_id uuid;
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
  IF NOT v_is_admin AND NOT public.has_permission('pos') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  IF p_data IS NULL OR jsonb_typeof(p_data) <> 'object' THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'p_data';
  END IF;

  -- ── Header fields ────────────────────────────────────────────────────
  v_txt := NULLIF(btrim(p_data->>'branch_id'), '');
  IF v_txt IS NOT NULL AND v_txt !~ c_uuid_re THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'branch_id';
  END IF;
  v_branch_id := v_txt::uuid;

  v_txt := NULLIF(btrim(p_data->>'customer_id'), '');
  IF v_txt IS NOT NULL AND v_txt !~ c_uuid_re THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'customer_id';
  END IF;
  v_customer_id := v_txt::uuid;

  v_reason := NULLIF(btrim(p_data->>'reason'), '');
  IF length(v_reason) > 500 THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'reason';
  END IF;

  v_note := NULLIF(btrim(p_data->>'note'), '');
  IF length(v_note) > 1000 THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'note';
  END IF;

  IF p_data ? 'refund_method' AND jsonb_typeof(p_data->'refund_method') <> 'null' THEN
    v_refund_method := p_data->>'refund_method';
    IF jsonb_typeof(p_data->'refund_method') <> 'string'
       OR v_refund_method NOT IN ('cash', 'card', 'transfer', 'credit') THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'refund_method';
    END IF;
  END IF;
  IF v_customer_id IS NOT NULL THEN
    -- Owner decision: a customer's return is credited to the balance.
    IF v_refund_method IS NOT NULL AND v_refund_method <> 'credit' THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'refund_method';
    END IF;
    v_refund_method := 'credit';
    IF NOT v_is_admin AND NOT public.has_permission('nasiya') THEN
      RAISE EXCEPTION 'credit_forbidden';
    END IF;
  ELSE
    IF v_refund_method = 'credit' THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'refund_method';
    END IF;
    v_refund_method := COALESCE(v_refund_method, 'cash');
  END IF;

  -- ── Return date (business day = Asia/Tashkent, as create_manual_sale) ─
  v_today := (now() AT TIME ZONE 'Asia/Tashkent')::date;
  v_txt := NULLIF(btrim(p_data->>'date'), '');
  IF v_txt IS NULL THEN
    v_ret_at := now();
  ELSE
    BEGIN
      IF v_txt ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN
        v_ret_day := v_txt::date;
        v_ret_at := CASE WHEN v_ret_day = v_today THEN now()
                         ELSE (v_ret_day + time '12:00') AT TIME ZONE 'Asia/Tashkent' END;
      ELSE
        v_ret_at := v_txt::timestamptz;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'date';
    END;
    IF v_ret_at IS NULL OR NOT isfinite(v_ret_at) THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'date';
    END IF;
  END IF;
  v_ret_day := (v_ret_at AT TIME ZONE 'Asia/Tashkent')::date;

  v_back_days := CASE WHEN v_is_admin THEN 31 ELSE 1 END;
  IF v_ret_day < v_today - v_back_days THEN
    RAISE EXCEPTION 'return_date_out_of_range' USING DETAIL = 'too_old';
  END IF;
  IF v_ret_day > v_today + 1 THEN
    RAISE EXCEPTION 'return_date_out_of_range' USING DETAIL = 'future';
  END IF;

  -- ── Branch ('branch_forbidden' / 'no_default_branch' from the helper) ─
  v_branch_id := public.resolve_branch_id(v_branch_id);

  -- ── Customer (locked first, as sell_cart / create_manual_sale) ───────
  IF v_customer_id IS NOT NULL THEN
    SELECT c.branch_id INTO v_customer_branch
    FROM public.customers c
    WHERE c.id = v_customer_id AND c.company_id = v_company_id
    FOR NO KEY UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'customer_not_found';
    END IF;
    IF v_customer_branch IS DISTINCT FROM v_branch_id THEN
      RAISE EXCEPTION 'customer_wrong_branch';
    END IF;
  END IF;

  -- ── Lines: parse ─────────────────────────────────────────────────────
  IF jsonb_typeof(p_data->'lines') IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'lines';
  END IF;
  v_n := jsonb_array_length(p_data->'lines');
  IF v_n = 0 OR v_n > 200 THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'lines';
  END IF;

  FOR v_item IN SELECT value FROM jsonb_array_elements(p_data->'lines')
  LOOP
    IF jsonb_typeof(v_item) IS DISTINCT FROM 'object' THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'lines';
    END IF;

    v_txt := btrim(v_item->>'size_id');
    IF v_txt IS NULL OR v_txt !~ c_uuid_re THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'size_id';
    END IF;
    v_ids := v_ids || v_txt::uuid;

    v_txt := btrim(v_item->>'quantity');
    IF v_txt IS NULL OR v_txt !~ '^[0-9]{1,7}$' OR v_txt::integer <= 0 OR v_txt::integer > 1000000 THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'quantity';
    END IF;
    v_qtys := v_qtys || v_txt::integer;

    v_txt := btrim(v_item->>'price');
    IF v_txt IS NULL OR v_txt !~ c_money_re OR v_txt::numeric > c_max_money THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'price';
    END IF;
    v_prices := v_prices || round(v_txt::numeric, 2);
  END LOOP;

  -- ── Rows: lock (stable id order), then validate every distinct row ───
  PERFORM 1
  FROM public.product_sizes ps
  WHERE ps.company_id = v_company_id
    AND ps.id = ANY (v_ids)
  ORDER BY ps.id
  FOR UPDATE;

  FOR v_r IN
    SELECT q.id, ps.id AS ps_id, ps.branch_id
    FROM (
      SELECT t.id, min(t.ord) AS ord
      FROM unnest(v_ids) WITH ORDINALITY AS t(id, ord)
      GROUP BY t.id
    ) q
    LEFT JOIN public.product_sizes ps
      ON ps.id = q.id
     AND ps.company_id = v_company_id
     AND EXISTS (SELECT 1 FROM public.products p
                 WHERE p.id = ps.product_id AND p.company_id = v_company_id)
    ORDER BY q.ord
  LOOP
    v_distinct := v_distinct + 1;
    IF v_r.ps_id IS NULL THEN
      RAISE EXCEPTION 'product_size_not_found' USING DETAIL = v_r.id::text;
    END IF;
    IF v_r.branch_id IS DISTINCT FROM v_branch_id THEN
      RAISE EXCEPTION 'wrong_branch' USING DETAIL = v_r.id::text;
    END IF;
  END LOOP;

  SELECT COALESCE(sum(round(t.price * t.qty, 2)), 0) INTO v_total
  FROM unnest(v_prices, v_qtys) AS t(price, qty);
  IF v_total > c_max_total THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'lines';
  END IF;

  -- ── Writes ───────────────────────────────────────────────────────────
  INSERT INTO public.returns (
    company_id, branch_id, transaction_id, created_by, reason, created_at,
    source, customer_id, note, refund_method, entered_at
  ) VALUES (
    v_company_id, v_branch_id, NULL, v_uid, COALESCE(v_reason, c_default_reason), v_ret_at,
    'manual', v_customer_id, v_note, v_refund_method, now()
  )
  RETURNING id, created_at INTO v_return_id, v_created_at;

  INSERT INTO public.return_items (return_id, transaction_item_id, product_size_id, quantity, refund_amount)
  SELECT v_return_id, NULL, t.id, t.qty, round(t.price * t.qty, 2)
  FROM unnest(v_ids, v_qtys, v_prices) WITH ORDINALITY AS t(id, qty, price, ord)
  ORDER BY t.ord;

  INSERT INTO public.stock_in_entries (
    company_id, branch_id, product_id, product_name, category, size, color,
    quantity, unit_price, purchase_price, selling_price, total_amount, date, note,
    entry_type, product_size_id, created_at
  )
  SELECT v_company_id, v_branch_id, ps.product_id, p.name, p.category, ps.size, ps.color,
         t.qty, t.price, COALESCE(ps.purchase_price, 0), t.price, round(t.price * t.qty, 2), v_ret_day,
         COALESCE(v_reason, c_default_reason), 'return', t.id, v_ret_at
  FROM unnest(v_ids, v_qtys, v_prices) WITH ORDINALITY AS t(id, qty, price, ord)
  JOIN public.product_sizes ps ON ps.id = t.id AND ps.company_id = v_company_id
  JOIN public.products p ON p.id = ps.product_id AND p.company_id = v_company_id
  ORDER BY t.ord;

  -- One atomic increment per distinct row (rows are already locked).
  UPDATE public.product_sizes ps
  SET stock = ps.stock + q.need, updated_at = now()
  FROM (
    SELECT t.id, sum(t.qty)::integer AS need
    FROM unnest(v_ids, v_qtys) AS t(id, qty)
    GROUP BY t.id
  ) q
  WHERE ps.id = q.id
    AND ps.company_id = v_company_id
    AND ps.branch_id = v_branch_id;
  GET DIAGNOSTICS v_updated = ROW_COUNT;
  IF v_updated <> v_distinct THEN
    RAISE EXCEPTION 'product_size_not_found';
  END IF;

  -- ── Customer credit (balance read under the customer row lock) ───────
  IF v_customer_id IS NOT NULL THEN
    SELECT COALESCE(SUM(CASE WHEN n.type = 'given' THEN n.amount WHEN n.type = 'repaid' THEN -n.amount END), 0)
      INTO v_balance
    FROM public.nasiya_transactions n
    WHERE n.company_id = v_company_id AND n.customer_id = v_customer_id
      AND n.status = 'posted';

    IF v_total > 0 THEN
      INSERT INTO public.nasiya_transactions (
        company_id, branch_id, customer_id, type, amount, note,
        payment_method, status, entered_at, created_by, created_at, return_id
      ) VALUES (
        v_company_id, v_branch_id, v_customer_id, 'repaid', v_total,
        'Qaytarish' || COALESCE(': ' || v_reason, ''),
        NULL, 'posted', now(), v_uid, v_ret_at, v_return_id
      );
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'id', v_return_id,
    'number', upper(left(v_return_id::text, 8)),
    'total', v_total,
    'return_date', to_char(v_ret_day, 'YYYY-MM-DD'),
    'created_at', v_created_at,
    'branch_id', v_branch_id,
    'customer_id', v_customer_id,
    'refund_method', v_refund_method,
    'balance_before', v_balance,
    'balance_after', CASE WHEN v_customer_id IS NOT NULL THEN v_balance - v_total END
  );
END;
$$;

COMMENT ON FUNCTION public.create_manual_return(jsonb) IS
  'Retail return without a sale: stock back to the branch''s product_sizes rows, returns row (source manual, '
  'transaction_id NULL); with a customer the total is credited to the nasiya balance (repaid row, return_id set; '
  'may go negative = advance), otherwise a plain refund (refund_method).';

REVOKE ALL ON FUNCTION public.create_manual_return(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_manual_return(jsonb) TO authenticated;

COMMIT;
