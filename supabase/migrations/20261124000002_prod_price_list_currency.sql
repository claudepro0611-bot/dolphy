-- 24.11.2026: price list currency UZS / USD (Dilbah model).
-- Prices are stored in the list currency; a USD list converts to so'm at the
-- company's latest USD rate (exchange_rates, rate_date <= today Tashkent)
-- wherever a price is resolved (sales, orders, last-sale lines). No rate ->
-- 'invalid_input' / DETAIL 'no_usd_rate' instead of a silently wrong price.

ALTER TABLE public.prod_price_lists DROP CONSTRAINT IF EXISTS prod_price_lists_currency_check;
ALTER TABLE public.prod_price_lists
  ADD CONSTRAINT prod_price_lists_currency_check CHECK (currency IN ('UZS', 'USD'));

CREATE OR REPLACE FUNCTION public.prod_usd_rate(p_company_id uuid)
RETURNS numeric
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
  SELECT rate FROM public.exchange_rates
  WHERE company_id = p_company_id AND currency = 'USD' AND rate_date <= public.prod_biz_date(now())
  ORDER BY rate_date DESC
  LIMIT 1
$$;
REVOKE ALL ON FUNCTION public.prod_usd_rate(uuid) FROM PUBLIC, anon, authenticated;

-- A price list item price in so'm (NULL = the item has no price in that list).
CREATE OR REPLACE FUNCTION public.prod_pli_price(p_company_id uuid, p_list_id uuid, p_item_id uuid)
RETURNS numeric
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  v_price numeric;
  v_currency text;
  v_rate numeric;
BEGIN
  IF p_list_id IS NULL THEN
    RETURN NULL;
  END IF;
  SELECT pli.price, pl.currency INTO v_price, v_currency
  FROM public.prod_price_list_items pli
  JOIN public.prod_price_lists pl ON pl.id = pli.price_list_id AND pl.company_id = pli.company_id
  WHERE pli.price_list_id = p_list_id AND pli.company_id = p_company_id AND pli.item_id = p_item_id;
  IF v_price IS NULL OR v_currency = 'UZS' THEN
    RETURN v_price;
  END IF;
  v_rate := public.prod_usd_rate(p_company_id);
  IF v_rate IS NULL OR v_rate <= 0 THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'no_usd_rate';
  END IF;
  RETURN round(v_price * v_rate, 2);
END;
$$;
REVOKE ALL ON FUNCTION public.prod_pli_price(uuid, uuid, uuid) FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------------
-- prod_create_sale: list prices via prod_pli_price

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
  -- 23.11 (#16): only a VAT-payer firm charges VAT.
  IF v_vat_rate > 0 AND NOT COALESCE((public.prod_acct_settings(v_company_id)).vat_payer, false) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'vat_not_payer';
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
  PERFORM public.prod_assert_items_active(v_company_id, v_item_ids); -- 23.11 (#11)

  -- Prices + amounts (server-side; see 15 header "Pricing").
  FOR i IN 1 .. cardinality(v_item_ids)
  LOOP
    v_price := v_prices[i];
    v_source := 'manual';
    IF v_price IS NULL AND v_sale_list IS NOT NULL THEN
      v_price := public.prod_pli_price(v_company_id, v_sale_list, v_item_ids[i]);
      v_source := 'sale_list';
    END IF;
    IF v_price IS NULL AND v_cust_list IS NOT NULL THEN
      v_price := public.prod_pli_price(v_company_id, v_cust_list, v_item_ids[i]);
      v_source := 'customer_list';
    END IF;
    IF v_price IS NULL AND v_def_list IS NOT NULL THEN
      v_price := public.prod_pli_price(v_company_id, v_def_list, v_item_ids[i]);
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
    -- 23.11 (#6): NULL = unlimited, 0 = no credit (staff blocked).
    IF v_enforce OR COALESCE(public.prod_ctl_role(), '') NOT IN ('owner', 'admin') THEN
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

-- ---------------------------------------------------------------------------
-- prod_order_price: list prices via prod_pli_price

CREATE OR REPLACE FUNCTION public.prod_order_price(p_company_id uuid, p_item_id uuid, p_sale_list uuid, p_cust_list uuid, p_def_list uuid, OUT price numeric, OUT source text)
 RETURNS record
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
BEGIN
  IF p_sale_list IS NOT NULL THEN
    price := public.prod_pli_price(p_company_id, p_sale_list, p_item_id);
    source := 'sale_list';
  END IF;
  IF price IS NULL AND p_cust_list IS NOT NULL THEN
    price := public.prod_pli_price(p_company_id, p_cust_list, p_item_id);
    source := 'customer_list';
  END IF;
  IF price IS NULL AND p_def_list IS NOT NULL THEN
    price := public.prod_pli_price(p_company_id, p_def_list, p_item_id);
    source := 'default_list';
  END IF;
  IF price IS NULL THEN
    SELECT i.sale_price INTO price FROM public.prod_items i
    WHERE i.id = p_item_id AND i.company_id = p_company_id;
    source := 'item';
  END IF;
  IF price IS NULL THEN
    source := NULL;
  END IF;
END;
$function$;

-- ---------------------------------------------------------------------------
-- prod_last_sale_lines: list prices via prod_pli_price

CREATE OR REPLACE FUNCTION public.prod_last_sale_lines(p_customer uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_pl uuid;
  v_sale public.prod_sales%ROWTYPE;
BEGIN
  PERFORM public.assert_business_type('production');
  IF NOT public.has_permission('prod_sales') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  IF p_customer IS NULL THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;
  SELECT price_list_id INTO v_pl FROM public.prod_customers WHERE id = p_customer AND company_id = v_company_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not_found';
  END IF;

  SELECT * INTO v_sale
  FROM public.prod_sales
  WHERE company_id = v_company_id AND customer_id = p_customer AND status = 'posted'
  ORDER BY doc_date DESC, number DESC
  LIMIT 1;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  RETURN jsonb_build_object(
    'sale_id', v_sale.id, 'number', v_sale.number, 'sale_date', public.prod_biz_date(v_sale.doc_date),
    'warehouse_id', v_sale.warehouse_id, 'price_list_id', v_sale.price_list_id,
    'lines', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'item_id', si.item_id, 'item_name', i.name, 'unit', si.unit, 'qty', si.qty, 'price', si.price,
        'current_price', COALESCE(
          (SELECT public.prod_pli_price(v_company_id, pl.id, si.item_id) FROM public.prod_price_lists pl
           WHERE pl.id = v_pl AND pl.company_id = v_company_id AND pl.is_active),
          (SELECT public.prod_pli_price(v_company_id, dl.id, si.item_id) FROM public.prod_price_lists dl
           WHERE dl.company_id = v_company_id AND dl.is_default AND dl.is_active LIMIT 1),
          i.sale_price)
      ) ORDER BY si.sort_order, si.id)
      FROM public.prod_sale_items si
      JOIN public.prod_items i ON i.id = si.item_id AND i.company_id = si.company_id
      WHERE si.sale_id = v_sale.id AND si.company_id = v_company_id
    ), '[]'::jsonb)
  );
