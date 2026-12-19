-- Seller commission: each seller has a percent, every sale remembers who sold it,
-- and a manager is responsible for a set of sellers.

ALTER TABLE public.users
  ADD COLUMN IF NOT EXISTS seller_percent numeric(5,2)
    CONSTRAINT users_seller_percent_check CHECK (seller_percent IS NULL OR seller_percent BETWEEN 0 AND 100),
  ADD COLUMN IF NOT EXISTS manager_id uuid REFERENCES public.users(id) ON DELETE SET NULL;

ALTER TABLE public.transactions
  ADD COLUMN IF NOT EXISTS seller_id uuid REFERENCES public.users(id) ON DELETE SET NULL,
  -- percent at the moment of the sale: changing it later never rewrites history
  ADD COLUMN IF NOT EXISTS seller_percent numeric(5,2);

CREATE INDEX IF NOT EXISTS transactions_seller_idx ON public.transactions (company_id, seller_id, date);

-- Users may update their own row (profile); percent / manager are the owner's.
CREATE OR REPLACE FUNCTION public.check_users_column_access()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  caller_role text;
BEGIN
  SELECT role INTO caller_role FROM public.users WHERE id = auth.uid();

  IF caller_role != 'owner' THEN
    IF NEW.permissions IS DISTINCT FROM OLD.permissions THEN
      RAISE EXCEPTION 'Unauthorized: only owner can change permissions';
    END IF;
    IF NEW.seller_percent IS DISTINCT FROM OLD.seller_percent
       OR NEW.manager_id IS DISTINCT FROM OLD.manager_id THEN
      RAISE EXCEPTION 'Unauthorized: only owner can change seller settings';
    END IF;
  END IF;

  RETURN NEW;
END;
$function$;

-- Seller of a new sale: the one chosen for this request (dolphy.seller_id,
-- set by the wrappers below), else whoever rang it up.
CREATE OR REPLACE FUNCTION public.transactions_fill_seller()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_chosen uuid := NULLIF(current_setting('dolphy.seller_id', true), '')::uuid;
BEGIN
  NEW.seller_id := COALESCE(v_chosen, NEW.seller_id, NEW.cashier_id);
  SELECT u.seller_percent INTO NEW.seller_percent
  FROM public.users u
  WHERE u.id = NEW.seller_id AND u.company_id = NEW.company_id;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS transactions_fill_seller ON public.transactions;
CREATE TRIGGER transactions_fill_seller
  BEFORE INSERT ON public.transactions
  FOR EACH ROW EXECUTE FUNCTION public.transactions_fill_seller();

-- Only owner / admin / manager may sell on behalf of somebody else.
CREATE OR REPLACE FUNCTION public.retail_choose_seller(p_seller_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company uuid := public.get_company_id();
  v_role text;
BEGIN
  IF p_seller_id IS NOT NULL AND p_seller_id <> auth.uid() THEN
    SELECT role INTO v_role FROM public.users WHERE id = auth.uid();
    IF v_role IS NULL OR v_role NOT IN ('owner', 'admin', 'manager') THEN
      RAISE EXCEPTION 'seller_forbidden';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.users WHERE id = p_seller_id AND company_id = v_company AND status = 'active') THEN
      RAISE EXCEPTION 'seller_not_found';
    END IF;
  END IF;
  PERFORM set_config('dolphy.seller_id', COALESCE(p_seller_id::text, ''), true);
END;
$$;

CREATE OR REPLACE FUNCTION public.sell_cart_for_seller(p_items jsonb, p_customer_id uuid, p_payment jsonb, p_seller_id uuid)
RETURNS uuid
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  PERFORM public.retail_choose_seller(p_seller_id);
  RETURN public.sell_cart(p_items, p_customer_id, p_payment);
END;
$$;

