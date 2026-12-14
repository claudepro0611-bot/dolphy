-- Production wave 9: customer orders (zakaz), fulfilment by sales, order
-- demand for production planning, cash-flow report. NO distribution (owner
-- decision): no routes, drivers, delivery sheets or route columns.
--
-- Why: a customer's order lived on paper / in a messenger until the day the
-- goods were shipped, so nobody knew what was promised for which day, what
-- is still owed after a partial delivery, or how much the plant must
-- produce tomorrow. Money had balances (16) but no "where did it come from,
-- where did it go" report by period.
--
-- This file adds / changes:
--   1) prod_sales_orders (+ items)  draft -> confirmed -> partial /
--                                   fulfilled (derived), cancelled
--   2) links prod_sales.order_id, prod_sale_items.order_item_id (nullable)
--   3) view prod_order_lines_v (delivered / remaining / over per line)
--   4) fulfilment: prod_create_sale takes order_id / order_item_id;
--      delivered_qty + status recomputed after sale, sale cancel, return,
--      return cancel (triggers on the cancel / return paths)
--   5) prod_order_demand(from, to)     remaining demand vs free stock
--   6) prod_cash_flow(from, to, group) cash flow by period and source
--
-- Objects:
--   NEW tables:  prod_sales_orders, prod_sales_order_items
--   NEW columns: prod_sales.order_id, prod_sale_items.order_item_id (NULL
--                for every existing row; composite FKs, partial indexes)
--   NEW view:    prod_order_lines_v (security_invoker)
--   NEW internal helpers (EXECUTE revoked from every client role):
--                prod_order_recompute(company, order),
--                prod_order_price(company, item, sale list, customer list,
--                default list), prod_cash_flow_part(company, start, end),
--                trigger fns prod_order_on_sale_cancel,
--                prod_order_on_return_item, prod_order_on_return_cancel
--   NEW triggers: prod_order_on_sale_cancel (AFTER UPDATE OF status ON
--                prod_sales, posted -> cancelled, order_id NOT NULL),
--                prod_order_on_return_item (AFTER INSERT ON
--                prod_sale_return_items), prod_order_on_return_cancel
--                (AFTER UPDATE OF status ON prod_sale_returns, posted ->
--                cancelled)
--   NEW RPCs:    prod_save_order(uuid, jsonb) -> jsonb,
--                prod_set_order_status(uuid, text) -> jsonb,
--                prod_order_demand(date, date) -> jsonb,
--                prod_cash_flow(date, date, text DEFAULT 'month') -> jsonb
--   REPLACED (same signature; new OPTIONAL inputs order_id / order_item_id,
--   new return keys order_id / order_status / order_over only when an
--   order is linked):
--                prod_create_sale (latest = 17; 18 / 19 / 20 did not
--                replace it)
--   NOT changed: prod_cancel_document (latest = 17) and
--     prod_create_sale_return (latest = 17): the order recompute runs from
--     the triggers above, so their bodies stay as they are. has_permission
--     (no new key: 'prod_sales', 'prod_production', 'prod_cash'), every
--     17 / 18 / 19 / 20 rule, doc_type CHECKs (orders move no stock).
--
-- ── Orders ────────────────────────────────────────────────────────────────
--   number per company under 'prod_order_no:<co>' (create only). order_date
--   (default today) goes through prod_assert_date 'create' (period lock /
--   future / backdate rule) on create and when it changes; delivery_date
--   required, order_date .. order_date + 366 (CHECK + DETAIL
--   'delivery_date'). Line prices: explicit = 'manual'; else the
--   prod_create_sale chain (order price_list_id -> customer list -> default
--   list -> item.sale_price, inactive lists skipped, none -> DETAIL
--   'no_price'); amount / vat as in sales; header totals = estimate.
--   prod_save_order edits only draft / confirmed orders with no POSTED
--   linked sale (DETAIL 'order_locked'); lines replace by id; a line that a
--   sale line references (even a cancelled sale) is never deleted / re-
--   itemed (DETAIL 'order_line_used'; the FK would refuse it anyway).
--   prod_set_order_status: confirmed (from draft), draft (from confirmed,
--   no posted sale), cancelled (from draft / confirmed, no posted sale ->
--   else DETAIL 'has_sales') through prod_ctl_cancel (period lock on
--   order_date, self-cancel rule when approvals are on, audit row
--   entity 'prod_sales_orders', doc_type 'sales_order'). DECISION: any
--   prod_sales user may change an order's status (no owner / admin role
--   check like prod_cancel_document): an order moves neither stock nor
--   money, and the dispatcher must be able to cancel a phoned-in change.
--
-- ── Fulfilment ────────────────────────────────────────────────────────────
--   prod_create_sale with order_id: same customer (DETAIL 'order_customer'),
--   order status confirmed / partial / fulfilled (DETAIL 'order_status';
--   draft / cancelled refused), each order_item_id a line of that order
--   with the same item (DETAIL 'order_item'); order_item_id without
--   order_id -> DETAIL 'order_id'. Sale prices are NOT taken from the order
--   (the client sends the order price explicitly when it pre-fills).
--   delivered_qty = sum(qty of POSTED sale lines linked to the order line)
--   - sum(qty of POSTED returns of those sale lines), >= 0. Status of a
--   confirmed / partial / fulfilled order: all lines delivered >= qty ->
--   fulfilled; any delivered > 0 -> partial; else confirmed. Over-delivery
--   is allowed; prod_create_sale returns order_over (warning).
--
-- ── Lock order (extends 15 / 17 / 19) ─────────────────────────────────────
--   The ORDER ROW is always the LAST lock taken, and nothing waits for
--   another lock while holding it:
--   prod_create_sale: customer FOR NO KEY UPDATE -> warehouse FOR SHARE ->
--     stock keys -> 'prod_sale_no' -> order row FOR UPDATE (then the sale /
--     lines are inserted and the order recomputed).
--   prod_cancel_document('sale'): sale row -> stock keys -> order row
--     (trigger). ('sale_return'): sale row -> return row -> stock keys ->
--     order rows ascending (trigger).
--   prod_create_sale_return: sale row -> warehouse -> items FOR SHARE ->
--     'prod_sale_return_no' -> 'prod_lot_no' -> order row (trigger per
--     line).
--   prod_save_order (update) / prod_set_order_status: order row FOR UPDATE
--     only (FK KEY SHARE on customer / item / warehouse / price list rows
--     is compatible with the sale's customer FOR NO KEY UPDATE).
--   prod_save_order (create): 'prod_order_no' only.
--   Reads (prod_order_demand, prod_cash_flow) take no locks.
--
-- ── Planning ──────────────────────────────────────────────────────────────
--   prod_order_demand: remaining of confirmed / partial orders by delivery
--   date in [from, to] + overdue (delivery before from, still owed) vs free
--   stock (hold_status 'free', not expired today, all warehouses);
--   shortage = max(0, overdue + demand - free). prod_save_plan unchanged.
--
-- ── Cash flow ─────────────────────────────────────────────────────────────
--   prod_cash_flow over prod_cash_movements (16): every account of the
--   company; direction = ORIGINAL direction ((amount > 0) <> is_reversal),
--   so a cancelled document nets out (its reversal keeps the original
--   move_date, 16). Buckets: in = customer_payment, supply_return,
--   cash_order 'in' (by category, always NULL for in-orders), other; out =
--   supplier_payment, supply_issue, cash_order 'out' by expense category,
--   other. cash_transfer is excluded from in / out (transfers_net shown,
--   0 by construction). opening = sum(opening_balance) + movements before
--   the period (account opening balances count from the beginning of
--   time, not from opening_date - same as prod_cash_balances).
--
-- ── Access model ──────────────────────────────────────────────────────────
--   Both new tables: RLS on, ONE company SELECT policy, REVOKE ALL from
--   authenticated + anon right after CREATE, GRANT SELECT to authenticated;
--   writes RPC-only. Permission checks: orders / sale link 'prod_sales';
--   demand 'prod_sales' OR 'prod_production'; cash flow 'prod_cash'.
--
-- ── Destructive / blocking statements ─────────────────────────────────────
--   No DROP, no ALTER of existing columns / constraints, no DML on existing
--   rows. ALTER TABLE prod_sales / prod_sale_items ADD COLUMN (NULL, no
--   default: metadata only) + ADD CONSTRAINT FOREIGN KEY (validates the
--   existing rows - all NULL, trivially valid - under a SHARE ROW
--   EXCLUSIVE lock) + CREATE INDEX (partial, empty) + CREATE TRIGGER on
--   prod_sales / prod_sale_returns / prod_sale_return_items: sales and
--   returns wait for the migration (milliseconds at the current volume).
--
-- ── Behaviour change for existing clients ─────────────────────────────────
--   None: prod_create_sale without order_id behaves exactly as before
--   (same keys, same return); the triggers do nothing for sales without
--   order_id.
--
-- Client deploy: the migration is SAFE alone. The new features need client
-- work: "Frontend contract" in the spec (orders list / editor, sale from
-- order, demand table for the plan, cash-flow report).
--
-- Runs as one transaction (BEGIN/COMMIT) so a failure leaves nothing applied.

BEGIN;

-- ─── 1) New tables ────────────────────────────────────────────────────────
-- Access model (same as 03..19): company_id NOT NULL -> companies ON DELETE
-- CASCADE; RLS on with ONE company-scoped SELECT policy; REVOKE ALL from
-- authenticated + anon right after CREATE (default-grant leak), GRANT
-- SELECT to authenticated. Writes ONLY via the SECURITY DEFINER RPCs below.

