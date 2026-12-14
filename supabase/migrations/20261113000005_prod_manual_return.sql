-- Production: MANUAL customer returns (not linked to a sale).
--
-- WHAT
--   1) prod_sale_returns.sale_id and prod_sale_return_items.sale_item_id
--      become NULLable. NULL = manual return (created by
--      prod_create_manual_return). The composite FKs (sale_id, company_id)
--      / (sale_item_id, company_id) are MATCH SIMPLE, so NULL rows skip them;
--      UNIQUE (return_id, sale_item_id) treats NULLs as distinct (a manual
--      return may list the same item twice).
--   2) VIEW prod_sales_lines_v (CREATE OR REPLACE, same columns / types /
--      options): the return branch LEFT JOINs prod_sales / prod_sale_items,
--      so manual return lines appear with sale_id / sale_number /
--      sale_item_id NULL and item_unit = the item's current unit. Feeds
--      prod_report_sales and prod_report_dashboard unchanged.
--   3) prod_order_on_return_item(): early exit for lines without
--      sale_item_id (a manual return never touches order delivery).
--   4) prod_approval_rpc_perm(): + 'prod_create_manual_return' -> 'prod_sales'
--      so prod_request_approval / prod_decide_approval can run it.
--   5) RPC public.prod_create_manual_return(p_data jsonb) RETURNS jsonb.
--
-- WHAT ALREADY TOLERATES sale_id NULL (checked against the live DB, no change)
--   prod_customer_balances / prod_customer_ageing / prod_customer_balance()
--   / prod_notifications (customer_id + total only), prod_vat_summary
--   (vat_amount only), prod_pnl (subtotal / cost_total / loss_cost only),
--   prod_sale_item_returnable (NULL sale_item_id never matches a sale line),
--   prod_order_recompute / prod_order_on_return_cancel (inner joins through
--   prod_sale_items -> no rows for manual lines), prod_cancel_document
--   ('sale_return' branch already skips the sale lock when sale_id IS NULL;
--   lots are reversed by doc_type / doc_id), prod_create_sale_return
--   (filters by sale_item_id = a real line).
--
-- prod_create_manual_return CONTRACT
--   p_data = {
--     customer_id uuid (required), warehouse_id uuid (required),
--     doc_date 'YYYY-MM-DD' (today -> now(), other day -> 12:00 Tashkent)
--              or an ISO timestamptz; default now(),
--     reason text <= 200, note text <= 500,
--     vat_rate number 0..100 (optional; default 12 when the customer is a
--              VAT payer, else 0 - same default as the sale form),
--     override / override_note (approvals, as every prod document),
--     lines: [ 1..500 x { item_id uuid, qty > 0 (3 dp), price >= 0 (2 dp,
--              without VAT), discount_pct 0..100 (default 0),
--              restock boolean (default true),
--              expiry_date 'YYYY-MM-DD' (optional, restocked lots only) } ]
--   }
--   returns { id, number, total, subtotal, vat_amount, vat_rate, cost_total,
--             loss_cost, customer_id, balance_after }
--   Errors (message / DETAIL), same codes as prod_create_sale_return:
--     forbidden; invalid_input (DETAIL NULL, or 'future_date',
--     'override_note', 'expiry_date'); not_found (customer / warehouse /
--     item); period_closed (DETAIL = locked_until); needs_approval
--     (DETAIL 'backdate'); business-type guard from assert_business_type.
--   Credit: the return's total is a credit in every customer balance
--     (prod_customer_balances.balance = sales - returns - payments; may go
--     negative = advance), exactly as for a sale return.
--   Amounts: amount = round(qty * price * (1 - discount_pct/100), 2),
--     vat = round(amount * vat_rate / 100, 2) per line.
--   Cost (server-derived): unit cost = weighted average cost of the item's
--     lots that still hold stock (company-wide); else the unit cost of the
--     item's latest lot; else prod_items.standard_cost; else 0.
--     restock = true  -> new lot in warehouse_id (source_doc_type
--                        'sale_return', origin_lot_id NULL, received_at =
--                        doc_date, expiry = line expiry_date, else the expiry
--                        of the item's latest lot, else NULL);
--                        cost counts as restocked (COGS reversal).
--     restock = false -> no stock movement; cost goes to loss_cost (shown as
--                        return_loss), same as a non-restocked sale return.
--   Numbering: same sequence as sale returns (prod_sale_return_no lock).
--   Locks: period lock (prod_assert_date) -> customer FOR NO KEY UPDATE ->
--     warehouse FOR SHARE -> restocked items FOR SHARE -> return number
--     advisory lock -> lot numbers (prod_add_lot), as prod_create_sale /
--     prod_create_sale_return.
--
-- LOCKS (migration)
--   ALTER TABLE ... DROP NOT NULL: ACCESS EXCLUSIVE on prod_sale_returns /
--   prod_sale_return_items for milliseconds (catalog only, no scan, no
--   rewrite). CREATE OR REPLACE VIEW / FUNCTION: catalog locks.
--
-- DESTRUCTIVE NOTES
--   None. No DROP of a table, column, view, function or data. DROP NOT NULL
--   only widens what the columns accept; existing rows are untouched.
--
-- CLIENT SAFETY
--   Safe to apply before any client deploy: no existing row changes, every
--   existing RPC keeps its signature and behaviour. Pages that assume
--   prod_sale_returns.sale_id is set (e.g. the return detail page loading
--   prod_sales by d.sale_id) only meet NULL once a manual return exists.
--
-- Runs as one transaction (BEGIN/COMMIT).

BEGIN;

-- ─── 1) Nullable sale links ────────────────────────────────────────────────

