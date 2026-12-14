-- Distributsiya orders, Sales-Doctor parity (Заявки page):
--  statuses  draft (Черновик) · pending (В ожидании: over credit limit, needs approval)
--            · new (Новый) · accepted (Принят: sent to assembly) · rejected (Отклонён)
--            · shipped (Отгружен) · delivered (Доставлен) · returned (Возврат: nothing
--            delivered) · cancelled (Отменён)
--  reserve   new / accepted / shipped orders reserve stock
--  types     sale · shelf_return (Возврат с полки: delivered -> retail return, credit)
--  extra     configurable extra status (Доп.статус)
--  cash      group "Приход в кассу": posts a customer payment for delivered orders.

ALTER TABLE public.dist_orders DROP CONSTRAINT IF EXISTS dist_orders_status_check;
ALTER TABLE public.dist_orders ADD CONSTRAINT dist_orders_status_check
  CHECK (status IN ('draft', 'pending', 'new', 'accepted', 'rejected', 'shipped', 'delivered', 'returned', 'cancelled'));

CREATE TABLE IF NOT EXISTS public.dist_extra_statuses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 60),
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS dist_extra_statuses_name_uq ON public.dist_extra_statuses (company_id, lower(btrim(name)));
ALTER TABLE public.dist_extra_statuses ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS dist_extra_statuses_select ON public.dist_extra_statuses;
CREATE POLICY dist_extra_statuses_select ON public.dist_extra_statuses FOR SELECT TO authenticated USING (company_id = public.get_company_id());
REVOKE ALL ON public.dist_extra_statuses FROM anon;
REVOKE INSERT, UPDATE, DELETE ON public.dist_extra_statuses FROM authenticated;
GRANT SELECT ON public.dist_extra_statuses TO authenticated;

