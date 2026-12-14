-- Retail audit fixes (23.11.2026)
--  1. Deleting a receipt reverses the average only while nothing left the pool since
--  2. Loyalty RPCs internal only; redemption tied to a real sale and capped at it
--  3. Returns (POS + manual) take back the loyalty earned on the returned part
--  4. shifts: read-only for clients, opened via open_shift()
--  5. Shift report: manual returns counted, unknown methods not counted as card
--  6. sell_cart: payment method validated
--  7. retail_owner_summary: owner/admin or 'dashboard' permission
--  8. sell_cart: promotions of the sale day (back-dated sales)
--  9. Product promotions cover the variant in every warehouse
-- 10. create_manual_sale: price floor + gift rules for non-admins; qty regex
-- 11. stock_out: 'sale' rejected (sales go through sell_cart / create_manual_sale)
-- 12. stock_in validation, shelf price kept, document date window
-- 13. Deleting a write-off brings the stock back at its write-off cost
-- 14. Return of a repaid debt sale: no customer advance
-- 15. Returns counted on the return day (reports), cost at sale time
-- 16. supplier_payments.branch_id
-- 17. create_expense: Tashkent date
-- 18. Generated barcodes: EAN-13 '200' + sequence
-- 19. Manual sales earn loyalty

-- ── Columns ─────────────────────────────────────────────────────────────
ALTER TABLE public.return_items ADD COLUMN IF NOT EXISTS unit_cost numeric(14,2);
COMMENT ON COLUMN public.return_items.unit_cost IS
  'Unit cost of the returned goods: the sale-time cost (transaction_items.purchase_price) for POS returns, the pool cost at return time for manual returns.';

UPDATE public.return_items ri
SET unit_cost = ti.purchase_price
FROM public.transaction_items ti
WHERE ri.unit_cost IS NULL AND ri.transaction_item_id = ti.id AND ti.purchase_price IS NOT NULL;

UPDATE public.return_items ri
SET unit_cost = COALESCE((
      SELECT se.purchase_price FROM public.stock_in_entries se
      WHERE se.entry_type = 'return' AND se.product_size_id = ri.product_size_id
        AND se.created_at = r.created_at AND se.company_id = r.company_id
      LIMIT 1),
    (SELECT ps.purchase_price FROM public.product_sizes ps WHERE ps.id = ri.product_size_id), 0)
FROM public.returns r
WHERE ri.unit_cost IS NULL AND r.id = ri.return_id;

-- POS-return ledger rows wrote the sale price into purchase_price: fix to cost.
SET LOCAL dolphy.skip_period_lock = 'on';
UPDATE public.stock_in_entries se
SET purchase_price = x.cost
FROM (
  SELECT DISTINCT ON (se2.id) se2.id, ti.purchase_price AS cost
  FROM public.stock_in_entries se2
  JOIN public.return_items ri ON ri.product_size_id = se2.product_size_id AND ri.quantity = se2.quantity
  JOIN public.returns r ON r.id = ri.return_id AND r.source = 'pos' AND r.company_id = se2.company_id
  JOIN public.transaction_items ti ON ti.id = ri.transaction_item_id
  WHERE se2.entry_type = 'return' AND se2.purchase_price = ti.price AND ti.purchase_price IS NOT NULL
    AND se2.date = (r.created_at AT TIME ZONE 'Asia/Tashkent')::date
) x
WHERE se.id = x.id AND se.purchase_price IS DISTINCT FROM x.cost;

ALTER TABLE public.supplier_payments ADD COLUMN IF NOT EXISTS branch_id uuid;
COMMENT ON COLUMN public.supplier_payments.branch_id IS 'Branch whose cash paid (NULL = company level).';
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'supplier_payments_branch_fkey') THEN
    ALTER TABLE public.supplier_payments
      ADD CONSTRAINT supplier_payments_branch_fkey FOREIGN KEY (branch_id, company_id)
      REFERENCES public.branches (id, company_id) DEFERRABLE;
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS supplier_payments_branch_idx ON public.supplier_payments (company_id, branch_id, date);

SET LOCAL dolphy.skip_period_lock = 'on';
UPDATE public.supplier_payments sp
SET branch_id = COALESCE(
      (SELECT u.branch_id FROM public.users u
       JOIN public.branches b ON b.id = u.branch_id AND b.company_id = sp.company_id
       WHERE u.id = sp.created_by),
      (SELECT b.id FROM public.branches b WHERE b.company_id = sp.company_id AND b.is_default LIMIT 1))
WHERE sp.branch_id IS NULL;
SET LOCAL dolphy.skip_period_lock = 'off';

-- ── Barcodes: EAN-13 '200' + 9-digit sequence + check digit ─────────────
CREATE SEQUENCE IF NOT EXISTS public.retail_barcode_seq MINVALUE 1 MAXVALUE 999999999 NO CYCLE;
REVOKE ALL ON SEQUENCE public.retail_barcode_seq FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.ean13_check_digit(p_body text)
RETURNS integer LANGUAGE sql IMMUTABLE SET search_path TO 'public', 'pg_temp' AS $$
  SELECT (10 - (sum(substr(p_body, i, 1)::int * CASE WHEN i % 2 = 0 THEN 3 ELSE 1 END) % 10)::int) % 10
  FROM generate_series(1, 12) AS i
$$;

CREATE OR REPLACE FUNCTION public.retail_next_barcode(p_company uuid)
RETURNS text LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path TO 'public', 'pg_temp' AS $$
DECLARE
  v_body text;
  v_code text;
BEGIN
  LOOP
    v_body := '200' || lpad(nextval('public.retail_barcode_seq')::text, 9, '0');
    v_code := v_body || public.ean13_check_digit(v_body)::text;
    EXIT WHEN NOT EXISTS (SELECT 1 FROM public.product_sizes ps WHERE ps.company_id = p_company AND ps.barcode = v_code)
          AND NOT EXISTS (SELECT 1 FROM public.products p WHERE p.company_id = p_company AND p.barcode = v_code);
  END LOOP;
  RETURN v_code;
END;
$$;
REVOKE ALL ON FUNCTION public.retail_next_barcode(uuid) FROM PUBLIC, anon, authenticated;

-- ── Document date window (same as sales) ────────────────────────────────
-- 'document': staff 1 day back, owner/admin 31 days, at most 1 day ahead.
-- 'opening' : any past date, not in the future.
CREATE OR REPLACE FUNCTION public.retail_check_doc_date(p_day date, p_kind text)
RETURNS void LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO 'public', 'pg_temp' AS $$
DECLARE
  v_today date := (now() AT TIME ZONE 'Asia/Tashkent')::date;
  v_role text;