ALTER TABLE public.prod_sale_returns ALTER COLUMN sale_id DROP NOT NULL;
ALTER TABLE public.prod_sale_return_items ALTER COLUMN sale_item_id DROP NOT NULL;

COMMENT ON COLUMN public.prod_sale_returns.sale_id IS
  'Returned sale. NULL = manual return (prod_create_manual_return), not linked to a sale.';
COMMENT ON COLUMN public.prod_sale_return_items.sale_item_id IS
  'Returned sale line. NULL = line of a manual return (prod_create_manual_return).';
COMMENT ON TABLE public.prod_sale_returns IS
  'Customer returns, doc_type ''sale_return''. total = credit to the customer. sale_id NULL = manual return. '
  'Read via RLS; write ONLY via prod_create_sale_return / prod_create_manual_return / prod_cancel_document.';
COMMENT ON TABLE public.prod_sale_return_items IS
  'Lines of a customer return (sale_item_id = returned sale line, NULL on manual returns). Read via RLS; '
  'write ONLY via prod_create_sale_return / prod_create_manual_return.';

-- ─── 2) prod_sales_lines_v: manual return lines ────────────────────────────
-- Body = live definition (20261110000015); only the return branch's two inner
-- joins became LEFT JOINs and item_unit falls back to the item's unit.

CREATE OR REPLACE VIEW public.prod_sales_lines_v
WITH (security_invoker = true)
AS
SELECT
  'sale'::text AS row_kind,
  si.company_id,
  s.id AS sale_id,
  s.number AS sale_number,
  NULL::uuid AS return_id,
  NULL::integer AS return_number,
  si.id AS sale_item_id,
  s.doc_date,
  s.customer_id,
  c.name AS customer_name,
  s.warehouse_id,
  si.item_id,
  i.name AS item_name,
  si.unit AS item_unit,
  i.group_id,
  g.name AS group_name,
  si.qty,
  si.price,
  si.discount_pct,
  si.amount,
  si.vat_amount,
  si.total,
  si.cost,
  (si.amount - si.cost) AS margin