ALTER TABLE public.dist_orders
  ADD COLUMN IF NOT EXISTS order_type text NOT NULL DEFAULT 'sale' CHECK (order_type IN ('sale', 'shelf_return')),
  ADD COLUMN IF NOT EXISTS extra_status_id uuid REFERENCES public.dist_extra_statuses(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS return_id uuid,
  ADD COLUMN IF NOT EXISTS paid_amount numeric(14,2) NOT NULL DEFAULT 0;

-- Reservation now covers accepted orders too (and never shelf returns).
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
  WHERE i.product_size_id = p_product_size_id AND o.status IN ('new', 'accepted', 'shipped') AND o.order_type = 'sale'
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
    WHERE o.company_id = v_company_id AND o.status IN ('new', 'accepted', 'shipped') AND o.order_type = 'sale' AND o.warehouse_id = p_warehouse_id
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
                         WHEN 'client_category' THEN 'dist_client_categories' WHEN 'extra_status' THEN 'dist_extra_statuses' END;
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

-- ── Save order (create / edit while draft, pending, new or rejected) ─────
-- p_data: customer_id, warehouse_id, ship_date, agent_id, note, order_type,
--         save_as ('draft' | 'submit', default submit), force_credit (admin),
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
  v_ship date := NULLIF(p_data->>'ship_date', '')::date;
  v_type text;
  v_draft boolean := COALESCE(p_data->>'save_as', 'submit') = 'draft';
  v_status text;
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
    IF v_order.status NOT IN ('draft', 'pending', 'new', 'rejected') THEN RAISE EXCEPTION 'order_locked'; END IF;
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

  IF v_ship IS NULL THEN v_ship := COALESCE(v_order.ship_date, ((now() AT TIME ZONE 'Asia/Tashkent')::date + 1)); END IF;
  IF v_ship < (now() AT TIME ZONE 'Asia/Tashkent')::date - 31 OR v_ship > (now() AT TIME ZONE 'Asia/Tashkent')::date + 60 THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'ship_date';
  END IF;

  IF v_agent IS NULL THEN
    v_agent := COALESCE(v_order.agent_id,
      (SELECT agent_id FROM public.dist_customer_profiles WHERE customer_id = v_customer.id),
      (SELECT user_id FROM public.dist_staff WHERE user_id = auth.uid() AND is_agent));
  ELSIF NOT EXISTS (SELECT 1 FROM public.dist_staff WHERE user_id = v_agent AND company_id = v_company_id AND is_agent) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'agent';
  END IF;

  IF p_id IS NULL THEN
    PERFORM pg_advisory_xact_lock(hashtext('dist_order_number:' || v_company_id::text));
    SELECT COALESCE(max(number), 0) + 1 INTO v_number FROM public.dist_orders WHERE company_id = v_company_id;
    INSERT INTO public.dist_orders (company_id, branch_id, number, customer_id, agent_id, warehouse_id, ship_date, note, created_by, status, order_type)
    VALUES (v_company_id, v_customer.branch_id, v_number, v_customer.id, v_agent, v_wh.id, v_ship,
            NULLIF(btrim(COALESCE(p_data->>'note', '')), ''), auth.uid(), 'draft', v_type)
    RETURNING * INTO v_order;
  ELSE
    UPDATE public.dist_orders SET customer_id = v_customer.id, branch_id = v_customer.branch_id, agent_id = v_agent, order_type = v_type,
      warehouse_id = v_wh.id, ship_date = v_ship, note = NULLIF(btrim(COALESCE(p_data->>'note', '')), ''), status = 'draft', updated_at = now()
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

    IF v_type = 'sale' AND NOT v_draft THEN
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

    INSERT INTO public.dist_order_items (order_id, company_id, product_size_id, product_id, qty, price, amount)
    VALUES (v_order.id, v_company_id, v_ps.id, v_ps.product_id, v_qty, v_price, round(v_qty * v_price, 2));
    v_total := v_total + round(v_qty * v_price, 2);
  END LOOP;

  -- Status: draft stays draft; a sale over the credit limit waits for approval (SD "В ожидании").
  v_status := 'new';
  IF v_draft THEN
    v_status := 'draft';
  ELSIF v_type = 'sale' THEN
    SELECT credit_limit INTO v_limit FROM public.dist_customer_profiles WHERE customer_id = v_customer.id;
    IF v_limit IS NOT NULL AND NOT (v_admin AND COALESCE((p_data->>'force_credit')::boolean, false)) THEN
      v_debt := GREATEST(public.get_customer_nasiya_balance(v_customer.id), 0);
      SELECT COALESCE(sum(total), 0) INTO v_open FROM public.dist_orders
      WHERE customer_id = v_customer.id AND status IN ('new', 'accepted', 'shipped') AND order_type = 'sale' AND id <> v_order.id;
      IF v_debt + v_open + v_total > v_limit THEN v_status := 'pending'; END IF;
    END IF;
  END IF;

  UPDATE public.dist_orders SET total = v_total, status = v_status, updated_at = now() WHERE id = v_order.id;
  RETURN jsonb_build_object('id', v_order.id, 'number', v_order.number, 'total', v_total, 'status', v_status);
END;
$$;

-- ── Status changes (SD "Изменить статус" and friends) ────────────────────
-- p_status: new (submit draft / approve pending / back from accepted, shipped),
--           accepted (send to assembly), rejected, shipped, cancelled.
-- Delivery / return go through dist_deliver_order.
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
  v_failed jsonb := '[]'::jsonb;
  v_exp uuid := NULLIF(p_data->>'expeditor_id', '')::uuid;
  v_ok boolean;
  v_i record;
  v_avail numeric;
  v_target text;
  v_limit numeric;
  v_open numeric;
BEGIN
  IF p_status NOT IN ('new', 'accepted', 'rejected', 'shipped', 'cancelled') THEN RAISE EXCEPTION 'invalid_input'; END IF;
  IF v_exp IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.dist_staff WHERE user_id = v_exp AND company_id = v_company_id AND is_expeditor) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'expeditor';
  END IF;
  FOR v_o IN SELECT * FROM public.dist_orders WHERE id = ANY (COALESCE(p_ids, '{}')) AND company_id = v_company_id ORDER BY number FOR UPDATE LOOP
    PERFORM public.assert_branch_access(v_o.branch_id);
    v_ok := CASE p_status
      WHEN 'new' THEN v_o.status IN ('draft', 'accepted', 'shipped', 'rejected') OR (v_o.status = 'pending' AND v_admin)
      WHEN 'accepted' THEN v_o.status = 'new'
      WHEN 'rejected' THEN v_o.status IN ('pending', 'new', 'draft')
      WHEN 'shipped' THEN v_o.status IN ('new', 'accepted')
      WHEN 'cancelled' THEN v_o.status IN ('draft', 'pending', 'new', 'accepted', 'shipped', 'rejected')
    END;
    IF NOT v_ok THEN
      v_failed := v_failed || jsonb_build_object('number', v_o.number, 'error', 'status:' || v_o.status);
      CONTINUE;
    END IF;
    -- Entering a reserving status re-checks the stock (drafts / rejected did not reserve).
    IF p_status = 'new' AND v_o.status IN ('draft', 'pending', 'rejected') AND v_o.order_type = 'sale' THEN
      FOR v_i IN SELECT i.product_size_id, i.qty, ps.stock FROM public.dist_order_items i JOIN public.product_sizes ps ON ps.id = i.product_size_id WHERE i.order_id = v_o.id LOOP
        v_avail := v_i.stock - public.dist_reserved(v_i.product_size_id, v_o.id);
        IF v_i.qty > v_avail THEN v_ok := false; END IF;
      END LOOP;
      IF NOT v_ok THEN
        v_failed := v_failed || jsonb_build_object('number', v_o.number, 'error', 'insufficient_stock');
        CONTINUE;
      END IF;
    END IF;
    -- Submitting a draft / rejected sale: over the credit limit it waits for approval (admins pass).
    v_target := p_status;
    IF p_status = 'new' AND v_o.status IN ('draft', 'rejected') AND v_o.order_type = 'sale' AND NOT v_admin THEN
      SELECT credit_limit INTO v_limit FROM public.dist_customer_profiles WHERE customer_id = v_o.customer_id;
      IF v_limit IS NOT NULL THEN
        SELECT COALESCE(sum(total), 0) INTO v_open FROM public.dist_orders
        WHERE customer_id = v_o.customer_id AND status IN ('new', 'accepted', 'shipped') AND order_type = 'sale' AND id <> v_o.id;
        IF GREATEST(public.get_customer_nasiya_balance(v_o.customer_id), 0) + v_open + v_o.total > v_limit THEN v_target := 'pending'; END IF;
      END IF;
    END IF;
    IF p_status = 'shipped' AND COALESCE(v_exp, v_o.expeditor_id) IS NULL THEN
      v_failed := v_failed || jsonb_build_object('number', v_o.number, 'error', 'expeditor_required');
      CONTINUE;
    END IF;
    UPDATE public.dist_orders SET
      status = v_target,
      expeditor_id = CASE WHEN p_status = 'shipped' THEN COALESCE(v_exp, expeditor_id) ELSE expeditor_id END,
      shipped_at = CASE WHEN p_status = 'shipped' THEN now() WHEN p_status = 'new' THEN NULL ELSE shipped_at END,
      cancelled_at = CASE WHEN p_status = 'cancelled' THEN now() ELSE cancelled_at END,
      cancel_reason = CASE WHEN p_status IN ('cancelled', 'rejected') THEN NULLIF(btrim(COALESCE(p_data->>'reason', '')), '') ELSE cancel_reason END,
      updated_at = now()
    WHERE id = v_o.id;
    v_n := v_n + 1;
  END LOOP;
  RETURN jsonb_build_object('done', v_n, 'failed', v_failed);
