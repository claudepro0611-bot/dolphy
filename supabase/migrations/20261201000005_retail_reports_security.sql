-- Retail audit 01.12.2026, reports / stock count / security fixes:
--  * retail_compare (Qiyosiy): every sale on its sale day at full quantity,
--    every return (POS + manual) on its return day — the same basis as the
--    dashboard, Sotuvlar, Foyda and Moliya (it netted POS returns on the sale day).
--  * retail_dashboard: receipt count leaves out fully returned sales; the
--    category filter counts only the matching lines of a mixed receipt (cheque
--    discount shared pro-rata); the payment filter includes split ("Aralash")
--    sales by their payment_breakdown part.
--  * Stock counts: every applied change is stored (stock_count_items.applied_qty,
--    also for the zeroed uncounted lines and lines clamped at 0), the ledger uses
--    it, and an owner/admin can undo a completed count
--    (cancel_completed_stock_count) — refused when it would make stock negative.
--  * Ombor harakati: the part of the current stock no document explains
--    (imports, old direct edits) is its own column / row ("Hisobsiz farq"); the
--    opening balance is the documented one, so the history is not shifted.
--  * stock_out (brak): a variant without a purchase price is written off at its
--    last kirim price, or 0 — no longer blocked by the UI.
--  * Security: anon (and PUBLIC) lose EXECUTE on every public function; only the
--    pre-login RPC and the RLS helper functions stay callable by anon. New
--    functions are no longer anon-executable by default.

-- ─── 1) Dashboard / compare ──────────────────────────────────────────────────

-- Part of a sale paid by one payment method (dashboard payment filter):
-- 1 for a single-method sale of that method, the breakdown part / total for a
-- split sale, 0 otherwise. A NULL filter is 1.
CREATE OR REPLACE FUNCTION public.retail_pay_share(p_method text, p_breakdown jsonb, p_total numeric, p_filter text)
RETURNS numeric
LANGUAGE sql
IMMUTABLE
SET search_path = public, pg_temp
AS $$
  SELECT CASE
    WHEN p_filter IS NULL THEN 1::numeric
    WHEN p_method IS NOT DISTINCT FROM p_filter THEN 1::numeric
    WHEN p_breakdown IS NULL OR jsonb_typeof(p_breakdown) <> 'object' OR COALESCE(p_total, 0) <= 0 THEN 0::numeric
    ELSE LEAST(1::numeric, GREATEST(0::numeric, COALESCE(NULLIF(p_breakdown->>(
      CASE lower(p_filter)
        WHEN 'naqd' THEN 'cash'
        WHEN 'karta' THEN 'card'
        WHEN 'click' THEN 'click'
        WHEN 'payme' THEN 'payme'
        WHEN 'nasiya' THEN 'debt'
        WHEN 'o''tkazma' THEN 'transfer'
        WHEN 'otkazma' THEN 'transfer'
        ELSE lower(p_filter) END), '')::numeric, 0) / p_total))
  END