-- Customer orders (zakaz). No stock / money movement; never deleted (no
-- delete RPC), only cancelled.
CREATE TABLE public.prod_sales_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  number integer NOT NULL,
  order_date date NOT NULL,
  delivery_date date NOT NULL,
  customer_id uuid NOT NULL,
  customer_name text NOT NULL,
  warehouse_id uuid NULL,
  price_list_id uuid NULL,
  vat_rate numeric(5,2) NOT NULL DEFAULT 0,
  subtotal numeric(14,2) NOT NULL DEFAULT 0,
  vat_amount numeric(14,2) NOT NULL DEFAULT 0,
  total numeric(14,2) NOT NULL DEFAULT 0,
  note text NULL,
  status text NOT NULL DEFAULT 'draft',
  created_by uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  created_by_name text NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  confirmed_at timestamptz NULL,
  confirmed_by uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  cancelled_at timestamptz NULL,
  cancelled_by uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  CONSTRAINT prod_sales_orders_company_number_key UNIQUE (company_id, number),
  CONSTRAINT prod_sales_orders_id_company_key UNIQUE (id, company_id),
  CONSTRAINT prod_sales_orders_customer_fk FOREIGN KEY (customer_id, company_id)
    REFERENCES public.prod_customers (id, company_id),
  CONSTRAINT prod_sales_orders_warehouse_fk FOREIGN KEY (warehouse_id, company_id)
    REFERENCES public.prod_warehouses (id, company_id),
  CONSTRAINT prod_sales_orders_price_list_fk FOREIGN KEY (price_list_id, company_id)
    REFERENCES public.prod_price_lists (id, company_id),
  CONSTRAINT prod_sales_orders_number_check CHECK (number > 0),
  CONSTRAINT prod_sales_orders_dates_check CHECK (delivery_date >= order_date AND delivery_date <= order_date + 366),
  CONSTRAINT prod_sales_orders_vat_rate_check CHECK (vat_rate BETWEEN 0 AND 100),
  CONSTRAINT prod_sales_orders_amounts_check CHECK (subtotal >= 0 AND vat_amount >= 0 AND total = subtotal + vat_amount),
  CONSTRAINT prod_sales_orders_status_check CHECK (status IN ('draft', 'confirmed', 'partial', 'fulfilled', 'cancelled')),
  CONSTRAINT prod_sales_orders_cancel_check CHECK ((status = 'cancelled') = (cancelled_at IS NOT NULL)),
  CONSTRAINT prod_sales_orders_customer_name_check CHECK (length(customer_name) BETWEEN 1 AND 200),
  CONSTRAINT prod_sales_orders_note_check CHECK (note IS NULL OR length(note) <= 500)
);

COMMENT ON TABLE public.prod_sales_orders IS
  'Production customer orders (no stock / money movement). status partial / fulfilled is derived from the '
  'linked posted sales. Read via RLS; write ONLY via prod_save_order / prod_set_order_status / prod_create_sale.';

CREATE INDEX prod_sales_orders_company_delivery_idx ON public.prod_sales_orders (company_id, delivery_date, status);
CREATE INDEX prod_sales_orders_company_date_idx ON public.prod_sales_orders (company_id, order_date DESC);
CREATE INDEX prod_sales_orders_customer_idx ON public.prod_sales_orders (customer_id, company_id);
CREATE INDEX prod_sales_orders_warehouse_idx ON public.prod_sales_orders (warehouse_id, company_id)
  WHERE warehouse_id IS NOT NULL;
CREATE INDEX prod_sales_orders_price_list_idx ON public.prod_sales_orders (price_list_id, company_id)
  WHERE price_list_id IS NOT NULL;

CREATE TABLE public.prod_sales_order_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  order_id uuid NOT NULL,
  sort_order integer NOT NULL DEFAULT 0,
  item_id uuid NOT NULL,
  unit text NOT NULL,
  qty numeric(14,3) NOT NULL,
  price numeric(14,2) NOT NULL,
  price_source text NOT NULL,
  discount_pct numeric(5,2) NOT NULL DEFAULT 0,
  amount numeric(14,2) NOT NULL,
  vat_amount numeric(14,2) NOT NULL,
  total numeric(14,2) NOT NULL,
  delivered_qty numeric(14,3) NOT NULL DEFAULT 0,
  CONSTRAINT prod_sales_order_items_id_company_key UNIQUE (id, company_id),
  CONSTRAINT prod_sales_order_items_order_fk FOREIGN KEY (order_id, company_id)
    REFERENCES public.prod_sales_orders (id, company_id) ON DELETE CASCADE,
  CONSTRAINT prod_sales_order_items_item_fk FOREIGN KEY (item_id, company_id)
    REFERENCES public.prod_items (id, company_id),
  CONSTRAINT prod_sales_order_items_qty_check CHECK (qty > 0),
  CONSTRAINT prod_sales_order_items_price_check CHECK (price >= 0),
  CONSTRAINT prod_sales_order_items_discount_check CHECK (discount_pct BETWEEN 0 AND 100),
  CONSTRAINT prod_sales_order_items_source_check CHECK (price_source IN ('manual', 'sale_list', 'customer_list', 'default_list', 'item')),
  CONSTRAINT prod_sales_order_items_amounts_check CHECK (amount >= 0 AND vat_amount >= 0 AND total = amount + vat_amount),
  CONSTRAINT prod_sales_order_items_delivered_check CHECK (delivered_qty >= 0),
  CONSTRAINT prod_sales_order_items_sort_check CHECK (sort_order >= 0)
);

COMMENT ON TABLE public.prod_sales_order_items IS
  'Lines of a production customer order. price per unit without VAT (estimate). delivered_qty = posted sale '
  'lines linked to this line minus their posted returns (maintained by prod_order_recompute; may exceed qty). '
  'Read via RLS; write ONLY via prod_save_order / prod_order_recompute.';

CREATE INDEX prod_sales_order_items_order_idx ON public.prod_sales_order_items (order_id, company_id);
CREATE INDEX prod_sales_order_items_item_idx ON public.prod_sales_order_items (item_id, company_id);

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['prod_sales_orders', 'prod_sales_order_items']
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON public.%I FROM authenticated, anon', t);
    EXECUTE format(
      'CREATE POLICY "Company isolation (select)" ON public.%I '
      'FOR SELECT TO authenticated '
      'USING (company_id = (SELECT public.get_company_id()))',
      t
    );
    EXECUTE format('GRANT SELECT ON public.%I TO authenticated', t);
  END LOOP;
END;
$$;

-- ─── 2) Links on the existing sale tables (nullable; see header) ──────────
-- MATCH SIMPLE composite FKs: a non-NULL value can only point at an order /
-- order line of the SAME company. That the order line belongs to the sale's
-- order is enforced in prod_create_sale (the only writer).
ALTER TABLE public.prod_sales ADD COLUMN order_id uuid NULL;
ALTER TABLE public.prod_sales
  ADD CONSTRAINT prod_sales_order_fk FOREIGN KEY (order_id, company_id)
    REFERENCES public.prod_sales_orders (id, company_id);
CREATE INDEX prod_sales_order_idx ON public.prod_sales (order_id, company_id) WHERE order_id IS NOT NULL;

ALTER TABLE public.prod_sale_items ADD COLUMN order_item_id uuid NULL;
ALTER TABLE public.prod_sale_items
  ADD CONSTRAINT prod_sale_items_order_item_fk FOREIGN KEY (order_item_id, company_id)
    REFERENCES public.prod_sales_order_items (id, company_id);
