-- Retail: edit / delete of sales, returns, customer payments, customers;
-- POS split payment + nasiya (sell_cart parts); stock count document date.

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

  -- Sale day (Asia/Tashkent) and cashier come from the server, with the
  -- same back-dating window as create_manual_sale: owner/admin 31 days,
  -- others 1 day, at most 1 day ahead.
  SELECT u.role, u.full_name INTO v_me_role, v_me_name FROM public.users u WHERE u.id = auth.uid();
  v_sale_day := COALESCE(NULLIF(p_payment->>'date', '')::date, v_today);
  v_back_days := CASE WHEN v_me_role IN ('owner', 'admin') THEN 31 ELSE 1 END;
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

  -- Manual discount: no role limit, only "not more than the paid total".
  IF v_manual_discount > v_total_amount THEN
    RAISE EXCEPTION 'discount_exceeds_total';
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
    payment_method, status, shift_id, cashier_id, cashier_name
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
    COALESCE(NULLIF(v_me_name, ''), p_payment->>'cashier_name')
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
      customer_id, customer_name, payment_method, date, note, entry_type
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
      'sale'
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

CREATE OR REPLACE FUNCTION public.return_items(p_transaction_id uuid, p_items jsonb, p_reason text)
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

  SELECT status, branch_id INTO v_txn_status, v_txn_branch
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

    v_refund_amount := v_ti.price * v_quantity;

    SELECT ps.size, ps.color, ps.product_id, ps.branch_id, p.category INTO v_ps
    FROM public.product_sizes ps
    JOIN public.products p ON p.id = ps.product_id
    WHERE ps.id = v_ti.product_size_id AND ps.company_id = v_company_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'product_sizes row not found for %', v_ti.product_size_id;
    END IF;
    v_size := v_ps.size;
    v_category := v_ps.category;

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
      entry_type, product_size_id
    ) VALUES (
      v_company_id, v_ti.product_id, v_ti.product_name, v_category, v_size, v_ps.color,
      v_quantity, v_ti.price, COALESCE(v_ti.purchase_price, 0), v_ti.price * v_quantity, v_today,
      trim(p_reason), 'return', v_ti.product_size_id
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

CREATE OR REPLACE FUNCTION public.shift_summary(p_shift_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_shift record;
  v_out jsonb;
BEGIN
  SELECT s.id, s.started_at, s.ended_at, s.cashier_id INTO v_shift
  FROM shifts s WHERE s.id = p_shift_id AND s.company_id = public.get_company_id();
  IF NOT FOUND THEN
    RAISE EXCEPTION 'shift_not_found';
  END IF;

  WITH sales AS (
    SELECT t.status, t.net_amount, t.total_amount, t.payment_breakdown,
           CASE WHEN t.payment_method IN ('Naqd', 'cash') THEN 'cash'
                WHEN t.payment_method IN ('Karta', 'card') THEN 'card'
                WHEN t.payment_method = 'Click' THEN 'click'
                WHEN t.payment_method = 'Payme' THEN 'payme'
                ELSE 'other' END AS m
    FROM transactions_net t WHERE t.shift_id = p_shift_id
  ), sales_m AS (
    -- Single-method sales by payment_method; POS split sales by their
    -- payment_breakdown, scaled to the net (after-return) amount. The debt
    -- part is not money: it is reported separately (debtAmount).
    SELECT s.m, s.net_amount AS amt FROM sales s WHERE s.payment_breakdown IS NULL
    UNION ALL
    SELECT CASE WHEN k IN ('cash', 'card', 'click', 'payme', 'debt') THEN k ELSE 'other' END,
           COALESCE(NULLIF(s.payment_breakdown->>k, '')::numeric, 0)
             * CASE WHEN s.total_amount > 0 THEN s.net_amount / s.total_amount ELSE 0 END
    FROM sales s CROSS JOIN unnest(ARRAY['cash', 'card', 'click', 'payme', 'transfer', 'debt']) AS k
    WHERE s.payment_breakdown IS NOT NULL
  ), other_refunds AS (
    -- Money paid out by this cashier during the shift: returns of sales from
    -- other shifts and manual returns (no sale link). The part written off
    -- the buyer's debt is not money.
    SELECT CASE
             WHEN COALESCE(r.refund_method, public.retail_cash_method(t.payment_method)) = 'cash' THEN 'cash'
             WHEN t.payment_method = 'Click' THEN 'click'
             WHEN t.payment_method = 'Payme' THEN 'payme'
             WHEN COALESCE(r.refund_method, public.retail_cash_method(t.payment_method)) = 'card' THEN 'card'
             ELSE 'other' END AS m,
           (SELECT COALESCE(sum(ri.refund_amount), 0) FROM return_items ri WHERE ri.return_id = r.id)
         - (SELECT COALESCE(sum(n.amount), 0) FROM nasiya_transactions n
            WHERE n.return_id = r.id AND n.type = 'repaid' AND n.status = 'posted') AS amt
    FROM returns r LEFT JOIN transactions t ON t.id = r.transaction_id
    WHERE r.company_id = public.get_company_id()
      AND r.created_by = v_shift.cashier_id
      AND r.created_at >= v_shift.started_at
      AND r.created_at <= COALESCE(v_shift.ended_at, now())
      AND ((r.transaction_id IS NULL AND r.source = 'manual')
           OR (t.id IS NOT NULL AND t.shift_id IS DISTINCT FROM p_shift_id))
      AND COALESCE(r.refund_method, 'cash') <> 'credit'
  ), per AS (
    SELECT m, sum(amt) AS amt FROM sales_m GROUP BY m
    UNION ALL
    SELECT m, -sum(amt) FROM other_refunds GROUP BY m
  )
  SELECT jsonb_build_object(
    'totalSales', (SELECT count(*) FROM sales WHERE status = 'completed'),
    'totalAmount', (SELECT COALESCE(sum(amt), 0) FROM per),
    'cashAmount', (SELECT COALESCE(sum(amt), 0) FROM per WHERE m = 'cash'),
    'cardAmount', (SELECT COALESCE(sum(amt), 0) FROM per WHERE m = 'card'),
    'clickAmount', (SELECT COALESCE(sum(amt), 0) FROM per WHERE m = 'click'),
    'paymeAmount', (SELECT COALESCE(sum(amt), 0) FROM per WHERE m = 'payme'),
    'otherAmount', (SELECT COALESCE(sum(amt), 0) FROM per WHERE m = 'other'),
    'debtAmount', (SELECT COALESCE(sum(amt), 0) FROM per WHERE m = 'debt')
  ) INTO v_out;
  RETURN v_out;
END;
$function$;


CREATE OR REPLACE FUNCTION public.retail_cash_moves(p_from date DEFAULT NULL::date, p_to date DEFAULT NULL::date, p_branch_id uuid DEFAULT NULL::uuid)
 RETURNS TABLE(day date, at timestamp with time zone, kind text, method text, amount numeric, doc_no integer, counterparty text, note text, ref_id uuid)
 LANGUAGE sql
 STABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT x.* FROM (
    -- Sales: paid part only.
    SELECT t.date, t.created_at, 'sale'::text, m.method, m.amt, t.number, t.customer_name, t.note, t.id
    FROM public.transactions t
    CROSS JOIN LATERAL (
      -- click / payme (POS split sales) are card-type money.
      SELECT CASE WHEN k.key IN ('click', 'payme') THEN 'card' ELSE k.key END AS method,
             COALESCE(NULLIF(t.payment_breakdown->>k.key, ''), '0')::numeric AS amt
      FROM unnest(ARRAY['cash', 'card', 'click', 'payme', 'transfer']) AS k(key)
      WHERE t.payment_breakdown IS NOT NULL
      UNION ALL
      SELECT public.retail_cash_method(t.payment_method), t.total_amount
      WHERE t.payment_breakdown IS NULL AND t.payment_method IS DISTINCT FROM 'Nasiya'
    ) m
    -- A sale is 'cancelled' only by a full return (return_items); its money
    -- still came in on the sale day and goes out as a refund on the return
    -- day, so cancelled sales stay in the ledger.
    WHERE m.amt > 0
      AND (p_branch_id IS NULL OR t.branch_id = p_branch_id)

    UNION ALL
    -- Customer (nasiya) payments.
    SELECT (n.created_at AT TIME ZONE 'Asia/Tashkent')::date, n.created_at, 'customer_payment',
           public.retail_cash_method(n.payment_method), n.amount, n.number, c.full_name, n.note, n.id
    FROM public.nasiya_transactions n
    LEFT JOIN public.customers c ON c.id = n.customer_id
    WHERE n.type = 'repaid' AND n.status = 'posted' AND n.return_id IS NULL
      AND (p_branch_id IS NULL OR n.branch_id = p_branch_id)

    UNION ALL
    -- Supplier payments.
    SELECT sp.date, sp.created_at, 'supplier_payment',
           public.retail_cash_method(sp.payment_method), -sp.amount, NULL::integer, s.name, sp.note, sp.id
    FROM public.supplier_payments sp
    LEFT JOIN public.suppliers s ON s.id = sp.supplier_id
    -- Company-level payments (no branch) show only on "All branches".
    WHERE (p_branch_id IS NULL OR sp.branch_id = p_branch_id)

    UNION ALL
    -- Expenses.
    SELECT e.date, e.created_at, 'expense',
           public.retail_cash_method(e.payment_method), -e.amount, NULL::integer, ec.name, e.note, e.id
    FROM public.expenses e
    LEFT JOIN public.expense_categories ec ON ec.id = e.category_id
    WHERE (p_branch_id IS NULL OR e.branch_id = p_branch_id)

    UNION ALL
    -- Money refunded to buyers.
    -- Money refunded to buyers: the refund minus the part written off the
    -- buyer's debt (nasiya 'repaid' rows linked by return_id); method = the
    -- return's refund_method, else the original sale's payment method.
    SELECT (r.created_at AT TIME ZONE 'Asia/Tashkent')::date, r.created_at, 'refund',
           public.retail_cash_method(COALESCE(r.refund_method, t.payment_method)),
           -( COALESCE((SELECT sum(ri.refund_amount) FROM public.return_items ri WHERE ri.return_id = r.id), 0)
            - COALESCE((SELECT sum(n.amount) FROM public.nasiya_transactions n
                        WHERE n.return_id = r.id AND n.type = 'repaid' AND n.status = 'posted'), 0) ),
           r.number, COALESCE(c.full_name, t.customer_name), r.note, r.id
    FROM public.returns r
    LEFT JOIN public.transactions t ON t.id = r.transaction_id
    LEFT JOIN public.customers c ON c.id = COALESCE(r.customer_id, t.customer_id)
    WHERE COALESCE(r.refund_method, 'cash') <> 'credit'
      AND (p_branch_id IS NULL OR r.branch_id = p_branch_id)
  ) AS x(day, at, kind, method, amount, doc_no, counterparty, note, ref_id)
  WHERE x.amount <> 0
    AND (p_from IS NULL OR x.day >= p_from)
    AND (p_to IS NULL OR x.day <= p_to)
  ORDER BY x.day, x.at, x.ref_id
$function$;


-- ════════════════════════════════════════════════════════════════════════
-- Owner/admin guard shared by the edit / delete RPCs below.
-- Returns the caller's company id.
-- ════════════════════════════════════════════════════════════════════════
CREATE OR REPLACE FUNCTION public.retail_require_admin()
RETURNS uuid
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid := public.get_company_id();
  v_role text;
  v_status text;
BEGIN
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;
  SELECT u.role, u.status INTO v_role, v_status
  FROM public.users u WHERE u.id = auth.uid() AND u.company_id = v_company_id;
  IF NOT FOUND OR v_status IS DISTINCT FROM 'active' OR NOT public.retail_enabled()
     OR v_role NOT IN ('owner', 'admin') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  RETURN v_company_id;
END;
$$;
REVOKE ALL ON FUNCTION public.retail_require_admin() FROM PUBLIC, anon, authenticated;

-- ════════════════════════════════════════════════════════════════════════
-- Sale: remove everything a sale wrote (sell_cart / create_manual_sale).
-- Internal: no permission check, caller must hold the guard.
-- ════════════════════════════════════════════════════════════════════════
CREATE OR REPLACE FUNCTION public.retail_sale_unwind(p_company uuid, p_id uuid, p_delete_header boolean)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_t public.transactions%ROWTYPE;
BEGIN
  SELECT * INTO v_t FROM public.transactions
  WHERE id = p_id AND company_id = p_company
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'sale_not_found';
  END IF;
  PERFORM public.assert_branch_access(v_t.branch_id);

  -- A sale with returns cannot be changed: delete the returns first.
  IF EXISTS (SELECT 1 FROM public.returns r WHERE r.transaction_id = p_id AND r.company_id = p_company) THEN
    RAISE EXCEPTION 'sale_has_returns';
  END IF;

  IF v_t.customer_id IS NOT NULL THEN
    PERFORM 1 FROM public.customers c
    WHERE c.id = v_t.customer_id AND c.company_id = p_company FOR NO KEY UPDATE;
  END IF;

  -- Goods back to the warehouse rows they left.
  UPDATE public.product_sizes ps
  SET stock = ps.stock + q.qty, updated_at = now()
  FROM (
    SELECT ti.product_size_id AS id, sum(ti.quantity) AS qty
    FROM public.transaction_items ti
    WHERE ti.transaction_id = p_id AND ti.product_size_id IS NOT NULL
    GROUP BY ti.product_size_id
  ) q
  WHERE ps.id = q.id AND ps.company_id = p_company;

  -- Stock ledger rows of this sale (written in the same statement time).
  DELETE FROM public.stock_out_entries s
  WHERE s.company_id = p_company
    AND s.entry_type = 'sale'
    AND s.created_at = v_t.created_at
    AND s.product_size_id IN (SELECT ti.product_size_id FROM public.transaction_items ti WHERE ti.transaction_id = p_id);

  DELETE FROM public.nasiya_transactions n
  WHERE n.company_id = p_company AND n.related_transaction_id = p_id AND n.return_id IS NULL;

  DELETE FROM public.loyalty_transactions l
  WHERE l.company_id = p_company AND l.transaction_id = p_id;

  DELETE FROM public.transaction_items ti WHERE ti.transaction_id = p_id;

  IF p_delete_header THEN
    DELETE FROM public.transactions WHERE id = p_id AND company_id = p_company;
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION public.retail_sale_unwind(uuid, uuid, boolean) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.delete_sale(p_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid := public.retail_require_admin();
BEGIN
  PERFORM public.retail_sale_unwind(v_company_id, p_id, true);
END;
$$;
REVOKE ALL ON FUNCTION public.delete_sale(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_sale(uuid) TO authenticated;

-- Edit = the old sale is unwound and the new content is written by
-- create_manual_sale (same validation and pricing), then moved under the
-- old id so the number, shift and cashier stay.
CREATE OR REPLACE FUNCTION public.update_sale(p_id uuid, p_data jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid := public.retail_require_admin();
  v_res jsonb;
  v_new uuid;
  v_n public.transactions%ROWTYPE;
  v_old_method text;
  v_method text;
  v_bd jsonb;
BEGIN
  SELECT t.payment_method INTO v_old_method FROM public.transactions t
  WHERE t.id = p_id AND t.company_id = v_company_id;
  PERFORM public.retail_sale_unwind(v_company_id, p_id, false);

  v_res := public.create_manual_sale(p_data);
  v_new := (v_res->>'transaction_id')::uuid;
  SELECT * INTO v_n FROM public.transactions WHERE id = v_new AND company_id = v_company_id;

  -- The manual form knows only cash / card / transfer / debt: a Click or
  -- Payme sale paid fully by card stays Click / Payme.
  v_method := v_n.payment_method;
  v_bd := v_n.payment_breakdown;
  IF v_old_method IN ('Click', 'Payme') AND v_method = 'Karta' THEN
    v_method := v_old_method;
    v_bd := jsonb_build_object(
      'cash', 0, 'card', 0, lower(v_old_method), v_n.total_amount, 'transfer', 0, 'debt', 0);
  END IF;

  UPDATE public.transaction_items SET transaction_id = p_id WHERE transaction_id = v_new;
  UPDATE public.nasiya_transactions SET related_transaction_id = p_id
  WHERE related_transaction_id = v_new AND company_id = v_company_id;
  UPDATE public.loyalty_transactions SET transaction_id = p_id
  WHERE transaction_id = v_new AND company_id = v_company_id;

  UPDATE public.transactions t
  SET customer_id = v_n.customer_id,
      customer_name = v_n.customer_name,
      total_amount = v_n.total_amount,
      date = v_n.date,
      payment_method = v_method,
      status = 'completed',
      gift_amount = v_n.gift_amount,
      manual_discount = v_n.manual_discount,
      branch_id = v_n.branch_id,
      payment_breakdown = v_bd,
      note = v_n.note,
      created_at = v_n.created_at
  WHERE t.id = p_id AND t.company_id = v_company_id;

  DELETE FROM public.transactions WHERE id = v_new AND company_id = v_company_id;

  RETURN v_res || jsonb_build_object(
    'transaction_id', p_id,
    'number', (SELECT t.number FROM public.transactions t WHERE t.id = p_id));
END;
$$;
REVOKE ALL ON FUNCTION public.update_sale(uuid, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_sale(uuid, jsonb) TO authenticated;

-- ════════════════════════════════════════════════════════════════════════
-- Return: remove everything create_manual_return / return_items wrote.
-- ════════════════════════════════════════════════════════════════════════
CREATE OR REPLACE FUNCTION public.retail_return_unwind(p_company uuid, p_id uuid, p_delete_header boolean)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_r public.returns%ROWTYPE;
  v_short uuid;
BEGIN
  SELECT * INTO v_r FROM public.returns
  WHERE id = p_id AND company_id = p_company
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'return_not_found';
  END IF;
  PERFORM public.assert_branch_access(v_r.branch_id);

  IF v_r.transaction_id IS NOT NULL THEN
    PERFORM 1 FROM public.transactions t WHERE t.id = v_r.transaction_id FOR UPDATE;
  END IF;

  -- Returned goods leave the warehouse again (not below zero).
  SELECT q.id INTO v_short
  FROM (
    SELECT ri.product_size_id AS id, sum(ri.quantity) AS qty
    FROM public.return_items ri WHERE ri.return_id = p_id AND ri.product_size_id IS NOT NULL
    GROUP BY ri.product_size_id
  ) q
  JOIN public.product_sizes ps ON ps.id = q.id AND ps.company_id = p_company
  WHERE ps.stock < q.qty
  LIMIT 1;
  IF v_short IS NOT NULL THEN
    RAISE EXCEPTION 'insufficient_stock' USING DETAIL = v_short::text;
  END IF;

  UPDATE public.product_sizes ps
  SET stock = ps.stock - q.qty, updated_at = now()
  FROM (
    SELECT ri.product_size_id AS id, sum(ri.quantity) AS qty
    FROM public.return_items ri WHERE ri.return_id = p_id AND ri.product_size_id IS NOT NULL
    GROUP BY ri.product_size_id
  ) q
  WHERE ps.id = q.id AND ps.company_id = p_company;

  -- Sale-linked return: the sale lines are no longer returned.
  UPDATE public.transaction_items ti
  SET returned_quantity = GREATEST(0, ti.returned_quantity - q.qty)
  FROM (
    SELECT ri.transaction_item_id AS id, sum(ri.quantity) AS qty
    FROM public.return_items ri WHERE ri.return_id = p_id AND ri.transaction_item_id IS NOT NULL
    GROUP BY ri.transaction_item_id
  ) q
  WHERE ti.id = q.id;
  IF v_r.transaction_id IS NOT NULL THEN
    UPDATE public.transactions SET status = 'completed'
    WHERE id = v_r.transaction_id AND company_id = p_company AND status = 'cancelled';
  END IF;

  -- Stock ledger rows of this return (written in the same statement time).
  DELETE FROM public.stock_in_entries s
  WHERE s.company_id = p_company
    AND s.entry_type = 'return'
    AND s.created_at = v_r.created_at
    AND s.product_size_id IN (SELECT ri.product_size_id FROM public.return_items ri WHERE ri.return_id = p_id);

  DELETE FROM public.nasiya_transactions n WHERE n.company_id = p_company AND n.return_id = p_id;
  DELETE FROM public.loyalty_transactions l
  WHERE l.company_id = p_company AND l.type = 'redeem' AND l.note LIKE 'return:' || p_id::text || '%';
  DELETE FROM public.return_items ri WHERE ri.return_id = p_id;

  IF p_delete_header THEN
    DELETE FROM public.returns WHERE id = p_id AND company_id = p_company;
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION public.retail_return_unwind(uuid, uuid, boolean) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.delete_return(p_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid := public.retail_require_admin();
BEGIN
  PERFORM public.retail_return_unwind(v_company_id, p_id, true);
END;
$$;
REVOKE ALL ON FUNCTION public.delete_return(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_return(uuid) TO authenticated;

-- Edit of a manual return (no sale link): unwind, re-create with
-- create_manual_return, move under the old id (number stays).
CREATE OR REPLACE FUNCTION public.update_return(p_id uuid, p_data jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid := public.retail_require_admin();
  v_res jsonb;
  v_new uuid;
  v_n public.returns%ROWTYPE;
BEGIN
  IF EXISTS (SELECT 1 FROM public.returns r WHERE r.id = p_id AND r.company_id = v_company_id AND r.transaction_id IS NOT NULL) THEN
    RAISE EXCEPTION 'return_linked_to_sale';
  END IF;
  PERFORM public.retail_return_unwind(v_company_id, p_id, false);

  v_res := public.create_manual_return(p_data);
  v_new := (v_res->>'id')::uuid;
  SELECT * INTO v_n FROM public.returns WHERE id = v_new AND company_id = v_company_id;

  UPDATE public.return_items SET return_id = p_id WHERE return_id = v_new;
  UPDATE public.nasiya_transactions SET return_id = p_id WHERE return_id = v_new AND company_id = v_company_id;
  UPDATE public.loyalty_transactions
  SET note = replace(note, 'return:' || v_new::text, 'return:' || p_id::text)
  WHERE company_id = v_company_id AND type = 'redeem' AND note LIKE 'return:' || v_new::text || '%';

  UPDATE public.returns r
  SET reason = v_n.reason,
      created_at = v_n.created_at,
      branch_id = v_n.branch_id,
      customer_id = v_n.customer_id,
      note = v_n.note,
      refund_method = v_n.refund_method
  WHERE r.id = p_id AND r.company_id = v_company_id;

  DELETE FROM public.returns WHERE id = v_new AND company_id = v_company_id;

  RETURN v_res || jsonb_build_object(
    'id', p_id,
    'number', (SELECT r.number FROM public.returns r WHERE r.id = p_id));
END;
$$;
REVOKE ALL ON FUNCTION public.update_return(uuid, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_return(uuid, jsonb) TO authenticated;

-- ════════════════════════════════════════════════════════════════════════
-- Customer payment (nasiya 'repaid'): edit amount / method / date / note.
-- ════════════════════════════════════════════════════════════════════════
CREATE OR REPLACE FUNCTION public.update_customer_payment(p_id uuid, p_data jsonb)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid := public.retail_require_admin();
  v_row public.nasiya_transactions%ROWTYPE;
  v_txt text;
  v_amount numeric;
  v_method text;
  v_day date;
  v_at timestamptz;
  v_today date := (now() AT TIME ZONE 'Asia/Tashkent')::date;
BEGIN
  SELECT * INTO v_row FROM public.nasiya_transactions
  WHERE id = p_id AND company_id = v_company_id
  FOR UPDATE;
  IF NOT FOUND OR v_row.type <> 'repaid' THEN
    RAISE EXCEPTION 'payment_not_found';
  END IF;
  IF v_row.return_id IS NOT NULL THEN
    RAISE EXCEPTION 'payment_from_return';
  END IF;
  IF v_row.status IS DISTINCT FROM 'posted' THEN
    RAISE EXCEPTION 'payment_cancelled';
  END IF;
  PERFORM public.assert_branch_access(v_row.branch_id);

  v_txt := NULLIF(btrim(p_data->>'amount'), '');
  IF v_txt IS NULL OR v_txt !~ '^[0-9]{1,12}(\.[0-9]{1,6})?$' OR round(v_txt::numeric, 2) <= 0 THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'amount';
  END IF;
  v_amount := round(v_txt::numeric, 2);

  v_method := COALESCE(NULLIF(p_data->>'method', ''), v_row.payment_method, 'cash');
  IF v_method NOT IN ('cash', 'card', 'transfer') THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'method';
  END IF;

  v_txt := NULLIF(btrim(p_data->>'pay_date'), '');
  IF v_txt IS NULL THEN
    v_at := v_row.created_at;
  ELSE
    IF v_txt !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'pay_date';
    END IF;
    v_day := v_txt::date;
    IF v_day > v_today + 1 THEN
      RAISE EXCEPTION 'pay_date_out_of_range' USING DETAIL = 'future';
    END IF;
    v_at := CASE
      WHEN v_day = (v_row.created_at AT TIME ZONE 'Asia/Tashkent')::date THEN v_row.created_at
      WHEN v_day = v_today THEN now()
      ELSE (v_day + time '12:00') AT TIME ZONE 'Asia/Tashkent' END;
  END IF;

  UPDATE public.nasiya_transactions
  SET amount = v_amount,
      payment_method = v_method,
      created_at = v_at,
      note = CASE WHEN p_data ? 'note' THEN NULLIF(btrim(p_data->>'note'), '') ELSE note END
  WHERE id = p_id AND company_id = v_company_id;
END;
$$;
REVOKE ALL ON FUNCTION public.update_customer_payment(uuid, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_customer_payment(uuid, jsonb) TO authenticated;

-- ════════════════════════════════════════════════════════════════════════
-- Customer: delete only when nothing references it (no sales, returns,
-- payments / debt). Otherwise set it inactive.
-- ════════════════════════════════════════════════════════════════════════
CREATE OR REPLACE FUNCTION public.delete_customer(p_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid := public.retail_require_admin();
  v_branch uuid;
BEGIN
  SELECT c.branch_id INTO v_branch FROM public.customers c
  WHERE c.id = p_id AND c.company_id = v_company_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'customer_not_found';
  END IF;
  PERFORM public.assert_branch_access(v_branch);

  IF EXISTS (SELECT 1 FROM public.transactions t WHERE t.customer_id = p_id)
     OR EXISTS (SELECT 1 FROM public.returns r WHERE r.customer_id = p_id)
     OR EXISTS (SELECT 1 FROM public.nasiya_transactions n WHERE n.customer_id = p_id)
     OR EXISTS (SELECT 1 FROM public.stock_out_entries s WHERE s.customer_id = p_id)
     OR EXISTS (SELECT 1 FROM public.murojat_messages m WHERE m.customer_id = p_id) THEN
    RAISE EXCEPTION 'customer_has_history';
  END IF;

  -- loyalty_transactions / purchases cascade; requests / invoices set null.
  DELETE FROM public.customers WHERE id = p_id AND company_id = v_company_id;
END;
$$;
REVOKE ALL ON FUNCTION public.delete_customer(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_customer(uuid) TO authenticated;

-- ════════════════════════════════════════════════════════════════════════
-- Stock count date (document date; owner/admin may back-date).
-- ════════════════════════════════════════════════════════════════════════
ALTER TABLE public.stock_counts ADD COLUMN IF NOT EXISTS count_date date;
UPDATE public.stock_counts SET count_date = (created_at AT TIME ZONE 'Asia/Tashkent')::date WHERE count_date IS NULL;
ALTER TABLE public.stock_counts ALTER COLUMN count_date SET DEFAULT ((now() AT TIME ZONE 'Asia/Tashkent')::date);
ALTER TABLE public.stock_counts ALTER COLUMN count_date SET NOT NULL;

CREATE OR REPLACE FUNCTION public.retail_check_count_date(p_date date)
RETURNS void
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_today date := (now() AT TIME ZONE 'Asia/Tashkent')::date;
  v_role text;
BEGIN
  IF p_date IS NULL THEN RETURN; END IF;
  SELECT u.role INTO v_role FROM public.users u WHERE u.id = auth.uid();
  IF p_date > v_today THEN
    RAISE EXCEPTION 'count_date_out_of_range' USING DETAIL = 'future';
  END IF;
  IF COALESCE(v_role, '') NOT IN ('owner', 'admin') AND p_date < v_today - 1 THEN
    RAISE EXCEPTION 'count_date_out_of_range' USING DETAIL = 'too_old';
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION public.retail_check_count_date(date) FROM PUBLIC, anon, authenticated;

DROP FUNCTION IF EXISTS public.create_stock_count(uuid, text);
CREATE OR REPLACE FUNCTION public.create_stock_count(p_warehouse_id uuid, p_note text DEFAULT NULL::text, p_date date DEFAULT NULL::date)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_warehouse_branch uuid;
  v_number integer;
  v_id uuid;
BEGIN
  IF NOT public.has_permission('inventory') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;

  PERFORM public.retail_check_count_date(p_date);

  IF p_warehouse_id IS NOT NULL THEN
    SELECT w.branch_id INTO v_warehouse_branch
    FROM public.warehouses w
    WHERE w.id = p_warehouse_id AND w.company_id = v_company_id
    FOR KEY SHARE;
  END IF;
  IF v_warehouse_branch IS NULL THEN
    RAISE EXCEPTION 'Warehouse not found';
  END IF;

  PERFORM public.assert_branch_access(v_warehouse_branch);

  PERFORM pg_advisory_xact_lock(hashtext(v_company_id::text));

  IF EXISTS (
    SELECT 1 FROM public.stock_counts
    WHERE company_id = v_company_id
      AND warehouse_id = p_warehouse_id
      AND status = 'draft'
  ) THEN
    RAISE EXCEPTION 'Open count exists';
  END IF;

  SELECT COALESCE(max(number), 0) + 1 INTO v_number
  FROM public.stock_counts
  WHERE company_id = v_company_id;

  BEGIN
    INSERT INTO public.stock_counts (company_id, number, warehouse_id, note, created_by, count_date)
    VALUES (v_company_id, v_number, p_warehouse_id, NULLIF(trim(p_note), ''), auth.uid(),
            COALESCE(p_date, (now() AT TIME ZONE 'Asia/Tashkent')::date))
    RETURNING id INTO v_id;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'Open count exists';
  END;

  RETURN v_id;
END;
$function$;
REVOKE ALL ON FUNCTION public.create_stock_count(uuid, text, date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_stock_count(uuid, text, date) TO authenticated;

CREATE OR REPLACE FUNCTION public.set_stock_count_date(p_count_id uuid, p_date date)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid;
  v_branch uuid;
  v_status text;
BEGIN
  IF NOT public.has_permission('inventory') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  v_company_id := public.get_company_id();
  IF p_date IS NULL THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'date';
  END IF;
  PERFORM public.retail_check_count_date(p_date);
  SELECT branch_id, status INTO v_branch, v_status FROM public.stock_counts
  WHERE id = p_count_id AND company_id = v_company_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Count not found';
  END IF;
  PERFORM public.assert_branch_access(v_branch);
  IF v_status <> 'draft' THEN
    RAISE EXCEPTION 'Count is not open';
  END IF;
  UPDATE public.stock_counts SET count_date = p_date WHERE id = p_count_id AND company_id = v_company_id;
END;
$$;
REVOKE ALL ON FUNCTION public.set_stock_count_date(uuid, date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_stock_count_date(uuid, date) TO authenticated;