$$;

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

  WITH base AS (
    -- Every sale on its sale day, fully returned ones included ('cancelled'):
    -- the return is a separate event on its own day (mr below).
    SELECT t.id, t.date, t.created_at, t.status, t.total_amount, COALESCE(t.branch_id::text, '') AS branch,
           CASE WHEN t.date BETWEEN p_start AND p_end THEN 'c' ELSE 'p' END AS per,
           public.retail_pay_share(t.payment_method, t.payment_breakdown, t.total_amount, p_payment) AS pay_share
    FROM transactions t
    WHERE t.status IN ('completed', 'cancelled')
      AND (t.date BETWEEN p_start AND p_end OR t.date BETWEEN p_prev_start AND p_prev_end)
      AND (p_branch_id IS NULL OR t.branch_id = p_branch_id)
  ),
  lines AS (
    SELECT b.id AS tid, sum(i.price * i.quantity) AS all_amt,
           sum(i.price * i.quantity) FILTER (WHERE pr.category = p_category) AS cat_amt,
           bool_or(pr.category = p_category) AS has_cat
    FROM base b
    JOIN transaction_items i ON i.transaction_id = b.id
    LEFT JOIN products pr ON pr.id = i.product_id
    WHERE p_category IS NOT NULL
    GROUP BY b.id
  ),
  tx AS (
    -- Category filter: only the matching lines' share of the receipt (the
    -- cheque discount is shared pro-rata); payment filter: the part paid by
    -- that method (split sales included).
    SELECT b.id, b.date, b.created_at, b.status, b.branch, b.per, b.pay_share,
           CASE WHEN p_category IS NULL THEN 1::numeric
                WHEN COALESCE(l.all_amt, 0) = 0 THEN 1::numeric
                ELSE COALESCE(l.cat_amt, 0) / l.all_amt END AS cat_share,
           b.total_amount
    FROM base b
    LEFT JOIN lines l ON l.tid = b.id
    WHERE b.pay_share > 0
      AND (p_category IS NULL OR COALESCE(l.has_cat, false))
  ),
  txv AS (
    SELECT tx.*, tx.total_amount * tx.pay_share * tx.cat_share AS net_amount FROM tx
  ),
  -- All returns on the return day. Manual returns have no payment method, so
  -- they are left out when a payment filter is on; a POS return counts with
  -- its sale's share of that method.
  mr AS (
    SELECT m.day, m.created_at, m.product_id, m.product_name, COALESCE(m.branch_id::text, '') AS branch,
           CASE WHEN m.day BETWEEN p_start AND p_end THEN 'c' ELSE 'p' END AS per,
           m.quantity * s.share AS quantity, m.refund_amount * s.share AS refund_amount, m.cost * s.share AS cost
    FROM retail_return_lines m
    LEFT JOIN transactions t ON t.id = m.transaction_id
    CROSS JOIN LATERAL (
      SELECT CASE WHEN p_payment IS NULL THEN 1::numeric
                  WHEN t.id IS NULL THEN 0::numeric
                  ELSE public.retail_pay_share(t.payment_method, t.payment_breakdown, t.total_amount, p_payment) END AS share
    ) s
    WHERE s.share > 0
      AND (m.day BETWEEN p_start AND p_end OR m.day BETWEEN p_prev_start AND p_prev_end)
      AND (p_branch_id IS NULL OR m.branch_id = p_branch_id)
      AND (p_category IS NULL OR m.category = p_category)
  ),
  items AS (
    SELECT txv.branch, COALESCE(i.product_id::text, '') AS product_id, i.product_name,
           i.quantity * txv.pay_share AS quantity, i.price,
           COALESCE(i.purchase_price, 0) AS purchase_price
    FROM txv
    JOIN transaction_items i ON i.transaction_id = txv.id
    LEFT JOIN products pr ON pr.id = i.product_id
    WHERE txv.per = 'c'
      AND (p_category IS NULL OR pr.category = p_category)
  ),
  mrc AS (SELECT * FROM mr WHERE per = 'c')
  SELECT jsonb_build_object(
    'cur', jsonb_build_object(
      -- A fully returned sale is not a receipt (its money and the return still count).
      'count', (SELECT count(*) FROM txv WHERE per = 'c' AND status <> 'cancelled'),
      'revenue', (SELECT COALESCE(sum(net_amount), 0) FROM txv WHERE per = 'c')
               - (SELECT COALESCE(sum(refund_amount), 0) FROM mrc)),
    'prev', jsonb_build_object(
      'count', (SELECT count(*) FROM txv WHERE per = 'p' AND status <> 'cancelled'),
      'revenue', (SELECT COALESCE(sum(net_amount), 0) FROM txv WHERE per = 'p')
               - (SELECT COALESCE(sum(refund_amount), 0) FROM mr WHERE per = 'p')),
    'gross', (SELECT COALESCE(sum(price * quantity), 0) FROM items) - (SELECT COALESCE(sum(refund_amount), 0) FROM mrc),
    'cogs', (SELECT COALESCE(sum(purchase_price * quantity), 0) FROM items) - (SELECT COALESCE(sum(cost), 0) FROM mrc),
    'buckets', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('p', per, 'd', date, 'h', hour2, 'amt', amt))
      FROM (
        SELECT per, date, hour2, sum(amt) AS amt FROM (
          SELECT per, date, (extract(hour FROM created_at AT TIME ZONE 'Asia/Tashkent')::int / 2) AS hour2, net_amount AS amt FROM txv
          UNION ALL
          SELECT per, day, (extract(hour FROM created_at AT TIME ZONE 'Asia/Tashkent')::int / 2), -refund_amount FROM mr
        ) u GROUP BY per, date, hour2
      ) b), '[]'::jsonb),
    'branches', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('id', b.branch, 'revenue', b.revenue, 'receipts', b.receipts, 'profit', b.profit))
      FROM (
        SELECT branch, sum(revenue) AS revenue, sum(receipts) AS receipts, sum(profit) AS profit FROM (
          SELECT branch, net_amount AS revenue, CASE WHEN status <> 'cancelled' THEN 1 ELSE 0 END AS receipts, 0::numeric AS profit FROM txv WHERE per = 'c'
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

CREATE OR REPLACE FUNCTION public.retail_compare(p_a_start date, p_a_end date, p_b_start date, p_b_end date, p_group text DEFAULT 'product'::text, p_branch_id uuid DEFAULT NULL::uuid)
 RETURNS TABLE(key text, label text, a_qty numeric, a_revenue numeric, a_profit numeric, b_qty numeric, b_revenue numeric, b_profit numeric)
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
BEGIN
  IF NOT (public.has_permission('reports') AND public.has_permission('reports_sotuvlar')) THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  IF p_group NOT IN ('product', 'category', 'customer') THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'p_group';
  END IF;

  RETURN QUERY
  WITH lines AS (
    -- Every sale on its sale day at full quantity (fully returned ones too) ...
    SELECT t.date AS day, i.product_id, i.product_name, pr.category, t.customer_id, t.customer_name,
           i.quantity AS qty,
           i.quantity * i.price AS revenue,
           i.quantity * (i.price - COALESCE(i.purchase_price, 0)) AS profit
    FROM transactions t
    JOIN transaction_items i ON i.transaction_id = t.id
    LEFT JOIN products pr ON pr.id = i.product_id
    WHERE t.status IN ('completed', 'cancelled')
      AND (t.date BETWEEN p_a_start AND p_a_end OR t.date BETWEEN p_b_start AND p_b_end)
      AND (p_branch_id IS NULL OR t.branch_id = p_branch_id)
    UNION ALL
    -- ... and every return (POS + manual) on its return day, sale-time cost.
    SELECT m.day, m.product_id, m.product_name, m.category, m.customer_id,
           COALESCE(c.full_name, t.customer_name),
           -m.quantity, -m.refund_amount, -(m.refund_amount - m.cost)
    FROM retail_return_lines m
    LEFT JOIN transactions t ON t.id = m.transaction_id
    LEFT JOIN customers c ON c.id = m.customer_id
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
$function$;

-- ─── 2) Stock counts: store the applied change, allow undo ──────────────────

ALTER TABLE public.stock_count_items ADD COLUMN IF NOT EXISTS applied_qty numeric;
ALTER TABLE public.stock_counts ADD COLUMN IF NOT EXISTS reverted_at timestamptz;
ALTER TABLE public.stock_counts ADD COLUMN IF NOT EXISTS reverted_by uuid REFERENCES auth.users(id) ON DELETE SET NULL;

-- Legacy completed counts: the best known applied change is counted - expected.
UPDATE public.stock_count_items i
SET applied_qty = i.counted_qty - i.expected_qty
FROM public.stock_counts c
WHERE c.id = i.count_id AND c.status = 'completed'
  AND i.applied_qty IS NULL AND i.expected_qty IS NOT NULL;

CREATE OR REPLACE FUNCTION public.complete_stock_count(p_count_id uuid, p_zero_uncounted boolean DEFAULT false)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_count record;
  v_zero boolean := COALESCE(p_zero_uncounted, false);
BEGIN
  IF NOT public.has_permission('inventory') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;

  -- a)
  SELECT id, warehouse_id, status, branch_id INTO v_count
  FROM public.stock_counts
  WHERE id = p_count_id AND company_id = v_company_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Count not found';
  END IF;

  PERFORM public.assert_branch_access(v_count.branch_id);

  IF v_count.status <> 'draft' THEN
    RAISE EXCEPTION 'Count is not open';
  END IF;

  -- b)
  PERFORM 1
  FROM public.product_sizes ps
  WHERE ps.company_id = v_company_id
    AND (
      ps.id IN (
        SELECT i.product_size_id FROM public.stock_count_items i
        WHERE i.count_id = v_count.id AND i.company_id = v_company_id
      )
      OR (v_zero AND ps.warehouse_id = v_count.warehouse_id)
    )
  ORDER BY ps.id
  FOR UPDATE;

  -- c)
  IF EXISTS (
    SELECT 1
    FROM public.stock_count_items i
    JOIN public.product_sizes ps ON ps.id = i.product_size_id
    WHERE i.count_id = v_count.id
      AND i.company_id = v_company_id
      AND (ps.company_id <> v_company_id OR ps.warehouse_id <> v_count.warehouse_id)
  ) THEN
    RAISE EXCEPTION 'Item not in this warehouse';
  END IF;

  -- d)
  IF v_zero THEN
    INSERT INTO public.stock_count_items (company_id, count_id, product_size_id, counted_qty)
    SELECT v_company_id, v_count.id, ps.id, 0
    FROM public.product_sizes ps
    WHERE ps.company_id = v_company_id
      AND ps.warehouse_id = v_count.warehouse_id
      AND ps.stock <> 0
      AND NOT EXISTS (
        SELECT 1 FROM public.stock_count_items i
        WHERE i.count_id = v_count.id AND i.product_size_id = ps.id
      );
  END IF;

  -- e)
  -- expected = stock when the line was counted (legacy lines: now).
  UPDATE public.stock_count_items i
  SET expected_qty = COALESCE(i.snapshot_qty, ps.stock),
      purchase_price = ps.purchase_price
  FROM public.product_sizes ps
  WHERE i.count_id = v_count.id
    AND i.company_id = v_company_id
    AND ps.id = i.product_size_id
    AND ps.company_id = v_company_id;

  -- f)
  -- The exact change applied to the live stock (counted difference on top of
  -- goods sold / received after the line was counted, never below 0) is stored
  -- per line — zeroed uncounted lines included — so the ledger and an undo use
  -- exactly what happened to the stock.
  UPDATE public.stock_count_items i
  SET applied_qty = CASE WHEN i.counted_qty <> i.expected_qty
                         THEN GREATEST(0, ps.stock + i.counted_qty - i.expected_qty) - ps.stock
                         ELSE 0 END
  FROM public.product_sizes ps
  WHERE i.count_id = v_count.id
    AND i.company_id = v_company_id
    AND ps.id = i.product_size_id
    AND ps.company_id = v_company_id
    AND ps.warehouse_id = v_count.warehouse_id;

  UPDATE public.product_sizes ps
  SET stock = ps.stock + i.applied_qty,
      updated_at = now()
  FROM public.stock_count_items i
  WHERE i.count_id = v_count.id
    AND i.company_id = v_company_id
    AND ps.id = i.product_size_id
    AND ps.company_id = v_company_id
    AND ps.warehouse_id = v_count.warehouse_id
    AND i.applied_qty <> 0;

  -- g)
  UPDATE public.stock_counts
  SET status = 'completed',
      completed_by = auth.uid(),
      completed_at = now(),
      zero_uncounted = v_zero
  WHERE id = v_count.id AND company_id = v_company_id;
