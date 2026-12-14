-- Retail warehouse movement report ("Ombor harakati").
-- One ledger of every stock change of a warehouse, read from the documents
-- that already exist (no new table): kirim / opening / customer returns
-- (stock_in_entries), sales / write-offs / manual out (stock_out_entries),
-- transfers in / out (stock_transfer_items), supplier returns
-- (supplier_return_items) and stock count differences (stock_count_items).
-- Opening and closing balances are derived backwards from the live stock,
-- so the closing balance for "today" always equals product_sizes.stock.

CREATE OR REPLACE FUNCTION public.retail_stock_ledger(p_company uuid, p_warehouse uuid)
RETURNS TABLE(product_size_id uuid, day date, kind text, qty numeric, doc_no integer, counterparty text, note text, ref_id uuid)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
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
  -- Stock count differences (counted - expected) of completed counts.
  SELECT i.product_size_id,
         COALESCE(c.count_date, (c.completed_at AT TIME ZONE 'Asia/Tashkent')::date),
         CASE WHEN i.counted_qty > i.expected_qty THEN 'in_count' ELSE 'out_count' END,
         i.counted_qty - i.expected_qty, c.number, NULL::text, c.note, c.id
  FROM public.stock_count_items i
  JOIN public.stock_counts c ON c.id = i.count_id
  WHERE i.company_id = p_company AND c.status = 'completed'
    AND i.expected_qty IS NOT NULL AND i.counted_qty <> i.expected_qty
    AND i.product_size_id IN (SELECT id FROM sizes)
$$;
REVOKE ALL ON FUNCTION public.retail_stock_ledger(uuid, uuid) FROM PUBLIC, anon, authenticated;

-- Caller check shared by the two report RPCs: company, warehouse, branch, permission.
CREATE OR REPLACE FUNCTION public.retail_movement_guard(p_warehouse uuid)
RETURNS uuid
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company uuid := public.get_company_id();
  v_branch uuid;
BEGIN
  IF v_company IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;
  IF NOT (public.has_permission('inventory') OR public.has_permission('reports')) THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  SELECT w.branch_id INTO v_branch FROM public.warehouses w
  WHERE w.id = p_warehouse AND w.company_id = v_company;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Warehouse not found';
  END IF;
  IF v_branch IS NOT NULL THEN
    PERFORM public.assert_branch_access(v_branch);
  END IF;
  RETURN v_company;
END;
$$;
REVOKE ALL ON FUNCTION public.retail_movement_guard(uuid) FROM PUBLIC, anon, authenticated;

-- Per variant: opening, every kind in / out for the period, closing.
CREATE OR REPLACE FUNCTION public.retail_stock_movement(p_warehouse_id uuid, p_from date, p_to date)
RETURNS TABLE(
  product_size_id uuid, product_id uuid, product_name text, category text, unit text,
  size text, color text, purchase_price numeric, stock_now numeric,
  opening numeric,
  in_purchase numeric, in_return numeric, in_opening numeric, in_transfer numeric, in_count numeric,
  out_sale numeric, out_writeoff numeric, out_manual numeric, out_transfer numeric, out_supplier numeric, out_count numeric,
  closing numeric
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company uuid := public.retail_movement_guard(p_warehouse_id);
BEGIN
  IF p_from IS NULL OR p_to IS NULL OR p_from > p_to THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'period';
  END IF;
  RETURN QUERY
  WITH l AS (
    SELECT * FROM public.retail_stock_ledger(v_company, p_warehouse_id)
  ), agg AS (
    SELECT l.product_size_id AS id,
           COALESCE(sum(l.qty) FILTER (WHERE l.day >= p_from), 0) AS since_from,
           COALESCE(sum(l.qty) FILTER (WHERE l.day > p_to), 0) AS after_to,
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
         ps.stock - COALESCE(a.since_from, 0),
         COALESCE(a.in_purchase, 0), COALESCE(a.in_return, 0), COALESCE(a.in_opening, 0), COALESCE(a.in_transfer, 0), COALESCE(a.in_count, 0),
         COALESCE(a.out_sale, 0), COALESCE(a.out_writeoff, 0), COALESCE(a.out_manual, 0), COALESCE(a.out_transfer, 0), COALESCE(a.out_supplier, 0), COALESCE(a.out_count, 0),
         ps.stock - COALESCE(a.after_to, 0)
  FROM public.product_sizes ps
  JOIN public.products p ON p.id = ps.product_id AND p.company_id = v_company
  LEFT JOIN agg a ON a.id = ps.id
  WHERE ps.company_id = v_company AND ps.warehouse_id = p_warehouse_id
  ORDER BY p.name, ps.size, ps.color;
END;
$$;
REVOKE ALL ON FUNCTION public.retail_stock_movement(uuid, date, date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.retail_stock_movement(uuid, date, date) TO authenticated;

-- Documents of one variant in the period (drill-down), oldest first, with
-- the running balance after each document.
CREATE OR REPLACE FUNCTION public.retail_stock_movement_docs(p_warehouse_id uuid, p_product_size_id uuid, p_from date, p_to date)
RETURNS TABLE(day date, kind text, qty numeric, balance numeric, doc_no integer, counterparty text, note text, ref_id uuid)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company uuid := public.retail_movement_guard(p_warehouse_id);
  v_opening numeric;
BEGIN
  SELECT ps.stock - COALESCE((
           SELECT sum(l.qty) FROM public.retail_stock_ledger(v_company, p_warehouse_id) l
           WHERE l.product_size_id = p_product_size_id AND l.day >= p_from), 0)
    INTO v_opening
  FROM public.product_sizes ps
  WHERE ps.id = p_product_size_id AND ps.company_id = v_company AND ps.warehouse_id = p_warehouse_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'product_size';
  END IF;

  RETURN QUERY
  SELECT l.day, l.kind, l.qty,
         v_opening + sum(l.qty) OVER (ORDER BY l.day, l.kind, l.ref_id ROWS UNBOUNDED PRECEDING),
         l.doc_no, l.counterparty, l.note, l.ref_id
  FROM public.retail_stock_ledger(v_company, p_warehouse_id) l
  WHERE l.product_size_id = p_product_size_id AND l.day BETWEEN p_from AND p_to
  ORDER BY l.day, l.kind, l.ref_id;
END;
$$;
REVOKE ALL ON FUNCTION public.retail_stock_movement_docs(uuid, uuid, date, date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.retail_stock_movement_docs(uuid, uuid, date, date) TO authenticated;
