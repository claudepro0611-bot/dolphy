-- Audit 19.11.2026, phase 2.
--  * Period lock (davrni yopish): companies.retail_locked_until + row
--    triggers on every retail document table + owner RPC.
--  * #5  manual returns reduce revenue / profit (view
--        retail_manual_return_lines; dashboard, owner summary, compare).
--  * #4  retail_dashboard checks has_permission('dashboard').
--  * Comparative sales analysis RPC (retail_compare).
--  * #7  shift_summary / close_shift computed on the server.
--  * #8  Tashkent business day in 8 RPCs.
--  * #22 stock_out takes names / price from the variant; 3-decimal check.

-- ════════════════════════════════════════════════════════════════════════
-- 1. Period lock ("davrni yopish", as MyStore's Max Update Date)
-- ════════════════════════════════════════════════════════════════════════
ALTER TABLE public.companies ADD COLUMN IF NOT EXISTS retail_locked_until date;
COMMENT ON COLUMN public.companies.retail_locked_until IS
  'Retail documents dated on or before this day (Asia/Tashkent) cannot be added, changed or deleted.';

-- Row guard. TG_ARGV[0] = the row's day column, TG_ARGV[1] = 'date' | 'ts'
-- (timestamptz, converted to the Tashkent day), TG_ARGV[2] = comma list of
-- columns an UPDATE of a locked row may still change (e.g. a sale's status
-- when it is returned today).
CREATE OR REPLACE FUNCTION public.retail_period_lock_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_lock date;
  v_col text := TG_ARGV[0];
  v_kind text := TG_ARGV[1];
  v_free text[] := string_to_array(COALESCE(NULLIF(TG_ARGV[2], ''), ''), ',');
  v_old date;
  v_new date;
  v_company uuid;
  v_o jsonb;
  v_n jsonb;
  k text;
BEGIN
  IF current_setting('dolphy.skip_period_lock', true) = 'on' THEN
    RETURN COALESCE(NEW, OLD);
  END IF;

  v_company := CASE WHEN TG_OP = 'DELETE' THEN OLD.company_id ELSE NEW.company_id END;
  SELECT c.retail_locked_until INTO v_lock FROM public.companies c WHERE c.id = v_company;
  IF v_lock IS NULL THEN
    RETURN COALESCE(NEW, OLD);
  END IF;

  IF TG_OP <> 'INSERT' THEN
    v_o := to_jsonb(OLD);
    v_old := CASE WHEN v_kind = 'ts' THEN ((v_o->>v_col)::timestamptz AT TIME ZONE 'Asia/Tashkent')::date
                  ELSE (v_o->>v_col)::date END;
  END IF;
  IF TG_OP <> 'DELETE' THEN
    v_n := to_jsonb(NEW);
    v_new := CASE WHEN v_kind = 'ts' THEN ((v_n->>v_col)::timestamptz AT TIME ZONE 'Asia/Tashkent')::date
                  ELSE (v_n->>v_col)::date END;
  END IF;

  IF TG_OP = 'INSERT' AND v_new <= v_lock THEN
    RAISE EXCEPTION 'period_locked' USING DETAIL = v_lock::text;
  ELSIF TG_OP = 'DELETE' AND v_old <= v_lock THEN
    RAISE EXCEPTION 'period_locked' USING DETAIL = v_lock::text;
  ELSIF TG_OP = 'UPDATE' AND (v_old <= v_lock OR v_new <= v_lock) THEN
    FOREACH k IN ARRAY v_free LOOP
      IF k <> '' THEN v_o := v_o - k; v_n := v_n - k; END IF;
    END LOOP;
    IF v_o IS DISTINCT FROM v_n THEN
      RAISE EXCEPTION 'period_locked' USING DETAIL = v_lock::text;
    END IF;
  END IF;
  RETURN COALESCE(NEW, OLD);
END;
$$;

DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT * FROM (VALUES
    ('transactions',         'date',       'date', 'status'),
    ('stock_in_entries',     'date',       'date', ''),
    ('stock_out_entries',    'date',       'date', ''),
    ('supplier_payments',    'date',       'date', ''),
    ('supplier_returns',     'date',       'date', ''),
    ('supplier_adjustments', 'date',       'date', ''),
    ('expenses',             'date',       'date', ''),
    ('stock_transfers',      'date',       'date', ''),
    ('returns',              'created_at', 'ts',   ''),
    ('nasiya_transactions',  'created_at', 'ts',   '')
  ) AS t(tbl, col, kind, free)
  LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON public.%I', r.tbl || '_period_lock', r.tbl);
    EXECUTE format(
      'CREATE TRIGGER %I BEFORE INSERT OR UPDATE OR DELETE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.retail_period_lock_guard(%L, %L, %L)',
      r.tbl || '_period_lock', r.tbl, r.col, r.kind, r.free);
  END LOOP;
END $$;

-- Owner sets / clears the lock day (NULL = open).
CREATE OR REPLACE FUNCTION public.set_retail_period_lock(p_until date)
RETURNS date
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company uuid := public.get_company_id();
  v_today date := (now() AT TIME ZONE 'Asia/Tashkent')::date;
BEGIN
  IF v_company IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.users u WHERE u.id = auth.uid() AND u.company_id = v_company AND u.role = 'owner'
  ) THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  IF p_until IS NOT NULL AND p_until >= v_today THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'lock_date_must_be_past';
  END IF;
  UPDATE public.companies SET retail_locked_until = p_until WHERE id = v_company;
  RETURN p_until;