END;
$function$;

-- Undo a completed count (owner / admin): reverses exactly the stored applied
-- changes and marks the count cancelled (reverted_at); its lines leave the
-- ledger. Refused when a reversal would make some stock negative (goods sold
-- after a surplus was booked) or the count date is in a locked period.
CREATE OR REPLACE FUNCTION public.cancel_completed_stock_count(p_count_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid := public.retail_require_admin();
  v_count record;
  v_lock date;
  v_bad integer;
  v_names text;
BEGIN
  SELECT id, warehouse_id, status, branch_id, count_date, completed_at INTO v_count
  FROM public.stock_counts
  WHERE id = p_count_id AND company_id = v_company_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Count not found';
  END IF;
  PERFORM public.assert_branch_access(v_count.branch_id);
  IF v_count.status <> 'completed' THEN
    RAISE EXCEPTION 'Count is not completed';
  END IF;

  SELECT c.retail_locked_until INTO v_lock FROM public.companies c WHERE c.id = v_company_id;
  IF v_lock IS NOT NULL
     AND COALESCE(v_count.count_date, (v_count.completed_at AT TIME ZONE 'Asia/Tashkent')::date) <= v_lock THEN
    RAISE EXCEPTION 'period_locked' USING DETAIL = v_lock::text;
  END IF;

  PERFORM 1 FROM public.product_sizes ps
  WHERE ps.company_id = v_company_id
    AND ps.id IN (SELECT i.product_size_id FROM public.stock_count_items i
                  WHERE i.count_id = v_count.id AND COALESCE(i.applied_qty, 0) <> 0)
  ORDER BY ps.id
  FOR UPDATE;

  SELECT count(*), string_agg(p.name || COALESCE(' ' || NULLIF(ps.size, '-'), ''), ', ' ORDER BY p.name)
    INTO v_bad, v_names
  FROM public.stock_count_items i
  JOIN public.product_sizes ps ON ps.id = i.product_size_id AND ps.company_id = v_company_id
  LEFT JOIN public.products p ON p.id = ps.product_id
  WHERE i.count_id = v_count.id
    AND COALESCE(i.applied_qty, 0) > 0
    AND ps.stock - i.applied_qty < 0;
  IF v_bad > 0 THEN
    RAISE EXCEPTION 'revert_negative_stock' USING DETAIL = left(v_names, 500);
  END IF;

  UPDATE public.product_sizes ps
  SET stock = ps.stock - i.applied_qty,
      updated_at = now()
  FROM public.stock_count_items i
  WHERE i.count_id = v_count.id
    AND ps.id = i.product_size_id
    AND ps.company_id = v_company_id
    AND COALESCE(i.applied_qty, 0) <> 0;

  UPDATE public.stock_counts
  SET status = 'cancelled',
      reverted_at = now(),
      reverted_by = auth.uid()
  WHERE id = v_count.id AND company_id = v_company_id;
END;
$function$;

-- ─── 3) Stock ledger / Ombor harakati ────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.retail_stock_ledger(p_company uuid, p_warehouse uuid)
 RETURNS TABLE(product_size_id uuid, day date, kind text, qty numeric, doc_no integer, counterparty text, note text, ref_id uuid)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
  WITH sizes AS (
    SELECT ps.id FROM public.product_sizes ps
    WHERE ps.company_id = p_company AND ps.warehouse_id = p_warehouse
  )
  -- Kirim, opening stock, customer returns.
  SELECT e.product_size_id, e.date,
         CASE e.entry_type WHEN 'purchase' THEN 'in_purchase' WHEN 'return' THEN 'in_return' ELSE 'in_opening' END,
         e.quantity, NULL::integer, COALESCE(s.name, e.supplier), e.note, e.id
  FROM public.stock_in_entries e
  LEFT JOIN public.suppliers s ON s.id = e.supplier_id
  WHERE e.company_id = p_company AND e.product_size_id IN (SELECT id FROM sizes)

  UNION ALL
  -- Sales, write-offs (brak / tester), manual out.
  SELECT o.product_size_id, o.date,
         CASE o.entry_type WHEN 'sale' THEN 'out_sale' WHEN 'brak' THEN 'out_writeoff' ELSE 'out_manual' END,
         -o.quantity, NULL::integer, o.customer_name, o.note, o.id
  FROM public.stock_out_entries o
  WHERE o.company_id = p_company AND o.product_size_id IN (SELECT id FROM sizes)

  UNION ALL
  -- Transfers into this warehouse.
  SELECT i.to_product_size_id, t.date, 'in_transfer', i.quantity, t.number, w.name, t.note, t.id
  FROM public.stock_transfer_items i
  JOIN public.stock_transfers t ON t.id = i.transfer_id
  LEFT JOIN public.warehouses w ON w.id = t.from_warehouse_id
  WHERE i.company_id = p_company AND i.to_product_size_id IN (SELECT id FROM sizes)

  UNION ALL
  -- Transfers out of this warehouse.
  SELECT i.from_product_size_id, t.date, 'out_transfer', -i.quantity, t.number, w.name, t.note, t.id
  FROM public.stock_transfer_items i
  JOIN public.stock_transfers t ON t.id = i.transfer_id
  LEFT JOIN public.warehouses w ON w.id = t.to_warehouse_id
  WHERE i.company_id = p_company AND i.from_product_size_id IN (SELECT id FROM sizes)

  UNION ALL
  -- Returns to suppliers.
  SELECT i.product_size_id, r.date, 'out_supplier', -i.quantity, r.number, s.name, r.note, r.id
  FROM public.supplier_return_items i
  JOIN public.supplier_returns r ON r.id = i.return_id
  LEFT JOIN public.suppliers s ON s.id = r.supplier_id
  WHERE i.company_id = p_company AND i.product_size_id IN (SELECT id FROM sizes)

  UNION ALL
  -- Stock count changes of completed counts: the change actually applied to
  -- the stock (applied_qty; legacy lines counted - expected).
  SELECT i.product_size_id,
         COALESCE(c.count_date, (c.completed_at AT TIME ZONE 'Asia/Tashkent')::date),
         CASE WHEN COALESCE(i.applied_qty, i.counted_qty - i.expected_qty) > 0 THEN 'in_count' ELSE 'out_count' END,
         COALESCE(i.applied_qty, i.counted_qty - i.expected_qty), c.number, NULL::text, c.note, c.id
  FROM public.stock_count_items i
  JOIN public.stock_counts c ON c.id = i.count_id
  WHERE i.company_id = p_company AND c.status = 'completed'
    AND COALESCE(i.applied_qty, i.counted_qty - i.expected_qty) <> 0
    AND i.product_size_id IN (SELECT id FROM sizes)
