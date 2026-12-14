-- Retail performance: server-side aggregates + two missing indexes.
--
-- Purely additive: two new read-only functions and two new indexes. No
-- table, column, policy, grant-on-table or existing function is changed.
-- Nothing is dropped.
--
--   1) retail_supplier_balances()       - replaces the client-side
--      aggregation in lib/suppliers.ts fetchSuppliersWithBalance (which
--      downloads every purchase entry, payment and supplier return).
--   2) retail_low_stock_count(p_branch_id) - replaces the dashboard's
--      download of every products + product_sizes row just to count.
--   3) Indexes for (company_id, created_at) on transactions and returns.
--
-- Security model (both functions): SECURITY INVOKER, search_path pinned.
--   Precedent: pos_catalog(p_branch_id) (20261109000005) - read RPCs in
--   this codebase are INVOKER so the caller's RLS still applies. Every
--   table read here is SELECT-granted to authenticated and RLS-scoped:
--     suppliers / supplier_payments / supplier_returns /
--     supplier_return_items / stock_in_entries / products
--       -> company_id = get_company_id()
--     product_sizes
--       -> company_id = get_company_id() AND branch_id = ANY(get_branch_ids())
--   An INVOKER function can therefore never return more than the caller's
--   own direct SELECTs (the fallback path), and returns exactly the same
--   numbers. On top of RLS, every query is ALSO explicitly scoped by
--   company_id (and branch for product_sizes), with a NULL-company guard,
--   so the result stays correct even if a policy is later loosened.
--   SECURITY DEFINER would buy nothing (no privileged rows are needed) and
--   would make the function responsible for re-implementing RLS.
--
-- Permission keys:
--   retail_supplier_balances: has_permission('yetkazuvchilar') - the key
--     that gates both caller pages (/yetkazuvchilar, /yetkazuvchi-tolovlar
--     in lib/supabase/middleware.ts ROUTE_PERMISSIONS) and every supplier
--     write RPC. Raises 'forbidden' like delete_supplier (supplierErrorKey
--     maps it to common.forbidden).
--   retail_low_stock_count: no has_permission gate. /dashboard is
--     deliberately role-based-only (middleware comment: "every
--     authenticated company user can reach them"); gating on 'dashboard'
--     would make the RPC stricter than the page. Branch access is enforced
--     via assert_branch_access / get_branch_ids instead.

-- ─── 1) retail_supplier_balances ──────────────────────────────────────────
-- One row per supplier of the caller's company (active and inactive, as
-- fetchSuppliers returns both), zeros (not NULL) when there is no activity.
-- last_purchase is NULL when there are no purchases (client: null).
--
-- purchases mirrors entryAmount() AS CALLED by fetchSuppliersWithBalance:
--   total = total_amount ?? 0; total > 0 ? total : quantity * (purchase_price ?? unit_price ?? 0)
-- The client query does NOT select unit_price, so e.unit_price is undefined
-- and the effective fallback is purchase_price ?? 0. unit_price is therefore
-- intentionally NOT used here - using it would change balances for rows with
-- purchase_price NULL and unit_price > 0.
-- Only entry_type = 'purchase' rows with a supplier_id (opening/return rows
-- excluded), no branch filter - same as the client.
-- returned = SUM(quantity * price) over supplier_return_items of the
-- supplier's returns. paid = SUM(supplier_payments.amount).

CREATE OR REPLACE FUNCTION public.retail_supplier_balances()
RETURNS TABLE (
  supplier_id    uuid,
  purchases      numeric,
  purchase_count integer,
  last_purchase  date,
  paid           numeric,
  returned       numeric
)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_company_id uuid;
BEGIN
  IF NOT public.has_permission('yetkazuvchilar') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RETURN;  -- no company: empty set (client fallback also sees no rows)
  END IF;

  RETURN QUERY
  SELECT
    s.id,
    COALESCE(pu.sum_amount, 0)::numeric,
    COALESCE(pu.cnt, 0)::integer,
    pu.last_date,
    COALESCE(pa.sum_amount, 0)::numeric,
    COALESCE(re.sum_amount, 0)::numeric
  FROM public.suppliers s
  LEFT JOIN (
    SELECT e.supplier_id AS sid,
           SUM(CASE WHEN COALESCE(e.total_amount, 0) > 0
                    THEN e.total_amount
                    ELSE e.quantity * COALESCE(e.purchase_price, 0)
               END) AS sum_amount,
           COUNT(*) AS cnt,
           MAX(e.date) AS last_date
    FROM public.stock_in_entries e
    WHERE e.company_id = v_company_id
      AND e.entry_type = 'purchase'
      AND e.supplier_id IS NOT NULL
    GROUP BY e.supplier_id
  ) pu ON pu.sid = s.id
  LEFT JOIN (
    SELECT p.supplier_id AS sid, SUM(p.amount) AS sum_amount
    FROM public.supplier_payments p
    WHERE p.company_id = v_company_id
    GROUP BY p.supplier_id
  ) pa ON pa.sid = s.id
  LEFT JOIN (
    SELECT r.supplier_id AS sid, SUM(ri.quantity * ri.price) AS sum_amount
    FROM public.supplier_returns r
    JOIN public.supplier_return_items ri
      ON ri.return_id = r.id
     AND ri.company_id = v_company_id
    WHERE r.company_id = v_company_id
    GROUP BY r.supplier_id
  ) re ON re.sid = s.id
  WHERE s.company_id = v_company_id;
