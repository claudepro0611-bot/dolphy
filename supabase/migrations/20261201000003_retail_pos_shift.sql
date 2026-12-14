-- Retail audit 01.12.2026 — POS, shifts, returns, exchange:
--  * Line totals in whole so'm (retail_line_total = round(price * qty, 0)):
--    sell_cart and components/pos/pricing.ts (mobile app has a copy) agree;
--    return refunds follow the same rounding (a full return = the charged line).
--  * Piece goods (unit not kg / l / m) refuse fractional quantities in sell_cart,
--    returns and manual returns: 'fractional_qty_not_allowed' (DETAIL = product).
--  * Shifts: sell_cart attaches the cashier's open shift when none is sent;
--    settings.retail.requireShift = true refuses a sale without one ('shift_required').
--  * Returns: settings.retail.returnDays (default 30, 0 = no limit) — staff /
--    manager cannot return an older receipt ('return_too_old', DETAIL = days);
--    create_manual_return (no receipt) is owner / admin only ('manual_return_forbidden').
--  * exchange_sale(): return + new sale in one transaction, only the difference is
--    paid / given back (cash or card) or put on the customer's debt; dry_run previews.
--  * shift_summary checked against live: a return taken off the debt part of a
--    mixed sale is already split right (debt part -> debt, rest -> refund method),
--    so it is not redefined here.
-- return_items keeps its signature and becomes a wrapper of retail_return_core.

-- ─── Helpers ───────────────────────────────────────────────────────────────

-- One line's money: whole so'm. Mirrored by components/pos/pricing.ts
-- (lineTotalOf) and the mobile app's copy of it.
CREATE OR REPLACE FUNCTION public.retail_line_total(p_price numeric, p_qty numeric)
 RETURNS numeric
 LANGUAGE sql
 IMMUTABLE
AS $function$
  SELECT round(COALESCE(p_price, 0) * COALESCE(p_qty, 0), 0);
$function$;

-- lib/units.ts isFractionalUnit(): kg / l / m are sold in fractions, the rest in whole units.
CREATE OR REPLACE FUNCTION public.retail_unit_fractional(p_unit text)
 RETURNS boolean
 LANGUAGE sql
 IMMUTABLE
AS $function$
  SELECT COALESCE(p_unit, 'dona') IN ('kg', 'l', 'm', 'm2');
$function$;

-- company_settings.settings.retail.<key> as text (NULL when unset).
CREATE OR REPLACE FUNCTION public.retail_setting(p_company uuid, p_key text)
 RETURNS text
 LANGUAGE sql
 STABLE
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT cs.settings->'retail'->>p_key
  FROM public.company_settings cs
  WHERE cs.company_id = p_company AND p_company = public.get_company_id();
$function$;

-- retail.returnDays: default 30, 0 = no limit.
CREATE OR REPLACE FUNCTION public.retail_return_days(p_company uuid)
 RETURNS integer
 LANGUAGE sql
 STABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT CASE WHEN v ~ '^[0-9]{1,5}$' THEN v::integer ELSE 30 END
  FROM (SELECT public.retail_setting(p_company, 'returnDays') AS v) s;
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