END;
$$;

-- Old entry point kept for the order card / earlier UI.
CREATE OR REPLACE FUNCTION public.dist_order_action(p_ids uuid[], p_action text, p_expeditor_id uuid DEFAULT NULL, p_reason text DEFAULT NULL)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid := public.dist_require();
  v_res jsonb;
  v_cnt integer;
BEGIN
  IF p_action = 'assign' THEN
    IF p_expeditor_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.dist_staff WHERE user_id = p_expeditor_id AND company_id = v_company_id AND is_expeditor) THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'expeditor';
    END IF;
    UPDATE public.dist_orders SET expeditor_id = p_expeditor_id, updated_at = now()
    WHERE id = ANY (COALESCE(p_ids, '{}')) AND company_id = v_company_id AND status IN ('draft', 'pending', 'new', 'accepted', 'shipped')
      AND branch_id = ANY (public.get_branch_ids());
    GET DIAGNOSTICS v_cnt = ROW_COUNT;
    RETURN v_cnt;
  END IF;
  v_res := public.dist_set_status(p_ids,
    CASE p_action WHEN 'ship' THEN 'shipped' WHEN 'unship' THEN 'new' WHEN 'cancel' THEN 'cancelled' ELSE p_action END,
    jsonb_build_object('expeditor_id', p_expeditor_id, 'reason', p_reason));
  RETURN (v_res->>'done')::integer;