END;
$$;

COMMENT ON FUNCTION public.retail_supplier_balances() IS
  'Per-supplier purchases / purchase_count / last_purchase / paid / returned for the caller''s company. '
  'Server-side twin of lib/suppliers.ts fetchSuppliersWithBalance (balance = opening_balance + purchases - returned - paid, computed client-side). '
  'SECURITY INVOKER (RLS applies) + explicit company scoping; requires has_permission(''yetkazuvchilar'').';

REVOKE ALL ON FUNCTION public.retail_supplier_balances() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.retail_supplier_balances() TO authenticated;

-- ─── 2) retail_low_stock_count ────────────────────────────────────────────
-- Mirrors app/(dashboard)/dashboard/page.tsx: product_sizes rows with
-- stock > 0 AND stock <= (products.min_stock ?? 5). LEFT JOIN so a missing
-- product row falls back to 5 (minStockMap.get(...) ?? 5).
--
-- Branch scope:
--   p_branch_id given  -> assert_branch_access (raises 'branch_forbidden'
--                         if not in get_branch_ids()), then filter to it.
--                         The client only passes its activeBranchId, which
--                         for scoped staff is always their own branch.
--   p_branch_id NULL   -> branch_id = ANY(get_branch_ids()): owner/admin see
--                         every branch of the company, scoped staff only
--                         their own - identical to the product_sizes RLS the
--                         unfiltered client query is subject to today.

CREATE OR REPLACE FUNCTION public.retail_low_stock_count(p_branch_id uuid DEFAULT NULL)
RETURNS integer
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid;
  v_branch_ids uuid[];
  v_count integer;
BEGIN
  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RETURN 0;  -- no company: client fallback also counts no rows
  END IF;

  IF p_branch_id IS NOT NULL THEN
    PERFORM public.assert_branch_access(p_branch_id);
  END IF;

  v_branch_ids := public.get_branch_ids();

  SELECT COUNT(*)::integer
  INTO v_count
  FROM public.product_sizes ps
  LEFT JOIN public.products p
    ON p.id = ps.product_id
   AND p.company_id = v_company_id
  WHERE ps.company_id = v_company_id
    AND ps.branch_id = ANY (v_branch_ids)
    AND (p_branch_id IS NULL OR ps.branch_id = p_branch_id)
    AND ps.stock > 0
    AND ps.stock <= COALESCE(p.min_stock, 5);

  RETURN COALESCE(v_count, 0);
END;
$$;

COMMENT ON FUNCTION public.retail_low_stock_count(uuid) IS
  'Dashboard low-stock count: product_sizes with 0 < stock <= COALESCE(products.min_stock, 5). '
  'p_branch_id NULL = every branch the caller may read. SECURITY INVOKER (RLS applies) + explicit company/branch scoping.';

REVOKE ALL ON FUNCTION public.retail_low_stock_count(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.retail_low_stock_count(uuid) TO authenticated;

-- ─── 3) Indexes ───────────────────────────────────────────────────────────
-- Audited against every CREATE INDEX in supabase/migrations. Only two real
-- gaps were found; see the report for the skipped candidates (already
-- covered by an existing index with the same leading columns).
-- Plain CREATE INDEX (migrations run in a transaction); IF NOT EXISTS so a
-- re-run is a no-op.

-- transactions: dashboard "recent sales" (transactions_net, status =
-- 'completed', ORDER BY created_at DESC LIMIT 10) and ArxivView (ORDER BY
-- created_at). Existing indexes lead on (company_id, date) and
-- (company_id, branch_id, date); none on created_at, so today this is a
-- sort of the whole company's transactions per page load. status is not
-- included: almost every row is 'completed', it adds no selectivity.
CREATE INDEX IF NOT EXISTS transactions_company_created_idx
  ON public.transactions (company_id, created_at);

-- returns: reports/moliya filters .gte/.lt('created_at') company-wide.
-- The only created_at index is (company_id, branch_id, created_at), which
-- cannot range-scan created_at when branch_id is an = ANY(all branches)
-- RLS predicate (owner/admin) rather than a single equality.
CREATE INDEX IF NOT EXISTS returns_company_created_idx
  ON public.returns (company_id, created_at);

-- ─── Verification (run manually after applying) ────────────────────────────
-- Compare with the client path for a few users (owner, branch-scoped staff):
--   SELECT * FROM public.retail_supplier_balances() ORDER BY supplier_id;
--   SELECT public.retail_low_stock_count();
--   SELECT public.retail_low_stock_count('<branch uuid>');
-- SELECT indexname FROM pg_indexes WHERE schemaname = 'public'
--   AND indexname IN ('transactions_company_created_idx', 'returns_company_created_idx');
