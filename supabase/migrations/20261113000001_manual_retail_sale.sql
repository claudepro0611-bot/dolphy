-- Retail: manual customer sale document ("Qo'lda sotuv").
--
-- WHAT
--   1) transactions: 4 new columns
--        source            text NOT NULL DEFAULT 'pos', CHECK ('pos','manual')
--        payment_breakdown jsonb NULL   {cash, card, transfer, debt}
--        note              text  NULL
--        entered_at        timestamptz NULL (real entry time of a manual sale)
--   2) transactions_net re-created (it is "t.*", frozen to the old column
--      list) so the new columns are visible to /sotuvlar, customer history
--      and reports. Definition otherwise identical to 20261109000003.
--   3) RPC public.create_manual_sale(p_data jsonb) RETURNS jsonb.
--
-- WHY
--   Retail sales could only be recorded by POS (sell_cart), which needs a
--   live cart, a shift, list/promo/VIP pricing and one payment method. The
--   back office needs to enter a sale after the fact: manual unit prices,
--   per-line discount %, an order-level discount, split payment (cash / card
--   / transfer / debt) and a sale date in the recent past. The RPC writes
--   exactly the rows POS writes (transactions + transaction_items +
--   stock_out_entries + stock decrement, and the nasiya 'given' row that
--   give_nasiya writes for the debt part), so every existing report, sales
--   list, the returns flow and customer history keep working unchanged.
--
-- WHY A NEW COLUMN (not an existing field)
--   No existing column fits: shift_id IS NULL is not a marker (shift_system
--   may be off), payment_method is a display label, cashier_* identify the
--   person. source is NOT NULL with a constant default, so every existing
--   row (all written by sell_cart, the only other writer of transactions)
--   reads 'pos' and sell_cart keeps working without being touched.
--
-- PRICING DECISIONS
--   * Manual price wins: no promotions, VIP %, customer price list, gifts or
--     loyalty earn / cashback are applied. Nothing breaks without them:
--     earn_loyalty is an optional side ledger (sell_cart only calls it after
--     the sale is written); the customer purchase-stats trigger still runs.
--   * transaction_items.list_price = the manual unit price entered (price
--     before the line discount_pct and the order discount share), price =
--     final charged unit price, discount_percent = the line discount_pct.
--     So list_price >= price always holds and reports/moliya's
--     "gross - discounts = total" stays non-negative and exact (the catalog
--     price is irrelevant for a manual sale).
--   * Order-level discount is spread like sell_cart's manual discount (every
--     line scaled by (subtotal - D) / subtotal and rounded), but the
--     absorbing line is split into at most two rows whose unit prices differ
--     by 0.01, so SUM(price * quantity) equals subtotal - D exactly and the
--     payment check can be exact. Invariant kept:
--       transactions.total_amount = SUM(transaction_items.price * quantity).
--
-- LOCKS
--   * ALTER TABLE transactions ADD COLUMN (x4) + ADD CONSTRAINT: ACCESS
--     EXCLUSIVE on public.transactions until COMMIT. Adding columns with a
--     constant / no default is metadata-only (no rewrite); the CHECK
--     constraint scans the table once. POS sales (sell_cart) and every
--     transactions read wait for that short window.
--   * DROP/CREATE VIEW transactions_net: ACCESS EXCLUSIVE on the view only.
--   * At runtime create_manual_sale locks: customer row FOR NO KEY UPDATE
--     (as sell_cart), then the product_sizes rows FOR UPDATE in product_size
--     id order (deterministic; sell_cart also locks customer before sizes).
--
-- DESTRUCTIVE NOTES
--   WARNING - DROP VIEW public.transactions_net (no data loss: plain view).
--   Re-created in the same transaction with the same definition, options
--   (security_invoker = true) and grants. DROP is RESTRICT: a dependent view
--   aborts the whole file. No table, column or data is dropped or altered
--   destructively. sell_cart is NOT modified.
--
-- Runs as one transaction (BEGIN/COMMIT).

BEGIN;

-- ─── 1) transactions: new columns ───────────────────────────────────────────

ALTER TABLE public.transactions
  ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'pos',
  ADD COLUMN IF NOT EXISTS payment_breakdown jsonb,
  ADD COLUMN IF NOT EXISTS note text,
  ADD COLUMN IF NOT EXISTS entered_at timestamptz;