$function$;

-- New result column (unexplained), so the function is recreated.
DROP FUNCTION IF EXISTS public.retail_stock_movement(uuid, date, date);
CREATE FUNCTION public.retail_stock_movement(p_warehouse_id uuid, p_from date, p_to date)
 RETURNS TABLE(product_size_id uuid, product_id uuid, product_name text, category text, unit text, size text, color text, purchase_price numeric, stock_now numeric, opening numeric, in_purchase numeric, in_return numeric, in_opening numeric, in_transfer numeric, in_count numeric, out_sale numeric, out_writeoff numeric, out_manual numeric, out_transfer numeric, out_supplier numeric, out_count numeric, closing numeric, unexplained numeric)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company uuid := public.retail_movement_guard(p_warehouse_id);
BEGIN
  IF p_from IS NULL OR p_to IS NULL OR p_from > p_to THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'period';
  END IF;
  -- opening     = documented balance before p_from (sum of ledger rows);
  -- unexplained = current stock − all documents (imports / old direct edits),
  --               shown as an explicit opening adjustment instead of being
  --               hidden inside every opening balance;
  -- closing     = opening + unexplained + in − out (= current stock − later docs).
  RETURN QUERY
  WITH l AS (
    SELECT * FROM public.retail_stock_ledger(v_company, p_warehouse_id)
  ), agg AS (
    SELECT l.product_size_id AS id,
           COALESCE(sum(l.qty), 0) AS total,
           COALESCE(sum(l.qty) FILTER (WHERE l.day < p_from), 0) AS before_from,
           COALESCE(sum(l.qty) FILTER (WHERE l.day <= p_to), 0) AS upto_to,
           COALESCE(sum(l.qty) FILTER (WHERE l.day BETWEEN p_from AND p_to AND l.kind = 'in_purchase'), 0) AS in_purchase,
           COALESCE(sum(l.qty) FILTER (WHERE l.day BETWEEN p_from AND p_to AND l.kind = 'in_return'), 0) AS in_return,
           COALESCE(sum(l.qty) FILTER (WHERE l.day BETWEEN p_from AND p_to AND l.kind = 'in_opening'), 0) AS in_opening,
           COALESCE(sum(l.qty) FILTER (WHERE l.day BETWEEN p_from AND p_to AND l.kind = 'in_transfer'), 0) AS in_transfer,
           COALESCE(sum(l.qty) FILTER (WHERE l.day BETWEEN p_from AND p_to AND l.kind = 'in_count'), 0) AS in_count,
           COALESCE(-sum(l.qty) FILTER (WHERE l.day BETWEEN p_from AND p_to AND l.kind = 'out_sale'), 0) AS out_sale,
           COALESCE(-sum(l.qty) FILTER (WHERE l.day BETWEEN p_from AND p_to AND l.kind = 'out_writeoff'), 0) AS out_writeoff,
           COALESCE(-sum(l.qty) FILTER (WHERE l.day BETWEEN p_from AND p_to AND l.kind = 'out_manual'), 0) AS out_manual,
           COALESCE(-sum(l.qty) FILTER (WHERE l.day BETWEEN p_from AND p_to AND l.kind = 'out_transfer'), 0) AS out_transfer,
           COALESCE(-sum(l.qty) FILTER (WHERE l.day BETWEEN p_from AND p_to AND l.kind = 'out_supplier'), 0) AS out_supplier,
           COALESCE(-sum(l.qty) FILTER (WHERE l.day BETWEEN p_from AND p_to AND l.kind = 'out_count'), 0) AS out_count
    FROM l GROUP BY l.product_size_id
  )
  SELECT ps.id, p.id, p.name, p.category, COALESCE(p.unit, 'dona'),
         ps.size, ps.color, ps.purchase_price, ps.stock,
         COALESCE(a.before_from, 0),
         COALESCE(a.in_purchase, 0), COALESCE(a.in_return, 0), COALESCE(a.in_opening, 0), COALESCE(a.in_transfer, 0), COALESCE(a.in_count, 0),
         COALESCE(a.out_sale, 0), COALESCE(a.out_writeoff, 0), COALESCE(a.out_manual, 0), COALESCE(a.out_transfer, 0), COALESCE(a.out_supplier, 0), COALESCE(a.out_count, 0),
         COALESCE(a.upto_to, 0) + (ps.stock - COALESCE(a.total, 0)),
         ps.stock - COALESCE(a.total, 0)
  FROM public.product_sizes ps
  JOIN public.products p ON p.id = ps.product_id AND p.company_id = v_company
  LEFT JOIN agg a ON a.id = ps.id
  WHERE ps.company_id = v_company AND ps.warehouse_id = p_warehouse_id
  ORDER BY p.name, ps.size, ps.color;
