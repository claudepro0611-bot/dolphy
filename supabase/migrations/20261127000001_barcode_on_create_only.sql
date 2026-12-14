-- Barcodes: no longer generated at kirim (stock_in); a product gets its
-- barcode when it is created (create_product: typed one, else the next free
-- EAN-13). stock_in still copies a variant's existing code to the same
-- variant in another warehouse.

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

    -- Quantity > 0 with at most 3 decimals (rejected, never rounded);
    -- prices >= 0; NaN rejected.
    IF v_quantity IS NULL OR v_quantity = 'NaN'::numeric OR v_quantity <= 0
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
      ELSE v_purchase_price END;

    -- No / zero selling price on the receipt keeps the branch shelf price.
    IF v_selling_price IS NULL OR v_selling_price = 0 THEN
      SELECT max(ps.selling_price) FILTER (WHERE ps.selling_price > 0) INTO v_shelf
      FROM public.product_sizes ps
      WHERE ps.company_id = v_company_id AND ps.product_id = v_product_id
        AND ps.size = v_entry->>'size' AND ps.color = v_color
        AND ps.branch_id = v_warehouse_branch;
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
$function$;

CREATE OR REPLACE FUNCTION public.create_product(p_data jsonb)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_warehouse_id uuid;
  v_id uuid;
  v_aliases text[];
  v_unit text;
BEGIN
  IF NOT public.has_permission('mahsulotlar') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  PERFORM public.catalog_require_admin();

  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;

  IF p_data IS NULL OR NULLIF(trim(p_data->>'name'), '') IS NULL THEN
    RAISE EXCEPTION 'Product name is required';
  END IF;

  v_warehouse_id := NULLIF(p_data->>'warehouse_id', '')::uuid;
  IF v_warehouse_id IS NULL THEN
    RAISE EXCEPTION 'Warehouse is required';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.warehouses WHERE id = v_warehouse_id AND company_id = v_company_id
  ) THEN
    RAISE EXCEPTION 'Invalid warehouse';
  END IF;

  -- aliases: absent / null / [] -> '{}'
  v_aliases := CASE WHEN p_data ? 'aliases'
    THEN public.product_aliases_normalize(p_data->'aliases')
    ELSE '{}'::text[]
  END;

  -- unit: absent / blank -> 'dona'
  v_unit := COALESCE(public.product_unit_normalize(p_data->>'unit'), 'dona');

  INSERT INTO public.products (
    company_id, name, sku, category, price, min_stock, colors, description, status, warehouse_id,
    barcode, image_url, aliases, unit
  ) VALUES (
    v_company_id,
    trim(p_data->>'name'),
    NULLIF(p_data->>'sku', ''),
    p_data->>'category',
    COALESCE((p_data->>'price')::numeric, 0),
    COALESCE((p_data->>'min_stock')::integer, 5),
    CASE WHEN p_data ? 'colors'
      THEN ARRAY(SELECT jsonb_array_elements_text(p_data->'colors'))
      ELSE '{}'::text[]
    END,
    p_data->>'description',
    COALESCE(p_data->>'status', 'active'),
    v_warehouse_id,
    -- Barcode given when the product is created: typed one, else the next free EAN-13.
    COALESCE(NULLIF(btrim(p_data->>'barcode'), ''), public.retail_next_barcode(v_company_id)),
    NULLIF(p_data->>'image_url', ''),
    v_aliases,
    v_unit
  )
  RETURNING id INTO v_id;

  RETURN v_id;
END;
$function$;
