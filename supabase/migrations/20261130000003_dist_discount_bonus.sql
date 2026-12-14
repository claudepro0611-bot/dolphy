-- Distributsiya: line discount + bonus goods on orders (SD Скидка / Бонус), dashboard payments
-- without debt write-offs.
--  * dist_order_items.base_price (list price), discount_pct (0..100), is_bonus (free line).
--    price stays the NET unit price, so stock / ledger / returns / reports keep working unchanged.
--  * A product may be on an order twice: sold and as a bonus.

ALTER TABLE public.dist_order_items
  ADD COLUMN IF NOT EXISTS base_price numeric(14,2),
  ADD COLUMN IF NOT EXISTS discount_pct numeric(5,2) NOT NULL DEFAULT 0 CHECK (discount_pct BETWEEN 0 AND 100),
  ADD COLUMN IF NOT EXISTS is_bonus boolean NOT NULL DEFAULT false;
UPDATE public.dist_order_items SET base_price = price WHERE base_price IS NULL;

CREATE OR REPLACE FUNCTION public.dist_save_order(p_id uuid, p_data jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid := public.dist_require();
  v_admin boolean := public.dist_is_admin();
  v_o public.dist_orders%ROWTYPE;
  v_c public.dist_clients%ROWTYPE;
  v_wh uuid;
  v_pt uuid;
  v_agent uuid;
  v_note uuid := NULLIF(p_data->>'note_id', '')::uuid;
  v_ship date;
  v_odate date;
  v_type text;
  v_it jsonb;
  v_p public.dist_products%ROWTYPE;
  v_q numeric;
  v_price numeric;
  v_avail numeric;
  v_total numeric := 0;
  v_debt numeric;
  v_open numeric;
  v_seen text[] := '{}';
  v_short jsonb := '[]'::jsonb;
  v_ordered jsonb := '{}'::jsonb;
  v_bonus boolean;
  v_disc numeric;
  v_base numeric;
  v_need jsonb := '{}'::jsonb;
  v_key text;
BEGIN
  IF jsonb_typeof(p_data->'items') <> 'array' OR jsonb_array_length(p_data->'items') = 0 OR jsonb_array_length(p_data->'items') > 500 THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'items';
  END IF;
  IF p_id IS NOT NULL THEN
    SELECT * INTO v_o FROM public.dist_orders WHERE id = p_id AND company_id = v_company_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'not_found'; END IF;
    IF v_o.status <> 'new' THEN RAISE EXCEPTION 'order_locked'; END IF;
    IF NOT v_admin AND v_o.agent_id IS DISTINCT FROM auth.uid() AND v_o.created_by IS DISTINCT FROM auth.uid() THEN RAISE EXCEPTION 'forbidden'; END IF;
  END IF;
  v_type := COALESCE(NULLIF(p_data->>'order_type', ''), v_o.order_type, 'sale');
  IF v_type NOT IN ('sale', 'shelf_return') THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'order_type'; END IF;

  SELECT * INTO v_c FROM public.dist_clients WHERE id = COALESCE(NULLIF(p_data->>'client_id', '')::uuid, v_o.client_id) AND company_id = v_company_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'client'; END IF;
  IF NOT v_c.is_active THEN RAISE EXCEPTION 'client_inactive'; END IF;

  v_wh := COALESCE(NULLIF(p_data->>'warehouse_id', '')::uuid, v_o.warehouse_id);
  IF NOT EXISTS (SELECT 1 FROM public.dist_warehouses WHERE id = v_wh AND company_id = v_company_id AND is_active) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'warehouse';
  END IF;

  IF p_data ? 'price_type_id' THEN v_pt := NULLIF(p_data->>'price_type_id', '')::uuid;
  ELSIF p_id IS NULL THEN v_pt := v_c.price_type_id;
  ELSE v_pt := v_o.price_type_id; END IF;
  IF v_pt IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.dist_price_types WHERE id = v_pt AND company_id = v_company_id) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'price_type';
  END IF;

  IF p_data ? 'ship_date' THEN v_ship := NULLIF(p_data->>'ship_date', '')::date; ELSE v_ship := v_o.ship_date; END IF;
  IF v_ship IS NOT NULL THEN v_ship := public.dist_check_date(v_ship); END IF;
  v_odate := public.dist_check_date(COALESCE(NULLIF(p_data->>'order_date', '')::date, v_o.order_date));
  IF v_ship IS NOT NULL AND v_ship < v_odate THEN RAISE EXCEPTION 'ship_date_before_order'; END IF;

  v_agent := NULLIF(p_data->>'agent_id', '')::uuid;
  IF NOT v_admin AND EXISTS (SELECT 1 FROM public.dist_staff WHERE user_id = auth.uid() AND is_agent) THEN v_agent := auth.uid(); END IF;
  v_agent := COALESCE(v_agent, v_o.agent_id, v_c.agent_id,
    (SELECT user_id FROM public.dist_staff WHERE user_id = auth.uid() AND company_id = v_company_id AND is_agent));
  IF v_agent IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.dist_staff WHERE user_id = v_agent AND company_id = v_company_id AND is_agent) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'agent';
  END IF;
  IF v_note IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.dist_order_notes WHERE id = v_note AND company_id = v_company_id) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'note';
  END IF;

  IF p_id IS NULL THEN
    INSERT INTO public.dist_orders (company_id, number, order_type, status, client_id, agent_id, expeditor_id, warehouse_id, price_type_id,
      order_date, ship_date, note, note_id, source_order_id, created_by, updated_by)
    VALUES (v_company_id, public.dist_next_no(v_company_id, 'order'), v_type, 'new', v_c.id, v_agent,
      (SELECT s.user_id FROM public.dist_staff s WHERE s.user_id = v_c.expeditor_id AND s.is_expeditor),
      v_wh, v_pt, v_odate, v_ship, NULLIF(btrim(p_data->>'note'), ''), v_note, NULLIF(p_data->>'source_order_id', '')::uuid, auth.uid(), auth.uid())
    RETURNING * INTO v_o;
  ELSE
    UPDATE public.dist_orders SET order_type = v_type, client_id = v_c.id, agent_id = v_agent, warehouse_id = v_wh, price_type_id = v_pt,
      order_date = v_odate, ship_date = v_ship,
      note = CASE WHEN p_data ? 'note' THEN NULLIF(btrim(p_data->>'note'), '') ELSE note END,
      note_id = CASE WHEN p_data ? 'note_id' THEN v_note ELSE note_id END,
      updated_by = auth.uid(), updated_at = now()
    WHERE id = v_o.id RETURNING * INTO v_o;
    -- Keep the originally ordered quantity of lines that stay (quick edit changes qty only).
    SELECT COALESCE(jsonb_object_agg(product_id::text || CASE WHEN is_bonus THEN ':b' ELSE '' END, ordered_qty), '{}'::jsonb) INTO v_ordered
    FROM public.dist_order_items WHERE order_id = v_o.id;
    DELETE FROM public.dist_order_items WHERE order_id = v_o.id;
  END IF;

  FOR v_it IN SELECT * FROM jsonb_array_elements(p_data->'items') LOOP
    SELECT * INTO v_p FROM public.dist_products WHERE id = NULLIF(v_it->>'product_id', '')::uuid AND company_id = v_company_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'product'; END IF;
    -- A product may appear twice: once sold and once as a bonus (free goods).
    v_bonus := COALESCE((v_it->>'is_bonus')::boolean, false);
    v_key := v_p.id::text || CASE WHEN v_bonus THEN ':b' ELSE '' END;
    IF v_key = ANY (v_seen) THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'duplicate_line'; END IF;
    v_seen := v_seen || v_key;
    v_q := round(NULLIF(v_it->>'qty', '')::numeric, 3);
    IF v_q IS NULL OR v_q <= 0 OR v_q > 9999999 THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'qty'; END IF;

    IF v_type = 'sale' THEN
      -- Both lines of one product (sold + bonus) draw on the same stock.
      v_need := jsonb_set(v_need, ARRAY[v_p.id::text], to_jsonb(COALESCE((v_need->>v_p.id::text)::numeric, 0) + v_q));
      SELECT COALESCE((SELECT qty FROM public.dist_stock WHERE warehouse_id = v_wh AND product_id = v_p.id), 0) - public.dist_reserved(v_wh, v_p.id, v_o.id)
      INTO v_avail;
      IF (v_need->>v_p.id::text)::numeric > v_avail THEN
        v_short := v_short || jsonb_build_object('name', v_p.name, 'available', GREATEST(v_avail, 0), 'need', v_q);
      END IF;
    END IF;

    -- base_price = list price (admins may override), discount_pct = line discount (admins),
    -- price = net unit price after the discount; a bonus line is free (100 %).
    IF v_admin AND NULLIF(v_it->>'price', '') IS NOT NULL THEN
      v_base := round((v_it->>'price')::numeric, 2);
      IF v_base < 0 THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'price'; END IF;
    ELSE
      v_base := public.dist_price_of(v_pt, v_p.id);
      IF v_base IS NULL THEN RAISE EXCEPTION 'no_price' USING DETAIL = v_p.name; END IF;
    END IF;
    v_disc := CASE WHEN v_bonus THEN 100 WHEN v_admin THEN round(COALESCE(NULLIF(v_it->>'discount_pct', '')::numeric, 0), 2) ELSE 0 END;
    IF v_disc < 0 OR v_disc > 100 THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'discount'; END IF;
    IF v_bonus AND NOT v_admin THEN RAISE EXCEPTION 'forbidden'; END IF;
    v_price := round(v_base * (100 - v_disc) / 100, 2);

    INSERT INTO public.dist_order_items (order_id, company_id, product_id, qty, ordered_qty, price, amount, base_price, discount_pct, is_bonus)
    VALUES (v_o.id, v_company_id, v_p.id, v_q, COALESCE((v_ordered->>(v_p.id::text || CASE WHEN v_bonus THEN ':b' ELSE '' END))::numeric, v_q),
            v_price, round(v_q * v_price, 2), v_base, v_disc, v_bonus);
    v_total := v_total + round(v_q * v_price, 2);
  END LOOP;
  IF jsonb_array_length(v_short) > 0 THEN RAISE EXCEPTION 'insufficient_stock' USING DETAIL = v_short::text; END IF;

  -- Credit limit: debt + other new/shipped-but-unposted orders + this one (admins may go over).
  IF v_type = 'sale' AND NOT v_admin AND v_c.credit_limit IS NOT NULL THEN
    v_debt := GREATEST(public.dist_client_debt(v_c.id), 0);
    SELECT COALESCE(sum(total), 0) INTO v_open FROM public.dist_orders
    WHERE client_id = v_c.id AND status = 'new' AND order_type = 'sale' AND id <> v_o.id;
    IF v_debt + v_open + v_total > v_c.credit_limit THEN
      RAISE EXCEPTION 'credit_limit' USING DETAIL = jsonb_build_object('limit', v_c.credit_limit, 'debt', v_debt, 'open', v_open, 'order', v_total)::text;
    END IF;
  END IF;

  UPDATE public.dist_orders SET total = v_total WHERE id = v_o.id;
  PERFORM public.dist_log(v_o.id, v_company_id, CASE WHEN p_id IS NULL THEN 'created' ELSE 'edited' END, jsonb_build_object('total', v_total));
  -- The agent's order counts as a visit with result 'order'.
  IF p_id IS NULL AND v_agent IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM public.dist_visits WHERE client_id = v_c.id AND visit_date = v_odate AND agent_id = v_agent AND result = 'order') THEN
    INSERT INTO public.dist_visits (company_id, client_id, agent_id, visit_date, result, order_id, created_by)
    VALUES (v_company_id, v_c.id, v_agent, v_odate, 'order', v_o.id, auth.uid());
  END IF;
  RETURN jsonb_build_object('id', v_o.id, 'number', v_o.number, 'total', v_total);
