-- Distributsiya orders: the order keeps its own price type (SD "Тип цены"),
-- chosen in the new-order form; it defaults to the customer's price list.

ALTER TABLE public.dist_orders
  ADD COLUMN IF NOT EXISTS price_list_id uuid REFERENCES public.price_lists(id) ON DELETE SET NULL;
UPDATE public.dist_orders o SET price_list_id = c.price_list_id
FROM public.customers c WHERE c.id = o.customer_id AND o.price_list_id IS NULL AND c.price_list_id IS NOT NULL;

-- p_data: customer_id, warehouse_id, ship_date (optional, '' clears), agent_id, price_list_id
--         (optional, '' = shelf price), note (comment), note_id, order_type,
--         items[{product_size_id, qty, price?}]
CREATE OR REPLACE FUNCTION public.dist_save_order(p_id uuid, p_data jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid := public.dist_require();
  v_admin boolean := public.dist_is_admin();
  v_order public.dist_orders%ROWTYPE;
  v_customer public.customers%ROWTYPE;
  v_wh public.warehouses%ROWTYPE;
  v_agent uuid := NULLIF(p_data->>'agent_id', '')::uuid;
  v_note uuid := NULLIF(p_data->>'note_id', '')::uuid;
  v_pl uuid;
  v_exp uuid;
  v_ship date;
  v_type text;
  v_status text := 'new';
  v_today date := (now() AT TIME ZONE 'Asia/Tashkent')::date;
  v_item jsonb;
  v_ps public.product_sizes%ROWTYPE;
  v_qty numeric;
  v_price numeric;
  v_total numeric := 0;
  v_avail numeric;
  v_limit numeric;
  v_debt numeric;
  v_open numeric;
  v_number integer;
  v_seen uuid[] := '{}';
BEGIN
  IF jsonb_typeof(p_data->'items') <> 'array' OR jsonb_array_length(p_data->'items') = 0 OR jsonb_array_length(p_data->'items') > 300 THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'items';
  END IF;

  IF p_id IS NOT NULL THEN
    SELECT * INTO v_order FROM public.dist_orders WHERE id = p_id AND company_id = v_company_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'not_found'; END IF;
    IF v_order.status NOT IN ('new', 'shipped', 'cancelled') THEN RAISE EXCEPTION 'order_locked'; END IF;
    v_status := v_order.status;
  END IF;
  v_type := COALESCE(NULLIF(p_data->>'order_type', ''), v_order.order_type, 'sale');
  IF v_type NOT IN ('sale', 'shelf_return') THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'order_type'; END IF;

  SELECT * INTO v_customer FROM public.customers
  WHERE id = COALESCE(NULLIF(p_data->>'customer_id', '')::uuid, v_order.customer_id) AND company_id = v_company_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'customer'; END IF;
  PERFORM public.assert_branch_access(v_customer.branch_id);

  SELECT * INTO v_wh FROM public.warehouses
  WHERE id = COALESCE(NULLIF(p_data->>'warehouse_id', '')::uuid, v_order.warehouse_id) AND company_id = v_company_id;
  IF NOT FOUND OR v_wh.branch_id IS DISTINCT FROM v_customer.branch_id THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'warehouse';
  END IF;

  -- Ship date: sent -> that value ('' clears it); not sent -> unchanged. New orders start without one.
  IF p_data ? 'ship_date' THEN v_ship := NULLIF(p_data->>'ship_date', '')::date; ELSE v_ship := v_order.ship_date; END IF;
  IF v_ship IS NOT NULL AND (v_ship < v_today - 366 OR v_ship > v_today + 366) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'ship_date';
  END IF;
  IF v_status = 'shipped' AND v_ship IS NULL THEN RAISE EXCEPTION 'ship_date_required'; END IF;

  IF v_agent IS NULL THEN
    v_agent := COALESCE(v_order.agent_id,
      (SELECT agent_id FROM public.dist_customer_profiles WHERE customer_id = v_customer.id),
      (SELECT user_id FROM public.dist_staff WHERE user_id = auth.uid() AND is_agent));
  ELSIF NOT EXISTS (SELECT 1 FROM public.dist_staff WHERE user_id = v_agent AND company_id = v_company_id AND is_agent) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'agent';
  END IF;
  IF v_note IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.dist_order_notes WHERE id = v_note AND company_id = v_company_id) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'note';
  END IF;

  -- Price type: sent -> that price list ('' = shelf price); not sent -> the customer's on create, unchanged on edit.
  IF p_data ? 'price_list_id' THEN v_pl := NULLIF(p_data->>'price_list_id', '')::uuid;
  ELSIF p_id IS NULL THEN v_pl := v_customer.price_list_id;
  ELSE v_pl := v_order.price_list_id;
  END IF;
  IF v_pl IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.price_lists WHERE id = v_pl AND company_id = v_company_id) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'price_list';
  END IF;

  IF p_id IS NULL THEN
    -- The expeditor remembered on the customer ("Записать клиенту").
    SELECT p.expeditor_id INTO v_exp FROM public.dist_customer_profiles p
    WHERE p.customer_id = v_customer.id
      AND EXISTS (SELECT 1 FROM public.dist_staff s WHERE s.user_id = p.expeditor_id AND s.company_id = v_company_id AND s.is_expeditor);
    PERFORM pg_advisory_xact_lock(hashtext('dist_order_number:' || v_company_id::text));
    SELECT COALESCE(max(number), 0) + 1 INTO v_number FROM public.dist_orders WHERE company_id = v_company_id;
    INSERT INTO public.dist_orders (company_id, branch_id, number, customer_id, agent_id, expeditor_id, warehouse_id, ship_date, note, note_id,
                                    price_list_id, created_by, updated_by, status, order_type)
    VALUES (v_company_id, v_customer.branch_id, v_number, v_customer.id, v_agent, v_exp, v_wh.id, v_ship,
            NULLIF(btrim(COALESCE(p_data->>'note', '')), ''), v_note, v_pl, auth.uid(), auth.uid(), 'new', v_type)
    RETURNING * INTO v_order;
  ELSE
    UPDATE public.dist_orders SET customer_id = v_customer.id, branch_id = v_customer.branch_id, agent_id = v_agent, order_type = v_type,
      warehouse_id = v_wh.id, ship_date = v_ship, price_list_id = v_pl,
      note = CASE WHEN p_data ? 'note' THEN NULLIF(btrim(COALESCE(p_data->>'note', '')), '') ELSE note END,
      note_id = CASE WHEN p_data ? 'note_id' THEN v_note ELSE note_id END,
      updated_at = now(), updated_by = auth.uid()
    WHERE id = v_order.id RETURNING * INTO v_order;
    DELETE FROM public.dist_order_items WHERE order_id = v_order.id;
  END IF;

  FOR v_item IN SELECT * FROM jsonb_array_elements(p_data->'items') LOOP
    v_qty := round(NULLIF(v_item->>'qty', '')::numeric, 3);
    IF v_qty IS NULL OR v_qty <= 0 OR v_qty > 999999 THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'qty'; END IF;
    SELECT * INTO v_ps FROM public.product_sizes
    WHERE id = NULLIF(v_item->>'product_size_id', '')::uuid AND company_id = v_company_id AND warehouse_id = v_wh.id
    FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'product_size'; END IF;
    IF v_ps.id = ANY (v_seen) THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'duplicate_line'; END IF;
    v_seen := v_seen || v_ps.id;

    IF v_type = 'sale' AND v_status IN ('new', 'shipped') THEN
      v_avail := v_ps.stock - public.dist_reserved(v_ps.id, v_order.id);
      IF v_qty > v_avail THEN
        RAISE EXCEPTION 'insufficient_stock' USING DETAIL = v_ps.id::text || ':' || GREATEST(v_avail, 0)::text;
      END IF;
    END IF;

    IF v_admin AND NULLIF(v_item->>'price', '') IS NOT NULL THEN
      v_price := round((v_item->>'price')::numeric, 2);
      IF v_price < 0 THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'price'; END IF;
    ELSE
      v_price := COALESCE(
        CASE WHEN v_pl IS NOT NULL THEN public.price_list_price(v_pl, v_ps.id) END,
        NULLIF(v_ps.selling_price, 0),
        (SELECT price FROM public.products WHERE id = v_ps.product_id), 0);
    END IF;

    INSERT INTO public.dist_order_items (order_id, company_id, product_size_id, product_id, qty, ordered_qty, price, amount)
    VALUES (v_order.id, v_company_id, v_ps.id, v_ps.product_id, v_qty, v_qty, v_price, round(v_qty * v_price, 2));
    v_total := v_total + round(v_qty * v_price, 2);
  END LOOP;

  -- Credit limit: debt + open orders + this order (admins may go over).
  IF v_type = 'sale' AND v_status IN ('new', 'shipped') AND NOT v_admin THEN
    SELECT credit_limit INTO v_limit FROM public.dist_customer_profiles WHERE customer_id = v_customer.id;
    IF v_limit IS NOT NULL THEN
      v_debt := GREATEST(public.get_customer_nasiya_balance(v_customer.id), 0);
      SELECT COALESCE(sum(total), 0) INTO v_open FROM public.dist_orders
      WHERE customer_id = v_customer.id AND status IN ('new', 'shipped') AND order_type = 'sale' AND id <> v_order.id;
      IF v_debt + v_open + v_total > v_limit THEN RAISE EXCEPTION 'credit_limit'; END IF;
    END IF;
  END IF;

  UPDATE public.dist_orders SET total = v_total, updated_at = now() WHERE id = v_order.id;
  PERFORM public.dist_log(v_order.id, v_company_id, CASE WHEN p_id IS NULL THEN 'created' ELSE 'edited' END, jsonb_build_object('total', v_total));
  RETURN jsonb_build_object('id', v_order.id, 'number', v_order.number, 'total', v_total, 'status', v_status);
