-- Money fixes (audit 19.11.2026, phase 1).
--  #1  retail_cash_moves: a fully returned (cancelled) sale keeps its income;
--      the refund is the outflow (it was subtracted twice).
--  #9  refunds use the return's method, else the original sale's method
--      (POS returns were always counted as cash).
--  #28 return_items: refunds of a sale on credit first reduce the buyer's
--      debt (nasiya 'repaid', return_id) and only the rest is paid out; the
--      kassa refund row excludes that debt part.
--  #8  return_items dates its stock-in by the Tashkent day.
--  #21 sell_cart / return_items reject quantities with > 3 decimals.
--  #3  sell_cart: server-side cashier and the create_manual_sale date window.
--  #14 retail_dashboard / retail_owner_summary: sums net of returns.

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
BEGIN
  SELECT jsonb_build_object(
    'sales_today', COALESCE(SUM(t.net_amount) FILTER (WHERE t.date = p_today), 0),
    'sales_today_count', COUNT(*) FILTER (WHERE t.date = p_today),
    'sales_month', COALESCE(SUM(t.net_amount), 0),
    'sales_month_count', COUNT(*)
  ) INTO v_out
  -- Same basis as the website dashboard: completed sales, net of returns.
  FROM public.transactions_net t
  WHERE t.status = 'completed'
    AND t.date BETWEEN v_month_start AND p_today
    AND (p_branch_id IS NULL OR t.branch_id = p_branch_id);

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

CREATE OR REPLACE FUNCTION public.retail_dashboard(p_start date, p_end date, p_prev_start date, p_prev_end date, p_branch_id uuid DEFAULT NULL::uuid, p_payment text DEFAULT NULL::text, p_category text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  WITH tx AS (
    SELECT t.id, t.date, t.created_at, t.net_amount, COALESCE(t.branch_id::text, '') AS branch,
           CASE WHEN t.date BETWEEN p_start AND p_end THEN 'c' ELSE 'p' END AS per
    FROM transactions_net t
    WHERE t.status = 'completed'
      AND (t.date BETWEEN p_start AND p_end OR t.date BETWEEN p_prev_start AND p_prev_end)
      AND (p_branch_id IS NULL OR t.branch_id = p_branch_id)
      AND (p_payment IS NULL OR t.payment_method = p_payment)
      AND (p_category IS NULL OR EXISTS (
            SELECT 1 FROM transaction_items i JOIN products pr ON pr.id = i.product_id
            WHERE i.transaction_id = t.id AND pr.category = p_category))
  ),
  items AS (
    SELECT tx.per, tx.branch, COALESCE(i.product_id::text, '') AS product_id, i.product_name,
           (i.quantity - COALESCE(i.returned_quantity, 0)) AS quantity, i.price, COALESCE(i.purchase_price, 0) AS purchase_price
    FROM tx JOIN transaction_items i ON i.transaction_id = tx.id
    WHERE tx.per = 'c'
  )
  SELECT jsonb_build_object(
    'cur', (SELECT jsonb_build_object(
              'count', count(*),
              'revenue', COALESCE(sum(net_amount), 0))
            FROM tx WHERE per = 'c'),
    'prev', (SELECT jsonb_build_object(
              'count', count(*),
              'revenue', COALESCE(sum(net_amount), 0))
            FROM tx WHERE per = 'p'),
    'gross', (SELECT COALESCE(sum(price * quantity), 0) FROM items),
    'cogs', (SELECT COALESCE(sum(purchase_price * quantity), 0) FROM items),
    'buckets', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('p', per, 'd', date, 'h', hour2, 'amt', amt))
      FROM (
        SELECT per, date,
               (extract(hour FROM created_at AT TIME ZONE 'Asia/Tashkent')::int / 2) AS hour2,
               sum(net_amount) AS amt
        FROM tx GROUP BY per, date, hour2
      ) b), '[]'::jsonb),
    'branches', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('id', b.branch, 'revenue', b.revenue, 'receipts', b.receipts,
                                          'profit', COALESCE(ip.profit, 0)))
      FROM (SELECT branch, sum(net_amount) AS revenue, count(*) AS receipts FROM tx WHERE per = 'c' GROUP BY branch) b
      LEFT JOIN (SELECT branch, sum((price - purchase_price) * quantity) AS profit FROM items GROUP BY branch) ip
        ON ip.branch = b.branch), '[]'::jsonb),
    'products', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('id', product_id, 'name', name, 'qty', qty, 'revenue', revenue))
      FROM (SELECT product_id, max(product_name) AS name, sum(quantity) AS qty, sum(price * quantity) AS revenue
            FROM items GROUP BY product_id) p), '[]'::jsonb)
  );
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
           returned_quantity, price, product_size_id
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

    SELECT ps.size, p.category INTO v_size, v_category
    FROM public.product_sizes ps
    JOIN public.products p ON p.id = ps.product_id
    WHERE ps.id = v_ti.product_size_id;

    INSERT INTO public.return_items (
      return_id, transaction_item_id, product_size_id, quantity, refund_amount
    ) VALUES (
      v_return_id, v_transaction_item_id, v_ti.product_size_id, v_quantity, v_refund_amount
    );

    INSERT INTO public.stock_in_entries (
      company_id, product_id, product_name, category, size,
      quantity, unit_price, purchase_price, total_amount, date, note,
      entry_type, product_size_id
    ) VALUES (
      v_company_id, v_ti.product_id, v_ti.product_name, v_category, v_size,
      v_quantity, v_ti.price, v_ti.price, v_ti.price * v_quantity, v_today,
      trim(p_reason), 'return', v_ti.product_size_id
    );

    UPDATE public.product_sizes
    SET stock = stock + v_quantity, updated_at = now()
    WHERE id = v_ti.product_size_id AND company_id = v_company_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'product_sizes row not found for %', v_ti.product_size_id;
    END IF;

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

  v_credit := CASE WHEN v_txn.customer_id IS NULL THEN 0
                   ELSE LEAST(v_ret_total, GREATEST(v_sale_debt - v_prior_credit, 0)) END;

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
    FROM (VALUES ('cash'), ('card'), ('transfer')) AS m(k)
    ORDER BY COALESCE(NULLIF(v_txn.payment_breakdown->>k, '')::numeric, 0) DESC
    LIMIT 1;
  ELSE
    v_method := public.retail_cash_method(v_txn.payment_method);
  END IF;

  UPDATE public.returns SET refund_method = v_method WHERE id = v_return_id;

  RETURN v_return_id;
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
      v_promo_discount := public.get_best_promotion_discount(v_product_size_id, v_today);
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
    PERFORM public.earn_loyalty(p_customer_id, v_transaction_id, v_final_total);
  END IF;

  RETURN v_transaction_id;
END;
$function$;