CREATE INDEX prod_sale_items_order_item_idx ON public.prod_sale_items (order_item_id, company_id)
  WHERE order_item_id IS NOT NULL;

-- ─── 3) View ──────────────────────────────────────────────────────────────
CREATE VIEW public.prod_order_lines_v
WITH (security_invoker = true)
AS
SELECT
  o.id AS order_id,
  o.company_id,
  o.number AS order_number,
  o.order_date,
  o.delivery_date,
  o.status AS order_status,
  o.customer_id,
  COALESCE(c.name, o.customer_name) AS customer_name,
  o.warehouse_id,
  oi.id AS order_item_id,
  oi.sort_order,
  oi.item_id,
  i.name AS item_name,
  oi.unit,
  i.item_type,
  oi.qty,
  oi.price,
  oi.price_source,
  oi.discount_pct,
  oi.amount,
  oi.vat_amount,
  oi.total,
  oi.delivered_qty,
  GREATEST(oi.qty - oi.delivered_qty, 0)::numeric(14,3) AS remaining_qty,
  GREATEST(oi.delivered_qty - oi.qty, 0)::numeric(14,3) AS over_qty
FROM public.prod_sales_order_items oi
JOIN public.prod_sales_orders o ON o.id = oi.order_id AND o.company_id = oi.company_id
LEFT JOIN public.prod_customers c ON c.id = o.customer_id AND c.company_id = o.company_id
LEFT JOIN public.prod_items i ON i.id = oi.item_id AND i.company_id = oi.company_id;

COMMENT ON VIEW public.prod_order_lines_v IS
  'Per customer-order line: order header (number, dates, status, customer), qty, price, delivered_qty, '
  'remaining_qty = max(qty - delivered, 0), over_qty = max(delivered - qty, 0). Filter by order_status.';

REVOKE ALL ON public.prod_order_lines_v FROM authenticated, anon;
GRANT SELECT ON public.prod_order_lines_v TO authenticated;

-- ─── 4) Internal helpers + triggers (EXECUTE revoked from every client role)
-- SECURITY DEFINER with explicit company ids; reachable only from the RPCs /
-- triggers below.

-- Recompute one order: delivered_qty of every line from the POSTED sale
-- lines linked to it minus the POSTED returns of those sale lines (never
-- below 0), then the status of a confirmed / partial / fulfilled order
-- (draft / cancelled orders keep their status). Takes the order row FOR
-- UPDATE (re-entrant when the caller holds it). Returns the status
-- (NULL when the order does not exist in the company).
CREATE OR REPLACE FUNCTION public.prod_order_recompute(p_company_id uuid, p_order_id uuid)
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_status text;
  v_new text;
BEGIN
  IF p_company_id IS NULL OR p_order_id IS NULL THEN
    RETURN NULL;
  END IF;
  SELECT status INTO v_status
  FROM public.prod_sales_orders
  WHERE id = p_order_id AND company_id = p_company_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  UPDATE public.prod_sales_order_items oi
  SET delivered_qty = x.delivered
  FROM (
    SELECT l.id,
           GREATEST(
             COALESCE((SELECT sum(si.qty)
                       FROM public.prod_sale_items si
                       JOIN public.prod_sales s ON s.id = si.sale_id AND s.company_id = si.company_id
                       WHERE si.company_id = p_company_id AND si.order_item_id = l.id
                         AND s.status = 'posted'), 0)
           - COALESCE((SELECT sum(ri.qty)
                       FROM public.prod_sale_return_items ri
                       JOIN public.prod_sale_returns r ON r.id = ri.return_id AND r.company_id = ri.company_id
                       JOIN public.prod_sale_items si ON si.id = ri.sale_item_id AND si.company_id = ri.company_id
                       JOIN public.prod_sales s ON s.id = si.sale_id AND s.company_id = si.company_id
                       WHERE ri.company_id = p_company_id AND si.order_item_id = l.id
                         AND r.status = 'posted' AND s.status = 'posted'), 0),
             0) AS delivered
    FROM public.prod_sales_order_items l
    WHERE l.company_id = p_company_id AND l.order_id = p_order_id
  ) x
  WHERE oi.id = x.id AND oi.company_id = p_company_id AND oi.delivered_qty IS DISTINCT FROM x.delivered;

  IF v_status IN ('confirmed', 'partial', 'fulfilled') THEN
    SELECT CASE
             WHEN bool_and(delivered_qty >= qty) THEN 'fulfilled'
             WHEN bool_or(delivered_qty > 0) THEN 'partial'
             ELSE 'confirmed'
           END
    INTO v_new
    FROM public.prod_sales_order_items
    WHERE company_id = p_company_id AND order_id = p_order_id;
    v_new := COALESCE(v_new, 'confirmed');
    IF v_new <> v_status THEN
      UPDATE public.prod_sales_orders
      SET status = v_new, updated_at = now()
      WHERE id = p_order_id AND company_id = p_company_id;
      v_status := v_new;
    END IF;
  END IF;
  RETURN v_status;
END;
$$;