END;
$function$;

-- Documents of one variant: the unexplained difference is the first row
-- ('adjust_unexplained', no document), then the documents with the balance
-- running from the documented opening.
CREATE OR REPLACE FUNCTION public.retail_stock_movement_docs(p_warehouse_id uuid, p_product_size_id uuid, p_from date, p_to date)
 RETURNS TABLE(day date, kind text, qty numeric, balance numeric, doc_no integer, counterparty text, note text, ref_id uuid)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company uuid := public.retail_movement_guard(p_warehouse_id);
  v_stock numeric;
  v_total numeric;
  v_opening numeric;
  v_unexplained numeric;
BEGIN
  SELECT ps.stock INTO v_stock
  FROM public.product_sizes ps
  WHERE ps.id = p_product_size_id AND ps.company_id = v_company AND ps.warehouse_id = p_warehouse_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'product_size';
  END IF;

  SELECT COALESCE(sum(l.qty), 0), COALESCE(sum(l.qty) FILTER (WHERE l.day < p_from), 0)
    INTO v_total, v_opening
  FROM public.retail_stock_ledger(v_company, p_warehouse_id) l
  WHERE l.product_size_id = p_product_size_id;
  v_unexplained := v_stock - v_total;

  RETURN QUERY
  WITH docs AS (
    SELECT p_from AS day, 'adjust_unexplained'::text AS kind, v_unexplained AS qty,
           NULL::integer AS doc_no, NULL::text AS counterparty, NULL::text AS note, NULL::uuid AS ref_id, 0 AS ord
    WHERE v_unexplained <> 0
    UNION ALL
    SELECT l.day, l.kind, l.qty, l.doc_no, l.counterparty, l.note, l.ref_id, 1
    FROM public.retail_stock_ledger(v_company, p_warehouse_id) l
    WHERE l.product_size_id = p_product_size_id AND l.day BETWEEN p_from AND p_to
  )
  SELECT r.day, r.kind, r.qty,
         v_opening + sum(r.qty) OVER (ORDER BY r.ord, r.day, r.kind, r.ref_id ROWS UNBOUNDED PRECEDING),
         r.doc_no, r.counterparty, r.note, r.ref_id
  FROM docs r
  ORDER BY r.ord, r.day, r.kind, r.ref_id;
