-- Full edit:
--   * update_stock_out_entry gains p_price: a write-off's unit cost (and total) can be changed.
--   * update_stock_in_entry: a kirim line's quantity, purchase / selling price,
--     supplier, date and note. Done as an exact reversal (delete_stock_in_entry)
--     plus a fresh stock_in of the edited line, in one transaction, so stock,
--     the cost pool, supplier debt and barcodes follow the same rules as a new kirim.

DROP FUNCTION IF EXISTS public.update_stock_out_entry(uuid, numeric, date, text, text);

CREATE OR REPLACE FUNCTION public.update_stock_out_entry(
  p_id uuid, p_quantity numeric, p_date date, p_note text,
  p_writeoff_kind text DEFAULT NULL, p_price numeric DEFAULT NULL)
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
  v_price numeric;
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
  IF p_price IS NOT NULL AND (p_price = 'NaN'::numeric OR p_price < 0 OR p_price > 99999999999) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'price';
  END IF;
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
  v_price := round(COALESCE(p_price, v_e.sell_price, v_cost), 2);
  v_delta := p_quantity - v_e.quantity;

  IF v_delta > 0 THEN
    UPDATE public.product_sizes
    SET stock = stock - v_delta, updated_at = now()
    WHERE id = v_e.product_size_id AND company_id = v_company_id AND stock >= v_delta;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Insufficient stock for product_size %', v_e.product_size_id USING ERRCODE = 'P0001';
    END IF;
  ELSIF v_delta < 0 THEN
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

  -- The edited price is the write-off's valuation (loss in reports).
  UPDATE public.stock_out_entries
  SET quantity = p_quantity,
      date = p_date,
      note = NULLIF(btrim(COALESCE(p_note, '')), ''),
      writeoff_kind = v_kind,
      purchase_price = CASE WHEN p_price IS NOT NULL THEN v_price ELSE COALESCE(purchase_price, v_cost) END,
      sell_price = v_price,
      total_amount = round(v_price * p_quantity, 2)
  WHERE id = p_id AND company_id = v_company_id;
END;
$$;
REVOKE ALL ON FUNCTION public.update_stock_out_entry(uuid, numeric, date, text, text, numeric) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_stock_out_entry(uuid, numeric, date, text, text, numeric) TO authenticated;

CREATE OR REPLACE FUNCTION public.update_stock_in_entry(
  p_id uuid, p_quantity numeric, p_purchase_price numeric, p_selling_price numeric,
  p_supplier_id uuid, p_date date, p_note text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid;
  v_e public.stock_in_entries%ROWTYPE;
  v_warehouse_id uuid;
BEGIN
  IF NOT public.has_permission('kirim') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;

  SELECT * INTO v_e FROM public.stock_in_entries
  WHERE id = p_id AND company_id = v_company_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Entry not found';
  END IF;
  IF v_e.entry_type = 'return' THEN
    RAISE EXCEPTION 'kirim_return_locked';
  END IF;
  IF v_e.product_size_id IS NULL THEN
    RAISE EXCEPTION 'kirim_legacy_locked';
  END IF;
  -- The old date must still be open (period lock); stock_in checks the new one.
  PERFORM public.retail_check_doc_date(v_e.date::date, CASE WHEN v_e.entry_type = 'opening' THEN 'opening' ELSE 'document' END);

  SELECT warehouse_id INTO v_warehouse_id
  FROM public.product_sizes
  WHERE id = v_e.product_size_id AND company_id = v_company_id;
  IF v_warehouse_id IS NULL THEN
    RAISE EXCEPTION 'kirim_legacy_locked';
  END IF;

  -- Exact reversal (raises kirim_stock_used when the goods already left).
  PERFORM public.delete_stock_in_entry(p_id);

  PERFORM public.stock_in(jsonb_build_array(jsonb_build_object(
    'product_id', v_e.product_id,
    'product_name', v_e.product_name,
    'category', v_e.category,
    'size', v_e.size,
    'color', v_e.color,
    'quantity', p_quantity,
    'purchase_price', p_purchase_price,
    'selling_price', p_selling_price,
    'warehouse_id', v_warehouse_id,
    'supplier_id', p_supplier_id,
    'supplier', CASE WHEN p_supplier_id IS NULL THEN '' ELSE v_e.supplier END,
    'entry_type', COALESCE(v_e.entry_type, 'purchase'),
    'date', p_date,
    'note', NULLIF(btrim(COALESCE(p_note, '')), '')
  )));
END;
$$;
REVOKE ALL ON FUNCTION public.update_stock_in_entry(uuid, numeric, numeric, numeric, uuid, date, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_stock_in_entry(uuid, numeric, numeric, numeric, uuid, date, text) TO authenticated;
