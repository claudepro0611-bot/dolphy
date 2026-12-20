-- The approver may rebuild a waiting sale before accepting it (p_edit):
-- {items: [{product_size_id, quantity, price, is_gift, discount_pct, supplier_id, supplier_price}],
--  customer_id, discount, payment: {type: cash|card|debt|mixed, cash, card, debt}}
-- Old clients keep sending only p_prices.
DROP FUNCTION public.approve_sale_request(uuid, jsonb);

-- p_prices: [{"i": line number, "price": new unit price}] for the lines the approver changed.
CREATE FUNCTION public.approve_sale_request(p_id uuid, p_prices jsonb DEFAULT '[]'::jsonb, p_edit jsonb DEFAULT NULL) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_me record;
  r public.sale_requests%ROWTYPE;
  v_data jsonb;
  v_pay jsonb;
  v_change jsonb;
  v_key text;
  v_diff numeric := 0;
  v_new_total numeric;
  v_i integer;
  v_price numeric;
  v_tx uuid;
  v_items jsonb;
  v_customer uuid;
  v_name text;
  v_type text;
  v_discount numeric;
BEGIN
  SELECT role, full_name INTO v_me FROM public.users WHERE id = auth.uid();
  IF v_me.role IS NULL OR v_me.role NOT IN ('owner', 'admin') THEN RAISE EXCEPTION 'forbidden'; END IF;

  SELECT * INTO r FROM public.sale_requests
   WHERE id = p_id AND company_id = public.get_company_id() FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'not_found'; END IF;
  IF r.status <> 'pending' THEN RAISE EXCEPTION 'already_decided'; END IF;

  IF p_edit IS NOT NULL THEN
    -- The approver rebuilt the sale: lines, customer, discount and payment.
    IF COALESCE(jsonb_array_length(p_edit->'items'), 0) = 0 OR EXISTS (
      SELECT 1 FROM jsonb_array_elements(p_edit->'items') x
       WHERE COALESCE((x->>'quantity')::numeric, 0) <= 0
          OR (NOT COALESCE((x->>'is_gift')::boolean, false) AND COALESCE((x->>'price')::numeric, 0) <= 0)) THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'items';
    END IF;
    v_customer := NULLIF(p_edit->>'customer_id', '')::uuid;
    IF v_customer IS NOT NULL THEN
      SELECT full_name INTO v_name FROM public.customers WHERE id = v_customer AND company_id = r.company_id;
      IF NOT FOUND THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'customer'; END IF;
    END IF;
    v_type := p_edit->'payment'->>'type';
    IF v_type IS NULL OR v_type NOT IN ('cash', 'card', 'debt', 'mixed') THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'payment';
    END IF;
    IF v_customer IS NULL AND (v_type = 'debt' OR (v_type = 'mixed' AND COALESCE((p_edit->'payment'->>'debt')::numeric, 0) > 0)) THEN
      RAISE EXCEPTION 'customer_required';
    END IF;
    v_discount := greatest(0, COALESCE((p_edit->>'discount')::numeric, 0));

    IF r.kind = 'pos' THEN
      SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
               'product_size_id', x->>'product_size_id', 'quantity', (x->>'quantity')::numeric,
               'is_gift', COALESCE((x->>'is_gift')::boolean, false),
               'unit_price', CASE WHEN COALESCE((x->>'is_gift')::boolean, false) THEN NULL ELSE round((x->>'price')::numeric, 2) END,
               'supplier_id', NULLIF(x->>'supplier_id', ''), 'supplier_price', (x->>'supplier_price')::numeric)) ORDER BY ord)
        INTO v_items FROM jsonb_array_elements(p_edit->'items') WITH ORDINALITY AS t(x, ord);
      v_pay := ((r.data->'payment') - 'shift_id' - 'client_ref' - 'parts' - 'payment_method')
               || jsonb_build_object('manual_discount', v_discount, 'customer_name', COALESCE(v_name, 'Mehmon'));
      IF v_type = 'cash' THEN
        v_pay := v_pay || '{"payment_method": "Naqd"}'::jsonb;
      ELSIF v_type = 'card' THEN
        -- Keep Click / Payme if that is how the seller took it.
        v_pay := v_pay || jsonb_build_object('payment_method',
          CASE WHEN r.data->'payment'->>'payment_method' IN ('Click', 'Payme') THEN r.data->'payment'->>'payment_method' ELSE 'Karta' END);
      ELSIF v_type = 'mixed' THEN
        v_pay := v_pay || jsonb_build_object('parts', jsonb_strip_nulls(jsonb_build_object(
          'cash', NULLIF((p_edit->'payment'->>'cash')::numeric, 0),
          'card', NULLIF((p_edit->'payment'->>'card')::numeric, 0),
          'debt', NULLIF((p_edit->'payment'->>'debt')::numeric, 0))));
      ELSE
        -- All on credit: ask the server for the total first (rolled back).
        BEGIN
          PERFORM set_config('dolphy.approving', 'on', true);
          v_tx := public.sell_cart(v_items, v_customer, v_pay || '{"payment_method": "Naqd"}'::jsonb);
          SELECT total_amount INTO v_new_total FROM public.transactions WHERE id = v_tx;
          RAISE EXCEPTION USING ERRCODE = 'DR001';
        EXCEPTION WHEN SQLSTATE 'DR001' THEN
          NULL;
        END;
        v_pay := v_pay || jsonb_build_object('parts', jsonb_build_object('debt', v_new_total));
      END IF;
      v_data := jsonb_build_object('items', v_items, 'customer_id', v_customer, 'payment', v_pay);
    ELSE
      SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
               'product_size_id', x->>'product_size_id', 'quantity', (x->>'quantity')::numeric,
               'price', round((x->>'price')::numeric, 2), 'discount_pct', COALESCE((x->>'discount_pct')::numeric, 0),
               'supplier_id', NULLIF(x->>'supplier_id', ''), 'supplier_price', (x->>'supplier_price')::numeric)) ORDER BY ord),
             sum(round((x->>'quantity')::numeric * round((x->>'price')::numeric, 2)
                       * (1 - COALESCE((x->>'discount_pct')::numeric, 0) / 100), 2))
        INTO v_items, v_new_total FROM jsonb_array_elements(p_edit->'items') WITH ORDINALITY AS t(x, ord);
      v_new_total := v_new_total - v_discount;
      v_pay := jsonb_build_object('transfer', 0,
        'cash', CASE v_type WHEN 'cash' THEN v_new_total WHEN 'mixed' THEN COALESCE((p_edit->'payment'->>'cash')::numeric, 0) ELSE 0 END,
        'card', CASE v_type WHEN 'card' THEN v_new_total WHEN 'mixed' THEN COALESCE((p_edit->'payment'->>'card')::numeric, 0) ELSE 0 END,
        'debt', CASE v_type WHEN 'debt' THEN v_new_total WHEN 'mixed' THEN COALESCE((p_edit->'payment'->>'debt')::numeric, 0) ELSE 0 END);
      v_data := r.data || jsonb_build_object('items', v_items, 'customer_id', v_customer,
        'customer_name', CASE WHEN v_customer IS NULL THEN 'Mehmon' END, 'discount_amount', v_discount, 'payment', v_pay);
    END IF;
  ELSE
    v_data := r.data;
    FOR v_change IN SELECT * FROM jsonb_array_elements(COALESCE(p_prices, '[]'::jsonb))
    LOOP
      v_i := (v_change->>'i')::integer;
      v_price := round((v_change->>'price')::numeric, 2);
      IF v_i IS NULL OR v_data->'items'->v_i IS NULL OR v_price IS NULL OR v_price <= 0 THEN
        RAISE EXCEPTION 'invalid_input' USING DETAIL = 'unit_price';
      END IF;
      v_data := jsonb_set(v_data, ARRAY['items', v_i::text, CASE WHEN r.kind = 'pos' THEN 'unit_price' ELSE 'price' END],
                          to_jsonb(v_price));
      v_diff := v_diff + (v_data->'items'->v_i->>'quantity')::numeric
                         * (v_price - (r.lines->v_i->>'price')::numeric)
                         * (1 - COALESCE((v_data->'items'->v_i->>'discount_pct')::numeric, 0) / 100);
    END LOOP;

    v_pay := v_data->'payment';
    IF r.kind = 'pos' THEN
      -- The seller's shift may be closed by now; the sale is linked back to it below.
      v_pay := v_pay - 'shift_id' - 'client_ref';
      -- A split / credit payment must still add up after a price change: ask the
      -- server for the new total (rolled back), then move the difference.
      IF jsonb_typeof(v_pay->'parts') = 'object' AND jsonb_array_length(COALESCE(p_prices, '[]'::jsonb)) > 0 THEN
        BEGIN
          PERFORM set_config('dolphy.approving', 'on', true);
          v_tx := public.sell_cart(v_data->'items', NULLIF(v_data->>'customer_id', '')::uuid,
                                   (v_pay - 'parts') || '{"payment_method": "Naqd"}'::jsonb);
          SELECT total_amount INTO v_new_total FROM public.transactions WHERE id = v_tx;
          RAISE EXCEPTION USING ERRCODE = 'DR001';
        EXCEPTION WHEN SQLSTATE 'DR001' THEN
          NULL;
        END;
        SELECT CASE WHEN COALESCE((v_pay->'parts'->>'debt')::numeric, 0) > 0 THEN 'debt'
                    ELSE (SELECT e.key FROM jsonb_each_text(v_pay->'parts') e ORDER BY e.value::numeric DESC LIMIT 1) END
          INTO v_key;
        v_diff := v_new_total - (SELECT sum(e.value::numeric) FROM jsonb_each_text(v_pay->'parts') e);
        v_pay := jsonb_set(v_pay, ARRAY['parts', v_key],
                           to_jsonb(greatest(0, round((v_pay->'parts'->>v_key)::numeric + v_diff, 2))));
      END IF;
    ELSIF v_diff <> 0 THEN
      SELECT CASE WHEN COALESCE((v_pay->>'debt')::numeric, 0) > 0 THEN 'debt'
                  ELSE (SELECT e.key FROM jsonb_each_text(v_pay) e WHERE e.value ~ '^[0-9.]+$'
                        ORDER BY e.value::numeric DESC LIMIT 1) END
        INTO v_key;
      v_pay := jsonb_set(v_pay, ARRAY[v_key], to_jsonb(greatest(0, round((v_pay->>v_key)::numeric + v_diff, 2))));
    END IF;
    v_data := jsonb_set(v_data, '{payment}', v_pay);
  END IF;

  PERFORM set_config('dolphy.approving', 'on', true);
  PERFORM set_config('dolphy.seller_id', COALESCE(r.seller_id::text, ''), true);
  IF r.kind = 'pos' THEN
    v_tx := public.sell_cart(v_data->'items', NULLIF(v_data->>'customer_id', '')::uuid, v_pay);
  ELSE
    v_tx := (public.create_manual_sale(v_data)->>'transaction_id')::uuid;
  END IF;
  PERFORM set_config('dolphy.approving', '', true);

  -- The sale belongs to whoever made it, not to the approver.
  UPDATE public.transactions
     SET cashier_id = r.requested_by, cashier_name = r.requested_name, shift_id = COALESCE(r.shift_id, shift_id)
   WHERE id = v_tx;

  UPDATE public.sale_requests
     SET status = 'approved', decided_by = auth.uid(), decided_name = v_me.full_name, decided_at = now(),
         transaction_id = v_tx, total = (SELECT total_amount FROM public.transactions WHERE id = v_tx)
   WHERE id = r.id;
  RETURN v_tx;
END;
$$;
REVOKE ALL ON FUNCTION public.approve_sale_request(uuid, jsonb, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.approve_sale_request(uuid, jsonb, jsonb) TO authenticated;