END;
$function$;

-- ─── 4) Brak of a variant without a purchase price ──────────────────────────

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

    -- Names and the valuation price come from the variant itself. A variant
    -- without a purchase price (0 / empty) is valued at its last kirim price,
    -- or 0 when it never had one — the write-off is allowed either way.
    SELECT ps.product_id, p.name, p.category, ps.size,
           COALESCE(ps.selling_price, p.price, 0) AS price,
           COALESCE(NULLIF(ps.purchase_price, 0), (
             SELECT e.purchase_price FROM public.stock_in_entries e
             WHERE e.company_id = v_company_id AND e.product_size_id = ps.id
               AND e.purchase_price > 0
             ORDER BY e.date DESC, e.created_at DESC
             LIMIT 1), 0) AS cost
      INTO v_ps
    FROM public.product_sizes ps
    JOIN public.products p ON p.id = ps.product_id
    WHERE ps.id = v_product_size_id AND ps.company_id = v_company_id;
    IF FOUND THEN
      -- Write-off loss is the cost of the goods; other stock-outs keep the selling price.
      v_sell_price := CASE WHEN p_entry_type = 'brak' THEN v_ps.cost ELSE v_ps.price END;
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
$function$;

-- ─── 5) Security: no anon EXECUTE on public functions ───────────────────────

