-- Per-warehouse "sell even when stock is 0" switch (allow_negative_stock).
--
-- 1) warehouses.allow_negative_stock boolean NOT NULL DEFAULT false. Every
--    existing warehouse stays strict; nothing is rewritten.
-- 2) CHECK stock_non_negative (stock >= 0) is replaced by a BEFORE INSERT OR
--    UPDATE OF stock trigger. A negative stock is refused with the same
--    ERRCODE 23514 and constraint name 'stock_non_negative' unless the row's
--    warehouse has allow_negative_stock = true. An UPDATE that does not lower
--    the stock (NEW.stock >= OLD.stock) is always accepted, so a kirim can
--    refill a row that is still negative even after the switch is turned off.
-- 3) Sale flows only may sell below zero in such a warehouse: sell_cart and
--    create_manual_sale (also used by update_sale / sale edit). The decrement
--    stays one atomic UPDATE on rows already locked FOR UPDATE in the same
--    order. All other logic is copied unchanged from the latest definitions
--    (20261201000003 / 20261201000001).
--    NOT changed (stay strict): stock_out/write-off, stock transfers,
--    supplier returns, return undo (retail_return_unwind), stock counts.
--    Stock-increasing flows (sale delete/unwind, returns, kirim) are unaffected.
-- 4) update_warehouse gains p_allow_negative_stock boolean DEFAULT NULL
--    (NULL = keep). Old 5-argument overload is dropped.
-- 5) pos_catalog() sizes[] carry allow_negative_stock (false without warehouse).
--
-- WARNING: step 2 drops constraint stock_non_negative (replaced by the trigger).

ALTER TABLE public.warehouses
  ADD COLUMN IF NOT EXISTS allow_negative_stock boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN public.warehouses.allow_negative_stock IS
  'true = sales (POS / manual sale) may take this warehouse''s stock below zero; later kirim refills it. Other stock-decreasing operations stay strict.';

ALTER TABLE public.product_sizes DROP CONSTRAINT IF EXISTS stock_non_negative;

CREATE OR REPLACE FUNCTION public.product_sizes_stock_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.stock >= 0 THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.stock >= OLD.stock THEN
    RETURN NEW;
  END IF;
  IF NEW.warehouse_id IS NOT NULL AND EXISTS (
       SELECT 1 FROM public.warehouses w
       WHERE w.id = NEW.warehouse_id
         AND w.company_id = NEW.company_id
         AND w.allow_negative_stock
     ) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'new row for relation "product_sizes" violates check constraint "stock_non_negative"'
    USING ERRCODE = '23514',
          CONSTRAINT = 'stock_non_negative',
          TABLE = 'product_sizes',
          SCHEMA = 'public';
END;
$$;

REVOKE ALL ON FUNCTION public.product_sizes_stock_guard() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS product_sizes_stock_non_negative ON public.product_sizes;
CREATE TRIGGER product_sizes_stock_non_negative
  BEFORE INSERT OR UPDATE OF stock ON public.product_sizes
  FOR EACH ROW EXECUTE FUNCTION public.product_sizes_stock_guard();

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

