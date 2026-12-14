-- Distributsiya orders, Sales Doctor parity, round 2 (the "Заявки" list):
--  statuses   exactly SD's five: new (Новый) · shipped (Отгружен) · delivered
--             (Доставлен) · returned (Возврат) · cancelled (Отменён)
--  moves      new -> shipped | cancelled;  shipped -> new | delivered | returned;
--             delivered | returned | cancelled -> new
--  ship date  empty until the operator sets it ("Установить дату отгрузки");
--             shipping an order needs one
--  reserve    new / shipped sale orders reserve stock; the retail sale (stock out,
--             customer debt) is posted on delivery and unwound when a delivered
--             order goes back to new
--  extras     comment (free text) + predefined note (Примечание), expeditor
--             remembered on the customer ("Записать клиенту"), quick edit of the
--             quantities ("Быстрое редактирование"), order history.

-- ── Statuses: draft / pending / accepted -> new, rejected -> cancelled ─────
ALTER TABLE public.dist_orders DROP CONSTRAINT IF EXISTS dist_orders_status_check;
UPDATE public.dist_orders SET status = 'new' WHERE status IN ('draft', 'pending', 'accepted');
UPDATE public.dist_orders SET status = 'cancelled', cancelled_at = COALESCE(cancelled_at, now()) WHERE status = 'rejected';
ALTER TABLE public.dist_orders ADD CONSTRAINT dist_orders_status_check
  CHECK (status IN ('new', 'shipped', 'delivered', 'returned', 'cancelled'));
ALTER TABLE public.dist_orders ALTER COLUMN ship_date DROP NOT NULL;

-- ── Predefined order notes (SD "Примечание") ───────────────────────────────
CREATE TABLE IF NOT EXISTS public.dist_order_notes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 100),
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS dist_order_notes_name_uq ON public.dist_order_notes (company_id, lower(btrim(name)));
ALTER TABLE public.dist_order_notes ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS dist_order_notes_select ON public.dist_order_notes;
CREATE POLICY dist_order_notes_select ON public.dist_order_notes FOR SELECT TO authenticated USING (company_id = public.get_company_id());
REVOKE ALL ON public.dist_order_notes FROM anon;
REVOKE INSERT, UPDATE, DELETE ON public.dist_order_notes FROM authenticated;
GRANT SELECT ON public.dist_order_notes TO authenticated;

