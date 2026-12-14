-- Distributsiya orders, SD parity round 3:
--  partial return  SD "Частичный возврат": per line, how much of the loaded quantity came back
--                  (negative = extra load, "Догруз"); shipped orders keep it for the delivery,
--                  delivered orders get their retail sale re-posted on the delivery day (admins)
--  return by order SD "Возврат по заказу": a new shelf-return order based on a delivered sale,
--                  at the sold prices, never more than was sold minus earlier returns
--  reservation     new / shipped sale orders reserve qty - return_qty

ALTER TABLE public.dist_order_items ADD COLUMN IF NOT EXISTS return_qty numeric(14,3) NOT NULL DEFAULT 0;
ALTER TABLE public.dist_orders ADD COLUMN IF NOT EXISTS source_order_id uuid REFERENCES public.dist_orders(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS dist_orders_source_idx ON public.dist_orders (source_order_id) WHERE source_order_id IS NOT NULL;

CREATE OR REPLACE FUNCTION public.dist_reserved(p_product_size_id uuid, p_exclude_order uuid DEFAULT NULL)
RETURNS numeric
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT COALESCE(sum(i.qty - i.return_qty), 0)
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
    SELECT i.product_size_id, sum(i.qty - i.return_qty) q
    FROM public.dist_order_items i JOIN public.dist_orders o ON o.id = i.order_id
    WHERE o.company_id = v_company_id AND o.status IN ('new', 'shipped') AND o.order_type = 'sale' AND o.warehouse_id = p_warehouse_id
    GROUP BY i.product_size_id
  ) r ON r.product_size_id = ps.id
  WHERE ps.company_id = v_company_id AND ps.warehouse_id = p_warehouse_id
    AND ps.branch_id = ANY (public.get_branch_ids());
END;
$$;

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
    -- Delivered by default: what was loaded minus the partial return (plus an extra load).
    v_qty := v_i.qty - v_i.return_qty;
    IF jsonb_typeof(p_data->'items') = 'array' THEN
      SELECT round(NULLIF(x->>'qty', '')::numeric, 3) INTO v_qty FROM jsonb_array_elements(p_data->'items') x WHERE x->>'id' = v_i.id::text;
      v_qty := COALESCE(v_qty, v_i.qty - v_i.return_qty);
    END IF;
    IF v_qty < 0 OR v_qty > v_i.qty - v_i.return_qty THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'delivered_qty'; END IF;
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
          -- Shelf returns made on this order (SD "Возврат по заказу") keep it delivered.
          IF EXISTS (SELECT 1 FROM public.dist_orders r WHERE r.source_order_id = v_o.id AND r.status <> 'cancelled') THEN
            RAISE EXCEPTION 'sale_has_returns';
          END IF;
          IF v_o.paid_amount > 0 OR EXISTS (SELECT 1 FROM public.dist_collections WHERE order_id = v_o.id AND status IN ('pending', 'approved')) THEN
            RAISE EXCEPTION 'order_paid';
          END IF;
          IF v_o.transaction_id IS NOT NULL THEN
            PERFORM public.retail_sale_unwind(v_company_id, v_o.transaction_id, true);
          END IF;
          UPDATE public.dist_orders SET transaction_id = NULL, delivered_at = NULL WHERE id = v_o.id;
        END IF;
        -- Back to new: delivered quantities and partial returns no longer apply.
        UPDATE public.dist_order_items SET delivered_qty = NULL, return_qty = 0, amount = round(qty * price, 2)
        WHERE order_id = v_o.id AND (delivered_qty IS NOT NULL OR return_qty <> 0 OR amount <> round(qty * price, 2));
        UPDATE public.dist_orders SET total = (SELECT COALESCE(sum(amount), 0) FROM public.dist_order_items WHERE order_id = v_o.id) WHERE id = v_o.id;
        -- Coming from a status that reserved nothing: the stock must cover the order again.
        IF v_o.status IN ('shipped', 'delivered', 'returned', 'cancelled') AND v_o.order_type = 'sale' THEN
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
  v_ret numeric;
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

  FOR v_i IN SELECT i.id, i.qty, i.return_qty, i.price, i.product_size_id, ps.stock
             FROM public.dist_order_items i JOIN public.product_sizes ps ON ps.id = i.product_size_id
             WHERE i.order_id = v_o.id ORDER BY i.id FOR UPDATE OF i LOOP
    v_new := NULL;
    SELECT round(NULLIF(x->>'qty', '')::numeric, 3) INTO v_new FROM jsonb_array_elements(p_items) x WHERE x->>'id' = v_i.id::text LIMIT 1;
    IF v_new IS NULL OR v_new = v_i.qty THEN CONTINUE; END IF;
    IF v_new < 0 OR v_new > 999999 THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'qty'; END IF;
    -- A partial return can never exceed what is loaded.
    v_ret := CASE WHEN v_i.return_qty > v_new THEN v_new ELSE v_i.return_qty END;
    IF v_new - v_ret > v_i.qty - v_i.return_qty AND v_o.status IN ('new', 'shipped') THEN
      v_avail := v_i.stock - public.dist_reserved(v_i.product_size_id, v_o.id);
      IF v_new - v_ret > v_avail THEN
        v_short := v_short || jsonb_build_object('name', public.dist_item_label(v_i.product_size_id), 'short', (v_new - v_ret) - GREATEST(v_avail, 0));
        CONTINUE;
      END IF;
    END IF;
    UPDATE public.dist_order_items SET qty = v_new, return_qty = v_ret, amount = round((v_new - v_ret) * price, 2) WHERE id = v_i.id;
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