CREATE OR REPLACE FUNCTION public.create_manual_sale(p_data jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  c_uuid_re constant text := '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
  c_money_re constant text := '^[0-9]{1,12}(\.[0-9]{1,6})?$';
  c_max_money constant numeric := 99999999999;     -- per price / payment part
  c_max_total constant numeric := 999999999999;    -- numeric(14,2) headroom
  v_company_id uuid;
  v_uid uuid := auth.uid();
  v_role text;
  v_status text;
  v_full_name text;
  v_business_type text;
  v_is_admin boolean;
  v_txt text;
  v_today date;
  v_sale_at timestamptz;
  v_sale_day date;
  v_back_days integer;
  v_branch_id uuid;
  v_customer_id uuid;
  v_customer_name text;
  v_customer_branch uuid;
  v_note text;
  v_discount numeric := 0;
  v_cash numeric := 0;
  v_card numeric := 0;
  v_transfer numeric := 0;
  v_debt numeric := 0;
  v_parts integer;
  v_payment_method text;
  v_item jsonb;
  v_n integer;
  v_i integer;
  v_ids uuid[] := '{}';
  v_qtys numeric[] := '{}';
  v_prices numeric[] := '{}';
  v_pcts numeric[] := '{}';
  v_units numeric[] := '{}';
  v_qty numeric;
  v_price numeric;
  v_pct numeric;
  v_r record;
  v_subtotal numeric := 0;
  v_target numeric;
  v_absorb integer := NULL;
  v_fractional_absorb boolean := false;
  v_has_fraction boolean := false;
  v_others numeric := 0;
  v_needed numeric;
  v_cents bigint;
  v_base bigint;
  v_rem integer;
  v_final numeric;
  v_final_total numeric := 0;
  v_out jsonb := '[]'::jsonb;
  v_line jsonb;
  v_distinct integer;
  v_updated integer;
  v_transaction_id uuid;
  v_created_at timestamptz;
  v_price_list_id uuid;
  v_vip numeric := 0;
  v_list numeric;
  v_pl numeric;
  v_floor numeric;
  v_gift numeric := 0;
  v_max_gift_percent numeric;
  v_gift_staff_allowed boolean;
  v_loyalty numeric := 0;
BEGIN
  -- ── Caller, company, permission ──────────────────────────────────────
  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;

  SELECT u.role, u.status, u.full_name, COALESCE(c.business_type, 'retail')
    INTO v_role, v_status, v_full_name, v_business_type
  FROM public.users u
  JOIN public.companies c ON c.id = u.company_id
  WHERE u.id = v_uid AND u.company_id = v_company_id;

  IF NOT FOUND OR v_status IS DISTINCT FROM 'active' OR NOT public.retail_enabled() THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  v_is_admin := v_role IN ('owner', 'admin');
  IF NOT v_is_admin AND NOT public.has_permission('pos') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  IF p_data IS NULL OR jsonb_typeof(p_data) <> 'object' THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'p_data';
  END IF;

  -- ── Header fields ────────────────────────────────────────────────────
  v_txt := NULLIF(btrim(p_data->>'branch_id'), '');
  IF v_txt IS NOT NULL AND v_txt !~ c_uuid_re THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'branch_id';
  END IF;
  v_branch_id := v_txt::uuid;

  v_txt := NULLIF(btrim(p_data->>'customer_id'), '');
  IF v_txt IS NOT NULL AND v_txt !~ c_uuid_re THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'customer_id';
  END IF;
  v_customer_id := v_txt::uuid;

  v_customer_name := NULLIF(btrim(p_data->>'customer_name'), '');
  IF length(v_customer_name) > 200 THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'customer_name';
  END IF;

  v_note := NULLIF(btrim(p_data->>'note'), '');
  IF length(v_note) > 1000 THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'note';
  END IF;

  v_txt := NULLIF(btrim(p_data->>'discount_amount'), '');
  IF v_txt IS NOT NULL THEN
    IF v_txt !~ c_money_re OR v_txt::numeric > c_max_total THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'discount_amount';
    END IF;
    v_discount := round(v_txt::numeric, 2);
  END IF;

  IF jsonb_typeof(p_data->'payment') IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'payment';
  END IF;
  FOR v_r IN
    SELECT k.key, NULLIF(btrim(p_data->'payment'->>k.key), '') AS val
    FROM unnest(ARRAY['cash', 'card', 'transfer', 'debt']) AS k(key)
  LOOP
    IF v_r.val IS NOT NULL THEN
      IF v_r.val !~ c_money_re OR v_r.val::numeric > c_max_money THEN
        RAISE EXCEPTION 'invalid_input' USING DETAIL = 'payment';
      END IF;
      CASE v_r.key
        WHEN 'cash'     THEN v_cash     := round(v_r.val::numeric, 2);
        WHEN 'card'     THEN v_card     := round(v_r.val::numeric, 2);
        WHEN 'transfer' THEN v_transfer := round(v_r.val::numeric, 2);
        ELSE                 v_debt     := round(v_r.val::numeric, 2);
      END CASE;
    END IF;
  END LOOP;

  -- ── Sale date (business day = Asia/Tashkent) ─────────────────────────
  v_today := (now() AT TIME ZONE 'Asia/Tashkent')::date;
  v_txt := NULLIF(btrim(p_data->>'sale_date'), '');
  IF v_txt IS NULL THEN
    v_sale_at := now();
  ELSE
    BEGIN
      IF v_txt ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN
        v_sale_day := v_txt::date;
        v_sale_at := CASE WHEN v_sale_day = v_today THEN now()
                          ELSE (v_sale_day + time '12:00') AT TIME ZONE 'Asia/Tashkent' END;
      ELSE
        v_sale_at := v_txt::timestamptz;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'sale_date';
    END;
    IF v_sale_at IS NULL OR NOT isfinite(v_sale_at) THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'sale_date';
    END IF;
  END IF;
  v_sale_day := (v_sale_at AT TIME ZONE 'Asia/Tashkent')::date;

  v_back_days := CASE WHEN v_is_admin THEN 36500 ELSE 1 END;
  IF v_sale_day < v_today - v_back_days THEN
    RAISE EXCEPTION 'sale_date_out_of_range' USING DETAIL = 'too_old';
  END IF;
  IF v_sale_day > v_today + 1 THEN
    RAISE EXCEPTION 'sale_date_out_of_range' USING DETAIL = 'future';
  END IF;

  -- ── Debt rules ───────────────────────────────────────────────────────
  IF v_debt > 0 THEN
    IF v_customer_id IS NULL THEN
      RAISE EXCEPTION 'customer_required_for_debt';
    END IF;
    IF NOT v_is_admin AND NOT public.has_permission('nasiya') THEN
      RAISE EXCEPTION 'debt_forbidden';
    END IF;
  END IF;

  -- ── Branch ('branch_forbidden' / 'no_default_branch' from the helper) ─
  v_branch_id := public.resolve_branch_id(v_branch_id);

  -- ── Customer (locked first, as in sell_cart) ─────────────────────────
  IF v_customer_id IS NOT NULL THEN
    SELECT c.full_name, c.branch_id, c.price_list_id, COALESCE(c.vip_discount_percent, 0)
      INTO v_customer_name, v_customer_branch, v_price_list_id, v_vip
    FROM public.customers c
    WHERE c.id = v_customer_id AND c.company_id = v_company_id
    FOR NO KEY UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'customer_not_found';
    END IF;
    IF v_customer_branch IS DISTINCT FROM v_branch_id THEN
      RAISE EXCEPTION 'customer_wrong_branch';
    END IF;
  END IF;

  -- ── Items: parse ─────────────────────────────────────────────────────
  IF jsonb_typeof(p_data->'items') IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'items';
  END IF;
  v_n := jsonb_array_length(p_data->'items');
  IF v_n = 0 OR v_n > 200 THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'items';
  END IF;

  FOR v_item IN SELECT value FROM jsonb_array_elements(p_data->'items')
  LOOP
    IF jsonb_typeof(v_item) IS DISTINCT FROM 'object' THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'items';
    END IF;

    v_txt := btrim(v_item->>'product_size_id');
    IF v_txt IS NULL OR v_txt !~ c_uuid_re THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'product_size_id';
    END IF;
    v_ids := v_ids || v_txt::uuid;

    v_txt := replace(btrim(v_item->>'quantity'), ',', '.');
    IF v_txt IS NULL OR v_txt !~ '^[0-9]{1,7}(\.[0-9]{1,3})?$' OR v_txt::numeric <= 0 OR v_txt::numeric > 1000000 THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'quantity';
    END IF;
    v_qty := v_txt::numeric;

    v_txt := btrim(v_item->>'price');
    IF v_txt IS NULL OR v_txt !~ c_money_re OR v_txt::numeric > c_max_money THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'price';
    END IF;
    v_price := round(v_txt::numeric, 2);

    v_txt := NULLIF(btrim(v_item->>'discount_pct'), '');
    IF v_txt IS NULL THEN
      v_pct := 0;
    ELSIF v_txt !~ '^[0-9]{1,3}(\.[0-9]{1,6})?$' OR v_txt::numeric > 100 THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'discount_pct';
    ELSE
      v_pct := round(v_txt::numeric, 2);
    END IF;

    v_qtys := v_qtys || v_qty;
    v_prices := v_prices || v_price;
    v_pcts := v_pcts || v_pct;
    v_units := v_units || round(v_price * (1 - v_pct / 100), 2);
  END LOOP;

  -- ── Items: lock (stable id order), then validate every distinct row ──
  PERFORM 1
  FROM public.product_sizes ps
  WHERE ps.company_id = v_company_id
    AND ps.id = ANY (v_ids)
  ORDER BY ps.id
  FOR UPDATE;

  v_distinct := 0;
  FOR v_r IN
    SELECT q.id, q.need, ps.id AS ps_id, ps.branch_id, ps.stock
    FROM (
      SELECT t.id, sum(t.qty)::numeric AS need, min(t.ord) AS ord
      FROM unnest(v_ids, v_qtys) WITH ORDINALITY AS t(id, qty, ord)
      GROUP BY t.id
    ) q
    LEFT JOIN public.product_sizes ps
      ON ps.id = q.id
     AND ps.company_id = v_company_id
     AND EXISTS (SELECT 1 FROM public.products p
                 WHERE p.id = ps.product_id AND p.company_id = v_company_id)
    ORDER BY q.ord
  LOOP
    v_distinct := v_distinct + 1;
    IF v_r.ps_id IS NULL THEN
      RAISE EXCEPTION 'product_size_not_found' USING DETAIL = v_r.id::text;
    END IF;
    IF v_r.branch_id IS DISTINCT FROM v_branch_id THEN
      RAISE EXCEPTION 'wrong_branch' USING DETAIL = v_r.id::text;
    END IF;
    IF v_r.stock < v_r.need
       AND NOT COALESCE((SELECT w.allow_negative_stock
                         FROM public.warehouses w
                         JOIN public.product_sizes x ON x.warehouse_id = w.id
                         WHERE x.id = v_r.id AND x.company_id = v_company_id
                           AND w.company_id = v_company_id), false)
    THEN
      RAISE EXCEPTION 'insufficient_stock' USING DETAIL = v_r.id::text;
    END IF;
  END LOOP;

  -- ── Price floor for non-admins (same rules as sell_cart) ─────────────
  -- Cashiers sell at no less than the POS price (shelf price, or the
  -- customer's price list, minus the best promotion / VIP discount of the
  -- sale day). A 0-priced line is a gift: gift_staff_allowed and
  -- max_gift_percent of the paid total apply. Owner/admin price freely.
  IF NOT v_is_admin THEN
    FOR v_i IN 1 .. v_n LOOP
      SELECT CASE WHEN ps.selling_price > 0 THEN ps.selling_price ELSE COALESCE(p.price, 0) END
        INTO v_list
      FROM public.product_sizes ps
      JOIN public.products p ON p.id = ps.product_id AND p.company_id = v_company_id
      WHERE ps.id = v_ids[v_i] AND ps.company_id = v_company_id;

      v_pl := NULL;
      IF v_price_list_id IS NOT NULL THEN
        v_pl := public.price_list_price(v_price_list_id, v_ids[v_i]);
      END IF;
      IF v_pl IS NOT NULL THEN
        v_list := v_pl;
        v_floor := round(v_pl, 2);
      ELSE
        v_floor := round(v_list * (1 - GREATEST(public.get_best_promotion_discount(v_ids[v_i], v_sale_day), v_vip, 0) / 100), 2);
      END IF;

      IF v_units[v_i] <= 0 THEN
        v_gift := v_gift + COALESCE(v_list, 0) * v_qtys[v_i];
      ELSIF v_units[v_i] < v_floor - 0.01 THEN
        RAISE EXCEPTION 'price_below_shelf' USING DETAIL = v_ids[v_i]::text;
      END IF;
    END LOOP;

    IF v_gift > 0 THEN
      SELECT c.max_gift_percent, c.gift_staff_allowed
        INTO v_max_gift_percent, v_gift_staff_allowed
      FROM public.companies c WHERE c.id = v_company_id;
      IF v_role IS NULL OR (v_role = 'staff' AND NOT COALESCE(v_gift_staff_allowed, false)) THEN
        RAISE EXCEPTION 'gift_forbidden';
      END IF;
      SELECT COALESCE(sum(round(u * qn, 2)), 0) INTO v_subtotal FROM unnest(v_units, v_qtys) AS x(u, qn);
      IF v_subtotal <= 0 THEN
        RAISE EXCEPTION 'gift_requires_paid_item';
      END IF;
      IF v_gift > round(v_subtotal * COALESCE(v_max_gift_percent, 0) / 100, 2) THEN
        RAISE EXCEPTION 'gift_limit_exceeded: max % %%', COALESCE(v_max_gift_percent, 0);
      END IF;
      v_subtotal := 0;
    END IF;
  END IF;

  -- ── Pricing ──────────────────────────────────────────────────────────
  FOR v_i IN 1 .. v_n LOOP
    v_subtotal := v_subtotal + round(v_units[v_i] * v_qtys[v_i], 2);
    IF v_qtys[v_i] <> trunc(v_qtys[v_i]) THEN v_has_fraction := true; END IF;
    -- absorbing line: priced > 0, smallest quantity, ties -> later line
    IF v_units[v_i] > 0 AND (v_absorb IS NULL
        OR (v_qtys[v_i] = trunc(v_qtys[v_i])) > (v_qtys[v_absorb] = trunc(v_qtys[v_absorb]))
        OR ((v_qtys[v_i] = trunc(v_qtys[v_i])) = (v_qtys[v_absorb] = trunc(v_qtys[v_absorb]))
            AND v_qtys[v_i] <= v_qtys[v_absorb])) THEN
      v_absorb := v_i;
    END IF;
  END LOOP;

  IF v_subtotal > c_max_total THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'items';
  END IF;
  IF v_discount > v_subtotal THEN
    RAISE EXCEPTION 'discount_exceeds_total';
  END IF;
  v_target := v_subtotal - v_discount;

  IF v_discount > 0 THEN
    FOR v_i IN 1 .. v_n LOOP
      IF v_i <> v_absorb THEN
        v_others := v_others + round(v_units[v_i] * v_target / v_subtotal, 2) * v_qtys[v_i];
      END IF;
    END LOOP;
    v_needed := GREATEST(0, LEAST(v_units[v_absorb] * v_qtys[v_absorb], v_target - v_others));
  END IF;

  -- Output rows (one per line; the absorbing line may become two rows).
  FOR v_i IN 1 .. v_n LOOP
    SELECT ps.product_id, p.name AS product_name, p.category, ps.size, ps.color,
           COALESCE(ps.purchase_price, 0) AS purchase_price
      INTO v_r
    FROM public.product_sizes ps
    JOIN public.products p ON p.id = ps.product_id AND p.company_id = v_company_id
    WHERE ps.id = v_ids[v_i] AND ps.company_id = v_company_id;

    v_line := jsonb_build_object(
      'product_size_id', v_ids[v_i],
      'product_id', v_r.product_id,
      'product_name', v_r.product_name,
      'category', v_r.category,
      'size', v_r.size,
      'color', v_r.color,
      'purchase_price', v_r.purchase_price,
      'list_price', v_prices[v_i],
      'discount_pct', v_pcts[v_i]
    );

    IF v_discount = 0 THEN
      v_out := v_out || jsonb_build_array(v_line || jsonb_build_object(
        'quantity', v_qtys[v_i], 'price', v_units[v_i]));
    ELSIF v_i <> v_absorb THEN
      v_out := v_out || jsonb_build_array(v_line || jsonb_build_object(
        'quantity', v_qtys[v_i], 'price', round(v_units[v_i] * v_target / v_subtotal, 2)));
    ELSIF v_qtys[v_i] <> trunc(v_qtys[v_i]) THEN
      -- Fractional quantity (kg, l...): no per-unit cent split possible; one
      -- row at the rounded unit price, total snaps to v_target below.
      v_fractional_absorb := true;
      v_out := v_out || jsonb_build_array(v_line || jsonb_build_object(
        'quantity', v_qtys[v_i], 'price', round(v_needed / v_qtys[v_i], 2)));
    ELSE
      v_cents := round(v_needed * 100)::bigint;
      v_base := v_cents / v_qtys[v_i]::bigint;                       -- integer division (floor, >= 0)
      v_rem := (v_cents - v_base * v_qtys[v_i]::bigint)::integer;    -- 0 .. qty-1 units get +0.01
      IF v_rem > 0 THEN
        v_out := v_out || jsonb_build_array(v_line || jsonb_build_object(
          'quantity', v_rem, 'price', round((v_base + 1)::numeric / 100, 2)));
      END IF;
      IF v_qtys[v_i] - v_rem > 0 THEN
        v_out := v_out || jsonb_build_array(v_line || jsonb_build_object(
          'quantity', v_qtys[v_i] - v_rem, 'price', round(v_base::numeric / 100, 2)));
      END IF;
    END IF;
  END LOOP;

  SELECT COALESCE(sum(round((o->>'price')::numeric * (o->>'quantity')::numeric, 2)), 0)
    INTO v_final_total
  FROM jsonb_array_elements(v_out) AS o;
  v_final_total := round(v_final_total, 2);
  IF v_has_fraction AND abs(v_final_total - v_target) < 1 THEN
    v_final_total := round(v_target, 2);
  END IF;

  -- ── Payment must match the server total exactly ──────────────────────
  IF round(v_cash + v_card + v_transfer + v_debt, 2) <> v_final_total THEN
    RAISE EXCEPTION 'payment_mismatch' USING DETAIL = v_final_total::text;
  END IF;

  v_parts := (v_cash > 0)::integer + (v_card > 0)::integer
           + (v_transfer > 0)::integer + (v_debt > 0)::integer;
  v_payment_method := CASE
    WHEN v_parts > 1 THEN 'Aralash'
    WHEN v_card > 0 THEN 'Karta'
    WHEN v_transfer > 0 THEN 'O''tkazma'
    WHEN v_debt > 0 THEN 'Nasiya'
    ELSE 'Naqd'
  END;

  -- ── Writes ───────────────────────────────────────────────────────────
  INSERT INTO public.transactions (
    company_id, branch_id, customer_id, customer_name, total_amount, date,
    payment_method, status, shift_id, cashier_id, cashier_name,
    gift_amount, manual_discount, source, payment_breakdown, note,
    entered_at, created_at
  ) VALUES (
    v_company_id, v_branch_id, v_customer_id, v_customer_name, v_final_total, v_sale_day,
    v_payment_method, 'completed', NULL, v_uid, NULLIF(v_full_name, ''),
    0, v_subtotal - v_final_total, 'manual',
    jsonb_build_object('cash', v_cash, 'card', v_card, 'transfer', v_transfer, 'debt', v_debt),
    v_note, now(), v_sale_at
  )
  RETURNING id, created_at INTO v_transaction_id, v_created_at;

  INSERT INTO public.transaction_items (
    company_id, transaction_id, product_id, product_name, quantity, price,
    purchase_price, product_size_id, discount_percent, list_price, is_gift
  )
  SELECT v_company_id, v_transaction_id,
         (o->>'product_id')::uuid, o->>'product_name', (o->>'quantity')::numeric,
         (o->>'price')::numeric, (o->>'purchase_price')::numeric,
         (o->>'product_size_id')::uuid, (o->>'discount_pct')::numeric,
         (o->>'list_price')::numeric, false
  FROM jsonb_array_elements(v_out) WITH ORDINALITY AS x(o, ord)
  ORDER BY x.ord;

  INSERT INTO public.stock_out_entries (
    company_id, branch_id, product_id, product_name, category, size, color,
    quantity, sell_price, total_amount, product_size_id,
    customer_id, customer_name, payment_method, date, note, entry_type, created_at, transaction_id
  )
  SELECT v_company_id, v_branch_id,
         (o->>'product_id')::uuid, o->>'product_name', o->>'category', o->>'size', o->>'color',
         (o->>'quantity')::numeric, (o->>'price')::numeric,
         (o->>'price')::numeric * (o->>'quantity')::numeric,
         (o->>'product_size_id')::uuid,
         v_customer_id, v_customer_name, v_payment_method, v_sale_day,
         'Qo''lda sotuv', 'sale', v_sale_at, v_transaction_id
  FROM jsonb_array_elements(v_out) WITH ORDINALITY AS x(o, ord)
  ORDER BY x.ord;

  -- One atomic decrement per distinct row (rows are already locked).
  UPDATE public.product_sizes ps
  SET stock = ps.stock - q.need, updated_at = now()
  FROM (
    SELECT t.id, sum(t.qty)::numeric AS need
    FROM unnest(v_ids, v_qtys) AS t(id, qty)
    GROUP BY t.id
  ) q
  WHERE ps.id = q.id
    AND ps.company_id = v_company_id
    AND ps.branch_id = v_branch_id
    AND (
      ps.stock >= q.need
      OR EXISTS (SELECT 1 FROM public.warehouses w
                 WHERE w.id = ps.warehouse_id
                   AND w.company_id = v_company_id
                   AND w.allow_negative_stock)
    );
  GET DIAGNOSTICS v_updated = ROW_COUNT;
  IF v_updated <> v_distinct THEN
    RAISE EXCEPTION 'insufficient_stock';
  END IF;

  -- Debt: the same row give_nasiya writes for a sale on credit.
  IF v_debt > 0 THEN
    INSERT INTO public.nasiya_transactions (
      company_id, branch_id, customer_id, type, amount, note, related_transaction_id, created_at
    ) VALUES (
      v_company_id, v_branch_id, v_customer_id, 'given', v_debt,
      COALESCE(v_note, 'Qo''lda sotuv'), v_transaction_id, v_sale_at
    );
  END IF;

  -- Loyalty: earned exactly as on a POS sale (server-computed from the total).
  IF v_customer_id IS NOT NULL THEN
    v_loyalty := public.retail_loyalty_earn(v_company_id, v_customer_id, v_transaction_id);
  END IF;

  RETURN jsonb_build_object(
    'transaction_id', v_transaction_id,
    'loyalty_earned', v_loyalty,
    'number', (SELECT t.number FROM public.transactions t
               WHERE t.id = v_transaction_id AND t.company_id = v_company_id),
    'total', v_final_total,
    'subtotal', v_subtotal,
    'discount_amount', v_subtotal - v_final_total,
    'debt_added', v_debt,
    'payment_method', v_payment_method,
    'sale_date', to_char(v_sale_day, 'YYYY-MM-DD'),
    'created_at', v_created_at,
    'branch_id', v_branch_id
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.pos_catalog(p_branch_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_branch uuid;
BEGIN
  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RETURN jsonb_build_object('products', '[]'::jsonb, 'sizes', '[]'::jsonb);
  END IF;

  v_branch := public.resolve_branch_id(p_branch_id);

  RETURN jsonb_build_object(
    -- Products are company-wide (shared catalog): all active ones.
    'products', (
      SELECT coalesce(jsonb_agg(jsonb_build_object(
               'id',        p.id,
               'name',      p.name,
               'sku',       p.sku,
               'category',  p.category,
               'price',     p.price,
               'status',    p.status,
               'image_url', p.image_url,
               'unit',      coalesce(p.unit, 'dona')
             )), '[]'::jsonb)
      FROM public.products p
      WHERE p.company_id = v_company_id
        AND p.status = 'active'
    ),
    -- Every variant row of the branch, including stock = 0.
    'sizes', (
      SELECT coalesce(jsonb_agg(jsonb_build_object(
               'id',                        ps.id,
               'product_id',                ps.product_id,
               'size',                      ps.size,
               'color',                     ps.color,
               'stock',                     ps.stock,
               'purchase_price',            ps.purchase_price,
               'selling_price',             ps.selling_price,
               'sku',                       ps.sku,
               'companion_product_size_id', ps.companion_product_size_id,
               'barcode',                   ps.barcode,
               'allow_negative_stock',      COALESCE((SELECT w.allow_negative_stock
                                                      FROM public.warehouses w
                                                      WHERE w.id = ps.warehouse_id
                                                        AND w.company_id = v_company_id), false)
             )), '[]'::jsonb)
      FROM public.product_sizes ps
      WHERE ps.company_id = v_company_id
        AND ps.branch_id = v_branch
    )
  );
END;
$function$;

DROP FUNCTION IF EXISTS public.update_warehouse(uuid, text, text, uuid, boolean);

CREATE FUNCTION public.update_warehouse(
  p_id uuid,
  p_name text,
  p_type text,
  p_branch_id uuid DEFAULT NULL,
  p_show_in_reports boolean DEFAULT NULL,
  p_allow_negative_stock boolean DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid;
  v_current_branch uuid;
  v_target_branch uuid;
BEGIN
  IF NOT public.has_permission('inventory') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;

  IF p_name IS NULL OR trim(p_name) = '' THEN
    RAISE EXCEPTION 'Warehouse name is required';
  END IF;

  SELECT w.branch_id INTO v_current_branch
  FROM public.warehouses w
  WHERE w.id = p_id AND w.company_id = v_company_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Warehouse not found';
  END IF;

  v_target_branch := v_current_branch;

  IF p_branch_id IS NOT NULL AND p_branch_id <> v_current_branch THEN
    PERFORM public.assert_branch_access(v_current_branch);
    v_target_branch := public.resolve_branch_id(p_branch_id);

    IF v_target_branch <> v_current_branch THEN
      IF EXISTS (SELECT 1 FROM public.product_sizes ps
                 WHERE ps.warehouse_id = p_id AND ps.company_id = v_company_id)
         OR EXISTS (SELECT 1 FROM public.stock_counts sc
                    WHERE sc.warehouse_id = p_id AND sc.company_id = v_company_id)
         OR EXISTS (SELECT 1 FROM public.supplier_returns sr
                    WHERE sr.warehouse_id = p_id AND sr.company_id = v_company_id)
         OR EXISTS (SELECT 1 FROM public.stock_transfers st
                    WHERE st.company_id = v_company_id
                      AND (st.from_warehouse_id = p_id OR st.to_warehouse_id = p_id))
      THEN
        RAISE EXCEPTION 'warehouse_not_empty';
      END IF;
    END IF;
  END IF;

  UPDATE public.warehouses
  SET name = trim(p_name),
      type = COALESCE(p_type, type),
      branch_id = v_target_branch,
      show_in_reports = COALESCE(p_show_in_reports, show_in_reports),
      allow_negative_stock = COALESCE(p_allow_negative_stock, allow_negative_stock)
  WHERE id = p_id AND company_id = v_company_id;
END;
$$;

REVOKE ALL ON FUNCTION public.update_warehouse(uuid, text, text, uuid, boolean, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_warehouse(uuid, text, text, uuid, boolean, boolean) TO authenticated;

NOTIFY pgrst, 'reload schema';
