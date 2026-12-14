-- Retail audit 01.12.2026, critical fixes:
--  * Stock ledger rows carry their sale / return id (stock_out_entries.transaction_id,
--    stock_in_entries.return_id). Editing or deleting a sale / return removed every
--    ledger row with the same created_at + variant, i.e. other sales' rows too.
--  * shift_summary: sales at full amount, each return subtracted once in the shift
--    where it was paid back (closed shifts no longer change; split sales are not
--    scaled pro-rata; the debt-credited part of a return lowers debt, not cash).

-- 1) Link stock ledger rows to their sale / return.
ALTER TABLE public.stock_out_entries ADD COLUMN IF NOT EXISTS transaction_id uuid;
ALTER TABLE public.stock_in_entries ADD COLUMN IF NOT EXISTS return_id uuid;
CREATE INDEX IF NOT EXISTS stock_out_entries_transaction_idx ON public.stock_out_entries (transaction_id) WHERE transaction_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS stock_in_entries_return_idx ON public.stock_in_entries (return_id) WHERE return_id IS NOT NULL;

-- Backfill only unambiguous matches (one sale / return with that time and variant).
-- The period-lock guard is bypassed for this one-off link column fill.
ALTER TABLE public.stock_out_entries DISABLE TRIGGER stock_out_entries_period_lock;
ALTER TABLE public.stock_in_entries DISABLE TRIGGER stock_in_entries_period_lock;

UPDATE public.stock_out_entries s SET transaction_id = m.tid
FROM (
  SELECT s2.id AS sid, (array_agg(DISTINCT t.id))[1] AS tid, count(DISTINCT t.id) AS n
  FROM public.stock_out_entries s2
  JOIN public.transactions t ON t.company_id = s2.company_id AND t.created_at = s2.created_at
  JOIN public.transaction_items ti ON ti.transaction_id = t.id AND ti.product_size_id = s2.product_size_id
  WHERE s2.entry_type = 'sale' AND s2.transaction_id IS NULL
  GROUP BY s2.id
) m
WHERE s.id = m.sid AND m.n = 1;

UPDATE public.stock_in_entries s SET return_id = m.rid
FROM (
  SELECT s2.id AS sid, (array_agg(DISTINCT r.id))[1] AS rid, count(DISTINCT r.id) AS n
  FROM public.stock_in_entries s2
  JOIN public.returns r ON r.company_id = s2.company_id AND r.created_at = s2.created_at
  JOIN public.return_items ri ON ri.return_id = r.id AND ri.product_size_id = s2.product_size_id
  WHERE s2.entry_type = 'return' AND s2.return_id IS NULL
  GROUP BY s2.id
) m
WHERE s.id = m.sid AND m.n = 1;

ALTER TABLE public.stock_out_entries ENABLE TRIGGER stock_out_entries_period_lock;
ALTER TABLE public.stock_in_entries ENABLE TRIGGER stock_in_entries_period_lock;