-- Keep every grant authenticated / service_role have today (direct or through
-- PUBLIC) as an explicit grant, then drop PUBLIC and anon.
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT p.oid::regprocedure AS sig,
           has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth_ok,
           has_function_privilege('service_role', p.oid, 'EXECUTE') AS svc_ok
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.prokind IN ('f', 'p')
      -- extension-owned functions are left alone
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
  LOOP
    IF r.auth_ok THEN EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated', r.sig); END IF;
    IF r.svc_ok THEN EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', r.sig); END IF;
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, anon', r.sig);
  END LOOP;
END $$;

-- Needed before sign-in, or evaluated by RLS policies that also apply to anon
-- (they return NULL / false without a session, so an anonymous table read gets
-- no rows instead of a "permission denied for function" error).
GRANT EXECUTE ON FUNCTION public.login_email(text, text) TO anon;
GRANT EXECUTE ON FUNCTION public.get_company_id() TO anon;
GRANT EXECUTE ON FUNCTION public.get_branch_ids() TO anon;
GRANT EXECUTE ON FUNCTION public.is_super_admin() TO anon;
GRANT EXECUTE ON FUNCTION public.prod_is_owner_admin() TO anon;

-- New functions: not executable by PUBLIC / anon unless granted explicitly.
ALTER DEFAULT PRIVILEGES FOR ROLE postgres REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM anon;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO authenticated, service_role;