END;
$$;

-- ── Delivery: sale -> retail sale; shelf return -> retail return (credit) ─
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
  IF v_o.status NOT IN ('new', 'accepted', 'shipped') THEN RAISE EXCEPTION 'order_locked'; END IF;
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
    UPDATE public.dist_orders SET status = 'returned', cancelled_at = now(), cancel_reason = COALESCE(NULLIF(btrim(COALESCE(p_data->>'reason', '')), ''), 'To''liq qaytdi'),
      updated_at = now() WHERE id = v_o.id;
    RETURN jsonb_build_object('status', 'returned');
  END IF;

  UPDATE public.dist_orders SET status = 'delivered', delivered_at = now(), total = v_total, updated_at = now() WHERE id = v_o.id;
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

-- ── Group processing entry point ────────────────────────────────────────
-- actions: status (p_data.status [+expeditor_id, reason]), assign, extra_status,
--          ship_date, warehouse, deliver (full), cash (Приход в кассу:
--          p_data.method, approve -> customer payment of the unpaid rest).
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
  v_failed jsonb := '[]'::jsonb;
  v_date date := NULLIF(p_data->>'date', '')::date;
  v_wh uuid := NULLIF(p_data->>'warehouse_id', '')::uuid;
  v_extra uuid := NULLIF(p_data->>'extra_status_id', '')::uuid;
  v_method text := COALESCE(NULLIF(p_data->>'method', ''), 'cash');
  v_rest numeric;
  v_col uuid;
