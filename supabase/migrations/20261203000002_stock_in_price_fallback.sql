-- stock_in: a blank / zero selling price on a NEW variant falls back to the
-- product's catalog price (was 0: bulk kirim with "O'zgarmasin" left the
-- variant at 0, the kirim list showed "Sotuv narxi 0" and a negative profit,
-- the exchange dialog priced it at 0). Body = live definition, one change.
-- Backfill: variants / receipt lines at 0 get the product price - only where
-- the product has one (POS already charged that price for 0).

CREATE OR REPLACE FUNCTION public.stock_in(p_entries jsonb)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_entry jsonb;
  v_entry_type text;
  v_quantity numeric;
  v_purchase_price numeric;
  v_old_qty numeric;
  v_old_pp numeric;
  v_new_pp numeric;
  v_selling_price numeric;
  v_color text;
  v_product_id uuid;
  v_warehouse_id uuid;
  v_warehouse_branch uuid;
  v_product_size_id uuid;
  v_current_barcode text;
  v_sibling_barcode text;
  v_generated_barcode text;
  v_supplier_id uuid;
  v_supplier_name text;
  v_date date;
  v_shelf numeric;
BEGIN
  IF NOT public.has_permission('kirim') THEN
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
    v_entry_type := COALESCE(NULLIF(v_entry->>'entry_type', ''), 'purchase');
    IF v_entry_type NOT IN ('purchase', 'opening') THEN
      RAISE EXCEPTION 'Invalid entry_type';
    END IF;

    BEGIN
      v_quantity := (v_entry->>'quantity')::numeric;
    EXCEPTION WHEN OTHERS THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'quantity';
    END;
    BEGIN
      v_purchase_price := COALESCE(NULLIF(v_entry->>'purchase_price', '')::numeric, 0);
    EXCEPTION WHEN OTHERS THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'purchase_price';
    END;
    BEGIN
      v_selling_price := NULLIF(v_entry->>'selling_price', '')::numeric;
    EXCEPTION WHEN OTHERS THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'selling_price';
    END;
    BEGIN
      v_date := COALESCE(NULLIF(v_entry->>'date', '')::date, (now() AT TIME ZONE 'Asia/Tashkent')::date);
    EXCEPTION WHEN OTHERS THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'date';
    END;

    -- Quantity >= 0 with at most 3 decimals (rejected, never rounded); 0 =
    -- the variant is registered (size/colour/price/barcode) with no stock.
    -- Prices >= 0; NaN rejected.
    IF v_quantity IS NULL OR v_quantity = 'NaN'::numeric OR v_quantity < 0
       OR v_quantity <> round(v_quantity, 3) OR v_quantity > 1000000000 THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'quantity';
    END IF;
    IF v_purchase_price = 'NaN'::numeric OR v_purchase_price < 0 OR v_purchase_price > 99999999999 THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'purchase_price';
    END IF;
    IF v_selling_price = 'NaN'::numeric OR v_selling_price < 0 OR v_selling_price > 99999999999 THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'selling_price';
    END IF;
    v_purchase_price := round(v_purchase_price, 2);
    v_selling_price := round(v_selling_price, 2);
    v_color := COALESCE(v_entry->>'color', '');
    v_product_id := (v_entry->>'product_id')::uuid;
    v_warehouse_id := NULLIF(v_entry->>'warehouse_id', '')::uuid;

    IF v_entry_type = 'opening' THEN
      -- Opening stock is not a purchase: never attributed to a supplier.
      v_supplier_id := NULL;
      v_supplier_name := '';
    ELSE
      v_supplier_id := NULLIF(v_entry->>'supplier_id', '')::uuid;
      v_supplier_name := v_entry->>'supplier';
    END IF;

    PERFORM public.retail_check_doc_date(v_date, CASE WHEN v_entry_type = 'opening' THEN 'opening' ELSE 'document' END);

    v_warehouse_branch := NULL;
    IF v_warehouse_id IS NOT NULL THEN
      SELECT w.branch_id INTO v_warehouse_branch
      FROM public.warehouses w
      WHERE w.id = v_warehouse_id AND w.company_id = v_company_id
      FOR KEY SHARE;
    END IF;
    IF v_warehouse_branch IS NULL THEN
      RAISE EXCEPTION 'Invalid warehouse';
    END IF;

    PERFORM public.assert_branch_access(v_warehouse_branch);

    IF v_product_id IS NULL OR NOT EXISTS (
      SELECT 1 FROM public.products WHERE id = v_product_id AND company_id = v_company_id
    ) THEN
      RAISE EXCEPTION 'Invalid product';
    END IF;

    IF v_supplier_id IS NOT NULL THEN
      SELECT name INTO v_supplier_name
      FROM public.suppliers WHERE id = v_supplier_id AND company_id = v_company_id;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'Invalid supplier';
      END IF;
    END IF;

    PERFORM public.retail_cost_lock(v_company_id, v_product_id, v_entry->>'size', v_color, v_warehouse_branch);

    -- Weighted average cost (as MyStore): the variant's stock in this branch
    -- (one shared price per branch) is revalued with the new quantity.
    SELECT COALESCE(sum(GREATEST(ps.stock, 0)), 0), max(ps.purchase_price)
      INTO v_old_qty, v_old_pp
    FROM public.product_sizes ps
    WHERE ps.company_id = v_company_id AND ps.product_id = v_product_id
      AND ps.size = v_entry->>'size' AND ps.color = v_color
      AND ps.branch_id = v_warehouse_branch;
    v_new_pp := CASE
      WHEN v_old_qty > 0 AND v_old_pp IS NOT NULL
        THEN round((v_old_qty * v_old_pp + v_quantity * v_purchase_price) / (v_old_qty + v_quantity), 2)
      -- A zero-quantity line without a purchase price keeps the known cost.
      WHEN v_quantity = 0 AND v_purchase_price = 0 AND v_old_pp IS NOT NULL
        THEN v_old_pp
      ELSE v_purchase_price END;

    -- No / zero selling price on the receipt keeps the branch shelf price.
    IF v_selling_price IS NULL OR v_selling_price = 0 THEN
      SELECT max(ps.selling_price) FILTER (WHERE ps.selling_price > 0) INTO v_shelf
      FROM public.product_sizes ps
      WHERE ps.company_id = v_company_id AND ps.product_id = v_product_id
        AND ps.size = v_entry->>'size' AND ps.color = v_color
        AND ps.branch_id = v_warehouse_branch;
      -- A new variant has no shelf price yet: the product's catalog price
      -- (what POS charges for a 0 selling price anyway), so the receipt list
      -- never shows 0 / a negative profit for a blank "Sotuv narxi".
      IF v_shelf IS NULL THEN
        SELECT NULLIF(p.price, 0) INTO v_shelf FROM public.products p
        WHERE p.id = v_product_id AND p.company_id = v_company_id;
      END IF;
      v_selling_price := COALESCE(v_shelf, 0);
    END IF;

    INSERT INTO public.product_sizes (
      company_id, product_id, size, color, stock, warehouse_id,
      purchase_price, selling_price, updated_at
    ) VALUES (
      v_company_id, v_product_id, v_entry->>'size', v_color, v_quantity, v_warehouse_id,
      v_new_pp, v_selling_price, now()
    )
    ON CONFLICT (company_id, product_id, size, color, warehouse_id) DO UPDATE
      SET stock = public.product_sizes.stock + excluded.stock,
          purchase_price = excluded.purchase_price,
          selling_price = excluded.selling_price,
          updated_at = now()
    RETURNING id, barcode INTO v_product_size_id, v_current_barcode;

    -- One price per variant across the warehouses OF THIS BRANCH.
    UPDATE public.product_sizes
    SET purchase_price = v_new_pp, selling_price = v_selling_price, updated_at = now()
    WHERE company_id = v_company_id AND product_id = v_product_id
      AND size = v_entry->>'size' AND color = v_color AND id <> v_product_size_id
      AND branch_id = v_warehouse_branch;

    IF v_current_barcode IS NULL OR v_current_barcode = '' THEN
      SELECT barcode INTO v_sibling_barcode
      FROM public.product_sizes
      WHERE company_id = v_company_id AND product_id = v_product_id
        AND size = v_entry->>'size' AND color = v_color AND id <> v_product_size_id
        AND barcode IS NOT NULL AND barcode <> ''
      LIMIT 1;

      -- No new code is generated at stock-in any more (the product gets its
      -- barcode when it is created); only the same variant's code from another
      -- warehouse is copied, so one variant keeps one code everywhere.
      IF v_sibling_barcode IS NOT NULL THEN
        UPDATE public.product_sizes
        SET barcode = v_sibling_barcode
        WHERE id = v_product_size_id AND (barcode IS NULL OR barcode = '');
      ELSIF COALESCE(v_entry->>'size', '') NOT IN ('', '-') THEN
        -- Sized goods (clothing, shoes) are scanned per size and colour, so a
        -- new variant gets its own code; size-less goods keep the product code.
        UPDATE public.product_sizes
        SET barcode = public.retail_next_barcode(v_company_id)
        WHERE id = v_product_size_id AND (barcode IS NULL OR barcode = '');
      END IF;
    END IF;

    INSERT INTO public.stock_in_entries (
      company_id, branch_id, product_id, product_name, category, size, color,
      quantity, unit_price, purchase_price, selling_price, total_amount,
      supplier, supplier_id, date, note, product_size_id, entry_type
    ) VALUES (
      v_company_id,
      v_warehouse_branch,
      v_product_id,
      v_entry->>'product_name',
      v_entry->>'category',
      v_entry->>'size',
      v_color,
      v_quantity,
      v_purchase_price,
      v_purchase_price,
      v_selling_price,
      v_purchase_price * v_quantity,
      v_supplier_name,
      v_supplier_id,
      v_date,
      v_entry->>'note',
      v_product_size_id,
      v_entry_type
    );
  END LOOP;
END;
$function$

;

UPDATE public.product_sizes ps SET selling_price = p.price
FROM public.products p
WHERE p.id = ps.product_id AND ps.selling_price = 0 AND p.price > 0
  AND p.company_id = (SELECT id FROM public.companies WHERE name = 'Kafel.uz');

UPDATE public.stock_in_entries e SET selling_price = p.price
FROM public.products p
WHERE p.id = e.product_id AND e.selling_price = 0 AND p.price > 0
  AND p.company_id = (SELECT id FROM public.companies WHERE name = 'Kafel.uz');