DO $constraints$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'transactions_source_check'
      AND conrelid = 'public.transactions'::regclass
  ) THEN
    ALTER TABLE public.transactions
      ADD CONSTRAINT transactions_source_check CHECK (source IN ('pos', 'manual'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'transactions_payment_breakdown_object'
      AND conrelid = 'public.transactions'::regclass
  ) THEN
    ALTER TABLE public.transactions
      ADD CONSTRAINT transactions_payment_breakdown_object
      CHECK (payment_breakdown IS NULL OR jsonb_typeof(payment_breakdown) = 'object');
  END IF;
END
$constraints$;

COMMENT ON COLUMN public.transactions.source IS
  'Origin of the sale: pos = sell_cart (POS), manual = create_manual_sale (back-office "Qo''lda sotuv").';
COMMENT ON COLUMN public.transactions.payment_breakdown IS
  'Manual sales only: {cash, card, transfer, debt} in so''m, summing to total_amount. NULL for POS rows (see payment_method).';
COMMENT ON COLUMN public.transactions.note IS
  'Free-text note of a manual sale.';
COMMENT ON COLUMN public.transactions.entered_at IS
  'Manual sales only: when the document was actually entered. created_at / date hold the (possibly backdated) sale moment.';

-- ─── 2) transactions_net: re-create so it exposes the new columns ──────────
-- Same preflight, definition, comment and grants as 20261109000003.

DO $preflight$
DECLARE
  v_deps text;
BEGIN
  IF to_regclass('public.transactions_net') IS NOT NULL THEN
    SELECT string_agg(DISTINCT dep.oid::regclass::text, ', ')
    INTO v_deps
    FROM pg_depend d
    JOIN pg_rewrite r ON r.oid = d.objid
    JOIN pg_class dep ON dep.oid = r.ev_class
    WHERE d.refobjid = 'public.transactions_net'::regclass
      AND dep.oid <> 'public.transactions_net'::regclass;

    IF v_deps IS NOT NULL THEN
      RAISE EXCEPTION 'transactions_net has dependent views (%); handle them before re-creating it', v_deps;
    END IF;
  END IF;
END
$preflight$;

DROP VIEW IF EXISTS public.transactions_net;

CREATE VIEW public.transactions_net
WITH (security_invoker = true) AS
SELECT
  t.*,
  COALESCE(r.returned_amount, 0) AS returned_amount,
  t.total_amount - COALESCE(r.returned_amount, 0) AS net_amount
FROM public.transactions t
LEFT JOIN (
  SELECT ret.transaction_id, sum(ri.refund_amount) AS returned_amount
  FROM public.returns ret
  JOIN public.return_items ri ON ri.return_id = ret.id
  GROUP BY ret.transaction_id
) r ON r.transaction_id = t.id;

COMMENT ON VIEW public.transactions_net IS
  'transactions + returned_amount + net_amount (revenue net of returns). '
  'security_invoker: honours the caller''s RLS on transactions/returns/return_items. '
  'Uses t.* - must be DROPped and re-created whenever transactions gains columns.';

REVOKE ALL ON public.transactions_net FROM anon, authenticated;
GRANT SELECT ON public.transactions_net TO authenticated;
GRANT SELECT ON public.transactions_net TO service_role;

-- ─── 3) create_manual_sale ─────────────────────────────────────────────────
-- p_data: { sale_date, branch_id, customer_id, customer_name, items:
--   [{ product_size_id, quantity, price, discount_pct }], discount_amount,
--   payment: { cash, card, transfer, debt }, note }
-- Returns { transaction_id, number, total, subtotal, discount_amount,
--   debt_added, payment_method, sale_date, created_at, branch_id }.
-- Errors: message = code, DETAIL = field / id / expected total. Full list in
-- the frontend contract (manual-sale-contract.md).
--
-- Access: owner/admin, or has_permission('pos') (the POS permission). Retail
-- companies only, active users only. Debt part: owner/admin or
-- has_permission('nasiya') (the give_nasiya permission).
-- Backdate: owner/admin up to 31 business days, others 1; never more than 1
-- business day ahead (Asia/Tashkent, same convention as exchange_rates).