END;
$$;
REVOKE ALL ON FUNCTION public.set_retail_period_lock(date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_retail_period_lock(date) TO authenticated;

-- ════════════════════════════════════════════════════════════════════════
-- 2. Manual returns (source 'manual', no sale link) as revenue reductions
-- ════════════════════════════════════════════════════════════════════════
-- One row per returned line: day/time (Tashkent), branch, customer, product,
-- quantity, refund value and cost at the variant's purchase price.
CREATE OR REPLACE VIEW public.retail_manual_return_lines
WITH (security_invoker = true) AS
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
       ri.quantity * COALESCE(ps.purchase_price, 0) AS cost
FROM public.returns r
JOIN public.return_items ri ON ri.return_id = r.id
LEFT JOIN public.product_sizes ps ON ps.id = ri.product_size_id
LEFT JOIN public.products p ON p.id = ps.product_id
LEFT JOIN public.customers c ON c.id = r.customer_id
WHERE r.source = 'manual';
GRANT SELECT ON public.retail_manual_return_lines TO authenticated;

-- ════════════════════════════════════════════════════════════════════════
-- 3. retail_dashboard: permission, net of POS returns (qty) and of manual
--    returns (revenue, buckets, profit, products)
-- ════════════════════════════════════════════════════════════════════════
CREATE OR REPLACE FUNCTION public.retail_dashboard(
  p_start date, p_end date, p_prev_start date, p_prev_end date,
  p_branch_id uuid DEFAULT NULL, p_payment text DEFAULT NULL, p_category text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_out jsonb;
BEGIN
  IF NOT public.has_permission('dashboard') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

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
  -- Manual returns: no payment method, so left out when a payment filter is on.
  mr AS (
    SELECT m.*, COALESCE(m.branch_id::text, '') AS branch,
           CASE WHEN m.day BETWEEN p_start AND p_end THEN 'c' ELSE 'p' END AS per
    FROM retail_manual_return_lines m
    WHERE p_payment IS NULL
      AND (m.day BETWEEN p_start AND p_end OR m.day BETWEEN p_prev_start AND p_prev_end)
      AND (p_branch_id IS NULL OR m.branch_id = p_branch_id)
      AND (p_category IS NULL OR m.category = p_category)
  ),
  items AS (
    SELECT tx.branch, COALESCE(i.product_id::text, '') AS product_id, i.product_name,
           (i.quantity - COALESCE(i.returned_quantity, 0)) AS quantity, i.price,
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
$$;
REVOKE ALL ON FUNCTION public.retail_dashboard(date, date, date, date, uuid, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.retail_dashboard(date, date, date, date, uuid, text, text) TO authenticated;

-- ════════════════════════════════════════════════════════════════════════
-- 4. Comparative sales analysis (two periods by product / category / customer)
-- ════════════════════════════════════════════════════════════════════════
CREATE OR REPLACE FUNCTION public.retail_compare(
  p_a_start date, p_a_end date, p_b_start date, p_b_end date,
  p_group text DEFAULT 'product', p_branch_id uuid DEFAULT NULL
) RETURNS TABLE(key text, label text, a_qty numeric, a_revenue numeric, a_profit numeric,
                b_qty numeric, b_revenue numeric, b_profit numeric)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NOT (public.has_permission('reports') AND public.has_permission('reports_sotuvlar')) THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  IF p_group NOT IN ('product', 'category', 'customer') THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'p_group';
  END IF;

  RETURN QUERY
  WITH lines AS (
    -- Sale lines net of returned quantity (a fully returned sale nets to 0).
    SELECT t.date AS day, i.product_id, i.product_name, pr.category, t.customer_id, t.customer_name,
           (i.quantity - COALESCE(i.returned_quantity, 0)) AS qty,
           (i.quantity - COALESCE(i.returned_quantity, 0)) * i.price AS revenue,
           (i.quantity - COALESCE(i.returned_quantity, 0)) * (i.price - COALESCE(i.purchase_price, 0)) AS profit
    FROM transactions t
    JOIN transaction_items i ON i.transaction_id = t.id
    LEFT JOIN products pr ON pr.id = i.product_id
    WHERE (t.date BETWEEN p_a_start AND p_a_end OR t.date BETWEEN p_b_start AND p_b_end)
      AND (p_branch_id IS NULL OR t.branch_id = p_branch_id)
    UNION ALL
    SELECT m.day, m.product_id, m.product_name, m.category, m.customer_id, m.customer_name,
           -m.quantity, -m.refund_amount, -(m.refund_amount - m.cost)
    FROM retail_manual_return_lines m
    WHERE (m.day BETWEEN p_a_start AND p_a_end OR m.day BETWEEN p_b_start AND p_b_end)
      AND (p_branch_id IS NULL OR m.branch_id = p_branch_id)
  ), keyed AS (
    SELECT CASE p_group
             WHEN 'product' THEN COALESCE(l.product_id::text, l.product_name, '')
             WHEN 'category' THEN COALESCE(NULLIF(l.category, ''), '—')
             ELSE COALESCE(l.customer_id::text, '') END AS k,
           CASE p_group
             WHEN 'product' THEN COALESCE(l.product_name, '—')
             WHEN 'category' THEN COALESCE(NULLIF(l.category, ''), '—')
             ELSE COALESCE(NULLIF(l.customer_name, ''), 'Mijozsiz') END AS lbl,
           l.day, l.qty, l.revenue, l.profit
    FROM lines l
  )
  SELECT k.k, max(k.lbl),
         COALESCE(sum(k.qty) FILTER (WHERE k.day BETWEEN p_a_start AND p_a_end), 0),
         COALESCE(sum(k.revenue) FILTER (WHERE k.day BETWEEN p_a_start AND p_a_end), 0),
         COALESCE(sum(k.profit) FILTER (WHERE k.day BETWEEN p_a_start AND p_a_end), 0),
         COALESCE(sum(k.qty) FILTER (WHERE k.day BETWEEN p_b_start AND p_b_end), 0),
         COALESCE(sum(k.revenue) FILTER (WHERE k.day BETWEEN p_b_start AND p_b_end), 0),
         COALESCE(sum(k.profit) FILTER (WHERE k.day BETWEEN p_b_start AND p_b_end), 0)
  FROM keyed k
  GROUP BY k.k;
END;
$$;
REVOKE ALL ON FUNCTION public.retail_compare(date, date, date, date, text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.retail_compare(date, date, date, date, text, uuid) TO authenticated;

-- ════════════════════════════════════════════════════════════════════════
-- 5. Shift report and close computed on the server (POS)
-- ════════════════════════════════════════════════════════════════════════
-- Money kept from the shift's sales (net of their returns) by method, minus
-- refunds paid out during the shift for sales of other shifts.
CREATE OR REPLACE FUNCTION public.shift_summary(p_shift_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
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
                WHEN t.payment_method = 'Click' THEN 'click'
                WHEN t.payment_method = 'Payme' THEN 'payme'
                ELSE 'card' END AS m
    FROM transactions_net t WHERE t.shift_id = p_shift_id
  ), other_refunds AS (
    SELECT CASE WHEN COALESCE(r.refund_method, public.retail_cash_method(t.payment_method)) = 'cash' THEN 'cash' ELSE 'card' END AS m,
           (SELECT COALESCE(sum(ri.refund_amount), 0) FROM return_items ri WHERE ri.return_id = r.id) AS amt
    FROM returns r JOIN transactions t ON t.id = r.transaction_id
    WHERE r.created_by = v_shift.cashier_id
      AND r.created_at >= v_shift.started_at
      AND r.created_at < COALESCE(v_shift.ended_at, now())
      AND t.shift_id IS DISTINCT FROM p_shift_id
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
    'paymeAmount', (SELECT COALESCE(sum(amt), 0) FROM per WHERE m = 'payme')
  ) INTO v_out;
  RETURN v_out;
END;
$$;
REVOKE ALL ON FUNCTION public.shift_summary(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.shift_summary(uuid) TO authenticated;

CREATE OR REPLACE FUNCTION public.close_shift(p_shift_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company uuid := public.get_company_id();
  v_shift record;
  v_role text;
  v_sum jsonb;
BEGIN
  IF v_company IS NULL OR NOT public.has_permission('pos') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  SELECT s.* INTO v_shift FROM shifts s
  WHERE s.id = p_shift_id AND s.company_id = v_company FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'shift_not_found';
  END IF;
  SELECT u.role INTO v_role FROM users u WHERE u.id = auth.uid();
  IF v_shift.cashier_id IS DISTINCT FROM auth.uid() AND v_role NOT IN ('owner', 'admin') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  IF v_shift.status <> 'active' THEN
    RAISE EXCEPTION 'shift_not_active';
  END IF;

  v_sum := public.shift_summary(p_shift_id);
  UPDATE shifts SET
    status = 'closed', ended_at = now(),
    total_sales = (v_sum->>'totalSales')::int,
    total_amount = (v_sum->>'totalAmount')::numeric,
    cash_amount = (v_sum->>'cashAmount')::numeric,
    card_amount = (v_sum->>'cardAmount')::numeric,
    click_amount = (v_sum->>'clickAmount')::numeric,
    payme_amount = (v_sum->>'paymeAmount')::numeric
  WHERE id = p_shift_id;
  RETURN v_sum;
END;
$$;
REVOKE ALL ON FUNCTION public.close_shift(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.close_shift(uuid) TO authenticated;

CREATE OR REPLACE FUNCTION public.create_stock_transfer(p_from_warehouse_id uuid, p_to_warehouse_id uuid, p_items jsonb, p_note text DEFAULT NULL::text, p_date date DEFAULT NULL::date)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_from_branch uuid;
  v_transfer_id uuid;
  v_number integer;
  v_item jsonb;
  v_quantity numeric;
  v_src public.product_sizes%ROWTYPE;
  v_dest_id uuid;
  v_product_name text;
  v_category text;
  v_user_name text;
BEGIN
  IF NOT public.has_permission('peremeshenie') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;

  IF p_from_warehouse_id IS NULL OR p_to_warehouse_id IS NULL OR p_from_warehouse_id = p_to_warehouse_id THEN
    RAISE EXCEPTION 'Invalid warehouses';
  END IF;

  PERFORM 1 FROM public.warehouses
  WHERE company_id = v_company_id AND id IN (p_from_warehouse_id, p_to_warehouse_id)
  ORDER BY id
  FOR KEY SHARE;

  IF (SELECT count(*) FROM public.warehouses
      WHERE company_id = v_company_id AND id IN (p_from_warehouse_id, p_to_warehouse_id)) <> 2 THEN
    RAISE EXCEPTION 'Invalid warehouses';
  END IF;

  SELECT branch_id INTO v_from_branch
  FROM public.warehouses
  WHERE id = p_from_warehouse_id AND company_id = v_company_id;

  PERFORM public.assert_branch_access(v_from_branch);

  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'No items to transfer';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('stock_transfer:' || v_company_id::text));
  SELECT COALESCE(max(number), 0) + 1 INTO v_number
  FROM public.stock_transfers WHERE company_id = v_company_id;

  SELECT full_name INTO v_user_name FROM public.users WHERE id = auth.uid();

  INSERT INTO public.stock_transfers (
    company_id, number, from_warehouse_id, to_warehouse_id, date, note, created_by, created_by_name
  ) VALUES (
    v_company_id, v_number, p_from_warehouse_id, p_to_warehouse_id,
    COALESCE(p_date, (now() AT TIME ZONE 'Asia/Tashkent')::date), NULLIF(trim(p_note), ''), auth.uid(), v_user_name
  )
  RETURNING id INTO v_transfer_id;

  FOR v_item IN SELECT * FROM jsonb_array_elements(p_items)
  LOOP
    v_quantity := (v_item->>'quantity')::numeric;
    IF v_quantity IS NULL OR v_quantity <= 0 THEN
      RAISE EXCEPTION 'Invalid quantity: %', v_item;
    END IF;

    SELECT * INTO v_src
    FROM public.product_sizes
    WHERE id = (v_item->>'product_size_id')::uuid
      AND company_id = v_company_id
      AND warehouse_id = p_from_warehouse_id
    FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Invalid product_size_id: %', v_item->>'product_size_id';
    END IF;
    IF v_src.stock < v_quantity THEN
      RAISE EXCEPTION 'Insufficient stock for product_size %', v_src.id;
    END IF;

    UPDATE public.product_sizes
    SET stock = stock - v_quantity, updated_at = now()
    WHERE id = v_src.id;

    INSERT INTO public.product_sizes (
      company_id, product_id, size, color, stock, warehouse_id,
      purchase_price, selling_price, sku, barcode, updated_at
    ) VALUES (
      v_company_id, v_src.product_id, v_src.size, v_src.color, v_quantity, p_to_warehouse_id,
      v_src.purchase_price, v_src.selling_price, v_src.sku, NULLIF(v_src.barcode, ''), now()
    )
    ON CONFLICT (company_id, product_id, size, color, warehouse_id) DO UPDATE
      SET stock = public.product_sizes.stock + excluded.stock,
          updated_at = now()
    RETURNING id INTO v_dest_id;

    -- Price-list prices follow the variant into the new warehouse row.
    INSERT INTO public.price_list_items (price_list_id, product_size_id, company_id, price)
    SELECT price_list_id, v_dest_id, company_id, price
    FROM public.price_list_items
    WHERE product_size_id = v_src.id
    ON CONFLICT (price_list_id, product_size_id) DO NOTHING;

    SELECT name, category INTO v_product_name, v_category
    FROM public.products WHERE id = v_src.product_id;

    INSERT INTO public.stock_transfer_items (
      company_id, transfer_id, product_id, product_name, category, size, color,
      quantity, purchase_price, from_product_size_id, to_product_size_id
    ) VALUES (
      v_company_id, v_transfer_id, v_src.product_id, COALESCE(v_product_name, '—'), v_category,
      v_src.size, v_src.color, v_quantity, COALESCE(v_src.purchase_price, 0), v_src.id, v_dest_id
    );
  END LOOP;

  RETURN v_transfer_id;
END;
$function$;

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
$function$;

CREATE OR REPLACE FUNCTION public.create_supplier_payment(p_supplier_id uuid, p_amount numeric, p_payment_method text DEFAULT 'cash'::text, p_date date DEFAULT NULL::date, p_note text DEFAULT NULL::text)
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
  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'Invalid amount';
  END IF;
  IF COALESCE(p_payment_method, 'cash') NOT IN ('cash', 'card', 'transfer') THEN
    RAISE EXCEPTION 'Invalid payment method';
  END IF;

  INSERT INTO public.supplier_payments (
    company_id, supplier_id, amount, payment_method, date, note, created_by, created_by_name
  ) VALUES (
    v_company_id, p_supplier_id, p_amount, COALESCE(p_payment_method, 'cash'),
    COALESCE(p_date, (now() AT TIME ZONE 'Asia/Tashkent')::date), NULLIF(trim(p_note), ''), auth.uid(),
    (SELECT full_name FROM public.users WHERE id = auth.uid())
  )
  RETURNING id INTO v_id;

  RETURN v_id;
END;
$function$;

CREATE OR REPLACE FUNCTION public.create_supplier_return(p_supplier_id uuid, p_warehouse_id uuid, p_items jsonb, p_note text DEFAULT NULL::text, p_date date DEFAULT NULL::date)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_warehouse_branch uuid;
  v_return_id uuid;
  v_number integer;
  v_item jsonb;
  v_quantity numeric;
  v_price numeric;
  v_src public.product_sizes%ROWTYPE;
  v_product_name text;
  v_category text;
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

  SELECT w.branch_id INTO v_warehouse_branch
  FROM public.warehouses w
  WHERE w.id = p_warehouse_id AND w.company_id = v_company_id
  FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Invalid warehouse';
  END IF;

  PERFORM public.assert_branch_access(v_warehouse_branch);

  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'No items to return';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('supplier_return:' || v_company_id::text));
  SELECT COALESCE(max(number), 0) + 1 INTO v_number
  FROM public.supplier_returns WHERE company_id = v_company_id;

  INSERT INTO public.supplier_returns (
    company_id, number, supplier_id, warehouse_id, date, note, created_by, created_by_name
  ) VALUES (
    v_company_id, v_number, p_supplier_id, p_warehouse_id, COALESCE(p_date, (now() AT TIME ZONE 'Asia/Tashkent')::date),
    NULLIF(trim(p_note), ''), auth.uid(), (SELECT full_name FROM public.users WHERE id = auth.uid())
  )
  RETURNING id INTO v_return_id;

  FOR v_item IN SELECT * FROM jsonb_array_elements(p_items)
  LOOP
    v_quantity := (v_item->>'quantity')::numeric;
    v_price := COALESCE((v_item->>'price')::numeric, 0);
    IF v_quantity IS NULL OR v_quantity <= 0 THEN
      RAISE EXCEPTION 'Invalid quantity: %', v_item;
    END IF;
    IF v_price < 0 THEN
      RAISE EXCEPTION 'Invalid price: %', v_item;
    END IF;

    SELECT * INTO v_src
    FROM public.product_sizes
    WHERE id = (v_item->>'product_size_id')::uuid
      AND company_id = v_company_id
      AND warehouse_id = p_warehouse_id
    FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Invalid product_size_id: %', v_item->>'product_size_id';
    END IF;
    IF v_src.stock < v_quantity THEN
      RAISE EXCEPTION 'Insufficient stock for product_size %', v_src.id;
    END IF;

    UPDATE public.product_sizes SET stock = stock - v_quantity, updated_at = now() WHERE id = v_src.id;

    SELECT name, category INTO v_product_name, v_category FROM public.products WHERE id = v_src.product_id;

    INSERT INTO public.supplier_return_items (
      company_id, return_id, product_size_id, product_id, product_name, category, size, color, quantity, price
    ) VALUES (
      v_company_id, v_return_id, v_src.id, v_src.product_id, COALESCE(v_product_name, '—'), v_category,
      v_src.size, v_src.color, v_quantity, v_price
    );
  END LOOP;

  RETURN v_return_id;
END;
$function$;

CREATE OR REPLACE FUNCTION public.set_customer_vip(p_customer_id uuid, p_vip_discount_percent numeric)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_branch_id uuid;
BEGIN
  IF NOT public.has_permission('marketing') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;

  IF p_vip_discount_percent IS NOT NULL
     AND (p_vip_discount_percent < 0 OR p_vip_discount_percent > 100) THEN
    RAISE EXCEPTION 'vip_discount_percent must be NULL or between 0 and 100';
  END IF;

  SELECT branch_id INTO v_branch_id
  FROM public.customers
  WHERE id = p_customer_id AND company_id = v_company_id
  FOR NO KEY UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Customer not found';
  END IF;

  PERFORM public.assert_branch_access(v_branch_id);

  UPDATE public.customers
  SET
    vip_discount_percent = p_vip_discount_percent,
    vip_since = CASE
      WHEN p_vip_discount_percent IS NOT NULL AND p_vip_discount_percent > 0 THEN
        CASE
          WHEN customers.vip_discount_percent IS NULL OR customers.vip_discount_percent = 0
            THEN (now() AT TIME ZONE 'Asia/Tashkent')::date
          ELSE customers.vip_since
        END
      ELSE NULL
    END
  WHERE id = p_customer_id AND company_id = v_company_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Customer not found';
  END IF;
END;
$function$;

CREATE OR REPLACE FUNCTION public.set_exchange_rate(p_date date, p_rate numeric, p_currency text DEFAULT 'USD'::text, p_source text DEFAULT 'manual'::text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_id uuid;
BEGIN
  IF NOT public.has_permission('sozlamalar') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;

  IF p_rate IS NULL OR round(p_rate, 2) <= 0 OR p_rate >= 1000000000000 THEN
    RAISE EXCEPTION 'Invalid rate';
  END IF;

  IF p_date IS NULL THEN
    RAISE EXCEPTION 'Date is required';
  END IF;

  -- (now() AT TIME ZONE 'Asia/Tashkent')::date is UTC on Supabase; compare against Tashkent local date.
  IF p_date > (now() AT TIME ZONE 'Asia/Tashkent')::date THEN
    RAISE EXCEPTION 'Date cannot be in the future';
  END IF;

  IF p_currency IS NULL OR p_currency NOT IN ('USD') THEN
    RAISE EXCEPTION 'Invalid currency';
  END IF;

  IF p_source IS NULL OR p_source NOT IN ('manual', 'cbu', 'market') THEN
    RAISE EXCEPTION 'Invalid source';
  END IF;

  INSERT INTO public.exchange_rates (company_id, currency, rate, rate_date, source, created_by)
  VALUES (v_company_id, p_currency, p_rate, p_date, p_source, auth.uid())
  ON CONFLICT (company_id, currency, rate_date) DO UPDATE
    SET rate       = EXCLUDED.rate,
        source     = EXCLUDED.source,
        created_by = auth.uid(),
        updated_at = now()
  RETURNING id INTO v_id;

  RETURN v_id;
END;
$function$;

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

    v_quantity := (v_entry->>'quantity')::numeric;
    v_purchase_price := COALESCE((v_entry->>'purchase_price')::numeric, 0);
    v_selling_price := COALESCE((v_entry->>'selling_price')::numeric, 0);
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

    IF v_quantity IS NULL OR v_quantity <= 0 THEN
      RAISE EXCEPTION 'Invalid stock-in quantity: %', v_entry;
    END IF;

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

    INSERT INTO public.product_sizes (
      company_id, product_id, size, color, stock, warehouse_id,
      purchase_price, selling_price, updated_at
    ) VALUES (
      v_company_id, v_product_id, v_entry->>'size', v_color, v_quantity, v_warehouse_id,
      v_purchase_price, v_selling_price, now()
    )
    ON CONFLICT (company_id, product_id, size, color, warehouse_id) DO UPDATE
      SET stock = public.product_sizes.stock + excluded.stock,
          purchase_price = excluded.purchase_price,
          selling_price = excluded.selling_price,
          updated_at = now()
    RETURNING id, barcode INTO v_product_size_id, v_current_barcode;

    -- One price per variant across the warehouses OF THIS BRANCH.
    UPDATE public.product_sizes
    SET purchase_price = v_purchase_price, selling_price = v_selling_price, updated_at = now()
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

      v_generated_barcode := COALESCE(
        v_sibling_barcode,
        lpad(extract(epoch FROM now())::bigint::text, 13, '0') || lpad(v_product_size_id::text, 4, '0')
      );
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
      COALESCE((v_entry->>'date')::date, (now() AT TIME ZONE 'Asia/Tashkent')::date),
      v_entry->>'note',
      v_product_size_id,
      v_entry_type
    );
  END LOOP;
END;
$function$;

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
BEGIN
  IF p_entry_type NOT IN ('sale', 'brak', 'manual') THEN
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
    v_product_size_id := NULLIF(v_entry->>'product_size_id', '')::uuid;
    v_quantity := (v_entry->>'quantity')::numeric;
    v_sell_price := COALESCE((v_entry->>'sell_price')::numeric, 0);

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
           COALESCE(ps.selling_price, p.price, 0) AS price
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
      payment_method, date, note, entry_type, product_size_id, writeoff_kind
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
      COALESCE((v_entry->>'date')::date, (now() AT TIME ZONE 'Asia/Tashkent')::date),
      v_entry->>'note',
      p_entry_type,
      v_product_size_id,
      v_kind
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

  -- Manual returns (no sale link) reduce sales on their return day.
  v_out := v_out || jsonb_build_object(
    'sales_today', (v_out->>'sales_today')::numeric - COALESCE((
      SELECT sum(m.refund_amount) FROM public.retail_manual_return_lines m
      WHERE m.day = p_today AND (p_branch_id IS NULL OR m.branch_id = p_branch_id)), 0),
    'sales_month', (v_out->>'sales_month')::numeric - COALESCE((
      SELECT sum(m.refund_amount) FROM public.retail_manual_return_lines m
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
