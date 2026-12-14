-- Kirim edit when part of the goods already left (sold / moved / written off).
-- update_stock_in_entry (20261126000008) reversed the receipt with
-- delete_stock_in_entry and re-entered it, so any sale after the receipt made
-- even a price / date fix fail with kirim_stock_used. Now:
--   * stock still >= receipt qty  -> exact path as before (reverse + stock_in);
--   * otherwise                   -> edit in place: only the quantity
--     DIFFERENCE moves the stock (refused only if the variant would go
--     below 0), the branch cost pool is revalued by the value difference
--     (new qty x new price - old qty x old price); costs already snapshotted
--     on sales (stock_out_entries.purchase_price) are untouched.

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
  v_branch_id uuid;
  v_stock numeric;
  v_delta numeric;
  v_old_price numeric;
  v_pool_qty numeric;
  v_pool_pp numeric;
  v_new_qty numeric;
  v_new_value numeric;
  v_new_pp numeric;
  v_sell numeric;
  v_supplier_id uuid;
  v_supplier_name text;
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
  -- The old date must still be open (period lock); the new one is checked below / by stock_in.
  PERFORM public.retail_check_doc_date(v_e.date::date, CASE WHEN v_e.entry_type = 'opening' THEN 'opening' ELSE 'document' END);

  SELECT warehouse_id, branch_id, stock INTO v_warehouse_id, v_branch_id, v_stock
  FROM public.product_sizes
  WHERE id = v_e.product_size_id AND company_id = v_company_id
  FOR UPDATE;
  IF v_warehouse_id IS NULL THEN
    RAISE EXCEPTION 'kirim_legacy_locked';
  END IF;
  PERFORM public.assert_branch_access(v_branch_id);

  IF v_stock >= v_e.quantity THEN
    -- Nothing of this receipt has left: exact reversal + re-entry.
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
    RETURN;
  END IF;

  -- ── In-place edit (part of the goods already left) ──
  IF p_quantity IS NULL OR p_quantity = 'NaN'::numeric OR p_quantity < 0 OR p_quantity > 99999999
     OR p_purchase_price IS NULL OR p_purchase_price = 'NaN'::numeric OR p_purchase_price < 0 OR p_purchase_price > 99999999999
     OR (p_selling_price IS NOT NULL AND (p_selling_price = 'NaN'::numeric OR p_selling_price < 0 OR p_selling_price > 99999999999))
     OR p_date IS NULL THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;
  PERFORM public.retail_check_doc_date(p_date, CASE WHEN v_e.entry_type = 'opening' THEN 'opening' ELSE 'document' END);

  v_delta := round(p_quantity, 3) - v_e.quantity;
  IF v_stock + v_delta < 0 THEN
    -- Can lower the quantity at most by what is still in stock.
    RAISE EXCEPTION 'kirim_stock_used' USING DETAIL = 'min:' || (v_e.quantity - v_stock)::text;
  END IF;

  IF v_e.entry_type = 'opening' THEN
    v_supplier_id := NULL;
    v_supplier_name := '';
  ELSIF p_supplier_id IS NULL THEN
    v_supplier_id := NULL;
    v_supplier_name := '';
  ELSE
    SELECT id, name INTO v_supplier_id, v_supplier_name
    FROM public.suppliers WHERE id = p_supplier_id AND company_id = v_company_id;
    IF v_supplier_id IS NULL THEN
      RAISE EXCEPTION 'Invalid supplier';
    END IF;
  END IF;

  -- Revalue the branch cost pool by the receipt's value difference.
  PERFORM public.retail_cost_lock(v_company_id, v_e.product_id, v_e.size, v_e.color, v_branch_id);
  SELECT COALESCE(sum(GREATEST(ps.stock, 0)), 0), max(ps.purchase_price)
    INTO v_pool_qty, v_pool_pp
  FROM public.product_sizes ps
  WHERE ps.company_id = v_company_id AND ps.product_id = v_e.product_id
    AND ps.size = v_e.size AND ps.color = v_e.color AND ps.branch_id = v_branch_id;
  v_old_price := COALESCE(v_e.unit_price, v_e.purchase_price, 0);
  v_new_qty := v_pool_qty + v_delta;
  v_new_value := v_pool_qty * COALESCE(v_pool_pp, 0) + round(p_quantity, 3) * round(p_purchase_price, 2) - v_e.quantity * v_old_price;
  v_new_pp := CASE
    WHEN v_new_qty > 0 AND v_new_value > 0 THEN round(v_new_value / v_new_qty, 2)
    WHEN v_pool_pp IS NOT NULL THEN v_pool_pp
    ELSE round(p_purchase_price, 2) END;

  -- No / zero selling price keeps the shelf price.
  v_sell := CASE WHEN p_selling_price IS NULL OR p_selling_price = 0 THEN NULL ELSE round(p_selling_price, 2) END;

  UPDATE public.product_sizes
  SET stock = stock + v_delta, updated_at = now()
  WHERE id = v_e.product_size_id AND company_id = v_company_id;

  UPDATE public.product_sizes
  SET purchase_price = v_new_pp,
      selling_price = COALESCE(v_sell, selling_price),
      updated_at = now()
  WHERE company_id = v_company_id AND product_id = v_e.product_id
    AND size = v_e.size AND color = v_e.color AND branch_id = v_branch_id;

  UPDATE public.stock_in_entries
  SET quantity = round(p_quantity, 3),
      unit_price = round(p_purchase_price, 2),
      purchase_price = round(p_purchase_price, 2),
      selling_price = COALESCE(v_sell, selling_price),
      total_amount = round(p_purchase_price, 2) * round(p_quantity, 3),
      supplier_id = v_supplier_id,
      supplier = v_supplier_name,
      date = p_date,
      note = NULLIF(btrim(COALESCE(p_note, '')), '')
  WHERE id = p_id AND company_id = v_company_id;
END;
$$;
REVOKE ALL ON FUNCTION public.update_stock_in_entry(uuid, numeric, numeric, numeric, uuid, date, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_stock_in_entry(uuid, numeric, numeric, numeric, uuid, date, text) TO authenticated;

NOTIFY pgrst, 'reload schema';
