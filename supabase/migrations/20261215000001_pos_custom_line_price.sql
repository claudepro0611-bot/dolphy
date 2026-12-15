-- POS: the cashier may type a unit price for a cart line.
--
-- sell_cart(p_items, ...) accepts an optional "unit_price" per item. It
-- replaces that line's promotion / VIP / price-list price (a gift stays free;
-- the cheque-level manual discount is still spread on top, as before). The
-- saved line keeps list_price and a discount_percent equal to the distance
-- from the list price, so reports show a lowered price as a discount.
--
-- Staff are held to the firm's maxDiscountPct (company_settings.settings.retail)
-- for typed price reductions AND the manual discount together, so a typed
-- price cannot be used to go around that limit. Owner / admin are unlimited.
--
-- Everything else is identical to the live function (copied from
-- 20261208000001_warehouse_allow_negative_stock.sql); EXECUTE grants are kept
-- by CREATE OR REPLACE.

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
  v_require_shift boolean;
  v_custom_price numeric;           -- cashier-typed unit price of the current line
  v_custom_reduction numeric := 0;  -- total list-price reduction caused by typed prices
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
  ELSE
    -- No shift sent (mobile app, exchange, old client): the cashier's open
    -- shift of this branch, so the sale lands in that shift's Z-report.
    SELECT s.id INTO v_shift_id
    FROM public.shifts s
    WHERE s.company_id = v_company_id AND s.branch_id = v_branch_id
      AND s.status = 'active' AND s.cashier_id = auth.uid()
    ORDER BY s.started_at DESC LIMIT 1
    FOR SHARE;
  END IF;

  -- Sozlamalar -> retail.requireShift: no sale without an open shift.
  v_require_shift := public.retail_setting(v_company_id, 'requireShift') IN ('true', '1');
  IF v_require_shift AND v_shift_id IS NULL THEN
    RAISE EXCEPTION 'shift_required';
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

    -- Optional unit price typed by the cashier at the POS. It replaces the
    -- promotion / VIP / price-list price of this line (a gift stays free).
    v_custom_price := NULL;
    IF NOT v_is_gift AND NULLIF(btrim(COALESCE(v_item->>'unit_price', '')), '') IS NOT NULL THEN
      IF btrim(v_item->>'unit_price') !~ '^[0-9]{1,12}(\.[0-9]+)?$' THEN
        RAISE EXCEPTION 'invalid_input' USING DETAIL = 'unit_price';
      END IF;
      v_custom_price := round(btrim(v_item->>'unit_price')::numeric, 2);
      IF v_custom_price <= 0 THEN
        RAISE EXCEPTION 'invalid_input' USING DETAIL = 'unit_price';
      END IF;
    END IF;

    IF v_product_size_id IS NULL OR v_quantity IS NULL OR v_quantity <= 0
       OR v_quantity <> round(v_quantity, 3) THEN
      RAISE EXCEPTION 'Invalid cart line: %', v_item;
    END IF;

    SELECT
      ps.id, ps.product_id, ps.size, ps.color, ps.selling_price,
      ps.purchase_price, ps.branch_id, p.price AS product_price, p.category,
      p.name AS product_name, COALESCE(p.unit, 'dona') AS unit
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

    -- Piece goods are sold in whole units (only kg / l / m are fractional).
    IF v_quantity <> trunc(v_quantity) AND NOT public.retail_unit_fractional(v_row.unit) THEN
      RAISE EXCEPTION 'fractional_qty_not_allowed' USING DETAIL = v_row.product_name;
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
    IF NOT v_is_gift AND v_custom_price IS NULL AND COALESCE(v_list_price, 0) <= 0 THEN
      RAISE EXCEPTION 'price_required' USING DETAIL = v_row.product_name;
    END IF;

    IF v_is_gift THEN
      v_effective_discount := 100;
      v_unit_price := 0;
      v_gift_amount := v_gift_amount + v_list_price * v_quantity;
    ELSIF v_custom_price IS NOT NULL THEN
      -- Typed price: final for this line; the saved discount_percent is its
      -- distance from the list price (0 when typed at or above it).
      v_unit_price := v_custom_price;
      v_effective_discount := CASE
        WHEN v_list_price > 0 AND v_custom_price < v_list_price
          THEN round((1 - v_custom_price / v_list_price) * 100, 2)
        ELSE 0 END;
      IF v_custom_price < v_list_price THEN
        v_custom_reduction := v_custom_reduction + public.retail_line_total(v_list_price - v_custom_price, v_quantity);
      END IF;
    ELSIF v_pl_price IS NOT NULL THEN
      v_effective_discount := 0;
      v_unit_price := round(v_list_price, 2);
    ELSE
      v_promo_discount := public.get_best_promotion_discount(v_product_size_id, v_sale_day);
      v_effective_discount := GREATEST(v_promo_discount, v_vip_discount_percent, 0);
      v_unit_price := round(v_list_price * (1 - v_effective_discount / 100), 2);
    END IF;

    v_total_amount := v_total_amount + public.retail_line_total(v_unit_price, v_quantity);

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
  IF (v_manual_discount > 0 OR v_custom_reduction > 0) AND COALESCE(v_me_role, '') NOT IN ('owner', 'admin') THEN
    SELECT CASE WHEN (cs.settings->'retail'->>'maxDiscountPct') ~ '^[0-9]{1,3}(\.[0-9]+)?$'
                THEN (cs.settings->'retail'->>'maxDiscountPct')::numeric END
      INTO v_max_disc
    FROM public.company_settings cs WHERE cs.company_id = v_company_id;
    IF v_max_disc IS NOT NULL AND v_max_disc < 100
       AND v_manual_discount + v_custom_reduction > round((v_total_amount + v_custom_reduction) * v_max_disc / 100, 2) THEN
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
          + public.retail_line_total(
              round((v_line->>'unit_price')::numeric * (v_total_amount - v_manual_discount) / v_total_amount, 2),
              (v_line->>'quantity')::numeric);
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

    v_line_total := public.retail_line_total(v_final_price, v_quantity);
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
      AND (
        stock >= v_quantity
        OR EXISTS (SELECT 1 FROM public.warehouses w
                   WHERE w.id = product_sizes.warehouse_id
                     AND w.company_id = v_company_id
                     AND w.allow_negative_stock)
      );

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

-- Capability probe: the POS only shows the price editor when this exists, so an
-- app that is deployed before this migration never sends a price that the old
-- sell_cart would silently ignore (the sale would be booked at the list price).
CREATE OR REPLACE FUNCTION public.pos_custom_price_supported()
 RETURNS boolean
 LANGUAGE sql
 STABLE
 SET search_path TO 'public', 'pg_temp'
AS $$ SELECT true $$;

REVOKE ALL ON FUNCTION public.pos_custom_price_supported() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pos_custom_price_supported() TO authenticated;