FROM public.prod_sale_items si
JOIN public.prod_sales s ON s.id = si.sale_id AND s.company_id = si.company_id
LEFT JOIN public.prod_customers c ON c.id = s.customer_id
LEFT JOIN public.prod_items i ON i.id = si.item_id
LEFT JOIN public.prod_item_groups g ON g.id = i.group_id
WHERE s.status = 'posted'
UNION ALL
SELECT
  'return'::text,
  ri.company_id,
  s.id,
  s.number,
  r.id,
  r.number,
  ri.sale_item_id,
  r.doc_date,
  r.customer_id,
  c.name,
  r.warehouse_id,
  ri.item_id,
  i.name,
  COALESCE(si.unit, i.unit),
  i.group_id,
  g.name,
  -ri.qty,
  ri.price,
  ri.discount_pct,
  -ri.amount,
  -ri.vat_amount,
  -ri.total,
  CASE WHEN ri.restock THEN -ri.cost ELSE 0 END,
  (-ri.amount) - CASE WHEN ri.restock THEN -ri.cost ELSE 0 END
FROM public.prod_sale_return_items ri
JOIN public.prod_sale_returns r ON r.id = ri.return_id AND r.company_id = ri.company_id
LEFT JOIN public.prod_sales s ON s.id = r.sale_id AND s.company_id = r.company_id
LEFT JOIN public.prod_sale_items si ON si.id = ri.sale_item_id AND si.company_id = ri.company_id
LEFT JOIN public.prod_customers c ON c.id = r.customer_id
LEFT JOIN public.prod_items i ON i.id = ri.item_id
LEFT JOIN public.prod_item_groups g ON g.id = i.group_id
WHERE r.status = 'posted';

COMMENT ON VIEW public.prod_sales_lines_v IS
  'Posted sale lines (row_kind sale) and posted return lines (row_kind return, negative qty / amount / '
  'vat / total; cost negative only when restocked; sale_id / sale_item_id NULL on manual returns). '
  'Sums = net revenue / net COGS / net margin.';

-- Grants survive CREATE OR REPLACE VIEW; re-asserted.
REVOKE ALL ON public.prod_sales_lines_v FROM authenticated, anon;
GRANT SELECT ON public.prod_sales_lines_v TO authenticated;

-- ─── 3) Order trigger: skip manual lines ───────────────────────────────────
-- Body = live definition (20261110000021) + the early exit.

CREATE OR REPLACE FUNCTION public.prod_order_on_return_item()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_order uuid;
BEGIN
  IF NEW.sale_item_id IS NULL THEN
    RETURN NULL;  -- manual return line: no sale line, no order
  END IF;
  SELECT oi.order_id INTO v_order
  FROM public.prod_sale_items si
  JOIN public.prod_sales_order_items oi ON oi.id = si.order_item_id AND oi.company_id = si.company_id
  WHERE si.id = NEW.sale_item_id AND si.company_id = NEW.company_id;
  IF v_order IS NOT NULL THEN
    PERFORM public.prod_order_recompute(NEW.company_id, v_order);
  END IF;
  RETURN NULL;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.prod_order_on_return_item() FROM PUBLIC, anon, authenticated;

-- ─── 4) Approvals: RPC -> permission map ───────────────────────────────────
-- Body = live definition + one WHEN.

