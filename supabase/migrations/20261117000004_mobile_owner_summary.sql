-- Read-only aggregates for the owner mobile app (Expo, dolphy-mobile), so the
-- phone gets one small row instead of paging thousands of documents.
-- Both are SECURITY INVOKER: the caller's RLS (company + branch) applies, the
-- same as every retail page.
--
--   retail_customer_balances(p_branch_id)  nasiya balance per customer
--     (posted 'given' - 'repaid'), only customers with a non-zero balance.
--   retail_owner_summary(p_today, p_branch_id) -> jsonb
--     sales_today / sales_today_count / sales_month (completed transactions),
--     cash (retail_cash_moves total), cash_by_method,
--     stock_value (stock * purchase_price), customers_debt (positive balances),
--     suppliers_debt (opening + purchases - returned - paid + adjusted, positive
--     part; only when the caller may see suppliers, else null).

CREATE OR REPLACE FUNCTION public.retail_customer_balances(p_branch_id uuid DEFAULT NULL)
RETURNS TABLE (customer_id uuid, full_name text, phone text, balance numeric, last_move timestamptz)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
  SELECT c.id, c.full_name, c.phone,
         SUM(CASE WHEN n.type = 'given' THEN n.amount ELSE -n.amount END),
         MAX(n.created_at)
  FROM public.nasiya_transactions n
  JOIN public.customers c ON c.id = n.customer_id
  WHERE n.status = 'posted' AND n.type IN ('given', 'repaid')
    AND (p_branch_id IS NULL OR n.branch_id = p_branch_id)
  GROUP BY c.id, c.full_name, c.phone
  HAVING SUM(CASE WHEN n.type = 'given' THEN n.amount ELSE -n.amount END) <> 0
  ORDER BY 4 DESC
$$;

CREATE OR REPLACE FUNCTION public.retail_owner_summary(p_today date, p_branch_id uuid DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_month_start date := date_trunc('month', p_today)::date;
  v_out jsonb;
  v_suppliers numeric := NULL;
BEGIN
  SELECT jsonb_build_object(
    'sales_today', COALESCE(SUM(t.total_amount) FILTER (WHERE t.date = p_today), 0),
    'sales_today_count', COUNT(*) FILTER (WHERE t.date = p_today),
    'sales_month', COALESCE(SUM(t.total_amount), 0),
    'sales_month_count', COUNT(*)
  ) INTO v_out
  FROM public.transactions t
  WHERE t.status IS DISTINCT FROM 'cancelled'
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
$$;

REVOKE EXECUTE ON FUNCTION public.retail_customer_balances(uuid) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.retail_owner_summary(date, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.retail_customer_balances(uuid) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.retail_owner_summary(date, uuid) TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';