BEGIN
  IF p_day IS NULL OR NOT isfinite(p_day) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'date';
  END IF;
  IF p_kind = 'opening' THEN
    IF p_day > v_today THEN
      RAISE EXCEPTION 'date_out_of_range' USING DETAIL = 'future';
    END IF;
    RETURN;
  END IF;
  SELECT u.role INTO v_role FROM public.users u WHERE u.id = auth.uid();
  IF p_day < v_today - (CASE WHEN v_role IN ('owner', 'admin') THEN 31 ELSE 1 END) THEN
    RAISE EXCEPTION 'date_out_of_range' USING DETAIL = 'too_old';
  END IF;
  IF p_day > v_today + 1 THEN
    RAISE EXCEPTION 'date_out_of_range' USING DETAIL = 'future';
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION public.retail_check_doc_date(date, text) FROM PUBLIC, anon, authenticated;

-- ── Loyalty internals (no permission checks; called by server RPCs) ─────
CREATE OR REPLACE FUNCTION public.retail_loyalty_points(p_company uuid, p_amount numeric)
RETURNS numeric LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public', 'pg_temp' AS $$
  SELECT COALESCE((
    SELECT CASE
      WHEN p_amount IS NULL OR p_amount <= 0 OR lc.ball_rate IS NULL OR lc.ball_rate <= 0 THEN 0
      WHEN lc.mode = 'percent' THEN round(p_amount * lc.ball_rate / 100, 2)
      ELSE floor(p_amount / lc.ball_rate) END
    FROM public.loyalty_config lc
    WHERE lc.company_id = p_company AND lc.is_active), 0)
$$;

-- Earn on a sale, from the sale's own total; once per sale.
CREATE OR REPLACE FUNCTION public.retail_loyalty_earn(p_company uuid, p_customer uuid, p_transaction uuid)
RETURNS numeric LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path TO 'public', 'pg_temp' AS $$
DECLARE
  v_total numeric;
  v_txn_customer uuid;
  v_branch uuid;
  v_points numeric;
BEGIN
  IF p_customer IS NULL OR p_transaction IS NULL THEN
    RETURN 0;
  END IF;
  SELECT t.total_amount, t.customer_id INTO v_total, v_txn_customer
  FROM public.transactions t WHERE t.id = p_transaction AND t.company_id = p_company;
  IF NOT FOUND OR v_txn_customer IS DISTINCT FROM p_customer THEN
    RETURN 0;
  END IF;
  IF EXISTS (SELECT 1 FROM public.loyalty_transactions l
             WHERE l.company_id = p_company AND l.transaction_id = p_transaction AND l.type = 'earn') THEN
    RETURN 0;
  END IF;
  v_points := public.retail_loyalty_points(p_company, v_total);
  IF v_points IS NULL OR v_points <= 0 THEN
    RETURN 0;
  END IF;
  SELECT c.branch_id INTO v_branch FROM public.customers c WHERE c.id = p_customer AND c.company_id = p_company;
  INSERT INTO public.loyalty_transactions (company_id, branch_id, customer_id, transaction_id, type, amount)
  VALUES (p_company, v_branch, p_customer, p_transaction, 'earn', v_points);
  RETURN v_points;
END;
$$;

-- Take points back for a return; never below a zero balance. The shortfall
-- (points already spent) is written into the note. Rows are type 'redeem'
-- with note 'return:<return id>' (reports exclude them from cashback).
CREATE OR REPLACE FUNCTION public.retail_loyalty_reverse(p_company uuid, p_customer uuid, p_transaction uuid, p_return uuid, p_points numeric)
RETURNS numeric LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path TO 'public', 'pg_temp' AS $$
DECLARE
  v_balance numeric;
  v_take numeric;
  v_branch uuid;
BEGIN
  IF p_customer IS NULL OR p_points IS NULL OR p_points <= 0 THEN
    RETURN 0;
  END IF;
  PERFORM pg_advisory_xact_lock(1, hashtext(p_customer::text));
  SELECT COALESCE(SUM(CASE WHEN l.type = 'earn' THEN l.amount WHEN l.type = 'redeem' THEN -l.amount END), 0)
    INTO v_balance
  FROM public.loyalty_transactions l
  WHERE l.company_id = p_company AND l.customer_id = p_customer;
  v_take := round(LEAST(p_points, GREATEST(v_balance, 0)), 2);
  IF v_take <= 0 THEN
    RETURN 0;
  END IF;
  SELECT c.branch_id INTO v_branch FROM public.customers c WHERE c.id = p_customer AND c.company_id = p_company;
  INSERT INTO public.loyalty_transactions (company_id, branch_id, customer_id, transaction_id, type, amount, note)
  VALUES (p_company, v_branch, p_customer, p_transaction, 'redeem', v_take,
          'return:' || p_return::text
          || CASE WHEN v_take < p_points THEN ' shortfall:' || round(p_points - v_take, 2)::text ELSE '' END);
  RETURN v_take;
END;
$$;

