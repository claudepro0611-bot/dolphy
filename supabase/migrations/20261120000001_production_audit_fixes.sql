-- Production audit fixes (20.11.2026). Full audit: money, stock, costing.
--  #2 manual return capped for staff by what the customer bought
--  #5 credit limit enforced server-side for staff (credit_limit > 0)
--  #6 staff cannot sell below lot cost
--  #7 return cannot be dated before its sale
--  #8 backdated cash outflow checked against the running balance from its date
--  #11 cancelling (reversal) never blocked by insufficient_funds
--  supplier payment: Tashkent default date; over-debt rule for staff w/o approvals
--  approvals: approved document keeps the requester as created_by
--  #10 stock count compares with stock at the count date
--  #11 backdated documents cannot consume lots received later
--  #3 price correction revalues transferred / returned descendant lots
--  #4 unit change keeps the exact lot value
--  #1 unit_changed guard on every reversal path; overhead rows of a cancelled
--     production removed; production / write-off share-lock input items.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION public.prod_create_manual_return(p_data jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_user_name text;
  v_txt text;
  v_day date;
  v_doc_date timestamptz;
  v_biz date;
  v_customer_id uuid;
  v_vat_payer boolean;
  v_wh uuid;
  v_reason text;
  v_note text;
  v_vat_rate numeric;
  v_line jsonb;
  v_item_ids uuid[] := '{}';
  v_qtys numeric[] := '{}';
  v_prices numeric[] := '{}';
  v_discs numeric[] := '{}';
  v_restocks boolean[] := '{}';
  v_expiries date[] := '{}';
  v_amounts numeric[] := '{}';
  v_vats numeric[] := '{}';
  v_ucosts numeric[] := '{}';
  v_costs numeric[] := '{}';
  v_restock_items uuid[] := '{}';
  v_any_restock boolean := false;
  v_item_id uuid;
  v_qty numeric;
  v_price numeric;
  v_disc numeric;
  v_restock boolean;
  v_expiry date;
  v_amount numeric;
  v_vat numeric;
  v_ucost numeric;
  v_latest record;
  v_subtotal numeric := 0;
  v_vat_total numeric := 0;
  v_cost_total numeric := 0;
  v_loss numeric := 0;
  v_new_lot uuid;
  v_lots jsonb;
  v_id uuid;
  v_number integer;
  i integer;
  v_cap_price numeric;
  v_sold numeric;
  v_ret numeric;
BEGIN
  PERFORM public.assert_business_type('production');
  IF NOT public.has_permission('prod_sales') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  IF p_data IS NULL OR jsonb_typeof(p_data) <> 'object' THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  -- ── Header ───────────────────────────────────────────────────────────
  v_txt := public.prod_jtext(p_data, 'doc_date', 64);
  IF v_txt IS NULL THEN
    v_doc_date := now();
  ELSIF v_txt ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN
    BEGIN
      v_day := v_txt::date;
    EXCEPTION WHEN OTHERS THEN
      RAISE EXCEPTION 'invalid_input';
    END;
    v_doc_date := CASE WHEN v_day = public.prod_biz_date(now()) THEN now()
                       ELSE public.prod_day_start(v_day) + interval '12 hours' END;
  ELSE
    v_doc_date := public.prod_jts(p_data, 'doc_date');
  END IF;
  v_biz := public.prod_biz_date(v_doc_date);

  v_customer_id := public.prod_juuid(p_data, 'customer_id');
  v_wh := public.prod_juuid(p_data, 'warehouse_id');
  v_reason := public.prod_jtext(p_data, 'reason', 200);
  v_note := public.prod_jtext(p_data, 'note', 500);
  v_vat_rate := public.prod_jnum(p_data, 'vat_rate', 2);
  v_id := gen_random_uuid();

  IF v_customer_id IS NULL OR v_wh IS NULL
     OR (v_vat_rate IS NOT NULL AND v_vat_rate NOT BETWEEN 0 AND 100) THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;
  IF jsonb_typeof(p_data->'lines') IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;
  IF jsonb_array_length(p_data->'lines') NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  -- ── Lines: parse ─────────────────────────────────────────────────────
  FOR v_line IN SELECT * FROM jsonb_array_elements(p_data->'lines')
  LOOP
    IF jsonb_typeof(v_line) IS DISTINCT FROM 'object' THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;
    v_item_id := public.prod_juuid(v_line, 'item_id');
    v_qty := public.prod_jnum(v_line, 'qty', 3);
    v_price := public.prod_jnum(v_line, 'price', 2);
    v_disc := COALESCE(public.prod_jnum(v_line, 'discount_pct', 2), 0);
    v_restock := COALESCE(public.prod_jbool(v_line, 'restock'), true);
    IF v_item_id IS NULL OR v_qty IS NULL OR v_qty <= 0
       OR v_price IS NULL OR v_price < 0
       OR v_disc NOT BETWEEN 0 AND 100 THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;
    v_txt := public.prod_jtext(v_line, 'expiry_date', 10);
    v_expiry := NULL;
    IF v_txt IS NOT NULL THEN
      IF v_txt !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN
        RAISE EXCEPTION 'invalid_input' USING DETAIL = 'expiry_date';
      END IF;
      BEGIN
        v_expiry := v_txt::date;
      EXCEPTION WHEN OTHERS THEN
        RAISE EXCEPTION 'invalid_input' USING DETAIL = 'expiry_date';
      END;
    END IF;

    v_amount := round(v_qty * v_price * (1 - v_disc / 100), 2);
    v_item_ids := v_item_ids || v_item_id;
    v_qtys := v_qtys || v_qty;
    v_prices := v_prices || v_price;
    v_discs := v_discs || v_disc;
    v_restocks := v_restocks || v_restock;
    v_expiries := array_append(v_expiries, v_expiry);
    v_amounts := v_amounts || v_amount;
    v_any_restock := v_any_restock OR v_restock;
    IF v_restock THEN
      v_restock_items := v_restock_items || v_item_id;
    END IF;
  END LOOP;

  -- Closed period / future date / backdate approval (rule 'backdate').
  PERFORM public.prod_assert_date(v_company_id, v_biz, 'create', p_data, 'prod_sale_returns', v_id);

  -- ── Customer (row lock first, as prod_create_sale) ───────────────────
  SELECT c.vat_payer INTO v_vat_payer
  FROM public.prod_customers c
  WHERE c.id = v_customer_id AND c.company_id = v_company_id
  FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not_found';
  END IF;
  v_vat_rate := COALESCE(v_vat_rate, CASE WHEN v_vat_payer THEN 12 ELSE 0 END);

  -- Audit 20.11 (#2): a manual return has no sale link, so for staff it is
  -- capped by what this customer actually bought: net price <= the highest
  -- net price sold to the customer, qty <= sold - already returned.
  IF COALESCE(public.prod_ctl_role(), '') NOT IN ('owner', 'admin') THEN
    FOR i IN 1 .. cardinality(v_item_ids)
    LOOP
      SELECT max(si.amount / si.qty), COALESCE(sum(si.qty), 0) INTO v_cap_price, v_sold
      FROM public.prod_sale_items si
      JOIN public.prod_sales s ON s.id = si.sale_id AND s.company_id = si.company_id
      WHERE si.company_id = v_company_id AND s.status = 'posted'
        AND s.customer_id = v_customer_id AND si.item_id = v_item_ids[i] AND si.qty > 0;
      SELECT COALESCE(sum(ri.qty), 0) INTO v_ret
      FROM public.prod_sale_return_items ri
      JOIN public.prod_sale_returns r ON r.id = ri.return_id AND r.company_id = ri.company_id
      WHERE ri.company_id = v_company_id AND r.status = 'posted'
        AND r.customer_id = v_customer_id AND ri.item_id = v_item_ids[i];
      IF v_cap_price IS NULL
         OR round(v_prices[i] * (1 - v_discs[i] / 100), 2) > round(v_cap_price, 2) + 0.01
         OR (SELECT sum(q) FROM unnest(v_item_ids, v_qtys) AS t(it, q) WHERE it = v_item_ids[i]) > v_sold - v_ret THEN
        RAISE EXCEPTION 'invalid_input' USING DETAIL = 'manual_return_cap';
      END IF;
    END LOOP;
  END IF;

  -- ── Warehouse (active only when something goes back to stock) ────────
  IF v_any_restock THEN
    PERFORM public.prod_require_warehouse(v_company_id, v_wh);
  ELSIF NOT EXISTS (SELECT 1 FROM public.prod_warehouses WHERE id = v_wh AND company_id = v_company_id) THEN
    RAISE EXCEPTION 'not_found';
  END IF;

  -- ── Items exist in this company ──────────────────────────────────────
  IF (SELECT count(*) FROM public.prod_items
      WHERE company_id = v_company_id AND id IN (SELECT DISTINCT unnest(v_item_ids)))
     <> (SELECT count(DISTINCT x) FROM unnest(v_item_ids) AS t(x)) THEN
    RAISE EXCEPTION 'not_found';
  END IF;

  -- Restocked items: share lock (no unit change while the lots are written).
  PERFORM public.prod_lock_items_share(v_company_id, v_restock_items);

  -- ── Plan: VAT, cost (server-derived) ─────────────────────────────────
  FOR i IN 1 .. cardinality(v_item_ids)
  LOOP
    v_vat := round(v_amounts[i] * v_vat_rate / 100, 2);

    -- weighted average cost of the item's lots that still hold stock
    SELECT round(sum(r.q * l.unit_cost) / sum(r.q), 2) INTO v_ucost
    FROM public.prod_lots l
    CROSS JOIN LATERAL (
      SELECT l.opening_qty + COALESCE((
        SELECT sum(m.qty) FROM public.prod_stock_movements m
        WHERE m.lot_id = l.id AND m.company_id = l.company_id
      ), 0) AS q
    ) r
    WHERE l.company_id = v_company_id AND l.item_id = v_item_ids[i] AND r.q > 0;

    SELECT l.unit_cost, l.expiry_date INTO v_latest
    FROM public.prod_lots l
    WHERE l.company_id = v_company_id AND l.item_id = v_item_ids[i]
    ORDER BY l.received_at DESC, l.created_at DESC, l.id DESC
    LIMIT 1;

    IF v_ucost IS NULL THEN
      v_ucost := v_latest.unit_cost;
    END IF;
    IF v_ucost IS NULL THEN
      SELECT it.standard_cost INTO v_ucost
      FROM public.prod_items it WHERE it.id = v_item_ids[i] AND it.company_id = v_company_id;
    END IF;
    v_ucost := GREATEST(COALESCE(v_ucost, 0), 0);
    IF v_expiries[i] IS NULL THEN
      v_expiries[i] := v_latest.expiry_date;
    END IF;

    v_vats := v_vats || v_vat;
    v_ucosts := v_ucosts || v_ucost;
    v_costs := v_costs || round(v_qtys[i] * v_ucost, 2);

    v_subtotal := v_subtotal + v_amounts[i];
    v_vat_total := v_vat_total + v_vat;
    v_cost_total := v_cost_total + v_costs[i];
    IF NOT v_restocks[i] THEN
      v_loss := v_loss + v_costs[i];
    END IF;
    IF v_amounts[i] + v_vat >= 1e12 OR v_subtotal + v_vat_total >= 1e12 OR v_cost_total >= 1e12 THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;
  END LOOP;

  -- ── Number (shared with sale returns) ────────────────────────────────
  PERFORM pg_advisory_xact_lock(hashtextextended('prod_sale_return_no:' || v_company_id::text, 0));
  SELECT COALESCE(max(number), 0) + 1 INTO v_number
  FROM public.prod_sale_returns WHERE company_id = v_company_id;

  SELECT full_name INTO v_user_name FROM public.users WHERE id = auth.uid();

  INSERT INTO public.prod_sale_returns (
    id, company_id, number, doc_date, sale_id, customer_id, warehouse_id, reason, note,
    subtotal, vat_amount, total, cost_total, loss_cost, status, created_by, created_by_name
  ) VALUES (
    v_id, v_company_id, v_number, v_doc_date, NULL, v_customer_id, v_wh, v_reason, v_note,
    v_subtotal, v_vat_total, v_subtotal + v_vat_total, v_cost_total, v_loss, 'posted', auth.uid(), v_user_name
  );

  -- ── Lines + restock lots ('prod_lot_no' is the last lock) ────────────
  FOR i IN 1 .. cardinality(v_item_ids)
  LOOP
    v_lots := '[]'::jsonb;
    IF v_restocks[i] THEN
      v_new_lot := public.prod_add_lot(
        v_company_id, v_wh, v_item_ids[i], v_qtys[i], v_ucosts[i],
        NULL, NULL, NULL, 'sale_return', v_id, NULL,
        v_expiries[i], v_doc_date, NULL
      );
      v_lots := jsonb_build_array(jsonb_build_object(
        'origin_lot_id', NULL, 'lot_id', v_new_lot, 'qty', v_qtys[i], 'unit_cost', v_ucosts[i]
      ));
    END IF;

    INSERT INTO public.prod_sale_return_items (
      company_id, return_id, sale_item_id, item_id, sort_order, qty, restock, price, discount_pct,
      amount, vat_amount, total, cost, lots
    ) VALUES (
      v_company_id, v_id, NULL, v_item_ids[i], i - 1, v_qtys[i], v_restocks[i], v_prices[i], v_discs[i],
      v_amounts[i], v_vats[i], v_amounts[i] + v_vats[i], v_costs[i], v_lots
    );
  END LOOP;

  RETURN jsonb_build_object(
    'id', v_id, 'number', v_number,
    'subtotal', v_subtotal, 'vat_amount', v_vat_total, 'total', v_subtotal + v_vat_total,
    'vat_rate', v_vat_rate, 'cost_total', v_cost_total, 'loss_cost', v_loss,
    'customer_id', v_customer_id,
    'balance_after', public.prod_customer_balance(v_company_id, v_customer_id)
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.prod_create_sale(p_data jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_user_name text;
  v_doc_date timestamptz;
  v_biz date;
  v_customer_id uuid;
  v_cust record;
  v_wh uuid;
  v_sale_list uuid;
  v_cust_list uuid;
  v_def_list uuid;
  v_list_active boolean;
  v_vat_rate numeric;
  v_vehicle text;
  v_driver text;
  v_note text;
  v_enforce boolean;
  v_line jsonb;
  v_item_ids uuid[] := '{}';
  v_qtys numeric[] := '{}';
  v_prices numeric[] := '{}';
  v_discs numeric[] := '{}';
  v_sources text[] := '{}';
  v_amounts numeric[] := '{}';
  v_vats numeric[] := '{}';
  v_picks jsonb[] := '{}';
  v_costs numeric[] := '{}';
  v_lots jsonb[] := '{}';
  v_item_id uuid;
  v_qty numeric;
  v_price numeric;
  v_disc numeric;
  v_source text;
  v_amount numeric;
  v_vat numeric;
  v_subtotal numeric := 0;
  v_vat_total numeric := 0;
  v_total numeric;
  v_cost_total numeric := 0;
  v_res jsonb;
  v_balance numeric;
  v_warning jsonb;
  v_due date;
  v_ctl jsonb;
  v_deviation boolean := false;
  v_id uuid;
  v_number integer;
  i integer;
  -- migration 21 (orders)
  v_order_id uuid;
  v_oi uuid;
  v_oi_ids uuid[] := '{}';
  v_ord record;
  v_order_status text;
  v_over jsonb := '[]'::jsonb;
BEGIN
  PERFORM public.assert_business_type('production');
  IF NOT public.has_permission('prod_sales') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  IF p_data IS NULL OR jsonb_typeof(p_data) <> 'object' THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  v_doc_date := COALESCE(public.prod_jts(p_data, 'doc_date'), now());
  v_biz := public.prod_biz_date(v_doc_date);
  v_customer_id := public.prod_juuid(p_data, 'customer_id');
  v_wh := public.prod_juuid(p_data, 'warehouse_id');
  v_sale_list := public.prod_juuid(p_data, 'price_list_id');
  v_vat_rate := COALESCE(public.prod_jnum(p_data, 'vat_rate', 2), 0);
  v_vehicle := public.prod_jtext(p_data, 'vehicle_no', 30);
  v_driver := public.prod_jtext(p_data, 'driver', 100);
  v_note := public.prod_jtext(p_data, 'note', 500);
  v_enforce := COALESCE(public.prod_jbool(p_data, 'enforce_credit_limit'), false);
  v_order_id := public.prod_juuid(p_data, 'order_id');
  v_id := gen_random_uuid();
  v_ctl := public.prod_ctl_ctx(p_data, v_biz, 'prod_sales');

  IF v_customer_id IS NULL OR v_wh IS NULL OR v_vat_rate NOT BETWEEN 0 AND 100 THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  IF jsonb_typeof(p_data->'items') IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;
  IF jsonb_array_length(p_data->'items') NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  PERFORM public.prod_assert_date(v_company_id, v_biz, 'create', p_data, 'prod_sales', v_id);

  -- Customer row lock first (see header "Credit limit" / lock order).
  SELECT c.name, c.is_active, c.price_list_id, c.credit_limit, c.payment_terms_days INTO v_cust
  FROM public.prod_customers c
  WHERE c.id = v_customer_id AND c.company_id = v_company_id
  FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not_found';
  END IF;
  IF NOT v_cust.is_active THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  PERFORM public.prod_require_warehouse(v_company_id, v_wh);

  -- Price lists of the resolution chain (inactive lists are skipped).
  IF v_sale_list IS NOT NULL THEN
    SELECT is_active INTO v_list_active
    FROM public.prod_price_lists WHERE id = v_sale_list AND company_id = v_company_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'not_found';
    END IF;
    IF NOT v_list_active THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;
  END IF;
  SELECT id INTO v_cust_list
  FROM public.prod_price_lists
  WHERE id = v_cust.price_list_id AND company_id = v_company_id AND is_active;
  SELECT id INTO v_def_list
  FROM public.prod_price_lists
  WHERE company_id = v_company_id AND is_default AND is_active;

  FOR v_line IN SELECT * FROM jsonb_array_elements(p_data->'items')
  LOOP
    v_item_id := public.prod_juuid(v_line, 'item_id');
    v_qty := public.prod_jnum(v_line, 'qty', 3);
    v_price := public.prod_jnum(v_line, 'price', 2);
    v_disc := COALESCE(public.prod_jnum(v_line, 'discount_pct', 2), 0);
    IF v_item_id IS NULL OR v_qty IS NULL OR v_qty <= 0
       OR (v_price IS NOT NULL AND v_price < 0)
       OR v_disc NOT BETWEEN 0 AND 100 THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;
    v_oi := public.prod_juuid(v_line, 'order_item_id');
    IF v_oi IS NOT NULL AND v_order_id IS NULL THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'order_id';
    END IF;
    v_oi_ids := array_append(v_oi_ids, v_oi);
    v_item_ids := v_item_ids || v_item_id;
    v_qtys := v_qtys || v_qty;
    v_prices := array_append(v_prices, v_price);
    v_discs := v_discs || v_disc;
    v_picks := array_append(v_picks, v_line->'lots');
  END LOOP;

  IF (SELECT count(*) FROM public.prod_items
      WHERE company_id = v_company_id AND id IN (SELECT DISTINCT unnest(v_item_ids)))
     <> (SELECT count(DISTINCT x) FROM unnest(v_item_ids) AS t(x)) THEN
    RAISE EXCEPTION 'not_found';
  END IF;

  -- Prices + amounts (server-side; see 15 header "Pricing").
  FOR i IN 1 .. cardinality(v_item_ids)
  LOOP
    v_price := v_prices[i];
    v_source := 'manual';
    IF v_price IS NULL AND v_sale_list IS NOT NULL THEN
      SELECT price INTO v_price FROM public.prod_price_list_items
      WHERE price_list_id = v_sale_list AND company_id = v_company_id AND item_id = v_item_ids[i];
      v_source := 'sale_list';
    END IF;
    IF v_price IS NULL AND v_cust_list IS NOT NULL THEN
      SELECT price INTO v_price FROM public.prod_price_list_items
      WHERE price_list_id = v_cust_list AND company_id = v_company_id AND item_id = v_item_ids[i];
      v_source := 'customer_list';
    END IF;
    IF v_price IS NULL AND v_def_list IS NOT NULL THEN
      SELECT price INTO v_price FROM public.prod_price_list_items
      WHERE price_list_id = v_def_list AND company_id = v_company_id AND item_id = v_item_ids[i];
      v_source := 'default_list';
    END IF;
    IF v_price IS NULL THEN
      SELECT sale_price INTO v_price FROM public.prod_items
      WHERE id = v_item_ids[i] AND company_id = v_company_id;
      v_source := 'item';
    END IF;
    IF v_price IS NULL THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'no_price';
    END IF;

    v_amount := round(v_qtys[i] * v_price * (1 - v_discs[i] / 100), 2);
    v_vat := round(v_amount * v_vat_rate / 100, 2);
    v_subtotal := v_subtotal + v_amount;
    v_vat_total := v_vat_total + v_vat;
    IF v_amount + v_vat >= 1e12 OR v_subtotal + v_vat_total >= 1e12 THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;
    v_prices[i] := v_price;
    v_sources := v_sources || v_source;
    v_amounts := v_amounts || v_amount;
    v_vats := v_vats || v_vat;
  END LOOP;
  v_total := v_subtotal + v_vat_total;

  -- Credit limit (under the customer row lock).
  v_balance := public.prod_customer_balance(v_company_id, v_customer_id);
  IF v_cust.credit_limit IS NOT NULL AND v_balance + v_total > v_cust.credit_limit THEN
    IF v_enforce OR (v_cust.credit_limit > 0 AND COALESCE(public.prod_ctl_role(), '') NOT IN ('owner', 'admin')) THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'credit_limit';
    END IF;
    v_warning := jsonb_build_object('limit', v_cust.credit_limit, 'balance_before', v_balance,
                                    'balance_after', v_balance + v_total);
  END IF;

  IF v_cust.payment_terms_days IS NOT NULL THEN
    v_due := (v_doc_date AT TIME ZONE 'Asia/Tashkent')::date + v_cust.payment_terms_days;
  END IF;

  -- Stock: all keys first (one warehouse, ascending item id), then consume.
  PERFORM public.prod_lock_stock(v_company_id, v_wh, v_item_ids);

  FOR i IN 1 .. cardinality(v_item_ids)
  LOOP
    v_res := public.prod_consume(v_company_id, v_wh, v_item_ids[i], v_qtys[i],
                                 'sale', v_id, v_picks[i], 'strict', v_ctl);
    v_costs := v_costs || (v_res->>'cost')::numeric;
    v_lots := array_append(v_lots, v_res->'lots');
    v_cost_total := v_cost_total + (v_res->>'cost')::numeric;
    v_deviation := v_deviation OR COALESCE((v_res->>'deviation')::boolean, false);
    IF v_cost_total >= 1e12 THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;
    -- Audit 20.11 (#6): staff cannot sell a line below its lot cost.
    IF v_amounts[i] < (v_res->>'cost')::numeric AND COALESCE(public.prod_ctl_role(), '') NOT IN ('owner', 'admin') THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'price_below_cost';
    END IF;
  END LOOP;

  PERFORM pg_advisory_xact_lock(hashtextextended('prod_sale_no:' || v_company_id::text, 0));
  SELECT COALESCE(max(number), 0) + 1 INTO v_number
  FROM public.prod_sales WHERE company_id = v_company_id;

  SELECT full_name INTO v_user_name FROM public.users WHERE id = auth.uid();

  -- Order link (migration 21): the order row is the LAST lock of this RPC
  -- (after stock keys and 'prod_sale_no'); validated only under it.
  IF v_order_id IS NOT NULL THEN
    SELECT o.id, o.status, o.customer_id INTO v_ord
    FROM public.prod_sales_orders o
    WHERE o.id = v_order_id AND o.company_id = v_company_id
    FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'not_found';
    END IF;
    IF v_ord.status NOT IN ('confirmed', 'partial', 'fulfilled') THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'order_status';
    END IF;
    IF v_ord.customer_id <> v_customer_id THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'order_customer';
    END IF;
    FOR i IN 1 .. cardinality(v_item_ids)
    LOOP
      IF v_oi_ids[i] IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM public.prod_sales_order_items oi
        WHERE oi.id = v_oi_ids[i] AND oi.company_id = v_company_id
          AND oi.order_id = v_order_id AND oi.item_id = v_item_ids[i]
      ) THEN
        RAISE EXCEPTION 'invalid_input' USING DETAIL = 'order_item';
      END IF;
    END LOOP;
  END IF;

  INSERT INTO public.prod_sales (
    id, company_id, number, doc_date, customer_id, customer_name, warehouse_id, price_list_id,
    due_date, vat_rate, subtotal, vat_amount, total, cost_total, margin,
    vehicle_no, driver, note, status, created_by, created_by_name, lot_pick_deviation, order_id
  ) VALUES (
    v_id, v_company_id, v_number, v_doc_date, v_customer_id, v_cust.name, v_wh,
    COALESCE(v_sale_list, v_cust_list, v_def_list),
    v_due, v_vat_rate, v_subtotal, v_vat_total, v_total, v_cost_total, v_subtotal - v_cost_total,
    v_vehicle, v_driver, v_note, 'posted', auth.uid(), v_user_name, v_deviation, v_order_id
  );

  FOR i IN 1 .. cardinality(v_item_ids)
  LOOP
    INSERT INTO public.prod_sale_items (
      company_id, sale_id, sort_order, item_id, unit, qty, price, discount_pct, price_source,
      amount, vat_amount, total, cost, unit_cost, lots, order_item_id
    ) VALUES (
      v_company_id, v_id, i - 1, v_item_ids[i],
      (SELECT it.unit FROM public.prod_items it WHERE it.id = v_item_ids[i] AND it.company_id = v_company_id),
      v_qtys[i], v_prices[i], v_discs[i], v_sources[i],
      v_amounts[i], v_vats[i], v_amounts[i] + v_vats[i], v_costs[i], round(v_costs[i] / v_qtys[i], 2),
      COALESCE(v_lots[i], '[]'::jsonb), v_oi_ids[i]
    );
  END LOOP;

  IF v_order_id IS NOT NULL THEN
    v_order_status := public.prod_order_recompute(v_company_id, v_order_id);
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
             'order_item_id', oi.id, 'item_id', oi.item_id, 'qty', oi.qty,
             'delivered_qty', oi.delivered_qty, 'over_qty', oi.delivered_qty - oi.qty
           ) ORDER BY oi.sort_order, oi.id), '[]'::jsonb)
    INTO v_over
    FROM public.prod_sales_order_items oi
    WHERE oi.company_id = v_company_id AND oi.order_id = v_order_id
      AND oi.delivered_qty > oi.qty
      AND oi.id IN (SELECT DISTINCT x FROM unnest(v_oi_ids) AS t(x) WHERE x IS NOT NULL);
  END IF;

  RETURN jsonb_build_object(
    'id', v_id, 'number', v_number,
    'subtotal', v_subtotal, 'vat_amount', v_vat_total, 'total', v_total,
    'cost_total', v_cost_total, 'margin', v_subtotal - v_cost_total,
    'due_date', v_due,
    'credit_warning', v_warning
  ) || CASE WHEN v_order_id IS NULL THEN '{}'::jsonb ELSE jsonb_build_object(
    'order_id', v_order_id, 'order_status', v_order_status, 'order_over', v_over
  ) END;
END;
$function$;

CREATE OR REPLACE FUNCTION public.prod_create_sale_return(p_data jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_user_name text;
  v_doc_date timestamptz;
  v_sale_id uuid;
  v_sale record;
  v_wh uuid;
  v_reason text;
  v_note text;
  v_line jsonb;
  v_si_ids uuid[] := '{}';
  v_qtys numeric[] := '{}';
  v_restocks boolean[] := '{}';
  v_any_restock boolean := false;
  v_si_id uuid;
  v_qty numeric;
  v_restock boolean;
  v_si record;
  v_done record;
  v_avail numeric;
  v_amount numeric;
  v_vat numeric;
  v_lot_ids uuid[];
  v_lot_av numeric[];
  v_lot_cost numeric[];
  v_take numeric[];
  v_sum_av numeric;
  v_left numeric;
  v_add numeric;
  v_pass integer;
  v_e record;
  v_line_cost numeric;
  v_line_lots jsonb;
  v_items_out jsonb := '[]'::jsonb;
  v_subtotal numeric := 0;
  v_vat_total numeric := 0;
  v_cost_total numeric := 0;
  v_loss numeric := 0;
  v_src record;
  v_new_lot uuid;
  v_out jsonb;
  v_lots_out jsonb;
  v_restock_items uuid[] := '{}';
  v_id uuid;
  v_number integer;
  i integer;
  k integer;
BEGIN
  PERFORM public.assert_business_type('production');
  IF NOT public.has_permission('prod_sales') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  IF p_data IS NULL OR jsonb_typeof(p_data) <> 'object' THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  v_doc_date := COALESCE(public.prod_jts(p_data, 'doc_date'), now());
  v_sale_id := public.prod_juuid(p_data, 'sale_id');
  v_wh := public.prod_juuid(p_data, 'warehouse_id');
  v_reason := public.prod_jtext(p_data, 'reason', 200);
  v_note := public.prod_jtext(p_data, 'note', 500);
  v_id := gen_random_uuid();

  IF v_sale_id IS NULL THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;
  IF jsonb_typeof(p_data->'items') IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;
  IF jsonb_array_length(p_data->'items') NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  FOR v_line IN SELECT * FROM jsonb_array_elements(p_data->'items')
  LOOP
    v_si_id := public.prod_juuid(v_line, 'sale_item_id');
    v_qty := public.prod_jnum(v_line, 'qty', 3);
    v_restock := COALESCE(public.prod_jbool(v_line, 'restock'), true);
    IF v_si_id IS NULL OR v_qty IS NULL OR v_qty <= 0 OR v_si_id = ANY (v_si_ids) THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;
    v_si_ids := v_si_ids || v_si_id;
    v_qtys := v_qtys || v_qty;
    v_restocks := v_restocks || v_restock;
    v_any_restock := v_any_restock OR v_restock;
  END LOOP;

  PERFORM public.prod_assert_date(v_company_id, public.prod_biz_date(v_doc_date), 'create',
                                  p_data, 'prod_sale_returns', v_id);

  -- Sale row lock: serialises returns of this sale and its cancellation.
  SELECT s.id, s.status, s.customer_id, s.warehouse_id, s.vat_rate, s.doc_date INTO v_sale
  FROM public.prod_sales s
  WHERE s.id = v_sale_id AND s.company_id = v_company_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not_found';
  END IF;
  IF v_sale.status <> 'posted' THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;
  -- Audit 20.11 (#7): a return cannot be dated before its sale.
  IF public.prod_biz_date(v_doc_date) < public.prod_biz_date(v_sale.doc_date) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'return_before_sale';
  END IF;

  v_wh := COALESCE(v_wh, v_sale.warehouse_id);
  IF v_any_restock THEN
    PERFORM public.prod_require_warehouse(v_company_id, v_wh);
  ELSIF NOT EXISTS (SELECT 1 FROM public.prod_warehouses WHERE id = v_wh AND company_id = v_company_id) THEN
    RAISE EXCEPTION 'not_found';
  END IF;

  IF (SELECT count(*) FROM public.prod_sale_items
      WHERE company_id = v_company_id AND sale_id = v_sale_id AND id = ANY (v_si_ids)) <> cardinality(v_si_ids) THEN
    RAISE EXCEPTION 'not_found';
  END IF;

  -- Plan every line (amounts, lot split) before writing anything.
  FOR i IN 1 .. cardinality(v_si_ids)
  LOOP
    SELECT si.id, si.item_id, si.unit, si.qty, si.price, si.discount_pct, si.amount, si.vat_amount, si.lots,
           it.unit AS cur_unit
    INTO v_si
    FROM public.prod_sale_items si
    JOIN public.prod_items it ON it.id = si.item_id AND it.company_id = si.company_id
    WHERE si.id = v_si_ids[i] AND si.company_id = v_company_id;

    SELECT COALESCE(sum(ri.qty), 0) AS qty, COALESCE(sum(ri.amount), 0) AS amount,
           COALESCE(sum(ri.vat_amount), 0) AS vat
    INTO v_done
    FROM public.prod_sale_return_items ri
    JOIN public.prod_sale_returns r ON r.id = ri.return_id AND r.company_id = ri.company_id
    WHERE ri.company_id = v_company_id AND ri.sale_item_id = v_si.id AND r.status = 'posted';

    v_avail := v_si.qty - v_done.qty;
    IF v_qtys[i] > v_avail THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'over_return';
    END IF;

    IF v_restocks[i] AND v_si.cur_unit <> v_si.unit THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'unit_changed';
    END IF;
    IF v_restocks[i] THEN
      v_restock_items := v_restock_items || v_si.item_id;
    END IF;

    -- Credit (capped by the uncredited rest; exact rest on completion).
    IF v_qtys[i] = v_avail THEN
      v_amount := v_si.amount - v_done.amount;
      v_vat := v_si.vat_amount - v_done.vat;
    ELSE
      v_amount := LEAST(round(v_qtys[i] * v_si.price * (1 - v_si.discount_pct / 100), 2), v_si.amount - v_done.amount);
      v_vat := LEAST(round(v_amount * v_sale.vat_rate / 100, 2), v_si.vat_amount - v_done.vat);
    END IF;
    v_amount := GREATEST(v_amount, 0);
    v_vat := GREATEST(v_vat, 0);

    -- Lot split: avail per original lot of this line.
    v_lot_ids := '{}';
    v_lot_av := '{}';
    v_lot_cost := '{}';
    v_sum_av := 0;
    FOR v_e IN
      SELECT (e.value->>'lot_id')::uuid AS lot_id,
             sum((e.value->>'qty')::numeric) AS qty,
             max((e.value->>'unit_cost')::numeric) AS unit_cost,
             min(e.ord) AS ord
      FROM jsonb_array_elements(v_si.lots) WITH ORDINALITY AS e(value, ord)
      GROUP BY 1
      ORDER BY min(e.ord)
    LOOP
      v_avail := v_e.qty - COALESCE((
        SELECT sum((x.value->>'qty')::numeric)
        FROM public.prod_sale_return_items ri
        JOIN public.prod_sale_returns r ON r.id = ri.return_id AND r.company_id = ri.company_id
        CROSS JOIN LATERAL jsonb_array_elements(ri.lots) AS x(value)
        WHERE ri.company_id = v_company_id AND ri.sale_item_id = v_si.id AND r.status = 'posted'
          AND (x.value->>'origin_lot_id')::uuid = v_e.lot_id
      ), 0);
      IF v_avail > 0 THEN
        v_lot_ids := v_lot_ids || v_e.lot_id;
        v_lot_av := v_lot_av || v_avail;
        v_lot_cost := v_lot_cost || v_e.unit_cost;
        v_sum_av := v_sum_av + v_avail;
      END IF;
    END LOOP;
    IF v_sum_av < v_qtys[i] THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'over_return';
    END IF;

    v_take := '{}';
    v_left := v_qtys[i];
    FOR k IN 1 .. cardinality(v_lot_ids)
    LOOP
      v_take := v_take || trunc(v_qtys[i] * v_lot_av[k] / v_sum_av, 3);
      v_left := v_left - v_take[k];
    END LOOP;
    -- remainder (< 0.001 per lot): 0.001 at a time, lots in order, round robin
    v_pass := 0;
    WHILE v_left > 0 LOOP
      v_pass := v_pass + 1;
      IF v_pass > 1000 THEN
        RAISE EXCEPTION 'invalid_input' USING DETAIL = 'over_return';
      END IF;
      FOR k IN 1 .. cardinality(v_lot_ids)
      LOOP
        EXIT WHEN v_left <= 0;
        v_add := LEAST(v_left, 0.001, v_lot_av[k] - v_take[k]);
        v_take[k] := v_take[k] + v_add;
        v_left := v_left - v_add;
      END LOOP;
    END LOOP;
    IF v_left <> 0 THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'over_return';
    END IF;

    v_line_cost := 0;
    v_line_lots := '[]'::jsonb;
    FOR k IN 1 .. cardinality(v_lot_ids)
    LOOP
      CONTINUE WHEN v_take[k] <= 0;
      v_line_cost := v_line_cost + round(v_take[k] * v_lot_cost[k], 2);
      v_line_lots := v_line_lots || jsonb_build_array(jsonb_build_object(
        'origin_lot_id', v_lot_ids[k], 'qty', v_take[k], 'unit_cost', v_lot_cost[k]
      ));
    END LOOP;

    v_subtotal := v_subtotal + v_amount;
    v_vat_total := v_vat_total + v_vat;
    v_cost_total := v_cost_total + v_line_cost;
    IF NOT v_restocks[i] THEN
      v_loss := v_loss + v_line_cost;
    END IF;

    v_items_out := v_items_out || jsonb_build_array(jsonb_build_object(
      'sale_item_id', v_si.id, 'item_id', v_si.item_id, 'qty', v_qtys[i], 'restock', v_restocks[i],
      'price', v_si.price, 'discount_pct', v_si.discount_pct,
      'amount', v_amount, 'vat_amount', v_vat, 'cost', v_line_cost, 'lots', v_line_lots
    ));
  END LOOP;

  PERFORM public.prod_lock_items_share(v_company_id, v_restock_items);

  PERFORM pg_advisory_xact_lock(hashtextextended('prod_sale_return_no:' || v_company_id::text, 0));
  SELECT COALESCE(max(number), 0) + 1 INTO v_number
  FROM public.prod_sale_returns WHERE company_id = v_company_id;

  SELECT full_name INTO v_user_name FROM public.users WHERE id = auth.uid();

  INSERT INTO public.prod_sale_returns (
    id, company_id, number, doc_date, sale_id, customer_id, warehouse_id, reason, note,
    subtotal, vat_amount, total, cost_total, loss_cost, status, created_by, created_by_name
  ) VALUES (
    v_id, v_company_id, v_number, v_doc_date, v_sale_id, v_sale.customer_id, v_wh, v_reason, v_note,
    v_subtotal, v_vat_total, v_subtotal + v_vat_total, v_cost_total, v_loss, 'posted', auth.uid(), v_user_name
  );

  -- Lines + restock lots ('prod_lot_no' is the last lock).
  i := 0;
  FOR v_out IN SELECT * FROM jsonb_array_elements(v_items_out)
  LOOP
    v_lots_out := '[]'::jsonb;
    FOR v_e IN SELECT * FROM jsonb_array_elements(v_out->'lots') AS x(value)
    LOOP
      v_new_lot := NULL;
      IF (v_out->>'restock')::boolean THEN
        SELECT l.id, l.unit_cost, l.fat_pct, l.protein_pct, l.supplier_id, l.expiry_date, l.received_at
        INTO v_src
        FROM public.prod_lots l
        WHERE l.id = (v_e.value->>'origin_lot_id')::uuid AND l.company_id = v_company_id;
        v_new_lot := public.prod_add_lot(
          v_company_id, v_wh, (v_out->>'item_id')::uuid, (v_e.value->>'qty')::numeric, v_src.unit_cost,
          v_src.fat_pct, v_src.protein_pct, v_src.supplier_id, 'sale_return', v_id, v_src.id,
          v_src.expiry_date, v_src.received_at, NULL
        );
      END IF;
      v_lots_out := v_lots_out || jsonb_build_array(v_e.value || jsonb_build_object('lot_id', v_new_lot));
    END LOOP;

    INSERT INTO public.prod_sale_return_items (
      company_id, return_id, sale_item_id, item_id, sort_order, qty, restock, price, discount_pct,
      amount, vat_amount, total, cost, lots
    ) VALUES (
      v_company_id, v_id, (v_out->>'sale_item_id')::uuid, (v_out->>'item_id')::uuid, i,
      (v_out->>'qty')::numeric, (v_out->>'restock')::boolean, (v_out->>'price')::numeric,
      (v_out->>'discount_pct')::numeric, (v_out->>'amount')::numeric, (v_out->>'vat_amount')::numeric,
      (v_out->>'amount')::numeric + (v_out->>'vat_amount')::numeric, (v_out->>'cost')::numeric, v_lots_out
    );
    i := i + 1;
  END LOOP;

  RETURN jsonb_build_object(
    'id', v_id, 'number', v_number,
    'subtotal', v_subtotal, 'vat_amount', v_vat_total, 'total', v_subtotal + v_vat_total,
    'cost_total', v_cost_total, 'loss_cost', v_loss
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.prod_cash_post(p_company_id uuid, p_account_id uuid, p_amount numeric, p_move_date timestamp with time zone, p_source_type text, p_source_id uuid, p_counterparty_type text, p_counterparty_id uuid, p_counterparty_name text, p_category_id uuid, p_note text, p_is_reversal boolean)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_active boolean;
  v_user_name text;
  v_before numeric;
  v_min numeric;
BEGIN
  IF p_company_id IS NULL OR p_account_id IS NULL OR p_amount IS NULL OR p_amount = 0 THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  IF p_amount < 0 THEN
    SELECT is_active INTO v_active
    FROM public.prod_cash_accounts
    WHERE id = p_account_id AND company_id = p_company_id
    FOR NO KEY UPDATE;
  ELSE
    SELECT is_active INTO v_active
    FROM public.prod_cash_accounts
    WHERE id = p_account_id AND company_id = p_company_id
    FOR KEY SHARE;
  END IF;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not_found';
  END IF;
  IF NOT v_active THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'account_inactive';
  END IF;

  -- Audit 20.11 (#8, #11): a reversal (cancel) always posts - the original
  -- document was wrong; an outflow must keep the balance >= 0 today AND at
  -- every point from its own date on (backdated cash-outs).
  IF p_amount < 0 AND NOT COALESCE(p_is_reversal, false) THEN
    IF public.prod_cash_balance(p_company_id, p_account_id) + p_amount < 0 THEN
      RAISE EXCEPTION 'insufficient_funds' USING DETAIL = p_account_id::text;
    END IF;
    IF p_move_date IS NOT NULL AND p_move_date < now() THEN
      SELECT COALESCE(sum(amount), 0) INTO v_before
      FROM public.prod_cash_movements
      WHERE company_id = p_company_id AND account_id = p_account_id AND move_date <= p_move_date;
      SELECT min(rb) INTO v_min
      FROM (
        SELECT v_before + sum(amount) OVER (ORDER BY move_date, created_at, id) AS rb
        FROM public.prod_cash_movements
        WHERE company_id = p_company_id AND account_id = p_account_id AND move_date > p_move_date
      ) x;
      IF LEAST(v_before, COALESCE(v_min, v_before)) + p_amount < 0 THEN
        RAISE EXCEPTION 'insufficient_funds' USING DETAIL = p_account_id::text;
      END IF;
    END IF;
  END IF;

  SELECT full_name INTO v_user_name FROM public.users WHERE id = auth.uid();

  INSERT INTO public.prod_cash_movements (
    company_id, account_id, move_date, amount, source_type, source_id,
    counterparty_type, counterparty_id, counterparty_name, category_id, note,
    is_reversal, created_by, created_by_name
  ) VALUES (
    p_company_id, p_account_id, COALESCE(p_move_date, now()), p_amount, p_source_type, p_source_id,
    p_counterparty_type, p_counterparty_id, left(p_counterparty_name, 200), p_category_id, left(p_note, 500),
    COALESCE(p_is_reversal, false), auth.uid(), v_user_name
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.prod_create_supplier_payment(p_data jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_user_name text;
  v_supplier_id uuid;
  v_supplier_name text;
  v_amount numeric;
  v_method text;
  v_pay_date date;
  v_note text;
  v_account_id uuid;
  v_debt numeric;
  v_set public.prod_control_settings%ROWTYPE;
  v_id uuid;
  v_number integer;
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

  v_supplier_id := public.prod_juuid(p_data, 'supplier_id');
  v_amount := public.prod_jnum(p_data, 'amount', 2);
  v_method := COALESCE(public.prod_jtext(p_data, 'method', 20), 'cash');
  v_pay_date := COALESCE(public.prod_jdate(p_data, 'pay_date'), public.prod_biz_date(now()));
  v_note := public.prod_jtext(p_data, 'note', 500);
  v_account_id := public.prod_juuid(p_data, 'account_id');
  v_id := gen_random_uuid();

  IF v_supplier_id IS NULL
     OR v_amount IS NULL OR v_amount <= 0
     OR v_method NOT IN ('cash', 'card', 'transfer') THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  PERFORM public.prod_assert_date(v_company_id, v_pay_date, 'create', p_data, 'prod_supplier_payments', v_id);

  SELECT name INTO v_supplier_name FROM public.prod_suppliers
  WHERE id = v_supplier_id AND company_id = v_company_id
  FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not_found';
  END IF;

  v_set := public.prod_ctl_settings(v_company_id);
  IF NOT v_set.payment_over_debt_allowed THEN
    SELECT b.debt INTO v_debt
    FROM public.prod_supplier_balances b
    WHERE b.supplier_id = v_supplier_id AND b.company_id = v_company_id;
    IF v_amount > GREATEST(COALESCE(v_debt, 0), 0) THEN
      IF NOT public.prod_approvals_on(v_company_id) AND COALESCE(public.prod_ctl_role(), '') NOT IN ('owner', 'admin') THEN
        RAISE EXCEPTION 'invalid_input' USING DETAIL = 'payment_over_debt';
      END IF;
      PERFORM public.prod_ctl_require(v_company_id, 'payment_over_debt', p_data, 'prod_supplier_payments', v_id,
        jsonb_build_object('supplier_id', v_supplier_id, 'amount', v_amount, 'debt', COALESCE(v_debt, 0)));
    END IF;
  END IF;

  v_account_id := public.prod_cash_account_for(v_company_id, v_account_id, v_method);

  PERFORM pg_advisory_xact_lock(hashtextextended('prod_supplier_payment_no:' || v_company_id::text, 0));
  SELECT COALESCE(max(number), 0) + 1 INTO v_number
  FROM public.prod_supplier_payments WHERE company_id = v_company_id;

  SELECT full_name INTO v_user_name FROM public.users WHERE id = auth.uid();

  INSERT INTO public.prod_supplier_payments (
    id, company_id, number, supplier_id, amount, method, pay_date, note,
    status, created_by, created_by_name, account_id
  ) VALUES (
    v_id, v_company_id, v_number, v_supplier_id, v_amount, v_method, v_pay_date, v_note,
    'posted', auth.uid(), v_user_name, v_account_id
  );

  PERFORM public.prod_cash_post(
    v_company_id, v_account_id, -v_amount, public.prod_cash_date_ts(v_pay_date),
    'supplier_payment', v_id, 'supplier', v_supplier_id, v_supplier_name, NULL, v_note, false
  );

  RETURN jsonb_build_object('id', v_id, 'number', v_number);
END;
$function$;

ALTER TABLE public.prod_supplier_payments ALTER COLUMN pay_date SET DEFAULT ((now() AT TIME ZONE 'Asia/Tashkent')::date);

CREATE OR REPLACE FUNCTION public.prod_decide_approval(p_id uuid, p_approve boolean, p_note text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_uid uuid := auth.uid();
  v_role text;
  v_req public.prod_approval_requests%ROWTYPE;
  v_perm text;
  v_note text;
  v_ctl jsonb;
  v_res jsonb;
  v_uuid uuid;
  v_err text;
  v_det text;
  v_status text;
  v_name text;
BEGIN
  PERFORM public.assert_business_type('production');
  v_company_id := public.get_company_id();
  IF v_company_id IS NULL OR v_uid IS NULL THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  v_role := public.prod_ctl_role();
  IF v_role IS NULL OR v_role NOT IN ('owner', 'admin') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  IF p_id IS NULL OR p_approve IS NULL THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  SELECT * INTO v_req
  FROM public.prod_approval_requests
  WHERE id = p_id AND company_id = v_company_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not_found';
  END IF;
  IF v_req.status <> 'pending' THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'not_pending';
  END IF;
  IF v_req.requested_by = v_uid AND v_role <> 'owner' THEN
    RAISE EXCEPTION 'forbidden' USING DETAIL = 'self_approve';
  END IF;
  v_perm := public.prod_approval_rpc_perm(v_req.rpc_name);
  IF v_perm IS NULL OR NOT public.has_permission(v_perm) THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  v_note := NULLIF(btrim(p_note), '');
  IF v_note IS NOT NULL AND length(v_note) > 500 THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'decision_note';
  END IF;
  SELECT u.full_name INTO v_name FROM public.users u WHERE u.id = v_uid;

  IF NOT p_approve THEN
    UPDATE public.prod_approval_requests
    SET status = 'rejected', decided_by = v_uid, decided_by_name = v_name, decided_at = now(),
        decision_note = v_note
    WHERE id = p_id AND company_id = v_company_id;
    RETURN jsonb_build_object('id', p_id, 'status', 'rejected', 'result', NULL, 'error', NULL, 'error_detail', NULL);
  END IF;

  IF v_note IS NULL OR char_length(v_note) < 5 THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'decision_note';
  END IF;
  v_ctl := jsonb_build_object('override', true, 'override_note', v_note);

  BEGIN
    CASE v_req.rpc_name
      WHEN 'prod_record_milk_lab', 'prod_amend_milk_lab' THEN
        EXECUTE format('SELECT to_jsonb(public.%I($1, $2))', v_req.rpc_name)
          INTO v_res
          USING (v_req.payload->>'intake_id')::uuid, (v_req.payload->'lab') || v_ctl;
      WHEN 'prod_post_stock_count' THEN
        EXECUTE 'SELECT to_jsonb(public.prod_post_stock_count($1, $2))'
          INTO v_res
          USING (v_req.payload->>'id')::uuid, v_ctl;
      WHEN 'supply_add_move' THEN
        EXECUTE 'SELECT public.supply_add_move($1)'
          INTO v_uuid
          USING v_req.payload || v_ctl;
        v_res := jsonb_build_object('id', v_uuid);
      ELSE
        EXECUTE format('SELECT to_jsonb(public.%I($1))', v_req.rpc_name)
          INTO v_res
          USING v_req.payload || v_ctl;
    END CASE;
    v_status := 'approved';
    -- Audit 20.11 (#9): author = requester (self-cancel rule, history).
    IF v_res IS NOT NULL AND jsonb_typeof(v_res) = 'object' AND v_res ? 'id'
       AND (v_res->>'id') ~ '^[0-9a-f-]{36}$' THEN
      DECLARE
        v_t text;
      BEGIN
        FOREACH v_t IN ARRAY ARRAY['prod_sales','prod_sale_returns','prod_customer_payments','prod_supplier_payments',
          'prod_receipts','prod_productions','prod_processings','prod_separations','prod_transfers','prod_writeoffs',
          'prod_stock_counts','prod_price_corrections','prod_milk_intakes','prod_cash_orders','prod_cash_transfers',
          'prod_openings','prod_sales_orders']
        LOOP
          EXECUTE format('UPDATE public.%I SET created_by = $1, created_by_name = $2 WHERE id = $3 AND company_id = $4', v_t)
            USING v_req.requested_by, v_req.requested_by_name, (v_res->>'id')::uuid, v_company_id;
        END LOOP;
      END;
    END IF;
  EXCEPTION
    WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS v_err = MESSAGE_TEXT, v_det = PG_EXCEPTION_DETAIL;
      v_status := 'failed';
      v_res := NULL;
      v_err := left(COALESCE(NULLIF(v_err, ''), 'error'), 1000);
      v_det := left(NULLIF(v_det, ''), 1000);
  END;

  UPDATE public.prod_approval_requests
  SET status = v_status, decided_by = v_uid, decided_by_name = v_name, decided_at = now(),
      decision_note = v_note, result = v_res,
      error = CASE WHEN v_status = 'failed' THEN v_err END,
      error_detail = CASE WHEN v_status = 'failed' THEN v_det END
  WHERE id = p_id AND company_id = v_company_id;

  RETURN jsonb_build_object(
    'id', p_id, 'status', v_status, 'result', v_res,
    'error', CASE WHEN v_status = 'failed' THEN v_err END,
    'error_detail', CASE WHEN v_status = 'failed' THEN v_det END
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.prod_post_stock_count(p_id uuid, p_ctl jsonb DEFAULT NULL::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_user_name text;
  v_doc record;
  v_item_ids uuid[];
  v_line record;
  v_stock record;
  v_q record;
  v_diff numeric;
  v_res jsonb;
  v_cost numeric;
  v_unit numeric;
  v_dv numeric;
  v_short numeric := 0;
  v_surplus numeric := 0;
  v_biz date;
  v_ctl jsonb;
  v_saved timestamptz;
BEGIN
  PERFORM public.assert_business_type('production');
  IF NOT public.has_permission('prod_stock') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  IF p_id IS NULL OR (p_ctl IS NOT NULL AND jsonb_typeof(p_ctl) NOT IN ('object', 'null')) THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  SELECT id, number, status, warehouse_id, doc_date INTO v_doc
  FROM public.prod_stock_counts
  WHERE id = p_id AND company_id = v_company_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not_found';
  END IF;
  IF v_doc.status = 'cancelled' THEN
    RAISE EXCEPTION 'already_cancelled';
  END IF;
  IF v_doc.status <> 'draft' THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  v_biz := public.prod_biz_date(v_doc.doc_date);
  v_ctl := public.prod_ctl_ctx(p_ctl, v_biz, 'prod_stock_counts');
  PERFORM public.prod_assert_date(v_company_id, v_biz, 'create', v_ctl, 'prod_stock_counts', p_id);

  PERFORM public.prod_require_warehouse(v_company_id, v_doc.warehouse_id);

  SELECT array_agg(item_id ORDER BY item_id) INTO v_item_ids
  FROM public.prod_stock_count_items
  WHERE count_id = p_id AND company_id = v_company_id;
  IF v_item_ids IS NULL THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  PERFORM public.prod_lock_items_share(v_company_id, v_item_ids);
  PERFORM public.prod_lock_stock(v_company_id, v_doc.warehouse_id, v_item_ids);

  -- Audit 20.11 (#10): stock moved after the count was saved (e.g. a later
  -- write-off) - posting would silently undo it. The count must be re-checked
  -- and saved again first.
  SELECT updated_at INTO v_saved FROM public.prod_stock_counts WHERE id = p_id AND company_id = v_company_id;
  IF EXISTS (
    SELECT 1 FROM public.prod_stock_movements m
    WHERE m.company_id = v_company_id AND m.warehouse_id = v_doc.warehouse_id
      AND m.item_id = ANY (v_item_ids) AND m.created_at > v_saved
  ) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'count_stale';
  END IF;

  -- Pass 1: snapshot every line, post shortages.
  FOR v_line IN
    SELECT id, item_id, counted_qty, unit_cost
    FROM public.prod_stock_count_items
    WHERE count_id = p_id AND company_id = v_company_id
    ORDER BY item_id
  LOOP
    SELECT * INTO v_stock FROM public.prod_current_stock(v_company_id, v_doc.warehouse_id, v_line.item_id);
    v_diff := v_line.counted_qty - v_stock.qty;

    IF v_diff < 0 THEN
      v_res := public.prod_consume(v_company_id, v_doc.warehouse_id, v_line.item_id, -v_diff,
                                   'stock_count', p_id, NULL, 'any', v_ctl);
      v_cost := (v_res->>'cost')::numeric;
      v_unit := round(v_cost / -v_diff, 2);
      v_dv := -v_cost;
      v_short := v_short + v_cost;
    ELSE
      v_unit := COALESCE(v_line.unit_cost, CASE WHEN v_stock.qty > 0 THEN v_stock.avg_cost ELSE 0 END);
      v_dv := round(v_diff * v_unit, 2);
      v_surplus := v_surplus + v_dv;
    END IF;

    IF v_short >= 1e12 OR v_surplus >= 1e12 OR abs(v_dv) >= 1e12 THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;

    UPDATE public.prod_stock_count_items
    SET system_qty = v_stock.qty,
        diff_qty = v_diff,
        unit_cost = v_unit,
        diff_value = v_dv
    WHERE id = v_line.id AND company_id = v_company_id;
  END LOOP;

  -- Pass 2: surplus lots (takes 'prod_lot_no', always last).
  FOR v_line IN
    SELECT id, item_id, diff_qty, unit_cost
    FROM public.prod_stock_count_items
    WHERE count_id = p_id AND company_id = v_company_id AND diff_qty > 0
    ORDER BY item_id
  LOOP
    SELECT * INTO v_q FROM public.prod_stock_quality_at(v_company_id, v_doc.warehouse_id, v_line.item_id);
    PERFORM public.prod_add_lot(
      v_company_id, v_doc.warehouse_id, v_line.item_id, v_line.diff_qty, v_line.unit_cost,
      v_q.avg_fat, v_q.avg_protein, NULL, 'stock_count', p_id, NULL,
      public.prod_lot_expiry(v_company_id, v_line.item_id, v_doc.doc_date),
      v_doc.doc_date, NULL
    );
  END LOOP;

  SELECT full_name INTO v_user_name FROM public.users WHERE id = auth.uid();

  UPDATE public.prod_stock_counts
  SET status = 'posted',
      shortage_value = v_short,
      surplus_value = v_surplus,
      posted_at = now(),
      posted_by = auth.uid(),
      posted_by_name = v_user_name,
      updated_at = now()
  WHERE id = p_id AND company_id = v_company_id;

  RETURN jsonb_build_object(
    'id', p_id, 'number', v_doc.number, 'shortage_value', v_short, 'surplus_value', v_surplus
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.prod_consume(p_company_id uuid, p_warehouse_id uuid, p_item_id uuid, p_qty numeric, p_doc_type text, p_doc_id uuid, p_picks jsonb, p_hold_mode text, p_ctl jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_picks jsonb := p_picks;
  v_pick jsonb;
  v_lot_id uuid;
  v_q numeric;
  v_rem numeric;
  v_hold text;
  v_expiry date;
  v_rec record;
  v_ids uuid[] := '{}';
  v_qtys numeric[] := '{}';
  v_fefo_ids uuid[] := '{}';
  v_fefo_qtys numeric[] := '{}';
  v_sum numeric := 0;
  v_left numeric;
  v_take numeric;
  v_line_cost numeric;
  v_cost numeric := 0;
  v_fat_q numeric := 0;
  v_fat_s numeric := 0;
  v_pro_q numeric := 0;
  v_pro_s numeric := 0;
  v_lots jsonb := '[]'::jsonb;
  v_biz date;
  v_entity text;
  v_skip_expired boolean;
  v_set public.prod_control_settings%ROWTYPE;
  v_role text;
  v_deviation boolean := false;
  i integer;
BEGIN
  IF p_company_id IS NULL OR p_warehouse_id IS NULL OR p_item_id IS NULL
     OR p_doc_type IS NULL OR p_doc_id IS NULL
     OR p_qty IS NULL OR p_qty <= 0
     OR p_hold_mode IS NULL OR p_hold_mode NOT IN ('strict', 'pick', 'any') THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  IF p_ctl IS NOT NULL AND jsonb_typeof(p_ctl) = 'object' THEN
    v_biz := public.prod_jdate(p_ctl, 'biz_date');
    v_entity := public.prod_jtext(p_ctl, 'entity', 63);
  END IF;
  v_biz := COALESCE(v_biz, public.prod_biz_date(now()));
  v_entity := COALESCE(v_entity, 'unknown');
  v_skip_expired := p_hold_mode <> 'any';

  PERFORM public.prod_lock_stock(p_company_id, p_warehouse_id, ARRAY[p_item_id]);

  IF v_picks IS NOT NULL AND jsonb_typeof(v_picks) = 'null' THEN
    v_picks := NULL;
  END IF;
  IF v_picks IS NOT NULL THEN
    IF jsonb_typeof(v_picks) <> 'array' THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;
    IF jsonb_array_length(v_picks) = 0 THEN
      v_picks := NULL;
    ELSIF jsonb_array_length(v_picks) > 500 THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;
  END IF;

  -- FEFO plan (always computed: it is the plan for an automatic call and
  -- the reference for a manual one). 'any': free lots first, then held /
  -- blocked ones. Expired lots skipped unless 'any'.
  v_left := p_qty;
  FOR v_rec IN
    SELECT x.id, x.remaining
    FROM (
      SELECT l.id, l.expiry_date, l.received_at, l.lot_no, l.hold_status,
             l.opening_qty + COALESCE((
               SELECT sum(m.qty) FROM public.prod_stock_movements m
               WHERE m.lot_id = l.id AND m.company_id = l.company_id
             ), 0) AS remaining
      FROM public.prod_lots l
      WHERE l.company_id = p_company_id
        AND l.warehouse_id = p_warehouse_id
        AND l.item_id = p_item_id
    ) x
    WHERE x.remaining > 0
      AND (p_hold_mode = 'any' OR x.hold_status = 'free')
      AND (NOT v_skip_expired OR x.expiry_date IS NULL OR x.expiry_date >= v_biz)
      AND public.prod_biz_date(x.received_at) <= v_biz
    ORDER BY (x.hold_status <> 'free'), x.expiry_date NULLS LAST, x.received_at, length(x.lot_no), x.lot_no
  LOOP
    EXIT WHEN v_left <= 0;
    v_take := LEAST(v_left, v_rec.remaining);
    v_fefo_ids := v_fefo_ids || v_rec.id;
    v_fefo_qtys := v_fefo_qtys || v_take;
    v_left := v_left - v_take;
  END LOOP;

  IF v_picks IS NULL THEN
    IF v_left > 0 THEN
      RAISE EXCEPTION 'insufficient_stock' USING DETAIL = p_item_id::text;
    END IF;
    v_ids := v_fefo_ids;
    v_qtys := v_fefo_qtys;
  ELSE
    -- Manual plan.
    v_set := public.prod_ctl_settings(p_company_id);
    v_role := public.prod_ctl_role();
    IF v_role IS NULL OR NOT (v_role = ANY (v_set.manual_lot_pick_roles)) THEN
      PERFORM public.prod_ctl_require(p_company_id, 'manual_pick', p_ctl, v_entity, p_doc_id,
        jsonb_build_object('item_id', p_item_id, 'role', v_role));
    END IF;

    FOR v_pick IN SELECT * FROM jsonb_array_elements(v_picks)
    LOOP
      v_lot_id := public.prod_juuid(v_pick, 'lot_id');
      v_q := public.prod_jnum(v_pick, 'qty', 3);
      IF v_lot_id IS NULL OR v_q IS NULL OR v_q <= 0 OR v_lot_id = ANY (v_ids) THEN
        RAISE EXCEPTION 'invalid_input';
      END IF;
      SELECT l.hold_status, l.expiry_date INTO v_hold, v_expiry
      FROM public.prod_lots l
      WHERE l.id = v_lot_id AND l.company_id = p_company_id
        AND l.warehouse_id = p_warehouse_id AND l.item_id = p_item_id;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'invalid_input';
      END IF;
      IF p_hold_mode = 'strict' AND v_hold <> 'free' THEN
        RAISE EXCEPTION 'invalid_input' USING DETAIL = 'lot_on_hold';
      END IF;
      -- Audit 20.11 (#11): no lot received after the document date.
      IF EXISTS (SELECT 1 FROM public.prod_lots l WHERE l.id = v_lot_id
                 AND public.prod_biz_date(l.received_at) > v_biz) THEN
        RAISE EXCEPTION 'invalid_input' USING DETAIL = 'lot_after_date';
      END IF;
      v_rem := public.prod_lot_remaining(p_company_id, v_lot_id);
      IF v_q > v_rem THEN
        RAISE EXCEPTION 'insufficient_stock' USING DETAIL = p_item_id::text;
      END IF;
      -- HARDENING (rule 5): strict mode never takes an expired lot by hand.
      IF p_hold_mode = 'strict' AND v_expiry IS NOT NULL AND v_expiry < v_biz THEN
        RAISE EXCEPTION 'invalid_input' USING DETAIL = 'lot_expired';
      END IF;
      IF v_skip_expired AND v_expiry IS NOT NULL AND v_expiry < v_biz THEN
        PERFORM public.prod_ctl_require(p_company_id, 'expired_lot', p_ctl, v_entity, p_doc_id,
          jsonb_build_object('item_id', p_item_id, 'lot_id', v_lot_id, 'expiry_date', v_expiry, 'qty', v_q));
      END IF;
      v_ids := v_ids || v_lot_id;
      v_qtys := v_qtys || v_q;
      v_sum := v_sum + v_q;
    END LOOP;
    IF v_sum <> p_qty THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;

    -- Deviation from FEFO: compared as sets of (lot, qty).
    v_deviation := v_left > 0 OR EXISTS (
      (SELECT a.id, a.q FROM unnest(v_ids, v_qtys) AS a(id, q)
       EXCEPT
       SELECT b.id, b.q FROM unnest(v_fefo_ids, v_fefo_qtys) AS b(id, q))
      UNION ALL
      (SELECT b.id, b.q FROM unnest(v_fefo_ids, v_fefo_qtys) AS b(id, q)
       EXCEPT
       SELECT a.id, a.q FROM unnest(v_ids, v_qtys) AS a(id, q))
    );
  END IF;

  -- Write the plan.
  FOR i IN 1 .. cardinality(v_ids)
  LOOP
    SELECT l.id, l.lot_no, l.unit_cost, l.fat_pct, l.protein_pct INTO v_rec
    FROM public.prod_lots l
    WHERE l.id = v_ids[i] AND l.company_id = p_company_id;

    INSERT INTO public.prod_stock_movements (
      company_id, warehouse_id, item_id, qty, unit_cost, doc_type, doc_id, is_reversal, created_by,
      fat_pct, protein_pct, lot_id
    ) VALUES (
      p_company_id, p_warehouse_id, p_item_id, -v_qtys[i], v_rec.unit_cost, p_doc_type, p_doc_id, false, auth.uid(),
      v_rec.fat_pct, v_rec.protein_pct, v_rec.id
    );

    v_line_cost := round(v_qtys[i] * v_rec.unit_cost, 2);
    v_cost := v_cost + v_line_cost;
    IF v_rec.fat_pct IS NOT NULL THEN
      v_fat_q := v_fat_q + v_qtys[i];
      v_fat_s := v_fat_s + v_qtys[i] * v_rec.fat_pct;
    END IF;
    IF v_rec.protein_pct IS NOT NULL THEN
      v_pro_q := v_pro_q + v_qtys[i];
      v_pro_s := v_pro_s + v_qtys[i] * v_rec.protein_pct;
    END IF;
    v_lots := v_lots || jsonb_build_array(jsonb_build_object(
      'lot_id', v_rec.id, 'lot_no', v_rec.lot_no, 'qty', v_qtys[i], 'unit_cost', v_rec.unit_cost
    ));
  END LOOP;

  IF v_cost >= 1e12 THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  RETURN jsonb_build_object(
    'qty', p_qty,
    'cost', v_cost,
    'fat_pct', CASE WHEN v_fat_q > 0 THEN round(v_fat_s / v_fat_q, 3) END,
    'protein_pct', CASE WHEN v_pro_q > 0 THEN round(v_pro_s / v_pro_q, 3) END,
    'lots', v_lots,
    'deviation', v_deviation
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.prod_create_price_correction(p_data jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_user_name text;
  v_receipt_id uuid;
  v_line_id uuid;
  v_item_id uuid;
  v_new numeric;
  v_old numeric;
  v_note text;
  v_doc_date timestamptz;
  v_r record;
  v_li record;
  v_n integer;
  v_lot record;
  v_new_lot uuid;
  v_delta numeric;
  v_stock_qty numeric := 0;
  v_stock_delta numeric := 0;
  v_consumed numeric;
  v_variance numeric;
  v_lots jsonb := '[]'::jsonb;
  v_id uuid;
  v_number integer;
  v_rate numeric;
  v_s_new record;
  v_s_old record;
  v_vat_delta numeric := 0;
  v_new_cost numeric;
  v_old_cost numeric;
BEGIN
  PERFORM public.assert_business_type('production');
  IF NOT public.has_permission('prod_receipts') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  IF p_data IS NULL OR jsonb_typeof(p_data) <> 'object' THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  v_receipt_id := public.prod_juuid(p_data, 'receipt_id');
  v_line_id := public.prod_juuid(p_data, 'receipt_item_id');
  v_item_id := public.prod_juuid(p_data, 'item_id');
  v_new := public.prod_jnum(p_data, 'new_price', 2);
  v_note := public.prod_jtext(p_data, 'note', 500);
  v_doc_date := COALESCE(public.prod_jts(p_data, 'doc_date'), now());
  v_id := gen_random_uuid();

  IF v_receipt_id IS NULL OR (v_line_id IS NULL AND v_item_id IS NULL)
     OR v_new IS NULL OR v_new < 0 THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  SELECT id, status, warehouse_id, supplier_id, prices_include_vat, vat_deductible INTO v_r
  FROM public.prod_receipts
  WHERE id = v_receipt_id AND company_id = v_company_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not_found';
  END IF;
  IF v_r.status <> 'posted' THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  SELECT count(*) INTO v_n
  FROM public.prod_receipt_items ri
  WHERE ri.receipt_id = v_r.id AND ri.company_id = v_company_id
    AND (v_line_id IS NULL OR ri.id = v_line_id)
    AND (v_item_id IS NULL OR ri.item_id = v_item_id);
  IF v_n <> 1 THEN
    RAISE EXCEPTION 'not_found';
  END IF;
  SELECT ri.id, ri.item_id, ri.qty, ri.price, ri.vat_rate INTO v_li
  FROM public.prod_receipt_items ri
  WHERE ri.receipt_id = v_r.id AND ri.company_id = v_company_id
    AND (v_line_id IS NULL OR ri.id = v_line_id)
    AND (v_item_id IS NULL OR ri.item_id = v_item_id);

  -- Effective price = latest posted correction of the line, else the line.
  v_old := COALESCE((
    SELECT c.new_price FROM public.prod_price_corrections c
    WHERE c.company_id = v_company_id AND c.receipt_item_id = v_li.id AND c.status = 'posted'
    ORDER BY c.number DESC
    LIMIT 1
  ), v_li.price);
  IF v_new = v_old THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  v_rate := COALESCE(v_li.vat_rate, 0);
  IF v_rate = 0 THEN
    v_delta := round((v_new - v_old) * v_li.qty, 2);
  ELSE
    v_s_new := public.prod_vat_split(v_li.qty, v_new, v_rate, v_r.prices_include_vat);
    v_s_old := public.prod_vat_split(v_li.qty, v_old, v_rate, v_r.prices_include_vat);
    v_delta := v_s_new.gross - v_s_old.gross;
    v_vat_delta := v_s_new.vat - v_s_old.vat;
  END IF;
  v_new_cost := public.prod_vat_unit_cost(v_new, v_rate, v_r.prices_include_vat, v_r.vat_deductible);
  v_old_cost := public.prod_vat_unit_cost(v_old, v_rate, v_r.prices_include_vat, v_r.vat_deductible);
  IF abs(v_delta) >= 1e12 THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  PERFORM public.prod_assert_date(v_company_id, public.prod_biz_date(v_doc_date), 'create',
                                  p_data, 'prod_price_corrections', v_id);

  PERFORM public.prod_lock_items_share(v_company_id, ARRAY[v_li.item_id]);
  -- Audit 20.11 (#3): descendant lots may sit in any warehouse.
  PERFORM public.prod_lock_stock(v_company_id, w.id, ARRAY[v_li.item_id])
  FROM (SELECT id FROM public.prod_warehouses WHERE company_id = v_company_id ORDER BY id) w;

  PERFORM pg_advisory_xact_lock(hashtextextended('prod_price_correction_no:' || v_company_id::text, 0));
  SELECT COALESCE(max(number), 0) + 1 INTO v_number
  FROM public.prod_price_corrections WHERE company_id = v_company_id;

  SELECT full_name INTO v_user_name FROM public.users WHERE id = auth.uid();

  INSERT INTO public.prod_price_corrections (
    id, company_id, number, doc_date, receipt_id, receipt_item_id, item_id, warehouse_id, supplier_id,
    qty, old_price, new_price, debt_delta, note, status, created_by, created_by_name, vat_delta
  ) VALUES (
    v_id, v_company_id, v_number, v_doc_date, v_r.id, v_li.id, v_li.item_id, v_r.warehouse_id, v_r.supplier_id,
    v_li.qty, v_old, v_new, v_delta, v_note, 'posted', auth.uid(), v_user_name, v_vat_delta
  );

  -- Revalue every lot of the line still holding stock in the receipt
  -- warehouse (the receipt lot + lots of earlier posted corrections).
  FOR v_lot IN
    WITH RECURSIVE tree AS (
      SELECT l.id
      FROM public.prod_lots l
      WHERE l.company_id = v_company_id
        AND l.item_id = v_li.item_id
        AND (
          (l.source_doc_type = 'receipt' AND l.source_doc_id = v_r.id AND l.warehouse_id = v_r.warehouse_id)
          OR (l.source_doc_type = 'price_correction' AND l.source_doc_id IN (
                SELECT c.id FROM public.prod_price_corrections c
                WHERE c.company_id = v_company_id AND c.receipt_item_id = v_li.id
                  AND c.status = 'posted' AND c.id <> v_id))
        )
      UNION
      SELECT ch.id
      FROM public.prod_lots ch
      JOIN tree t ON ch.origin_lot_id = t.id
      WHERE ch.company_id = v_company_id AND ch.item_id = v_li.item_id
        AND ch.source_doc_type IN ('transfer', 'sale_return')
    )
    SELECT x.*
    FROM (
      SELECT l.id, l.warehouse_id, l.lot_no, l.unit_cost, l.fat_pct, l.protein_pct, l.supplier_id, l.expiry_date,
             l.received_at, l.hold_status, l.hold_reason, l.hold_at, l.hold_by,
             l.opening_qty + COALESCE((
               SELECT sum(m.qty) FROM public.prod_stock_movements m
               WHERE m.lot_id = l.id AND m.company_id = l.company_id
             ), 0) AS remaining
      FROM public.prod_lots l
      WHERE l.company_id = v_company_id AND l.id IN (SELECT id FROM tree)
    ) x
    WHERE x.remaining > 0
    ORDER BY x.warehouse_id, length(x.lot_no), x.lot_no
  LOOP
    INSERT INTO public.prod_stock_movements (
      company_id, warehouse_id, item_id, qty, unit_cost, doc_type, doc_id, is_reversal, created_by,
      fat_pct, protein_pct, lot_id
    ) VALUES (
      v_company_id, v_lot.warehouse_id, v_li.item_id, -v_lot.remaining, v_lot.unit_cost, 'price_correction', v_id,
      false, auth.uid(), v_lot.fat_pct, v_lot.protein_pct, v_lot.id
    );

    v_new_lot := public.prod_add_lot(
      v_company_id, v_lot.warehouse_id, v_li.item_id, v_lot.remaining, v_new_cost,
      v_lot.fat_pct, v_lot.protein_pct, v_lot.supplier_id, 'price_correction', v_id, v_lot.id,
      v_lot.expiry_date, v_lot.received_at, NULL
    );
    UPDATE public.prod_lots
    SET hold_status = v_lot.hold_status, hold_reason = v_lot.hold_reason,
        hold_at = v_lot.hold_at, hold_by = v_lot.hold_by
    WHERE id = v_new_lot AND company_id = v_company_id;

    v_stock_qty := v_stock_qty + v_lot.remaining;
    v_stock_delta := v_stock_delta + round(v_lot.remaining * v_new_cost, 2) - round(v_lot.remaining * v_lot.unit_cost, 2);
    v_lots := v_lots || jsonb_build_array(jsonb_build_object(
      'old_lot_id', v_lot.id, 'new_lot_id', v_new_lot, 'qty', v_lot.remaining, 'old_unit_cost', v_lot.unit_cost
    ));
  END LOOP;

  v_consumed := GREATEST(v_li.qty - v_stock_qty, 0);
  v_variance := round((v_new_cost - v_old_cost) * v_consumed, 2);

  UPDATE public.prod_price_corrections
  SET stock_qty = v_stock_qty,
      stock_delta = v_stock_delta,
      consumed_qty = v_consumed,
      consumed_variance = v_variance,
      lots = v_lots
  WHERE id = v_id AND company_id = v_company_id;

  RETURN jsonb_build_object(
    'id', v_id, 'number', v_number, 'old_price', v_old, 'new_price', v_new,
    'debt_delta', v_delta, 'stock_qty', v_stock_qty, 'consumed_qty', v_consumed,
    'consumed_variance', v_variance, 'stock_delta', v_stock_delta, 'vat_delta', v_vat_delta
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.prod_change_item_unit(p_item_id uuid, p_new_unit text, p_factor numeric, p_note text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_role text;
  v_user_name text;
  v_old_unit text;
  v_conv_id uuid;
  v_wh record;
  v_lot record;
  v_recipe record;
  v_new_qty numeric;
  v_new_cost numeric;
  v_new_lot uuid;
  v_value numeric;
  v_q2 numeric;
  v_lot2 uuid;
BEGIN
  PERFORM public.assert_business_type('production');
  IF NOT public.has_permission('prod_catalog') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  SELECT role, full_name INTO v_role, v_user_name FROM public.users WHERE id = auth.uid();
  IF v_role IS NULL OR v_role NOT IN ('owner', 'admin') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  IF p_item_id IS NULL OR p_new_unit IS NULL
     OR p_new_unit NOT IN ('kg', 'l', 'g', 'pcs', 'm')
     OR p_factor IS NULL OR p_factor <= 0 OR p_factor > 1000000
     OR (p_note IS NOT NULL AND char_length(p_note) > 500) THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  SELECT unit INTO v_old_unit
  FROM public.prod_items
  WHERE id = p_item_id AND company_id = v_company_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not_found';
  END IF;
  IF v_old_unit = p_new_unit THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  INSERT INTO public.prod_unit_conversions (company_id, item_id, old_unit, new_unit, factor, note, created_by, created_by_name)
  VALUES (v_company_id, p_item_id, v_old_unit, p_new_unit, p_factor, NULLIF(btrim(p_note), ''), auth.uid(), v_user_name)
  RETURNING id INTO v_conv_id;

  FOR v_wh IN
    SELECT DISTINCT l.warehouse_id
    FROM public.prod_lots l
    WHERE l.company_id = v_company_id AND l.item_id = p_item_id
    ORDER BY l.warehouse_id
  LOOP
    PERFORM public.prod_lock_stock(v_company_id, v_wh.warehouse_id, ARRAY[p_item_id]);
  END LOOP;

  FOR v_lot IN
    SELECT x.*
    FROM (
      SELECT l.id, l.warehouse_id, l.lot_no, l.unit_cost, l.fat_pct, l.protein_pct, l.supplier_id,
             l.expiry_date, l.received_at, l.hold_status, l.hold_reason, l.hold_at, l.hold_by,
             l.opening_qty + COALESCE((
               SELECT sum(m.qty) FROM public.prod_stock_movements m
               WHERE m.lot_id = l.id AND m.company_id = l.company_id
             ), 0) AS remaining
      FROM public.prod_lots l
      WHERE l.company_id = v_company_id AND l.item_id = p_item_id
    ) x
    WHERE x.remaining <> 0
    ORDER BY x.warehouse_id, length(x.lot_no), x.lot_no
  LOOP
    IF v_lot.remaining < 0 THEN
      RAISE EXCEPTION 'insufficient_stock' USING DETAIL = p_item_id::text;
    END IF;

    v_new_qty := round(v_lot.remaining * p_factor, 3);
    IF v_new_qty <= 0 OR v_new_qty >= 1e11 THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;
    -- Audit 20.11 (#4): no value lost to 2-decimal unit cost. Base cost is
    -- floored; v_q2 units carry +0.01 so the lot value stays exact.
    v_value := round(v_lot.remaining * v_lot.unit_cost, 2);
    v_new_cost := floor(v_value / v_new_qty * 100) / 100;
    v_q2 := LEAST(round((v_value - round(v_new_qty * v_new_cost, 2)) * 100, 3), v_new_qty);
    IF v_q2 < 0 THEN v_q2 := 0; END IF;
    IF v_new_cost >= 1e12 THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;

    INSERT INTO public.prod_stock_movements (
      company_id, warehouse_id, item_id, qty, unit_cost, doc_type, doc_id, is_reversal, created_by,
      fat_pct, protein_pct, lot_id
    ) VALUES (
      v_company_id, v_lot.warehouse_id, p_item_id, -v_lot.remaining, v_lot.unit_cost, 'conversion', v_conv_id, false, auth.uid(),
      v_lot.fat_pct, v_lot.protein_pct, v_lot.id
    );

    v_lot2 := NULL;
    IF v_q2 > 0 THEN
      v_lot2 := public.prod_add_lot(
        v_company_id, v_lot.warehouse_id, p_item_id, v_q2, v_new_cost + 0.01,
        v_lot.fat_pct, v_lot.protein_pct, v_lot.supplier_id, 'conversion', v_conv_id, v_lot.id,
        v_lot.expiry_date, v_lot.received_at, NULL
      );
      v_new_qty := v_new_qty - v_q2;
    END IF;
    IF v_new_qty <= 0 THEN
      v_new_lot := v_lot2;
    ELSE
    v_new_lot := public.prod_add_lot(
      v_company_id, v_lot.warehouse_id, p_item_id, v_new_qty, v_new_cost,
      v_lot.fat_pct, v_lot.protein_pct, v_lot.supplier_id, 'conversion', v_conv_id, v_lot.id,
      v_lot.expiry_date, v_lot.received_at, NULL
    );
    END IF;
    IF v_lot.hold_status <> 'free' THEN
      UPDATE public.prod_lots
      SET hold_status = v_lot.hold_status, hold_reason = v_lot.hold_reason,
          hold_at = v_lot.hold_at, hold_by = v_lot.hold_by
      WHERE id IN (v_new_lot, v_lot2) AND company_id = v_company_id;
    END IF;
  END LOOP;

  UPDATE public.prod_recipe_lines l
  SET qty = GREATEST(round(l.qty * p_factor, 4), 0.0001)
  WHERE l.company_id = v_company_id AND l.item_id = p_item_id;

  UPDATE public.prod_recipes r
  SET version = r.version + 1, updated_at = now()
  WHERE r.company_id = v_company_id
    AND EXISTS (SELECT 1 FROM public.prod_recipe_lines l WHERE l.recipe_id = r.id AND l.item_id = p_item_id);

  UPDATE public.prod_recipes r
  SET output_qty = GREATEST(round(r.output_qty * p_factor, 4), 0.0001),
      version = r.version + 1, updated_at = now()
  WHERE r.company_id = v_company_id AND r.item_id = p_item_id;

  -- NEW: version history of every rewritten recipe.
  FOR v_recipe IN
    SELECT r.id
    FROM public.prod_recipes r
    WHERE r.company_id = v_company_id
      AND (r.item_id = p_item_id
           OR EXISTS (SELECT 1 FROM public.prod_recipe_lines l
                      WHERE l.recipe_id = r.id AND l.company_id = r.company_id AND l.item_id = p_item_id))
    ORDER BY r.id
  LOOP
    PERFORM public.prod_recipe_snapshot(v_company_id, v_recipe.id);
  END LOOP;

  UPDATE public.prod_items
  SET unit = p_new_unit,
      min_stock = CASE WHEN min_stock IS NULL THEN NULL ELSE round(min_stock * p_factor, 3) END,
      max_stock = CASE WHEN max_stock IS NULL THEN NULL ELSE round(max_stock * p_factor, 3) END,
      updated_at = now()
  WHERE id = p_item_id AND company_id = v_company_id;

  RETURN v_conv_id;
END;
$function$;

CREATE OR REPLACE FUNCTION public.prod_reverse_document(p_company_id uuid, p_doc_type text, p_doc_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_rec record;
  v_lot record;
  v_rem numeric;
  v_new_lot uuid;
BEGIN
  IF p_company_id IS NULL OR p_doc_type IS NULL OR p_doc_id IS NULL THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  -- Audit 20.11 (#1): rule 6 of the hardening, for EVERY caller (milk intake
  -- cancel, lab amend, receipt-internal cancel too, not only prod_cancel_document).
  IF EXISTS (
    SELECT 1
    FROM (
      SELECT m.item_id, min(m.created_at) AS posted_at
      FROM public.prod_stock_movements m
      WHERE m.company_id = p_company_id AND m.doc_type = p_doc_type AND m.doc_id = p_doc_id
        AND NOT m.is_reversal
      GROUP BY m.item_id
    ) d
    JOIN public.prod_unit_conversions uc
      ON uc.company_id = p_company_id AND uc.item_id = d.item_id AND uc.created_at > d.posted_at
  ) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'unit_changed';
  END IF;

  FOR v_rec IN
    SELECT DISTINCT m.warehouse_id, m.item_id
    FROM public.prod_stock_movements m
    WHERE m.company_id = p_company_id AND m.doc_type = p_doc_type
      AND m.doc_id = p_doc_id AND NOT m.is_reversal
    ORDER BY m.item_id, m.warehouse_id
  LOOP
    PERFORM public.prod_lock_stock(p_company_id, v_rec.warehouse_id, ARRAY[v_rec.item_id]);
  END LOOP;

  -- Check: every lot that loses qty must still hold it.
  FOR v_rec IN
    SELECT t.target_lot, t.item_id, -sum(t.qty) AS delta
    FROM (
      SELECT m.item_id, m.qty,
             COALESCE(m.lot_id, (
               SELECT o.id FROM public.prod_lots o
               WHERE o.company_id = m.company_id AND o.warehouse_id = m.warehouse_id
                 AND o.item_id = m.item_id AND o.is_opening
             )) AS target_lot
      FROM public.prod_stock_movements m
      WHERE m.company_id = p_company_id AND m.doc_type = p_doc_type
        AND m.doc_id = p_doc_id AND NOT m.is_reversal
    ) t
    GROUP BY t.target_lot, t.item_id
  LOOP
    IF v_rec.delta < 0 THEN
      IF v_rec.target_lot IS NULL THEN
        RAISE EXCEPTION 'insufficient_stock' USING DETAIL = v_rec.item_id::text;
      END IF;
      v_rem := public.prod_lot_remaining(p_company_id, v_rec.target_lot);
      IF v_rem + v_rec.delta < 0 THEN
        RAISE EXCEPTION 'insufficient_stock' USING DETAIL = v_rec.item_id::text;
      END IF;
    END IF;
  END LOOP;

  -- Mirror rows. Snapshot of the originals is taken at loop start, so the
  -- reversal rows inserted inside the loop are never revisited.
  FOR v_rec IN
    SELECT m.*,
           (SELECT o.id FROM public.prod_lots o
            WHERE o.company_id = m.company_id AND o.warehouse_id = m.warehouse_id
              AND o.item_id = m.item_id AND o.is_opening) AS opening_lot
    FROM public.prod_stock_movements m
    WHERE m.company_id = p_company_id AND m.doc_type = p_doc_type
      AND m.doc_id = p_doc_id AND NOT m.is_reversal
    ORDER BY m.item_id, m.warehouse_id, m.created_at, m.id
  LOOP
    IF v_rec.lot_id IS NOT NULL THEN
      INSERT INTO public.prod_stock_movements (
        company_id, warehouse_id, item_id, qty, unit_cost, doc_type, doc_id, is_reversal, created_by,
        fat_pct, protein_pct, lot_id
      ) VALUES (
        p_company_id, v_rec.warehouse_id, v_rec.item_id, -v_rec.qty, v_rec.unit_cost, p_doc_type, p_doc_id, true, auth.uid(),
        v_rec.fat_pct, v_rec.protein_pct, v_rec.lot_id
      );
    ELSIF v_rec.opening_lot IS NOT NULL THEN
      -- Legacy row -> the key's opening lot, at the opening lot's values.
      SELECT l.unit_cost, l.fat_pct, l.protein_pct INTO v_lot
      FROM public.prod_lots l WHERE l.id = v_rec.opening_lot AND l.company_id = p_company_id;
      INSERT INTO public.prod_stock_movements (
        company_id, warehouse_id, item_id, qty, unit_cost, doc_type, doc_id, is_reversal, created_by,
        fat_pct, protein_pct, lot_id
      ) VALUES (
        p_company_id, v_rec.warehouse_id, v_rec.item_id, -v_rec.qty, v_lot.unit_cost, p_doc_type, p_doc_id, true, auth.uid(),
        v_lot.fat_pct, v_lot.protein_pct, v_rec.opening_lot
      );
    ELSE
      -- Legacy outflow reversal without an opening lot (the check above
      -- guarantees -qty > 0 here): fresh lot at the original movement cost.
      INSERT INTO public.prod_lots (
        company_id, warehouse_id, item_id, lot_no, received_at, opening_qty, unit_cost,
        fat_pct, protein_pct, supplier_id, source_doc_type, source_doc_id, origin_lot_id,
        expiry_date, is_opening
      ) VALUES (
        p_company_id, v_rec.warehouse_id, v_rec.item_id, public.prod_next_lot_no(p_company_id),
        v_rec.created_at, 0, v_rec.unit_cost,
        v_rec.fat_pct, v_rec.protein_pct, NULL, 'legacy_reversal', p_doc_id, NULL,
        NULL, false
      )
      RETURNING id INTO v_new_lot;
      INSERT INTO public.prod_stock_movements (
        company_id, warehouse_id, item_id, qty, unit_cost, doc_type, doc_id, is_reversal, created_by,
        fat_pct, protein_pct, lot_id
      ) VALUES (
        p_company_id, v_rec.warehouse_id, v_rec.item_id, -v_rec.qty, v_rec.unit_cost, p_doc_type, p_doc_id, true, auth.uid(),
        v_rec.fat_pct, v_rec.protein_pct, v_new_lot
      );
    END IF;
  END LOOP;
END;
$function$;

CREATE OR REPLACE FUNCTION public.prod_cancel_document(p_doc_type text, p_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_key text;
  v_role text;
  v_status text;
  v_receipt_id uuid;
  v_corr_line uuid;
  v_corr_number integer;
  v_sale_id uuid;
  v_date timestamptz;
  v_created_by uuid;
  v_posted_by uuid;
  v_entity text;
BEGIN
  PERFORM public.assert_business_type('production');

  v_key := CASE p_doc_type
    WHEN 'receipt' THEN 'prod_receipts'
    WHEN 'production' THEN 'prod_production'
    WHEN 'processing' THEN 'prod_processing'
    WHEN 'transfer' THEN 'prod_stock'
    WHEN 'separation' THEN 'prod_production'
    WHEN 'writeoff' THEN 'prod_stock'
    WHEN 'stock_count' THEN 'prod_stock'
    WHEN 'opening_balance' THEN 'prod_stock'
    WHEN 'price_correction' THEN 'prod_receipts'
    WHEN 'sale' THEN 'prod_sales'
    WHEN 'sale_return' THEN 'prod_sales'
  END;
  IF v_key IS NULL OR p_id IS NULL THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  IF NOT public.has_permission(v_key) THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  SELECT role INTO v_role FROM public.users WHERE id = auth.uid();
  IF v_role IS NULL OR v_role NOT IN ('owner', 'admin') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  IF p_doc_type = 'receipt' THEN
    v_entity := 'prod_receipts';
    SELECT status, doc_date, created_by INTO v_status, v_date, v_created_by FROM public.prod_receipts
    WHERE id = p_id AND company_id = v_company_id FOR UPDATE;
  ELSIF p_doc_type = 'production' THEN
    v_entity := 'prod_productions';
    SELECT status, doc_date, created_by INTO v_status, v_date, v_created_by FROM public.prod_productions
    WHERE id = p_id AND company_id = v_company_id FOR UPDATE;
  ELSIF p_doc_type = 'processing' THEN
    v_entity := 'prod_processings';
    SELECT status, doc_date, created_by INTO v_status, v_date, v_created_by FROM public.prod_processings
    WHERE id = p_id AND company_id = v_company_id FOR UPDATE;
  ELSIF p_doc_type = 'separation' THEN
    v_entity := 'prod_separations';
    SELECT status, doc_date, created_by INTO v_status, v_date, v_created_by FROM public.prod_separations
    WHERE id = p_id AND company_id = v_company_id FOR UPDATE;
  ELSIF p_doc_type = 'writeoff' THEN
    v_entity := 'prod_writeoffs';
    SELECT status, doc_date, created_by INTO v_status, v_date, v_created_by FROM public.prod_writeoffs
    WHERE id = p_id AND company_id = v_company_id FOR UPDATE;
  ELSIF p_doc_type = 'stock_count' THEN
    v_entity := 'prod_stock_counts';
    SELECT status, doc_date, created_by, posted_by INTO v_status, v_date, v_created_by, v_posted_by
    FROM public.prod_stock_counts
    WHERE id = p_id AND company_id = v_company_id FOR UPDATE;
  ELSIF p_doc_type = 'opening_balance' THEN
    v_entity := 'prod_openings';
    SELECT status, doc_date, created_by INTO v_status, v_date, v_created_by FROM public.prod_openings
    WHERE id = p_id AND company_id = v_company_id FOR UPDATE;
  ELSIF p_doc_type = 'price_correction' THEN
    v_entity := 'prod_price_corrections';
    -- receipt_id is immutable: read it unlocked, lock the receipt, then the
    -- correction.
    SELECT receipt_id INTO v_receipt_id FROM public.prod_price_corrections
    WHERE id = p_id AND company_id = v_company_id;
    IF v_receipt_id IS NOT NULL THEN
      PERFORM 1 FROM public.prod_receipts
      WHERE id = v_receipt_id AND company_id = v_company_id FOR UPDATE;
    END IF;
    SELECT status, receipt_item_id, number, doc_date, created_by
    INTO v_status, v_corr_line, v_corr_number, v_date, v_created_by
    FROM public.prod_price_corrections
    WHERE id = p_id AND company_id = v_company_id FOR UPDATE;
  ELSIF p_doc_type = 'sale' THEN
    v_entity := 'prod_sales';
    SELECT status, doc_date, created_by INTO v_status, v_date, v_created_by FROM public.prod_sales
    WHERE id = p_id AND company_id = v_company_id FOR UPDATE;
  ELSIF p_doc_type = 'sale_return' THEN
    v_entity := 'prod_sale_returns';
    -- sale_id is immutable: read it unlocked, lock the sale, then the return.
    SELECT sale_id INTO v_sale_id FROM public.prod_sale_returns
    WHERE id = p_id AND company_id = v_company_id;
    IF v_sale_id IS NOT NULL THEN
      PERFORM 1 FROM public.prod_sales
      WHERE id = v_sale_id AND company_id = v_company_id FOR UPDATE;
    END IF;
    SELECT status, doc_date, created_by INTO v_status, v_date, v_created_by FROM public.prod_sale_returns
    WHERE id = p_id AND company_id = v_company_id FOR UPDATE;
  ELSE
    v_entity := 'prod_transfers';
    SELECT status, doc_date, created_by INTO v_status, v_date, v_created_by FROM public.prod_transfers
    WHERE id = p_id AND company_id = v_company_id FOR UPDATE;
  END IF;

  IF v_status IS NULL THEN
    RAISE EXCEPTION 'not_found';
  END IF;
  IF v_status = 'cancelled' THEN
    RAISE EXCEPTION 'already_cancelled';
  END IF;
  IF p_doc_type = 'stock_count' AND v_status <> 'posted' THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  PERFORM public.prod_ctl_cancel(v_company_id, v_entity, p_id, public.prod_biz_date(v_date),
                                 ARRAY[v_created_by, v_posted_by], p_doc_type);

  IF p_doc_type = 'receipt' AND EXISTS (
    SELECT 1 FROM public.prod_milk_intakes
    WHERE company_id = v_company_id AND receipt_id = p_id AND status <> 'cancelled'
  ) THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  IF p_doc_type = 'receipt' AND EXISTS (
    SELECT 1 FROM public.prod_price_corrections
    WHERE company_id = v_company_id AND receipt_id = p_id AND status = 'posted'
  ) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'has_price_correction';
  END IF;

  IF p_doc_type = 'price_correction' THEN
    IF EXISTS (
      SELECT 1 FROM public.prod_price_corrections c
      WHERE c.company_id = v_company_id AND c.receipt_item_id = v_corr_line
        AND c.status = 'posted' AND c.number > v_corr_number
    ) THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'not_latest';
    END IF;
  END IF;

  IF p_doc_type = 'sale' THEN
    IF EXISTS (
      SELECT 1 FROM public.prod_sale_returns
      WHERE company_id = v_company_id AND sale_id = p_id AND status = 'posted'
    ) THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'has_returns';
    END IF;
    IF EXISTS (
      SELECT 1 FROM public.prod_sale_items si
      JOIN public.prod_items it ON it.id = si.item_id AND it.company_id = si.company_id
      WHERE si.company_id = v_company_id AND si.sale_id = p_id AND it.unit <> si.unit
    ) THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'unit_changed';
    END IF;
  END IF;

  -- HARDENING (rule 6): every other stock document. An item of this
  -- document whose unit was converted after the document hit the ledger
  -- would be reversed in the old unit into new-unit lots.
  IF p_doc_type <> 'sale' AND EXISTS (
    SELECT 1
    FROM (
      SELECT m.item_id, min(m.created_at) AS posted_at
      FROM public.prod_stock_movements m
      WHERE m.company_id = v_company_id AND m.doc_type = p_doc_type AND m.doc_id = p_id
        AND NOT m.is_reversal
      GROUP BY m.item_id
    ) d
    JOIN public.prod_unit_conversions uc
      ON uc.company_id = v_company_id AND uc.item_id = d.item_id AND uc.created_at > d.posted_at
  ) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'unit_changed';
  END IF;

  PERFORM public.prod_reverse_document(v_company_id, p_doc_type, p_id);

  IF p_doc_type = 'receipt' THEN
    UPDATE public.prod_receipts
    SET status = 'cancelled', cancelled_at = now(), cancelled_by = auth.uid()
    WHERE id = p_id AND company_id = v_company_id;
  ELSIF p_doc_type = 'production' THEN
    UPDATE public.prod_productions
    SET status = 'cancelled', cancelled_at = now(), cancelled_by = auth.uid()
    WHERE id = p_id AND company_id = v_company_id;
    -- Audit 20.11 (#7 costing): stale overhead allocation of a cancelled run.
    DELETE FROM public.prod_overhead_allocations
    WHERE company_id = v_company_id AND production_id = p_id;
  ELSIF p_doc_type = 'processing' THEN
    UPDATE public.prod_processings
    SET status = 'cancelled', cancelled_at = now(), cancelled_by = auth.uid()
    WHERE id = p_id AND company_id = v_company_id;
  ELSIF p_doc_type = 'separation' THEN
    UPDATE public.prod_separations
    SET status = 'cancelled', cancelled_at = now(), cancelled_by = auth.uid()
    WHERE id = p_id AND company_id = v_company_id;
  ELSIF p_doc_type = 'writeoff' THEN
    UPDATE public.prod_writeoffs
    SET status = 'cancelled', cancelled_at = now(), cancelled_by = auth.uid()
    WHERE id = p_id AND company_id = v_company_id;
  ELSIF p_doc_type = 'stock_count' THEN
    UPDATE public.prod_stock_counts
    SET status = 'cancelled', cancelled_at = now(), cancelled_by = auth.uid(), updated_at = now()
    WHERE id = p_id AND company_id = v_company_id;
  ELSIF p_doc_type = 'opening_balance' THEN
    UPDATE public.prod_openings
    SET status = 'cancelled', cancelled_at = now(), cancelled_by = auth.uid()
    WHERE id = p_id AND company_id = v_company_id;
  ELSIF p_doc_type = 'price_correction' THEN
    UPDATE public.prod_price_corrections
    SET status = 'cancelled', cancelled_at = now(), cancelled_by = auth.uid()
    WHERE id = p_id AND company_id = v_company_id;
  ELSIF p_doc_type = 'sale' THEN
    UPDATE public.prod_sales
    SET status = 'cancelled', cancelled_at = now(), cancelled_by = auth.uid()
    WHERE id = p_id AND company_id = v_company_id;
  ELSIF p_doc_type = 'sale_return' THEN
    UPDATE public.prod_sale_returns
    SET status = 'cancelled', cancelled_at = now(), cancelled_by = auth.uid()
    WHERE id = p_id AND company_id = v_company_id;
  ELSE
    UPDATE public.prod_transfers
    SET status = 'cancelled', cancelled_at = now(), cancelled_by = auth.uid()
    WHERE id = p_id AND company_id = v_company_id;
  END IF;
END;
$function$;

CREATE OR REPLACE FUNCTION public.prod_create_production(p_data jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_user_name text;
  v_doc_date timestamptz;
  v_biz date;
  v_warehouse_id uuid;
  v_output_warehouse_id uuid;
  v_output_item_id uuid;
  v_output_qty numeric;
  v_hdr_item uuid;
  v_hdr_qty numeric;
  v_note text;
  v_line jsonb;
  v_item_ids uuid[] := '{}';
  v_qtys numeric[] := '{}';
  v_costs numeric[] := '{}';
  v_totals numeric[] := '{}';
  v_planned numeric[] := '{}';
  v_picks jsonb[] := '{}';
  v_item_id uuid;
  v_qty numeric;
  v_planned_qty numeric;
  v_res jsonb;
  v_line_cost numeric;
  v_total_cost numeric := 0;
  v_unit_cost numeric;
  v_out_type text;
  v_out_active boolean;
  v_out_unit text;
  v_out_weight numeric;
  v_out_sale numeric;
  v_recipe_id uuid;
  v_recipe_item_id uuid;
  v_recipe_version integer;
  v_recipe_out numeric;
  v_set public.prod_control_settings%ROWTYPE;
  v_tol numeric;
  v_rl record;
  v_actual numeric;
  v_plan numeric;
  v_dev numeric;
  v_max_dev numeric := 0;
  v_in_sum numeric := 0;
  v_rl_sum numeric := 0;
  v_expected numeric;
  v_bad boolean := false;
  v_extra uuid[];
  v_ctl jsonb;
  v_deviation boolean := false;
  v_method text;
  v_o_items uuid[] := '{}';
  v_o_qtys numeric[] := '{}';
  v_o_whs uuid[] := '{}';
  v_o_shares numeric[] := '{}';
  v_o_refs numeric[] := '{}';
  v_o_w numeric[] := '{}';
  v_o_cost numeric[] := '{}';
  v_o_unit numeric[] := '{}';
  v_o_lot uuid;
  v_o_wh uuid;
  v_share numeric;
  v_ref numeric;
  v_w numeric;
  v_w_sum numeric := 0;
  v_alloc numeric := 0;
  v_n integer;
  v_outputs jsonb := '[]'::jsonb;
  v_id uuid;
  v_number integer;
  i integer;
  v_plan_id uuid;
  v_plan_item uuid;
  v_plan_status text;
BEGIN
  PERFORM public.assert_business_type('production');
  IF NOT public.has_permission('prod_production') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  IF p_data IS NULL OR jsonb_typeof(p_data) <> 'object' THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  v_doc_date := COALESCE(public.prod_jts(p_data, 'doc_date'), now());
  v_biz := public.prod_biz_date(v_doc_date);
  v_warehouse_id := public.prod_juuid(p_data, 'warehouse_id');
  v_output_warehouse_id := public.prod_juuid(p_data, 'output_warehouse_id');
  v_hdr_item := public.prod_juuid(p_data, 'output_item_id');
  v_hdr_qty := public.prod_jnum(p_data, 'output_qty', 3);
  v_note := public.prod_jtext(p_data, 'note', 500);
  v_recipe_id := public.prod_juuid(p_data, 'recipe_id');
  v_method := COALESCE(public.prod_jtext(p_data, 'allocation_method', 20), 'mass');
  v_plan_id := public.prod_juuid(p_data, 'plan_id');
  v_id := gen_random_uuid();
  v_ctl := public.prod_ctl_ctx(p_data, v_biz, 'prod_productions');

  IF v_method NOT IN ('mass', 'value', 'fixed') THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'allocation_method';
  END IF;

  PERFORM public.prod_require_warehouse(v_company_id, v_warehouse_id);
  v_output_warehouse_id := COALESCE(v_output_warehouse_id, v_warehouse_id);

  -- Output list (main first).
  IF p_data->'outputs' IS NULL OR jsonb_typeof(p_data->'outputs') = 'null' THEN
    IF v_hdr_item IS NULL OR v_hdr_qty IS NULL OR v_hdr_qty <= 0 THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;
    v_o_items := ARRAY[v_hdr_item];
    v_o_qtys := ARRAY[v_hdr_qty];
    v_o_whs := ARRAY[v_output_warehouse_id];
    v_o_shares := ARRAY[NULL::numeric];
    v_o_refs := ARRAY[NULL::numeric];
  ELSE
    IF jsonb_typeof(p_data->'outputs') <> 'array'
       OR jsonb_array_length(p_data->'outputs') NOT BETWEEN 1 AND 20 THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'outputs';
    END IF;
    FOR v_line IN SELECT * FROM jsonb_array_elements(p_data->'outputs')
    LOOP
      IF jsonb_typeof(v_line) <> 'object' THEN
        RAISE EXCEPTION 'invalid_input' USING DETAIL = 'outputs';
      END IF;
      v_item_id := public.prod_juuid(v_line, 'item_id');
      v_qty := public.prod_jnum(v_line, 'qty', 3);
      v_o_wh := COALESCE(public.prod_juuid(v_line, 'output_warehouse_id'), v_output_warehouse_id);
      v_share := public.prod_jnum(v_line, 'share_pct', 4);
      v_ref := public.prod_jnum(v_line, 'ref_price', 2);
      IF v_item_id IS NULL OR v_qty IS NULL OR v_qty <= 0 OR v_item_id = ANY (v_o_items)
         OR (v_share IS NOT NULL AND v_share NOT BETWEEN 0 AND 100)
         OR (v_ref IS NOT NULL AND v_ref < 0) THEN
        RAISE EXCEPTION 'invalid_input' USING DETAIL = 'outputs';
      END IF;
      v_o_items := v_o_items || v_item_id;
      v_o_qtys := v_o_qtys || v_qty;
      v_o_whs := v_o_whs || v_o_wh;
      v_o_shares := array_append(v_o_shares, v_share);
      v_o_refs := array_append(v_o_refs, v_ref);
    END LOOP;
    IF (v_hdr_item IS NOT NULL AND v_hdr_item <> v_o_items[1])
       OR (v_hdr_qty IS NOT NULL AND v_hdr_qty <> v_o_qtys[1]) THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'outputs';
    END IF;
  END IF;
  v_n := cardinality(v_o_items);
  v_output_item_id := v_o_items[1];
  v_output_qty := v_o_qtys[1];

  -- Output items / warehouses + allocation weights.
  FOR i IN 1 .. v_n
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM public.prod_warehouses
      WHERE id = v_o_whs[i] AND company_id = v_company_id AND is_active
    ) THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;
    SELECT item_type, is_active, unit, weight_kg, sale_price
    INTO v_out_type, v_out_active, v_out_unit, v_out_weight, v_out_sale
    FROM public.prod_items
    WHERE id = v_o_items[i] AND company_id = v_company_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'not_found';
    END IF;
    IF NOT v_out_active OR v_out_type NOT IN ('finished', 'semi') THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;
    IF v_n = 1 THEN
      v_w := 1;
    ELSIF v_method = 'mass' THEN
      v_w := public.prod_qty_kg(v_o_qtys[i], v_out_unit, v_out_weight);
      IF v_w IS NULL THEN
        RAISE EXCEPTION 'invalid_input' USING DETAIL = 'output_weight';
      END IF;
    ELSIF v_method = 'value' THEN
      v_ref := COALESCE(v_o_refs[i], v_out_sale);
      IF v_ref IS NULL THEN
        RAISE EXCEPTION 'invalid_input' USING DETAIL = 'ref_price';
      END IF;
      v_o_refs[i] := v_ref;
      v_w := v_ref * v_o_qtys[i];
    ELSE
      IF v_o_shares[i] IS NULL THEN
        RAISE EXCEPTION 'invalid_input' USING DETAIL = 'share_pct';
      END IF;
      v_w := v_o_shares[i];
    END IF;
    v_o_w := v_o_w || v_w;
    v_w_sum := v_w_sum + v_w;
  END LOOP;
  IF v_n > 1 THEN
    IF v_method = 'fixed' AND v_w_sum <> 100 THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'share_pct';
    END IF;
    IF v_w_sum <= 0 THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = CASE v_method WHEN 'mass' THEN 'output_weight'
        WHEN 'value' THEN 'ref_price' ELSE 'share_pct' END;
    END IF;
  END IF;

  IF v_recipe_id IS NOT NULL THEN
    SELECT item_id, version, output_qty INTO v_recipe_item_id, v_recipe_version, v_recipe_out
    FROM public.prod_recipes
    WHERE id = v_recipe_id AND company_id = v_company_id
    FOR SHARE;
    IF NOT FOUND OR v_recipe_item_id <> v_output_item_id THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;
  END IF;

  IF jsonb_typeof(p_data->'components') IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;
  IF jsonb_array_length(p_data->'components') NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  FOR v_line IN SELECT * FROM jsonb_array_elements(p_data->'components')
  LOOP
    v_item_id := public.prod_juuid(v_line, 'item_id');
    v_qty := public.prod_jnum(v_line, 'qty', 3);
    v_planned_qty := public.prod_jnum(v_line, 'planned_qty', 4);
    IF v_item_id IS NULL OR v_qty IS NULL OR v_qty <= 0
       OR v_item_id = ANY (v_o_items)
       OR v_item_id = ANY (v_item_ids)
       OR (v_planned_qty IS NOT NULL AND v_planned_qty < 0) THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;
    v_item_ids := v_item_ids || v_item_id;
    v_qtys := v_qtys || v_qty;
    v_planned := array_append(v_planned, v_planned_qty);
    v_picks := array_append(v_picks, v_line->'lots');
  END LOOP;

  IF (SELECT count(*) FROM public.prod_items
      WHERE company_id = v_company_id AND id = ANY (v_item_ids)) <> cardinality(v_item_ids) THEN
    RAISE EXCEPTION 'not_found';
  END IF;

  -- 19: optional plan line (row FOR UPDATE before the period row).
  IF v_plan_id IS NOT NULL THEN
    SELECT item_id, status INTO v_plan_item, v_plan_status
    FROM public.prod_production_plans
    WHERE id = v_plan_id AND company_id = v_company_id
    FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'not_found';
    END IF;
    IF v_plan_status <> 'planned' THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'plan_not_open';
    END IF;
    IF v_plan_item <> v_output_item_id THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'plan_item';
    END IF;
  END IF;

  PERFORM public.prod_assert_date(v_company_id, v_biz, 'create', p_data, 'prod_productions', v_id);

  -- Rule 1 (17): yield against the recipe, MAIN output only.
  IF v_recipe_id IS NULL THEN
    PERFORM public.prod_ctl_require(v_company_id, 'production_no_recipe', p_data, 'prod_productions', v_id,
      jsonb_build_object('output_item_id', v_output_item_id, 'output_qty', v_output_qty));
  ELSE
    v_set := public.prod_ctl_settings(v_company_id);
    v_tol := v_set.production_tolerance_pct / 100;
    FOR v_rl IN
      SELECT l.item_id, l.qty
      FROM public.prod_recipe_lines l
      WHERE l.recipe_id = v_recipe_id AND l.company_id = v_company_id
    LOOP
      v_plan := v_rl.qty * v_output_qty / v_recipe_out;
      v_actual := COALESCE((SELECT q FROM unnest(v_item_ids, v_qtys) AS c(id, q) WHERE c.id = v_rl.item_id), 0);
      v_in_sum := v_in_sum + v_actual;
      v_rl_sum := v_rl_sum + v_rl.qty;
      IF v_plan > 0 THEN
        v_dev := abs(v_actual - v_plan) / v_plan;
        v_max_dev := GREATEST(v_max_dev, v_dev);
        IF v_dev > v_tol THEN
          v_bad := true;
        END IF;
      END IF;
      FOR i IN 1 .. cardinality(v_item_ids)
      LOOP
        IF v_item_ids[i] = v_rl.item_id THEN
          v_planned[i] := round(v_plan, 4);
        END IF;
      END LOOP;
    END LOOP;

    SELECT array_agg(c.id) INTO v_extra
    FROM unnest(v_item_ids) AS c(id)
    WHERE NOT EXISTS (SELECT 1 FROM public.prod_recipe_lines l
                      WHERE l.recipe_id = v_recipe_id AND l.company_id = v_company_id AND l.item_id = c.id);
    IF v_extra IS NOT NULL THEN
      v_bad := true;
    END IF;

    IF v_rl_sum > 0 THEN
      v_expected := v_recipe_out * v_in_sum / v_rl_sum;
      IF v_expected <= 0 OR abs(v_output_qty - v_expected) / v_expected > v_tol THEN
        v_bad := true;
      END IF;
    END IF;

    IF v_bad THEN
      PERFORM public.prod_ctl_require(v_company_id, 'production_yield', p_data, 'prod_productions', v_id,
        jsonb_build_object('recipe_id', v_recipe_id, 'output_qty', v_output_qty,
                           'expected_output', round(v_expected, 3), 'max_component_dev_pct', round(v_max_dev * 100, 2),
                           'extra_components', to_jsonb(v_extra), 'tolerance_pct', v_set.production_tolerance_pct));
    END IF;
  END IF;

  PERFORM public.prod_lock_items_share(v_company_id, v_o_items || v_item_ids);

  -- Stock locks (sorted; source warehouse only), then consume under them.
  PERFORM public.prod_lock_stock(v_company_id, v_warehouse_id, v_item_ids);

  FOR i IN 1 .. cardinality(v_item_ids)
  LOOP
    v_res := public.prod_consume(v_company_id, v_warehouse_id, v_item_ids[i], v_qtys[i],
                                 'production', v_id, v_picks[i], 'strict', v_ctl);
    v_line_cost := (v_res->>'cost')::numeric;
    v_totals := v_totals || v_line_cost;
    v_costs := v_costs || round(v_line_cost / v_qtys[i], 2);
    v_total_cost := v_total_cost + v_line_cost;
    v_deviation := v_deviation OR COALESCE((v_res->>'deviation')::boolean, false);
  END LOOP;

  IF v_total_cost >= 1e12 THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  -- Cost split (last output takes the rounding remainder).
  FOR i IN 1 .. v_n
  LOOP
    IF i < v_n THEN
      v_line_cost := round(v_total_cost * v_o_w[i] / v_w_sum, 2);
      v_alloc := v_alloc + v_line_cost;
    ELSE
      v_line_cost := v_total_cost - v_alloc;
    END IF;
    IF v_line_cost < 0 THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'allocation';
    END IF;
    v_o_cost := v_o_cost || v_line_cost;
    v_unit_cost := round(v_line_cost / v_o_qtys[i], 2);
    IF v_unit_cost >= 1e12 THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;
    v_o_unit := v_o_unit || v_unit_cost;
  END LOOP;
  v_unit_cost := v_o_unit[1];

  PERFORM pg_advisory_xact_lock(hashtextextended('prod_production_no:' || v_company_id::text, 0));
  SELECT COALESCE(max(number), 0) + 1 INTO v_number
  FROM public.prod_productions WHERE company_id = v_company_id;

  SELECT full_name INTO v_user_name FROM public.users WHERE id = auth.uid();

  INSERT INTO public.prod_productions (
    id, company_id, number, doc_date, warehouse_id, output_warehouse_id, output_item_id, output_qty,
    total_cost, unit_cost, note, status, created_by, created_by_name,
    recipe_id, recipe_version, lot_pick_deviation, allocation_method
  ) VALUES (
    v_id, v_company_id, v_number, v_doc_date, v_warehouse_id, v_o_whs[1], v_output_item_id, v_output_qty,
    v_total_cost, v_unit_cost, v_note, 'posted', auth.uid(), v_user_name,
    v_recipe_id, v_recipe_version, v_deviation, v_method
  );

  FOR i IN 1 .. cardinality(v_item_ids)
  LOOP
    INSERT INTO public.prod_production_components (
      company_id, production_id, item_id, qty, unit_cost, total, planned_qty
    ) VALUES (
      v_company_id, v_id, v_item_ids[i], v_qtys[i], v_costs[i], v_totals[i], v_planned[i]
    );
  END LOOP;

  FOR i IN 1 .. v_n
  LOOP
    v_o_lot := public.prod_add_lot(
      v_company_id, v_o_whs[i], v_o_items[i], v_o_qtys[i], v_o_unit[i],
      NULL, NULL, NULL, 'production', v_id, NULL,
      public.prod_lot_expiry(v_company_id, v_o_items[i], v_doc_date),
      v_doc_date, NULL
    );
    v_share := CASE WHEN v_n = 1 THEN 100 ELSE round(v_o_w[i] * 100 / v_w_sum, 6) END;
    INSERT INTO public.prod_production_outputs (
      company_id, production_id, sort_order, item_id, warehouse_id, qty, share_pct, ref_price,
      cost, unit_cost, lot_id
    ) VALUES (
      v_company_id, v_id, i - 1, v_o_items[i], v_o_whs[i], v_o_qtys[i], v_share, v_o_refs[i],
      v_o_cost[i], v_o_unit[i], v_o_lot
    );
    v_outputs := v_outputs || jsonb_build_array(jsonb_build_object(
      'item_id', v_o_items[i], 'qty', v_o_qtys[i], 'cost', v_o_cost[i], 'unit_cost', v_o_unit[i],
      'share_pct', v_share, 'lot_id', v_o_lot
    ));
  END LOOP;

  IF v_plan_id IS NOT NULL THEN
    UPDATE public.prod_production_plans
    SET status = 'done', production_id = v_id, updated_at = now(), updated_by = auth.uid()
    WHERE id = v_plan_id AND company_id = v_company_id;
  END IF;

  RETURN jsonb_build_object(
    'id', v_id, 'number', v_number, 'total_cost', v_total_cost, 'unit_cost', v_unit_cost,
    'allocation_method', v_method, 'outputs', v_outputs, 'plan_id', v_plan_id
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.prod_create_writeoff(p_data jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_user_name text;
  v_doc_date timestamptz;
  v_biz date;
  v_wh uuid;
  v_reason text;
  v_note text;
  v_line jsonb;
  v_item_ids uuid[] := '{}';
  v_qtys numeric[] := '{}';
  v_picks jsonb[] := '{}';
  v_costs numeric[] := '{}';
  v_totals numeric[] := '{}';
  v_item_id uuid;
  v_qty numeric;
  v_res jsonb;
  v_line_cost numeric;
  v_total numeric := 0;
  v_ctl jsonb;
  v_deviation boolean := false;
  v_id uuid;
  v_number integer;
  i integer;
BEGIN
  PERFORM public.assert_business_type('production');
  IF NOT public.has_permission('prod_stock') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  IF p_data IS NULL OR jsonb_typeof(p_data) <> 'object' THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  v_doc_date := COALESCE(public.prod_jts(p_data, 'doc_date'), now());
  v_biz := public.prod_biz_date(v_doc_date);
  v_wh := public.prod_juuid(p_data, 'warehouse_id');
  v_reason := public.prod_jtext(p_data, 'reason', 20);
  v_note := public.prod_jtext(p_data, 'note', 500);
  v_id := gen_random_uuid();
  v_ctl := public.prod_ctl_ctx(p_data, v_biz, 'prod_writeoffs');

  IF v_reason IS NULL OR v_reason NOT IN ('spoiled', 'expired', 'damaged', 'lab_reject', 'sample', 'other') THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  PERFORM public.prod_require_warehouse(v_company_id, v_wh);

  IF jsonb_typeof(p_data->'items') IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;
  IF jsonb_array_length(p_data->'items') NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  FOR v_line IN SELECT * FROM jsonb_array_elements(p_data->'items')
  LOOP
    v_item_id := public.prod_juuid(v_line, 'item_id');
    v_qty := public.prod_jnum(v_line, 'qty', 3);
    IF v_item_id IS NULL OR v_qty IS NULL OR v_qty <= 0
       OR v_item_id = ANY (v_item_ids) THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;
    v_item_ids := v_item_ids || v_item_id;
    v_qtys := v_qtys || v_qty;
    v_picks := array_append(v_picks, v_line->'lots');
  END LOOP;

  IF (SELECT count(*) FROM public.prod_items
      WHERE company_id = v_company_id AND id = ANY (v_item_ids)) <> cardinality(v_item_ids) THEN
    RAISE EXCEPTION 'not_found';
  END IF;

  PERFORM public.prod_assert_date(v_company_id, v_biz, 'create', p_data, 'prod_writeoffs', v_id);

  PERFORM public.prod_lock_items_share(v_company_id, v_item_ids);
  PERFORM public.prod_lock_stock(v_company_id, v_wh, v_item_ids);

  FOR i IN 1 .. cardinality(v_item_ids)
  LOOP
    v_res := public.prod_consume(v_company_id, v_wh, v_item_ids[i], v_qtys[i],
                                 'writeoff', v_id, v_picks[i], 'any', v_ctl);
    v_line_cost := (v_res->>'cost')::numeric;
    v_totals := v_totals || v_line_cost;
    v_costs := v_costs || round(v_line_cost / v_qtys[i], 2);
    v_total := v_total + v_line_cost;
    v_deviation := v_deviation OR COALESCE((v_res->>'deviation')::boolean, false);
    IF v_total >= 1e12 THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;
  END LOOP;

  PERFORM pg_advisory_xact_lock(hashtextextended('prod_writeoff_no:' || v_company_id::text, 0));
  SELECT COALESCE(max(number), 0) + 1 INTO v_number
  FROM public.prod_writeoffs WHERE company_id = v_company_id;

  SELECT full_name INTO v_user_name FROM public.users WHERE id = auth.uid();

  INSERT INTO public.prod_writeoffs (
    id, company_id, number, doc_date, warehouse_id, reason, note, total_cost,
    status, created_by, created_by_name, lot_pick_deviation
  ) VALUES (
    v_id, v_company_id, v_number, v_doc_date, v_wh, v_reason, v_note, v_total,
    'posted', auth.uid(), v_user_name, v_deviation
  );

  FOR i IN 1 .. cardinality(v_item_ids)
  LOOP
    INSERT INTO public.prod_writeoff_items (company_id, writeoff_id, item_id, qty, unit_cost, total)
    VALUES (v_company_id, v_id, v_item_ids[i], v_qtys[i], v_costs[i], v_totals[i]);
  END LOOP;

  RETURN jsonb_build_object('id', v_id, 'number', v_number, 'total_cost', v_total);
END;
$function$;

COMMIT;