END;
$$;
REVOKE ALL ON FUNCTION public.dist_save_order(uuid, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.dist_save_order(uuid, jsonb) TO authenticated;

CREATE OR REPLACE FUNCTION public.dist_dashboard(p_from date, p_to date)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid := public.dist_require();
  v jsonb;
BEGIN
  SELECT jsonb_build_object(
    'sales', COALESCE((SELECT sum(total) FROM public.dist_orders WHERE company_id = v_company_id AND order_type = 'sale' AND status IN ('shipped', 'delivered') AND ship_date BETWEEN p_from AND p_to), 0),
    'returns', COALESCE((SELECT sum(total) FROM public.dist_orders WHERE company_id = v_company_id AND order_type = 'shelf_return' AND status IN ('shipped', 'delivered') AND ship_date BETWEEN p_from AND p_to), 0),
    'cost', COALESCE((SELECT sum(round((i.qty - i.return_qty) * i.cost, 2)) FROM public.dist_order_items i JOIN public.dist_orders o ON o.id = i.order_id
                      WHERE o.company_id = v_company_id AND o.order_type = 'sale' AND o.status IN ('shipped', 'delivered') AND o.ship_date BETWEEN p_from AND p_to), 0),
    'orders', (SELECT count(*) FROM public.dist_orders WHERE company_id = v_company_id AND order_type = 'sale' AND order_date BETWEEN p_from AND p_to AND status <> 'cancelled'),
    'new_orders', (SELECT count(*) FROM public.dist_orders WHERE company_id = v_company_id AND status = 'new'),
    'new_orders_sum', COALESCE((SELECT sum(total) FROM public.dist_orders WHERE company_id = v_company_id AND status = 'new' AND order_type = 'sale'), 0),
    'shipped_orders', (SELECT count(*) FROM public.dist_orders WHERE company_id = v_company_id AND status = 'shipped'),
    'payments', COALESCE((SELECT sum(amount) FROM public.dist_payments WHERE company_id = v_company_id AND status = 'approved' AND kind = 'payment' AND pay_date BETWEEN p_from AND p_to), 0),
    'writeoffs', COALESCE((SELECT sum(amount) FROM public.dist_payments WHERE company_id = v_company_id AND status = 'approved' AND kind = 'writeoff' AND pay_date BETWEEN p_from AND p_to), 0),
    'pending_payments', COALESCE((SELECT sum(amount) FROM public.dist_payments WHERE company_id = v_company_id AND status = 'pending'), 0),
    'pending_count', (SELECT count(*) FROM public.dist_payments WHERE company_id = v_company_id AND status = 'pending'),
    'debt', COALESCE((SELECT sum(amount) FROM public.dist_client_ledger WHERE company_id = v_company_id), 0),
    'akb', (SELECT count(DISTINCT client_id) FROM public.dist_orders WHERE company_id = v_company_id AND order_type = 'sale' AND status IN ('shipped', 'delivered') AND ship_date BETWEEN p_from AND p_to),
    'clients', (SELECT count(*) FROM public.dist_clients WHERE company_id = v_company_id AND is_active),
    'visits', (SELECT count(*) FROM public.dist_visits WHERE company_id = v_company_id AND visit_date BETWEEN p_from AND p_to),
    'cash', COALESCE((SELECT sum(amount) FROM public.dist_cash_moves WHERE company_id = v_company_id AND NOT is_cancelled), 0),
    'stock_value', COALESCE((SELECT sum(round(qty * avg_cost, 2)) FROM public.dist_stock WHERE company_id = v_company_id), 0),
    'by_day', COALESCE((SELECT jsonb_agg(jsonb_build_object('day', d, 'amount', a) ORDER BY d) FROM (
        SELECT ship_date d, sum(total) a FROM public.dist_orders WHERE company_id = v_company_id AND order_type = 'sale' AND status IN ('shipped', 'delivered')
          AND ship_date BETWEEN p_from AND p_to GROUP BY ship_date) x), '[]'::jsonb),
    'by_agent', COALESCE((SELECT jsonb_agg(jsonb_build_object('agent_id', a, 'amount', s, 'orders', n, 'akb', k)) FROM (
        SELECT agent_id a, sum(total) s, count(*) n, count(DISTINCT client_id) k FROM public.dist_orders WHERE company_id = v_company_id AND order_type = 'sale'
          AND status IN ('shipped', 'delivered') AND ship_date BETWEEN p_from AND p_to GROUP BY agent_id) x), '[]'::jsonb)
  ) INTO v;
  RETURN v;
END;
$$;
REVOKE ALL ON FUNCTION public.dist_dashboard(date, date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.dist_dashboard(date, date) TO authenticated;

CREATE OR REPLACE FUNCTION public.dist_return_by_order(p_id uuid, p_data jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid := public.dist_require();
  v_o public.dist_orders%ROWTYPE;
  v_r public.dist_orders%ROWTYPE;
  v_it jsonb;
  v_q numeric;
  v_sold numeric;
  v_back numeric;
  v_price numeric;
  v_cost numeric;
  v_total numeric := 0;
  v_date date := public.dist_check_date(NULLIF(p_data->>'date', '')::date);
BEGIN
  SELECT * INTO v_o FROM public.dist_orders WHERE id = p_id AND company_id = v_company_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'not_found'; END IF;
  IF v_o.order_type <> 'sale' OR v_o.status NOT IN ('shipped', 'delivered') THEN RAISE EXCEPTION 'wrong_status'; END IF;
  IF jsonb_typeof(p_data->'items') <> 'array' OR jsonb_array_length(p_data->'items') = 0 THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'items'; END IF;

  INSERT INTO public.dist_orders (company_id, number, order_type, status, client_id, agent_id, expeditor_id, warehouse_id, price_type_id,
    order_date, ship_date, note, source_order_id, created_by, updated_by)
  VALUES (v_company_id, public.dist_next_no(v_company_id, 'order'), 'shelf_return', 'new', v_o.client_id, v_o.agent_id, v_o.expeditor_id,
    v_o.warehouse_id, v_o.price_type_id, v_date, v_date, NULLIF(btrim(p_data->>'note'), ''), v_o.id, auth.uid(), auth.uid())
  RETURNING * INTO v_r;

  -- One line per product (a sold and a bonus line of the same product arrive as one return).
  FOR v_it IN SELECT jsonb_build_object('product_id', x->>'product_id', 'qty', sum(NULLIF(x->>'qty', '')::numeric))
              FROM jsonb_array_elements(p_data->'items') x GROUP BY x->>'product_id' LOOP
    v_q := round(COALESCE(NULLIF(v_it->>'qty', '')::numeric, 0), 3);
    IF v_q <= 0 THEN CONTINUE; END IF;
    -- Refund at the average net price actually charged (bonus goods lower it).
    SELECT sum(qty - return_qty), round(sum(amount) / NULLIF(sum(qty - return_qty), 0), 2), max(cost) INTO v_sold, v_price, v_cost FROM public.dist_order_items
    WHERE order_id = v_o.id AND product_id = NULLIF(v_it->>'product_id', '')::uuid;
    IF v_sold IS NULL THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'product'; END IF;
    SELECT COALESCE(sum(ri.qty), 0) INTO v_back FROM public.dist_order_items ri JOIN public.dist_orders r ON r.id = ri.order_id
    WHERE r.source_order_id = v_o.id AND r.status <> 'cancelled' AND r.id <> v_r.id AND ri.product_id = (v_it->>'product_id')::uuid;
    IF v_q > v_sold - v_back THEN RAISE EXCEPTION 'return_over_sold' USING DETAIL = (SELECT name FROM public.dist_products WHERE id = (v_it->>'product_id')::uuid); END IF;
    INSERT INTO public.dist_order_items (order_id, company_id, product_id, qty, ordered_qty, price, amount, cost)
    VALUES (v_r.id, v_company_id, (v_it->>'product_id')::uuid, v_q, v_q, v_price, round(v_q * v_price, 2), COALESCE(v_cost, 0));
    v_total := v_total + round(v_q * v_price, 2);
  END LOOP;
  IF v_total = 0 AND NOT EXISTS (SELECT 1 FROM public.dist_order_items WHERE order_id = v_r.id) THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'items'; END IF;
  UPDATE public.dist_orders SET total = v_total WHERE id = v_r.id;
  PERFORM public.dist_log(v_r.id, v_company_id, 'created', jsonb_build_object('source', v_o.number, 'total', v_total));
  PERFORM public.dist_log(v_o.id, v_company_id, 'return_by_order', jsonb_build_object('return', v_r.number));
  RETURN jsonb_build_object('id', v_r.id, 'number', v_r.number, 'total', v_total);
END;
$$;
REVOKE ALL ON FUNCTION public.dist_dashboard(date, date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.dist_dashboard(date, date) TO authenticated;

NOTIFY pgrst, 'reload schema';