-- Price of one order line by the prod_create_sale chain (15 header
-- "Pricing"): sale list -> customer list -> default list -> item.sale_price.
-- The lists are already resolved (active, this company) by the caller; NULL
-- list ids are skipped. Returns (price, source); price NULL = no price.
CREATE OR REPLACE FUNCTION public.prod_order_price(
  p_company_id uuid, p_item_id uuid, p_sale_list uuid, p_cust_list uuid, p_def_list uuid,
  OUT price numeric, OUT source text
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF p_sale_list IS NOT NULL THEN
    SELECT pli.price INTO price FROM public.prod_price_list_items pli
    WHERE pli.price_list_id = p_sale_list AND pli.company_id = p_company_id AND pli.item_id = p_item_id;
    source := 'sale_list';
  END IF;
  IF price IS NULL AND p_cust_list IS NOT NULL THEN
    SELECT pli.price INTO price FROM public.prod_price_list_items pli
    WHERE pli.price_list_id = p_cust_list AND pli.company_id = p_company_id AND pli.item_id = p_item_id;
    source := 'customer_list';
  END IF;
  IF price IS NULL AND p_def_list IS NOT NULL THEN
    SELECT pli.price INTO price FROM public.prod_price_list_items pli
    WHERE pli.price_list_id = p_def_list AND pli.company_id = p_company_id AND pli.item_id = p_item_id;
    source := 'default_list';
  END IF;
  IF price IS NULL THEN
    SELECT i.sale_price INTO price FROM public.prod_items i
    WHERE i.id = p_item_id AND i.company_id = p_company_id;
    source := 'item';
  END IF;
  IF price IS NULL THEN
    source := NULL;
  END IF;
END;
$$;

-- Linked sale cancelled (prod_cancel_document, the only writer of
-- 'cancelled'): recompute its order. Lock order: sale row (held by the
-- cancel) -> stock keys -> order row.
CREATE OR REPLACE FUNCTION public.prod_order_on_sale_cancel()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  PERFORM public.prod_order_recompute(NEW.company_id, NEW.order_id);
  RETURN NULL;
END;
$$;

-- Return line of a linked sale line posted (prod_create_sale_return):
-- recompute that order. Lock order: sale row -> ... -> 'prod_lot_no' ->
-- order row.
CREATE OR REPLACE FUNCTION public.prod_order_on_return_item()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_order uuid;
BEGIN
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

-- Return cancelled (prod_cancel_document): recompute every order its lines
-- point at (ascending id). Lock order: sale row -> return row -> stock keys
-- -> order rows.
CREATE OR REPLACE FUNCTION public.prod_order_on_return_cancel()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_order uuid;
BEGIN
  FOR v_order IN
    SELECT DISTINCT oi.order_id
    FROM public.prod_sale_return_items ri
    JOIN public.prod_sale_items si ON si.id = ri.sale_item_id AND si.company_id = ri.company_id
    JOIN public.prod_sales_order_items oi ON oi.id = si.order_item_id AND oi.company_id = si.company_id
    WHERE ri.return_id = NEW.id AND ri.company_id = NEW.company_id
    ORDER BY oi.order_id
  LOOP
    PERFORM public.prod_order_recompute(NEW.company_id, v_order);
  END LOOP;
  RETURN NULL;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.prod_order_recompute(uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.prod_order_price(uuid, uuid, uuid, uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.prod_order_on_sale_cancel() FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.prod_order_on_return_item() FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.prod_order_on_return_cancel() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER prod_order_on_sale_cancel
  AFTER UPDATE OF status ON public.prod_sales
  FOR EACH ROW
  WHEN (OLD.status = 'posted' AND NEW.status = 'cancelled' AND NEW.order_id IS NOT NULL)
  EXECUTE FUNCTION public.prod_order_on_sale_cancel();

CREATE TRIGGER prod_order_on_return_item
  AFTER INSERT ON public.prod_sale_return_items
  FOR EACH ROW
  EXECUTE FUNCTION public.prod_order_on_return_item();

CREATE TRIGGER prod_order_on_return_cancel
  AFTER UPDATE OF status ON public.prod_sale_returns
  FOR EACH ROW
  WHEN (OLD.status = 'posted' AND NEW.status = 'cancelled')
  EXECUTE FUNCTION public.prod_order_on_return_cancel();


-- ─── 5) prod_create_sale (replaced) ───────────────────────────────────────
-- ═══ prod_create_sale (replaced, same signature) ═════════════════════════
-- Body copied verbatim from 20261110000017 (latest definition; 18 / 19 / 20
-- did not replace it). ONLY additions (marked "migration 21"):
--   * optional p_data.order_id and per-line order_item_id (an order_item_id
--     without order_id -> invalid_input DETAIL 'order_id');
--   * after the 'prod_sale_no' lock: the order row FOR UPDATE (last lock),
--     not_found / DETAIL 'order_status' / 'order_customer' / 'order_item';
--   * prod_sales.order_id, prod_sale_items.order_item_id stored;
--   * prod_order_recompute after the lines; return + order_id, order_status,
--     order_over (only when order_id was sent).
-- Price resolution, credit limit, costing, controls: unchanged.
CREATE OR REPLACE FUNCTION public.prod_create_sale(p_data jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid;
  v_user_name text;
  v_doc_date timestamptz;
  v_biz date;
  v_customer_id uuid;
  v_cust record;
  v_wh uuid;
  v_sale_list uuid;
  v_cust_list uuid;
  v_def_list uuid;
  v_list_active boolean;
  v_vat_rate numeric;
  v_vehicle text;
  v_driver text;
  v_note text;
  v_enforce boolean;
  v_line jsonb;
  v_item_ids uuid[] := '{}';
  v_qtys numeric[] := '{}';
  v_prices numeric[] := '{}';
  v_discs numeric[] := '{}';
  v_sources text[] := '{}';
  v_amounts numeric[] := '{}';
  v_vats numeric[] := '{}';
  v_picks jsonb[] := '{}';
  v_costs numeric[] := '{}';
  v_lots jsonb[] := '{}';
  v_item_id uuid;
  v_qty numeric;
  v_price numeric;
  v_disc numeric;
  v_source text;
  v_amount numeric;
  v_vat numeric;
  v_subtotal numeric := 0;
  v_vat_total numeric := 0;
  v_total numeric;
  v_cost_total numeric := 0;
  v_res jsonb;
  v_balance numeric;
  v_warning jsonb;
  v_due date;
  v_ctl jsonb;
  v_deviation boolean := false;
  v_id uuid;
  v_number integer;
  i integer;
  -- migration 21 (orders)
  v_order_id uuid;
  v_oi uuid;
  v_oi_ids uuid[] := '{}';
  v_ord record;
  v_order_status text;
  v_over jsonb := '[]'::jsonb;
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

  v_doc_date := COALESCE(public.prod_jts(p_data, 'doc_date'), now());
  v_biz := public.prod_biz_date(v_doc_date);
  v_customer_id := public.prod_juuid(p_data, 'customer_id');
  v_wh := public.prod_juuid(p_data, 'warehouse_id');
  v_sale_list := public.prod_juuid(p_data, 'price_list_id');
  v_vat_rate := COALESCE(public.prod_jnum(p_data, 'vat_rate', 2), 0);
  v_vehicle := public.prod_jtext(p_data, 'vehicle_no', 30);
  v_driver := public.prod_jtext(p_data, 'driver', 100);
  v_note := public.prod_jtext(p_data, 'note', 500);
  v_enforce := COALESCE(public.prod_jbool(p_data, 'enforce_credit_limit'), false);
  v_order_id := public.prod_juuid(p_data, 'order_id');
  v_id := gen_random_uuid();
  v_ctl := public.prod_ctl_ctx(p_data, v_biz, 'prod_sales');

  IF v_customer_id IS NULL OR v_wh IS NULL OR v_vat_rate NOT BETWEEN 0 AND 100 THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  IF jsonb_typeof(p_data->'items') IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;
  IF jsonb_array_length(p_data->'items') NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  PERFORM public.prod_assert_date(v_company_id, v_biz, 'create', p_data, 'prod_sales', v_id);

  -- Customer row lock first (see header "Credit limit" / lock order).
  SELECT c.name, c.is_active, c.price_list_id, c.credit_limit, c.payment_terms_days INTO v_cust
  FROM public.prod_customers c
  WHERE c.id = v_customer_id AND c.company_id = v_company_id
  FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not_found';
  END IF;
  IF NOT v_cust.is_active THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  PERFORM public.prod_require_warehouse(v_company_id, v_wh);

  -- Price lists of the resolution chain (inactive lists are skipped).
  IF v_sale_list IS NOT NULL THEN
    SELECT is_active INTO v_list_active
    FROM public.prod_price_lists WHERE id = v_sale_list AND company_id = v_company_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'not_found';
    END IF;
    IF NOT v_list_active THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;
  END IF;
  SELECT id INTO v_cust_list
  FROM public.prod_price_lists
  WHERE id = v_cust.price_list_id AND company_id = v_company_id AND is_active;
  SELECT id INTO v_def_list
  FROM public.prod_price_lists
  WHERE company_id = v_company_id AND is_default AND is_active;

  FOR v_line IN SELECT * FROM jsonb_array_elements(p_data->'items')
  LOOP
    v_item_id := public.prod_juuid(v_line, 'item_id');
    v_qty := public.prod_jnum(v_line, 'qty', 3);
    v_price := public.prod_jnum(v_line, 'price', 2);
    v_disc := COALESCE(public.prod_jnum(v_line, 'discount_pct', 2), 0);
    IF v_item_id IS NULL OR v_qty IS NULL OR v_qty <= 0
       OR (v_price IS NOT NULL AND v_price < 0)
       OR v_disc NOT BETWEEN 0 AND 100 THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;
    v_oi := public.prod_juuid(v_line, 'order_item_id');
    IF v_oi IS NOT NULL AND v_order_id IS NULL THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'order_id';
    END IF;
    v_oi_ids := array_append(v_oi_ids, v_oi);
    v_item_ids := v_item_ids || v_item_id;
    v_qtys := v_qtys || v_qty;
    v_prices := array_append(v_prices, v_price);
    v_discs := v_discs || v_disc;
    v_picks := array_append(v_picks, v_line->'lots');
  END LOOP;

  IF (SELECT count(*) FROM public.prod_items
      WHERE company_id = v_company_id AND id IN (SELECT DISTINCT unnest(v_item_ids)))
     <> (SELECT count(DISTINCT x) FROM unnest(v_item_ids) AS t(x)) THEN
    RAISE EXCEPTION 'not_found';
  END IF;

  -- Prices + amounts (server-side; see 15 header "Pricing").
  FOR i IN 1 .. cardinality(v_item_ids)
  LOOP
    v_price := v_prices[i];
    v_source := 'manual';
    IF v_price IS NULL AND v_sale_list IS NOT NULL THEN
      SELECT price INTO v_price FROM public.prod_price_list_items
      WHERE price_list_id = v_sale_list AND company_id = v_company_id AND item_id = v_item_ids[i];
      v_source := 'sale_list';
    END IF;
    IF v_price IS NULL AND v_cust_list IS NOT NULL THEN
      SELECT price INTO v_price FROM public.prod_price_list_items
      WHERE price_list_id = v_cust_list AND company_id = v_company_id AND item_id = v_item_ids[i];
      v_source := 'customer_list';
    END IF;
    IF v_price IS NULL AND v_def_list IS NOT NULL THEN
      SELECT price INTO v_price FROM public.prod_price_list_items
      WHERE price_list_id = v_def_list AND company_id = v_company_id AND item_id = v_item_ids[i];
      v_source := 'default_list';
    END IF;
    IF v_price IS NULL THEN
      SELECT sale_price INTO v_price FROM public.prod_items
      WHERE id = v_item_ids[i] AND company_id = v_company_id;
      v_source := 'item';
    END IF;
    IF v_price IS NULL THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'no_price';
    END IF;

    v_amount := round(v_qtys[i] * v_price * (1 - v_discs[i] / 100), 2);
    v_vat := round(v_amount * v_vat_rate / 100, 2);
    v_subtotal := v_subtotal + v_amount;
    v_vat_total := v_vat_total + v_vat;
    IF v_amount + v_vat >= 1e12 OR v_subtotal + v_vat_total >= 1e12 THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;
    v_prices[i] := v_price;
    v_sources := v_sources || v_source;
    v_amounts := v_amounts || v_amount;
    v_vats := v_vats || v_vat;
  END LOOP;
  v_total := v_subtotal + v_vat_total;

  -- Credit limit (under the customer row lock).
  v_balance := public.prod_customer_balance(v_company_id, v_customer_id);
  IF v_cust.credit_limit IS NOT NULL AND v_balance + v_total > v_cust.credit_limit THEN
    IF v_enforce THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'credit_limit';
    END IF;
    v_warning := jsonb_build_object('limit', v_cust.credit_limit, 'balance_before', v_balance,
                                    'balance_after', v_balance + v_total);
  END IF;

  IF v_cust.payment_terms_days IS NOT NULL THEN
    v_due := (v_doc_date AT TIME ZONE 'Asia/Tashkent')::date + v_cust.payment_terms_days;
  END IF;

  -- Stock: all keys first (one warehouse, ascending item id), then consume.
  PERFORM public.prod_lock_stock(v_company_id, v_wh, v_item_ids);

  FOR i IN 1 .. cardinality(v_item_ids)
  LOOP
    v_res := public.prod_consume(v_company_id, v_wh, v_item_ids[i], v_qtys[i],
                                 'sale', v_id, v_picks[i], 'strict', v_ctl);
    v_costs := v_costs || (v_res->>'cost')::numeric;
    v_lots := array_append(v_lots, v_res->'lots');
    v_cost_total := v_cost_total + (v_res->>'cost')::numeric;
    v_deviation := v_deviation OR COALESCE((v_res->>'deviation')::boolean, false);
    IF v_cost_total >= 1e12 THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;
  END LOOP;

  PERFORM pg_advisory_xact_lock(hashtextextended('prod_sale_no:' || v_company_id::text, 0));
  SELECT COALESCE(max(number), 0) + 1 INTO v_number
  FROM public.prod_sales WHERE company_id = v_company_id;

  SELECT full_name INTO v_user_name FROM public.users WHERE id = auth.uid();

  -- Order link (migration 21): the order row is the LAST lock of this RPC
  -- (after stock keys and 'prod_sale_no'); validated only under it.
  IF v_order_id IS NOT NULL THEN
    SELECT o.id, o.status, o.customer_id INTO v_ord
    FROM public.prod_sales_orders o
    WHERE o.id = v_order_id AND o.company_id = v_company_id
    FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'not_found';
    END IF;
    IF v_ord.status NOT IN ('confirmed', 'partial', 'fulfilled') THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'order_status';
    END IF;
    IF v_ord.customer_id <> v_customer_id THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'order_customer';
    END IF;
    FOR i IN 1 .. cardinality(v_item_ids)
    LOOP
      IF v_oi_ids[i] IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM public.prod_sales_order_items oi
        WHERE oi.id = v_oi_ids[i] AND oi.company_id = v_company_id
          AND oi.order_id = v_order_id AND oi.item_id = v_item_ids[i]
      ) THEN
        RAISE EXCEPTION 'invalid_input' USING DETAIL = 'order_item';
      END IF;
    END LOOP;
  END IF;

  INSERT INTO public.prod_sales (
    id, company_id, number, doc_date, customer_id, customer_name, warehouse_id, price_list_id,
    due_date, vat_rate, subtotal, vat_amount, total, cost_total, margin,
    vehicle_no, driver, note, status, created_by, created_by_name, lot_pick_deviation, order_id
  ) VALUES (
    v_id, v_company_id, v_number, v_doc_date, v_customer_id, v_cust.name, v_wh,
    COALESCE(v_sale_list, v_cust_list, v_def_list),
    v_due, v_vat_rate, v_subtotal, v_vat_total, v_total, v_cost_total, v_subtotal - v_cost_total,
    v_vehicle, v_driver, v_note, 'posted', auth.uid(), v_user_name, v_deviation, v_order_id
  );

  FOR i IN 1 .. cardinality(v_item_ids)
  LOOP
    INSERT INTO public.prod_sale_items (
      company_id, sale_id, sort_order, item_id, unit, qty, price, discount_pct, price_source,
      amount, vat_amount, total, cost, unit_cost, lots, order_item_id
    ) VALUES (
      v_company_id, v_id, i - 1, v_item_ids[i],
      (SELECT it.unit FROM public.prod_items it WHERE it.id = v_item_ids[i] AND it.company_id = v_company_id),
      v_qtys[i], v_prices[i], v_discs[i], v_sources[i],
      v_amounts[i], v_vats[i], v_amounts[i] + v_vats[i], v_costs[i], round(v_costs[i] / v_qtys[i], 2),
      COALESCE(v_lots[i], '[]'::jsonb), v_oi_ids[i]
    );
  END LOOP;

  IF v_order_id IS NOT NULL THEN
    v_order_status := public.prod_order_recompute(v_company_id, v_order_id);
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
             'order_item_id', oi.id, 'item_id', oi.item_id, 'qty', oi.qty,
             'delivered_qty', oi.delivered_qty, 'over_qty', oi.delivered_qty - oi.qty
           ) ORDER BY oi.sort_order, oi.id), '[]'::jsonb)
    INTO v_over
    FROM public.prod_sales_order_items oi
    WHERE oi.company_id = v_company_id AND oi.order_id = v_order_id
      AND oi.delivered_qty > oi.qty
      AND oi.id IN (SELECT DISTINCT x FROM unnest(v_oi_ids) AS t(x) WHERE x IS NOT NULL);
  END IF;

  RETURN jsonb_build_object(
    'id', v_id, 'number', v_number,
    'subtotal', v_subtotal, 'vat_amount', v_vat_total, 'total', v_total,
    'cost_total', v_cost_total, 'margin', v_subtotal - v_cost_total,
    'due_date', v_due,
    'credit_warning', v_warning
  ) || CASE WHEN v_order_id IS NULL THEN '{}'::jsonb ELSE jsonb_build_object(
    'order_id', v_order_id, 'order_status', v_order_status, 'order_over', v_over
  ) END;