BEGIN
  IF p_action = 'status' THEN
    RETURN public.dist_set_status(p_ids, p_data->>'status', p_data);
  END IF;
  IF p_action IN ('assign', 'ship', 'unship', 'cancel') THEN
    v_n := public.dist_order_action(p_ids, p_action, NULLIF(p_data->>'expeditor_id', '')::uuid, p_data->>'reason');
    RETURN jsonb_build_object('done', v_n, 'failed', v_failed);
  END IF;
  IF p_action NOT IN ('ship_date', 'warehouse', 'deliver', 'extra_status', 'cash') THEN RAISE EXCEPTION 'invalid_input'; END IF;
  IF p_action = 'ship_date' AND (v_date IS NULL OR v_date > (now() AT TIME ZONE 'Asia/Tashkent')::date + 60) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'ship_date';
  END IF;
  IF p_action = 'extra_status' AND v_extra IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.dist_extra_statuses WHERE id = v_extra AND company_id = v_company_id) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'extra_status';
  END IF;
  IF p_action = 'cash' AND (v_method NOT IN ('cash', 'card', 'transfer') OR NOT (public.dist_is_admin() OR public.has_permission('nasiya'))) THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  FOR v_o IN SELECT * FROM public.dist_orders WHERE id = ANY (COALESCE(p_ids, '{}')) AND company_id = v_company_id ORDER BY number LOOP
    PERFORM public.assert_branch_access(v_o.branch_id);
    BEGIN
      IF p_action = 'ship_date' THEN
        IF v_o.status NOT IN ('draft', 'pending', 'new', 'accepted', 'shipped') THEN CONTINUE; END IF;
        UPDATE public.dist_orders SET ship_date = v_date, updated_at = now() WHERE id = v_o.id;
      ELSIF p_action = 'extra_status' THEN
        UPDATE public.dist_orders SET extra_status_id = v_extra, updated_at = now() WHERE id = v_o.id;
      ELSIF p_action = 'warehouse' THEN
        IF v_o.status NOT IN ('draft', 'pending', 'new') THEN CONTINUE; END IF;
        IF NOT EXISTS (SELECT 1 FROM public.warehouses WHERE id = v_wh AND company_id = v_company_id AND branch_id = v_o.branch_id) THEN
          RAISE EXCEPTION 'invalid_input' USING DETAIL = 'warehouse';
        END IF;
        PERFORM public.dist_save_order(v_o.id, jsonb_build_object(
          'warehouse_id', v_wh, 'save_as', CASE WHEN v_o.status = 'draft' THEN 'draft' ELSE 'submit' END,
          'items', (SELECT jsonb_agg(jsonb_build_object(
                      'product_size_id', (SELECT ps2.id FROM public.product_sizes ps2 JOIN public.product_sizes ps1 ON ps1.id = i.product_size_id
                                          WHERE ps2.warehouse_id = v_wh AND ps2.product_id = ps1.product_id AND ps2.size = ps1.size AND ps2.color = ps1.color LIMIT 1),
                      'qty', i.qty, 'price', i.price))
                    FROM public.dist_order_items i WHERE i.order_id = v_o.id)));
      ELSIF p_action = 'deliver' THEN
        IF v_o.status NOT IN ('new', 'accepted', 'shipped') THEN CONTINUE; END IF;
        PERFORM public.dist_deliver_order(v_o.id, jsonb_build_object('date', COALESCE(v_date, (now() AT TIME ZONE 'Asia/Tashkent')::date)));
      ELSE
        -- Приход в кассу: the unpaid rest of a delivered sale becomes an approved payment.
        IF v_o.status <> 'delivered' OR v_o.order_type <> 'sale' THEN CONTINUE; END IF;
        v_rest := v_o.total - v_o.paid_amount
          - COALESCE((SELECT sum(amount) FROM public.dist_collections WHERE order_id = v_o.id AND status = 'pending'), 0);
        IF v_rest <= 0 THEN CONTINUE; END IF;
        INSERT INTO public.dist_collections (company_id, customer_id, order_id, collector_id, collector_role, amount, method, collected_on, created_by)
        VALUES (v_company_id, v_o.customer_id, v_o.id, COALESCE(v_o.expeditor_id, auth.uid()),
                CASE WHEN v_o.expeditor_id IS NULL THEN 'office' ELSE 'expeditor' END, v_rest, v_method,
                COALESCE(v_date, (now() AT TIME ZONE 'Asia/Tashkent')::date), auth.uid())
        RETURNING id INTO v_col;
        PERFORM public.dist_decide_collections(ARRAY[v_col], true);
      END IF;
      v_n := v_n + 1;
    EXCEPTION WHEN OTHERS THEN
      v_failed := v_failed || jsonb_build_object('number', v_o.number, 'error', SQLERRM);
    END;
  END LOOP;
  RETURN jsonb_build_object('done', v_n, 'failed', v_failed);
END;
$$;

-- Approved collections tied to an order raise its paid amount.
CREATE OR REPLACE FUNCTION public.dist_collections_paid_sync()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.order_id IS NOT NULL AND NEW.status = 'approved' AND (TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM 'approved') THEN
    UPDATE public.dist_orders SET paid_amount = paid_amount + NEW.amount WHERE id = NEW.order_id;
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS dist_collections_paid_sync ON public.dist_collections;
CREATE TRIGGER dist_collections_paid_sync AFTER INSERT OR UPDATE OF status ON public.dist_collections
  FOR EACH ROW EXECUTE FUNCTION public.dist_collections_paid_sync();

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
    'dist_stock(uuid)'
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM PUBLIC, anon', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.%s TO authenticated', f);
  END LOOP;
END $$;

NOTIFY pgrst, 'reload schema';