CREATE OR REPLACE FUNCTION public.create_manual_sale(p_data jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  c_uuid_re constant text := '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
  c_money_re constant text := '^[0-9]{1,12}(\.[0-9]{1,6})?$';
  c_max_money constant numeric := 99999999999;     -- per price / payment part
  c_max_total constant numeric := 999999999999;    -- numeric(14,2) headroom
  v_company_id uuid;
  v_uid uuid := auth.uid();
  v_role text;
  v_status text;
  v_full_name text;
  v_business_type text;
  v_is_admin boolean;
  v_txt text;
  v_today date;
  v_sale_at timestamptz;
  v_sale_day date;
  v_back_days integer;
  v_branch_id uuid;
  v_customer_id uuid;
  v_customer_name text;
  v_customer_branch uuid;
  v_note text;
  v_discount numeric := 0;
  v_cash numeric := 0;
  v_card numeric := 0;
  v_transfer numeric := 0;
  v_debt numeric := 0;
  v_parts integer;
  v_payment_method text;
  v_item jsonb;
  v_n integer;
  v_i integer;
  v_ids uuid[] := '{}';
  v_qtys integer[] := '{}';
  v_prices numeric[] := '{}';
  v_pcts numeric[] := '{}';
  v_units numeric[] := '{}';
  v_qty integer;
  v_price numeric;
  v_pct numeric;
  v_r record;
  v_subtotal numeric := 0;
  v_target numeric;
  v_absorb integer := NULL;
  v_others numeric := 0;
  v_needed numeric;
  v_cents bigint;
  v_base bigint;
  v_rem integer;
  v_final numeric;
  v_final_total numeric := 0;
  v_out jsonb := '[]'::jsonb;
  v_line jsonb;
  v_distinct integer;
  v_updated integer;
  v_transaction_id uuid;
  v_created_at timestamptz;
BEGIN
  -- ── Caller, company, permission ──────────────────────────────────────
  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;

  SELECT u.role, u.status, u.full_name, COALESCE(c.business_type, 'retail')
    INTO v_role, v_status, v_full_name, v_business_type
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

  v_customer_name := NULLIF(btrim(p_data->>'customer_name'), '');
  IF length(v_customer_name) > 200 THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'customer_name';
  END IF;

  v_note := NULLIF(btrim(p_data->>'note'), '');
  IF length(v_note) > 1000 THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'note';
  END IF;

  v_txt := NULLIF(btrim(p_data->>'discount_amount'), '');
  IF v_txt IS NOT NULL THEN
    IF v_txt !~ c_money_re OR v_txt::numeric > c_max_total THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'discount_amount';
    END IF;
    v_discount := round(v_txt::numeric, 2);
  END IF;

  IF jsonb_typeof(p_data->'payment') IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'payment';
  END IF;
  FOR v_r IN
    SELECT k.key, NULLIF(btrim(p_data->'payment'->>k.key), '') AS val
    FROM unnest(ARRAY['cash', 'card', 'transfer', 'debt']) AS k(key)
  LOOP
    IF v_r.val IS NOT NULL THEN
      IF v_r.val !~ c_money_re OR v_r.val::numeric > c_max_money THEN
        RAISE EXCEPTION 'invalid_input' USING DETAIL = 'payment';
      END IF;
      CASE v_r.key
        WHEN 'cash'     THEN v_cash     := round(v_r.val::numeric, 2);
        WHEN 'card'     THEN v_card     := round(v_r.val::numeric, 2);
        WHEN 'transfer' THEN v_transfer := round(v_r.val::numeric, 2);
        ELSE                 v_debt     := round(v_r.val::numeric, 2);
      END CASE;
    END IF;
  END LOOP;

  -- ── Sale date (business day = Asia/Tashkent) ─────────────────────────
  v_today := (now() AT TIME ZONE 'Asia/Tashkent')::date;
  v_txt := NULLIF(btrim(p_data->>'sale_date'), '');
  IF v_txt IS NULL THEN
    v_sale_at := now();
  ELSE
    BEGIN
      IF v_txt ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN
        v_sale_day := v_txt::date;
        v_sale_at := CASE WHEN v_sale_day = v_today THEN now()
                          ELSE (v_sale_day + time '12:00') AT TIME ZONE 'Asia/Tashkent' END;
      ELSE
        v_sale_at := v_txt::timestamptz;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'sale_date';
    END;
    IF v_sale_at IS NULL OR NOT isfinite(v_sale_at) THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'sale_date';
    END IF;
  END IF;
  v_sale_day := (v_sale_at AT TIME ZONE 'Asia/Tashkent')::date;

  v_back_days := CASE WHEN v_is_admin THEN 31 ELSE 1 END;
  IF v_sale_day < v_today - v_back_days THEN
    RAISE EXCEPTION 'sale_date_out_of_range' USING DETAIL = 'too_old';
  END IF;
  IF v_sale_day > v_today + 1 THEN
    RAISE EXCEPTION 'sale_date_out_of_range' USING DETAIL = 'future';
  END IF;

  -- ── Debt rules ───────────────────────────────────────────────────────
  IF v_debt > 0 THEN
    IF v_customer_id IS NULL THEN
      RAISE EXCEPTION 'customer_required_for_debt';
    END IF;
    IF NOT v_is_admin AND NOT public.has_permission('nasiya') THEN
      RAISE EXCEPTION 'debt_forbidden';
    END IF;
  END IF;

  -- ── Branch ('branch_forbidden' / 'no_default_branch' from the helper) ─
  v_branch_id := public.resolve_branch_id(v_branch_id);

  -- ── Customer (locked first, as in sell_cart) ─────────────────────────
  IF v_customer_id IS NOT NULL THEN
    SELECT c.full_name, c.branch_id
      INTO v_customer_name, v_customer_branch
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

  -- ── Items: parse ─────────────────────────────────────────────────────
  IF jsonb_typeof(p_data->'items') IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'items';
  END IF;
  v_n := jsonb_array_length(p_data->'items');
  IF v_n = 0 OR v_n > 200 THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'items';
  END IF;

  FOR v_item IN SELECT value FROM jsonb_array_elements(p_data->'items')
  LOOP
    IF jsonb_typeof(v_item) IS DISTINCT FROM 'object' THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'items';
    END IF;

    v_txt := btrim(v_item->>'product_size_id');
    IF v_txt IS NULL OR v_txt !~ c_uuid_re THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'product_size_id';
    END IF;
    v_ids := v_ids || v_txt::uuid;

    v_txt := btrim(v_item->>'quantity');
    IF v_txt IS NULL OR v_txt !~ '^[0-9]{1,7}$' OR v_txt::integer <= 0 OR v_txt::integer > 1000000 THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'quantity';
    END IF;
    v_qty := v_txt::integer;

    v_txt := btrim(v_item->>'price');
    IF v_txt IS NULL OR v_txt !~ c_money_re OR v_txt::numeric > c_max_money THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'price';
    END IF;
    v_price := round(v_txt::numeric, 2);

    v_txt := NULLIF(btrim(v_item->>'discount_pct'), '');
    IF v_txt IS NULL THEN
      v_pct := 0;
    ELSIF v_txt !~ '^[0-9]{1,3}(\.[0-9]{1,6})?$' OR v_txt::numeric > 100 THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'discount_pct';
    ELSE
      v_pct := round(v_txt::numeric, 2);
    END IF;

    v_qtys := v_qtys || v_qty;
    v_prices := v_prices || v_price;
    v_pcts := v_pcts || v_pct;
    v_units := v_units || round(v_price * (1 - v_pct / 100), 2);
  END LOOP;

  -- ── Items: lock (stable id order), then validate every distinct row ──
  PERFORM 1
  FROM public.product_sizes ps
  WHERE ps.company_id = v_company_id
    AND ps.id = ANY (v_ids)
  ORDER BY ps.id
  FOR UPDATE;

  v_distinct := 0;
  FOR v_r IN
    SELECT q.id, q.need, ps.id AS ps_id, ps.branch_id, ps.stock
    FROM (
      SELECT t.id, sum(t.qty)::bigint AS need, min(t.ord) AS ord
      FROM unnest(v_ids, v_qtys) WITH ORDINALITY AS t(id, qty, ord)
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
    IF v_r.stock < v_r.need THEN
      RAISE EXCEPTION 'insufficient_stock' USING DETAIL = v_r.id::text;
    END IF;
  END LOOP;

  -- ── Pricing ──────────────────────────────────────────────────────────
  FOR v_i IN 1 .. v_n LOOP
    v_subtotal := v_subtotal + v_units[v_i] * v_qtys[v_i];
    -- absorbing line: priced > 0, smallest quantity, ties -> later line
    IF v_units[v_i] > 0 AND (v_absorb IS NULL OR v_qtys[v_i] <= v_qtys[v_absorb]) THEN
      v_absorb := v_i;
    END IF;
  END LOOP;

  IF v_subtotal > c_max_total THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'items';
  END IF;
  IF v_discount > v_subtotal THEN
    RAISE EXCEPTION 'discount_exceeds_total';
  END IF;
  v_target := v_subtotal - v_discount;

  IF v_discount > 0 THEN
    FOR v_i IN 1 .. v_n LOOP
      IF v_i <> v_absorb THEN
        v_others := v_others + round(v_units[v_i] * v_target / v_subtotal, 2) * v_qtys[v_i];
      END IF;
    END LOOP;
    v_needed := GREATEST(0, LEAST(v_units[v_absorb] * v_qtys[v_absorb], v_target - v_others));
  END IF;

  -- Output rows (one per line; the absorbing line may become two rows).
  FOR v_i IN 1 .. v_n LOOP
    SELECT ps.product_id, p.name AS product_name, p.category, ps.size, ps.color,
           COALESCE(ps.purchase_price, 0) AS purchase_price
      INTO v_r
    FROM public.product_sizes ps
    JOIN public.products p ON p.id = ps.product_id AND p.company_id = v_company_id
    WHERE ps.id = v_ids[v_i] AND ps.company_id = v_company_id;

    v_line := jsonb_build_object(
      'product_size_id', v_ids[v_i],
      'product_id', v_r.product_id,
      'product_name', v_r.product_name,
      'category', v_r.category,
      'size', v_r.size,
      'color', v_r.color,
      'purchase_price', v_r.purchase_price,
      'list_price', v_prices[v_i],
      'discount_pct', v_pcts[v_i]
    );

    IF v_discount = 0 THEN
      v_out := v_out || jsonb_build_array(v_line || jsonb_build_object(
        'quantity', v_qtys[v_i], 'price', v_units[v_i]));
    ELSIF v_i <> v_absorb THEN
      v_out := v_out || jsonb_build_array(v_line || jsonb_build_object(
        'quantity', v_qtys[v_i], 'price', round(v_units[v_i] * v_target / v_subtotal, 2)));
    ELSE
      v_cents := round(v_needed * 100)::bigint;
      v_base := v_cents / v_qtys[v_i];                       -- integer division (floor, >= 0)
      v_rem := (v_cents - v_base * v_qtys[v_i])::integer;    -- 0 .. qty-1 units get +0.01
      IF v_rem > 0 THEN
        v_out := v_out || jsonb_build_array(v_line || jsonb_build_object(
          'quantity', v_rem, 'price', round((v_base + 1)::numeric / 100, 2)));
      END IF;
      IF v_qtys[v_i] - v_rem > 0 THEN
        v_out := v_out || jsonb_build_array(v_line || jsonb_build_object(
          'quantity', v_qtys[v_i] - v_rem, 'price', round(v_base::numeric / 100, 2)));
      END IF;
    END IF;
  END LOOP;

  SELECT COALESCE(sum((o->>'price')::numeric * (o->>'quantity')::integer), 0)
    INTO v_final_total
  FROM jsonb_array_elements(v_out) AS o;
  v_final_total := round(v_final_total, 2);

  -- ── Payment must match the server total exactly ──────────────────────
  IF round(v_cash + v_card + v_transfer + v_debt, 2) <> v_final_total THEN
    RAISE EXCEPTION 'payment_mismatch' USING DETAIL = v_final_total::text;
  END IF;

  v_parts := (v_cash > 0)::integer + (v_card > 0)::integer
           + (v_transfer > 0)::integer + (v_debt > 0)::integer;
  v_payment_method := CASE
    WHEN v_parts > 1 THEN 'Aralash'
    WHEN v_card > 0 THEN 'Karta'
    WHEN v_transfer > 0 THEN 'O''tkazma'
    WHEN v_debt > 0 THEN 'Nasiya'
    ELSE 'Naqd'
  END;

  -- ── Writes ───────────────────────────────────────────────────────────
  INSERT INTO public.transactions (
    company_id, branch_id, customer_id, customer_name, total_amount, date,
    payment_method, status, shift_id, cashier_id, cashier_name,
    gift_amount, manual_discount, source, payment_breakdown, note,
    entered_at, created_at
  ) VALUES (
    v_company_id, v_branch_id, v_customer_id, v_customer_name, v_final_total, v_sale_day,
    v_payment_method, 'completed', NULL, v_uid, NULLIF(v_full_name, ''),
    0, v_subtotal - v_final_total, 'manual',
    jsonb_build_object('cash', v_cash, 'card', v_card, 'transfer', v_transfer, 'debt', v_debt),
    v_note, now(), v_sale_at
  )
  RETURNING id, created_at INTO v_transaction_id, v_created_at;

  INSERT INTO public.transaction_items (
    company_id, transaction_id, product_id, product_name, quantity, price,
    purchase_price, product_size_id, discount_percent, list_price, is_gift
  )
  SELECT v_company_id, v_transaction_id,
         (o->>'product_id')::uuid, o->>'product_name', (o->>'quantity')::integer,
         (o->>'price')::numeric, (o->>'purchase_price')::numeric,
         (o->>'product_size_id')::uuid, (o->>'discount_pct')::numeric,
         (o->>'list_price')::numeric, false
  FROM jsonb_array_elements(v_out) WITH ORDINALITY AS x(o, ord)
  ORDER BY x.ord;

  INSERT INTO public.stock_out_entries (
    company_id, branch_id, product_id, product_name, category, size, color,
    quantity, sell_price, total_amount, product_size_id,
    customer_id, customer_name, payment_method, date, note, entry_type, created_at
  )
  SELECT v_company_id, v_branch_id,
         (o->>'product_id')::uuid, o->>'product_name', o->>'category', o->>'size', o->>'color',
         (o->>'quantity')::integer, (o->>'price')::numeric,
         (o->>'price')::numeric * (o->>'quantity')::integer,
         (o->>'product_size_id')::uuid,
         v_customer_id, v_customer_name, v_payment_method, v_sale_day,
         'Qo''lda sotuv', 'sale', v_sale_at
  FROM jsonb_array_elements(v_out) WITH ORDINALITY AS x(o, ord)
  ORDER BY x.ord;

  -- One atomic decrement per distinct row (rows are already locked).
  UPDATE public.product_sizes ps
  SET stock = ps.stock - q.need, updated_at = now()
  FROM (
    SELECT t.id, sum(t.qty)::integer AS need
    FROM unnest(v_ids, v_qtys) AS t(id, qty)
    GROUP BY t.id
  ) q
  WHERE ps.id = q.id
    AND ps.company_id = v_company_id
    AND ps.branch_id = v_branch_id
    AND ps.stock >= q.need;
  GET DIAGNOSTICS v_updated = ROW_COUNT;
  IF v_updated <> v_distinct THEN
    RAISE EXCEPTION 'insufficient_stock';
  END IF;

  -- Debt: the same row give_nasiya writes for a sale on credit.
  IF v_debt > 0 THEN
    INSERT INTO public.nasiya_transactions (
      company_id, branch_id, customer_id, type, amount, note, related_transaction_id, created_at
    ) VALUES (
      v_company_id, v_branch_id, v_customer_id, 'given', v_debt,
      COALESCE(v_note, 'Qo''lda sotuv'), v_transaction_id, v_sale_at
    );
  END IF;

  RETURN jsonb_build_object(
    'transaction_id', v_transaction_id,
    'number', upper(left(v_transaction_id::text, 8)),
    'total', v_final_total,
    'subtotal', v_subtotal,
    'discount_amount', v_subtotal - v_final_total,
    'debt_added', v_debt,
    'payment_method', v_payment_method,
    'sale_date', to_char(v_sale_day, 'YYYY-MM-DD'),
    'created_at', v_created_at,
    'branch_id', v_branch_id
  );
END;
$$;

COMMENT ON FUNCTION public.create_manual_sale(jsonb) IS
  'Back-office manual retail sale ("Qo''lda sotuv"): manual prices, split payment incl. debt (nasiya), '
  'backdating. Writes the same rows as sell_cart with transactions.source = ''manual''.';

REVOKE ALL ON FUNCTION public.create_manual_sale(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_manual_sale(jsonb) TO authenticated;

COMMIT;

-- ─── Verification (run manually after applying) ────────────────────────────
-- SELECT column_name, is_nullable, column_default FROM information_schema.columns
-- WHERE table_schema = 'public' AND table_name = 'transactions'
--   AND column_name IN ('source', 'payment_breakdown', 'note', 'entered_at');
-- SELECT source, count(*) FROM public.transactions GROUP BY 1;            -- only 'pos' right after apply
-- SELECT reloptions FROM pg_class WHERE oid = 'public.transactions_net'::regclass;  -- {security_invoker=true}
-- SELECT has_function_privilege('anon', 'public.create_manual_sale(jsonb)', 'EXECUTE');  -- false