END;
$$;


-- ─── 6) Order RPCs ────────────────────────────────────────────────────────

-- ═══ prod_save_order (new) ═══════════════════════════════════════════════
-- prod_sales. See the spec "Frontend contract". p_id NULL = create (number
-- under 'prod_order_no:<co>', the only lock), else update: order row FOR
-- UPDATE first, allowed while draft / confirmed with no POSTED linked sale
-- (DETAIL 'order_locked'). Lines replace by id (update / insert / delete);
-- a line referenced by any sale line is never deleted nor re-itemed (DETAIL
-- 'order_line_used'). Prices: explicit = manual, else the prod_create_sale
-- chain. Returns {id, number, status, subtotal, vat_amount, total}.
CREATE OR REPLACE FUNCTION public.prod_save_order(p_id uuid, p_data jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid;
  v_uid uuid := auth.uid();
  v_user_name text;
  v_old public.prod_sales_orders%ROWTYPE;
  v_id uuid;
  v_number integer;
  v_status text;
  v_in_status text;
  v_order_date date;
  v_delivery date;
  v_customer_id uuid;
  v_cust record;
  v_wh uuid;
  v_sale_list uuid;
  v_cust_list uuid;
  v_def_list uuid;
  v_list_active boolean;
  v_vat_rate numeric;
  v_note text;
  v_line jsonb;
  v_line_ids uuid[] := '{}';
  v_item_ids uuid[] := '{}';
  v_qtys numeric[] := '{}';
  v_prices numeric[] := '{}';
  v_discs numeric[] := '{}';
  v_sources text[] := '{}';
  v_amounts numeric[] := '{}';
  v_vats numeric[] := '{}';
  v_keep uuid[] := '{}';
  v_lid uuid;
  v_item_id uuid;
  v_qty numeric;
  v_price numeric;
  v_disc numeric;
  v_pr record;
  v_amount numeric;
  v_vat numeric;
  v_subtotal numeric := 0;
  v_vat_total numeric := 0;
  v_old_item uuid;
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

  v_customer_id := public.prod_juuid(p_data, 'customer_id');
  v_order_date := public.prod_jdate(p_data, 'order_date');
  v_delivery := public.prod_jdate(p_data, 'delivery_date');
  v_wh := public.prod_juuid(p_data, 'warehouse_id');
  v_sale_list := public.prod_juuid(p_data, 'price_list_id');
  v_vat_rate := COALESCE(public.prod_jnum(p_data, 'vat_rate', 2), 0);
  v_note := public.prod_jtext(p_data, 'note', 500);
  v_in_status := public.prod_jtext(p_data, 'status', 20);

  IF v_customer_id IS NULL OR v_vat_rate NOT BETWEEN 0 AND 100 THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;
  IF jsonb_typeof(p_data->'items') IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;
  IF jsonb_array_length(p_data->'items') NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  FOR v_line IN SELECT * FROM jsonb_array_elements(p_data->'items')
  LOOP
    IF jsonb_typeof(v_line) <> 'object' THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;
    v_lid := public.prod_juuid(v_line, 'id');
    v_item_id := public.prod_juuid(v_line, 'item_id');
    v_qty := public.prod_jnum(v_line, 'qty', 3);
    v_price := public.prod_jnum(v_line, 'price', 2);
    v_disc := COALESCE(public.prod_jnum(v_line, 'discount_pct', 2), 0);
    IF v_item_id IS NULL OR v_qty IS NULL OR v_qty <= 0
       OR (v_price IS NOT NULL AND v_price < 0)
       OR v_disc NOT BETWEEN 0 AND 100
       OR (v_lid IS NOT NULL AND v_lid = ANY (v_line_ids)) THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;
    v_line_ids := array_append(v_line_ids, v_lid);
    v_item_ids := v_item_ids || v_item_id;
    v_qtys := v_qtys || v_qty;
    v_prices := array_append(v_prices, v_price);
    v_discs := v_discs || v_disc;
  END LOOP;

  IF p_id IS NOT NULL THEN
    -- Row lock first (serialises with prod_set_order_status and with
    -- prod_create_sale, which takes this row before writing its lines).
    SELECT * INTO v_old FROM public.prod_sales_orders
    WHERE id = p_id AND company_id = v_company_id
    FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'not_found';
    END IF;
    IF v_old.status NOT IN ('draft', 'confirmed') OR EXISTS (
      SELECT 1 FROM public.prod_sales s
      WHERE s.company_id = v_company_id AND s.order_id = p_id AND s.status = 'posted'
    ) THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'order_locked';
    END IF;
    IF v_in_status IS NOT NULL AND v_in_status <> v_old.status THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'status';
    END IF;
    v_id := p_id;
    v_status := v_old.status;
    v_order_date := COALESCE(v_order_date, v_old.order_date);
  ELSE
    IF v_in_status IS NOT NULL AND v_in_status NOT IN ('draft', 'confirmed') THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'status';
    END IF;
    v_id := gen_random_uuid();
    v_status := COALESCE(v_in_status, 'draft');
    v_order_date := COALESCE(v_order_date, public.prod_biz_date(now()));
  END IF;

  IF v_delivery IS NULL OR v_delivery < v_order_date OR v_delivery > v_order_date + 366 THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'delivery_date';
  END IF;

  -- Dated-document guard of 17 (period lock / future / backdate), on create
  -- and when the order date changes.
  IF p_id IS NULL OR v_order_date <> v_old.order_date THEN
    PERFORM public.prod_assert_date(v_company_id, v_order_date, 'create', p_data, 'prod_sales_orders', v_id);
  END IF;

  SELECT c.name, c.is_active, c.price_list_id INTO v_cust
  FROM public.prod_customers c
  WHERE c.id = v_customer_id AND c.company_id = v_company_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not_found';
  END IF;
  IF NOT v_cust.is_active THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'customer';
  END IF;

  IF v_wh IS NOT NULL THEN
    PERFORM public.prod_require_warehouse(v_company_id, v_wh);
  END IF;

  IF v_sale_list IS NOT NULL THEN
    SELECT is_active INTO v_list_active
    FROM public.prod_price_lists WHERE id = v_sale_list AND company_id = v_company_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'not_found';
    END IF;
    IF NOT v_list_active THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;
  END IF;
  SELECT id INTO v_cust_list
  FROM public.prod_price_lists
  WHERE id = v_cust.price_list_id AND company_id = v_company_id AND is_active;
  SELECT id INTO v_def_list
  FROM public.prod_price_lists
  WHERE company_id = v_company_id AND is_default AND is_active;

  IF (SELECT count(*) FROM public.prod_items
      WHERE company_id = v_company_id AND is_active AND id IN (SELECT DISTINCT unnest(v_item_ids)))
     <> (SELECT count(DISTINCT x) FROM unnest(v_item_ids) AS t(x)) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'item';
  END IF;

  -- Existing line ids must be lines of THIS order.
  IF p_id IS NOT NULL AND (
       SELECT count(*) FROM public.prod_sales_order_items
       WHERE company_id = v_company_id AND order_id = p_id
         AND id IN (SELECT x FROM unnest(v_line_ids) AS t(x) WHERE x IS NOT NULL)
     ) <> (SELECT count(*) FROM unnest(v_line_ids) AS t(x) WHERE x IS NOT NULL) THEN
    RAISE EXCEPTION 'not_found';
  END IF;
  IF p_id IS NULL AND EXISTS (SELECT 1 FROM unnest(v_line_ids) AS t(x) WHERE x IS NOT NULL) THEN
    RAISE EXCEPTION 'not_found';
  END IF;

  -- Prices + amounts (server-side).
  FOR i IN 1 .. cardinality(v_item_ids)
  LOOP
    IF v_prices[i] IS NOT NULL THEN
      v_sources := v_sources || 'manual'::text;
    ELSE
      SELECT * INTO v_pr FROM public.prod_order_price(v_company_id, v_item_ids[i], v_sale_list, v_cust_list, v_def_list);
      IF v_pr.price IS NULL THEN
        RAISE EXCEPTION 'invalid_input' USING DETAIL = 'no_price';
      END IF;
      v_prices[i] := v_pr.price;
      v_sources := v_sources || v_pr.source;
    END IF;
    v_amount := round(v_qtys[i] * v_prices[i] * (1 - v_discs[i] / 100), 2);
    v_vat := round(v_amount * v_vat_rate / 100, 2);
    v_subtotal := v_subtotal + v_amount;
    v_vat_total := v_vat_total + v_vat;
    IF v_amount + v_vat >= 1e12 OR v_subtotal + v_vat_total >= 1e12 THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;
    v_amounts := v_amounts || v_amount;
    v_vats := v_vats || v_vat;
  END LOOP;

  SELECT full_name INTO v_user_name FROM public.users WHERE id = v_uid;

  IF p_id IS NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('prod_order_no:' || v_company_id::text, 0));
    SELECT COALESCE(max(number), 0) + 1 INTO v_number
    FROM public.prod_sales_orders WHERE company_id = v_company_id;

    INSERT INTO public.prod_sales_orders (
      id, company_id, number, order_date, delivery_date, customer_id, customer_name, warehouse_id,
      price_list_id, vat_rate, subtotal, vat_amount, total, note, status,
      created_by, created_by_name, updated_by, confirmed_at, confirmed_by
    ) VALUES (
      v_id, v_company_id, v_number, v_order_date, v_delivery, v_customer_id, v_cust.name, v_wh,
      v_sale_list, v_vat_rate, v_subtotal, v_vat_total, v_subtotal + v_vat_total, v_note, v_status,
      v_uid, v_user_name, v_uid,
      CASE WHEN v_status = 'confirmed' THEN now() END, CASE WHEN v_status = 'confirmed' THEN v_uid END
    );
  ELSE
    v_number := v_old.number;
    -- Lines that will be deleted or re-itemed must not be referenced by a
    -- sale line (FK; a cancelled sale keeps its link for history).
    FOR v_lid, v_old_item IN
      SELECT oi.id, oi.item_id FROM public.prod_sales_order_items oi
      WHERE oi.company_id = v_company_id AND oi.order_id = p_id
    LOOP
      i := array_position(v_line_ids, v_lid);
      IF (i IS NULL OR v_item_ids[i] <> v_old_item) AND EXISTS (
        SELECT 1 FROM public.prod_sale_items si
        WHERE si.company_id = v_company_id AND si.order_item_id = v_lid
      ) THEN
        RAISE EXCEPTION 'invalid_input' USING DETAIL = 'order_line_used';
      END IF;
    END LOOP;

    UPDATE public.prod_sales_orders
    SET order_date = v_order_date, delivery_date = v_delivery, customer_id = v_customer_id,
        customer_name = v_cust.name, warehouse_id = v_wh, price_list_id = v_sale_list, vat_rate = v_vat_rate,
        subtotal = v_subtotal, vat_amount = v_vat_total, total = v_subtotal + v_vat_total, note = v_note,
        updated_at = now(), updated_by = v_uid
    WHERE id = p_id AND company_id = v_company_id;

    DELETE FROM public.prod_sales_order_items
    WHERE company_id = v_company_id AND order_id = p_id
      AND NOT (id = ANY (SELECT x FROM unnest(v_line_ids) AS t(x) WHERE x IS NOT NULL));
  END IF;

  FOR i IN 1 .. cardinality(v_item_ids)
  LOOP
    IF v_line_ids[i] IS NOT NULL THEN
      UPDATE public.prod_sales_order_items
      SET sort_order = i - 1, item_id = v_item_ids[i],
          unit = (SELECT it.unit FROM public.prod_items it WHERE it.id = v_item_ids[i] AND it.company_id = v_company_id),
          qty = v_qtys[i], price = v_prices[i], price_source = v_sources[i], discount_pct = v_discs[i],
          amount = v_amounts[i], vat_amount = v_vats[i], total = v_amounts[i] + v_vats[i]
      WHERE id = v_line_ids[i] AND company_id = v_company_id AND order_id = v_id;
    ELSE
      INSERT INTO public.prod_sales_order_items (
        company_id, order_id, sort_order, item_id, unit, qty, price, price_source, discount_pct,
        amount, vat_amount, total
      ) VALUES (
        v_company_id, v_id, i - 1, v_item_ids[i],
        (SELECT it.unit FROM public.prod_items it WHERE it.id = v_item_ids[i] AND it.company_id = v_company_id),
        v_qtys[i], v_prices[i], v_sources[i], v_discs[i], v_amounts[i], v_vats[i], v_amounts[i] + v_vats[i]
      );
    END IF;
  END LOOP;

  RETURN jsonb_build_object(
    'id', v_id, 'number', v_number, 'status', v_status,
    'subtotal', v_subtotal, 'vat_amount', v_vat_total, 'total', v_subtotal + v_vat_total
  );
