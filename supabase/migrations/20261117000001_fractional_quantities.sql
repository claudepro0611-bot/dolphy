-- Fractional quantities in the retail module (kg / l goods: 1266.6 kg).
--
-- Every retail quantity / stock column goes integer -> numeric(14,3), and the
-- RPCs that parsed, validated or stored quantities as integer are re-created
-- from their live definitions with numeric quantities:
--   * input regex  ^[0-9]{1,7}$  ->  ^[0-9]{1,7}(\.[0-9]{1,3})?$  (3 decimals)
--   * v_quantity / v_qty / v_qtys / v_stock / v_absorb_qty -> numeric
--   * (x->>'quantity')::integer -> ::numeric, sum(qty)::integer -> ::numeric
-- create_manual_sale: the discount remainder is still split per cent across
-- whole units when the absorbing line has an integer quantity (integer lines
-- are now preferred as absorber). If only fractional lines exist, the absorber
-- gets one row at round(needed/qty, 2) and the sale total snaps to the
-- requested total (difference < 1 so'm), so the client payment still matches.
-- Line amounts are rounded per line (round(price*qty, 2)) like the client
-- lineTotal(); identical to before for integer quantities.
-- increment_stock_count_item / set_stock_count_item change signature
-- (integer -> numeric), so they are dropped and re-granted.
-- Integer inputs keep working unchanged (backward compatible with old UI).

BEGIN;

ALTER TABLE public.product_sizes         ALTER COLUMN stock             TYPE numeric(14,3);
ALTER TABLE public.stock_in_entries      ALTER COLUMN quantity          TYPE numeric(14,3);
ALTER TABLE public.stock_out_entries     ALTER COLUMN quantity          TYPE numeric(14,3);
ALTER TABLE public.transaction_items     ALTER COLUMN quantity          TYPE numeric(14,3);
ALTER TABLE public.transaction_items     ALTER COLUMN returned_quantity TYPE numeric(14,3);
ALTER TABLE public.return_items          ALTER COLUMN quantity          TYPE numeric(14,3);
ALTER TABLE public.stock_count_items     ALTER COLUMN counted_qty       TYPE numeric(14,3);
ALTER TABLE public.stock_count_items     ALTER COLUMN expected_qty      TYPE numeric(14,3);
ALTER TABLE public.stock_transfer_items  ALTER COLUMN quantity          TYPE numeric(14,3);
ALTER TABLE public.supplier_return_items ALTER COLUMN quantity          TYPE numeric(14,3);
ALTER TABLE public.invoice_items         ALTER COLUMN quantity          TYPE numeric(14,3);


CREATE OR REPLACE FUNCTION public.create_manual_return(p_data jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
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
  v_qtys numeric[] := '{}';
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

  IF NOT FOUND OR v_status IS DISTINCT FROM 'active' OR NOT public.retail_enabled() THEN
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
    IF v_txt IS NULL OR v_txt !~ '^[0-9]{1,7}(.[0-9]{1,3})?$' OR v_txt::numeric <= 0 OR v_txt::numeric > 1000000 THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'quantity';
    END IF;
    v_qtys := v_qtys || v_txt::numeric;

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
    SELECT t.id, sum(t.qty)::numeric AS need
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
    'number', (SELECT r.number FROM public.returns r
               WHERE r.id = v_return_id AND r.company_id = v_company_id),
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
$function$;

CREATE OR REPLACE FUNCTION public.create_manual_sale(p_data jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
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
  v_qtys numeric[] := '{}';
  v_prices numeric[] := '{}';
  v_pcts numeric[] := '{}';
  v_units numeric[] := '{}';
  v_qty numeric;
  v_price numeric;
  v_pct numeric;
  v_r record;
  v_subtotal numeric := 0;
  v_target numeric;
  v_absorb integer := NULL;
  v_fractional_absorb boolean := false;
  v_has_fraction boolean := false;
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

  IF NOT FOUND OR v_status IS DISTINCT FROM 'active' OR NOT public.retail_enabled() THEN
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
    IF v_txt IS NULL OR v_txt !~ '^[0-9]{1,7}(.[0-9]{1,3})?$' OR v_txt::numeric <= 0 OR v_txt::numeric > 1000000 THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'quantity';
    END IF;
    v_qty := v_txt::numeric;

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
      SELECT t.id, sum(t.qty)::numeric AS need, min(t.ord) AS ord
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
    v_subtotal := v_subtotal + round(v_units[v_i] * v_qtys[v_i], 2);
    IF v_qtys[v_i] <> trunc(v_qtys[v_i]) THEN v_has_fraction := true; END IF;
    -- absorbing line: priced > 0, smallest quantity, ties -> later line
    IF v_units[v_i] > 0 AND (v_absorb IS NULL
        OR (v_qtys[v_i] = trunc(v_qtys[v_i])) > (v_qtys[v_absorb] = trunc(v_qtys[v_absorb]))
        OR ((v_qtys[v_i] = trunc(v_qtys[v_i])) = (v_qtys[v_absorb] = trunc(v_qtys[v_absorb]))
            AND v_qtys[v_i] <= v_qtys[v_absorb])) THEN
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
    ELSIF v_qtys[v_i] <> trunc(v_qtys[v_i]) THEN
      -- Fractional quantity (kg, l...): no per-unit cent split possible; one
      -- row at the rounded unit price, total snaps to v_target below.
      v_fractional_absorb := true;
      v_out := v_out || jsonb_build_array(v_line || jsonb_build_object(
        'quantity', v_qtys[v_i], 'price', round(v_needed / v_qtys[v_i], 2)));
    ELSE
      v_cents := round(v_needed * 100)::bigint;
      v_base := v_cents / v_qtys[v_i]::bigint;                       -- integer division (floor, >= 0)
      v_rem := (v_cents - v_base * v_qtys[v_i]::bigint)::integer;    -- 0 .. qty-1 units get +0.01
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

  SELECT COALESCE(sum(round((o->>'price')::numeric * (o->>'quantity')::numeric, 2)), 0)
    INTO v_final_total
  FROM jsonb_array_elements(v_out) AS o;
  v_final_total := round(v_final_total, 2);
  IF v_has_fraction AND abs(v_final_total - v_target) < 1 THEN
    v_final_total := round(v_target, 2);
  END IF;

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
         (o->>'product_id')::uuid, o->>'product_name', (o->>'quantity')::numeric,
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
         (o->>'quantity')::numeric, (o->>'price')::numeric,
         (o->>'price')::numeric * (o->>'quantity')::numeric,
         (o->>'product_size_id')::uuid,
         v_customer_id, v_customer_name, v_payment_method, v_sale_day,
         'Qo''lda sotuv', 'sale', v_sale_at
  FROM jsonb_array_elements(v_out) WITH ORDINALITY AS x(o, ord)
  ORDER BY x.ord;

  -- One atomic decrement per distinct row (rows are already locked).
  UPDATE public.product_sizes ps
  SET stock = ps.stock - q.need, updated_at = now()
  FROM (
    SELECT t.id, sum(t.qty)::numeric AS need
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
    'number', (SELECT t.number FROM public.transactions t
               WHERE t.id = v_transaction_id AND t.company_id = v_company_id),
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
$function$;

CREATE OR REPLACE FUNCTION public.create_stock_transfer(p_from_warehouse_id uuid, p_to_warehouse_id uuid, p_items jsonb, p_note text DEFAULT NULL::text, p_date date DEFAULT NULL::date)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_from_branch uuid;
  v_transfer_id uuid;
  v_number integer;
  v_item jsonb;
  v_quantity numeric;
  v_src public.product_sizes%ROWTYPE;
  v_dest_id uuid;
  v_product_name text;
  v_category text;
  v_user_name text;
BEGIN
  IF NOT public.has_permission('peremeshenie') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;

  IF p_from_warehouse_id IS NULL OR p_to_warehouse_id IS NULL OR p_from_warehouse_id = p_to_warehouse_id THEN
    RAISE EXCEPTION 'Invalid warehouses';
  END IF;

  PERFORM 1 FROM public.warehouses
  WHERE company_id = v_company_id AND id IN (p_from_warehouse_id, p_to_warehouse_id)
  ORDER BY id
  FOR KEY SHARE;

  IF (SELECT count(*) FROM public.warehouses
      WHERE company_id = v_company_id AND id IN (p_from_warehouse_id, p_to_warehouse_id)) <> 2 THEN
    RAISE EXCEPTION 'Invalid warehouses';
  END IF;

  SELECT branch_id INTO v_from_branch
  FROM public.warehouses
  WHERE id = p_from_warehouse_id AND company_id = v_company_id;

  PERFORM public.assert_branch_access(v_from_branch);

  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'No items to transfer';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('stock_transfer:' || v_company_id::text));
  SELECT COALESCE(max(number), 0) + 1 INTO v_number
  FROM public.stock_transfers WHERE company_id = v_company_id;

  SELECT full_name INTO v_user_name FROM public.users WHERE id = auth.uid();

  INSERT INTO public.stock_transfers (
    company_id, number, from_warehouse_id, to_warehouse_id, date, note, created_by, created_by_name
  ) VALUES (
    v_company_id, v_number, p_from_warehouse_id, p_to_warehouse_id,
    COALESCE(p_date, current_date), NULLIF(trim(p_note), ''), auth.uid(), v_user_name
  )
  RETURNING id INTO v_transfer_id;

  FOR v_item IN SELECT * FROM jsonb_array_elements(p_items)
  LOOP
    v_quantity := (v_item->>'quantity')::numeric;
    IF v_quantity IS NULL OR v_quantity <= 0 THEN
      RAISE EXCEPTION 'Invalid quantity: %', v_item;
    END IF;

    SELECT * INTO v_src
    FROM public.product_sizes
    WHERE id = (v_item->>'product_size_id')::uuid
      AND company_id = v_company_id
      AND warehouse_id = p_from_warehouse_id
    FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Invalid product_size_id: %', v_item->>'product_size_id';
    END IF;
    IF v_src.stock < v_quantity THEN
      RAISE EXCEPTION 'Insufficient stock for product_size %', v_src.id;
    END IF;

    UPDATE public.product_sizes
    SET stock = stock - v_quantity, updated_at = now()
    WHERE id = v_src.id;

    INSERT INTO public.product_sizes (
      company_id, product_id, size, color, stock, warehouse_id,
      purchase_price, selling_price, sku, barcode, updated_at
    ) VALUES (
      v_company_id, v_src.product_id, v_src.size, v_src.color, v_quantity, p_to_warehouse_id,
      v_src.purchase_price, v_src.selling_price, v_src.sku, NULLIF(v_src.barcode, ''), now()
    )
    ON CONFLICT (company_id, product_id, size, color, warehouse_id) DO UPDATE
      SET stock = public.product_sizes.stock + excluded.stock,
          updated_at = now()
    RETURNING id INTO v_dest_id;

    -- Price-list prices follow the variant into the new warehouse row.
    INSERT INTO public.price_list_items (price_list_id, product_size_id, company_id, price)
    SELECT price_list_id, v_dest_id, company_id, price
    FROM public.price_list_items
    WHERE product_size_id = v_src.id
    ON CONFLICT (price_list_id, product_size_id) DO NOTHING;

    SELECT name, category INTO v_product_name, v_category
    FROM public.products WHERE id = v_src.product_id;

    INSERT INTO public.stock_transfer_items (
      company_id, transfer_id, product_id, product_name, category, size, color,
      quantity, purchase_price, from_product_size_id, to_product_size_id
    ) VALUES (
      v_company_id, v_transfer_id, v_src.product_id, COALESCE(v_product_name, '—'), v_category,
      v_src.size, v_src.color, v_quantity, COALESCE(v_src.purchase_price, 0), v_src.id, v_dest_id
    );
  END LOOP;

  RETURN v_transfer_id;
END;
$function$;

CREATE OR REPLACE FUNCTION public.create_supplier_return(p_supplier_id uuid, p_warehouse_id uuid, p_items jsonb, p_note text DEFAULT NULL::text, p_date date DEFAULT NULL::date)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_warehouse_branch uuid;
  v_return_id uuid;
  v_number integer;
  v_item jsonb;
  v_quantity numeric;
  v_price numeric;
  v_src public.product_sizes%ROWTYPE;
  v_product_name text;
  v_category text;
BEGIN
  IF NOT public.has_permission('yetkazuvchilar') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.suppliers WHERE id = p_supplier_id AND company_id = v_company_id) THEN
    RAISE EXCEPTION 'Supplier not found';
  END IF;

  SELECT w.branch_id INTO v_warehouse_branch
  FROM public.warehouses w
  WHERE w.id = p_warehouse_id AND w.company_id = v_company_id
  FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Invalid warehouse';
  END IF;

  PERFORM public.assert_branch_access(v_warehouse_branch);

  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'No items to return';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('supplier_return:' || v_company_id::text));
  SELECT COALESCE(max(number), 0) + 1 INTO v_number
  FROM public.supplier_returns WHERE company_id = v_company_id;

  INSERT INTO public.supplier_returns (
    company_id, number, supplier_id, warehouse_id, date, note, created_by, created_by_name
  ) VALUES (
    v_company_id, v_number, p_supplier_id, p_warehouse_id, COALESCE(p_date, current_date),
    NULLIF(trim(p_note), ''), auth.uid(), (SELECT full_name FROM public.users WHERE id = auth.uid())
  )
  RETURNING id INTO v_return_id;

  FOR v_item IN SELECT * FROM jsonb_array_elements(p_items)
  LOOP
    v_quantity := (v_item->>'quantity')::numeric;
    v_price := COALESCE((v_item->>'price')::numeric, 0);
    IF v_quantity IS NULL OR v_quantity <= 0 THEN
      RAISE EXCEPTION 'Invalid quantity: %', v_item;
    END IF;
    IF v_price < 0 THEN
      RAISE EXCEPTION 'Invalid price: %', v_item;
    END IF;

    SELECT * INTO v_src
    FROM public.product_sizes
    WHERE id = (v_item->>'product_size_id')::uuid
      AND company_id = v_company_id
      AND warehouse_id = p_warehouse_id
    FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Invalid product_size_id: %', v_item->>'product_size_id';
    END IF;
    IF v_src.stock < v_quantity THEN
      RAISE EXCEPTION 'Insufficient stock for product_size %', v_src.id;
    END IF;

    UPDATE public.product_sizes SET stock = stock - v_quantity, updated_at = now() WHERE id = v_src.id;

    SELECT name, category INTO v_product_name, v_category FROM public.products WHERE id = v_src.product_id;

    INSERT INTO public.supplier_return_items (
      company_id, return_id, product_size_id, product_id, product_name, category, size, color, quantity, price
    ) VALUES (
      v_company_id, v_return_id, v_src.id, v_src.product_id, COALESCE(v_product_name, '—'), v_category,
      v_src.size, v_src.color, v_quantity, v_price
    );
  END LOOP;

  RETURN v_return_id;
END;
$function$;

CREATE OR REPLACE FUNCTION public.delete_stock_in_entry(p_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_branch_id uuid;
  v_entry_type text;
  v_quantity numeric;
  v_product_size_id uuid;
  v_size_branch uuid;
  v_stock numeric;
BEGIN
  IF NOT public.has_permission('kirim') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;

  SELECT branch_id, entry_type, quantity, product_size_id
    INTO v_branch_id, v_entry_type, v_quantity, v_product_size_id
  FROM public.stock_in_entries
  WHERE id = p_id AND company_id = v_company_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  PERFORM public.assert_branch_access(v_branch_id);

  IF v_entry_type = 'return' THEN
    RAISE EXCEPTION 'kirim_return_locked';
  END IF;

  IF v_product_size_id IS NULL THEN
    RAISE EXCEPTION 'kirim_legacy_locked';
  END IF;

  SELECT branch_id, stock INTO v_size_branch, v_stock
  FROM public.product_sizes
  WHERE id = v_product_size_id AND company_id = v_company_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'kirim_legacy_locked';
  END IF;

  PERFORM public.assert_branch_access(v_size_branch);

  IF v_stock < v_quantity THEN
    RAISE EXCEPTION 'kirim_stock_used';
  END IF;

  UPDATE public.product_sizes
  SET stock = stock - v_quantity, updated_at = now()
  WHERE id = v_product_size_id AND company_id = v_company_id;

  DELETE FROM public.stock_in_entries
  WHERE id = p_id AND company_id = v_company_id;
END;
$function$;

CREATE OR REPLACE FUNCTION public.delete_stock_out_entry(p_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_entry_type text;
  v_branch_id uuid;
  v_quantity numeric;
  v_product_size_id uuid;
  v_size_branch uuid;
BEGIN
  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;

  SELECT entry_type, branch_id, quantity, product_size_id
  INTO v_entry_type, v_branch_id, v_quantity, v_product_size_id
  FROM public.stock_out_entries
  WHERE id = p_id AND company_id = v_company_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Entry not found';
  END IF;

  IF v_entry_type = 'brak' AND NOT public.has_permission('brak') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  IF v_entry_type IN ('manual', 'sale') AND NOT public.has_permission('chiqim') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  PERFORM public.assert_branch_access(v_branch_id);

  IF v_entry_type = 'sale' THEN
    RAISE EXCEPTION 'stockout_sale_locked';
  END IF;

  IF v_product_size_id IS NULL THEN
    RAISE EXCEPTION 'stockout_legacy_locked';
  END IF;

  SELECT branch_id INTO v_size_branch
  FROM public.product_sizes
  WHERE id = v_product_size_id AND company_id = v_company_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'stockout_legacy_locked';
  END IF;

  PERFORM public.assert_branch_access(v_size_branch);

  UPDATE public.product_sizes
  SET stock = stock + COALESCE(v_quantity, 0), updated_at = now()
  WHERE id = v_product_size_id AND company_id = v_company_id;

  DELETE FROM public.stock_out_entries
  WHERE id = p_id AND company_id = v_company_id;
END;
$function$;

DROP FUNCTION IF EXISTS public.increment_stock_count_item(uuid, uuid, integer);
CREATE OR REPLACE FUNCTION public.increment_stock_count_item(p_count_id uuid, p_product_size_id uuid, p_delta numeric DEFAULT 1)
 RETURNS numeric
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_count record;
  v_qty numeric;
BEGIN
  IF NOT public.has_permission('inventory') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;

  SELECT id, warehouse_id, status, branch_id INTO v_count
  FROM public.stock_counts
  WHERE id = p_count_id AND company_id = v_company_id
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Count not found';
  END IF;

  PERFORM public.assert_branch_access(v_count.branch_id);

  IF v_count.status <> 'draft' THEN
    RAISE EXCEPTION 'Count is not open';
  END IF;

  IF p_delta IS NULL THEN
    RAISE EXCEPTION 'Invalid quantity';
  END IF;

  IF p_product_size_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.product_sizes
    WHERE id = p_product_size_id
      AND company_id = v_company_id
      AND warehouse_id = v_count.warehouse_id
  ) THEN
    RAISE EXCEPTION 'Item not in this warehouse';
  END IF;

  INSERT INTO public.stock_count_items (company_id, count_id, product_size_id, counted_qty)
  VALUES (v_company_id, v_count.id, p_product_size_id, GREATEST(0, p_delta))
  ON CONFLICT (count_id, product_size_id) DO UPDATE
    SET counted_qty = GREATEST(0, public.stock_count_items.counted_qty + p_delta)
  RETURNING counted_qty INTO v_qty;

  RETURN v_qty;
END;
$function$;

DROP FUNCTION IF EXISTS public.set_stock_count_item(uuid, uuid, integer);
CREATE OR REPLACE FUNCTION public.set_stock_count_item(p_count_id uuid, p_product_size_id uuid, p_counted_qty numeric)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_count record;
BEGIN
  IF NOT public.has_permission('inventory') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;

  SELECT id, warehouse_id, status, branch_id INTO v_count
  FROM public.stock_counts
  WHERE id = p_count_id AND company_id = v_company_id
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Count not found';
  END IF;

  PERFORM public.assert_branch_access(v_count.branch_id);

  IF v_count.status <> 'draft' THEN
    RAISE EXCEPTION 'Count is not open';
  END IF;

  -- NULL = return the variant to "not counted". Only company ownership is
  -- checked here (not the warehouse), so a line whose variant was moved to
  -- another warehouse after being counted can still be removed.
  IF p_counted_qty IS NULL THEN
    DELETE FROM public.stock_count_items
    WHERE count_id = v_count.id
      AND product_size_id = p_product_size_id
      AND company_id = v_company_id;
    RETURN;
  END IF;

  IF p_counted_qty < 0 THEN
    RAISE EXCEPTION 'Invalid quantity';
  END IF;

  IF p_product_size_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.product_sizes
    WHERE id = p_product_size_id
      AND company_id = v_company_id
      AND warehouse_id = v_count.warehouse_id
  ) THEN
    RAISE EXCEPTION 'Item not in this warehouse';
  END IF;

  INSERT INTO public.stock_count_items (company_id, count_id, product_size_id, counted_qty)
  VALUES (v_company_id, v_count.id, p_product_size_id, p_counted_qty)
  ON CONFLICT (count_id, product_size_id) DO UPDATE
    SET counted_qty = EXCLUDED.counted_qty;
END;
$function$;

CREATE OR REPLACE FUNCTION public.return_items(p_transaction_id uuid, p_items jsonb, p_reason text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_txn_status text;
  v_txn_branch uuid;
  v_return_id uuid;
  v_item jsonb;
  v_transaction_item_id uuid;
  v_quantity numeric;
  v_ti RECORD;
  v_size text;
  v_category text;
  v_refund_amount numeric;
  v_fully_returned boolean;
BEGIN
  IF NOT public.has_permission('pos') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;

  IF p_reason IS NULL OR trim(p_reason) = '' THEN
    RAISE EXCEPTION 'Reason is required';
  END IF;

  IF p_items IS NULL OR jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'No items to return';
  END IF;

  SELECT status, branch_id INTO v_txn_status, v_txn_branch
  FROM public.transactions
  WHERE id = p_transaction_id AND company_id = v_company_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Transaction not found';
  END IF;

  PERFORM public.assert_branch_access(v_txn_branch);

  IF v_txn_status != 'completed' THEN
    RAISE EXCEPTION 'Only a completed transaction can be returned';
  END IF;

  INSERT INTO public.returns (company_id, branch_id, transaction_id, created_by, reason)
  VALUES (v_company_id, v_txn_branch, p_transaction_id, auth.uid(), trim(p_reason))
  RETURNING id INTO v_return_id;

  FOR v_item IN SELECT * FROM jsonb_array_elements(p_items)
  LOOP
    v_transaction_item_id := NULLIF(v_item->>'transaction_item_id', '')::uuid;
    v_quantity := (v_item->>'quantity')::numeric;

    IF v_transaction_item_id IS NULL OR v_quantity IS NULL OR v_quantity <= 0 THEN
      RAISE EXCEPTION 'Invalid return line: %', v_item;
    END IF;

    SELECT id, product_id, product_name, quantity AS sold_quantity,
           returned_quantity, price, product_size_id
    INTO v_ti
    FROM public.transaction_items
    WHERE id = v_transaction_item_id
      AND transaction_id = p_transaction_id
      AND company_id = v_company_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Transaction item not found: %', v_transaction_item_id;
    END IF;

    IF v_ti.product_size_id IS NULL THEN
      RAISE EXCEPTION 'Item % has no recorded variant and cannot be returned', v_ti.product_name;
    END IF;

    IF (v_ti.returned_quantity + v_quantity) > v_ti.sold_quantity THEN
      RAISE EXCEPTION 'Return quantity for % exceeds sold quantity (sold %, already returned %, requested %)',
        v_ti.product_name, v_ti.sold_quantity, v_ti.returned_quantity, v_quantity
        USING ERRCODE = 'P0001';
    END IF;

    v_refund_amount := v_ti.price * v_quantity;

    SELECT ps.size, p.category INTO v_size, v_category
    FROM public.product_sizes ps
    JOIN public.products p ON p.id = ps.product_id
    WHERE ps.id = v_ti.product_size_id;

    INSERT INTO public.return_items (
      return_id, transaction_item_id, product_size_id, quantity, refund_amount
    ) VALUES (
      v_return_id, v_transaction_item_id, v_ti.product_size_id, v_quantity, v_refund_amount
    );

    INSERT INTO public.stock_in_entries (
      company_id, product_id, product_name, category, size,
      quantity, unit_price, purchase_price, total_amount, date, note,
      entry_type, product_size_id
    ) VALUES (
      v_company_id, v_ti.product_id, v_ti.product_name, v_category, v_size,
      v_quantity, v_ti.price, v_ti.price, v_ti.price * v_quantity, current_date,
      trim(p_reason), 'return', v_ti.product_size_id
    );

    UPDATE public.product_sizes
    SET stock = stock + v_quantity, updated_at = now()
    WHERE id = v_ti.product_size_id AND company_id = v_company_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'product_sizes row not found for %', v_ti.product_size_id;
    END IF;

    UPDATE public.transaction_items
    SET returned_quantity = returned_quantity + v_quantity
    WHERE id = v_transaction_item_id;
  END LOOP;

  SELECT NOT EXISTS (
    SELECT 1 FROM public.transaction_items
    WHERE transaction_id = p_transaction_id AND returned_quantity < quantity
  ) INTO v_fully_returned;

  IF v_fully_returned THEN
    UPDATE public.transactions SET status = 'cancelled' WHERE id = p_transaction_id;
  END IF;

  RETURN v_return_id;
END;
$function$;

CREATE OR REPLACE FUNCTION public.sell_cart(p_items jsonb, p_customer_id uuid, p_payment jsonb)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_branch_id uuid;
  v_shift_id uuid;
  v_customer_branch uuid;
  v_transaction_id uuid;
  v_total_amount numeric := 0;      -- paid total BEFORE manual discount
  v_final_total numeric := 0;       -- charged total AFTER manual discount
  v_gift_amount numeric := 0;
  v_vip_discount_percent numeric := 0;
  v_manual_discount numeric := 0;
  v_item jsonb;
  v_line jsonb;
  v_lines jsonb := '[]'::jsonb;
  v_idx integer := 0;
  v_absorb_idx integer := NULL;
  v_absorb_qty numeric := NULL;
  v_absorb_price numeric := NULL;
  v_others_total numeric := 0;
  v_product_size_id uuid;
  v_quantity numeric;
  v_is_gift boolean;
  v_promo_discount numeric;
  v_effective_discount numeric;
  v_list_price numeric;
  v_unit_price numeric;
  v_final_price numeric;
  v_line_total numeric;
  v_row RECORD;
  v_role text;
  v_max_gift_percent numeric;
  v_gift_staff_allowed boolean;
  v_price_list_id uuid;
  v_pl_price numeric;
BEGIN
  IF NOT public.has_permission('pos') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;

  IF p_items IS NULL OR jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'Cart is empty';
  END IF;

  v_manual_discount := COALESCE(NULLIF(p_payment->>'manual_discount', '')::numeric, 0);
  IF v_manual_discount < 0 OR v_manual_discount = 'NaN'::numeric THEN
    RAISE EXCEPTION 'invalid_discount';
  END IF;
  v_manual_discount := round(v_manual_discount, 2);

  -- Branch of this sale ('branch_forbidden' if not allowed / inactive).
  v_branch_id := public.resolve_branch_id(NULLIF(p_payment->>'branch_id', '')::uuid);

  v_shift_id := NULLIF(p_payment->>'shift_id', '')::uuid;
  IF v_shift_id IS NOT NULL THEN
    PERFORM 1
    FROM public.shifts s
    WHERE s.id = v_shift_id
      AND s.company_id = v_company_id
      AND s.branch_id = v_branch_id
      AND s.status = 'active'
      AND s.cashier_id = auth.uid()
    FOR SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'invalid_shift';
    END IF;
  END IF;

  IF p_customer_id IS NOT NULL THEN
    SELECT COALESCE(vip_discount_percent, 0), price_list_id, branch_id
      INTO v_vip_discount_percent, v_price_list_id, v_customer_branch
    FROM public.customers
    WHERE id = p_customer_id AND company_id = v_company_id
    FOR NO KEY UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Invalid customer_id for this company';
    END IF;

    IF v_customer_branch IS DISTINCT FROM v_branch_id THEN
      RAISE EXCEPTION 'customer_wrong_branch';
    END IF;
  END IF;

  -- ── Pass 1: lock, validate and price every line (no writes) ──────────
  FOR v_item IN SELECT * FROM jsonb_array_elements(p_items)
  LOOP
    v_product_size_id := NULLIF(v_item->>'product_size_id', '')::uuid;
    v_quantity := (v_item->>'quantity')::numeric;
    v_is_gift := COALESCE((v_item->>'is_gift')::boolean, false);

    IF v_product_size_id IS NULL OR v_quantity IS NULL OR v_quantity <= 0 THEN
      RAISE EXCEPTION 'Invalid cart line: %', v_item;
    END IF;

    SELECT
      ps.id, ps.product_id, ps.size, ps.color, ps.selling_price,
      ps.purchase_price, ps.branch_id, p.price AS product_price, p.category,
      p.name AS product_name
    INTO v_row
    FROM public.product_sizes ps
    JOIN public.products p ON p.id = ps.product_id AND p.company_id = v_company_id
    WHERE ps.id = v_product_size_id AND ps.company_id = v_company_id
    FOR UPDATE OF ps;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Invalid product_size_id % for this company', v_product_size_id;
    END IF;

    IF v_row.branch_id IS DISTINCT FROM v_branch_id THEN
      RAISE EXCEPTION 'wrong_branch';
    END IF;

    v_list_price := CASE WHEN v_row.selling_price > 0 THEN v_row.selling_price ELSE v_row.product_price END;

    -- Customer's price list (e.g. wholesale) replaces the retail price and
    -- is final: promotions / VIP discounts do not stack on top of it.
    v_pl_price := NULL;
    IF v_price_list_id IS NOT NULL THEN
      v_pl_price := public.price_list_price(v_price_list_id, v_product_size_id);
      IF v_pl_price IS NOT NULL THEN
        v_list_price := v_pl_price;
      END IF;
    END IF;

    IF v_is_gift THEN
      v_effective_discount := 100;
      v_unit_price := 0;
      v_gift_amount := v_gift_amount + v_list_price * v_quantity;
    ELSIF v_pl_price IS NOT NULL THEN
      v_effective_discount := 0;
      v_unit_price := round(v_list_price, 2);
    ELSE
      v_promo_discount := public.get_best_promotion_discount(v_product_size_id, current_date);
      v_effective_discount := GREATEST(v_promo_discount, v_vip_discount_percent, 0);
      v_unit_price := round(v_list_price * (1 - v_effective_discount / 100), 2);
    END IF;

    v_total_amount := v_total_amount + v_unit_price * v_quantity;

    -- Absorbing line for the discount rounding remainder: the non-gift,
    -- non-zero-priced line with the smallest quantity (ties -> later line).
    IF NOT v_is_gift AND v_unit_price > 0
       AND (v_absorb_qty IS NULL OR v_quantity <= v_absorb_qty) THEN
      v_absorb_idx := v_idx;
      v_absorb_qty := v_quantity;
    END IF;

    v_lines := v_lines || jsonb_build_array(jsonb_build_object(
      'product_size_id', v_product_size_id,
      'product_id', v_row.product_id,
      'product_name', v_row.product_name,
      'category', v_row.category,
      'size', v_row.size,
      'color', v_row.color,
      'purchase_price', COALESCE(v_row.purchase_price, 0),
      'quantity', v_quantity,
      'is_gift', v_is_gift,
      'list_price', v_list_price,
      'effective_discount', v_effective_discount,
      'unit_price', v_unit_price
    ));
    v_idx := v_idx + 1;
  END LOOP;

  -- Gift rules: who may give, and how much relative to the paid total.
  -- Deliberately measured against the PRE-discount paid total.
  IF v_gift_amount > 0 THEN
    SELECT role INTO v_role FROM public.users WHERE id = auth.uid();
    SELECT max_gift_percent, gift_staff_allowed
      INTO v_max_gift_percent, v_gift_staff_allowed
    FROM public.companies WHERE id = v_company_id;

    IF v_role IS NULL OR (v_role = 'staff' AND NOT COALESCE(v_gift_staff_allowed, false)) THEN
      RAISE EXCEPTION 'gift_forbidden';
    END IF;

    IF v_total_amount <= 0 THEN
      RAISE EXCEPTION 'gift_requires_paid_item';
    END IF;

    IF v_gift_amount > round(v_total_amount * COALESCE(v_max_gift_percent, 0) / 100, 2) THEN
      RAISE EXCEPTION 'gift_limit_exceeded: max % %%', COALESCE(v_max_gift_percent, 0);
    END IF;
  END IF;

  -- Manual discount: no role limit, only "not more than the paid total".
  IF v_manual_discount > v_total_amount THEN
    RAISE EXCEPTION 'discount_exceeds_total';
  END IF;

  -- Discounted price for the absorbing line = whatever remains of the
  -- target total after every other line has been scaled + rounded.
  IF v_manual_discount > 0 THEN
    v_idx := 0;
    FOR v_line IN SELECT value FROM jsonb_array_elements(v_lines)
    LOOP
      IF NOT (v_line->>'is_gift')::boolean AND v_idx IS DISTINCT FROM v_absorb_idx THEN
        v_others_total := v_others_total
          + round((v_line->>'unit_price')::numeric * (v_total_amount - v_manual_discount) / v_total_amount, 2)
            * (v_line->>'quantity')::numeric;
      END IF;
      v_idx := v_idx + 1;
    END LOOP;

    v_line := v_lines->v_absorb_idx;
    v_absorb_price := GREATEST(0, LEAST(
      (v_line->>'unit_price')::numeric,
      round(((v_total_amount - v_manual_discount) - v_others_total) / v_absorb_qty, 2)
    ));
  END IF;

  -- ── Pass 2: write ─────────────────────────────────────────────────────
  INSERT INTO public.transactions (
    company_id, branch_id, customer_id, customer_name, total_amount, date,
    payment_method, status, shift_id, cashier_id, cashier_name
  ) VALUES (
    v_company_id,
    v_branch_id,
    p_customer_id,
    p_payment->>'customer_name',
    0,
    COALESCE((p_payment->>'date')::date, current_date),
    p_payment->>'payment_method',
    'completed',
    v_shift_id,
    NULLIF(p_payment->>'cashier_id', '')::uuid,
    p_payment->>'cashier_name'
  )
  RETURNING id INTO v_transaction_id;

  v_idx := 0;
  FOR v_line IN SELECT value FROM jsonb_array_elements(v_lines)
  LOOP
    v_product_size_id := (v_line->>'product_size_id')::uuid;
    v_quantity := (v_line->>'quantity')::numeric;
    v_is_gift := (v_line->>'is_gift')::boolean;
    v_unit_price := (v_line->>'unit_price')::numeric;

    IF v_is_gift THEN
      v_final_price := 0;
    ELSIF v_manual_discount = 0 THEN
      v_final_price := v_unit_price;
    ELSIF v_idx = v_absorb_idx THEN
      v_final_price := v_absorb_price;
    ELSE
      v_final_price := round(v_unit_price * (v_total_amount - v_manual_discount) / v_total_amount, 2);
    END IF;

    v_line_total := v_final_price * v_quantity;
    v_final_total := v_final_total + v_line_total;

    INSERT INTO public.transaction_items (
      company_id, transaction_id, product_id, product_name, quantity, price,
      purchase_price, product_size_id, discount_percent, list_price, is_gift
    ) VALUES (
      v_company_id, v_transaction_id,
      (v_line->>'product_id')::uuid,
      v_line->>'product_name',
      v_quantity,
      v_final_price,
      (v_line->>'purchase_price')::numeric,
      v_product_size_id,
      (v_line->>'effective_discount')::numeric,
      (v_line->>'list_price')::numeric,
      v_is_gift
    );

    INSERT INTO public.stock_out_entries (
      company_id, branch_id, product_id, product_name, category, size, color,
      quantity, sell_price, total_amount, product_size_id,
      customer_id, customer_name, payment_method, date, note, entry_type
    ) VALUES (
      v_company_id,
      v_branch_id,
      (v_line->>'product_id')::uuid,
      v_line->>'product_name',
      v_line->>'category',
      v_line->>'size',
      v_line->>'color',
      v_quantity,
      v_final_price,
      v_line_total,
      v_product_size_id,
      p_customer_id,
      p_payment->>'customer_name',
      p_payment->>'payment_method',
      COALESCE((p_payment->>'date')::date, current_date),
      CASE WHEN v_is_gift THEN 'Sovg''a' ELSE '' END,
      'sale'
    );

    UPDATE public.product_sizes
    SET stock = stock - v_quantity, updated_at = now()
    WHERE id = v_product_size_id
      AND company_id = v_company_id
      AND stock >= v_quantity;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Insufficient stock for product_size %', v_product_size_id
        USING ERRCODE = 'P0001';
    END IF;

    v_idx := v_idx + 1;
  END LOOP;

  UPDATE public.transactions
  SET total_amount = v_final_total,
      gift_amount = v_gift_amount,
      manual_discount = v_total_amount - v_final_total
  WHERE id = v_transaction_id AND company_id = v_company_id;

  IF p_customer_id IS NOT NULL THEN
    PERFORM public.earn_loyalty(p_customer_id, v_transaction_id, v_final_total);
  END IF;

  RETURN v_transaction_id;
END;
$function$;

CREATE OR REPLACE FUNCTION public.stock_in(p_entries jsonb)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_entry jsonb;
  v_entry_type text;
  v_quantity numeric;
  v_purchase_price numeric;
  v_selling_price numeric;
  v_color text;
  v_product_id uuid;
  v_warehouse_id uuid;
  v_warehouse_branch uuid;
  v_product_size_id uuid;
  v_current_barcode text;
  v_sibling_barcode text;
  v_generated_barcode text;
  v_supplier_id uuid;
  v_supplier_name text;
BEGIN
  IF NOT public.has_permission('kirim') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;

  IF p_entries IS NULL OR jsonb_array_length(p_entries) = 0 THEN
    RAISE EXCEPTION 'No entries to record';
  END IF;

  FOR v_entry IN SELECT * FROM jsonb_array_elements(p_entries)
  LOOP
    v_entry_type := COALESCE(NULLIF(v_entry->>'entry_type', ''), 'purchase');
    IF v_entry_type NOT IN ('purchase', 'opening') THEN
      RAISE EXCEPTION 'Invalid entry_type';
    END IF;

    v_quantity := (v_entry->>'quantity')::numeric;
    v_purchase_price := COALESCE((v_entry->>'purchase_price')::numeric, 0);
    v_selling_price := COALESCE((v_entry->>'selling_price')::numeric, 0);
    v_color := COALESCE(v_entry->>'color', '');
    v_product_id := (v_entry->>'product_id')::uuid;
    v_warehouse_id := NULLIF(v_entry->>'warehouse_id', '')::uuid;

    IF v_entry_type = 'opening' THEN
      -- Opening stock is not a purchase: never attributed to a supplier.
      v_supplier_id := NULL;
      v_supplier_name := '';
    ELSE
      v_supplier_id := NULLIF(v_entry->>'supplier_id', '')::uuid;
      v_supplier_name := v_entry->>'supplier';
    END IF;

    IF v_quantity IS NULL OR v_quantity <= 0 THEN
      RAISE EXCEPTION 'Invalid stock-in quantity: %', v_entry;
    END IF;

    v_warehouse_branch := NULL;
    IF v_warehouse_id IS NOT NULL THEN
      SELECT w.branch_id INTO v_warehouse_branch
      FROM public.warehouses w
      WHERE w.id = v_warehouse_id AND w.company_id = v_company_id
      FOR KEY SHARE;
    END IF;
    IF v_warehouse_branch IS NULL THEN
      RAISE EXCEPTION 'Invalid warehouse';
    END IF;

    PERFORM public.assert_branch_access(v_warehouse_branch);

    IF v_product_id IS NULL OR NOT EXISTS (
      SELECT 1 FROM public.products WHERE id = v_product_id AND company_id = v_company_id
    ) THEN
      RAISE EXCEPTION 'Invalid product';
    END IF;

    IF v_supplier_id IS NOT NULL THEN
      SELECT name INTO v_supplier_name
      FROM public.suppliers WHERE id = v_supplier_id AND company_id = v_company_id;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'Invalid supplier';
      END IF;
    END IF;

    INSERT INTO public.product_sizes (
      company_id, product_id, size, color, stock, warehouse_id,
      purchase_price, selling_price, updated_at
    ) VALUES (
      v_company_id, v_product_id, v_entry->>'size', v_color, v_quantity, v_warehouse_id,
      v_purchase_price, v_selling_price, now()
    )
    ON CONFLICT (company_id, product_id, size, color, warehouse_id) DO UPDATE
      SET stock = public.product_sizes.stock + excluded.stock,
          purchase_price = excluded.purchase_price,
          selling_price = excluded.selling_price,
          updated_at = now()
    RETURNING id, barcode INTO v_product_size_id, v_current_barcode;

    -- One price per variant across the warehouses OF THIS BRANCH.
    UPDATE public.product_sizes
    SET purchase_price = v_purchase_price, selling_price = v_selling_price, updated_at = now()
    WHERE company_id = v_company_id AND product_id = v_product_id
      AND size = v_entry->>'size' AND color = v_color AND id <> v_product_size_id
      AND branch_id = v_warehouse_branch;

    IF v_current_barcode IS NULL OR v_current_barcode = '' THEN
      SELECT barcode INTO v_sibling_barcode
      FROM public.product_sizes
      WHERE company_id = v_company_id AND product_id = v_product_id
        AND size = v_entry->>'size' AND color = v_color AND id <> v_product_size_id
        AND barcode IS NOT NULL AND barcode <> ''
      LIMIT 1;

      v_generated_barcode := COALESCE(
        v_sibling_barcode,
        lpad(extract(epoch FROM now())::bigint::text, 13, '0') || lpad(v_product_size_id::text, 4, '0')
      );
      UPDATE public.product_sizes
      SET barcode = v_generated_barcode
      WHERE id = v_product_size_id AND (barcode IS NULL OR barcode = '');
    END IF;

    INSERT INTO public.stock_in_entries (
      company_id, branch_id, product_id, product_name, category, size, color,
      quantity, unit_price, purchase_price, selling_price, total_amount,
      supplier, supplier_id, date, note, product_size_id, entry_type
    ) VALUES (
      v_company_id,
      v_warehouse_branch,
      v_product_id,
      v_entry->>'product_name',
      v_entry->>'category',
      v_entry->>'size',
      v_color,
      v_quantity,
      v_purchase_price,
      v_purchase_price,
      v_selling_price,
      v_purchase_price * v_quantity,
      v_supplier_name,
      v_supplier_id,
      COALESCE((v_entry->>'date')::date, current_date),
      v_entry->>'note',
      v_product_size_id,
      v_entry_type
    );
  END LOOP;
END;
$function$;

CREATE OR REPLACE FUNCTION public.stock_out(p_entries jsonb, p_entry_type text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_entry jsonb;
  v_product_size_id uuid;
  v_quantity numeric;
  v_sell_price numeric;
  v_color text;
  v_size_branch uuid;
  v_kind text;
BEGIN
  IF p_entry_type NOT IN ('sale', 'brak', 'manual') THEN
    RAISE EXCEPTION 'Invalid entry_type: %', p_entry_type;
  END IF;

  IF p_entry_type = 'manual' AND NOT public.has_permission('chiqim') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  IF p_entry_type = 'brak' AND NOT public.has_permission('brak') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  IF p_entry_type = 'sale' AND NOT public.has_permission('pos') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;

  IF p_entries IS NULL OR jsonb_array_length(p_entries) = 0 THEN
    RAISE EXCEPTION 'No entries to record';
  END IF;

  FOR v_entry IN SELECT * FROM jsonb_array_elements(p_entries)
  LOOP
    v_product_size_id := NULLIF(v_entry->>'product_size_id', '')::uuid;
    v_quantity := (v_entry->>'quantity')::numeric;
    v_sell_price := COALESCE((v_entry->>'sell_price')::numeric, 0);

    IF v_product_size_id IS NULL OR v_quantity IS NULL OR v_quantity <= 0 THEN
      RAISE EXCEPTION 'Invalid stock-out entry: %', v_entry;
    END IF;

    v_kind := CASE
      WHEN p_entry_type <> 'brak' THEN NULL
      WHEN v_entry->>'writeoff_kind' = 'tester' THEN 'tester'
      ELSE 'brak'
    END;

    v_color := NULL;
    v_size_branch := NULL;
    SELECT color, branch_id INTO v_color, v_size_branch
    FROM public.product_sizes
    WHERE id = v_product_size_id AND company_id = v_company_id
    FOR UPDATE;

    IF FOUND THEN
      PERFORM public.assert_branch_access(v_size_branch);
    END IF;

    INSERT INTO public.stock_out_entries (
      company_id, product_id, product_name, category, size, color,
      quantity, sell_price, total_amount, customer_id, customer_name,
      payment_method, date, note, entry_type, product_size_id, writeoff_kind
    ) VALUES (
      v_company_id,
      NULLIF(v_entry->>'product_id', '')::uuid,
      v_entry->>'product_name',
      v_entry->>'category',
      v_entry->>'size',
      COALESCE(v_color, ''),
      v_quantity,
      v_sell_price,
      v_sell_price * v_quantity,
      NULLIF(v_entry->>'customer_id', '')::uuid,
      v_entry->>'customer_name',
      v_entry->>'payment_method',
      COALESCE((v_entry->>'date')::date, current_date),
      v_entry->>'note',
      p_entry_type,
      v_product_size_id,
      v_kind
    );

    UPDATE public.product_sizes
    SET stock = stock - v_quantity, updated_at = now()
    WHERE id = v_product_size_id
      AND company_id = v_company_id
      AND stock >= v_quantity;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Insufficient stock for product_size %', v_product_size_id
        USING ERRCODE = 'P0001';
    END IF;
  END LOOP;
END;
$function$;

GRANT EXECUTE ON FUNCTION public.increment_stock_count_item(uuid, uuid, numeric) TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.set_stock_count_item(uuid, uuid, numeric) TO anon, authenticated, service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;