-- 2) Writers fill the link.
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
    payment_method, status, shift_id, cashier_id, cashier_name, note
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
    left(NULLIF(btrim(p_payment->>'note'), ''), 500)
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
    IF v_r.stock < v_r.need THEN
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
    AND ps.stock >= q.need;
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
      entry_type, product_size_id, return_id
    ) VALUES (
      v_company_id, v_ti.product_id, v_ti.product_name, v_category, v_size, v_ps.color,
      v_quantity, v_ti.price, COALESCE(v_ti.purchase_price, 0), v_ti.price * v_quantity, v_today,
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

CREATE OR REPLACE FUNCTION public.update_sale(p_id uuid, p_data jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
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
  UPDATE public.stock_out_entries SET transaction_id = p_id WHERE transaction_id = v_new AND company_id = v_company_id;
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
$function$;

CREATE OR REPLACE FUNCTION public.update_return(p_id uuid, p_data jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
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
  UPDATE public.stock_in_entries SET return_id = p_id WHERE return_id = v_new AND company_id = v_company_id;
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
$function$;

-- 3) Unwind by link.
CREATE OR REPLACE FUNCTION public.retail_sale_unwind(p_company uuid, p_id uuid, p_delete_header boolean)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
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

  -- Stock ledger rows of this sale: linked by transaction_id. Old rows that
  -- could not be linked unambiguously fall back to the time match, limited to
  -- unlinked rows so another sale's rows are never touched.
  DELETE FROM public.stock_out_entries s
  WHERE s.company_id = p_company AND s.entry_type = 'sale' AND s.transaction_id = p_id;
  IF NOT FOUND THEN
    DELETE FROM public.stock_out_entries s
    WHERE s.company_id = p_company
      AND s.entry_type = 'sale'
      AND s.transaction_id IS NULL
      AND s.created_at = v_t.created_at
      AND s.product_size_id IN (SELECT ti.product_size_id FROM public.transaction_items ti WHERE ti.transaction_id = p_id)
      AND NOT EXISTS (
        SELECT 1 FROM public.transactions o JOIN public.transaction_items oi ON oi.transaction_id = o.id
        WHERE o.company_id = p_company AND o.id <> p_id AND o.created_at = v_t.created_at
          AND oi.product_size_id = s.product_size_id);
  END IF;

  DELETE FROM public.nasiya_transactions n
  WHERE n.company_id = p_company AND n.related_transaction_id = p_id AND n.return_id IS NULL;

  DELETE FROM public.loyalty_transactions l
  WHERE l.company_id = p_company AND l.transaction_id = p_id;

  DELETE FROM public.transaction_items ti WHERE ti.transaction_id = p_id;

  IF p_delete_header THEN
    DELETE FROM public.transactions WHERE id = p_id AND company_id = p_company;
  END IF;
END;
$function$;

CREATE OR REPLACE FUNCTION public.retail_return_unwind(p_company uuid, p_id uuid, p_delete_header boolean)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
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

  -- Stock ledger rows of this return: linked by return_id; unlinked old rows
  -- only by the time match when no other return shares that time and variant.
  DELETE FROM public.stock_in_entries s
  WHERE s.company_id = p_company AND s.entry_type = 'return' AND s.return_id = p_id;
  IF NOT FOUND THEN
    DELETE FROM public.stock_in_entries s
    WHERE s.company_id = p_company
      AND s.entry_type = 'return'
      AND s.return_id IS NULL
      AND s.created_at = v_r.created_at
      AND s.product_size_id IN (SELECT ri.product_size_id FROM public.return_items ri WHERE ri.return_id = p_id)
      AND NOT EXISTS (
        SELECT 1 FROM public.returns o JOIN public.return_items oi ON oi.return_id = o.id
        WHERE o.company_id = p_company AND o.id <> p_id AND o.created_at = v_r.created_at
          AND oi.product_size_id = s.product_size_id);
  END IF;

  DELETE FROM public.nasiya_transactions n WHERE n.company_id = p_company AND n.return_id = p_id;
  DELETE FROM public.loyalty_transactions l
  WHERE l.company_id = p_company AND l.type = 'redeem' AND l.note LIKE 'return:' || p_id::text || '%';
  DELETE FROM public.return_items ri WHERE ri.return_id = p_id;

  IF p_delete_header THEN
    DELETE FROM public.returns WHERE id = p_id AND company_id = p_company;
  END IF;
END;
$function$;

-- 4) Z-report.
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

  -- Sales of this shift at their full amount (a later return does not change
  -- a closed shift). Returns are subtracted once, in the shift where the money
  -- was paid back. Debt (nasiya) is reported apart from money.
  WITH sales AS (
    SELECT t.status, t.total_amount, t.payment_breakdown,
           CASE WHEN t.payment_method IN ('Naqd', 'cash') THEN 'cash'
                WHEN t.payment_method IN ('Karta', 'card') THEN 'card'
                WHEN t.payment_method = 'Click' THEN 'click'
                WHEN t.payment_method = 'Payme' THEN 'payme'
                WHEN t.payment_method = 'Nasiya' THEN 'debt'
                ELSE 'other' END AS m
    FROM transactions t
    WHERE t.shift_id = p_shift_id AND t.company_id = public.get_company_id()
  ), sales_m AS (
    SELECT s.m, s.total_amount AS amt FROM sales s WHERE s.payment_breakdown IS NULL
    UNION ALL
    SELECT CASE WHEN k IN ('cash', 'card', 'click', 'payme', 'debt') THEN k ELSE 'other' END,
           COALESCE(NULLIF(s.payment_breakdown->>k, '')::numeric, 0)
    FROM sales s CROSS JOIN unnest(ARRAY['cash', 'card', 'click', 'payme', 'transfer', 'debt']) AS k
    WHERE s.payment_breakdown IS NOT NULL
  ), shift_returns AS (
    -- Every return this cashier made during the shift (of any sale, or manual).
    SELECT r.id, r.refund_method, t.payment_method,
           (SELECT COALESCE(sum(ri.refund_amount), 0) FROM return_items ri WHERE ri.return_id = r.id) AS refund,
           (SELECT COALESCE(sum(n.amount), 0) FROM nasiya_transactions n
            WHERE n.return_id = r.id AND n.type = 'repaid' AND n.status = 'posted') AS to_debt
    FROM returns r LEFT JOIN transactions t ON t.id = r.transaction_id
    WHERE r.company_id = public.get_company_id()
      AND r.created_by = v_shift.cashier_id
      AND r.created_at >= v_shift.started_at
      AND r.created_at <= COALESCE(v_shift.ended_at, now())
  ), refunds_m AS (
    -- Money paid back: the refund minus the part written off the buyer's debt.
    SELECT CASE
             WHEN COALESCE(sr.refund_method, public.retail_cash_method(sr.payment_method)) = 'cash' THEN 'cash'
             WHEN sr.payment_method = 'Click' THEN 'click'
             WHEN sr.payment_method = 'Payme' THEN 'payme'
             WHEN COALESCE(sr.refund_method, public.retail_cash_method(sr.payment_method)) = 'card' THEN 'card'
             ELSE 'other' END AS m,
           GREATEST(sr.refund - sr.to_debt, 0) AS amt
    FROM shift_returns sr
    WHERE COALESCE(sr.refund_method, 'cash') <> 'credit'
    UNION ALL
    -- The part credited to the debt lowers the debt given in this shift.
    SELECT 'debt', sr.to_debt FROM shift_returns sr WHERE sr.to_debt > 0
  ), per AS (
    SELECT m, sum(amt) AS amt FROM sales_m GROUP BY m
    UNION ALL
    SELECT m, -sum(amt) FROM refunds_m GROUP BY m
  )
  SELECT jsonb_build_object(
    'totalSales', (SELECT count(*) FROM sales WHERE status IN ('completed', 'cancelled')),
    'totalAmount', (SELECT COALESCE(sum(amt), 0) FROM per WHERE m <> 'debt'),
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

NOTIFY pgrst, 'reload schema';