END;
$$;

-- ═══ prod_set_order_status (new) ═════════════════════════════════════════
-- prod_sales (any role: an order moves neither stock nor money). Order row
-- FOR UPDATE, then: 'confirmed' from draft; 'draft' from confirmed without
-- a posted linked sale; 'cancelled' from draft / confirmed without a posted
-- linked sale (DETAIL 'has_sales'), via prod_ctl_cancel (period lock on
-- order_date, self-cancel rule when approvals are on, audit row). Anything
-- else -> invalid_input DETAIL 'status'. Returns {id, status}.
CREATE OR REPLACE FUNCTION public.prod_set_order_status(p_id uuid, p_status text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid;
  v_uid uuid := auth.uid();
  v_old public.prod_sales_orders%ROWTYPE;
  v_has_sales boolean;
BEGIN
  PERFORM public.assert_business_type('production');
  IF NOT public.has_permission('prod_sales') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  IF p_id IS NULL OR p_status IS NULL THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  SELECT * INTO v_old FROM public.prod_sales_orders
  WHERE id = p_id AND company_id = v_company_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not_found';
  END IF;
  IF v_old.status = 'cancelled' THEN
    IF p_status = 'cancelled' THEN
      RAISE EXCEPTION 'already_cancelled';
    END IF;
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'status';
  END IF;

  v_has_sales := EXISTS (
    SELECT 1 FROM public.prod_sales s
    WHERE s.company_id = v_company_id AND s.order_id = p_id AND s.status = 'posted'
  );

  IF p_status = 'confirmed' AND v_old.status = 'draft' THEN
    UPDATE public.prod_sales_orders
    SET status = 'confirmed', confirmed_at = now(), confirmed_by = v_uid, updated_at = now(), updated_by = v_uid
    WHERE id = p_id AND company_id = v_company_id;
  ELSIF p_status = 'draft' AND v_old.status = 'confirmed' AND NOT v_has_sales THEN
    UPDATE public.prod_sales_orders
    SET status = 'draft', confirmed_at = NULL, confirmed_by = NULL, updated_at = now(), updated_by = v_uid
    WHERE id = p_id AND company_id = v_company_id;
  ELSIF p_status = 'cancelled' AND v_old.status IN ('draft', 'confirmed') THEN
    IF v_has_sales THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'has_sales';
    END IF;
    PERFORM public.prod_ctl_cancel(v_company_id, 'prod_sales_orders', p_id, v_old.order_date,
                                   ARRAY[v_old.created_by], 'sales_order');
    UPDATE public.prod_sales_orders
    SET status = 'cancelled', cancelled_at = now(), cancelled_by = v_uid, updated_at = now(), updated_by = v_uid
    WHERE id = p_id AND company_id = v_company_id;
  ELSIF p_status = 'cancelled' THEN
    -- partial / fulfilled: has (or had) posted sales.
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'has_sales';
  ELSE
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'status';
  END IF;

  RETURN jsonb_build_object('id', p_id, 'status', p_status);
END;
$$;


-- ─── 7) Planning: order demand ────────────────────────────────────────────

