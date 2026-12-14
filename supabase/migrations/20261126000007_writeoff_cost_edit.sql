-- Write-offs (spisaniya / brak): valued at the purchase price (olish narxi),
-- not the selling price; existing brak rows re-valued from their stored cost;
-- update_stock_out_entry edits a write-off (quantity, date, reason, kind).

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
  v_ps record;
  v_color text;
  v_size_branch uuid;
  v_kind text;
  v_date date;
BEGIN
  -- 'sale' rows are written only by sell_cart / create_manual_sale (they
  -- record the money); a direct call would remove stock without a sale.
  IF p_entry_type = 'sale' THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'entry_type';
  END IF;
  IF p_entry_type IS NULL OR p_entry_type NOT IN ('brak', 'manual') THEN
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
    BEGIN
      v_product_size_id := NULLIF(v_entry->>'product_size_id', '')::uuid;
      v_quantity := (v_entry->>'quantity')::numeric;
      v_sell_price := COALESCE((v_entry->>'sell_price')::numeric, 0);
    EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'quantity';
    END;
    BEGIN
      v_date := COALESCE(NULLIF(v_entry->>'date', '')::date, (now() AT TIME ZONE 'Asia/Tashkent')::date);
    EXCEPTION WHEN OTHERS THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'date';
    END;
    PERFORM public.retail_check_doc_date(v_date, 'document');

    IF v_product_size_id IS NULL OR v_quantity IS NULL OR v_quantity <= 0 THEN
      RAISE EXCEPTION 'Invalid stock-out entry: %', v_entry;
    END IF;

    v_kind := CASE
      WHEN p_entry_type <> 'brak' THEN NULL
      WHEN v_entry->>'writeoff_kind' = 'tester' THEN 'tester'
      ELSE 'brak'
    END;

    IF v_quantity <> round(v_quantity, 3) THEN
      RAISE EXCEPTION 'Invalid stock-out entry: %', v_entry;
    END IF;

    v_color := NULL;
    v_size_branch := NULL;
    SELECT color, branch_id INTO v_color, v_size_branch
    FROM public.product_sizes
    WHERE id = v_product_size_id AND company_id = v_company_id
    FOR UPDATE;

    -- Names and the valuation price come from the variant itself.
    SELECT ps.product_id, p.name, p.category, ps.size,
           COALESCE(ps.selling_price, p.price, 0) AS price,
           COALESCE(ps.purchase_price, 0) AS cost
      INTO v_ps
    FROM public.product_sizes ps
    JOIN public.products p ON p.id = ps.product_id
    WHERE ps.id = v_product_size_id AND ps.company_id = v_company_id;
    IF FOUND THEN
      -- Write-off loss is the cost of the goods; other stock-outs keep the selling price.
      v_sell_price := CASE WHEN p_entry_type = 'brak' THEN v_ps.cost ELSE v_ps.price END;
    END IF;

    IF FOUND THEN
      PERFORM public.assert_branch_access(v_size_branch);
    END IF;

    INSERT INTO public.stock_out_entries (
      company_id, product_id, product_name, category, size, color,
      quantity, sell_price, total_amount, customer_id, customer_name,
      payment_method, date, note, entry_type, product_size_id, writeoff_kind, purchase_price
    ) VALUES (
      v_company_id,
      COALESCE(v_ps.product_id, NULLIF(v_entry->>'product_id', '')::uuid),
      COALESCE(v_ps.name, v_entry->>'product_name'),
      COALESCE(v_ps.category, v_entry->>'category'),
      COALESCE(v_ps.size, v_entry->>'size'),
      COALESCE(v_color, ''),
      v_quantity,
      v_sell_price,
      v_sell_price * v_quantity,
      NULLIF(v_entry->>'customer_id', '')::uuid,
      v_entry->>'customer_name',
      v_entry->>'payment_method',
      v_date,
      v_entry->>'note',
      p_entry_type,
      v_product_size_id,
      v_kind,
      v_ps.cost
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


UPDATE public.stock_out_entries
SET sell_price = purchase_price,
    total_amount = round(purchase_price * quantity, 2)
WHERE entry_type = 'brak' AND purchase_price IS NOT NULL AND sell_price IS DISTINCT FROM purchase_price;

CREATE OR REPLACE FUNCTION public.update_stock_out_entry(
  p_id uuid, p_quantity numeric, p_date date, p_note text, p_writeoff_kind text DEFAULT NULL)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid;
  v_e RECORD;
  v_ps RECORD;
  v_delta numeric;
  v_cost numeric;
  v_pool_qty numeric;
  v_pool_pp numeric;
  v_kind text;
BEGIN
  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;

  SELECT * INTO v_e FROM public.stock_out_entries
  WHERE id = p_id AND company_id = v_company_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Entry not found';
  END IF;
  IF v_e.entry_type <> 'brak' THEN
    RAISE EXCEPTION 'stockout_sale_locked';
  END IF;
  IF NOT public.has_permission('brak') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  PERFORM public.assert_branch_access(v_e.branch_id);
  IF v_e.product_size_id IS NULL THEN
    RAISE EXCEPTION 'stockout_legacy_locked';
  END IF;

  IF p_quantity IS NULL OR p_quantity <= 0 OR p_quantity <> round(p_quantity, 3) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'quantity';
  END IF;
  IF p_date IS NULL THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'date';
  END IF;
  -- Both the old and the new date must be open (period lock / back-date window).
  PERFORM public.retail_check_doc_date(v_e.date::date, 'document');
  IF p_date <> v_e.date::date THEN
    PERFORM public.retail_check_doc_date(p_date, 'document');
  END IF;

  SELECT branch_id, product_id, size, color, purchase_price INTO v_ps
  FROM public.product_sizes
  WHERE id = v_e.product_size_id AND company_id = v_company_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'stockout_legacy_locked';
  END IF;
  PERFORM public.assert_branch_access(v_ps.branch_id);

  v_cost := COALESCE(v_e.purchase_price, v_ps.purchase_price, 0);
  v_delta := p_quantity - v_e.quantity;

  IF v_delta > 0 THEN
    -- More written off: take the extra from stock.
    UPDATE public.product_sizes
    SET stock = stock - v_delta, updated_at = now()
    WHERE id = v_e.product_size_id AND company_id = v_company_id AND stock >= v_delta;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Insufficient stock for product_size %', v_e.product_size_id USING ERRCODE = 'P0001';
    END IF;
  ELSIF v_delta < 0 THEN
    -- Less written off: the difference comes back at the cost it left with.
    IF v_e.purchase_price IS NOT NULL THEN
      PERFORM public.retail_cost_lock(v_company_id, v_ps.product_id, v_ps.size, v_ps.color, v_ps.branch_id);
      SELECT COALESCE(sum(GREATEST(ps.stock, 0)), 0), max(ps.purchase_price)
        INTO v_pool_qty, v_pool_pp
      FROM public.product_sizes ps
      WHERE ps.company_id = v_company_id AND ps.product_id = v_ps.product_id
        AND ps.size = v_ps.size AND ps.color = v_ps.color AND ps.branch_id = v_ps.branch_id;
      UPDATE public.product_sizes ps
      SET purchase_price = CASE
            WHEN v_pool_qty > 0 AND v_pool_pp IS NOT NULL
              THEN round((v_pool_qty * v_pool_pp + (-v_delta) * v_e.purchase_price) / (v_pool_qty + (-v_delta)), 2)
            ELSE v_e.purchase_price END,
          updated_at = now()
      WHERE ps.company_id = v_company_id AND ps.product_id = v_ps.product_id
        AND ps.size = v_ps.size AND ps.color = v_ps.color AND ps.branch_id = v_ps.branch_id;
    END IF;
    UPDATE public.product_sizes
    SET stock = stock + (-v_delta), updated_at = now()
    WHERE id = v_e.product_size_id AND company_id = v_company_id;
  END IF;

  v_kind := CASE
    WHEN p_writeoff_kind = 'tester' THEN 'tester'
    WHEN p_writeoff_kind = 'brak' THEN 'brak'
    ELSE v_e.writeoff_kind
  END;

  UPDATE public.stock_out_entries
  SET quantity = p_quantity,
      date = p_date,
      note = NULLIF(btrim(COALESCE(p_note, '')), ''),
      writeoff_kind = v_kind,
      purchase_price = COALESCE(purchase_price, v_cost),
      sell_price = v_cost,
      total_amount = round(v_cost * p_quantity, 2)
  WHERE id = p_id AND company_id = v_company_id;
END;
$$;
REVOKE ALL ON FUNCTION public.update_stock_out_entry(uuid, numeric, date, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_stock_out_entry(uuid, numeric, date, text, text) TO authenticated;
