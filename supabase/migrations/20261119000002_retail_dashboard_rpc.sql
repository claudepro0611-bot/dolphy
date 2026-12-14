-- Retail dashboard aggregates computed in the database.
--
-- The dashboard used to download every completed sale of the selected period
-- (and of the comparison period) with all its line items, then sum them in
-- the browser. For a busy firm and the "year" period that is tens of
-- thousands of rows per page view. This function returns only the sums the
-- page shows, with exactly the same rules as the old client code
-- (hooks/useDashboardFilter.ts + app/(dashboard)/dashboard/page.tsx):
--   * sales = transactions_net, status 'completed', date in range;
--   * optional branch, payment-method and category filters (category: the
--     sale has at least one item whose product has that category);
--   * revenue = net_amount (net of returns), receipts = number of sales;
--   * gross / COGS / profit = SUM(item price * qty) / SUM(purchase_price *
--     qty) over transaction_items (not net of returns, as before);
--   * buckets: per sale date and 2-hour slot (Asia/Tashkent) so the page can
--     build its hourly / daily / monthly comparison chart;
--   * per-branch and per-product sums for the current period.
-- SECURITY INVOKER: RLS on transactions / items / products scopes the rows
-- to the caller's company exactly like the direct table reads it replaces.

CREATE OR REPLACE FUNCTION public.retail_dashboard(
  p_start date,
  p_end date,
  p_prev_start date,
  p_prev_end date,
  p_branch_id uuid DEFAULT NULL,
  p_payment text DEFAULT NULL,
  p_category text DEFAULT NULL
) RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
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
           i.quantity, i.price, COALESCE(i.purchase_price, 0) AS purchase_price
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
$$;

REVOKE ALL ON FUNCTION public.retail_dashboard(date, date, date, date, uuid, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.retail_dashboard(date, date, date, date, uuid, text, text) TO authenticated;