-- ═══ prod_order_demand (new) ═════════════════════════════════════════════
-- prod_sales OR prod_production. Remaining qty (qty - delivered_qty, >= 0)
-- of CONFIRMED / PARTIAL orders: demand_qty = delivery_date in [p_from,
-- p_to] (by_date per delivery date), overdue_qty = delivery_date < p_from;
-- free_stock = remaining of FREE lots (hold_status 'free', expiry NULL or
-- >= today) in all warehouses (same formula as prod_plan_requirements);
-- shortage = max(0, overdue + demand - free_stock). Read only, no locks.
CREATE OR REPLACE FUNCTION public.prod_order_demand(p_from date, p_to date)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid;
  v_today date;
  v_items jsonb;
BEGIN
  PERFORM public.assert_business_type('production');
  IF NOT (public.has_permission('prod_sales') OR public.has_permission('prod_production')) THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  IF p_from IS NULL OR p_to IS NULL OR p_to < p_from OR p_to - p_from > 366 THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'range';
  END IF;
  v_today := public.prod_biz_date(now());

  WITH rem AS (
    SELECT oi.item_id, o.id AS order_id, o.delivery_date,
           GREATEST(oi.qty - oi.delivered_qty, 0) AS qty
    FROM public.prod_sales_order_items oi
    JOIN public.prod_sales_orders o ON o.id = oi.order_id AND o.company_id = oi.company_id
    WHERE oi.company_id = v_company_id
      AND o.status IN ('confirmed', 'partial')
      AND o.delivery_date <= p_to
      AND oi.qty > oi.delivered_qty
  ), per_item AS (
    SELECT item_id,
           sum(qty) FILTER (WHERE delivery_date < p_from) AS overdue_qty,
           sum(qty) FILTER (WHERE delivery_date >= p_from) AS demand_qty
    FROM rem
    GROUP BY item_id
  ), by_date AS (
    SELECT item_id,
           jsonb_agg(jsonb_build_object('delivery_date', delivery_date, 'qty', qty, 'orders', orders)
                     ORDER BY delivery_date) AS dates
    FROM (
      SELECT item_id, delivery_date, sum(qty) AS qty, count(DISTINCT order_id) AS orders
      FROM rem
      WHERE delivery_date >= p_from
      GROUP BY item_id, delivery_date
    ) d
    GROUP BY item_id
  ), av AS (
    SELECT l.item_id,
           sum(GREATEST(l.opening_qty + COALESCE((SELECT sum(m.qty) FROM public.prod_stock_movements m
                                                  WHERE m.lot_id = l.id AND m.company_id = v_company_id), 0), 0))
             AS free_stock
    FROM public.prod_lots l
    WHERE l.company_id = v_company_id
      AND l.item_id IN (SELECT per_item.item_id FROM per_item)
      AND l.hold_status = 'free'
      AND (l.expiry_date IS NULL OR l.expiry_date >= v_today)
    GROUP BY l.item_id
  ), res AS (
    SELECT p.item_id, i.name, i.unit, i.item_type,
           COALESCE(p.overdue_qty, 0) AS overdue_qty,
           COALESCE(p.demand_qty, 0) AS demand_qty,
           COALESCE(p.overdue_qty, 0) + COALESCE(p.demand_qty, 0) AS total_qty,
           COALESCE(av.free_stock, 0) AS free_stock,
           bd.dates
    FROM per_item p
    JOIN public.prod_items i ON i.id = p.item_id AND i.company_id = v_company_id
    LEFT JOIN av ON av.item_id = p.item_id
    LEFT JOIN by_date bd ON bd.item_id = p.item_id
  )
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'item_id', res.item_id, 'item_name', res.name, 'unit', res.unit, 'item_type', res.item_type,
           'overdue_qty', round(res.overdue_qty, 3), 'demand_qty', round(res.demand_qty, 3),
           'total_qty', round(res.total_qty, 3), 'free_stock', round(res.free_stock, 3),
           'shortage', round(GREATEST(res.total_qty - res.free_stock, 0), 3),
           'by_date', COALESCE(res.dates, '[]'::jsonb)
         ) ORDER BY GREATEST(res.total_qty - res.free_stock, 0) DESC, res.name, res.item_id), '[]'::jsonb)
  INTO v_items
  FROM res;

  RETURN jsonb_build_object('from', p_from, 'to', p_to, 'items', v_items);