ALTER TABLE public.dist_orders
  ADD COLUMN IF NOT EXISTS note_id uuid REFERENCES public.dist_order_notes(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS updated_by uuid;
ALTER TABLE public.dist_customer_profiles
  ADD COLUMN IF NOT EXISTS expeditor_id uuid REFERENCES public.users(id) ON DELETE SET NULL;

-- Ordered quantity is kept next to the quantity to ship (quick edit changes qty only).
ALTER TABLE public.dist_order_items ADD COLUMN IF NOT EXISTS ordered_qty numeric(14,3);
UPDATE public.dist_order_items SET ordered_qty = qty WHERE ordered_qty IS NULL;
ALTER TABLE public.dist_order_items DROP CONSTRAINT IF EXISTS dist_order_items_qty_check;
ALTER TABLE public.dist_order_items ADD CONSTRAINT dist_order_items_qty_check CHECK (qty >= 0);

-- ── Order history (SD "История заявки") ────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.dist_order_history (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES public.dist_orders(id) ON DELETE CASCADE,
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  user_id uuid,
  action text NOT NULL,
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- clock time, so several entries written by one call keep their order
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS dist_order_history_order_idx ON public.dist_order_history (order_id, created_at);
ALTER TABLE public.dist_order_history ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS dist_order_history_select ON public.dist_order_history;
CREATE POLICY dist_order_history_select ON public.dist_order_history FOR SELECT TO authenticated USING (company_id = public.get_company_id());
REVOKE ALL ON public.dist_order_history FROM anon;
REVOKE INSERT, UPDATE, DELETE ON public.dist_order_history FROM authenticated;
GRANT SELECT ON public.dist_order_history TO authenticated;

CREATE OR REPLACE FUNCTION public.dist_log(p_order uuid, p_company uuid, p_action text, p_details jsonb DEFAULT '{}'::jsonb)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  INSERT INTO public.dist_order_history (order_id, company_id, user_id, action, details)
  VALUES (p_order, p_company, auth.uid(), p_action, COALESCE(p_details, '{}'::jsonb));
$$;
REVOKE ALL ON FUNCTION public.dist_log(uuid, uuid, text, jsonb) FROM PUBLIC, anon, authenticated;

-- Product + variant label for messages and the history.
CREATE OR REPLACE FUNCTION public.dist_item_label(p_product_size_id uuid)
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT concat_ws(' · ', p.name, NULLIF(concat_ws(' / ', NULLIF(ps.color, ''), NULLIF(NULLIF(ps.size, ''), '-')), ''))
  FROM public.product_sizes ps JOIN public.products p ON p.id = ps.product_id
  WHERE ps.id = p_product_size_id
$$;
REVOKE ALL ON FUNCTION public.dist_item_label(uuid) FROM PUBLIC, anon, authenticated;

-- ── Reservation: new + shipped sale orders ─────────────────────────────────
CREATE OR REPLACE FUNCTION public.dist_reserved(p_product_size_id uuid, p_exclude_order uuid DEFAULT NULL)
RETURNS numeric
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT COALESCE(sum(i.qty), 0)
  FROM public.dist_order_items i
  JOIN public.dist_orders o ON o.id = i.order_id
  WHERE i.product_size_id = p_product_size_id AND o.status IN ('new', 'shipped') AND o.order_type = 'sale'
    AND (p_exclude_order IS NULL OR o.id <> p_exclude_order)
$$;

CREATE OR REPLACE FUNCTION public.dist_stock(p_warehouse_id uuid)
RETURNS TABLE (product_size_id uuid, stock numeric, reserved numeric, available numeric)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid := public.dist_require();
BEGIN
  RETURN QUERY
  SELECT ps.id, ps.stock, COALESCE(r.q, 0), ps.stock - COALESCE(r.q, 0)
  FROM public.product_sizes ps
  LEFT JOIN (
    SELECT i.product_size_id, sum(i.qty) q
    FROM public.dist_order_items i JOIN public.dist_orders o ON o.id = i.order_id
    WHERE o.company_id = v_company_id AND o.status IN ('new', 'shipped') AND o.order_type = 'sale' AND o.warehouse_id = p_warehouse_id
    GROUP BY i.product_size_id
  ) r ON r.product_size_id = ps.id
  WHERE ps.company_id = v_company_id AND ps.warehouse_id = p_warehouse_id
    AND ps.branch_id = ANY (public.get_branch_ids());
END;
$$;

CREATE OR REPLACE FUNCTION public.dist_save_reference(p_kind text, p_id uuid, p_name text, p_is_active boolean)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid := public.dist_require();
  v_id uuid;
  v_table text;
BEGIN
  IF NOT public.dist_is_admin() THEN RAISE EXCEPTION 'forbidden'; END IF;
  v_table := CASE p_kind WHEN 'territory' THEN 'dist_territories' WHEN 'reject_reason' THEN 'dist_reject_reasons'
                         WHEN 'client_category' THEN 'dist_client_categories' WHEN 'extra_status' THEN 'dist_extra_statuses'
                         WHEN 'order_note' THEN 'dist_order_notes' END;
  IF v_table IS NULL OR NULLIF(btrim(COALESCE(p_name, '')), '') IS NULL THEN RAISE EXCEPTION 'invalid_input'; END IF;
  IF p_id IS NULL THEN
    EXECUTE format('INSERT INTO public.%I (company_id, name, is_active) VALUES ($1, $2, $3) RETURNING id', v_table)
      INTO v_id USING v_company_id, btrim(p_name), COALESCE(p_is_active, true);
  ELSE
    EXECUTE format('UPDATE public.%I SET name = $1, is_active = COALESCE($2, is_active) WHERE id = $3 AND company_id = $4 RETURNING id', v_table)
      INTO v_id USING btrim(p_name), p_is_active, p_id, v_company_id;
  END IF;
  IF v_id IS NULL THEN RAISE EXCEPTION 'not_found'; END IF;
  RETURN v_id;
EXCEPTION WHEN unique_violation THEN
  RAISE EXCEPTION 'duplicate_name';
END;
$$;

-- ── Save order (create; edit while new, shipped or cancelled) ──────────────
-- p_data: customer_id, warehouse_id, ship_date (optional, '' clears), agent_id,
--         note (comment), note_id, order_type, items[{product_size_id, qty, price?}]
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

  IF p_id IS NULL THEN
    -- The expeditor remembered on the customer ("Записать клиенту").
    SELECT p.expeditor_id INTO v_exp FROM public.dist_customer_profiles p
    WHERE p.customer_id = v_customer.id
      AND EXISTS (SELECT 1 FROM public.dist_staff s WHERE s.user_id = p.expeditor_id AND s.company_id = v_company_id AND s.is_expeditor);
    PERFORM pg_advisory_xact_lock(hashtext('dist_order_number:' || v_company_id::text));
    SELECT COALESCE(max(number), 0) + 1 INTO v_number FROM public.dist_orders WHERE company_id = v_company_id;
    INSERT INTO public.dist_orders (company_id, branch_id, number, customer_id, agent_id, expeditor_id, warehouse_id, ship_date, note, note_id,
                                    created_by, updated_by, status, order_type)
    VALUES (v_company_id, v_customer.branch_id, v_number, v_customer.id, v_agent, v_exp, v_wh.id, v_ship,
            NULLIF(btrim(COALESCE(p_data->>'note', '')), ''), v_note, auth.uid(), auth.uid(), 'new', v_type)
    RETURNING * INTO v_order;
  ELSE
    UPDATE public.dist_orders SET customer_id = v_customer.id, branch_id = v_customer.branch_id, agent_id = v_agent, order_type = v_type,
      warehouse_id = v_wh.id, ship_date = v_ship,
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
        CASE WHEN v_customer.price_list_id IS NOT NULL THEN public.price_list_price(v_customer.price_list_id, v_ps.id) END,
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

-- ── Delivery of a shipped order: sale -> retail sale; shelf return -> retail return ─
-- p_data: date, items[{id, qty}] (delivered quantities; default = all), collected_amount / collected_method, reason
CREATE OR REPLACE FUNCTION public.dist_deliver_order(p_id uuid, p_data jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid := public.dist_require();
  v_o public.dist_orders%ROWTYPE;
  v_i public.dist_order_items%ROWTYPE;
  v_qty numeric;
  v_items jsonb := '[]'::jsonb;
  v_lines jsonb := '[]'::jsonb;
  v_total numeric := 0;
  v_date date := COALESCE(NULLIF(p_data->>'date', '')::date, (now() AT TIME ZONE 'Asia/Tashkent')::date);
  v_doc jsonb;
  v_collected numeric := COALESCE(NULLIF(p_data->>'collected_amount', '')::numeric, 0);
  v_method text := COALESCE(NULLIF(p_data->>'collected_method', ''), 'cash');
  v_collection uuid;
BEGIN
  SELECT * INTO v_o FROM public.dist_orders WHERE id = p_id AND company_id = v_company_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'not_found'; END IF;
  PERFORM public.assert_branch_access(v_o.branch_id);
  IF v_o.status <> 'shipped' THEN RAISE EXCEPTION 'order_locked'; END IF;
  IF v_collected < 0 OR v_method NOT IN ('cash', 'card', 'transfer') THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'collected'; END IF;

  FOR v_i IN SELECT * FROM public.dist_order_items WHERE order_id = v_o.id LOOP
    v_qty := v_i.qty;
    IF jsonb_typeof(p_data->'items') = 'array' THEN
      SELECT round(NULLIF(x->>'qty', '')::numeric, 3) INTO v_qty FROM jsonb_array_elements(p_data->'items') x WHERE x->>'id' = v_i.id::text;
      v_qty := COALESCE(v_qty, v_i.qty);
    END IF;
    IF v_qty < 0 OR v_qty > v_i.qty THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'delivered_qty'; END IF;
    UPDATE public.dist_order_items SET delivered_qty = v_qty WHERE id = v_i.id;
    IF v_qty > 0 THEN
      v_items := v_items || jsonb_build_object('product_size_id', v_i.product_size_id, 'quantity', v_qty, 'price', v_i.price, 'discount_pct', 0);
      v_lines := v_lines || jsonb_build_object('size_id', v_i.product_size_id, 'quantity', v_qty, 'price', v_i.price);
      v_total := v_total + round(v_qty * v_i.price, 2);
    END IF;
  END LOOP;

  IF jsonb_array_length(v_items) = 0 THEN
    -- Nothing delivered: SD "Возврат" (full return), reservation released.
    UPDATE public.dist_orders SET status = 'returned', cancelled_at = now(),
      cancel_reason = COALESCE(NULLIF(btrim(COALESCE(p_data->>'reason', '')), ''), 'To''liq qaytdi'),
      updated_at = now(), updated_by = auth.uid() WHERE id = v_o.id;
    UPDATE public.dist_order_items SET delivered_qty = NULL WHERE order_id = v_o.id;
    PERFORM public.dist_log(v_o.id, v_company_id, 'status', jsonb_build_object('from', v_o.status, 'to', 'returned'));
    RETURN jsonb_build_object('status', 'returned');
  END IF;

  UPDATE public.dist_orders SET status = 'delivered', delivered_at = now(), total = v_total, updated_at = now(), updated_by = auth.uid() WHERE id = v_o.id;
  PERFORM public.dist_log(v_o.id, v_company_id, 'status', jsonb_build_object('from', v_o.status, 'to', 'delivered', 'total', v_total));
  IF v_o.order_type = 'shelf_return' THEN
    v_doc := public.create_manual_return(jsonb_build_object(
      'branch_id', v_o.branch_id, 'customer_id', v_o.customer_id, 'reason', 'Polkadan qaytarish', 'refund_method', 'credit',
      'note', 'Distributsiya #' || v_o.number, 'date', v_date, 'lines', v_lines));
    UPDATE public.dist_orders SET return_id = NULLIF(COALESCE(v_doc->>'return_id', v_doc->>'id'), '')::uuid WHERE id = v_o.id;
    RETURN jsonb_build_object('status', 'delivered', 'total', v_total, 'return', v_doc);
  END IF;

  v_doc := public.create_manual_sale(jsonb_build_object(
    'branch_id', v_o.branch_id, 'customer_id', v_o.customer_id, 'note', 'Distributsiya #' || v_o.number, 'sale_date', v_date,
    'discount_amount', 0, 'payment', jsonb_build_object('cash', 0, 'card', 0, 'transfer', 0, 'debt', v_total), 'items', v_items));
  UPDATE public.dist_orders SET transaction_id = (v_doc->>'transaction_id')::uuid WHERE id = v_o.id;

  IF v_collected > 0 THEN
    INSERT INTO public.dist_collections (company_id, customer_id, order_id, collector_id, collector_role, amount, method, collected_on, created_by)
    VALUES (v_company_id, v_o.customer_id, v_o.id, COALESCE(v_o.expeditor_id, auth.uid()),
            CASE WHEN v_o.expeditor_id IS NULL THEN 'office' ELSE 'expeditor' END, round(v_collected, 2), v_method, v_date, auth.uid())
    RETURNING id INTO v_collection;
  END IF;
  RETURN jsonb_build_object('status', 'delivered', 'total', v_total, 'transaction_id', v_doc->>'transaction_id',
                            'number', v_doc->>'number', 'collection_id', v_collection);
END;
$$;

-- ── Status changes (SD chip menu and "Изменить статус") ────────────────────
-- p_data: ship_date (for shipped when the order has none), expeditor_id, reason, date (delivery)
-- Returns {done, ids[], failed[{id, number, error, details}]}; one order failing never blocks the others.
CREATE OR REPLACE FUNCTION public.dist_set_status(p_ids uuid[], p_status text, p_data jsonb DEFAULT '{}'::jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid := public.dist_require();
  v_admin boolean := public.dist_is_admin();
  v_o public.dist_orders%ROWTYPE;
  v_n integer := 0;
  v_ids uuid[] := '{}';
  v_failed jsonb := '[]'::jsonb;
  v_exp uuid := NULLIF(p_data->>'expeditor_id', '')::uuid;
  v_ship date := NULLIF(p_data->>'ship_date', '')::date;
  v_reason text := NULLIF(btrim(COALESCE(p_data->>'reason', '')), '');
  v_ok boolean;
  v_i record;
  v_avail numeric;
  v_short jsonb;
  v_err text;
  v_detail text;
BEGIN
  IF p_status IS NULL OR p_status NOT IN ('new', 'shipped', 'delivered', 'returned', 'cancelled') THEN RAISE EXCEPTION 'invalid_input'; END IF;
  IF v_exp IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.dist_staff WHERE user_id = v_exp AND company_id = v_company_id AND is_expeditor) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'expeditor';
  END IF;

  FOR v_o IN SELECT * FROM public.dist_orders WHERE id = ANY (COALESCE(p_ids, '{}')) AND company_id = v_company_id ORDER BY number FOR UPDATE LOOP
    BEGIN
      PERFORM public.assert_branch_access(v_o.branch_id);
      v_ok := CASE v_o.status
        WHEN 'new' THEN p_status IN ('shipped', 'cancelled')
        WHEN 'shipped' THEN p_status IN ('new', 'delivered', 'returned')
        ELSE p_status = 'new'
      END;
      IF NOT v_ok THEN RAISE EXCEPTION 'wrong_status' USING DETAIL = v_o.status; END IF;

      IF p_status = 'shipped' THEN
        IF COALESCE(v_ship, v_o.ship_date) IS NULL THEN RAISE EXCEPTION 'ship_date_required'; END IF;
        UPDATE public.dist_orders SET status = 'shipped', ship_date = COALESCE(v_ship, ship_date), expeditor_id = COALESCE(v_exp, expeditor_id),
          shipped_at = now(), updated_at = now(), updated_by = auth.uid() WHERE id = v_o.id;
      ELSIF p_status = 'cancelled' THEN
        UPDATE public.dist_orders SET status = 'cancelled', cancelled_at = now(), cancel_reason = v_reason,
          updated_at = now(), updated_by = auth.uid() WHERE id = v_o.id;
      ELSIF p_status = 'returned' THEN
        UPDATE public.dist_orders SET status = 'returned', cancelled_at = now(), cancel_reason = COALESCE(v_reason, 'To''liq qaytdi'),
          updated_at = now(), updated_by = auth.uid() WHERE id = v_o.id;
      ELSIF p_status = 'delivered' THEN
        PERFORM public.dist_deliver_order(v_o.id, jsonb_build_object('date', p_data->>'date'));
      ELSE
        -- Back to new.
        IF v_o.status = 'delivered' THEN
          IF NOT v_admin THEN RAISE EXCEPTION 'forbidden'; END IF;
          IF v_o.order_type <> 'sale' OR v_o.return_id IS NOT NULL THEN RAISE EXCEPTION 'order_locked'; END IF;
          IF v_o.paid_amount > 0 OR EXISTS (SELECT 1 FROM public.dist_collections WHERE order_id = v_o.id AND status IN ('pending', 'approved')) THEN
            RAISE EXCEPTION 'order_paid';
          END IF;
          IF v_o.transaction_id IS NOT NULL THEN
            PERFORM public.retail_sale_unwind(v_company_id, v_o.transaction_id, true);
          END IF;
          UPDATE public.dist_order_items SET delivered_qty = NULL, amount = round(qty * price, 2) WHERE order_id = v_o.id;
          UPDATE public.dist_orders SET transaction_id = NULL, delivered_at = NULL,
            total = (SELECT COALESCE(sum(round(qty * price, 2)), 0) FROM public.dist_order_items WHERE order_id = v_o.id)
          WHERE id = v_o.id;
        END IF;
        -- Coming from a status that reserved nothing: the stock must cover the order again.
        IF v_o.status IN ('delivered', 'returned', 'cancelled') AND v_o.order_type = 'sale' THEN
          v_short := '[]'::jsonb;
          FOR v_i IN SELECT i.product_size_id, i.qty, ps.stock FROM public.dist_order_items i
                     JOIN public.product_sizes ps ON ps.id = i.product_size_id WHERE i.order_id = v_o.id AND i.qty > 0 LOOP
            v_avail := v_i.stock - public.dist_reserved(v_i.product_size_id, v_o.id);
            IF v_i.qty > v_avail THEN
              v_short := v_short || jsonb_build_object('name', public.dist_item_label(v_i.product_size_id), 'short', v_i.qty - GREATEST(v_avail, 0));
            END IF;
          END LOOP;
          IF jsonb_array_length(v_short) > 0 THEN RAISE EXCEPTION 'insufficient_stock' USING DETAIL = v_short::text; END IF;
        END IF;
        UPDATE public.dist_orders SET status = 'new', shipped_at = NULL, cancelled_at = NULL, cancel_reason = NULL,
          updated_at = now(), updated_by = auth.uid() WHERE id = v_o.id;
      END IF;
      IF p_status <> 'delivered' THEN
        PERFORM public.dist_log(v_o.id, v_company_id, 'status', jsonb_build_object('from', v_o.status, 'to', p_status));
      END IF;
      v_n := v_n + 1;
      v_ids := v_ids || v_o.id;
    EXCEPTION WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS v_err = MESSAGE_TEXT, v_detail = PG_EXCEPTION_DETAIL;
      v_failed := v_failed || jsonb_build_object('id', v_o.id, 'number', v_o.number, 'error', v_err, 'details', v_detail);
    END;
  END LOOP;
  RETURN jsonb_build_object('done', v_n, 'ids', to_jsonb(v_ids), 'failed', v_failed);
END;
$$;

-- Old entry point (order card): assign + status passthrough.
CREATE OR REPLACE FUNCTION public.dist_order_action(p_ids uuid[], p_action text, p_expeditor_id uuid DEFAULT NULL, p_reason text DEFAULT NULL)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_res jsonb;
BEGIN
  PERFORM public.dist_require();
  IF p_action = 'assign' THEN
    v_res := public.dist_order_group(p_ids, 'assign', jsonb_build_object('expeditor_id', p_expeditor_id));
  ELSE
    v_res := public.dist_set_status(p_ids,
      CASE p_action WHEN 'ship' THEN 'shipped' WHEN 'unship' THEN 'new' WHEN 'cancel' THEN 'cancelled' ELSE p_action END,
      jsonb_build_object('expeditor_id', p_expeditor_id, 'reason', p_reason));
  END IF;
  RETURN (v_res->>'done')::integer;
END;
$$;

-- ── Group processing / row menu ────────────────────────────────────────────
-- actions: status (p_data.status [+ship_date, expeditor_id, reason])
--          assign (expeditor_id | null = detach, save_for_client)
--          ship_date (date)  ·  comment (comment)  ·  note (note_id)
--          cash (method: the unpaid rest of a delivered sale becomes an approved payment)
CREATE OR REPLACE FUNCTION public.dist_order_group(p_ids uuid[], p_action text, p_data jsonb DEFAULT '{}'::jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid := public.dist_require();
  v_o public.dist_orders%ROWTYPE;
  v_n integer := 0;
  v_ids uuid[] := '{}';
  v_failed jsonb := '[]'::jsonb;
  v_date date := NULLIF(p_data->>'date', '')::date;
  v_exp uuid := NULLIF(p_data->>'expeditor_id', '')::uuid;
  v_note uuid := NULLIF(p_data->>'note_id', '')::uuid;
  v_comment text := NULLIF(btrim(COALESCE(p_data->>'comment', '')), '');
  v_save boolean := COALESCE(NULLIF(p_data->>'save_for_client', '')::boolean, false);
  v_method text := COALESCE(NULLIF(p_data->>'method', ''), 'cash');
  v_rest numeric;
  v_col uuid;
  v_err text;
  v_detail text;
BEGIN
  IF p_action = 'status' THEN
    RETURN public.dist_set_status(p_ids, p_data->>'status', p_data);
  END IF;
  IF p_action IS NULL OR p_action NOT IN ('assign', 'ship_date', 'comment', 'note', 'cash') THEN RAISE EXCEPTION 'invalid_input'; END IF;
  IF p_action = 'assign' AND v_exp IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.dist_staff WHERE user_id = v_exp AND company_id = v_company_id AND is_expeditor) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'expeditor';
  END IF;
  IF p_action = 'ship_date' AND v_date IS NULL THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'ship_date'; END IF;
  IF p_action = 'note' AND v_note IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.dist_order_notes WHERE id = v_note AND company_id = v_company_id) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'note';
  END IF;
  IF p_action = 'comment' AND length(COALESCE(v_comment, '')) > 500 THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'comment'; END IF;
  IF p_action = 'cash' AND (v_method NOT IN ('cash', 'card', 'transfer') OR NOT (public.dist_is_admin() OR public.has_permission('nasiya'))) THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  FOR v_o IN SELECT * FROM public.dist_orders WHERE id = ANY (COALESCE(p_ids, '{}')) AND company_id = v_company_id ORDER BY number FOR UPDATE LOOP
    BEGIN
      PERFORM public.assert_branch_access(v_o.branch_id);
      IF p_action = 'assign' THEN
        IF v_o.status NOT IN ('new', 'shipped') THEN RAISE EXCEPTION 'order_locked'; END IF;
        UPDATE public.dist_orders SET expeditor_id = v_exp, updated_at = now(), updated_by = auth.uid() WHERE id = v_o.id;
        IF v_save THEN
          INSERT INTO public.dist_customer_profiles (customer_id, company_id, expeditor_id) VALUES (v_o.customer_id, v_company_id, v_exp)
          ON CONFLICT (customer_id) DO UPDATE SET expeditor_id = EXCLUDED.expeditor_id, updated_at = now();
        END IF;
        PERFORM public.dist_log(v_o.id, v_company_id, 'expeditor', jsonb_build_object('from', v_o.expeditor_id, 'to', v_exp));
      ELSIF p_action = 'ship_date' THEN
        IF v_o.status NOT IN ('new', 'shipped') THEN RAISE EXCEPTION 'order_locked'; END IF;
        IF v_date < (v_o.order_date AT TIME ZONE 'Asia/Tashkent')::date THEN RAISE EXCEPTION 'ship_date_before_order'; END IF;
        UPDATE public.dist_orders SET ship_date = v_date, updated_at = now(), updated_by = auth.uid() WHERE id = v_o.id;
        PERFORM public.dist_log(v_o.id, v_company_id, 'ship_date', jsonb_build_object('from', v_o.ship_date, 'to', v_date));
      ELSIF p_action = 'comment' THEN
        UPDATE public.dist_orders SET note = v_comment, updated_at = now(), updated_by = auth.uid() WHERE id = v_o.id;
        PERFORM public.dist_log(v_o.id, v_company_id, 'comment', jsonb_build_object('to', v_comment));
      ELSIF p_action = 'note' THEN
        UPDATE public.dist_orders SET note_id = v_note, updated_at = now(), updated_by = auth.uid() WHERE id = v_o.id;
        PERFORM public.dist_log(v_o.id, v_company_id, 'note',
          jsonb_build_object('to', (SELECT name FROM public.dist_order_notes WHERE id = v_note)));
      ELSE
        -- Приход в кассу: the unpaid rest of a delivered sale becomes an approved payment.
        IF v_o.status <> 'delivered' OR v_o.order_type <> 'sale' THEN RAISE EXCEPTION 'order_locked'; END IF;
        v_rest := v_o.total - v_o.paid_amount
          - COALESCE((SELECT sum(amount) FROM public.dist_collections WHERE order_id = v_o.id AND status = 'pending'), 0);
        IF v_rest <= 0 THEN RAISE EXCEPTION 'order_paid'; END IF;
        INSERT INTO public.dist_collections (company_id, customer_id, order_id, collector_id, collector_role, amount, method, collected_on, created_by)
        VALUES (v_company_id, v_o.customer_id, v_o.id, COALESCE(v_o.expeditor_id, auth.uid()),
                CASE WHEN v_o.expeditor_id IS NULL THEN 'office' ELSE 'expeditor' END, v_rest, v_method,
                COALESCE(v_date, (now() AT TIME ZONE 'Asia/Tashkent')::date), auth.uid())
        RETURNING id INTO v_col;
        PERFORM public.dist_decide_collections(ARRAY[v_col], true);
      END IF;
      v_n := v_n + 1;
      v_ids := v_ids || v_o.id;
    EXCEPTION WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS v_err = MESSAGE_TEXT, v_detail = PG_EXCEPTION_DETAIL;
      v_failed := v_failed || jsonb_build_object('id', v_o.id, 'number', v_o.number, 'error', v_err, 'details', v_detail);
    END;
  END LOOP;
  RETURN jsonb_build_object('done', v_n, 'ids', to_jsonb(v_ids), 'failed', v_failed);
END;
$$;

-- ── Quick edit (SD "Быстрое редактирование"): quantities to ship ───────────
-- p_items: [{id (order item), qty}]; allowed while new, shipped or cancelled.
CREATE OR REPLACE FUNCTION public.dist_quick_edit(p_id uuid, p_items jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid := public.dist_require();
  v_o public.dist_orders%ROWTYPE;
  v_i record;
  v_new numeric;
  v_avail numeric;
  v_changes jsonb := '[]'::jsonb;
  v_short jsonb := '[]'::jsonb;
  v_total numeric;
BEGIN
  IF jsonb_typeof(p_items) <> 'array' THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'items'; END IF;
  SELECT * INTO v_o FROM public.dist_orders WHERE id = p_id AND company_id = v_company_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'not_found'; END IF;
  PERFORM public.assert_branch_access(v_o.branch_id);
  IF v_o.order_type <> 'sale' OR v_o.status NOT IN ('new', 'shipped', 'cancelled') THEN RAISE EXCEPTION 'order_locked'; END IF;

  FOR v_i IN SELECT i.id, i.qty, i.price, i.product_size_id, ps.stock
             FROM public.dist_order_items i JOIN public.product_sizes ps ON ps.id = i.product_size_id
             WHERE i.order_id = v_o.id ORDER BY i.id FOR UPDATE OF i LOOP
    v_new := NULL;
    SELECT round(NULLIF(x->>'qty', '')::numeric, 3) INTO v_new FROM jsonb_array_elements(p_items) x WHERE x->>'id' = v_i.id::text LIMIT 1;
    IF v_new IS NULL OR v_new = v_i.qty THEN CONTINUE; END IF;
    IF v_new < 0 OR v_new > 999999 THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'qty'; END IF;
    IF v_new > v_i.qty AND v_o.status IN ('new', 'shipped') THEN
      v_avail := v_i.stock - public.dist_reserved(v_i.product_size_id, v_o.id);
      IF v_new > v_avail THEN
        v_short := v_short || jsonb_build_object('name', public.dist_item_label(v_i.product_size_id), 'short', v_new - GREATEST(v_avail, 0));
        CONTINUE;
      END IF;
    END IF;
    UPDATE public.dist_order_items SET qty = v_new, amount = round(v_new * price, 2) WHERE id = v_i.id;
    v_changes := v_changes || jsonb_build_object('name', public.dist_item_label(v_i.product_size_id), 'from', v_i.qty, 'to', v_new);
  END LOOP;

  IF jsonb_array_length(v_short) > 0 THEN RAISE EXCEPTION 'insufficient_stock' USING DETAIL = v_short::text; END IF;
  IF jsonb_array_length(v_changes) = 0 THEN RETURN jsonb_build_object('total', v_o.total, 'changed', 0); END IF;
  SELECT COALESCE(sum(amount), 0) INTO v_total FROM public.dist_order_items WHERE order_id = v_o.id;
  UPDATE public.dist_orders SET total = v_total, updated_at = now(), updated_by = auth.uid() WHERE id = v_o.id;
  PERFORM public.dist_log(v_o.id, v_company_id, 'quick_edit', jsonb_build_object('items', v_changes, 'total', v_total));
  RETURN jsonb_build_object('total', v_total, 'changed', jsonb_array_length(v_changes));
END;
$$;

DO $$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'dist_save_reference(text, uuid, text, boolean)',
    'dist_save_order(uuid, jsonb)',
    'dist_set_status(uuid[], text, jsonb)',
    'dist_order_action(uuid[], text, uuid, text)',
    'dist_deliver_order(uuid, jsonb)',
    'dist_order_group(uuid[], text, jsonb)',
    'dist_quick_edit(uuid, jsonb)',
    'dist_stock(uuid)'
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM PUBLIC, anon', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.%s TO authenticated', f);
  END LOOP;
END $$;

NOTIFY pgrst, 'reload schema';