CREATE OR REPLACE FUNCTION public.retail_return_core(p_transaction_id uuid, p_items jsonb, p_reason text, p_refund_method text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_txn_status text;
  v_txn_branch uuid;
  v_return_id uuid;
  v_item jsonb;
  v_transaction_item_id uuid;
  v_quantity numeric;
  v_ti RECORD;
  v_size text;
  v_category text;
  v_refund_amount numeric;
  v_fully_returned boolean;
  v_today date := (now() AT TIME ZONE 'Asia/Tashkent')::date;
  v_txn RECORD;
  v_ret_total numeric;
  v_sale_debt numeric;
  v_prior_credit numeric;
  v_credit numeric;
  v_method text;
  v_ps RECORD;
  v_pool_qty numeric;
  v_pool_pp numeric;
  v_balance numeric;
  v_earned numeric;
  v_reversed numeric;
  v_points numeric;
  v_role text;
  v_sale_date date;
  v_sale_total numeric;
  v_return_days integer;
  v_unit text;
  v_whole boolean;
BEGIN
  IF NOT public.has_permission('pos') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;

  IF p_reason IS NULL OR trim(p_reason) = '' THEN
    RAISE EXCEPTION 'Reason is required';
  END IF;

  IF p_items IS NULL OR jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'No items to return';
  END IF;

  SELECT status, branch_id, date, total_amount INTO v_txn_status, v_txn_branch, v_sale_date, v_sale_total
  FROM public.transactions
  WHERE id = p_transaction_id AND company_id = v_company_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Transaction not found';
  END IF;

  PERFORM public.assert_branch_access(v_txn_branch);

  IF v_txn_status != 'completed' THEN
    RAISE EXCEPTION 'Only a completed transaction can be returned';
  END IF;

  -- Sozlamalar -> retail.returnDays (default 30, 0 = no limit): staff and
  -- managers cannot return a receipt older than that; owner / admin can.
  SELECT u.role INTO v_role FROM public.users u WHERE u.id = auth.uid();
  IF COALESCE(v_role, '') NOT IN ('owner', 'admin') THEN
    v_return_days := public.retail_return_days(v_company_id);
    IF v_return_days > 0 AND v_sale_date < v_today - v_return_days THEN
      RAISE EXCEPTION 'return_too_old' USING DETAIL = v_return_days::text;
    END IF;
  END IF;

  -- Sales saved with whole-so'm line totals (this migration on) refund in
  -- whole so'm too; an older sale with tiyin keeps the 2-decimal refund.
  v_whole := v_sale_total = round(v_sale_total, 0);

  IF p_refund_method IS NOT NULL AND p_refund_method NOT IN ('cash', 'card') THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'refund_method';
  END IF;

  INSERT INTO public.returns (company_id, branch_id, transaction_id, created_by, reason)
  VALUES (v_company_id, v_txn_branch, p_transaction_id, auth.uid(), trim(p_reason))
  RETURNING id INTO v_return_id;

  FOR v_item IN SELECT * FROM jsonb_array_elements(p_items)
  LOOP
    v_transaction_item_id := NULLIF(v_item->>'transaction_item_id', '')::uuid;
    v_quantity := (v_item->>'quantity')::numeric;

    IF v_transaction_item_id IS NULL OR v_quantity IS NULL OR v_quantity <= 0
       OR v_quantity <> round(v_quantity, 3) THEN
      RAISE EXCEPTION 'Invalid return line: %', v_item;
    END IF;

    SELECT id, product_id, product_name, quantity AS sold_quantity,
           returned_quantity, price, product_size_id, purchase_price
    INTO v_ti
    FROM public.transaction_items
    WHERE id = v_transaction_item_id
      AND transaction_id = p_transaction_id
      AND company_id = v_company_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Transaction item not found: %', v_transaction_item_id;
    END IF;

    IF v_ti.product_size_id IS NULL THEN
      RAISE EXCEPTION 'Item % has no recorded variant and cannot be returned', v_ti.product_name;
    END IF;

    IF (v_ti.returned_quantity + v_quantity) > v_ti.sold_quantity THEN
      RAISE EXCEPTION 'Return quantity for % exceeds sold quantity (sold %, already returned %, requested %)',
        v_ti.product_name, v_ti.sold_quantity, v_ti.returned_quantity, v_quantity
        USING ERRCODE = 'P0001';
    END IF;

    -- Refund = this return's share of the line total: what the cumulative
    -- returned quantity is worth minus what was refunded before, so a full
    -- return refunds exactly the charged (whole so'm) line total.
    v_refund_amount := CASE WHEN v_whole
      THEN public.retail_line_total(v_ti.price, v_ti.returned_quantity + v_quantity)
           - public.retail_line_total(v_ti.price, v_ti.returned_quantity)
      ELSE v_ti.price * v_quantity END;

    SELECT ps.size, ps.color, ps.product_id, ps.branch_id, p.category, COALESCE(p.unit, 'dona') AS unit INTO v_ps
    FROM public.product_sizes ps
    JOIN public.products p ON p.id = ps.product_id
    WHERE ps.id = v_ti.product_size_id AND ps.company_id = v_company_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'product_sizes row not found for %', v_ti.product_size_id;
    END IF;
    v_size := v_ps.size;
    v_category := v_ps.category;

    IF v_quantity <> trunc(v_quantity) AND NOT public.retail_unit_fractional(v_ps.unit) THEN
      RAISE EXCEPTION 'fractional_qty_not_allowed' USING DETAIL = v_ti.product_name;
    END IF;

    INSERT INTO public.return_items (
      return_id, transaction_item_id, product_size_id, quantity, refund_amount, unit_cost
    ) VALUES (
      v_return_id, v_transaction_item_id, v_ti.product_size_id, v_quantity, v_refund_amount,
      v_ti.purchase_price
    );

    -- The ledger row carries the sale-time COST in purchase_price (the
    -- refund stays in unit_price / total_amount).
    INSERT INTO public.stock_in_entries (
      company_id, product_id, product_name, category, size, color,
      quantity, unit_price, purchase_price, total_amount, date, note,
      entry_type, product_size_id, return_id
    ) VALUES (
      v_company_id, v_ti.product_id, v_ti.product_name, v_category, v_size, v_ps.color,
      v_quantity, v_ti.price, COALESCE(v_ti.purchase_price, 0), v_refund_amount, v_today,
      trim(p_reason), 'return', v_ti.product_size_id, v_return_id
    );

    -- Goods come back at the cost they left with, re-averaged into the
    -- branch cost pool (variant x branch).
    IF v_ti.purchase_price IS NOT NULL THEN
      PERFORM public.retail_cost_lock(v_company_id, v_ps.product_id, v_ps.size, v_ps.color, v_ps.branch_id);
      SELECT COALESCE(sum(GREATEST(ps.stock, 0)), 0), max(ps.purchase_price)
        INTO v_pool_qty, v_pool_pp
      FROM public.product_sizes ps
      WHERE ps.company_id = v_company_id AND ps.product_id = v_ps.product_id
        AND ps.size = v_ps.size AND ps.color = v_ps.color AND ps.branch_id = v_ps.branch_id;
      UPDATE public.product_sizes ps
      SET purchase_price = CASE
            WHEN v_pool_qty > 0 AND v_pool_pp IS NOT NULL
              THEN round((v_pool_qty * v_pool_pp + v_quantity * v_ti.purchase_price) / (v_pool_qty + v_quantity), 2)
            ELSE v_ti.purchase_price END,
          updated_at = now()
      WHERE ps.company_id = v_company_id AND ps.product_id = v_ps.product_id
        AND ps.size = v_ps.size AND ps.color = v_ps.color AND ps.branch_id = v_ps.branch_id;
    END IF;

    UPDATE public.product_sizes
    SET stock = stock + v_quantity, updated_at = now()
    WHERE id = v_ti.product_size_id AND company_id = v_company_id;

    UPDATE public.transaction_items
    SET returned_quantity = returned_quantity + v_quantity
    WHERE id = v_transaction_item_id;
  END LOOP;

  SELECT NOT EXISTS (
    SELECT 1 FROM public.transaction_items
    WHERE transaction_id = p_transaction_id AND returned_quantity < quantity
  ) INTO v_fully_returned;

  IF v_fully_returned THEN
    UPDATE public.transactions SET status = 'cancelled' WHERE id = p_transaction_id;
  END IF;

  -- Refund: first off the sale's unpaid (debt) part, the rest in money by
  -- the sale's payment method. Debt part = payment_breakdown.debt (manual
  -- sales) or the whole total for a breakdown-less 'Nasiya' sale.
  SELECT t.customer_id, t.branch_id, t.payment_method, t.payment_breakdown, t.total_amount
    INTO v_txn
  FROM public.transactions t WHERE t.id = p_transaction_id;

  SELECT COALESCE(sum(refund_amount), 0) INTO v_ret_total
  FROM public.return_items WHERE return_id = v_return_id;

  v_sale_debt := CASE
    WHEN v_txn.payment_breakdown IS NOT NULL
      THEN COALESCE(NULLIF(v_txn.payment_breakdown->>'debt', '')::numeric, 0)
    WHEN v_txn.payment_method = 'Nasiya' THEN v_txn.total_amount
    ELSE 0 END;

  SELECT COALESCE(sum(n.amount), 0) INTO v_prior_credit
  FROM public.nasiya_transactions n
  JOIN public.returns r ON r.id = n.return_id
  WHERE r.transaction_id = p_transaction_id AND r.id <> v_return_id
    AND n.type = 'repaid' AND n.status = 'posted';

  -- Credit only what the buyer still owes: never more than the sale's
  -- unpaid part AND never more than the customer's current debt, so a
  -- return of an already repaid debt sale cannot create an advance. The
  -- rest is refunded in money.
  v_balance := 0;
  IF v_txn.customer_id IS NOT NULL THEN
    PERFORM 1 FROM public.customers c
    WHERE c.id = v_txn.customer_id AND c.company_id = v_company_id
    FOR NO KEY UPDATE;
    SELECT COALESCE(SUM(CASE WHEN n.type = 'given' THEN n.amount WHEN n.type = 'repaid' THEN -n.amount END), 0)
      INTO v_balance
    FROM public.nasiya_transactions n
    WHERE n.company_id = v_company_id AND n.customer_id = v_txn.customer_id
      AND n.status = 'posted';
  END IF;

  v_credit := CASE WHEN v_txn.customer_id IS NULL THEN 0
                   ELSE LEAST(v_ret_total, GREATEST(v_sale_debt - v_prior_credit, 0), GREATEST(v_balance, 0)) END;

  IF v_credit > 0 THEN
    INSERT INTO public.nasiya_transactions (
      company_id, branch_id, customer_id, type, amount, note, related_transaction_id,
      payment_method, status, entered_at, created_by, created_at, return_id
    ) VALUES (
      v_company_id, v_txn.branch_id, v_txn.customer_id, 'repaid', v_credit,
      'Qaytarish: ' || trim(p_reason), p_transaction_id,
      NULL, 'posted', now(), auth.uid(), now(), v_return_id
    );
  END IF;

  IF v_credit >= v_ret_total THEN
    v_method := 'credit';
  ELSIF p_refund_method IS NOT NULL THEN
    -- Exchange: the money part goes back the way the difference is settled.
    v_method := p_refund_method;
  ELSIF v_txn.payment_breakdown IS NOT NULL THEN
    SELECT k INTO v_method
    FROM (VALUES (1, 'cash'), (2, 'card'), (3, 'transfer')) AS m(o, k)
    -- POS split sales also carry click / payme (card-type money).
    ORDER BY COALESCE(NULLIF(v_txn.payment_breakdown->>k, '')::numeric, 0)
             + CASE WHEN k = 'card' THEN COALESCE(NULLIF(v_txn.payment_breakdown->>'click', '')::numeric, 0)
                                       + COALESCE(NULLIF(v_txn.payment_breakdown->>'payme', '')::numeric, 0)
                    ELSE 0 END DESC, o
    LIMIT 1;
  ELSIF v_txn.payment_method = 'Nasiya' THEN
    v_method := 'cash';
  ELSE
    v_method := public.retail_cash_method(v_txn.payment_method);
  END IF;

  UPDATE public.returns SET refund_method = v_method WHERE id = v_return_id;

  -- Loyalty earned on the returned part goes back (pro-rata to the sale
  -- total), capped at what was earned and at the current balance.
  IF v_txn.customer_id IS NOT NULL AND v_txn.total_amount > 0 THEN
    SELECT COALESCE(sum(l.amount) FILTER (WHERE l.type = 'earn'), 0),
           COALESCE(sum(l.amount) FILTER (WHERE l.type = 'redeem' AND l.note LIKE 'return:%'), 0)
      INTO v_earned, v_reversed
    FROM public.loyalty_transactions l
    WHERE l.company_id = v_company_id AND l.transaction_id = p_transaction_id
      AND l.customer_id = v_txn.customer_id;
    v_points := LEAST(round(v_earned * v_ret_total / v_txn.total_amount, 2), v_earned - v_reversed);
    IF v_points > 0 THEN
      PERFORM public.retail_loyalty_reverse(v_company_id, v_txn.customer_id, p_transaction_id, v_return_id, v_points);
    END IF;
  END IF;

  RETURN v_return_id;
END;
$function$;

CREATE OR REPLACE FUNCTION public.return_items(p_transaction_id uuid, p_items jsonb, p_reason text)
 RETURNS uuid
 LANGUAGE sql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT public.retail_return_core(p_transaction_id, p_items, p_reason, NULL);
$function$;

CREATE OR REPLACE FUNCTION public.create_manual_return(p_data jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  c_uuid_re constant text := '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
  c_money_re constant text := '^[0-9]{1,12}(\.[0-9]{1,6})?$';
  c_max_money constant numeric := 99999999999;     -- per price
  c_max_total constant numeric := 999999999999;    -- numeric(14,2) headroom
  c_default_reason constant text := 'Qo''lda qaytarish';
  v_company_id uuid;
  v_uid uuid := auth.uid();
  v_role text;
  v_status text;
  v_business_type text;
  v_is_admin boolean;
  v_txt text;
  v_today date;
  v_ret_at timestamptz;
  v_ret_day date;
  v_back_days integer;
  v_branch_id uuid;
  v_customer_id uuid;
  v_customer_branch uuid;
  v_reason text;
  v_note text;
  v_refund_method text;
  v_item jsonb;
  v_n integer;
  v_ids uuid[] := '{}';
  v_qtys numeric[] := '{}';
  v_prices numeric[] := '{}';
  v_r record;
  v_distinct integer := 0;
  v_updated integer;
  v_total numeric := 0;
  v_balance numeric;
  v_return_id uuid;
  v_created_at timestamptz;
  v_points numeric := 0;
  v_reversed numeric := 0;
BEGIN
  -- ── Caller, company, permission ──────────────────────────────────────
  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;

  SELECT u.role, u.status, COALESCE(c.business_type, 'retail')
    INTO v_role, v_status, v_business_type
  FROM public.users u
  JOIN public.companies c ON c.id = u.company_id
  WHERE u.id = v_uid AND u.company_id = v_company_id;

  IF NOT FOUND OR v_status IS DISTINCT FROM 'active' OR NOT public.retail_enabled() THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  v_is_admin := v_role IN ('owner', 'admin');
  -- Audit 01.12.2026: a return without a receipt (cash out of the till with
  -- nothing to check it against) is for the owner / admin only.
  IF NOT v_is_admin THEN
    RAISE EXCEPTION 'manual_return_forbidden';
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

  v_reason := NULLIF(btrim(p_data->>'reason'), '');
  IF length(v_reason) > 500 THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'reason';
  END IF;

  v_note := NULLIF(btrim(p_data->>'note'), '');
  IF length(v_note) > 1000 THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'note';
  END IF;

  IF p_data ? 'refund_method' AND jsonb_typeof(p_data->'refund_method') <> 'null' THEN
    v_refund_method := p_data->>'refund_method';
    IF jsonb_typeof(p_data->'refund_method') <> 'string'
       OR v_refund_method NOT IN ('cash', 'card', 'transfer', 'credit') THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'refund_method';
    END IF;
  END IF;
  IF v_customer_id IS NOT NULL THEN
    -- Owner decision: a customer's return is credited to the balance.
    IF v_refund_method IS NOT NULL AND v_refund_method <> 'credit' THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'refund_method';
    END IF;
    v_refund_method := 'credit';
    IF NOT v_is_admin AND NOT public.has_permission('nasiya') THEN
      RAISE EXCEPTION 'credit_forbidden';
    END IF;
  ELSE
    IF v_refund_method = 'credit' THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'refund_method';
    END IF;
    v_refund_method := COALESCE(v_refund_method, 'cash');
  END IF;

  -- ── Return date (business day = Asia/Tashkent, as create_manual_sale) ─
  v_today := (now() AT TIME ZONE 'Asia/Tashkent')::date;
  v_txt := NULLIF(btrim(p_data->>'date'), '');
  IF v_txt IS NULL THEN
    v_ret_at := now();
  ELSE
    BEGIN
      IF v_txt ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN
        v_ret_day := v_txt::date;
        v_ret_at := CASE WHEN v_ret_day = v_today THEN now()
                         ELSE (v_ret_day + time '12:00') AT TIME ZONE 'Asia/Tashkent' END;
      ELSE
        v_ret_at := v_txt::timestamptz;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'date';
    END;
    IF v_ret_at IS NULL OR NOT isfinite(v_ret_at) THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'date';
    END IF;
  END IF;
  v_ret_day := (v_ret_at AT TIME ZONE 'Asia/Tashkent')::date;

  v_back_days := CASE WHEN v_is_admin THEN 31 ELSE 1 END;
  IF v_ret_day < v_today - v_back_days THEN
    RAISE EXCEPTION 'return_date_out_of_range' USING DETAIL = 'too_old';
  END IF;
  IF v_ret_day > v_today + 1 THEN
    RAISE EXCEPTION 'return_date_out_of_range' USING DETAIL = 'future';
  END IF;

  -- ── Branch ('branch_forbidden' / 'no_default_branch' from the helper) ─
  v_branch_id := public.resolve_branch_id(v_branch_id);

  -- ── Customer (locked first, as sell_cart / create_manual_sale) ───────
  IF v_customer_id IS NOT NULL THEN
    SELECT c.branch_id INTO v_customer_branch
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

  -- ── Lines: parse ─────────────────────────────────────────────────────
  IF jsonb_typeof(p_data->'lines') IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'lines';
  END IF;
  v_n := jsonb_array_length(p_data->'lines');
  IF v_n = 0 OR v_n > 200 THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'lines';
  END IF;

  FOR v_item IN SELECT value FROM jsonb_array_elements(p_data->'lines')
  LOOP
    IF jsonb_typeof(v_item) IS DISTINCT FROM 'object' THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'lines';
    END IF;

    v_txt := btrim(v_item->>'size_id');
    IF v_txt IS NULL OR v_txt !~ c_uuid_re THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'size_id';
    END IF;
    v_ids := v_ids || v_txt::uuid;

    v_txt := replace(btrim(v_item->>'quantity'), ',', '.');
    IF v_txt IS NULL OR v_txt !~ '^[0-9]{1,7}(\.[0-9]{1,3})?$' OR v_txt::numeric <= 0 OR v_txt::numeric > 1000000 THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'quantity';
    END IF;
    v_qtys := v_qtys || v_txt::numeric;

    v_txt := btrim(v_item->>'price');
    IF v_txt IS NULL OR v_txt !~ c_money_re OR v_txt::numeric > c_max_money THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'price';
    END IF;
    v_prices := v_prices || round(v_txt::numeric, 2);
  END LOOP;

  -- ── Rows: lock (stable id order), then validate every distinct row ───
  PERFORM 1
  FROM public.product_sizes ps
  WHERE ps.company_id = v_company_id
    AND ps.id = ANY (v_ids)
  ORDER BY ps.id
  FOR UPDATE;

  FOR v_r IN
    SELECT q.id, ps.id AS ps_id, ps.branch_id
    FROM (
      SELECT t.id, min(t.ord) AS ord
      FROM unnest(v_ids) WITH ORDINALITY AS t(id, ord)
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
  END LOOP;

  -- Piece goods come back in whole units (only kg / l / m are fractional).
  SELECT p.name INTO v_txt
  FROM unnest(v_ids, v_qtys) AS t(id, qty)
  JOIN public.product_sizes ps ON ps.id = t.id AND ps.company_id = v_company_id
  JOIN public.products p ON p.id = ps.product_id
  WHERE t.qty <> trunc(t.qty) AND NOT public.retail_unit_fractional(COALESCE(p.unit, 'dona'))
  LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'fractional_qty_not_allowed' USING DETAIL = v_txt;
  END IF;

  -- Cashiers refund at most the shelf price (admins may correct freely).
  IF NOT v_is_admin AND EXISTS (
    SELECT 1 FROM unnest(v_ids, v_prices) AS t(id, price)
    JOIN public.product_sizes ps ON ps.id = t.id AND ps.company_id = v_company_id
    WHERE t.price > COALESCE(ps.selling_price, 0) + 0.01
  ) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'return_price_above_sale';
  END IF;

  SELECT COALESCE(sum(round(t.price * t.qty, 2)), 0) INTO v_total
  FROM unnest(v_prices, v_qtys) AS t(price, qty);
  IF v_total > c_max_total THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'lines';
  END IF;

  -- ── Writes ───────────────────────────────────────────────────────────
  INSERT INTO public.returns (
    company_id, branch_id, transaction_id, created_by, reason, created_at,
    source, customer_id, note, refund_method, entered_at
  ) VALUES (
    v_company_id, v_branch_id, NULL, v_uid, COALESCE(v_reason, c_default_reason), v_ret_at,
    'manual', v_customer_id, v_note, v_refund_method, now()
  )
  RETURNING id, created_at INTO v_return_id, v_created_at;

  INSERT INTO public.return_items (return_id, transaction_item_id, product_size_id, quantity, refund_amount, unit_cost)
  SELECT v_return_id, NULL, t.id, t.qty, round(t.price * t.qty, 2), COALESCE(ps.purchase_price, 0)
  FROM unnest(v_ids, v_qtys, v_prices) WITH ORDINALITY AS t(id, qty, price, ord)
  JOIN public.product_sizes ps ON ps.id = t.id AND ps.company_id = v_company_id
  ORDER BY t.ord;

  INSERT INTO public.stock_in_entries (
    company_id, branch_id, product_id, product_name, category, size, color,
    quantity, unit_price, purchase_price, selling_price, total_amount, date, note,
    entry_type, product_size_id, created_at, return_id
  )
  SELECT v_company_id, v_branch_id, ps.product_id, p.name, p.category, ps.size, ps.color,
         t.qty, t.price, COALESCE(ps.purchase_price, 0), t.price, round(t.price * t.qty, 2), v_ret_day,
         COALESCE(v_reason, c_default_reason), 'return', t.id, v_ret_at, v_return_id
  FROM unnest(v_ids, v_qtys, v_prices) WITH ORDINALITY AS t(id, qty, price, ord)
  JOIN public.product_sizes ps ON ps.id = t.id AND ps.company_id = v_company_id
  JOIN public.products p ON p.id = ps.product_id AND p.company_id = v_company_id
  ORDER BY t.ord;

  -- One atomic increment per distinct row (rows are already locked).
  UPDATE public.product_sizes ps
  SET stock = ps.stock + q.need, updated_at = now()
  FROM (
    SELECT t.id, sum(t.qty)::numeric AS need
    FROM unnest(v_ids, v_qtys) AS t(id, qty)
    GROUP BY t.id
  ) q
  WHERE ps.id = q.id
    AND ps.company_id = v_company_id
    AND ps.branch_id = v_branch_id;
  GET DIAGNOSTICS v_updated = ROW_COUNT;
  IF v_updated <> v_distinct THEN
    RAISE EXCEPTION 'product_size_not_found';
  END IF;

  -- ── Customer credit (balance read under the customer row lock) ───────
  IF v_customer_id IS NOT NULL THEN
    SELECT COALESCE(SUM(CASE WHEN n.type = 'given' THEN n.amount WHEN n.type = 'repaid' THEN -n.amount END), 0)
      INTO v_balance
    FROM public.nasiya_transactions n
    WHERE n.company_id = v_company_id AND n.customer_id = v_customer_id
      AND n.status = 'posted';

    IF v_total > 0 THEN
      INSERT INTO public.nasiya_transactions (
        company_id, branch_id, customer_id, type, amount, note,
        payment_method, status, entered_at, created_by, created_at, return_id
      ) VALUES (
        v_company_id, v_branch_id, v_customer_id, 'repaid', v_total,
        'Qaytarish' || COALESCE(': ' || v_reason, ''),
        NULL, 'posted', now(), v_uid, v_ret_at, v_return_id
      );
    END IF;
  END IF;

  -- Loyalty: the points this amount would have earned go back (no sale
  -- link, so computed from the refund), capped at the current balance.
  IF v_customer_id IS NOT NULL AND v_total > 0 THEN
    v_points := COALESCE(public.retail_loyalty_points(v_company_id, v_total), 0);
    IF v_points > 0 THEN
      v_reversed := public.retail_loyalty_reverse(v_company_id, v_customer_id, NULL, v_return_id, v_points);
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'id', v_return_id,
    'loyalty_reversed', v_reversed,
    'loyalty_shortfall', v_points - v_reversed,
    'number', (SELECT r.number FROM public.returns r
               WHERE r.id = v_return_id AND r.company_id = v_company_id),
    'total', v_total,
    'return_date', to_char(v_ret_day, 'YYYY-MM-DD'),
    'created_at', v_created_at,
    'branch_id', v_branch_id,
    'customer_id', v_customer_id,
    'refund_method', v_refund_method,
    'balance_before', v_balance,
    'balance_after', CASE WHEN v_customer_id IS NOT NULL THEN v_balance - v_total END
  );
END;
$function$;

-- Exchange (almashtirish): return lines of a receipt and sell new goods in ONE
-- transaction. The return goes through retail_return_core (same checks: return
-- window, units, debt credit first), the new sale through sell_cart (same
-- pricing, stock, shift, idempotency by client_ref). Then the new sale's
-- payment is set so that only the difference moves:
--   R = refund, C = part of it credited to the old sale's debt, S = new sale.
--   diff = S - R
--   diff >= 0: debt part = C (+ diff when difference_to_debt), rest of S in money
--   diff <  0: debt part = least(C, S), rest of S in money; the refund's money
--              part exceeds it, so the customer gets |diff| back
-- The money part and the refund's money part use the same method (cash / card),
-- so the Z-report nets to exactly the difference.
-- p_payment: { method: 'cash'|'card', difference_to_debt: bool, reason, note,
--              client_ref, dry_run: bool }
-- dry_run: everything is done and rolled back, the result is returned (preview).
CREATE OR REPLACE FUNCTION public.exchange_sale(p_transaction_id uuid, p_return_items jsonb, p_new_items jsonb, p_payment jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_method text;
  v_to_debt boolean;
  v_dry boolean;
  v_client_ref text;
  v_reason text;
  v_existing uuid;
  v_txn record;
  v_return_id uuid;
  v_sale_id uuid;
  v_refund numeric;
  v_credit numeric;
  v_sale_total numeric;
  v_diff numeric;
  v_debt_part numeric;
  v_money_part numeric;
  v_items jsonb;
  v_item jsonb;
  v_role text;
  v_created_at timestamptz;
  v_number integer;
  v_ret_number integer;
  v_result jsonb;
  v_detail text;
BEGIN
  IF NOT public.has_permission('pos') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;

  v_method := COALESCE(NULLIF(p_payment->>'method', ''), 'cash');
  IF v_method NOT IN ('cash', 'card') THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'method';
  END IF;
  v_to_debt := COALESCE((p_payment->>'difference_to_debt')::boolean, false);
  v_dry := COALESCE((p_payment->>'dry_run')::boolean, false);
  v_reason := COALESCE(left(NULLIF(btrim(p_payment->>'reason'), ''), 500), 'Almashtirish');
  v_client_ref := left(NULLIF(btrim(COALESCE(p_payment->>'client_ref', '')), ''), 64);

  IF p_return_items IS NULL OR jsonb_typeof(p_return_items) <> 'array' OR jsonb_array_length(p_return_items) = 0 THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'return_items';
  END IF;
  IF p_new_items IS NULL OR jsonb_typeof(p_new_items) <> 'array' OR jsonb_array_length(p_new_items) = 0 THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'new_items';
  END IF;

  -- Same request again (lost response): the exchange already made.
  IF v_client_ref IS NOT NULL AND NOT v_dry THEN
    SELECT t.id INTO v_existing FROM public.transactions t
    WHERE t.company_id = v_company_id AND t.client_ref = v_client_ref;
    IF FOUND THEN
      RETURN jsonb_build_object('sale_id', v_existing, 'replay', true);
    END IF;
  END IF;

  -- New goods: paid lines only (no gifts in an exchange).
  v_items := '[]'::jsonb;
  FOR v_item IN SELECT value FROM jsonb_array_elements(p_new_items)
  LOOP
    v_items := v_items || jsonb_build_array(jsonb_build_object(
      'product_size_id', v_item->>'product_size_id',
      'quantity', v_item->>'quantity',
      'is_gift', false));
  END LOOP;

  BEGIN
    SELECT t.id, t.customer_id, t.customer_name, t.branch_id, t.number INTO v_txn
    FROM public.transactions t
    WHERE t.id = p_transaction_id AND t.company_id = v_company_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Transaction not found';
    END IF;

    v_return_id := public.retail_return_core(p_transaction_id, p_return_items, v_reason, v_method);

    SELECT COALESCE(sum(ri.refund_amount), 0) INTO v_refund FROM public.return_items ri WHERE ri.return_id = v_return_id;
    SELECT COALESCE(sum(n.amount), 0) INTO v_credit FROM public.nasiya_transactions n
    WHERE n.return_id = v_return_id AND n.type = 'repaid' AND n.status = 'posted';

    v_sale_id := public.sell_cart(v_items, v_txn.customer_id, jsonb_build_object(
      'payment_method', CASE WHEN v_method = 'card' THEN 'Karta' ELSE 'Naqd' END,
      'customer_name', v_txn.customer_name,
      'branch_id', v_txn.branch_id,
      'note', left(COALESCE(NULLIF(btrim(p_payment->>'note'), ''), 'Almashtirish')
                   || COALESCE(' (#' || v_txn.number || ')', ''), 500),
      'client_ref', CASE WHEN v_dry THEN NULL ELSE v_client_ref END));

    SELECT t.total_amount, t.created_at, t.number INTO v_sale_total, v_created_at, v_number
    FROM public.transactions t WHERE t.id = v_sale_id;

    v_diff := v_sale_total - v_refund;
    IF v_diff >= 0 THEN
      v_debt_part := v_credit + CASE WHEN v_to_debt THEN v_diff ELSE 0 END;
    ELSE
      v_debt_part := LEAST(v_credit, v_sale_total);
    END IF;
    v_money_part := v_sale_total - v_debt_part;

    IF v_to_debt AND v_diff > 0 THEN
      IF v_txn.customer_id IS NULL THEN
        RAISE EXCEPTION 'customer_required_for_debt';
      END IF;
      SELECT u.role INTO v_role FROM public.users u WHERE u.id = auth.uid();
      IF COALESCE(v_role, '') NOT IN ('owner', 'admin') AND NOT public.has_permission('nasiya') THEN
        RAISE EXCEPTION 'debt_forbidden';
      END IF;
    END IF;

    IF v_debt_part > 0 THEN
      UPDATE public.transactions
      SET payment_method = CASE WHEN v_money_part > 0 THEN 'Aralash' ELSE 'Nasiya' END,
          payment_breakdown = jsonb_build_object(
            'cash', CASE WHEN v_method = 'cash' THEN v_money_part ELSE 0 END,
            'card', CASE WHEN v_method = 'card' THEN v_money_part ELSE 0 END,
            'click', 0, 'payme', 0, 'transfer', 0, 'debt', v_debt_part)
      WHERE id = v_sale_id AND company_id = v_company_id;
      UPDATE public.stock_out_entries
      SET payment_method = CASE WHEN v_money_part > 0 THEN 'Aralash' ELSE 'Nasiya' END
      WHERE transaction_id = v_sale_id AND company_id = v_company_id;
      INSERT INTO public.nasiya_transactions (
        company_id, branch_id, customer_id, type, amount, note, related_transaction_id,
        status, entered_at, created_by, created_at
      ) VALUES (
        v_company_id, v_txn.branch_id, v_txn.customer_id, 'given', v_debt_part,
        'Almashtirish', v_sale_id, 'posted', now(), auth.uid(), v_created_at
      );
    END IF;

    SELECT r.number INTO v_ret_number FROM public.returns r WHERE r.id = v_return_id;
    UPDATE public.returns
    SET note = left(COALESCE(note || ' · ', '') || 'Almashtirish: sotuv' || COALESCE(' #' || v_number, ''), 1000)
    WHERE id = v_return_id;

    v_result := jsonb_build_object(
      'return_id', v_return_id,
      'return_number', v_ret_number,
      'sale_id', v_sale_id,
      'sale_number', v_number,
      'refund_total', v_refund,
      'credit', v_credit,
      'sale_total', v_sale_total,
      'debt_part', v_debt_part,
      'money_part', v_money_part,
      -- > 0: the customer pays this much; < 0: the customer gets it back.
      'difference', v_money_part - (v_refund - v_credit),
      'debt_change', v_debt_part - v_credit,
      'method', v_method,
      'dry_run', v_dry);

    IF v_dry THEN
      RAISE EXCEPTION 'exchange_preview' USING DETAIL = v_result::text;
    END IF;
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS v_detail = PG_EXCEPTION_DETAIL;
    IF SQLERRM = 'exchange_preview' THEN
      RETURN v_detail::jsonb;
    END IF;
    RAISE;
  END;

  RETURN v_result;
END;
$function$;

REVOKE ALL ON FUNCTION public.retail_return_core(uuid, jsonb, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.retail_setting(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.retail_setting(uuid, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.retail_line_total(numeric, numeric) TO authenticated;
GRANT EXECUTE ON FUNCTION public.retail_unit_fractional(text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.retail_return_days(uuid) TO authenticated;
REVOKE ALL ON FUNCTION public.exchange_sale(uuid, jsonb, jsonb, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.exchange_sale(uuid, jsonb, jsonb, jsonb) TO authenticated;