-- ── Partial return / extra load (SD "Частичный возврат") ───────────────────
-- p_items: [{id (order item), return_qty}]; return_qty <= loaded qty, negative = extra load.
CREATE OR REPLACE FUNCTION public.dist_partial_return(p_id uuid, p_items jsonb)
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
  v_items jsonb;
  v_total numeric;
  v_doc jsonb;
  v_date date;
BEGIN
  IF jsonb_typeof(p_items) <> 'array' THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'items'; END IF;
  SELECT * INTO v_o FROM public.dist_orders WHERE id = p_id AND company_id = v_company_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'not_found'; END IF;
  PERFORM public.assert_branch_access(v_o.branch_id);
  IF v_o.order_type <> 'sale' OR v_o.status NOT IN ('shipped', 'delivered') OR v_o.return_id IS NOT NULL THEN RAISE EXCEPTION 'order_locked'; END IF;
  -- A delivered order changes money already posted: owner / admin only.
  IF v_o.status = 'delivered' AND NOT public.dist_is_admin() THEN RAISE EXCEPTION 'forbidden'; END IF;

  FOR v_i IN SELECT i.id, i.qty, i.return_qty, i.product_size_id, ps.stock
             FROM public.dist_order_items i JOIN public.product_sizes ps ON ps.id = i.product_size_id
             WHERE i.order_id = v_o.id ORDER BY i.id FOR UPDATE OF i LOOP
    v_new := NULL;
    SELECT round(NULLIF(x->>'return_qty', '')::numeric, 3) INTO v_new FROM jsonb_array_elements(p_items) x WHERE x->>'id' = v_i.id::text LIMIT 1;
    IF v_new IS NULL OR v_new = v_i.return_qty THEN CONTINUE; END IF;
    IF v_new > v_i.qty OR v_new < -999999 THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'return_qty'; END IF;
    -- More goods go to the client (extra load / smaller return) while shipped: the free stock must cover it.
    IF v_o.status = 'shipped' AND v_new < v_i.return_qty THEN
      v_avail := v_i.stock - public.dist_reserved(v_i.product_size_id, v_o.id);
      IF v_i.qty - v_new > v_avail THEN
        v_short := v_short || jsonb_build_object('name', public.dist_item_label(v_i.product_size_id), 'short', (v_i.qty - v_new) - GREATEST(v_avail, 0));
        CONTINUE;
      END IF;
    END IF;
    -- A delivered order never drops below what returns made on it already take back.
    IF v_o.status = 'delivered' AND v_i.qty - v_new < COALESCE((
         SELECT sum(ri.qty) FROM public.dist_order_items ri JOIN public.dist_orders ro ON ro.id = ri.order_id
         WHERE ro.source_order_id = v_o.id AND ro.status <> 'cancelled' AND ri.product_size_id = v_i.product_size_id), 0) THEN
      RAISE EXCEPTION 'sale_has_returns';
    END IF;
    UPDATE public.dist_order_items SET return_qty = v_new, amount = round((qty - v_new) * price, 2) WHERE id = v_i.id;
    v_changes := v_changes || jsonb_build_object('name', public.dist_item_label(v_i.product_size_id), 'from', v_i.return_qty, 'to', v_new);
  END LOOP;

  IF jsonb_array_length(v_short) > 0 THEN RAISE EXCEPTION 'insufficient_stock' USING DETAIL = v_short::text; END IF;
  IF jsonb_array_length(v_changes) = 0 THEN RETURN jsonb_build_object('changed', 0, 'total', v_o.total); END IF;
  SELECT COALESCE(sum(amount), 0) INTO v_total FROM public.dist_order_items WHERE order_id = v_o.id;

  IF v_o.status = 'delivered' THEN
    -- The retail sale follows the delivered quantities: unwound and posted again on the delivery day.
    IF v_o.transaction_id IS NOT NULL THEN
      PERFORM public.retail_sale_unwind(v_company_id, v_o.transaction_id, true);
    END IF;
    UPDATE public.dist_order_items SET delivered_qty = qty - return_qty WHERE order_id = v_o.id;
    SELECT COALESCE(jsonb_agg(jsonb_build_object('product_size_id', product_size_id, 'quantity', qty - return_qty, 'price', price, 'discount_pct', 0)), '[]'::jsonb)
      INTO v_items FROM public.dist_order_items WHERE order_id = v_o.id AND qty - return_qty > 0;
    v_date := COALESCE((v_o.delivered_at AT TIME ZONE 'Asia/Tashkent')::date, (now() AT TIME ZONE 'Asia/Tashkent')::date);
    IF jsonb_array_length(v_items) = 0 THEN
      UPDATE public.dist_orders SET status = 'returned', transaction_id = NULL, total = 0, cancelled_at = now(),
        cancel_reason = 'To''liq qaytdi', updated_at = now(), updated_by = auth.uid() WHERE id = v_o.id;
    ELSE
      v_doc := public.create_manual_sale(jsonb_build_object(
        'branch_id', v_o.branch_id, 'customer_id', v_o.customer_id, 'note', 'Distributsiya #' || v_o.number, 'sale_date', v_date,
        'discount_amount', 0, 'payment', jsonb_build_object('cash', 0, 'card', 0, 'transfer', 0, 'debt', v_total), 'items', v_items));
      UPDATE public.dist_orders SET transaction_id = (v_doc->>'transaction_id')::uuid, total = v_total, updated_at = now(), updated_by = auth.uid()
      WHERE id = v_o.id;
    END IF;
  ELSE
    UPDATE public.dist_orders SET total = v_total, updated_at = now(), updated_by = auth.uid() WHERE id = v_o.id;
  END IF;
  PERFORM public.dist_log(v_o.id, v_company_id, 'partial_return', jsonb_build_object('items', v_changes, 'total', v_total));
  RETURN jsonb_build_object('changed', jsonb_array_length(v_changes), 'total', v_total);