REVOKE ALL ON FUNCTION public.retail_loyalty_points(uuid, numeric) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.retail_loyalty_earn(uuid, uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.retail_loyalty_reverse(uuid, uuid, uuid, uuid, numeric) FROM PUBLIC, anon, authenticated;

-- ── Shifts: read-only for clients; opened by open_shift() ───────────────
DROP POLICY IF EXISTS "Branch isolation" ON public.shifts;
DROP POLICY IF EXISTS "Branch isolation (select)" ON public.shifts;
CREATE POLICY "Branch isolation (select)" ON public.shifts FOR SELECT TO authenticated
  USING (company_id = (SELECT public.get_company_id())
         AND branch_id = ANY ((SELECT public.get_branch_ids())::uuid[]));
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.shifts FROM anon, authenticated;

CREATE OR REPLACE FUNCTION public.open_shift(p_branch_id uuid DEFAULT NULL, p_initial_cash numeric DEFAULT 0)
RETURNS public.shifts LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path TO 'public', 'pg_temp' AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_company uuid;
  v_name text;
  v_branch uuid;
  v_cash numeric := COALESCE(p_initial_cash, 0);
  v_row public.shifts;
BEGIN
  v_company := public.get_company_id();
  IF v_uid IS NULL OR v_company IS NULL OR NOT public.has_permission('pos') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  IF v_cash = 'NaN'::numeric OR v_cash < 0 OR v_cash > 99999999999 THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'initial_cash';
  END IF;

  -- One active shift per cashier: a second call returns the open one.
  PERFORM pg_advisory_xact_lock(hashtextextended('retail_shift:' || v_uid::text, 0));
  SELECT s.* INTO v_row FROM public.shifts s
  WHERE s.company_id = v_company AND s.cashier_id = v_uid AND s.status = 'active'
  ORDER BY s.started_at DESC LIMIT 1;
  IF FOUND THEN
    RETURN v_row;
  END IF;

  v_branch := public.resolve_branch_id(p_branch_id);
  SELECT u.full_name INTO v_name FROM public.users u WHERE u.id = v_uid;

  INSERT INTO public.shifts (company_id, branch_id, cashier_id, cashier_name, initial_cash, status)
  VALUES (v_company, v_branch, v_uid, v_name, round(v_cash, 2), 'active')
  RETURNING * INTO v_row;
  RETURN v_row;
END;
$$;
REVOKE ALL ON FUNCTION public.open_shift(uuid, numeric) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.open_shift(uuid, numeric) TO authenticated;

-- ── Return lines on the RETURN day, cost at sale time ───────────────────
CREATE OR REPLACE VIEW public.retail_return_lines WITH (security_invoker = true) AS
SELECT r.id AS return_id,
       r.company_id,
       (r.created_at AT TIME ZONE 'Asia/Tashkent')::date AS day,
       r.created_at,
       r.branch_id,
       r.source,
       r.transaction_id,
       t.payment_method,
       COALESCE(r.customer_id, t.customer_id) AS customer_id,
       COALESCE(ps.product_id, ti.product_id) AS product_id,
       COALESCE(p.name, ti.product_name) AS product_name,
       p.category,
       ri.product_size_id,
       ri.quantity,
       ri.refund_amount,
       ri.quantity * COALESCE(ri.unit_cost, ti.purchase_price, ps.purchase_price, 0) AS cost
FROM public.returns r
JOIN public.return_items ri ON ri.return_id = r.id
LEFT JOIN public.transactions t ON t.id = r.transaction_id
LEFT JOIN public.transaction_items ti ON ti.id = ri.transaction_item_id
LEFT JOIN public.product_sizes ps ON ps.id = ri.product_size_id
LEFT JOIN public.products p ON p.id = COALESCE(ps.product_id, ti.product_id);
REVOKE ALL ON public.retail_return_lines FROM anon, authenticated;
GRANT SELECT ON public.retail_return_lines TO authenticated;

CREATE OR REPLACE VIEW public.retail_manual_return_lines WITH (security_invoker = true) AS
SELECT r.id AS return_id,
       r.company_id,
       (r.created_at AT TIME ZONE 'Asia/Tashkent')::date AS day,
       r.created_at,
       r.branch_id,
       r.customer_id,
       c.full_name AS customer_name,
       ps.product_id,
       p.name AS product_name,
       p.category,
       ri.quantity,
       ri.refund_amount,
       ri.quantity * COALESCE(ri.unit_cost, ps.purchase_price, 0::numeric) AS cost
FROM public.returns r
JOIN public.return_items ri ON ri.return_id = r.id
LEFT JOIN public.product_sizes ps ON ps.id = ri.product_size_id
LEFT JOIN public.products p ON p.id = ps.product_id
LEFT JOIN public.customers c ON c.id = r.customer_id
WHERE r.source = 'manual';
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.retail_manual_return_lines FROM anon, authenticated;
REVOKE SELECT ON public.retail_manual_return_lines FROM anon;

-- ── Old supplier payment signature (a branch parameter is added) ────────
DROP FUNCTION IF EXISTS public.create_supplier_payment(uuid, numeric, text, date, text);


-- ── get_best_promotion_discount ──
CREATE OR REPLACE FUNCTION public.get_best_promotion_discount(p_product_size_id uuid, p_date date DEFAULT CURRENT_DATE)
 RETURNS numeric
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_category text;
  v_product uuid;
  v_size text;
  v_color text;
  v_discount numeric;
BEGIN
  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;

  SELECT p.category, ps.product_id, ps.size, ps.color INTO v_category, v_product, v_size, v_color
  FROM public.product_sizes ps
  JOIN public.products p ON p.id = ps.product_id AND p.company_id = v_company_id
  WHERE ps.id = p_product_size_id AND ps.company_id = v_company_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Product size not found';
  END IF;

  SELECT COALESCE(MAX(pr.discount_percent), 0) INTO v_discount
  FROM public.promotions pr
  WHERE pr.company_id = v_company_id
    AND pr.is_active = true
    AND (pr.starts_on IS NULL OR pr.starts_on <= p_date)
    AND (pr.ends_on IS NULL OR pr.ends_on >= p_date)
    AND (
      pr.scope_type = 'store'
      OR (pr.scope_type = 'category' AND pr.category = v_category)
      OR (
        pr.scope_type = 'product'
        AND EXISTS (
          -- A promotion is set on one warehouse row; it covers the variant
          -- (product x size x color) in every warehouse.
          SELECT 1 FROM public.promotion_products pp
          JOIN public.product_sizes ps2 ON ps2.id = pp.product_size_id AND ps2.company_id = v_company_id
          WHERE pp.promotion_id = pr.id
            AND pp.company_id = v_company_id
            AND ps2.product_id = v_product
            AND ps2.size IS NOT DISTINCT FROM v_size
            AND ps2.color IS NOT DISTINCT FROM v_color
        )
      )
    );

  RETURN COALESCE(v_discount, 0);
END;
$function$
;

-- ── sell_cart ──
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

  -- Only the methods the POS offers (the shift report buckets by them).
  IF COALESCE(p_payment->>'payment_method', '') NOT IN ('Naqd', 'Karta', 'Click', 'Payme') THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'payment_method';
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
    p_payment->>'payment_method',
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
      p_payment->>'payment_method',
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

  IF p_customer_id IS NOT NULL THEN
    PERFORM public.retail_loyalty_earn(v_company_id, p_customer_id, v_transaction_id);
  END IF;

  RETURN v_transaction_id;
END;
$function$
;

-- ── create_manual_sale ──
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

  v_back_days := CASE WHEN v_is_admin THEN 31 ELSE 1 END;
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
    customer_id, customer_name, payment_method, date, note, entry_type, created_at
  )
  SELECT v_company_id, v_branch_id,
         (o->>'product_id')::uuid, o->>'product_name', o->>'category', o->>'size', o->>'color',
         (o->>'quantity')::numeric, (o->>'price')::numeric,
         (o->>'price')::numeric * (o->>'quantity')::numeric,
         (o->>'product_size_id')::uuid,
         v_customer_id, v_customer_name, v_payment_method, v_sale_day,
         'Qo''lda sotuv', 'sale', v_sale_at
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
$function$
;