CREATE OR REPLACE FUNCTION public.prod_approval_rpc_perm(p_rpc text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = public, pg_temp
AS $$
  SELECT CASE p_rpc
    WHEN 'prod_create_receipt' THEN 'prod_receipts'
    WHEN 'prod_create_price_correction' THEN 'prod_receipts'
    WHEN 'prod_create_milk_intake' THEN 'prod_milk'
    WHEN 'prod_record_milk_lab' THEN 'prod_lab'
    WHEN 'prod_amend_milk_lab' THEN 'prod_lab'
    WHEN 'prod_create_production' THEN 'prod_production'
    WHEN 'prod_create_separation' THEN 'prod_production'
    WHEN 'prod_create_processing' THEN 'prod_processing'
    WHEN 'prod_create_transfer' THEN 'prod_stock'
    WHEN 'prod_create_writeoff' THEN 'prod_stock'
    WHEN 'prod_create_opening' THEN 'prod_stock'
    WHEN 'prod_post_stock_count' THEN 'prod_stock'
    WHEN 'prod_create_sale' THEN 'prod_sales'
    WHEN 'prod_create_sale_return' THEN 'prod_sales'
    WHEN 'prod_create_manual_return' THEN 'prod_sales'
    WHEN 'prod_create_customer_payment' THEN 'prod_customer_payments'
    WHEN 'prod_create_supplier_payment' THEN 'prod_suppliers'
    WHEN 'prod_create_cash_order' THEN 'prod_cash'
    WHEN 'prod_create_cash_transfer' THEN 'prod_cash'
    WHEN 'supply_add_move' THEN 'prod_supply'
  END
$$;

-- ─── 5) prod_create_manual_return ──────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.prod_create_manual_return(p_data jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid;
  v_user_name text;
  v_txt text;
  v_day date;
  v_doc_date timestamptz;
  v_biz date;
  v_customer_id uuid;
  v_vat_payer boolean;
  v_wh uuid;
  v_reason text;
  v_note text;
  v_vat_rate numeric;
  v_line jsonb;
  v_item_ids uuid[] := '{}';
  v_qtys numeric[] := '{}';
  v_prices numeric[] := '{}';
  v_discs numeric[] := '{}';
  v_restocks boolean[] := '{}';
  v_expiries date[] := '{}';
  v_amounts numeric[] := '{}';
  v_vats numeric[] := '{}';
  v_ucosts numeric[] := '{}';
  v_costs numeric[] := '{}';
  v_restock_items uuid[] := '{}';
  v_any_restock boolean := false;
  v_item_id uuid;
  v_qty numeric;
  v_price numeric;
  v_disc numeric;
  v_restock boolean;
  v_expiry date;
  v_amount numeric;
  v_vat numeric;
  v_ucost numeric;
  v_latest record;
  v_subtotal numeric := 0;
  v_vat_total numeric := 0;
  v_cost_total numeric := 0;
  v_loss numeric := 0;
  v_new_lot uuid;
  v_lots jsonb;
  v_id uuid;
  v_number integer;
  i integer;
BEGIN
  PERFORM public.assert_business_type('production');
  IF NOT public.has_permission('prod_sales') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  IF p_data IS NULL OR jsonb_typeof(p_data) <> 'object' THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  -- ── Header ───────────────────────────────────────────────────────────
  v_txt := public.prod_jtext(p_data, 'doc_date', 64);
  IF v_txt IS NULL THEN
    v_doc_date := now();
  ELSIF v_txt ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN
    BEGIN
      v_day := v_txt::date;
    EXCEPTION WHEN OTHERS THEN
      RAISE EXCEPTION 'invalid_input';
    END;
    v_doc_date := CASE WHEN v_day = public.prod_biz_date(now()) THEN now()
                       ELSE public.prod_day_start(v_day) + interval '12 hours' END;
  ELSE
    v_doc_date := public.prod_jts(p_data, 'doc_date');
  END IF;
  v_biz := public.prod_biz_date(v_doc_date);

  v_customer_id := public.prod_juuid(p_data, 'customer_id');
  v_wh := public.prod_juuid(p_data, 'warehouse_id');
  v_reason := public.prod_jtext(p_data, 'reason', 200);
  v_note := public.prod_jtext(p_data, 'note', 500);
  v_vat_rate := public.prod_jnum(p_data, 'vat_rate', 2);
  v_id := gen_random_uuid();

  IF v_customer_id IS NULL OR v_wh IS NULL
     OR (v_vat_rate IS NOT NULL AND v_vat_rate NOT BETWEEN 0 AND 100) THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;
  IF jsonb_typeof(p_data->'lines') IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;
  IF jsonb_array_length(p_data->'lines') NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  -- ── Lines: parse ─────────────────────────────────────────────────────
  FOR v_line IN SELECT * FROM jsonb_array_elements(p_data->'lines')
  LOOP
    IF jsonb_typeof(v_line) IS DISTINCT FROM 'object' THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;
    v_item_id := public.prod_juuid(v_line, 'item_id');
    v_qty := public.prod_jnum(v_line, 'qty', 3);
    v_price := public.prod_jnum(v_line, 'price', 2);
    v_disc := COALESCE(public.prod_jnum(v_line, 'discount_pct', 2), 0);
    v_restock := COALESCE(public.prod_jbool(v_line, 'restock'), true);
    IF v_item_id IS NULL OR v_qty IS NULL OR v_qty <= 0
       OR v_price IS NULL OR v_price < 0
       OR v_disc NOT BETWEEN 0 AND 100 THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;
    v_txt := public.prod_jtext(v_line, 'expiry_date', 10);
    v_expiry := NULL;
    IF v_txt IS NOT NULL THEN
      IF v_txt !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN
        RAISE EXCEPTION 'invalid_input' USING DETAIL = 'expiry_date';
      END IF;
      BEGIN
        v_expiry := v_txt::date;
      EXCEPTION WHEN OTHERS THEN
        RAISE EXCEPTION 'invalid_input' USING DETAIL = 'expiry_date';
      END;
    END IF;

    v_amount := round(v_qty * v_price * (1 - v_disc / 100), 2);
    v_item_ids := v_item_ids || v_item_id;
    v_qtys := v_qtys || v_qty;
    v_prices := v_prices || v_price;
    v_discs := v_discs || v_disc;
    v_restocks := v_restocks || v_restock;
    v_expiries := array_append(v_expiries, v_expiry);
    v_amounts := v_amounts || v_amount;
    v_any_restock := v_any_restock OR v_restock;
    IF v_restock THEN
      v_restock_items := v_restock_items || v_item_id;
    END IF;
  END LOOP;

  -- Closed period / future date / backdate approval (rule 'backdate').
  PERFORM public.prod_assert_date(v_company_id, v_biz, 'create', p_data, 'prod_sale_returns', v_id);

  -- ── Customer (row lock first, as prod_create_sale) ───────────────────
  SELECT c.vat_payer INTO v_vat_payer
  FROM public.prod_customers c
  WHERE c.id = v_customer_id AND c.company_id = v_company_id
  FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not_found';
  END IF;
  v_vat_rate := COALESCE(v_vat_rate, CASE WHEN v_vat_payer THEN 12 ELSE 0 END);

  -- ── Warehouse (active only when something goes back to stock) ────────
  IF v_any_restock THEN
    PERFORM public.prod_require_warehouse(v_company_id, v_wh);
  ELSIF NOT EXISTS (SELECT 1 FROM public.prod_warehouses WHERE id = v_wh AND company_id = v_company_id) THEN
    RAISE EXCEPTION 'not_found';
  END IF;

  -- ── Items exist in this company ──────────────────────────────────────
  IF (SELECT count(*) FROM public.prod_items
      WHERE company_id = v_company_id AND id IN (SELECT DISTINCT unnest(v_item_ids)))
     <> (SELECT count(DISTINCT x) FROM unnest(v_item_ids) AS t(x)) THEN
    RAISE EXCEPTION 'not_found';
  END IF;

  -- Restocked items: share lock (no unit change while the lots are written).
  PERFORM public.prod_lock_items_share(v_company_id, v_restock_items);

  -- ── Plan: VAT, cost (server-derived) ─────────────────────────────────
  FOR i IN 1 .. cardinality(v_item_ids)
  LOOP
    v_vat := round(v_amounts[i] * v_vat_rate / 100, 2);

    -- weighted average cost of the item's lots that still hold stock
    SELECT round(sum(r.q * l.unit_cost) / sum(r.q), 2) INTO v_ucost
    FROM public.prod_lots l
    CROSS JOIN LATERAL (
      SELECT l.opening_qty + COALESCE((
        SELECT sum(m.qty) FROM public.prod_stock_movements m
        WHERE m.lot_id = l.id AND m.company_id = l.company_id
      ), 0) AS q
    ) r
    WHERE l.company_id = v_company_id AND l.item_id = v_item_ids[i] AND r.q > 0;

    SELECT l.unit_cost, l.expiry_date INTO v_latest
    FROM public.prod_lots l
    WHERE l.company_id = v_company_id AND l.item_id = v_item_ids[i]
    ORDER BY l.received_at DESC, l.created_at DESC, l.id DESC
    LIMIT 1;

    IF v_ucost IS NULL THEN
      v_ucost := v_latest.unit_cost;
    END IF;
    IF v_ucost IS NULL THEN
      SELECT it.standard_cost INTO v_ucost
      FROM public.prod_items it WHERE it.id = v_item_ids[i] AND it.company_id = v_company_id;
    END IF;
    v_ucost := GREATEST(COALESCE(v_ucost, 0), 0);
    IF v_expiries[i] IS NULL THEN
      v_expiries[i] := v_latest.expiry_date;
    END IF;

    v_vats := v_vats || v_vat;
    v_ucosts := v_ucosts || v_ucost;
    v_costs := v_costs || round(v_qtys[i] * v_ucost, 2);

    v_subtotal := v_subtotal + v_amounts[i];
    v_vat_total := v_vat_total + v_vat;
    v_cost_total := v_cost_total + v_costs[i];
    IF NOT v_restocks[i] THEN
      v_loss := v_loss + v_costs[i];
    END IF;
    IF v_amounts[i] + v_vat >= 1e12 OR v_subtotal + v_vat_total >= 1e12 OR v_cost_total >= 1e12 THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;
  END LOOP;

  -- ── Number (shared with sale returns) ────────────────────────────────
  PERFORM pg_advisory_xact_lock(hashtextextended('prod_sale_return_no:' || v_company_id::text, 0));
  SELECT COALESCE(max(number), 0) + 1 INTO v_number
  FROM public.prod_sale_returns WHERE company_id = v_company_id;

  SELECT full_name INTO v_user_name FROM public.users WHERE id = auth.uid();

  INSERT INTO public.prod_sale_returns (
    id, company_id, number, doc_date, sale_id, customer_id, warehouse_id, reason, note,
    subtotal, vat_amount, total, cost_total, loss_cost, status, created_by, created_by_name
  ) VALUES (
    v_id, v_company_id, v_number, v_doc_date, NULL, v_customer_id, v_wh, v_reason, v_note,
    v_subtotal, v_vat_total, v_subtotal + v_vat_total, v_cost_total, v_loss, 'posted', auth.uid(), v_user_name
  );

  -- ── Lines + restock lots ('prod_lot_no' is the last lock) ────────────
  FOR i IN 1 .. cardinality(v_item_ids)
  LOOP
    v_lots := '[]'::jsonb;
    IF v_restocks[i] THEN
      v_new_lot := public.prod_add_lot(
        v_company_id, v_wh, v_item_ids[i], v_qtys[i], v_ucosts[i],
        NULL, NULL, NULL, 'sale_return', v_id, NULL,
        v_expiries[i], v_doc_date, NULL
      );
      v_lots := jsonb_build_array(jsonb_build_object(
        'origin_lot_id', NULL, 'lot_id', v_new_lot, 'qty', v_qtys[i], 'unit_cost', v_ucosts[i]
      ));
    END IF;

    INSERT INTO public.prod_sale_return_items (
      company_id, return_id, sale_item_id, item_id, sort_order, qty, restock, price, discount_pct,
      amount, vat_amount, total, cost, lots
    ) VALUES (
      v_company_id, v_id, NULL, v_item_ids[i], i - 1, v_qtys[i], v_restocks[i], v_prices[i], v_discs[i],
      v_amounts[i], v_vats[i], v_amounts[i] + v_vats[i], v_costs[i], v_lots
    );
  END LOOP;

  RETURN jsonb_build_object(
    'id', v_id, 'number', v_number,
    'subtotal', v_subtotal, 'vat_amount', v_vat_total, 'total', v_subtotal + v_vat_total,
    'vat_rate', v_vat_rate, 'cost_total', v_cost_total, 'loss_cost', v_loss,
    'customer_id', v_customer_id,
    'balance_after', public.prod_customer_balance(v_company_id, v_customer_id)
  );
END;
$$;

COMMENT ON FUNCTION public.prod_create_manual_return(jsonb) IS
  'Production customer return without a sale (sale_id NULL): credits the customer (total), restocked lines '
  'become new lots at the item''s average / latest cost, non-restocked lines are a loss. Approvals / closed '
  'period / future date as prod_create_sale_return; cancel via prod_cancel_document(''sale_return'', id).';

REVOKE ALL ON FUNCTION public.prod_create_manual_return(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.prod_create_manual_return(jsonb) TO authenticated;

COMMIT;
