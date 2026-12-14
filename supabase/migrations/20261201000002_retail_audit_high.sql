-- Retail audit 01.12.2026, high-severity fixes:
--  * stock_in: a new sized variant (clothing / shoes) gets its own EAN-13 at kirim;
--    size-less goods keep the product barcode (decision of 20261127000001).
--  * sell_cart: idempotent by p_payment.client_ref (lost response + retry no longer
--    makes a second sale), a paid line with a 0 price is refused (price_required),
--    staff cheque discount limited by settings.retail.maxDiscountPct (unset = no limit).
--  * update_stock_in_entry: editing a receipt after part of it was sold revalues only
--    the units still on hand (the cost no longer jumps on a small remainder).
--  * price_list_price: a USD list with prices but no exchange rate raises no_usd_rate
--    instead of silently charging the retail price.

ALTER TABLE public.transactions ADD COLUMN IF NOT EXISTS client_ref text;
CREATE UNIQUE INDEX IF NOT EXISTS transactions_company_client_ref_key
  ON public.transactions (company_id, client_ref) WHERE client_ref IS NOT NULL;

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
$function$;

CREATE OR REPLACE FUNCTION public.sell_cart(p_items jsonb, p_customer_id uuid, p_payment jsonb)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_branch_id uuid;
  v_shift_id uuid;
  v_customer_branch uuid;
  v_transaction_id uuid;
  v_total_amount numeric := 0;      -- paid total BEFORE manual discount
  v_final_total numeric := 0;       -- charged total AFTER manual discount
  v_gift_amount numeric := 0;
  v_vip_discount_percent numeric := 0;
  v_manual_discount numeric := 0;
  v_item jsonb;
  v_line jsonb;
  v_lines jsonb := '[]'::jsonb;
  v_idx integer := 0;
  v_absorb_idx integer := NULL;
  v_absorb_qty numeric := NULL;
  v_absorb_price numeric := NULL;
  v_others_total numeric := 0;
  v_product_size_id uuid;
  v_quantity numeric;
  v_is_gift boolean;
  v_promo_discount numeric;
  v_effective_discount numeric;
  v_list_price numeric;
  v_unit_price numeric;
  v_final_price numeric;
  v_line_total numeric;
  v_row RECORD;
  v_role text;
  v_max_gift_percent numeric;
  v_gift_staff_allowed boolean;
  v_price_list_id uuid;
  v_pl_price numeric;
  v_today date := (now() AT TIME ZONE 'Asia/Tashkent')::date;
  v_sale_day date;
  v_me_role text;
  v_me_name text;
  v_back_days integer;
  v_split boolean := false;
  v_key text;
  v_txt text;
  v_parts jsonb := '{}'::jsonb;
  v_nparts integer := 0;
  v_method text;
  v_pay_cash numeric := 0;
  v_pay_card numeric := 0;
  v_pay_click numeric := 0;
  v_pay_payme numeric := 0;
  v_pay_debt numeric := 0;
  v_pay_diff numeric;
  v_created_at timestamptz;
  v_client_ref text;
  v_max_disc numeric;