END;
$function$;

-- ---------------------------------------------------------------------------
-- prod_save_price_list: list prices via prod_pli_price

CREATE OR REPLACE FUNCTION public.prod_save_price_list(p_id uuid, p_data jsonb)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_id uuid;
  v_name text;
  v_old_name text;
  v_old_default boolean;
  v_old_active boolean;
  v_default boolean;
  v_active boolean;
  v_note text;
  v_currency text;
  v_has_items boolean;
  v_line jsonb;
  v_item_ids uuid[] := '{}';
  v_prices numeric[] := '{}';
  v_item_id uuid;
  v_price numeric;
  i integer;
  v_eff timestamptz;
  v_future boolean := false;
  v_added integer;
  v_changed integer;
  v_removed integer;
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

  v_name := public.prod_jtext(p_data, 'name', 200);
  v_default := public.prod_jbool(p_data, 'is_default');
  v_active := public.prod_jbool(p_data, 'is_active');
  v_note := public.prod_jtext(p_data, 'note', 500);
  -- 24.11: list currency UZS / USD (USD prices convert at the company USD rate).
  v_currency := upper(public.prod_jtext(p_data, 'currency', 3));
  IF v_currency IS NOT NULL AND v_currency NOT IN ('UZS', 'USD') THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'currency';
  END IF;
  v_has_items := p_data ? 'items' AND jsonb_typeof(p_data->'items') <> 'null';
  -- 24.11 (Dilbah model): effective_from = when the new prices take effect.
  -- Missing / past = now; future = a pending version applied by
  -- prod_apply_due_price_versions (pg_cron, every minute).
  v_eff := public.prod_jts(p_data, 'effective_from');
  IF v_eff IS NOT NULL AND v_eff > now() + interval '1 minute' THEN
    IF p_id IS NULL OR NOT v_has_items OR v_eff > now() + interval '366 days' THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'effective_from';
    END IF;
    v_future := true;
  END IF;

  IF v_name IS NULL THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  IF v_has_items THEN
    IF jsonb_typeof(p_data->'items') <> 'array' OR jsonb_array_length(p_data->'items') > 5000 THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;
    FOR v_line IN SELECT * FROM jsonb_array_elements(p_data->'items')
    LOOP
      v_item_id := public.prod_juuid(v_line, 'item_id');
      v_price := public.prod_jnum(v_line, 'price', 2);
      IF v_item_id IS NULL OR v_price IS NULL OR v_price < 0 OR v_item_id = ANY (v_item_ids) THEN
        RAISE EXCEPTION 'invalid_input';
      END IF;
      v_item_ids := v_item_ids || v_item_id;
      v_prices := v_prices || v_price;
    END LOOP;
    IF (SELECT count(*) FROM public.prod_items
        WHERE company_id = v_company_id AND id = ANY (v_item_ids)) <> cardinality(v_item_ids) THEN
      RAISE EXCEPTION 'not_found';
    END IF;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('prod_price_list_save:' || v_company_id::text, 0));

  IF p_id IS NOT NULL THEN
    SELECT name, is_default, is_active INTO v_old_name, v_old_default, v_old_active
    FROM public.prod_price_lists
    WHERE id = p_id AND company_id = v_company_id
    FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'not_found';
    END IF;
  END IF;

  v_default := COALESCE(v_default, v_old_default, false);
  v_active := COALESCE(v_active, v_old_active, true);
  IF v_default AND NOT v_active THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  IF (p_id IS NULL OR lower(btrim(v_old_name)) <> lower(v_name)) AND EXISTS (
    SELECT 1 FROM public.prod_price_lists
    WHERE company_id = v_company_id AND lower(btrim(name)) = lower(v_name)
      AND (p_id IS NULL OR id <> p_id)
  ) THEN
    RAISE EXCEPTION 'duplicate' USING DETAIL = 'name';
  END IF;

  IF v_default THEN
    UPDATE public.prod_price_lists
    SET is_default = false, updated_at = now()
    WHERE company_id = v_company_id AND is_default AND (p_id IS NULL OR id <> p_id);
  END IF;

  BEGIN
    IF p_id IS NULL THEN
      INSERT INTO public.prod_price_lists (company_id, name, is_default, is_active, note, currency)
      VALUES (v_company_id, v_name, v_default, v_active, v_note, COALESCE(v_currency, 'UZS'))
      RETURNING id INTO v_id;
    ELSE
      UPDATE public.prod_price_lists
      SET name = v_name,
          is_default = v_default,
          is_active = v_active,
          note = CASE WHEN p_data ? 'note' THEN v_note ELSE note END,
          currency = COALESCE(v_currency, currency),
          updated_at = now()
      WHERE id = p_id AND company_id = v_company_id
      RETURNING id INTO v_id;
    END IF;
  EXCEPTION
    WHEN unique_violation THEN
      RAISE EXCEPTION 'duplicate' USING DETAIL = 'name';
  END;

  IF v_has_items AND v_future THEN
    IF EXISTS (SELECT 1 FROM public.prod_price_list_versions
               WHERE price_list_id = v_id AND status = 'pending' AND effective_from = v_eff) THEN
      RAISE EXCEPTION 'duplicate' USING DETAIL = 'effective_from';
    END IF;
    INSERT INTO public.prod_price_list_versions (company_id, price_list_id, effective_from, status, items, created_by)
    SELECT v_company_id, v_id, v_eff, 'pending',
           COALESCE(jsonb_agg(jsonb_build_object('item_id', u.item_id, 'price', u.price)), '[]'::jsonb), auth.uid()
    FROM unnest(v_item_ids, v_prices) AS u(item_id, price);
  ELSIF v_has_items THEN
    SELECT count(*) FILTER (WHERE c.item_id IS NULL),
           count(*) FILTER (WHERE c.item_id IS NOT NULL AND c.price <> u.price)
    INTO v_added, v_changed
    FROM unnest(v_item_ids, v_prices) AS u(item_id, price)
    LEFT JOIN public.prod_price_list_items c ON c.price_list_id = v_id AND c.item_id = u.item_id;
    SELECT count(*) INTO v_removed
    FROM public.prod_price_list_items c
    WHERE c.price_list_id = v_id AND NOT (c.item_id = ANY (v_item_ids));

    DELETE FROM public.prod_price_list_items
    WHERE price_list_id = v_id AND company_id = v_company_id;
    FOR i IN 1 .. cardinality(v_item_ids)
    LOOP
      INSERT INTO public.prod_price_list_items (company_id, price_list_id, item_id, price)
      VALUES (v_company_id, v_id, v_item_ids[i], v_prices[i]);
    END LOOP;

    IF p_id IS NULL OR v_added + v_changed + v_removed > 0 THEN
      UPDATE public.prod_price_list_versions SET status = 'archived'
      WHERE price_list_id = v_id AND status = 'current';
      INSERT INTO public.prod_price_list_versions (company_id, price_list_id, effective_from, status, items,
                                                   added_count, changed_count, removed_count, created_by, applied_at)
      SELECT v_company_id, v_id, now(), 'current',
             COALESCE(jsonb_agg(jsonb_build_object('item_id', u.item_id, 'price', u.price)), '[]'::jsonb),
             v_added, v_changed, v_removed, auth.uid(), now()
      FROM unnest(v_item_ids, v_prices) AS u(item_id, price);
    END IF;
  END IF;

  RETURN v_id;
END;
$function$;