END;
$$;

-- ─── 8) Cash flow ─────────────────────────────────────────────────────────

-- Internal: in / out of all accounts of the company for move_date in
-- [p_start, p_end), transfers excluded (reported as transfers_net).
-- Direction = the ORIGINAL direction ((amount > 0) <> is_reversal), so a
-- cancelled document and its reversal net out inside its bucket.
CREATE OR REPLACE FUNCTION public.prod_cash_flow_part(p_company_id uuid, p_start timestamptz, p_end timestamptz)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  WITH m AS (
    SELECT mv.amount, mv.source_type, mv.category_id,
           CASE WHEN (mv.amount > 0) <> mv.is_reversal THEN 'in' ELSE 'out' END AS dir
    FROM public.prod_cash_movements mv
    WHERE mv.company_id = p_company_id AND mv.move_date >= p_start AND mv.move_date < p_end
  ), co AS (
    SELECT m.dir, m.category_id, ec.name AS category_name,
           CASE WHEN m.dir = 'in' THEN sum(m.amount) ELSE -sum(m.amount) END AS amount
    FROM m
    LEFT JOIN public.expense_categories ec ON ec.id = m.category_id AND ec.company_id = p_company_id
    WHERE m.source_type = 'cash_order'
    GROUP BY m.dir, m.category_id, ec.name
  )
  SELECT jsonb_build_object(
    'inflows', jsonb_build_object(
      'customer_payments', COALESCE((SELECT sum(amount) FROM m WHERE dir = 'in' AND source_type = 'customer_payment'), 0),
      'supply_returns', COALESCE((SELECT sum(amount) FROM m WHERE dir = 'in' AND source_type = 'supply_return'), 0),
      'cash_orders', COALESCE((SELECT jsonb_agg(jsonb_build_object('category_id', co.category_id,
                                 'category_name', co.category_name, 'amount', co.amount)
                                 ORDER BY co.amount DESC, co.category_name)
                               FROM co WHERE co.dir = 'in'), '[]'::jsonb),
      'other', COALESCE((SELECT sum(amount) FROM m WHERE dir = 'in' AND source_type NOT IN
                          ('customer_payment', 'supply_return', 'cash_order', 'cash_transfer')), 0)
    ),
    'outflows', jsonb_build_object(
      'supplier_payments', COALESCE((SELECT -sum(amount) FROM m WHERE dir = 'out' AND source_type = 'supplier_payment'), 0),
      'supply_issues', COALESCE((SELECT -sum(amount) FROM m WHERE dir = 'out' AND source_type = 'supply_issue'), 0),
      'cash_orders', COALESCE((SELECT jsonb_agg(jsonb_build_object('category_id', co.category_id,
                                 'category_name', co.category_name, 'amount', co.amount)
                                 ORDER BY co.amount DESC, co.category_name)
                               FROM co WHERE co.dir = 'out'), '[]'::jsonb),
      'other', COALESCE((SELECT -sum(amount) FROM m WHERE dir = 'out' AND source_type NOT IN
                          ('supplier_payment', 'supply_issue', 'cash_order', 'cash_transfer')), 0)
    ),
    'total_in', COALESCE((SELECT sum(amount) FROM m WHERE dir = 'in' AND source_type <> 'cash_transfer'), 0),
    'total_out', COALESCE((SELECT -sum(amount) FROM m WHERE dir = 'out' AND source_type <> 'cash_transfer'), 0),
    'transfers_net', COALESCE((SELECT sum(amount) FROM m WHERE source_type = 'cash_transfer'), 0)
  )
$$;

-- ═══ prod_cash_flow (new) ════════════════════════════════════════════════
-- prod_cash. Periods of p_group ('day' | 'week' (Monday) | 'month') covering
-- [p_from, p_to] (clipped), <= 400 periods. Period dates = Asia/Tashkent
-- business dates of move_date. opening = sum(opening_balance of every
-- account) + all movements before the period; closing = opening + total_in
-- - total_out + transfers_net (= the ledger). Read only, no locks.
CREATE OR REPLACE FUNCTION public.prod_cash_flow(p_from date, p_to date, p_group text DEFAULT 'month')
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid;
  v_group text := lower(btrim(COALESCE(p_group, 'month')));
  v_step interval;
  v_n integer;
  v_p date;
  v_ps date;
  v_pe date;
  v_open numeric;
  v_first numeric;
  v_part jsonb;
  v_total jsonb;
  v_periods jsonb := '[]'::jsonb;
  v_close numeric;
BEGIN
  PERFORM public.assert_business_type('production');
  IF NOT public.has_permission('prod_cash') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  IF v_group NOT IN ('day', 'week', 'month') THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'group';
  END IF;
  IF p_from IS NULL OR p_to IS NULL OR p_to < p_from OR p_to - p_from > 3660 THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'range';
  END IF;
  v_step := ('1 ' || v_group)::interval;
  SELECT count(*) INTO v_n
  FROM generate_series(date_trunc(v_group, p_from::timestamp), date_trunc(v_group, p_to::timestamp), v_step);
  IF v_n > 400 THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'range';
  END IF;

  v_open := COALESCE((SELECT sum(a.opening_balance) FROM public.prod_cash_accounts a
                      WHERE a.company_id = v_company_id), 0)
          + COALESCE((SELECT sum(m.amount) FROM public.prod_cash_movements m
                      WHERE m.company_id = v_company_id AND m.move_date < public.prod_day_start(p_from)), 0);
  v_first := v_open;

  FOR v_p IN
    SELECT g::date
    FROM generate_series(date_trunc(v_group, p_from::timestamp), date_trunc(v_group, p_to::timestamp), v_step) AS g
    ORDER BY 1
  LOOP
    v_ps := GREATEST(v_p, p_from);
    v_pe := LEAST((v_p + v_step)::date - 1, p_to);
    v_part := public.prod_cash_flow_part(v_company_id, public.prod_day_start(v_ps), public.prod_day_start(v_pe + 1));
    v_close := v_open + (v_part->>'total_in')::numeric - (v_part->>'total_out')::numeric
             + (v_part->>'transfers_net')::numeric;
    v_periods := v_periods || jsonb_build_array(v_part || jsonb_build_object(
      'period_start', v_ps, 'period_end', v_pe, 'opening', v_open,
      'net', (v_part->>'total_in')::numeric - (v_part->>'total_out')::numeric,
      'closing', v_close
    ));
    v_open := v_close;
  END LOOP;

  v_total := public.prod_cash_flow_part(v_company_id, public.prod_day_start(p_from), public.prod_day_start(p_to + 1));
  RETURN v_total || jsonb_build_object(
    'from', p_from, 'to', p_to, 'group', v_group,
    'opening', v_first,
    'net', (v_total->>'total_in')::numeric - (v_total->>'total_out')::numeric,
    'closing', v_open,
    'periods', v_periods
  );
END;
$$;


-- ─── 9) EXECUTE grants ────────────────────────────────────────────────────
REVOKE EXECUTE ON FUNCTION public.prod_cash_flow_part(uuid, timestamptz, timestamptz) FROM PUBLIC, anon, authenticated;

REVOKE EXECUTE ON FUNCTION public.prod_save_order(uuid, jsonb) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.prod_set_order_status(uuid, text) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.prod_order_demand(date, date) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.prod_cash_flow(date, date, text) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.prod_create_sale(jsonb) FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.prod_save_order(uuid, jsonb) TO authenticated;
GRANT EXECUTE ON FUNCTION public.prod_set_order_status(uuid, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.prod_order_demand(date, date) TO authenticated;
GRANT EXECUTE ON FUNCTION public.prod_cash_flow(date, date, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.prod_create_sale(jsonb) TO authenticated;

COMMIT;