END;
$$;

-- ── Return by order (SD "Возврат по заказу") ────────────────────────────────
-- p_data: date (ship date of the return, optional), comment, items[{product_size_id, qty}]
CREATE OR REPLACE FUNCTION public.dist_return_by_order(p_id uuid, p_data jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid := public.dist_require();
  v_o public.dist_orders%ROWTYPE;
  v_new public.dist_orders%ROWTYPE;
  v_item jsonb;
  v_ps uuid;
  v_qty numeric;
  v_left numeric;
  v_price numeric;
  v_pid uuid;
  v_total numeric := 0;
  v_lines integer := 0;
  v_number integer;
  v_seen uuid[] := '{}';
  v_today date := (now() AT TIME ZONE 'Asia/Tashkent')::date;
  v_date date := NULLIF(p_data->>'date', '')::date;
  v_note text := NULLIF(btrim(COALESCE(p_data->>'comment', '')), '');
BEGIN
  IF jsonb_typeof(p_data->'items') <> 'array' OR jsonb_array_length(p_data->'items') > 300 THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'items'; END IF;
  SELECT * INTO v_o FROM public.dist_orders WHERE id = p_id AND company_id = v_company_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'not_found'; END IF;
  PERFORM public.assert_branch_access(v_o.branch_id);
  IF v_o.order_type <> 'sale' OR v_o.status <> 'delivered' THEN RAISE EXCEPTION 'order_locked'; END IF;
  IF v_date IS NOT NULL AND (v_date < v_today - 366 OR v_date > v_today + 366) THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'date'; END IF;
  IF length(COALESCE(v_note, '')) > 500 THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'comment'; END IF;

  PERFORM pg_advisory_xact_lock(hashtext('dist_order_number:' || v_company_id::text));
  SELECT COALESCE(max(number), 0) + 1 INTO v_number FROM public.dist_orders WHERE company_id = v_company_id;
  INSERT INTO public.dist_orders (company_id, branch_id, number, customer_id, agent_id, warehouse_id, ship_date, note, price_list_id,
                                  created_by, updated_by, status, order_type, source_order_id)
  VALUES (v_company_id, v_o.branch_id, v_number, v_o.customer_id, v_o.agent_id, v_o.warehouse_id, v_date, v_note, v_o.price_list_id,
          auth.uid(), auth.uid(), 'new', 'shelf_return', v_o.id)
  RETURNING * INTO v_new;

  FOR v_item IN SELECT * FROM jsonb_array_elements(p_data->'items') LOOP
    v_ps := NULLIF(v_item->>'product_size_id', '')::uuid;
    v_qty := round(NULLIF(v_item->>'qty', '')::numeric, 3);
    IF v_qty IS NULL OR v_qty = 0 THEN CONTINUE; END IF;
    IF v_qty < 0 OR v_qty > 999999 THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'qty'; END IF;
    IF v_ps IS NULL OR v_ps = ANY (v_seen) THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'product_size'; END IF;
    v_seen := v_seen || v_ps;
    -- Sold on the source order, minus what earlier returns by this order take back.
    SELECT COALESCE(sum(COALESCE(i.delivered_qty, i.qty - i.return_qty)), 0), max(i.price), (array_agg(i.product_id))[1]
      INTO v_left, v_price, v_pid
    FROM public.dist_order_items i WHERE i.order_id = v_o.id AND i.product_size_id = v_ps;
    IF v_pid IS NULL THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'product_size'; END IF;
    v_left := v_left - COALESCE((
      SELECT sum(ri.qty) FROM public.dist_order_items ri JOIN public.dist_orders ro ON ro.id = ri.order_id
      WHERE ro.source_order_id = v_o.id AND ro.id <> v_new.id AND ro.status <> 'cancelled' AND ri.product_size_id = v_ps), 0);
    IF v_qty > v_left THEN
      RAISE EXCEPTION 'return_over_sold' USING DETAIL = public.dist_item_label(v_ps) || ':' || GREATEST(v_left, 0)::text;
    END IF;
    INSERT INTO public.dist_order_items (order_id, company_id, product_size_id, product_id, qty, ordered_qty, price, amount)
    VALUES (v_new.id, v_company_id, v_ps, v_pid, v_qty, v_qty, v_price, round(v_qty * v_price, 2));
    v_total := v_total + round(v_qty * v_price, 2);
    v_lines := v_lines + 1;
  END LOOP;
  IF v_lines = 0 THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'items'; END IF;

  UPDATE public.dist_orders SET total = v_total WHERE id = v_new.id;
  PERFORM public.dist_log(v_new.id, v_company_id, 'created', jsonb_build_object('total', v_total, 'source', v_o.number));
  PERFORM public.dist_log(v_o.id, v_company_id, 'return_created', jsonb_build_object('number', v_number, 'total', v_total));
  RETURN jsonb_build_object('id', v_new.id, 'number', v_number, 'total', v_total);
END;
$$;

DO $$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'dist_stock(uuid)',
    'dist_deliver_order(uuid, jsonb)',
    'dist_set_status(uuid[], text, jsonb)',
    'dist_quick_edit(uuid, jsonb)',
    'dist_partial_return(uuid, jsonb)',
    'dist_return_by_order(uuid, jsonb)'
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM PUBLIC, anon', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.%s TO authenticated', f);
  END LOOP;
END $$;

NOTIFY pgrst, 'reload schema';