BEGIN
  IF NOT public.has_permission('pos') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;

  IF p_items IS NULL OR jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'Cart is empty';
  END IF;

  -- Same cart sent twice (lost response, retry): return the sale already made.
  v_client_ref := left(NULLIF(btrim(COALESCE(p_payment->>'client_ref', '')), ''), 64);
  IF v_client_ref IS NOT NULL THEN
    SELECT id INTO v_transaction_id FROM public.transactions
    WHERE company_id = v_company_id AND client_ref = v_client_ref;
    IF FOUND THEN
      RETURN v_transaction_id;
    END IF;
  END IF;

  -- Sale day (Asia/Tashkent) and cashier come from the server, with the
  -- same back-dating window as create_manual_sale: owner/admin 31 days,
  -- others 1 day, at most 1 day ahead.
  SELECT u.role, u.full_name INTO v_me_role, v_me_name FROM public.users u WHERE u.id = auth.uid();
  v_sale_day := COALESCE(NULLIF(p_payment->>'date', '')::date, v_today);
  v_back_days := CASE WHEN v_me_role IN ('owner', 'admin') THEN 36500 ELSE 1 END;
  IF v_sale_day < v_today - v_back_days THEN
    RAISE EXCEPTION 'sale_date_out_of_range' USING DETAIL = 'too_old';
  END IF;
  IF v_sale_day > v_today + 1 THEN
    RAISE EXCEPTION 'sale_date_out_of_range' USING DETAIL = 'future';
  END IF;

  -- Payment: either one POS method (payment_method) or a split
  -- (parts = {cash, card, click, payme, debt}); a split is checked against
  -- the server total after pricing, the debt part goes to the customer's nasiya.
  IF jsonb_typeof(p_payment->'parts') = 'object' THEN
    v_split := true;
    FOREACH v_key IN ARRAY ARRAY['cash', 'card', 'click', 'payme', 'debt']
    LOOP
      v_txt := NULLIF(btrim(COALESCE(p_payment->'parts'->>v_key, '')), '');
      IF v_txt IS NOT NULL THEN
        IF v_txt !~ '^[0-9]{1,12}(\.[0-9]+)?$' THEN
          RAISE EXCEPTION 'invalid_input' USING DETAIL = 'payment_parts';
        END IF;
        v_parts := v_parts || jsonb_build_object(v_key, round(v_txt::numeric, 2));
      END IF;
    END LOOP;
    v_pay_cash  := COALESCE((v_parts->>'cash')::numeric, 0);
    v_pay_card  := COALESCE((v_parts->>'card')::numeric, 0);
    v_pay_click := COALESCE((v_parts->>'click')::numeric, 0);
    v_pay_payme := COALESCE((v_parts->>'payme')::numeric, 0);
    v_pay_debt  := COALESCE((v_parts->>'debt')::numeric, 0);
    v_nparts := (v_pay_cash > 0)::integer + (v_pay_card > 0)::integer + (v_pay_click > 0)::integer
              + (v_pay_payme > 0)::integer + (v_pay_debt > 0)::integer;
    IF v_nparts = 0 THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'payment_parts';
    END IF;
    v_method := CASE
      WHEN v_nparts > 1 THEN 'Aralash'
      WHEN v_pay_card > 0 THEN 'Karta'
      WHEN v_pay_click > 0 THEN 'Click'
      WHEN v_pay_payme > 0 THEN 'Payme'
      WHEN v_pay_debt > 0 THEN 'Nasiya'
      ELSE 'Naqd' END;
    IF v_pay_debt > 0 THEN
      IF p_customer_id IS NULL THEN
        RAISE EXCEPTION 'customer_required_for_debt';
      END IF;
      IF COALESCE(v_me_role, '') NOT IN ('owner', 'admin') AND NOT public.has_permission('nasiya') THEN
        RAISE EXCEPTION 'debt_forbidden';
      END IF;
    END IF;
  ELSE
    -- Only the methods the POS offers (the shift report buckets by them).
    IF COALESCE(p_payment->>'payment_method', '') NOT IN ('Naqd', 'Karta', 'Click', 'Payme') THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'payment_method';
    END IF;
    v_method := p_payment->>'payment_method';
  END IF;

  v_manual_discount := COALESCE(NULLIF(p_payment->>'manual_discount', '')::numeric, 0);
  IF v_manual_discount < 0 OR v_manual_discount = 'NaN'::numeric THEN
    RAISE EXCEPTION 'invalid_discount';
  END IF;
  v_manual_discount := round(v_manual_discount, 2);

  -- Branch of this sale ('branch_forbidden' if not allowed / inactive).
  v_branch_id := public.resolve_branch_id(NULLIF(p_payment->>'branch_id', '')::uuid);

  v_shift_id := NULLIF(p_payment->>'shift_id', '')::uuid;
  IF v_shift_id IS NOT NULL THEN
    PERFORM 1
    FROM public.shifts s
    WHERE s.id = v_shift_id
      AND s.company_id = v_company_id
      AND s.branch_id = v_branch_id
      AND s.status = 'active'
      AND s.cashier_id = auth.uid()
    FOR SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'invalid_shift';
    END IF;
  END IF;

  IF p_customer_id IS NOT NULL THEN
    SELECT COALESCE(vip_discount_percent, 0), price_list_id, branch_id
      INTO v_vip_discount_percent, v_price_list_id, v_customer_branch
    FROM public.customers
    WHERE id = p_customer_id AND company_id = v_company_id
    FOR NO KEY UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Invalid customer_id for this company';
    END IF;

    IF v_customer_branch IS DISTINCT FROM v_branch_id THEN
      RAISE EXCEPTION 'customer_wrong_branch';
    END IF;
  END IF;

  -- ── Pass 1: lock, validate and price every line (no writes) ──────────
  FOR v_item IN SELECT * FROM jsonb_array_elements(p_items)
  LOOP
    v_product_size_id := NULLIF(v_item->>'product_size_id', '')::uuid;
    v_quantity := (v_item->>'quantity')::numeric;
    v_is_gift := COALESCE((v_item->>'is_gift')::boolean, false);

    IF v_product_size_id IS NULL OR v_quantity IS NULL OR v_quantity <= 0
       OR v_quantity <> round(v_quantity, 3) THEN
      RAISE EXCEPTION 'Invalid cart line: %', v_item;
    END IF;

    SELECT
      ps.id, ps.product_id, ps.size, ps.color, ps.selling_price,
      ps.purchase_price, ps.branch_id, p.price AS product_price, p.category,
      p.name AS product_name
    INTO v_row
    FROM public.product_sizes ps
    JOIN public.products p ON p.id = ps.product_id AND p.company_id = v_company_id
    WHERE ps.id = v_product_size_id AND ps.company_id = v_company_id
    FOR UPDATE OF ps;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Invalid product_size_id % for this company', v_product_size_id;
    END IF;

    IF v_row.branch_id IS DISTINCT FROM v_branch_id THEN
      RAISE EXCEPTION 'wrong_branch';
    END IF;

    v_list_price := CASE WHEN v_row.selling_price > 0 THEN v_row.selling_price ELSE v_row.product_price END;

    -- Customer's price list (e.g. wholesale) replaces the retail price and
    -- is final: promotions / VIP discounts do not stack on top of it.
    v_pl_price := NULL;
    IF v_price_list_id IS NOT NULL THEN
      v_pl_price := public.price_list_price(v_price_list_id, v_product_size_id);
      IF v_pl_price IS NOT NULL THEN
        v_list_price := v_pl_price;
      END IF;
    END IF;

    -- A paid line needs a price (a 0 shelf price would sell the goods for free).
    IF NOT v_is_gift AND COALESCE(v_list_price, 0) <= 0 THEN
      RAISE EXCEPTION 'price_required' USING DETAIL = v_row.product_name;
    END IF;

    IF v_is_gift THEN
      v_effective_discount := 100;
      v_unit_price := 0;
      v_gift_amount := v_gift_amount + v_list_price * v_quantity;
    ELSIF v_pl_price IS NOT NULL THEN
      v_effective_discount := 0;
      v_unit_price := round(v_list_price, 2);
    ELSE
      v_promo_discount := public.get_best_promotion_discount(v_product_size_id, v_sale_day);
      v_effective_discount := GREATEST(v_promo_discount, v_vip_discount_percent, 0);
      v_unit_price := round(v_list_price * (1 - v_effective_discount / 100), 2);
    END IF;

    v_total_amount := v_total_amount + v_unit_price * v_quantity;

    -- Absorbing line for the discount rounding remainder: the non-gift,
    -- non-zero-priced line with the smallest quantity (ties -> later line).
    IF NOT v_is_gift AND v_unit_price > 0
       AND (v_absorb_qty IS NULL OR v_quantity <= v_absorb_qty) THEN
      v_absorb_idx := v_idx;
      v_absorb_qty := v_quantity;
    END IF;

    v_lines := v_lines || jsonb_build_array(jsonb_build_object(
      'product_size_id', v_product_size_id,
      'product_id', v_row.product_id,
      'product_name', v_row.product_name,
      'category', v_row.category,
      'size', v_row.size,
      'color', v_row.color,
      'purchase_price', COALESCE(v_row.purchase_price, 0),
      'quantity', v_quantity,
      'is_gift', v_is_gift,
      'list_price', v_list_price,
      'effective_discount', v_effective_discount,
      'unit_price', v_unit_price
    ));
    v_idx := v_idx + 1;
  END LOOP;

  -- Gift rules: who may give, and how much relative to the paid total.
  -- Deliberately measured against the PRE-discount paid total.
  IF v_gift_amount > 0 THEN
    SELECT role INTO v_role FROM public.users WHERE id = auth.uid();
    SELECT max_gift_percent, gift_staff_allowed
      INTO v_max_gift_percent, v_gift_staff_allowed
    FROM public.companies WHERE id = v_company_id;

    IF v_role IS NULL OR (v_role = 'staff' AND NOT COALESCE(v_gift_staff_allowed, false)) THEN
      RAISE EXCEPTION 'gift_forbidden';
    END IF;

    IF v_total_amount <= 0 THEN
      RAISE EXCEPTION 'gift_requires_paid_item';
    END IF;

    IF v_gift_amount > round(v_total_amount * COALESCE(v_max_gift_percent, 0) / 100, 2) THEN
      RAISE EXCEPTION 'gift_limit_exceeded: max % %%', COALESCE(v_max_gift_percent, 0);
    END IF;
  END IF;

  -- Manual discount: never more than the paid total; staff also at most the
  -- firm's limit (company_settings.settings.retail.maxDiscountPct, none = no limit).
  IF v_manual_discount > v_total_amount THEN
    RAISE EXCEPTION 'discount_exceeds_total';
  END IF;
  IF v_manual_discount > 0 AND COALESCE(v_me_role, '') NOT IN ('owner', 'admin') THEN
    SELECT CASE WHEN (cs.settings->'retail'->>'maxDiscountPct') ~ '^[0-9]{1,3}(\.[0-9]+)?$'
                THEN (cs.settings->'retail'->>'maxDiscountPct')::numeric END
      INTO v_max_disc
    FROM public.company_settings cs WHERE cs.company_id = v_company_id;
    IF v_max_disc IS NOT NULL AND v_max_disc < 100
       AND v_manual_discount > round(v_total_amount * v_max_disc / 100, 2) THEN
      RAISE EXCEPTION 'discount_limit_exceeded' USING DETAIL = v_max_disc::text;
    END IF;
  END IF;

  -- Discounted price for the absorbing line = whatever remains of the
  -- target total after every other line has been scaled + rounded.
  IF v_manual_discount > 0 THEN
    v_idx := 0;
    FOR v_line IN SELECT value FROM jsonb_array_elements(v_lines)
    LOOP
      IF NOT (v_line->>'is_gift')::boolean AND v_idx IS DISTINCT FROM v_absorb_idx THEN
        v_others_total := v_others_total
          + round((v_line->>'unit_price')::numeric * (v_total_amount - v_manual_discount) / v_total_amount, 2)
            * (v_line->>'quantity')::numeric;
      END IF;
      v_idx := v_idx + 1;
    END LOOP;

    v_line := v_lines->v_absorb_idx;
    v_absorb_price := GREATEST(0, LEAST(
      (v_line->>'unit_price')::numeric,
      round(((v_total_amount - v_manual_discount) - v_others_total) / v_absorb_qty, 2)
    ));
  END IF;

  -- ── Pass 2: write ─────────────────────────────────────────────────────
  INSERT INTO public.transactions (
    company_id, branch_id, customer_id, customer_name, total_amount, date,
    payment_method, status, shift_id, cashier_id, cashier_name, note, client_ref
  ) VALUES (
    v_company_id,
    v_branch_id,
    p_customer_id,
    p_payment->>'customer_name',
    0,
    v_sale_day,
    v_method,
    'completed',
    v_shift_id,
    auth.uid(),
    COALESCE(NULLIF(v_me_name, ''), p_payment->>'cashier_name'),
    left(NULLIF(btrim(p_payment->>'note'), ''), 500),
    v_client_ref
  )
  RETURNING id INTO v_transaction_id;

  v_idx := 0;
  FOR v_line IN SELECT value FROM jsonb_array_elements(v_lines)
  LOOP
    v_product_size_id := (v_line->>'product_size_id')::uuid;
    v_quantity := (v_line->>'quantity')::numeric;
    v_is_gift := (v_line->>'is_gift')::boolean;
    v_unit_price := (v_line->>'unit_price')::numeric;

    IF v_is_gift THEN
      v_final_price := 0;
    ELSIF v_manual_discount = 0 THEN
      v_final_price := v_unit_price;
    ELSIF v_idx = v_absorb_idx THEN
      v_final_price := v_absorb_price;
    ELSE
      v_final_price := round(v_unit_price * (v_total_amount - v_manual_discount) / v_total_amount, 2);
    END IF;

    v_line_total := v_final_price * v_quantity;
    v_final_total := v_final_total + v_line_total;

    INSERT INTO public.transaction_items (
      company_id, transaction_id, product_id, product_name, quantity, price,
      purchase_price, product_size_id, discount_percent, list_price, is_gift
    ) VALUES (
      v_company_id, v_transaction_id,
      (v_line->>'product_id')::uuid,
      v_line->>'product_name',
      v_quantity,
      v_final_price,
      (v_line->>'purchase_price')::numeric,
      v_product_size_id,
      (v_line->>'effective_discount')::numeric,
      (v_line->>'list_price')::numeric,
      v_is_gift
    );

    INSERT INTO public.stock_out_entries (
      company_id, branch_id, product_id, product_name, category, size, color,
      quantity, sell_price, total_amount, product_size_id,
      customer_id, customer_name, payment_method, date, note, entry_type, transaction_id
    ) VALUES (
      v_company_id,
      v_branch_id,
      (v_line->>'product_id')::uuid,
      v_line->>'product_name',
      v_line->>'category',
      v_line->>'size',
      v_line->>'color',
      v_quantity,
      v_final_price,
      v_line_total,
      v_product_size_id,
      p_customer_id,
      p_payment->>'customer_name',
      v_method,
      v_sale_day,
      CASE WHEN v_is_gift THEN 'Sovg''a' ELSE '' END,
      'sale',
      v_transaction_id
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

    v_idx := v_idx + 1;
  END LOOP;

  UPDATE public.transactions
  SET total_amount = v_final_total,
      gift_amount = v_gift_amount,
      manual_discount = v_total_amount - v_final_total
  WHERE id = v_transaction_id AND company_id = v_company_id;

  -- Split payment: the parts must cover the server total. A difference of
  -- up to 1 so'm (client/server rounding) goes into the largest part.
  IF v_split THEN
    v_pay_diff := round(v_final_total - (v_pay_cash + v_pay_card + v_pay_click + v_pay_payme + v_pay_debt), 2);
    IF abs(v_pay_diff) > 1 THEN
      RAISE EXCEPTION 'payment_mismatch' USING DETAIL = v_final_total::text;
    END IF;
    IF v_pay_diff <> 0 THEN
      IF v_pay_cash >= GREATEST(v_pay_card, v_pay_click, v_pay_payme, v_pay_debt) THEN v_pay_cash := v_pay_cash + v_pay_diff;
      ELSIF v_pay_card >= GREATEST(v_pay_click, v_pay_payme, v_pay_debt) THEN v_pay_card := v_pay_card + v_pay_diff;
      ELSIF v_pay_click >= GREATEST(v_pay_payme, v_pay_debt) THEN v_pay_click := v_pay_click + v_pay_diff;
      ELSIF v_pay_payme >= v_pay_debt THEN v_pay_payme := v_pay_payme + v_pay_diff;
      ELSE v_pay_debt := v_pay_debt + v_pay_diff;
      END IF;
    END IF;

    UPDATE public.transactions
    SET payment_breakdown = jsonb_build_object(
          'cash', v_pay_cash, 'card', v_pay_card, 'click', v_pay_click,
          'payme', v_pay_payme, 'transfer', 0, 'debt', v_pay_debt)
    WHERE id = v_transaction_id AND company_id = v_company_id
    RETURNING created_at INTO v_created_at;

    IF v_pay_debt > 0 THEN
      INSERT INTO public.nasiya_transactions (
        company_id, branch_id, customer_id, type, amount, note, related_transaction_id,
        status, entered_at, created_by, created_at
      ) VALUES (
        v_company_id, v_branch_id, p_customer_id, 'given', v_pay_debt,
        'POS sotuv', v_transaction_id, 'posted', now(), auth.uid(), v_created_at
      );
    END IF;
  END IF;

  IF p_customer_id IS NOT NULL THEN
    PERFORM public.retail_loyalty_earn(v_company_id, p_customer_id, v_transaction_id);
  END IF;

  RETURN v_transaction_id;
END;
$function$;

CREATE OR REPLACE FUNCTION public.update_stock_in_entry(p_id uuid, p_quantity numeric, p_purchase_price numeric, p_selling_price numeric, p_supplier_id uuid, p_date date, p_note text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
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
  v_new_value := v_pool_qty * COALESCE(v_pool_pp, 0)
               + (round(p_purchase_price, 2) - v_old_price) * LEAST(v_e.quantity, v_pool_qty)
               + v_delta * round(p_purchase_price, 2);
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
$function$;

CREATE OR REPLACE FUNCTION public.price_list_price(p_price_list_id uuid, p_product_size_id uuid)
 RETURNS numeric
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid := public.get_company_id();
  v_pl RECORD;
  v_override numeric;
  v_base numeric;
  v_price numeric;
  v_rate numeric;
BEGIN
  SELECT * INTO v_pl FROM public.price_lists
  WHERE id = p_price_list_id AND company_id = v_company_id AND is_active;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  v_rate := public.retail_list_rate(v_company_id, v_pl.currency);

  IF v_rate IS NOT NULL THEN
    SELECT price INTO v_override FROM public.price_list_items
    WHERE price_list_id = p_price_list_id AND product_size_id = p_product_size_id;
    IF FOUND THEN
      RETURN round(v_override * v_rate, 2);
    END IF;

    SELECT pp.price INTO v_override
    FROM public.price_list_product_prices pp
    JOIN public.product_sizes ps ON ps.product_id = pp.product_id AND ps.company_id = pp.company_id
    WHERE pp.price_list_id = p_price_list_id AND ps.id = p_product_size_id AND ps.company_id = v_company_id;
    IF FOUND THEN
      RETURN round(v_override * v_rate, 2);
    END IF;
  END IF;

  IF v_rate IS NULL AND (
       EXISTS (SELECT 1 FROM public.price_list_items WHERE price_list_id = p_price_list_id AND product_size_id = p_product_size_id)
    OR EXISTS (SELECT 1 FROM public.price_list_product_prices pp
               JOIN public.product_sizes ps ON ps.product_id = pp.product_id AND ps.company_id = pp.company_id
               WHERE pp.price_list_id = p_price_list_id AND ps.id = p_product_size_id)) THEN
    RAISE EXCEPTION 'no_usd_rate' USING DETAIL = v_pl.currency;
  END IF;

  SELECT CASE
           WHEN v_pl.base = 'purchase' THEN COALESCE(ps.purchase_price, 0)
           WHEN ps.selling_price > 0 THEN ps.selling_price
           ELSE p.price
         END
    INTO v_base
  FROM public.product_sizes ps
  JOIN public.products p ON p.id = ps.product_id
  WHERE ps.id = p_product_size_id AND ps.company_id = v_company_id;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  v_price := v_base * (1 + v_pl.adjust_percent / 100);
  IF v_pl.rounding > 0 THEN
    v_price := round(v_price / v_pl.rounding) * v_pl.rounding;
  END IF;
  RETURN round(GREATEST(v_price, 0), 2);
END;
$function$;

NOTIFY pgrst, 'reload schema';