END;
$$;

REVOKE ALL ON FUNCTION public.dist_save_order(uuid, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.dist_save_order(uuid, jsonb) TO authenticated;

-- Prices of many variants in one call (new-order form): the price list's price,
-- falling back to the shelf price, exactly as dist_save_order prices a line.
CREATE OR REPLACE FUNCTION public.dist_prices(p_price_list_id uuid, p_ids uuid[])
RETURNS TABLE (product_size_id uuid, price numeric)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid := public.dist_require();
BEGIN
  IF COALESCE(array_length(p_ids, 1), 0) > 5000 THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'ids'; END IF;
  RETURN QUERY
  SELECT ps.id,
         COALESCE(CASE WHEN p_price_list_id IS NOT NULL THEN public.price_list_price(p_price_list_id, ps.id) END,
                  NULLIF(ps.selling_price, 0), p.price, 0)::numeric
  FROM public.product_sizes ps
  JOIN public.products p ON p.id = ps.product_id
  WHERE ps.company_id = v_company_id AND ps.id = ANY (COALESCE(p_ids, '{}'));
END;
$$;
REVOKE ALL ON FUNCTION public.dist_prices(uuid, uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.dist_prices(uuid, uuid[]) TO authenticated;

NOTIFY pgrst, 'reload schema';