CREATE OR REPLACE FUNCTION public.create_manual_sale_for_seller(p_data jsonb, p_seller_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  PERFORM public.retail_choose_seller(p_seller_id);
  RETURN to_jsonb(public.create_manual_sale(p_data));
END;
$$;

-- An exchange keeps the seller of the original sale.
DO $do$
DECLARE
  v_def text;
BEGIN
  v_def := replace(pg_get_functiondef('public.exchange_sale(uuid,jsonb,jsonb,jsonb)'::regprocedure), E'\r\n', E'\n');
  IF position('dolphy.seller_id' in v_def) = 0 THEN
    IF position('v_sale_id := public.sell_cart(' in v_def) = 0 THEN
      RAISE EXCEPTION 'exchange_sale: anchor not found';
    END IF;
    v_def := replace(v_def, 'v_sale_id := public.sell_cart(',
      'PERFORM set_config(''dolphy.seller_id'', COALESCE((SELECT COALESCE(t.seller_id, t.cashier_id)::text FROM public.transactions t WHERE t.id = p_transaction_id), ''''), true);'
      || E'\n  v_sale_id := public.sell_cart(');
    EXECUTE v_def;
  END IF;
END;
$do$;

-- Sales per seller for a period. Owner / admin: everybody; manager: own sellers
-- and self; staff: self. Nasiya sales count; returns are subtracted; gifts are
-- not part of total_amount.
CREATE OR REPLACE FUNCTION public.seller_commission_report(p_from date, p_to date, p_branch_id uuid DEFAULT NULL)
RETURNS TABLE (
  seller_id uuid, seller_name text, manager_name text, percent numeric,
  sales_count bigint, gross numeric, returned numeric, net numeric, commission numeric
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company uuid := public.get_company_id();
  v_me uuid := auth.uid();
  v_role text;
  v_branches uuid[] := public.get_branch_ids();
BEGIN
  IF v_company IS NULL OR NOT public.has_permission('reports') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  SELECT u.role INTO v_role FROM public.users u WHERE u.id = v_me;

  RETURN QUERY
  SELECT u.id,
         COALESCE(u.full_name, u.login),
         COALESCE(m.full_name, m.login),
         u.seller_percent,
         count(t.id),
         COALESCE(sum(t.total_amount), 0),
         COALESCE(sum(r.returned), 0),
         COALESCE(sum(t.total_amount - COALESCE(r.returned, 0)), 0),
         COALESCE(round(sum((t.total_amount - COALESCE(r.returned, 0)) * COALESCE(t.seller_percent, 0) / 100), 2), 0)
  FROM public.transactions t
  JOIN public.users u ON u.id = COALESCE(t.seller_id, t.cashier_id) AND u.company_id = v_company
  LEFT JOIN public.users m ON m.id = u.manager_id
  LEFT JOIN LATERAL (
    SELECT sum(ri.refund_amount) AS returned
    FROM public.returns ret
    JOIN public.return_items ri ON ri.return_id = ret.id
    WHERE ret.transaction_id = t.id
  ) r ON true
  WHERE t.company_id = v_company
    AND t.status = 'completed'
    AND t.date BETWEEN p_from AND p_to
    AND t.branch_id = ANY (v_branches)
    AND (p_branch_id IS NULL OR t.branch_id = p_branch_id)
    AND (v_role IN ('owner', 'admin') OR u.id = v_me OR (v_role = 'manager' AND u.manager_id = v_me))
  GROUP BY u.id, u.full_name, u.login, u.seller_percent, m.full_name, m.login
  ORDER BY 8 DESC;
END;
$$;

REVOKE ALL ON FUNCTION public.transactions_fill_seller() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.retail_choose_seller(uuid) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.sell_cart_for_seller(jsonb, uuid, jsonb, uuid) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.create_manual_sale_for_seller(jsonb, uuid) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.seller_commission_report(date, date, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.retail_choose_seller(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.sell_cart_for_seller(jsonb, uuid, jsonb, uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.create_manual_sale_for_seller(jsonb, uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.seller_commission_report(date, date, uuid) TO authenticated;

NOTIFY pgrst, 'reload schema';