-- ── return_items ──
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
    ORDER BY COALESCE(NULLIF(v_txn.payment_breakdown->>k, '')::numeric, 0) DESC, o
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
$function$
;

-- ── create_manual_return ──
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
    entry_type, product_size_id, created_at
  )
  SELECT v_company_id, v_branch_id, ps.product_id, p.name, p.category, ps.size, ps.color,
         t.qty, t.price, COALESCE(ps.purchase_price, 0), t.price, round(t.price * t.qty, 2), v_ret_day,
         COALESCE(v_reason, c_default_reason), 'return', t.id, v_ret_at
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
$function$
;

-- ── delete_stock_in_entry ──
CREATE OR REPLACE FUNCTION public.delete_stock_in_entry(p_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_branch_id uuid;
  v_entry_type text;
  v_quantity numeric;
  v_product_size_id uuid;
  v_size_branch uuid;
  v_stock numeric;
  v_e public.stock_in_entries%ROWTYPE;
  v_pool_qty numeric;
  v_pool_pp numeric;
  v_new_pp numeric;
  v_outflow boolean;
BEGIN
  IF NOT public.has_permission('kirim') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;

  SELECT branch_id, entry_type, quantity, product_size_id
    INTO v_branch_id, v_entry_type, v_quantity, v_product_size_id
  FROM public.stock_in_entries
  WHERE id = p_id AND company_id = v_company_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  PERFORM public.assert_branch_access(v_branch_id);

  IF v_entry_type = 'return' THEN
    RAISE EXCEPTION 'kirim_return_locked';
  END IF;

  IF v_product_size_id IS NULL THEN
    RAISE EXCEPTION 'kirim_legacy_locked';
  END IF;

  SELECT branch_id, stock INTO v_size_branch, v_stock
  FROM public.product_sizes
  WHERE id = v_product_size_id AND company_id = v_company_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'kirim_legacy_locked';
  END IF;

  PERFORM public.assert_branch_access(v_size_branch);

  IF v_stock < v_quantity THEN
    RAISE EXCEPTION 'kirim_stock_used';
  END IF;

  -- Reverse the weighted average of this branch's cost pool:
  -- (pool value - this receipt's value) / (pool qty - receipt qty).
  SELECT * INTO v_e FROM public.stock_in_entries WHERE id = p_id AND company_id = v_company_id;
  PERFORM public.retail_cost_lock(v_company_id, v_e.product_id, v_e.size, v_e.color, v_size_branch);
  SELECT COALESCE(sum(GREATEST(ps.stock, 0)), 0), max(ps.purchase_price)
    INTO v_pool_qty, v_pool_pp
  FROM public.product_sizes ps
  WHERE ps.company_id = v_company_id AND ps.product_id = v_e.product_id
    AND ps.size = v_e.size AND ps.color = v_e.color AND ps.branch_id = v_size_branch;
  -- Exact reversal is only valid while nothing has left this cost pool
  -- since the receipt (sales, write-offs, transfers out, supplier returns,
  -- counts). Otherwise the receipt's share can't be isolated: keep the
  -- current average. Never let it drop to <= 0.
  SELECT EXISTS (
           SELECT 1 FROM public.stock_out_entries so
           JOIN public.product_sizes ps ON ps.id = so.product_size_id
           WHERE so.company_id = v_company_id AND so.created_at >= v_e.created_at
             AND ps.company_id = v_company_id AND ps.product_id = v_e.product_id
             AND ps.size = v_e.size AND ps.color = v_e.color AND ps.branch_id = v_size_branch)
      OR EXISTS (
           SELECT 1 FROM public.stock_transfer_items ti
           JOIN public.product_sizes ps ON ps.id = ti.from_product_size_id
           WHERE ti.company_id = v_company_id AND ti.created_at >= v_e.created_at
             AND ps.company_id = v_company_id AND ps.product_id = v_e.product_id
             AND ps.size = v_e.size AND ps.color = v_e.color AND ps.branch_id = v_size_branch)
      OR EXISTS (
           SELECT 1 FROM public.supplier_return_items ri
           JOIN public.product_sizes ps ON ps.id = ri.product_size_id
           WHERE ri.company_id = v_company_id AND ri.created_at >= v_e.created_at
             AND ps.company_id = v_company_id AND ps.product_id = v_e.product_id
             AND ps.size = v_e.size AND ps.color = v_e.color AND ps.branch_id = v_size_branch)
      OR EXISTS (
           SELECT 1 FROM public.stock_count_items ci
           JOIN public.product_sizes ps ON ps.id = ci.product_size_id
           WHERE ci.company_id = v_company_id AND ci.updated_at >= v_e.created_at
             AND ps.company_id = v_company_id AND ps.product_id = v_e.product_id
             AND ps.size = v_e.size AND ps.color = v_e.color AND ps.branch_id = v_size_branch)
    INTO v_outflow;

  v_new_pp := v_pool_pp;
  IF NOT v_outflow AND v_pool_pp IS NOT NULL AND v_pool_qty - v_quantity > 0 THEN
    v_new_pp := round(
      (v_pool_qty * v_pool_pp - v_quantity * COALESCE(v_e.unit_price, v_e.purchase_price, 0)) / (v_pool_qty - v_quantity), 2);
    IF v_new_pp <= 0 THEN
      v_new_pp := v_pool_pp;
    END IF;
  END IF;

  UPDATE public.product_sizes
  SET stock = stock - v_quantity, updated_at = now()
  WHERE id = v_product_size_id AND company_id = v_company_id;

  IF v_new_pp IS DISTINCT FROM v_pool_pp THEN
    UPDATE public.product_sizes
    SET purchase_price = v_new_pp, updated_at = now()
    WHERE company_id = v_company_id AND product_id = v_e.product_id
      AND size = v_e.size AND color = v_e.color AND branch_id = v_size_branch;
  END IF;

  DELETE FROM public.stock_in_entries
  WHERE id = p_id AND company_id = v_company_id;
END;
$function$
;

-- ── delete_stock_out_entry ──
CREATE OR REPLACE FUNCTION public.delete_stock_out_entry(p_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_entry_type text;
  v_branch_id uuid;
  v_quantity numeric;
  v_product_size_id uuid;
  v_size_branch uuid;
  v_cost numeric;
  v_ps RECORD;
  v_pool_qty numeric;
  v_pool_pp numeric;
BEGIN
  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;

  SELECT entry_type, branch_id, quantity, product_size_id, purchase_price
  INTO v_entry_type, v_branch_id, v_quantity, v_product_size_id, v_cost
  FROM public.stock_out_entries
  WHERE id = p_id AND company_id = v_company_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Entry not found';
  END IF;

  IF v_entry_type = 'brak' AND NOT public.has_permission('brak') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  IF v_entry_type IN ('manual', 'sale') AND NOT public.has_permission('chiqim') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  PERFORM public.assert_branch_access(v_branch_id);

  IF v_entry_type = 'sale' THEN
    RAISE EXCEPTION 'stockout_sale_locked';
  END IF;

  IF v_product_size_id IS NULL THEN
    RAISE EXCEPTION 'stockout_legacy_locked';
  END IF;

  SELECT branch_id, product_id, size, color INTO v_ps
  FROM public.product_sizes
  WHERE id = v_product_size_id AND company_id = v_company_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'stockout_legacy_locked';
  END IF;

  v_size_branch := v_ps.branch_id;
  PERFORM public.assert_branch_access(v_size_branch);

  -- Stock comes back at the cost it left with, re-averaged into the pool.
  IF v_cost IS NOT NULL AND COALESCE(v_quantity, 0) > 0 THEN
    PERFORM public.retail_cost_lock(v_company_id, v_ps.product_id, v_ps.size, v_ps.color, v_size_branch);
    SELECT COALESCE(sum(GREATEST(ps.stock, 0)), 0), max(ps.purchase_price)
      INTO v_pool_qty, v_pool_pp
    FROM public.product_sizes ps
    WHERE ps.company_id = v_company_id AND ps.product_id = v_ps.product_id
      AND ps.size = v_ps.size AND ps.color = v_ps.color AND ps.branch_id = v_size_branch;
    UPDATE public.product_sizes ps
    SET purchase_price = CASE
          WHEN v_pool_qty > 0 AND v_pool_pp IS NOT NULL
            THEN round((v_pool_qty * v_pool_pp + v_quantity * v_cost) / (v_pool_qty + v_quantity), 2)
          ELSE v_cost END,
        updated_at = now()
    WHERE ps.company_id = v_company_id AND ps.product_id = v_ps.product_id
      AND ps.size = v_ps.size AND ps.color = v_ps.color AND ps.branch_id = v_size_branch;
  END IF;

  UPDATE public.product_sizes
  SET stock = stock + COALESCE(v_quantity, 0), updated_at = now()
  WHERE id = v_product_size_id AND company_id = v_company_id;

  DELETE FROM public.stock_out_entries
  WHERE id = p_id AND company_id = v_company_id;
END;
$function$
;

-- ── stock_out ──
CREATE OR REPLACE FUNCTION public.stock_out(p_entries jsonb, p_entry_type text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_entry jsonb;
  v_product_size_id uuid;
  v_quantity numeric;
  v_sell_price numeric;
  v_ps record;
  v_color text;
  v_size_branch uuid;
  v_kind text;
  v_date date;
BEGIN
  -- 'sale' rows are written only by sell_cart / create_manual_sale (they
  -- record the money); a direct call would remove stock without a sale.
  IF p_entry_type = 'sale' THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'entry_type';
  END IF;
  IF p_entry_type IS NULL OR p_entry_type NOT IN ('brak', 'manual') THEN
    RAISE EXCEPTION 'Invalid entry_type: %', p_entry_type;
  END IF;

  IF p_entry_type = 'manual' AND NOT public.has_permission('chiqim') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  IF p_entry_type = 'brak' AND NOT public.has_permission('brak') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  IF p_entry_type = 'sale' AND NOT public.has_permission('pos') THEN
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
    BEGIN
      v_product_size_id := NULLIF(v_entry->>'product_size_id', '')::uuid;
      v_quantity := (v_entry->>'quantity')::numeric;
      v_sell_price := COALESCE((v_entry->>'sell_price')::numeric, 0);
    EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'quantity';
    END;
    BEGIN
      v_date := COALESCE(NULLIF(v_entry->>'date', '')::date, (now() AT TIME ZONE 'Asia/Tashkent')::date);
    EXCEPTION WHEN OTHERS THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'date';
    END;
    PERFORM public.retail_check_doc_date(v_date, 'document');

    IF v_product_size_id IS NULL OR v_quantity IS NULL OR v_quantity <= 0 THEN
      RAISE EXCEPTION 'Invalid stock-out entry: %', v_entry;
    END IF;

    v_kind := CASE
      WHEN p_entry_type <> 'brak' THEN NULL
      WHEN v_entry->>'writeoff_kind' = 'tester' THEN 'tester'
      ELSE 'brak'
    END;

    IF v_quantity <> round(v_quantity, 3) THEN
      RAISE EXCEPTION 'Invalid stock-out entry: %', v_entry;
    END IF;

    v_color := NULL;
    v_size_branch := NULL;
    SELECT color, branch_id INTO v_color, v_size_branch
    FROM public.product_sizes
    WHERE id = v_product_size_id AND company_id = v_company_id
    FOR UPDATE;

    -- Names and the valuation price come from the variant itself.
    SELECT ps.product_id, p.name, p.category, ps.size,
           COALESCE(ps.selling_price, p.price, 0) AS price,
           COALESCE(ps.purchase_price, 0) AS cost
      INTO v_ps
    FROM public.product_sizes ps
    JOIN public.products p ON p.id = ps.product_id
    WHERE ps.id = v_product_size_id AND ps.company_id = v_company_id;
    IF FOUND THEN
      v_sell_price := v_ps.price;
    END IF;

    IF FOUND THEN
      PERFORM public.assert_branch_access(v_size_branch);
    END IF;

    INSERT INTO public.stock_out_entries (
      company_id, product_id, product_name, category, size, color,
      quantity, sell_price, total_amount, customer_id, customer_name,
      payment_method, date, note, entry_type, product_size_id, writeoff_kind, purchase_price
    ) VALUES (
      v_company_id,
      COALESCE(v_ps.product_id, NULLIF(v_entry->>'product_id', '')::uuid),
      COALESCE(v_ps.name, v_entry->>'product_name'),
      COALESCE(v_ps.category, v_entry->>'category'),
      COALESCE(v_ps.size, v_entry->>'size'),
      COALESCE(v_color, ''),
      v_quantity,
      v_sell_price,
      v_sell_price * v_quantity,
      NULLIF(v_entry->>'customer_id', '')::uuid,
      v_entry->>'customer_name',
      v_entry->>'payment_method',
      v_date,
      v_entry->>'note',
      p_entry_type,
      v_product_size_id,
      v_kind,
      v_ps.cost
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
  END LOOP;
END;
$function$
;

-- ── stock_in ──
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

      v_generated_barcode := COALESCE(v_sibling_barcode, public.retail_next_barcode(v_company_id));
      UPDATE public.product_sizes
      SET barcode = v_generated_barcode
      WHERE id = v_product_size_id AND (barcode IS NULL OR barcode = '');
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

-- ── shift_summary ──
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
    SELECT t.status, t.net_amount,
           CASE WHEN t.payment_method IN ('Naqd', 'cash') THEN 'cash'
                WHEN t.payment_method IN ('Karta', 'card') THEN 'card'
                WHEN t.payment_method = 'Click' THEN 'click'
                WHEN t.payment_method = 'Payme' THEN 'payme'
                ELSE 'other' END AS m
    FROM transactions_net t WHERE t.shift_id = p_shift_id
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
    SELECT m, sum(net_amount) AS amt FROM sales GROUP BY m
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
    'otherAmount', (SELECT COALESCE(sum(amt), 0) FROM per WHERE m = 'other')
  ) INTO v_out;
  RETURN v_out;
END;
$function$
;

-- ── retail_cash_moves ──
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
      SELECT k.key AS method, COALESCE(NULLIF(t.payment_breakdown->>k.key, ''), '0')::numeric AS amt
      FROM unnest(ARRAY['cash', 'card', 'transfer']) AS k(key)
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
$function$
;

-- ── create_supplier_payment ──
CREATE OR REPLACE FUNCTION public.create_supplier_payment(p_supplier_id uuid, p_amount numeric, p_payment_method text DEFAULT 'cash'::text, p_date date DEFAULT NULL::date, p_note text DEFAULT NULL::text, p_branch_id uuid DEFAULT NULL::uuid)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_id uuid;
  v_branch_id uuid;
BEGIN
  IF NOT public.has_permission('yetkazuvchilar') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.suppliers WHERE id = p_supplier_id AND company_id = v_company_id) THEN
    RAISE EXCEPTION 'Supplier not found';
  END IF;
  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'Invalid amount';
  END IF;
  IF COALESCE(p_payment_method, 'cash') NOT IN ('cash', 'card', 'transfer') THEN
    RAISE EXCEPTION 'Invalid payment method';
  END IF;

  PERFORM public.retail_check_doc_date(COALESCE(p_date, (now() AT TIME ZONE 'Asia/Tashkent')::date), 'document');

  -- Branch whose cash paid: the requested one (access-checked), else the
  -- user's / default branch; NULL (company level) only if none resolves.
  IF p_branch_id IS NOT NULL THEN
    v_branch_id := public.resolve_branch_id(p_branch_id);
  ELSE
    BEGIN
      v_branch_id := public.resolve_branch_id(NULL);
    EXCEPTION WHEN OTHERS THEN
      v_branch_id := NULL;
    END;
  END IF;

  INSERT INTO public.supplier_payments (
    company_id, branch_id, supplier_id, amount, payment_method, date, note, created_by, created_by_name
  ) VALUES (
    v_company_id, v_branch_id, p_supplier_id, p_amount, COALESCE(p_payment_method, 'cash'),
    COALESCE(p_date, (now() AT TIME ZONE 'Asia/Tashkent')::date), NULLIF(trim(p_note), ''), auth.uid(),
    (SELECT full_name FROM public.users WHERE id = auth.uid())
  )
  RETURNING id INTO v_id;

  RETURN v_id;
END;
$function$
;

-- ── create_supplier_adjustment ──
CREATE OR REPLACE FUNCTION public.create_supplier_adjustment(p_supplier_id uuid, p_amount numeric, p_date date DEFAULT NULL::date, p_note text DEFAULT NULL::text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_id uuid;
BEGIN
  IF NOT public.has_permission('yetkazuvchilar') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.suppliers WHERE id = p_supplier_id AND company_id = v_company_id) THEN
    RAISE EXCEPTION 'Supplier not found';
  END IF;
  IF p_amount IS NULL OR p_amount = 0 THEN
    RAISE EXCEPTION 'Invalid amount';
  END IF;
  IF NULLIF(trim(p_note), '') IS NULL THEN
    RAISE EXCEPTION 'adjustment_note_required';
  END IF;
  PERFORM public.retail_check_doc_date(COALESCE(p_date, (now() AT TIME ZONE 'Asia/Tashkent')::date), 'document');

  INSERT INTO public.supplier_adjustments (
    company_id, supplier_id, amount, date, note, created_by, created_by_name
  ) VALUES (
    v_company_id, p_supplier_id, p_amount, COALESCE(p_date, (now() AT TIME ZONE 'Asia/Tashkent')::date),
    trim(p_note), auth.uid(),
    (SELECT full_name FROM public.users WHERE id = auth.uid())
  )
  RETURNING id INTO v_id;

  RETURN v_id;
END;
$function$
;

-- ── create_expense ──
CREATE OR REPLACE FUNCTION public.create_expense(p_data jsonb, p_branch_id uuid DEFAULT NULL::uuid)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_branch_id uuid;
  v_category_id uuid;
  v_amount numeric;
  v_id uuid;
BEGIN
  IF NOT public.has_permission('xarajatlar') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;

  v_amount := NULLIF(p_data->>'amount', '')::numeric;
  IF v_amount IS NULL OR v_amount <= 0 THEN
    RAISE EXCEPTION 'Amount must be greater than zero';
  END IF;

  v_category_id := NULLIF(p_data->>'category_id', '')::uuid;
  IF v_category_id IS NOT NULL THEN
    PERFORM 1 FROM public.expense_categories
    WHERE id = v_category_id AND company_id = v_company_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Expense category not found';
    END IF;
  END IF;

  v_branch_id := public.resolve_branch_id(p_branch_id);

  INSERT INTO public.expenses (
    company_id, branch_id, category_id, amount, payment_method, date, note, created_by
  ) VALUES (
    v_company_id,
    v_branch_id,
    v_category_id,
    v_amount,
    COALESCE(NULLIF(p_data->>'payment_method', ''), 'cash'),
    COALESCE(NULLIF(p_data->>'date', '')::date, (now() AT TIME ZONE 'Asia/Tashkent')::date),
    NULLIF(trim(p_data->>'note'), ''),
    auth.uid()
  )
  RETURNING id INTO v_id;

  RETURN v_id;
END;
$function$
;

-- ── Loyalty RPCs: internal only (no client grant) ───────────────────────
CREATE OR REPLACE FUNCTION public.earn_loyalty(p_customer_id uuid, p_transaction_id uuid, p_purchase_amount numeric)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
BEGIN
  IF NOT public.has_permission('pos') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;
  IF p_customer_id IS NULL OR p_transaction_id IS NULL THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'transaction_id';
  END IF;
  -- Amount comes from the sale itself (p_purchase_amount ignored); once per sale.
  PERFORM public.retail_loyalty_earn(v_company_id, p_customer_id, p_transaction_id);
END;
$function$;

CREATE OR REPLACE FUNCTION public.redeem_loyalty(p_customer_id uuid, p_transaction_id uuid, p_balls numeric)
 RETURNS numeric
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_branch_id uuid;
  v_redeem_rate numeric;
  v_balance numeric;
  v_txn RECORD;
  v_used numeric;
BEGIN
  IF NOT public.has_permission('pos') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;

  IF p_customer_id IS NULL THEN
    RAISE EXCEPTION 'customer_id is required';
  END IF;

  SELECT branch_id INTO v_branch_id
  FROM public.customers
  WHERE id = p_customer_id AND company_id = v_company_id
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Invalid customer_id for this company';
  END IF;

  PERFORM public.assert_branch_access(v_branch_id);

  IF p_balls IS NULL OR p_balls <= 0 OR p_balls = 'NaN'::numeric THEN
    RAISE EXCEPTION 'p_balls must be a positive number';
  END IF;

  -- Redemption belongs to a real, completed sale of this customer.
  IF p_transaction_id IS NULL THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'transaction_id';
  END IF;
  SELECT t.total_amount, t.customer_id, t.status INTO v_txn
  FROM public.transactions t
  WHERE t.id = p_transaction_id AND t.company_id = v_company_id
  FOR UPDATE;
  IF NOT FOUND OR v_txn.customer_id IS DISTINCT FROM p_customer_id OR v_txn.status <> 'completed' THEN
    RAISE EXCEPTION 'Invalid transaction_id for this company';
  END IF;

  PERFORM pg_advisory_xact_lock(1, hashtext(p_customer_id::text));

  SELECT redeem_rate INTO v_redeem_rate
  FROM public.loyalty_config
  WHERE company_id = v_company_id AND is_active = true;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Loyalty is not configured or is inactive for this company';
  END IF;

  v_balance := public.get_customer_loyalty_balance(p_customer_id);

  IF v_balance < p_balls THEN
    RAISE EXCEPTION 'Insufficient loyalty balance: has %, requested %', v_balance, p_balls;
  END IF;

  -- The money value of all redemptions on one sale never exceeds its total.
  SELECT COALESCE(sum(l.amount), 0) INTO v_used
  FROM public.loyalty_transactions l
  WHERE l.company_id = v_company_id AND l.transaction_id = p_transaction_id
    AND l.type = 'redeem' AND COALESCE(l.note, '') NOT LIKE 'return:%';
  IF round((v_used + p_balls) * COALESCE(v_redeem_rate, 0), 2) > COALESCE(v_txn.total_amount, 0) THEN
    RAISE EXCEPTION 'loyalty_exceeds_total';
  END IF;

  INSERT INTO public.loyalty_transactions (company_id, branch_id, customer_id, transaction_id, type, amount)
  VALUES (v_company_id, v_branch_id, p_customer_id, p_transaction_id, 'redeem', p_balls);

  RETURN round(p_balls * v_redeem_rate, 2);
END;
$function$;

REVOKE ALL ON FUNCTION public.earn_loyalty(uuid, uuid, numeric) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.use_cashback(uuid, numeric, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.redeem_loyalty(uuid, uuid, numeric) FROM PUBLIC, anon, authenticated;

-- ── Owner summary: permission + returns on the return day ───────────────
CREATE OR REPLACE FUNCTION public.retail_owner_summary(p_today date, p_branch_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_month_start date := date_trunc('month', p_today)::date;
  v_out jsonb;
  v_suppliers numeric := NULL;
  v_role text;
BEGIN
  SELECT u.role INTO v_role FROM public.users u WHERE u.id = auth.uid();
  IF v_role IS NULL OR (v_role NOT IN ('owner', 'admin') AND NOT public.has_permission('dashboard')) THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  -- Sales on their sale day (also later fully returned ones: status
  -- 'cancelled'); every return (POS and manual) on its return day, so a
  -- closed period's figures never change.
  SELECT jsonb_build_object(
    'sales_today', COALESCE(SUM(t.total_amount) FILTER (WHERE t.date = p_today), 0),
    'sales_today_count', COUNT(*) FILTER (WHERE t.date = p_today),
    'sales_month', COALESCE(SUM(t.total_amount), 0),
    'sales_month_count', COUNT(*)
  ) INTO v_out
  FROM public.transactions t
  WHERE t.status IN ('completed', 'cancelled')
    AND t.date BETWEEN v_month_start AND p_today
    AND (p_branch_id IS NULL OR t.branch_id = p_branch_id);

  v_out := v_out || jsonb_build_object(
    'sales_today', (v_out->>'sales_today')::numeric - COALESCE((
      SELECT sum(m.refund_amount) FROM public.retail_return_lines m
      WHERE m.day = p_today AND (p_branch_id IS NULL OR m.branch_id = p_branch_id)), 0),
    'sales_month', (v_out->>'sales_month')::numeric - COALESCE((
      SELECT sum(m.refund_amount) FROM public.retail_return_lines m
      WHERE m.day BETWEEN v_month_start AND p_today AND (p_branch_id IS NULL OR m.branch_id = p_branch_id)), 0));

  v_out := v_out || jsonb_build_object(
    'cash', (SELECT COALESCE(SUM(m.amount), 0) FROM public.retail_cash_moves(NULL, p_today, p_branch_id) m),
    'cash_by_method', (SELECT COALESCE(jsonb_object_agg(b.method, b.balance), '{}'::jsonb)
                       FROM public.retail_cash_balance(p_today + 1, p_branch_id) b),
    'stock_value', (SELECT COALESCE(SUM(GREATEST(ps.stock, 0) * COALESCE(ps.purchase_price, 0)), 0)
                    FROM public.product_sizes ps
                    WHERE p_branch_id IS NULL OR ps.branch_id = p_branch_id),
    'customers_debt', (SELECT COALESCE(SUM(GREATEST(b.balance, 0)), 0)
                       FROM public.retail_customer_balances(p_branch_id) b)
  );

  IF public.has_permission('yetkazuvchilar') THEN
    SELECT COALESCE(SUM(GREATEST(COALESCE(s.opening_balance, 0) + COALESCE(b.purchases, 0) - COALESCE(b.returned, 0)
                                 - COALESCE(b.paid, 0) + COALESCE(b.adjusted, 0), 0)), 0)
      INTO v_suppliers
    FROM public.suppliers s
    LEFT JOIN public.retail_supplier_balances() b ON b.supplier_id = s.id;
  END IF;

  RETURN v_out || jsonb_build_object('suppliers_debt', v_suppliers);
END;
$function$;

-- ── Dashboard: sales on the sale day, returns on the return day ─────────
CREATE OR REPLACE FUNCTION public.retail_dashboard(p_start date, p_end date, p_prev_start date, p_prev_end date, p_branch_id uuid DEFAULT NULL::uuid, p_payment text DEFAULT NULL::text, p_category text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_out jsonb;
BEGIN
  IF NOT public.has_permission('dashboard') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  WITH tx AS (
    -- Every sale on its sale day, fully returned ones included ('cancelled'):
    -- the return is a separate event on its own day (rl below).
    SELECT t.id, t.date, t.created_at, t.total_amount AS net_amount, COALESCE(t.branch_id::text, '') AS branch,
           CASE WHEN t.date BETWEEN p_start AND p_end THEN 'c' ELSE 'p' END AS per
    FROM transactions t
    WHERE t.status IN ('completed', 'cancelled')
      AND (t.date BETWEEN p_start AND p_end OR t.date BETWEEN p_prev_start AND p_prev_end)
      AND (p_branch_id IS NULL OR t.branch_id = p_branch_id)
      AND (p_payment IS NULL OR t.payment_method = p_payment)
      AND (p_category IS NULL OR EXISTS (
            SELECT 1 FROM transaction_items i JOIN products pr ON pr.id = i.product_id
            WHERE i.transaction_id = t.id AND pr.category = p_category))
  ),
  -- All returns on the return day. Manual returns have no payment method,
  -- so they are left out when a payment filter is on.
  mr AS (
    SELECT m.*, COALESCE(m.branch_id::text, '') AS branch,
           CASE WHEN m.day BETWEEN p_start AND p_end THEN 'c' ELSE 'p' END AS per
    FROM retail_return_lines m
    WHERE (p_payment IS NULL OR m.payment_method = p_payment)
      AND (m.day BETWEEN p_start AND p_end OR m.day BETWEEN p_prev_start AND p_prev_end)
      AND (p_branch_id IS NULL OR m.branch_id = p_branch_id)
      AND (p_category IS NULL OR m.category = p_category)
  ),
  items AS (
    SELECT tx.branch, COALESCE(i.product_id::text, '') AS product_id, i.product_name,
           i.quantity, i.price,
           COALESCE(i.purchase_price, 0) AS purchase_price
    FROM tx JOIN transaction_items i ON i.transaction_id = tx.id
    WHERE tx.per = 'c'
  ),
  mrc AS (SELECT * FROM mr WHERE per = 'c')
  SELECT jsonb_build_object(
    'cur', jsonb_build_object(
      'count', (SELECT count(*) FROM tx WHERE per = 'c'),
      'revenue', (SELECT COALESCE(sum(net_amount), 0) FROM tx WHERE per = 'c')
               - (SELECT COALESCE(sum(refund_amount), 0) FROM mrc)),
    'prev', jsonb_build_object(
      'count', (SELECT count(*) FROM tx WHERE per = 'p'),
      'revenue', (SELECT COALESCE(sum(net_amount), 0) FROM tx WHERE per = 'p')
               - (SELECT COALESCE(sum(refund_amount), 0) FROM mr WHERE per = 'p')),
    'gross', (SELECT COALESCE(sum(price * quantity), 0) FROM items) - (SELECT COALESCE(sum(refund_amount), 0) FROM mrc),
    'cogs', (SELECT COALESCE(sum(purchase_price * quantity), 0) FROM items) - (SELECT COALESCE(sum(cost), 0) FROM mrc),
    'buckets', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('p', per, 'd', date, 'h', hour2, 'amt', amt))
      FROM (
        SELECT per, date, hour2, sum(amt) AS amt FROM (
          SELECT per, date, (extract(hour FROM created_at AT TIME ZONE 'Asia/Tashkent')::int / 2) AS hour2, net_amount AS amt FROM tx
          UNION ALL
          SELECT per, day, (extract(hour FROM created_at AT TIME ZONE 'Asia/Tashkent')::int / 2), -refund_amount FROM mr
        ) u GROUP BY per, date, hour2
      ) b), '[]'::jsonb),
    'branches', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('id', b.branch, 'revenue', b.revenue, 'receipts', b.receipts, 'profit', b.profit))
      FROM (
        SELECT branch, sum(revenue) AS revenue, sum(receipts) AS receipts, sum(profit) AS profit FROM (
          SELECT branch, net_amount AS revenue, 1 AS receipts, 0::numeric AS profit FROM tx WHERE per = 'c'
          UNION ALL
          SELECT branch, 0, 0, (price - purchase_price) * quantity FROM items
          UNION ALL
          SELECT branch, -refund_amount, 0, -(refund_amount - cost) FROM mrc
        ) u GROUP BY branch
      ) b), '[]'::jsonb),
    'products', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('id', product_id, 'name', name, 'qty', qty, 'revenue', revenue))
      FROM (
        SELECT product_id, max(name) AS name, sum(qty) AS qty, sum(revenue) AS revenue FROM (
          SELECT product_id, product_name AS name, quantity AS qty, price * quantity AS revenue FROM items
          UNION ALL
          SELECT COALESCE(product_id::text, ''), product_name, -quantity, -refund_amount FROM mrc
        ) u GROUP BY product_id
        HAVING sum(qty) <> 0 OR sum(revenue) <> 0
      ) p), '[]'::jsonb)
  ) INTO v_out;
  RETURN v_out;
END;
$function$;

REVOKE ALL ON FUNCTION public.create_supplier_payment(uuid, numeric, text, date, text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_supplier_payment(uuid, numeric, text, date, text, uuid) TO authenticated;
