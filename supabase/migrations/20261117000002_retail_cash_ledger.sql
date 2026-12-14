-- Retail "Kassa": one money ledger derived from the existing retail documents
-- (no new table, nothing to post twice). Every row is a real cash/bank move:
--   sale              + paid part of a sale (manual: payment_breakdown cash /
--                       card / transfer; POS: total by payment_method, Nasiya
--                       sales bring no money)
--   customer_payment  + nasiya repayment (nasiya_transactions 'repaid',
--                       posted, not the credit row of a return)
--   supplier_payment  - supplier_payments (company level, no branch column:
--                       always included, also when a branch is selected)
--   expense           - expenses
--   refund            - money returned to a buyer (returns whose refund_method
--                       is not 'credit'; POS returns have none -> cash)
-- method is normalised to 'cash' | 'card' | 'transfer' (Payme / Click / Humo /
-- Uzcard count as card).
--
-- SECURITY INVOKER: the caller's RLS (company + branch isolation) applies to
-- every source table, exactly like the pages that list those documents.

CREATE OR REPLACE FUNCTION public.retail_cash_method(p text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = public, pg_temp
AS $$
  SELECT CASE
    WHEN p IS NULL OR btrim(p) = '' THEN 'cash'
    WHEN lower(p) IN ('cash', 'naqd') THEN 'cash'
    WHEN lower(p) IN ('transfer', 'o''tkazma', 'otkazma', 'bank') THEN 'transfer'
    ELSE 'card'
  END
$$;

CREATE OR REPLACE FUNCTION public.retail_cash_moves(
  p_from date DEFAULT NULL,
  p_to date DEFAULT NULL,
  p_branch_id uuid DEFAULT NULL
)
RETURNS TABLE (
  day date,
  at timestamptz,
  kind text,
  method text,
  amount numeric,
  doc_no integer,
  counterparty text,
  note text,
  ref_id uuid
)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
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
    WHERE t.status IS DISTINCT FROM 'cancelled'
      AND m.amt > 0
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
    SELECT (r.created_at AT TIME ZONE 'Asia/Tashkent')::date, r.created_at, 'refund',
           public.retail_cash_method(r.refund_method),
           -COALESCE((SELECT sum(ri.refund_amount) FROM public.return_items ri WHERE ri.return_id = r.id), 0),
           r.number, c.full_name, r.note, r.id
    FROM public.returns r
    LEFT JOIN public.customers c ON c.id = r.customer_id
    WHERE COALESCE(r.refund_method, 'cash') <> 'credit'
      AND (p_branch_id IS NULL OR r.branch_id = p_branch_id)
  ) AS x(day, at, kind, method, amount, doc_no, counterparty, note, ref_id)
  WHERE x.amount <> 0
    AND (p_from IS NULL OR x.day >= p_from)
    AND (p_to IS NULL OR x.day <= p_to)
  ORDER BY x.day, x.at, x.ref_id
$$;

-- Balance per method of every move before p_before (the opening balance of
-- a period that starts on p_before).
CREATE OR REPLACE FUNCTION public.retail_cash_balance(
  p_before date,
  p_branch_id uuid DEFAULT NULL
)
RETURNS TABLE (method text, balance numeric)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
  SELECT m.method, sum(m.amount)
  FROM public.retail_cash_moves(NULL, p_before - 1, p_branch_id) m
  GROUP BY m.method
$$;

REVOKE EXECUTE ON FUNCTION public.retail_cash_moves(date, date, uuid) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.retail_cash_balance(date, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.retail_cash_method(text) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.retail_cash_moves(date, date, uuid) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.retail_cash_balance(date, uuid) TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';
