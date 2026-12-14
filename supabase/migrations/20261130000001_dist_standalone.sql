-- Distributsiya = a STANDALONE section (like Zavod / prod_*), no retail data underneath.
-- Own catalog (dist_products, groups, price types + prices), own warehouses and stock
-- (dist_stock + append-only dist_stock_moves, weighted average cost), stock documents
-- (receipt / supplier return / transfer / write-off / count / opening), own clients
-- (dist_clients), orders posted at SHIPMENT (stock out + client debt, like SD), a client
-- ledger (debts, aging, statement), cashboxes + cash moves, payments with approval,
-- suppliers + supplier payments, visits, plans, reports.
--
-- The old retail-backed objects (dist_customer_profiles, dist_orders on customers /
-- product_sizes, dist_collections, dist_visits) only ever held test rows; they are dropped.
-- Kept: dist_staff, dist_territories, dist_reject_reasons, dist_client_categories,
-- dist_extra_statuses, dist_order_notes, dist_plans and their RPCs.

-- ── 0. Section gates: retail no longer switches on with distribution ───────────────
CREATE OR REPLACE FUNCTION public.retail_enabled()
RETURNS boolean
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
  SELECT COALESCE((
    SELECT CASE
             WHEN cf.id IS NOT NULL
               THEN cf.is_active AND (cf.expires_at IS NULL OR cf.expires_at > now())
             ELSE c.business_type IS DISTINCT FROM 'production'
           END
    FROM public.users u
    JOIN public.companies c ON c.id = u.company_id
    LEFT JOIN public.company_features cf
           ON cf.company_id = c.id
          AND cf.feature_key = 'retail'
    WHERE u.id = auth.uid()
  ), false)
$function$;

UPDATE public.feature_definitions
SET description = 'Alohida tizim: mahsulotlar, omborlar, mijozlar, agentlar, buyurtmalar, ekspeditorlar, kassa, qarzlar, hisobotlar',
    business_types = ARRAY['retail', 'production']::text[]
WHERE key = 'distribution';

-- ── 1. Drop the retail-backed objects ──────────────────────────────────────────────
DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT p.oid::regprocedure AS sig FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname LIKE 'dist\_%'
      AND p.proname NOT IN ('dist_enabled', 'dist_is_admin', 'dist_require', 'dist_save_staff', 'dist_save_staff_v2', 'dist_save_plan')
  LOOP
    EXECUTE 'DROP FUNCTION ' || r.sig || ' CASCADE';
  END LOOP;
END $$;

DROP TABLE IF EXISTS public.dist_collections CASCADE;
DROP TABLE IF EXISTS public.dist_visits CASCADE;
DROP TABLE IF EXISTS public.dist_order_history CASCADE;
DROP TABLE IF EXISTS public.dist_order_items CASCADE;
DROP TABLE IF EXISTS public.dist_orders CASCADE;
DROP TABLE IF EXISTS public.dist_customer_profiles CASCADE;

-- ── 2. Tables ─────────────────────────────────────────────────────────────────────
CREATE TABLE public.dist_counters (
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  kind text NOT NULL,
  last_no integer NOT NULL DEFAULT 0,
  PRIMARY KEY (company_id, kind)
);

CREATE TABLE public.dist_warehouses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 100),
  kind text NOT NULL DEFAULT 'main' CHECK (kind IN ('main', 'van')),
  staff_id uuid REFERENCES public.users(id) ON DELETE SET NULL,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX dist_warehouses_name_uq ON public.dist_warehouses (company_id, lower(btrim(name)));

CREATE TABLE public.dist_product_groups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 100),
  sort integer NOT NULL DEFAULT 0,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX dist_product_groups_name_uq ON public.dist_product_groups (company_id, lower(btrim(name)));

CREATE TABLE public.dist_products (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  group_id uuid REFERENCES public.dist_product_groups(id) ON DELETE SET NULL,
  code text CHECK (code IS NULL OR length(code) <= 50),
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 200),
  barcode text CHECK (barcode IS NULL OR length(barcode) <= 50),
  unit text NOT NULL DEFAULT 'dona' CHECK (unit IN ('dona', 'kg', 'l', 'm', 'blok', 'quti')),
  pack_qty numeric(14,3) NOT NULL DEFAULT 1 CHECK (pack_qty > 0),
  weight_kg numeric(14,3) NOT NULL DEFAULT 0 CHECK (weight_kg >= 0),
  min_stock numeric(14,3) NOT NULL DEFAULT 0 CHECK (min_stock >= 0),
  sort integer NOT NULL DEFAULT 0,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX dist_products_name_uq ON public.dist_products (company_id, lower(btrim(name)));
CREATE UNIQUE INDEX dist_products_code_uq ON public.dist_products (company_id, lower(code)) WHERE code IS NOT NULL;
CREATE INDEX dist_products_barcode_idx ON public.dist_products (company_id, barcode) WHERE barcode IS NOT NULL;

CREATE TABLE public.dist_price_types (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 100),
  kind text NOT NULL DEFAULT 'sale' CHECK (kind IN ('sale', 'purchase')),
  is_default boolean NOT NULL DEFAULT false,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX dist_price_types_name_uq ON public.dist_price_types (company_id, lower(btrim(name)));

CREATE TABLE public.dist_prices (
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  price_type_id uuid NOT NULL REFERENCES public.dist_price_types(id) ON DELETE CASCADE,
  product_id uuid NOT NULL REFERENCES public.dist_products(id) ON DELETE CASCADE,
  price numeric(14,2) NOT NULL CHECK (price >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (price_type_id, product_id)
);
CREATE INDEX dist_prices_product_idx ON public.dist_prices (product_id);

CREATE TABLE public.dist_suppliers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 200),
  phone text CHECK (phone IS NULL OR length(phone) <= 50),
  inn text CHECK (inn IS NULL OR length(inn) <= 20),
  address text CHECK (address IS NULL OR length(address) <= 300),
  note text CHECK (note IS NULL OR length(note) <= 500),
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX dist_suppliers_name_uq ON public.dist_suppliers (company_id, lower(btrim(name)));

CREATE TABLE public.dist_stock (
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  warehouse_id uuid NOT NULL REFERENCES public.dist_warehouses(id) ON DELETE CASCADE,
  product_id uuid NOT NULL REFERENCES public.dist_products(id) ON DELETE CASCADE,
  qty numeric(14,3) NOT NULL DEFAULT 0 CHECK (qty >= 0),
  avg_cost numeric(14,4) NOT NULL DEFAULT 0,
  PRIMARY KEY (warehouse_id, product_id)
);
CREATE INDEX dist_stock_company_idx ON public.dist_stock (company_id);

CREATE TABLE public.dist_stock_docs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  number integer NOT NULL,
  kind text NOT NULL CHECK (kind IN ('receipt', 'supplier_return', 'transfer', 'writeoff', 'count', 'opening')),
  doc_date date NOT NULL,
  warehouse_id uuid NOT NULL REFERENCES public.dist_warehouses(id),
  to_warehouse_id uuid REFERENCES public.dist_warehouses(id),
  supplier_id uuid REFERENCES public.dist_suppliers(id),
  total numeric(14,2) NOT NULL DEFAULT 0,
  note text CHECK (note IS NULL OR length(note) <= 500),
  status text NOT NULL DEFAULT 'posted' CHECK (status IN ('posted', 'cancelled')),
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  cancelled_by uuid,
  cancelled_at timestamptz
);
CREATE UNIQUE INDEX dist_stock_docs_no_uq ON public.dist_stock_docs (company_id, kind, number);
CREATE INDEX dist_stock_docs_date_idx ON public.dist_stock_docs (company_id, doc_date);

CREATE TABLE public.dist_stock_doc_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  doc_id uuid NOT NULL REFERENCES public.dist_stock_docs(id) ON DELETE CASCADE,
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  product_id uuid NOT NULL REFERENCES public.dist_products(id),
  qty numeric(14,3) NOT NULL,
  book_qty numeric(14,3),
  price numeric(14,2) NOT NULL DEFAULT 0,
  amount numeric(14,2) NOT NULL DEFAULT 0
);
CREATE INDEX dist_stock_doc_items_doc_idx ON public.dist_stock_doc_items (doc_id);

CREATE TABLE public.dist_clients (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  number integer NOT NULL,
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 200),
  legal_name text CHECK (legal_name IS NULL OR length(legal_name) <= 200),
  inn text CHECK (inn IS NULL OR length(inn) <= 20),
  phone text CHECK (phone IS NULL OR length(phone) <= 50),
  phone2 text CHECK (phone2 IS NULL OR length(phone2) <= 50),
  address text CHECK (address IS NULL OR length(address) <= 300),
  landmark text CHECK (landmark IS NULL OR length(landmark) <= 200),
  contact_person text CHECK (contact_person IS NULL OR length(contact_person) <= 100),
  territory_id uuid REFERENCES public.dist_territories(id) ON DELETE SET NULL,
  category_id uuid REFERENCES public.dist_client_categories(id) ON DELETE SET NULL,
  agent_id uuid REFERENCES public.users(id) ON DELETE SET NULL,
  expeditor_id uuid REFERENCES public.users(id) ON DELETE SET NULL,
  price_type_id uuid REFERENCES public.dist_price_types(id) ON DELETE SET NULL,
  credit_limit numeric(14,2) CHECK (credit_limit IS NULL OR credit_limit >= 0),
  payment_days integer CHECK (payment_days IS NULL OR payment_days BETWEEN 0 AND 365),
  visit_days integer[] NOT NULL DEFAULT '{}',
  visit_period_weeks integer NOT NULL DEFAULT 1 CHECK (visit_period_weeks BETWEEN 1 AND 8),
  lat numeric(10,7),
  lng numeric(10,7),
  note text CHECK (note IS NULL OR length(note) <= 500),
  is_active boolean NOT NULL DEFAULT true,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX dist_clients_no_uq ON public.dist_clients (company_id, number);
CREATE INDEX dist_clients_agent_idx ON public.dist_clients (company_id, agent_id);

CREATE TABLE public.dist_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  number integer NOT NULL,
  order_type text NOT NULL DEFAULT 'sale' CHECK (order_type IN ('sale', 'shelf_return')),
  status text NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'shipped', 'delivered', 'returned', 'cancelled')),
  client_id uuid NOT NULL REFERENCES public.dist_clients(id),
  agent_id uuid REFERENCES public.users(id) ON DELETE SET NULL,
  expeditor_id uuid REFERENCES public.users(id) ON DELETE SET NULL,
  warehouse_id uuid NOT NULL REFERENCES public.dist_warehouses(id),
  price_type_id uuid REFERENCES public.dist_price_types(id) ON DELETE SET NULL,
  order_date date NOT NULL DEFAULT ((now() AT TIME ZONE 'Asia/Tashkent')::date),
  ship_date date,
  total numeric(14,2) NOT NULL DEFAULT 0,
  paid_amount numeric(14,2) NOT NULL DEFAULT 0,
  note text CHECK (note IS NULL OR length(note) <= 500),
  note_id uuid REFERENCES public.dist_order_notes(id) ON DELETE SET NULL,
  extra_status_id uuid REFERENCES public.dist_extra_statuses(id) ON DELETE SET NULL,
  source_order_id uuid REFERENCES public.dist_orders(id) ON DELETE SET NULL,
  cancel_reason text,
  shipped_at timestamptz,
  delivered_at timestamptz,
  cancelled_at timestamptz,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX dist_orders_no_uq ON public.dist_orders (company_id, number);
CREATE INDEX dist_orders_client_idx ON public.dist_orders (client_id);
CREATE INDEX dist_orders_status_idx ON public.dist_orders (company_id, status);
CREATE INDEX dist_orders_source_idx ON public.dist_orders (source_order_id) WHERE source_order_id IS NOT NULL;

CREATE TABLE public.dist_order_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES public.dist_orders(id) ON DELETE CASCADE,
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  product_id uuid NOT NULL REFERENCES public.dist_products(id),
  qty numeric(14,3) NOT NULL CHECK (qty > 0),
  ordered_qty numeric(14,3) NOT NULL,
  return_qty numeric(14,3) NOT NULL DEFAULT 0,
  price numeric(14,2) NOT NULL CHECK (price >= 0),
  amount numeric(14,2) NOT NULL DEFAULT 0,
  cost numeric(14,4) NOT NULL DEFAULT 0,
  CHECK (return_qty <= qty)
);
CREATE INDEX dist_order_items_order_idx ON public.dist_order_items (order_id);
CREATE INDEX dist_order_items_product_idx ON public.dist_order_items (product_id);

CREATE TABLE public.dist_order_history (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES public.dist_orders(id) ON DELETE CASCADE,
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  user_id uuid,
  action text NOT NULL,
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX dist_order_history_order_idx ON public.dist_order_history (order_id, created_at);

CREATE TABLE public.dist_stock_moves (
  id bigserial PRIMARY KEY,
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  warehouse_id uuid NOT NULL REFERENCES public.dist_warehouses(id) ON DELETE CASCADE,
  product_id uuid NOT NULL REFERENCES public.dist_products(id) ON DELETE CASCADE,
  move_date date NOT NULL,
  qty numeric(14,3) NOT NULL,
  cost numeric(14,4) NOT NULL DEFAULT 0,
  kind text NOT NULL,
  doc_type text NOT NULL,
  doc_id uuid,
  doc_number integer,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX dist_stock_moves_wh_idx ON public.dist_stock_moves (company_id, warehouse_id, product_id, move_date);
CREATE INDEX dist_stock_moves_doc_idx ON public.dist_stock_moves (doc_id);

CREATE TABLE public.dist_cashboxes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 100),
  kind text NOT NULL DEFAULT 'cash' CHECK (kind IN ('cash', 'card', 'bank')),
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX dist_cashboxes_name_uq ON public.dist_cashboxes (company_id, lower(btrim(name)));

CREATE TABLE public.dist_payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  number integer NOT NULL,
  client_id uuid NOT NULL REFERENCES public.dist_clients(id),
  order_id uuid REFERENCES public.dist_orders(id) ON DELETE SET NULL,
  cashbox_id uuid REFERENCES public.dist_cashboxes(id),
  amount numeric(14,2) NOT NULL CHECK (amount > 0),
  method text NOT NULL DEFAULT 'cash' CHECK (method IN ('cash', 'card', 'transfer')),
  pay_date date NOT NULL,
  collector_id uuid REFERENCES public.users(id) ON DELETE SET NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled')),
  note text CHECK (note IS NULL OR length(note) <= 500),
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_by uuid,
  decided_at timestamptz
);
CREATE UNIQUE INDEX dist_payments_no_uq ON public.dist_payments (company_id, number);
CREATE INDEX dist_payments_client_idx ON public.dist_payments (client_id);
CREATE INDEX dist_payments_status_idx ON public.dist_payments (company_id, status, pay_date);

CREATE TABLE public.dist_client_ledger (
  id bigserial PRIMARY KEY,
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  client_id uuid NOT NULL REFERENCES public.dist_clients(id) ON DELETE CASCADE,
  entry_date date NOT NULL,
  kind text NOT NULL CHECK (kind IN ('opening', 'shipment', 'return', 'payment', 'reversal', 'adjust')),
  amount numeric(14,2) NOT NULL,          -- + increases the client's debt, - decreases it
  order_id uuid REFERENCES public.dist_orders(id) ON DELETE SET NULL,
  payment_id uuid REFERENCES public.dist_payments(id) ON DELETE SET NULL,
  note text,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX dist_client_ledger_client_idx ON public.dist_client_ledger (client_id, entry_date);
CREATE INDEX dist_client_ledger_order_idx ON public.dist_client_ledger (order_id) WHERE order_id IS NOT NULL;

CREATE TABLE public.dist_cash_moves (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  cashbox_id uuid NOT NULL REFERENCES public.dist_cashboxes(id),
  move_date date NOT NULL,
  amount numeric(14,2) NOT NULL CHECK (amount <> 0),   -- + into the cashbox, - out of it
  kind text NOT NULL CHECK (kind IN ('client_payment', 'payment_cancel', 'supplier_payment', 'expense', 'income', 'transfer')),
  category text CHECK (category IS NULL OR length(category) <= 100),
  payment_id uuid REFERENCES public.dist_payments(id) ON DELETE SET NULL,
  supplier_id uuid REFERENCES public.dist_suppliers(id) ON DELETE SET NULL,
  pair_id uuid,
  note text CHECK (note IS NULL OR length(note) <= 500),
  is_cancelled boolean NOT NULL DEFAULT false,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX dist_cash_moves_box_idx ON public.dist_cash_moves (company_id, cashbox_id, move_date);

CREATE TABLE public.dist_visits (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  client_id uuid NOT NULL REFERENCES public.dist_clients(id) ON DELETE CASCADE,
  agent_id uuid REFERENCES public.users(id) ON DELETE SET NULL,
  visit_date date NOT NULL,
  result text NOT NULL CHECK (result IN ('order', 'no_order', 'closed')),
  reason_id uuid REFERENCES public.dist_reject_reasons(id) ON DELETE SET NULL,
  order_id uuid REFERENCES public.dist_orders(id) ON DELETE SET NULL,
  note text CHECK (note IS NULL OR length(note) <= 500),
  lat numeric(10,7),
  lng numeric(10,7),
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX dist_visits_idx ON public.dist_visits (company_id, visit_date);
CREATE INDEX dist_visits_client_idx ON public.dist_visits (client_id);

-- RLS: read inside the firm, every write through the SECURITY DEFINER RPCs below.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['dist_counters', 'dist_warehouses', 'dist_product_groups', 'dist_products', 'dist_price_types', 'dist_prices',
    'dist_suppliers', 'dist_stock', 'dist_stock_docs', 'dist_stock_doc_items', 'dist_clients', 'dist_orders', 'dist_order_items',
    'dist_order_history', 'dist_stock_moves', 'dist_cashboxes', 'dist_payments', 'dist_client_ledger', 'dist_cash_moves', 'dist_visits']
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', t || '_select', t);
    EXECUTE format('CREATE POLICY %I ON public.%I FOR SELECT TO authenticated USING (company_id = public.get_company_id())', t || '_select', t);
    EXECUTE format('REVOKE ALL ON public.%I FROM anon', t);
    EXECUTE format('REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.%I FROM authenticated', t);
    EXECUTE format('GRANT SELECT ON public.%I TO authenticated', t);
  END LOOP;
END $$;
REVOKE SELECT ON public.dist_counters FROM authenticated;

-- ── 3. Internal helpers (not callable by clients) ──────────────────────────────────
CREATE OR REPLACE FUNCTION public.dist_admin_require()
RETURNS uuid
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE v uuid := public.dist_require();
BEGIN
  IF NOT public.dist_is_admin() THEN RAISE EXCEPTION 'forbidden'; END IF;
  RETURN v;
END;
$$;

CREATE OR REPLACE FUNCTION public.dist_next_no(p_company uuid, p_kind text)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE v integer;
BEGIN
  INSERT INTO public.dist_counters (company_id, kind, last_no) VALUES (p_company, p_kind, 1)
  ON CONFLICT (company_id, kind) DO UPDATE SET last_no = public.dist_counters.last_no + 1
  RETURNING last_no INTO v;
  RETURN v;
END;
$$;

CREATE OR REPLACE FUNCTION public.dist_today()
RETURNS date
LANGUAGE sql
STABLE
AS $$ SELECT (now() AT TIME ZONE 'Asia/Tashkent')::date $$;

CREATE OR REPLACE FUNCTION public.dist_check_date(p_date date)
RETURNS date
LANGUAGE plpgsql
STABLE
AS $$
BEGIN
  IF p_date IS NULL THEN RETURN public.dist_today(); END IF;
  IF p_date < public.dist_today() - 366 OR p_date > public.dist_today() + 366 THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'date';
  END IF;
  RETURN p_date;
END;
$$;

CREATE OR REPLACE FUNCTION public.dist_log(p_order uuid, p_company uuid, p_action text, p_details jsonb DEFAULT '{}'::jsonb)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  INSERT INTO public.dist_order_history (order_id, company_id, user_id, action, details)
  VALUES (p_order, p_company, auth.uid(), p_action, COALESCE(p_details, '{}'::jsonb));
$$;

-- Stock in: weighted average cost.
CREATE OR REPLACE FUNCTION public.dist_stock_in(p_company uuid, p_wh uuid, p_product uuid, p_qty numeric, p_cost numeric,
  p_date date, p_kind text, p_doc_type text, p_doc_id uuid, p_doc_no integer)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF p_qty IS NULL OR p_qty <= 0 THEN RETURN; END IF;
  INSERT INTO public.dist_stock AS s (company_id, warehouse_id, product_id, qty, avg_cost)
  VALUES (p_company, p_wh, p_product, p_qty, COALESCE(p_cost, 0))
  ON CONFLICT (warehouse_id, product_id) DO UPDATE SET
    avg_cost = CASE WHEN GREATEST(s.qty, 0) + EXCLUDED.qty > 0
                    THEN round((GREATEST(s.qty, 0) * s.avg_cost + EXCLUDED.qty * EXCLUDED.avg_cost) / (GREATEST(s.qty, 0) + EXCLUDED.qty), 4)
                    ELSE EXCLUDED.avg_cost END,
    qty = s.qty + EXCLUDED.qty;
  INSERT INTO public.dist_stock_moves (company_id, warehouse_id, product_id, move_date, qty, cost, kind, doc_type, doc_id, doc_number, created_by)
  VALUES (p_company, p_wh, p_product, p_date, p_qty, COALESCE(p_cost, 0), p_kind, p_doc_type, p_doc_id, p_doc_no, auth.uid());
END;
$$;

-- Stock out at the average cost; returns that unit cost.
CREATE OR REPLACE FUNCTION public.dist_stock_out(p_company uuid, p_wh uuid, p_product uuid, p_qty numeric,
  p_date date, p_kind text, p_doc_type text, p_doc_id uuid, p_doc_no integer)
RETURNS numeric
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_s public.dist_stock%ROWTYPE;
BEGIN
  IF p_qty IS NULL OR p_qty <= 0 THEN RETURN 0; END IF;
  SELECT * INTO v_s FROM public.dist_stock WHERE warehouse_id = p_wh AND product_id = p_product FOR UPDATE;
  IF NOT FOUND OR v_s.qty < p_qty THEN
    RAISE EXCEPTION 'insufficient_stock' USING DETAIL = jsonb_build_object(
      'name', (SELECT name FROM public.dist_products WHERE id = p_product),
      'available', COALESCE(v_s.qty, 0), 'need', p_qty)::text;
  END IF;
  UPDATE public.dist_stock SET qty = qty - p_qty WHERE warehouse_id = p_wh AND product_id = p_product;
  INSERT INTO public.dist_stock_moves (company_id, warehouse_id, product_id, move_date, qty, cost, kind, doc_type, doc_id, doc_number, created_by)
  VALUES (p_company, p_wh, p_product, p_date, -p_qty, v_s.avg_cost, p_kind, p_doc_type, p_doc_id, p_doc_no, auth.uid());
  RETURN v_s.avg_cost;
END;
$$;

-- Reserved by NEW sale orders (shipped ones already left the warehouse).
CREATE OR REPLACE FUNCTION public.dist_reserved(p_wh uuid, p_product uuid, p_exclude uuid DEFAULT NULL)
RETURNS numeric
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT COALESCE(sum(i.qty - i.return_qty), 0)
  FROM public.dist_order_items i JOIN public.dist_orders o ON o.id = i.order_id
  WHERE o.warehouse_id = p_wh AND i.product_id = p_product AND o.status = 'new' AND o.order_type = 'sale'
    AND (p_exclude IS NULL OR o.id <> p_exclude)
$$;

CREATE OR REPLACE FUNCTION public.dist_client_debt(p_client uuid)
RETURNS numeric
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$ SELECT COALESCE(sum(amount), 0) FROM public.dist_client_ledger WHERE client_id = p_client $$;

-- Order -> stock moves + client debt (on shipment).
CREATE OR REPLACE FUNCTION public.dist_order_post(p_order uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_o public.dist_orders%ROWTYPE;
  v_i public.dist_order_items%ROWTYPE;
  v_q numeric;
  v_cost numeric;
  v_total numeric := 0;
BEGIN
  SELECT * INTO v_o FROM public.dist_orders WHERE id = p_order FOR UPDATE;
  FOR v_i IN SELECT * FROM public.dist_order_items WHERE order_id = p_order ORDER BY id LOOP
    v_q := v_i.qty - v_i.return_qty;
    IF v_o.order_type = 'sale' THEN
      v_cost := public.dist_stock_out(v_o.company_id, v_o.warehouse_id, v_i.product_id, v_q, v_o.ship_date, 'sale', 'order', v_o.id, v_o.number);
    ELSE
      v_cost := COALESCE(NULLIF(v_i.cost, 0),
        (SELECT avg_cost FROM public.dist_stock WHERE warehouse_id = v_o.warehouse_id AND product_id = v_i.product_id), 0);
      PERFORM public.dist_stock_in(v_o.company_id, v_o.warehouse_id, v_i.product_id, v_q, v_cost, v_o.ship_date, 'return', 'order', v_o.id, v_o.number);
    END IF;
    UPDATE public.dist_order_items SET cost = COALESCE(v_cost, 0), amount = round(v_q * price, 2) WHERE id = v_i.id;
    v_total := v_total + round(v_q * v_i.price, 2);
  END LOOP;
  UPDATE public.dist_orders SET total = v_total WHERE id = p_order;
  IF v_total <> 0 THEN
    INSERT INTO public.dist_client_ledger (company_id, client_id, entry_date, kind, amount, order_id, created_by)
    VALUES (v_o.company_id, v_o.client_id, v_o.ship_date,
            CASE WHEN v_o.order_type = 'sale' THEN 'shipment' ELSE 'return' END,
            CASE WHEN v_o.order_type = 'sale' THEN v_total ELSE -v_total END, v_o.id, auth.uid());
  END IF;
END;
$$;

-- Undo everything an order posted (stock back, debt back).
CREATE OR REPLACE FUNCTION public.dist_order_unpost(p_order uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_o public.dist_orders%ROWTYPE;
  r record;
  v_net numeric;
BEGIN
  SELECT * INTO v_o FROM public.dist_orders WHERE id = p_order FOR UPDATE;
  FOR r IN
    SELECT warehouse_id, product_id, sum(qty) q, CASE WHEN sum(qty) <> 0 THEN sum(qty * cost) / sum(qty) ELSE 0 END c
    FROM public.dist_stock_moves WHERE doc_type = 'order' AND doc_id = p_order GROUP BY warehouse_id, product_id
  LOOP
    IF r.q < 0 THEN
      PERFORM public.dist_stock_in(v_o.company_id, r.warehouse_id, r.product_id, -r.q, r.c, COALESCE(v_o.ship_date, public.dist_today()), 'sale_undo', 'order', v_o.id, v_o.number);
    ELSIF r.q > 0 THEN
      PERFORM public.dist_stock_out(v_o.company_id, r.warehouse_id, r.product_id, r.q, COALESCE(v_o.ship_date, public.dist_today()), 'return_undo', 'order', v_o.id, v_o.number);
    END IF;
  END LOOP;
  SELECT COALESCE(sum(amount), 0) INTO v_net FROM public.dist_client_ledger
  WHERE order_id = p_order AND kind IN ('shipment', 'return', 'reversal');
  IF v_net <> 0 THEN
    INSERT INTO public.dist_client_ledger (company_id, client_id, entry_date, kind, amount, order_id, note, created_by)
    VALUES (v_o.company_id, v_o.client_id, COALESCE(v_o.ship_date, public.dist_today()), 'reversal', -v_net, v_o.id, 'order #' || v_o.number, auth.uid());
  END IF;
END;
$$;

DO $$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY['dist_admin_require()', 'dist_next_no(uuid,text)', 'dist_log(uuid,uuid,text,jsonb)',
    'dist_stock_in(uuid,uuid,uuid,numeric,numeric,date,text,text,uuid,integer)',
    'dist_stock_out(uuid,uuid,uuid,numeric,date,text,text,uuid,integer)',
    'dist_order_post(uuid)', 'dist_order_unpost(uuid)']
  LOOP
    EXECUTE 'REVOKE ALL ON FUNCTION public.' || f || ' FROM PUBLIC, anon, authenticated';
  END LOOP;
END $$;

-- ── 4. References / catalog ────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.dist_save_reference(p_kind text, p_id uuid, p_name text, p_is_active boolean)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid := public.dist_admin_require();
  v_table text;
  v_id uuid;
  v_name text := NULLIF(btrim(COALESCE(p_name, '')), '');
BEGIN
  v_table := CASE p_kind
    WHEN 'territory' THEN 'dist_territories'
    WHEN 'reject_reason' THEN 'dist_reject_reasons'
    WHEN 'client_category' THEN 'dist_client_categories'
    WHEN 'extra_status' THEN 'dist_extra_statuses'
    WHEN 'order_note' THEN 'dist_order_notes'
    WHEN 'product_group' THEN 'dist_product_groups'
  END;
  IF v_table IS NULL OR v_name IS NULL OR length(v_name) > 100 THEN RAISE EXCEPTION 'invalid_input'; END IF;
  BEGIN
    IF p_id IS NULL THEN
      EXECUTE format('INSERT INTO public.%I (company_id, name, is_active) VALUES ($1, $2, COALESCE($3, true)) RETURNING id', v_table)
        INTO v_id USING v_company_id, v_name, p_is_active;
    ELSE
      EXECUTE format('UPDATE public.%I SET name = $2, is_active = COALESCE($3, is_active) WHERE id = $4 AND company_id = $1 RETURNING id', v_table)
        INTO v_id USING v_company_id, v_name, p_is_active, p_id;
      IF v_id IS NULL THEN RAISE EXCEPTION 'not_found'; END IF;
    END IF;
  EXCEPTION WHEN unique_violation THEN RAISE EXCEPTION 'duplicate_name';
  END;
  RETURN v_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.dist_save_warehouse(p_id uuid, p_data jsonb)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid := public.dist_admin_require();
  v_id uuid;
  v_name text := NULLIF(btrim(COALESCE(p_data->>'name', '')), '');
  v_kind text := COALESCE(NULLIF(p_data->>'kind', ''), 'main');
  v_staff uuid := NULLIF(p_data->>'staff_id', '')::uuid;
BEGIN
  IF v_name IS NULL OR v_kind NOT IN ('main', 'van') THEN RAISE EXCEPTION 'invalid_input'; END IF;
  IF v_staff IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.users WHERE id = v_staff AND company_id = v_company_id) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'staff';
  END IF;
  BEGIN
    IF p_id IS NULL THEN
      INSERT INTO public.dist_warehouses (company_id, name, kind, staff_id, is_active)
      VALUES (v_company_id, v_name, v_kind, v_staff, COALESCE((p_data->>'is_active')::boolean, true)) RETURNING id INTO v_id;
    ELSE
      UPDATE public.dist_warehouses SET name = v_name, kind = v_kind, staff_id = v_staff,
        is_active = COALESCE((p_data->>'is_active')::boolean, is_active)
      WHERE id = p_id AND company_id = v_company_id RETURNING id INTO v_id;
      IF v_id IS NULL THEN RAISE EXCEPTION 'not_found'; END IF;
    END IF;
  EXCEPTION WHEN unique_violation THEN RAISE EXCEPTION 'duplicate_name';
  END;
  RETURN v_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.dist_save_cashbox(p_id uuid, p_data jsonb)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid := public.dist_admin_require();
  v_id uuid;
  v_name text := NULLIF(btrim(COALESCE(p_data->>'name', '')), '');
  v_kind text := COALESCE(NULLIF(p_data->>'kind', ''), 'cash');
BEGIN
  IF v_name IS NULL OR v_kind NOT IN ('cash', 'card', 'bank') THEN RAISE EXCEPTION 'invalid_input'; END IF;
  BEGIN
    IF p_id IS NULL THEN
      INSERT INTO public.dist_cashboxes (company_id, name, kind, is_active)
      VALUES (v_company_id, v_name, v_kind, COALESCE((p_data->>'is_active')::boolean, true)) RETURNING id INTO v_id;
    ELSE
      UPDATE public.dist_cashboxes SET name = v_name, kind = v_kind, is_active = COALESCE((p_data->>'is_active')::boolean, is_active)
      WHERE id = p_id AND company_id = v_company_id RETURNING id INTO v_id;
      IF v_id IS NULL THEN RAISE EXCEPTION 'not_found'; END IF;
    END IF;
  EXCEPTION WHEN unique_violation THEN RAISE EXCEPTION 'duplicate_name';
  END;
  RETURN v_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.dist_save_supplier(p_id uuid, p_data jsonb)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid := public.dist_admin_require();
  v_id uuid;
  v_name text := NULLIF(btrim(COALESCE(p_data->>'name', '')), '');
BEGIN
  IF v_name IS NULL THEN RAISE EXCEPTION 'invalid_input'; END IF;
  BEGIN
    IF p_id IS NULL THEN
      INSERT INTO public.dist_suppliers (company_id, name, phone, inn, address, note, is_active)
      VALUES (v_company_id, v_name, NULLIF(btrim(p_data->>'phone'), ''), NULLIF(btrim(p_data->>'inn'), ''), NULLIF(btrim(p_data->>'address'), ''),
              NULLIF(btrim(p_data->>'note'), ''), COALESCE((p_data->>'is_active')::boolean, true)) RETURNING id INTO v_id;
    ELSE
      UPDATE public.dist_suppliers SET name = v_name, phone = NULLIF(btrim(p_data->>'phone'), ''), inn = NULLIF(btrim(p_data->>'inn'), ''),
        address = NULLIF(btrim(p_data->>'address'), ''), note = NULLIF(btrim(p_data->>'note'), ''),
        is_active = COALESCE((p_data->>'is_active')::boolean, is_active)
      WHERE id = p_id AND company_id = v_company_id RETURNING id INTO v_id;
      IF v_id IS NULL THEN RAISE EXCEPTION 'not_found'; END IF;
    END IF;
  EXCEPTION WHEN unique_violation THEN RAISE EXCEPTION 'duplicate_name';
  END;
  RETURN v_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.dist_save_price_type(p_id uuid, p_data jsonb)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid := public.dist_admin_require();
  v_id uuid;
  v_name text := NULLIF(btrim(COALESCE(p_data->>'name', '')), '');
  v_kind text := COALESCE(NULLIF(p_data->>'kind', ''), 'sale');
  v_default boolean := COALESCE((p_data->>'is_default')::boolean, false);
BEGIN
  IF v_name IS NULL OR v_kind NOT IN ('sale', 'purchase') THEN RAISE EXCEPTION 'invalid_input'; END IF;
  BEGIN
    IF p_id IS NULL THEN
      INSERT INTO public.dist_price_types (company_id, name, kind, is_default, is_active)
      VALUES (v_company_id, v_name, v_kind, v_default, COALESCE((p_data->>'is_active')::boolean, true)) RETURNING id INTO v_id;
    ELSE
      UPDATE public.dist_price_types SET name = v_name, kind = v_kind, is_default = v_default,
        is_active = COALESCE((p_data->>'is_active')::boolean, is_active)
      WHERE id = p_id AND company_id = v_company_id RETURNING id INTO v_id;
      IF v_id IS NULL THEN RAISE EXCEPTION 'not_found'; END IF;
    END IF;
  EXCEPTION WHEN unique_violation THEN RAISE EXCEPTION 'duplicate_name';
  END;
  -- One default per kind.
  IF v_default THEN
    UPDATE public.dist_price_types SET is_default = false WHERE company_id = v_company_id AND kind = v_kind AND id <> v_id AND is_default;
  END IF;
  RETURN v_id;
END;
$$;

-- p_data: name, code, barcode, group_id, unit, pack_qty, weight_kg, min_stock, sort, is_active, prices {price_type_id: price|null}
CREATE OR REPLACE FUNCTION public.dist_save_product(p_id uuid, p_data jsonb)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid := public.dist_admin_require();
  v_id uuid;
  v_name text := NULLIF(btrim(COALESCE(p_data->>'name', '')), '');
  v_group uuid := NULLIF(p_data->>'group_id', '')::uuid;
  v_unit text := COALESCE(NULLIF(p_data->>'unit', ''), 'dona');
  v_k text;
  v_v jsonb;
BEGIN
  IF v_name IS NULL THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'name'; END IF;
  IF v_group IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.dist_product_groups WHERE id = v_group AND company_id = v_company_id) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'group';
  END IF;
  BEGIN
    IF p_id IS NULL THEN
      INSERT INTO public.dist_products (company_id, group_id, code, name, barcode, unit, pack_qty, weight_kg, min_stock, sort, is_active)
      VALUES (v_company_id, v_group, NULLIF(btrim(p_data->>'code'), ''), v_name, NULLIF(btrim(p_data->>'barcode'), ''), v_unit,
              COALESCE(NULLIF(p_data->>'pack_qty', '')::numeric, 1), COALESCE(NULLIF(p_data->>'weight_kg', '')::numeric, 0),
              COALESCE(NULLIF(p_data->>'min_stock', '')::numeric, 0), COALESCE(NULLIF(p_data->>'sort', '')::integer, 0),
              COALESCE((p_data->>'is_active')::boolean, true))
      RETURNING id INTO v_id;
    ELSE
      UPDATE public.dist_products SET group_id = v_group, code = NULLIF(btrim(p_data->>'code'), ''), name = v_name,
        barcode = NULLIF(btrim(p_data->>'barcode'), ''), unit = v_unit,
        pack_qty = COALESCE(NULLIF(p_data->>'pack_qty', '')::numeric, pack_qty),
        weight_kg = COALESCE(NULLIF(p_data->>'weight_kg', '')::numeric, weight_kg),
        min_stock = COALESCE(NULLIF(p_data->>'min_stock', '')::numeric, min_stock),
        sort = COALESCE(NULLIF(p_data->>'sort', '')::integer, sort),
        is_active = COALESCE((p_data->>'is_active')::boolean, is_active)
      WHERE id = p_id AND company_id = v_company_id RETURNING id INTO v_id;
      IF v_id IS NULL THEN RAISE EXCEPTION 'not_found'; END IF;
    END IF;
  EXCEPTION WHEN unique_violation THEN RAISE EXCEPTION 'duplicate_name';
  END;
  IF jsonb_typeof(p_data->'prices') = 'object' THEN
    FOR v_k, v_v IN SELECT * FROM jsonb_each(p_data->'prices') LOOP
      IF NOT EXISTS (SELECT 1 FROM public.dist_price_types WHERE id = v_k::uuid AND company_id = v_company_id) THEN
        RAISE EXCEPTION 'invalid_input' USING DETAIL = 'price_type';
      END IF;
      IF v_v IS NULL OR jsonb_typeof(v_v) = 'null' OR btrim(v_v #>> '{}') = '' THEN
        DELETE FROM public.dist_prices WHERE price_type_id = v_k::uuid AND product_id = v_id;
      ELSE
        INSERT INTO public.dist_prices (company_id, price_type_id, product_id, price)
        VALUES (v_company_id, v_k::uuid, v_id, round((v_v #>> '{}')::numeric, 2))
        ON CONFLICT (price_type_id, product_id) DO UPDATE SET price = EXCLUDED.price, updated_at = now();
      END IF;
    END LOOP;
  END IF;
  RETURN v_id;
END;
$$;

-- p_rows: [{product_id, price|null}]
CREATE OR REPLACE FUNCTION public.dist_set_prices(p_price_type_id uuid, p_rows jsonb)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid := public.dist_admin_require();
  v_r jsonb;
  v_n integer := 0;
  v_p uuid;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.dist_price_types WHERE id = p_price_type_id AND company_id = v_company_id) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'price_type';
  END IF;
  IF jsonb_typeof(p_rows) <> 'array' THEN RAISE EXCEPTION 'invalid_input'; END IF;
  FOR v_r IN SELECT * FROM jsonb_array_elements(p_rows) LOOP
    v_p := NULLIF(v_r->>'product_id', '')::uuid;
    IF NOT EXISTS (SELECT 1 FROM public.dist_products WHERE id = v_p AND company_id = v_company_id) THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'product';
    END IF;
    IF NULLIF(v_r->>'price', '') IS NULL THEN
      DELETE FROM public.dist_prices WHERE price_type_id = p_price_type_id AND product_id = v_p;
    ELSE
      IF (v_r->>'price')::numeric < 0 THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'price'; END IF;
      INSERT INTO public.dist_prices (company_id, price_type_id, product_id, price)
      VALUES (v_company_id, p_price_type_id, v_p, round((v_r->>'price')::numeric, 2))
      ON CONFLICT (price_type_id, product_id) DO UPDATE SET price = EXCLUDED.price, updated_at = now();
    END IF;
    v_n := v_n + 1;
  END LOOP;
  RETURN v_n;
END;
$$;

-- p_rows: [{name, code, barcode, group, unit, pack_qty, weight_kg, sale_price, purchase_price}]
-- Matches by code, then by name; groups are created by name; prices go to the default sale / purchase price types.
CREATE OR REPLACE FUNCTION public.dist_import_products(p_rows jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid := public.dist_admin_require();
  v_r jsonb;
  v_id uuid;
  v_group uuid;
  v_gname text;
  v_name text;
  v_code text;
  v_sale uuid;
  v_buy uuid;
  v_created integer := 0;
  v_updated integer := 0;
  v_skipped jsonb := '[]'::jsonb;
  v_unit text;
BEGIN
  IF jsonb_typeof(p_rows) <> 'array' OR jsonb_array_length(p_rows) > 5000 THEN RAISE EXCEPTION 'invalid_input'; END IF;
  SELECT id INTO v_sale FROM public.dist_price_types WHERE company_id = v_company_id AND kind = 'sale' AND is_active ORDER BY is_default DESC, created_at LIMIT 1;
  SELECT id INTO v_buy FROM public.dist_price_types WHERE company_id = v_company_id AND kind = 'purchase' AND is_active ORDER BY is_default DESC, created_at LIMIT 1;
  FOR v_r IN SELECT * FROM jsonb_array_elements(p_rows) LOOP
    v_name := NULLIF(btrim(COALESCE(v_r->>'name', '')), '');
    v_code := NULLIF(btrim(COALESCE(v_r->>'code', '')), '');
    IF v_name IS NULL OR length(v_name) > 200 THEN
      v_skipped := v_skipped || jsonb_build_object('row', v_r, 'reason', 'name');
      CONTINUE;
    END IF;
    v_unit := lower(COALESCE(NULLIF(btrim(v_r->>'unit'), ''), 'dona'));
    IF v_unit NOT IN ('dona', 'kg', 'l', 'm', 'blok', 'quti') THEN v_unit := 'dona'; END IF;
    v_group := NULL;
    v_gname := NULLIF(btrim(COALESCE(v_r->>'group', '')), '');
    IF v_gname IS NOT NULL THEN
      SELECT id INTO v_group FROM public.dist_product_groups WHERE company_id = v_company_id AND lower(btrim(name)) = lower(v_gname);
      IF v_group IS NULL THEN
        INSERT INTO public.dist_product_groups (company_id, name) VALUES (v_company_id, left(v_gname, 100)) RETURNING id INTO v_group;
      END IF;
    END IF;
    v_id := NULL;
    IF v_code IS NOT NULL THEN SELECT id INTO v_id FROM public.dist_products WHERE company_id = v_company_id AND lower(code) = lower(v_code); END IF;
    IF v_id IS NULL THEN SELECT id INTO v_id FROM public.dist_products WHERE company_id = v_company_id AND lower(btrim(name)) = lower(v_name); END IF;
    BEGIN
      IF v_id IS NULL THEN
        INSERT INTO public.dist_products (company_id, group_id, code, name, barcode, unit, pack_qty, weight_kg)
        VALUES (v_company_id, v_group, v_code, v_name, NULLIF(btrim(v_r->>'barcode'), ''), v_unit,
                COALESCE(NULLIF(v_r->>'pack_qty', '')::numeric, 1), COALESCE(NULLIF(v_r->>'weight_kg', '')::numeric, 0))
        RETURNING id INTO v_id;
        v_created := v_created + 1;
      ELSE
        UPDATE public.dist_products SET name = v_name, code = COALESCE(v_code, code), group_id = COALESCE(v_group, group_id),
          barcode = COALESCE(NULLIF(btrim(v_r->>'barcode'), ''), barcode), unit = v_unit,
          pack_qty = COALESCE(NULLIF(v_r->>'pack_qty', '')::numeric, pack_qty),
          weight_kg = COALESCE(NULLIF(v_r->>'weight_kg', '')::numeric, weight_kg)
        WHERE id = v_id;
        v_updated := v_updated + 1;
      END IF;
    EXCEPTION WHEN unique_violation OR check_violation OR invalid_text_representation THEN
      v_skipped := v_skipped || jsonb_build_object('row', v_r, 'reason', 'duplicate');
      CONTINUE;
    END;
    BEGIN
      IF v_sale IS NOT NULL AND NULLIF(v_r->>'sale_price', '') IS NOT NULL THEN
        INSERT INTO public.dist_prices (company_id, price_type_id, product_id, price) VALUES (v_company_id, v_sale, v_id, round((v_r->>'sale_price')::numeric, 2))
        ON CONFLICT (price_type_id, product_id) DO UPDATE SET price = EXCLUDED.price, updated_at = now();
      END IF;
      IF v_buy IS NOT NULL AND NULLIF(v_r->>'purchase_price', '') IS NOT NULL THEN
        INSERT INTO public.dist_prices (company_id, price_type_id, product_id, price) VALUES (v_company_id, v_buy, v_id, round((v_r->>'purchase_price')::numeric, 2))
        ON CONFLICT (price_type_id, product_id) DO UPDATE SET price = EXCLUDED.price, updated_at = now();
      END IF;
    EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range OR check_violation THEN
      v_skipped := v_skipped || jsonb_build_object('row', v_r, 'reason', 'price');
    END;
  END LOOP;
  RETURN jsonb_build_object('created', v_created, 'updated', v_updated, 'skipped', v_skipped);
END;
$$;

-- ── 5. Clients ─────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.dist_save_client(p_id uuid, p_data jsonb)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid := public.dist_require();
  v_admin boolean := public.dist_is_admin();
  v_c public.dist_clients%ROWTYPE;
  v_name text := NULLIF(btrim(COALESCE(p_data->>'name', '')), '');
  v_agent uuid;
  v_days integer[];
  v_id uuid;
BEGIN
  IF v_name IS NULL THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'name'; END IF;
  IF p_id IS NOT NULL THEN
    SELECT * INTO v_c FROM public.dist_clients WHERE id = p_id AND company_id = v_company_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'not_found'; END IF;
    -- An agent edits only his own clients.
    IF NOT v_admin AND v_c.agent_id IS DISTINCT FROM auth.uid() THEN RAISE EXCEPTION 'forbidden'; END IF;
  END IF;
  v_agent := CASE WHEN p_data ? 'agent_id' THEN NULLIF(p_data->>'agent_id', '')::uuid ELSE v_c.agent_id END;
  -- A non-admin agent always owns his clients; other staff (expeditors...) keep the current agent.
  IF NOT v_admin THEN
    v_agent := COALESCE(v_c.agent_id,
      (SELECT user_id FROM public.dist_staff WHERE user_id = auth.uid() AND company_id = v_company_id AND is_agent));
  END IF;
  IF v_agent IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.dist_staff WHERE user_id = v_agent AND company_id = v_company_id AND is_agent) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'agent';
  END IF;
  IF NULLIF(p_data->>'expeditor_id', '') IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.dist_staff WHERE user_id = (p_data->>'expeditor_id')::uuid AND company_id = v_company_id AND is_expeditor) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'expeditor';
  END IF;
  IF NULLIF(p_data->>'territory_id', '') IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.dist_territories WHERE id = (p_data->>'territory_id')::uuid AND company_id = v_company_id) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'territory';
  END IF;
  IF NULLIF(p_data->>'category_id', '') IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.dist_client_categories WHERE id = (p_data->>'category_id')::uuid AND company_id = v_company_id) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'category';
  END IF;
  IF NULLIF(p_data->>'price_type_id', '') IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.dist_price_types WHERE id = (p_data->>'price_type_id')::uuid AND company_id = v_company_id) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'price_type';
  END IF;
  IF jsonb_typeof(p_data->'visit_days') = 'array' THEN
    SELECT COALESCE(array_agg(DISTINCT d ORDER BY d), '{}') INTO v_days
    FROM (SELECT (jsonb_array_elements_text(p_data->'visit_days'))::integer d) x WHERE d BETWEEN 1 AND 7;
  ELSE
    v_days := COALESCE(v_c.visit_days, '{}');
  END IF;

  IF p_id IS NULL THEN
    INSERT INTO public.dist_clients (company_id, number, name, legal_name, inn, phone, phone2, address, landmark, contact_person,
      territory_id, category_id, agent_id, expeditor_id, price_type_id, credit_limit, payment_days, visit_days, visit_period_weeks,
      lat, lng, note, is_active, created_by)
    VALUES (v_company_id, public.dist_next_no(v_company_id, 'client'), v_name,
      NULLIF(btrim(p_data->>'legal_name'), ''), NULLIF(btrim(p_data->>'inn'), ''), NULLIF(btrim(p_data->>'phone'), ''),
      NULLIF(btrim(p_data->>'phone2'), ''), NULLIF(btrim(p_data->>'address'), ''), NULLIF(btrim(p_data->>'landmark'), ''),
      NULLIF(btrim(p_data->>'contact_person'), ''), NULLIF(p_data->>'territory_id', '')::uuid, NULLIF(p_data->>'category_id', '')::uuid,
      v_agent, NULLIF(p_data->>'expeditor_id', '')::uuid, NULLIF(p_data->>'price_type_id', '')::uuid,
      CASE WHEN v_admin THEN NULLIF(p_data->>'credit_limit', '')::numeric END,
      CASE WHEN v_admin THEN NULLIF(p_data->>'payment_days', '')::integer END,
      v_days, COALESCE(NULLIF(p_data->>'visit_period_weeks', '')::integer, 1),
      NULLIF(p_data->>'lat', '')::numeric, NULLIF(p_data->>'lng', '')::numeric, NULLIF(btrim(p_data->>'note'), ''),
      COALESCE((p_data->>'is_active')::boolean, true), auth.uid())
    RETURNING id INTO v_id;
  ELSE
    -- Only the keys present in p_data change (partial updates are allowed).
    UPDATE public.dist_clients SET name = v_name,
      legal_name = CASE WHEN p_data ? 'legal_name' THEN NULLIF(btrim(p_data->>'legal_name'), '') ELSE legal_name END,
      inn = CASE WHEN p_data ? 'inn' THEN NULLIF(btrim(p_data->>'inn'), '') ELSE inn END,
      phone = CASE WHEN p_data ? 'phone' THEN NULLIF(btrim(p_data->>'phone'), '') ELSE phone END,
      phone2 = CASE WHEN p_data ? 'phone2' THEN NULLIF(btrim(p_data->>'phone2'), '') ELSE phone2 END,
      address = CASE WHEN p_data ? 'address' THEN NULLIF(btrim(p_data->>'address'), '') ELSE address END,
      landmark = CASE WHEN p_data ? 'landmark' THEN NULLIF(btrim(p_data->>'landmark'), '') ELSE landmark END,
      contact_person = CASE WHEN p_data ? 'contact_person' THEN NULLIF(btrim(p_data->>'contact_person'), '') ELSE contact_person END,
      territory_id = CASE WHEN p_data ? 'territory_id' THEN NULLIF(p_data->>'territory_id', '')::uuid ELSE territory_id END,
      category_id = CASE WHEN p_data ? 'category_id' THEN NULLIF(p_data->>'category_id', '')::uuid ELSE category_id END,
      agent_id = v_agent,
      expeditor_id = CASE WHEN p_data ? 'expeditor_id' THEN NULLIF(p_data->>'expeditor_id', '')::uuid ELSE expeditor_id END,
      price_type_id = CASE WHEN p_data ? 'price_type_id' THEN NULLIF(p_data->>'price_type_id', '')::uuid ELSE price_type_id END,
      credit_limit = CASE WHEN v_admin AND p_data ? 'credit_limit' THEN NULLIF(p_data->>'credit_limit', '')::numeric ELSE credit_limit END,
      payment_days = CASE WHEN v_admin AND p_data ? 'payment_days' THEN NULLIF(p_data->>'payment_days', '')::integer ELSE payment_days END,
      visit_days = v_days,
      visit_period_weeks = COALESCE(NULLIF(p_data->>'visit_period_weeks', '')::integer, visit_period_weeks),
      lat = CASE WHEN p_data ? 'lat' THEN NULLIF(p_data->>'lat', '')::numeric ELSE lat END,
      lng = CASE WHEN p_data ? 'lng' THEN NULLIF(p_data->>'lng', '')::numeric ELSE lng END,
      note = CASE WHEN p_data ? 'note' THEN NULLIF(btrim(p_data->>'note'), '') ELSE note END,
      is_active = CASE WHEN v_admin THEN COALESCE((p_data->>'is_active')::boolean, is_active) ELSE is_active END,
      updated_at = now()
    WHERE id = p_id RETURNING id INTO v_id;
  END IF;
  IF v_admin AND NULLIF(p_data->>'opening_balance', '') IS NOT NULL THEN
    PERFORM public.dist_set_client_opening(v_id, (p_data->>'opening_balance')::numeric, NULLIF(p_data->>'opening_date', '')::date);
  END IF;
  RETURN v_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.dist_set_client_opening(p_client uuid, p_amount numeric, p_date date DEFAULT NULL)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid := public.dist_admin_require();
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.dist_clients WHERE id = p_client AND company_id = v_company_id) THEN RAISE EXCEPTION 'not_found'; END IF;
  DELETE FROM public.dist_client_ledger WHERE client_id = p_client AND kind = 'opening';
  IF COALESCE(p_amount, 0) <> 0 THEN
    INSERT INTO public.dist_client_ledger (company_id, client_id, entry_date, kind, amount, note, created_by)
    VALUES (v_company_id, p_client, COALESCE(p_date, public.dist_today()), 'opening', round(p_amount, 2), 'Boshlang''ich qoldiq', auth.uid());
  END IF;
END;
$$;

-- Group processing for clients. p_data keys present = fields to change.
CREATE OR REPLACE FUNCTION public.dist_bulk_clients(p_ids uuid[], p_data jsonb)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid := public.dist_admin_require();
  v_n integer;
  v_days integer[];
BEGIN
  IF p_data ? 'visit_days' THEN
    SELECT COALESCE(array_agg(DISTINCT d ORDER BY d), '{}') INTO v_days
    FROM (SELECT (jsonb_array_elements_text(COALESCE(p_data->'visit_days', '[]')))::integer d) x WHERE d BETWEEN 1 AND 7;
  END IF;
  UPDATE public.dist_clients SET
    agent_id = CASE WHEN p_data ? 'agent_id' THEN NULLIF(p_data->>'agent_id', '')::uuid ELSE agent_id END,
    expeditor_id = CASE WHEN p_data ? 'expeditor_id' THEN NULLIF(p_data->>'expeditor_id', '')::uuid ELSE expeditor_id END,
    territory_id = CASE WHEN p_data ? 'territory_id' THEN NULLIF(p_data->>'territory_id', '')::uuid ELSE territory_id END,
    category_id = CASE WHEN p_data ? 'category_id' THEN NULLIF(p_data->>'category_id', '')::uuid ELSE category_id END,
    price_type_id = CASE WHEN p_data ? 'price_type_id' THEN NULLIF(p_data->>'price_type_id', '')::uuid ELSE price_type_id END,
    visit_days = CASE WHEN p_data ? 'visit_days' THEN v_days ELSE visit_days END,
    credit_limit = CASE WHEN p_data ? 'credit_limit' THEN NULLIF(p_data->>'credit_limit', '')::numeric ELSE credit_limit END,
    payment_days = CASE WHEN p_data ? 'payment_days' THEN NULLIF(p_data->>'payment_days', '')::integer ELSE payment_days END,
    visit_period_weeks = CASE WHEN p_data ? 'visit_period_weeks' THEN COALESCE(NULLIF(p_data->>'visit_period_weeks', '')::integer, 1) ELSE visit_period_weeks END,
    is_active = CASE WHEN p_data ? 'is_active' THEN (p_data->>'is_active')::boolean ELSE is_active END,
    updated_at = now()
  WHERE id = ANY (COALESCE(p_ids, '{}')) AND company_id = v_company_id;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END;
$$;

-- p_rows: [{name, phone, address, legal_name, inn, territory, category, agent (login or name), lat, lng, opening_balance}]
CREATE OR REPLACE FUNCTION public.dist_import_clients(p_rows jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid := public.dist_admin_require();
  v_r jsonb;
  v_name text;
  v_terr uuid;
  v_cat uuid;
  v_agent uuid;
  v_id uuid;
  v_created integer := 0;
  v_skipped jsonb := '[]'::jsonb;
  v_t text;
BEGIN
  IF jsonb_typeof(p_rows) <> 'array' OR jsonb_array_length(p_rows) > 5000 THEN RAISE EXCEPTION 'invalid_input'; END IF;
  FOR v_r IN SELECT * FROM jsonb_array_elements(p_rows) LOOP
    v_name := NULLIF(btrim(COALESCE(v_r->>'name', '')), '');
    IF v_name IS NULL OR length(v_name) > 200 THEN v_skipped := v_skipped || jsonb_build_object('row', v_r, 'reason', 'name'); CONTINUE; END IF;
    IF EXISTS (SELECT 1 FROM public.dist_clients WHERE company_id = v_company_id AND lower(btrim(name)) = lower(v_name)
               AND (NULLIF(v_r->>'phone', '') IS NULL OR right(regexp_replace(COALESCE(phone, ''), '\D', '', 'g'), 9) = right(regexp_replace(v_r->>'phone', '\D', '', 'g'), 9))) THEN
      v_skipped := v_skipped || jsonb_build_object('row', v_r, 'reason', 'duplicate'); CONTINUE;
    END IF;
    v_terr := NULL; v_cat := NULL; v_agent := NULL;
    v_t := NULLIF(btrim(COALESCE(v_r->>'territory', '')), '');
    IF v_t IS NOT NULL THEN
      SELECT id INTO v_terr FROM public.dist_territories WHERE company_id = v_company_id AND lower(btrim(name)) = lower(v_t);
      IF v_terr IS NULL THEN INSERT INTO public.dist_territories (company_id, name) VALUES (v_company_id, left(v_t, 100)) RETURNING id INTO v_terr; END IF;
    END IF;
    v_t := NULLIF(btrim(COALESCE(v_r->>'category', '')), '');
    IF v_t IS NOT NULL THEN
      SELECT id INTO v_cat FROM public.dist_client_categories WHERE company_id = v_company_id AND lower(btrim(name)) = lower(v_t);
      IF v_cat IS NULL THEN INSERT INTO public.dist_client_categories (company_id, name) VALUES (v_company_id, left(v_t, 100)) RETURNING id INTO v_cat; END IF;
    END IF;
    v_t := NULLIF(btrim(COALESCE(v_r->>'agent', '')), '');
    IF v_t IS NOT NULL THEN
      SELECT u.id INTO v_agent FROM public.users u JOIN public.dist_staff s ON s.user_id = u.id AND s.is_agent
      WHERE u.company_id = v_company_id AND (lower(u.login) = lower(v_t) OR lower(btrim(u.full_name)) = lower(v_t)) LIMIT 1;
    END IF;
    BEGIN
      INSERT INTO public.dist_clients (company_id, number, name, legal_name, inn, phone, address, territory_id, category_id, agent_id, lat, lng, created_by)
      VALUES (v_company_id, public.dist_next_no(v_company_id, 'client'), v_name, NULLIF(btrim(v_r->>'legal_name'), ''), NULLIF(btrim(v_r->>'inn'), ''),
              NULLIF(btrim(v_r->>'phone'), ''), NULLIF(btrim(v_r->>'address'), ''), v_terr, v_cat, v_agent,
              NULLIF(v_r->>'lat', '')::numeric, NULLIF(v_r->>'lng', '')::numeric, auth.uid())
      RETURNING id INTO v_id;
    EXCEPTION WHEN check_violation OR invalid_text_representation OR numeric_value_out_of_range THEN
      v_skipped := v_skipped || jsonb_build_object('row', v_r, 'reason', 'invalid'); CONTINUE;
    END;
    BEGIN
      IF NULLIF(v_r->>'opening_balance', '') IS NOT NULL AND (v_r->>'opening_balance')::numeric <> 0 THEN
        INSERT INTO public.dist_client_ledger (company_id, client_id, entry_date, kind, amount, note, created_by)
        VALUES (v_company_id, v_id, COALESCE(NULLIF(v_r->>'opening_date', '')::date, public.dist_today()), 'opening',
                round((v_r->>'opening_balance')::numeric, 2), 'Boshlang''ich qoldiq', auth.uid());
      END IF;
    EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range OR invalid_datetime_format OR datetime_field_overflow THEN
      v_skipped := v_skipped || jsonb_build_object('row', v_r, 'reason', 'opening_balance');
    END;
    v_created := v_created + 1;
  END LOOP;
  RETURN jsonb_build_object('created', v_created, 'skipped', v_skipped);
END;
$$;

-- ── 6. Stock ───────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.dist_avail(p_warehouse uuid)
RETURNS TABLE (product_id uuid, qty numeric, reserved numeric, available numeric, avg_cost numeric)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE v_company_id uuid := public.dist_require();
BEGIN
  RETURN QUERY
  SELECT p.id, COALESCE(s.qty, 0)::numeric, COALESCE(r.q, 0)::numeric, (COALESCE(s.qty, 0) - COALESCE(r.q, 0))::numeric, COALESCE(s.avg_cost, 0)::numeric
  FROM public.dist_products p
  LEFT JOIN public.dist_stock s ON s.product_id = p.id AND s.warehouse_id = p_warehouse
  LEFT JOIN (
    SELECT i.product_id pid, sum(i.qty - i.return_qty) q FROM public.dist_order_items i JOIN public.dist_orders o ON o.id = i.order_id
    WHERE o.company_id = v_company_id AND o.warehouse_id = p_warehouse AND o.status = 'new' AND o.order_type = 'sale'
    GROUP BY i.product_id
  ) r ON r.pid = p.id
  WHERE p.company_id = v_company_id AND (p.is_active OR COALESCE(s.qty, 0) <> 0);
END;
$$;

-- p_data: kind, doc_date, warehouse_id, to_warehouse_id, supplier_id, note, items [{product_id, qty, price}]
-- (count: qty = counted quantity, 0 allowed)
CREATE OR REPLACE FUNCTION public.dist_post_doc(p_data jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid := public.dist_require();
  v_kind text := p_data->>'kind';
  v_date date := public.dist_check_date(NULLIF(p_data->>'doc_date', '')::date);
  v_wh uuid := NULLIF(p_data->>'warehouse_id', '')::uuid;
  v_to uuid := NULLIF(p_data->>'to_warehouse_id', '')::uuid;
  v_sup uuid := NULLIF(p_data->>'supplier_id', '')::uuid;
  v_doc public.dist_stock_docs%ROWTYPE;
  v_it jsonb;
  v_p uuid;
  v_q numeric;
  v_price numeric;
  v_cost numeric;
  v_book numeric;
  v_total numeric := 0;
  v_seen uuid[] := '{}';
BEGIN
  IF v_kind NOT IN ('receipt', 'supplier_return', 'transfer', 'writeoff', 'count', 'opening') THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'kind'; END IF;
  IF v_kind IN ('count', 'opening') AND NOT public.dist_is_admin() THEN RAISE EXCEPTION 'forbidden'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.dist_warehouses WHERE id = v_wh AND company_id = v_company_id) THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'warehouse'; END IF;
  IF v_kind = 'transfer' AND (v_to IS NULL OR v_to = v_wh OR NOT EXISTS (SELECT 1 FROM public.dist_warehouses WHERE id = v_to AND company_id = v_company_id)) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'to_warehouse';
  END IF;
  IF v_kind IN ('receipt', 'supplier_return') AND (v_sup IS NULL OR NOT EXISTS (SELECT 1 FROM public.dist_suppliers WHERE id = v_sup AND company_id = v_company_id)) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'supplier';
  END IF;
  IF jsonb_typeof(p_data->'items') <> 'array' OR jsonb_array_length(p_data->'items') = 0 OR jsonb_array_length(p_data->'items') > 1000 THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'items';
  END IF;

  INSERT INTO public.dist_stock_docs (company_id, number, kind, doc_date, warehouse_id, to_warehouse_id, supplier_id, note, created_by)
  VALUES (v_company_id, public.dist_next_no(v_company_id, 'doc_' || v_kind), v_kind, v_date, v_wh,
          CASE WHEN v_kind = 'transfer' THEN v_to END, CASE WHEN v_kind IN ('receipt', 'supplier_return') THEN v_sup END,
          NULLIF(btrim(p_data->>'note'), ''), auth.uid())
  RETURNING * INTO v_doc;

  FOR v_it IN SELECT * FROM jsonb_array_elements(p_data->'items') LOOP
    v_p := NULLIF(v_it->>'product_id', '')::uuid;
    IF NOT EXISTS (SELECT 1 FROM public.dist_products WHERE id = v_p AND company_id = v_company_id) THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'product'; END IF;
    IF v_p = ANY (v_seen) THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'duplicate_line'; END IF;
    v_seen := v_seen || v_p;
    v_q := round(NULLIF(v_it->>'qty', '')::numeric, 3);
    IF v_q IS NULL OR v_q < 0 OR (v_q = 0 AND v_kind <> 'count') OR v_q > 9999999 THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'qty'; END IF;
    v_price := round(COALESCE(NULLIF(v_it->>'price', '')::numeric, 0), 2);
    IF v_price < 0 THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'price'; END IF;
    v_book := NULL;
    -- Outgoing documents may not take stock reserved by NEW orders.
    IF v_kind IN ('supplier_return', 'writeoff', 'transfer')
       AND v_q > COALESCE((SELECT qty FROM public.dist_stock WHERE warehouse_id = v_wh AND product_id = v_p), 0) - public.dist_reserved(v_wh, v_p, NULL) THEN
      RAISE EXCEPTION 'insufficient_stock' USING DETAIL = jsonb_build_object(
        'name', (SELECT name FROM public.dist_products WHERE id = v_p),
        'available', GREATEST(COALESCE((SELECT qty FROM public.dist_stock WHERE warehouse_id = v_wh AND product_id = v_p), 0) - public.dist_reserved(v_wh, v_p, NULL), 0),
        'need', v_q)::text;
    END IF;

    IF v_kind IN ('receipt', 'opening') THEN
      PERFORM public.dist_stock_in(v_company_id, v_wh, v_p, v_q, v_price, v_date, v_kind, 'doc', v_doc.id, v_doc.number);
    ELSIF v_kind = 'supplier_return' THEN
      v_cost := public.dist_stock_out(v_company_id, v_wh, v_p, v_q, v_date, v_kind, 'doc', v_doc.id, v_doc.number);
      IF NULLIF(v_it->>'price', '') IS NULL THEN v_price := round(v_cost, 2); END IF;
    ELSIF v_kind = 'writeoff' THEN
      v_cost := public.dist_stock_out(v_company_id, v_wh, v_p, v_q, v_date, v_kind, 'doc', v_doc.id, v_doc.number);
      v_price := round(v_cost, 2);
    ELSIF v_kind = 'transfer' THEN
      v_cost := public.dist_stock_out(v_company_id, v_wh, v_p, v_q, v_date, 'transfer_out', 'doc', v_doc.id, v_doc.number);
      PERFORM public.dist_stock_in(v_company_id, v_to, v_p, v_q, v_cost, v_date, 'transfer_in', 'doc', v_doc.id, v_doc.number);
      v_price := round(v_cost, 2);
    ELSE -- count
      SELECT qty, avg_cost INTO v_book, v_cost FROM public.dist_stock WHERE warehouse_id = v_wh AND product_id = v_p FOR UPDATE;
      v_book := COALESCE(v_book, 0); v_cost := COALESCE(v_cost, 0);
      IF v_q > v_book THEN
        PERFORM public.dist_stock_in(v_company_id, v_wh, v_p, v_q - v_book, v_cost, v_date, 'count_plus', 'doc', v_doc.id, v_doc.number);
      ELSIF v_q < v_book THEN
        PERFORM public.dist_stock_out(v_company_id, v_wh, v_p, v_book - v_q, v_date, 'count_minus', 'doc', v_doc.id, v_doc.number);
      END IF;
      v_price := round(v_cost, 2);
    END IF;

    INSERT INTO public.dist_stock_doc_items (doc_id, company_id, product_id, qty, book_qty, price, amount)
    VALUES (v_doc.id, v_company_id, v_p, v_q, v_book, v_price,
            round(CASE WHEN v_kind = 'count' THEN (v_q - v_book) ELSE v_q END * v_price, 2));
    v_total := v_total + round(CASE WHEN v_kind = 'count' THEN (v_q - v_book) ELSE v_q END * v_price, 2);
  END LOOP;
  UPDATE public.dist_stock_docs SET total = v_total WHERE id = v_doc.id;
  RETURN jsonb_build_object('id', v_doc.id, 'number', v_doc.number, 'total', v_total);
END;
$$;

CREATE OR REPLACE FUNCTION public.dist_cancel_doc(p_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid := public.dist_admin_require();
  v_doc public.dist_stock_docs%ROWTYPE;
  r record;
BEGIN
  SELECT * INTO v_doc FROM public.dist_stock_docs WHERE id = p_id AND company_id = v_company_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'not_found'; END IF;
  IF v_doc.status <> 'posted' THEN RAISE EXCEPTION 'wrong_status'; END IF;
  FOR r IN
    SELECT warehouse_id, product_id, sum(qty) q, CASE WHEN sum(qty) <> 0 THEN sum(qty * cost) / sum(qty) ELSE 0 END c
    FROM public.dist_stock_moves WHERE doc_type = 'doc' AND doc_id = p_id GROUP BY warehouse_id, product_id
    ORDER BY sum(qty) DESC   -- take out what came in first (transfer: the target warehouse)
  LOOP
    IF r.q > 0 THEN
      PERFORM public.dist_stock_out(v_company_id, r.warehouse_id, r.product_id, r.q, v_doc.doc_date, 'cancel', 'doc', v_doc.id, v_doc.number);
    ELSIF r.q < 0 THEN
      PERFORM public.dist_stock_in(v_company_id, r.warehouse_id, r.product_id, -r.q, r.c, v_doc.doc_date, 'cancel', 'doc', v_doc.id, v_doc.number);
    END IF;
  END LOOP;
  -- transfer: the source warehouse got its out-move back via the negative group above
  UPDATE public.dist_stock_docs SET status = 'cancelled', cancelled_by = auth.uid(), cancelled_at = now() WHERE id = p_id;
END;
$$;

-- ── 7. Orders ──────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.dist_price_of(p_price_type uuid, p_product uuid)
RETURNS numeric
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT COALESCE(
    (SELECT price FROM public.dist_prices WHERE price_type_id = p_price_type AND product_id = p_product),
    (SELECT pr.price FROM public.dist_prices pr JOIN public.dist_price_types t ON t.id = pr.price_type_id
     WHERE pr.product_id = p_product AND t.kind = 'sale' AND t.is_default LIMIT 1))
$$;

-- p_data: client_id, warehouse_id, price_type_id, agent_id, ship_date, order_date, note, note_id, order_type,
--         items [{product_id, qty, price (admins)}]
CREATE OR REPLACE FUNCTION public.dist_save_order(p_id uuid, p_data jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid := public.dist_require();
  v_admin boolean := public.dist_is_admin();
  v_o public.dist_orders%ROWTYPE;
  v_c public.dist_clients%ROWTYPE;
  v_wh uuid;
  v_pt uuid;
  v_agent uuid;
  v_note uuid := NULLIF(p_data->>'note_id', '')::uuid;
  v_ship date;
  v_odate date;
  v_type text;
  v_it jsonb;
  v_p public.dist_products%ROWTYPE;
  v_q numeric;
  v_price numeric;
  v_avail numeric;
  v_total numeric := 0;
  v_debt numeric;
  v_open numeric;
  v_seen uuid[] := '{}';
  v_short jsonb := '[]'::jsonb;
  v_ordered jsonb := '{}'::jsonb;
BEGIN
  IF jsonb_typeof(p_data->'items') <> 'array' OR jsonb_array_length(p_data->'items') = 0 OR jsonb_array_length(p_data->'items') > 500 THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'items';
  END IF;
  IF p_id IS NOT NULL THEN
    SELECT * INTO v_o FROM public.dist_orders WHERE id = p_id AND company_id = v_company_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'not_found'; END IF;
    IF v_o.status <> 'new' THEN RAISE EXCEPTION 'order_locked'; END IF;
    IF NOT v_admin AND v_o.agent_id IS DISTINCT FROM auth.uid() AND v_o.created_by IS DISTINCT FROM auth.uid() THEN RAISE EXCEPTION 'forbidden'; END IF;
  END IF;
  v_type := COALESCE(NULLIF(p_data->>'order_type', ''), v_o.order_type, 'sale');
  IF v_type NOT IN ('sale', 'shelf_return') THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'order_type'; END IF;

  SELECT * INTO v_c FROM public.dist_clients WHERE id = COALESCE(NULLIF(p_data->>'client_id', '')::uuid, v_o.client_id) AND company_id = v_company_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'client'; END IF;
  IF NOT v_c.is_active THEN RAISE EXCEPTION 'client_inactive'; END IF;

  v_wh := COALESCE(NULLIF(p_data->>'warehouse_id', '')::uuid, v_o.warehouse_id);
  IF NOT EXISTS (SELECT 1 FROM public.dist_warehouses WHERE id = v_wh AND company_id = v_company_id AND is_active) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'warehouse';
  END IF;

  IF p_data ? 'price_type_id' THEN v_pt := NULLIF(p_data->>'price_type_id', '')::uuid;
  ELSIF p_id IS NULL THEN v_pt := v_c.price_type_id;
  ELSE v_pt := v_o.price_type_id; END IF;
  IF v_pt IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.dist_price_types WHERE id = v_pt AND company_id = v_company_id) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'price_type';
  END IF;

  IF p_data ? 'ship_date' THEN v_ship := NULLIF(p_data->>'ship_date', '')::date; ELSE v_ship := v_o.ship_date; END IF;
  IF v_ship IS NOT NULL THEN v_ship := public.dist_check_date(v_ship); END IF;
  v_odate := public.dist_check_date(COALESCE(NULLIF(p_data->>'order_date', '')::date, v_o.order_date));
  IF v_ship IS NOT NULL AND v_ship < v_odate THEN RAISE EXCEPTION 'ship_date_before_order'; END IF;

  v_agent := NULLIF(p_data->>'agent_id', '')::uuid;
  IF NOT v_admin AND EXISTS (SELECT 1 FROM public.dist_staff WHERE user_id = auth.uid() AND is_agent) THEN v_agent := auth.uid(); END IF;
  v_agent := COALESCE(v_agent, v_o.agent_id, v_c.agent_id,
    (SELECT user_id FROM public.dist_staff WHERE user_id = auth.uid() AND company_id = v_company_id AND is_agent));
  IF v_agent IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.dist_staff WHERE user_id = v_agent AND company_id = v_company_id AND is_agent) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'agent';
  END IF;
  IF v_note IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.dist_order_notes WHERE id = v_note AND company_id = v_company_id) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'note';
  END IF;

  IF p_id IS NULL THEN
    INSERT INTO public.dist_orders (company_id, number, order_type, status, client_id, agent_id, expeditor_id, warehouse_id, price_type_id,
      order_date, ship_date, note, note_id, source_order_id, created_by, updated_by)
    VALUES (v_company_id, public.dist_next_no(v_company_id, 'order'), v_type, 'new', v_c.id, v_agent,
      (SELECT s.user_id FROM public.dist_staff s WHERE s.user_id = v_c.expeditor_id AND s.is_expeditor),
      v_wh, v_pt, v_odate, v_ship, NULLIF(btrim(p_data->>'note'), ''), v_note, NULLIF(p_data->>'source_order_id', '')::uuid, auth.uid(), auth.uid())
    RETURNING * INTO v_o;
  ELSE
    UPDATE public.dist_orders SET order_type = v_type, client_id = v_c.id, agent_id = v_agent, warehouse_id = v_wh, price_type_id = v_pt,
      order_date = v_odate, ship_date = v_ship,
      note = CASE WHEN p_data ? 'note' THEN NULLIF(btrim(p_data->>'note'), '') ELSE note END,
      note_id = CASE WHEN p_data ? 'note_id' THEN v_note ELSE note_id END,
      updated_by = auth.uid(), updated_at = now()
    WHERE id = v_o.id RETURNING * INTO v_o;
    -- Keep the originally ordered quantity of lines that stay (quick edit changes qty only).
    SELECT COALESCE(jsonb_object_agg(product_id::text, ordered_qty), '{}'::jsonb) INTO v_ordered
    FROM public.dist_order_items WHERE order_id = v_o.id;
    DELETE FROM public.dist_order_items WHERE order_id = v_o.id;
  END IF;

  FOR v_it IN SELECT * FROM jsonb_array_elements(p_data->'items') LOOP
    SELECT * INTO v_p FROM public.dist_products WHERE id = NULLIF(v_it->>'product_id', '')::uuid AND company_id = v_company_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'product'; END IF;
    IF v_p.id = ANY (v_seen) THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'duplicate_line'; END IF;
    v_seen := v_seen || v_p.id;
    v_q := round(NULLIF(v_it->>'qty', '')::numeric, 3);
    IF v_q IS NULL OR v_q <= 0 OR v_q > 9999999 THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'qty'; END IF;

    IF v_type = 'sale' THEN
      SELECT COALESCE((SELECT qty FROM public.dist_stock WHERE warehouse_id = v_wh AND product_id = v_p.id), 0) - public.dist_reserved(v_wh, v_p.id, v_o.id)
      INTO v_avail;
      IF v_q > v_avail THEN
        v_short := v_short || jsonb_build_object('name', v_p.name, 'available', GREATEST(v_avail, 0), 'need', v_q);
      END IF;
    END IF;

    IF v_admin AND NULLIF(v_it->>'price', '') IS NOT NULL THEN
      v_price := round((v_it->>'price')::numeric, 2);
      IF v_price < 0 THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'price'; END IF;
    ELSE
      v_price := public.dist_price_of(v_pt, v_p.id);
      IF v_price IS NULL THEN RAISE EXCEPTION 'no_price' USING DETAIL = v_p.name; END IF;
    END IF;

    INSERT INTO public.dist_order_items (order_id, company_id, product_id, qty, ordered_qty, price, amount)
    VALUES (v_o.id, v_company_id, v_p.id, v_q, COALESCE((v_ordered->>v_p.id::text)::numeric, v_q), v_price, round(v_q * v_price, 2));
    v_total := v_total + round(v_q * v_price, 2);
  END LOOP;
  IF jsonb_array_length(v_short) > 0 THEN RAISE EXCEPTION 'insufficient_stock' USING DETAIL = v_short::text; END IF;

  -- Credit limit: debt + other new/shipped-but-unposted orders + this one (admins may go over).
  IF v_type = 'sale' AND NOT v_admin AND v_c.credit_limit IS NOT NULL THEN
    v_debt := GREATEST(public.dist_client_debt(v_c.id), 0);
    SELECT COALESCE(sum(total), 0) INTO v_open FROM public.dist_orders
    WHERE client_id = v_c.id AND status = 'new' AND order_type = 'sale' AND id <> v_o.id;
    IF v_debt + v_open + v_total > v_c.credit_limit THEN
      RAISE EXCEPTION 'credit_limit' USING DETAIL = jsonb_build_object('limit', v_c.credit_limit, 'debt', v_debt, 'open', v_open, 'order', v_total)::text;
    END IF;
  END IF;

  UPDATE public.dist_orders SET total = v_total WHERE id = v_o.id;
  PERFORM public.dist_log(v_o.id, v_company_id, CASE WHEN p_id IS NULL THEN 'created' ELSE 'edited' END, jsonb_build_object('total', v_total));
  -- The agent's order counts as a visit with result 'order'.
  IF p_id IS NULL AND v_agent IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM public.dist_visits WHERE client_id = v_c.id AND visit_date = v_odate AND agent_id = v_agent AND result = 'order') THEN
    INSERT INTO public.dist_visits (company_id, client_id, agent_id, visit_date, result, order_id, created_by)
    VALUES (v_company_id, v_c.id, v_agent, v_odate, 'order', v_o.id, auth.uid());
  END IF;
  RETURN jsonb_build_object('id', v_o.id, 'number', v_o.number, 'total', v_total);
END;
$$;

-- Status workflow (SD): new -> shipped | cancelled; shipped -> delivered | returned | new;
-- delivered -> new (admin); returned | cancelled -> new.
-- Stock and client debt are posted at SHIPMENT and undone when an order leaves shipped/delivered.
CREATE OR REPLACE FUNCTION public.dist_set_status(p_ids uuid[], p_status text, p_data jsonb DEFAULT '{}'::jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid := public.dist_require();
  v_admin boolean := public.dist_is_admin();
  v_o public.dist_orders%ROWTYPE;
  v_exp uuid := NULLIF(p_data->>'expeditor_id', '')::uuid;
  v_ship date := NULLIF(p_data->>'ship_date', '')::date;
  v_reason text := NULLIF(btrim(COALESCE(p_data->>'reason', '')), '');
  v_n integer := 0;
  v_ids uuid[] := '{}';
  v_failed jsonb := '[]'::jsonb;
  v_ok boolean;
  v_i record;
  v_avail numeric;
  v_short jsonb;
  v_err text;
  v_detail text;
BEGIN
  IF p_status IS NULL OR p_status NOT IN ('new', 'shipped', 'delivered', 'returned', 'cancelled') THEN RAISE EXCEPTION 'invalid_input'; END IF;
  IF v_exp IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.dist_staff WHERE user_id = v_exp AND company_id = v_company_id AND is_expeditor) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'expeditor';
  END IF;
  IF v_ship IS NOT NULL THEN v_ship := public.dist_check_date(v_ship); END IF;

  FOR v_o IN SELECT * FROM public.dist_orders WHERE id = ANY (COALESCE(p_ids, '{}')) AND company_id = v_company_id ORDER BY number FOR UPDATE LOOP
    BEGIN
      v_ok := CASE v_o.status
        WHEN 'new' THEN p_status IN ('shipped', 'cancelled')
        WHEN 'shipped' THEN p_status IN ('new', 'delivered', 'returned')
        ELSE p_status = 'new'
      END;
      IF NOT v_ok THEN RAISE EXCEPTION 'wrong_status' USING DETAIL = v_o.status; END IF;

      IF p_status = 'shipped' THEN
        IF COALESCE(v_ship, v_o.ship_date) IS NULL THEN RAISE EXCEPTION 'ship_date_required'; END IF;
        IF COALESCE(v_ship, v_o.ship_date) < v_o.order_date THEN RAISE EXCEPTION 'ship_date_before_order'; END IF;
        UPDATE public.dist_orders SET status = 'shipped', ship_date = COALESCE(v_ship, ship_date), expeditor_id = COALESCE(v_exp, expeditor_id),
          shipped_at = now(), updated_at = now(), updated_by = auth.uid() WHERE id = v_o.id;
        PERFORM public.dist_order_post(v_o.id);
      ELSIF p_status = 'cancelled' THEN
        UPDATE public.dist_orders SET status = 'cancelled', cancelled_at = now(), cancel_reason = v_reason,
          updated_at = now(), updated_by = auth.uid() WHERE id = v_o.id;
      ELSIF p_status = 'delivered' THEN
        UPDATE public.dist_orders SET status = 'delivered', expeditor_id = COALESCE(v_exp, expeditor_id),
          delivered_at = COALESCE(NULLIF(p_data->>'date', '')::timestamptz, now()), updated_at = now(), updated_by = auth.uid() WHERE id = v_o.id;
      ELSIF p_status = 'returned' THEN
        PERFORM public.dist_order_unpost(v_o.id);
        UPDATE public.dist_orders SET status = 'returned', cancelled_at = now(), cancel_reason = COALESCE(v_reason, 'To''liq qaytdi'),
          updated_at = now(), updated_by = auth.uid() WHERE id = v_o.id;
      ELSE -- back to new
        IF v_o.status = 'delivered' AND NOT v_admin THEN RAISE EXCEPTION 'forbidden'; END IF;
        IF v_o.status IN ('shipped', 'delivered') THEN
          IF EXISTS (SELECT 1 FROM public.dist_orders r WHERE r.source_order_id = v_o.id AND r.status <> 'cancelled') THEN RAISE EXCEPTION 'sale_has_returns'; END IF;
          IF EXISTS (SELECT 1 FROM public.dist_payments WHERE order_id = v_o.id AND status IN ('pending', 'approved')) THEN RAISE EXCEPTION 'order_paid'; END IF;
          PERFORM public.dist_order_unpost(v_o.id);
        END IF;
        UPDATE public.dist_order_items SET return_qty = 0, cost = 0, amount = round(qty * price, 2) WHERE order_id = v_o.id;
        IF v_o.order_type = 'sale' THEN
          v_short := '[]'::jsonb;
          FOR v_i IN SELECT i.product_id, sum(i.qty) q FROM public.dist_order_items i WHERE i.order_id = v_o.id GROUP BY i.product_id LOOP
            v_avail := COALESCE((SELECT qty FROM public.dist_stock WHERE warehouse_id = v_o.warehouse_id AND product_id = v_i.product_id), 0)
                       - public.dist_reserved(v_o.warehouse_id, v_i.product_id, v_o.id);
            IF v_i.q > v_avail THEN
              v_short := v_short || jsonb_build_object('name', (SELECT name FROM public.dist_products WHERE id = v_i.product_id), 'available', GREATEST(v_avail, 0), 'need', v_i.q);
            END IF;
          END LOOP;
          IF jsonb_array_length(v_short) > 0 THEN RAISE EXCEPTION 'insufficient_stock' USING DETAIL = v_short::text; END IF;
        END IF;
        UPDATE public.dist_orders SET status = 'new', shipped_at = NULL, delivered_at = NULL, cancelled_at = NULL, cancel_reason = NULL,
          total = (SELECT COALESCE(sum(amount), 0) FROM public.dist_order_items WHERE order_id = v_o.id),
          updated_at = now(), updated_by = auth.uid() WHERE id = v_o.id;
      END IF;
      PERFORM public.dist_log(v_o.id, v_company_id, 'status', jsonb_build_object('from', v_o.status, 'to', p_status));
      v_n := v_n + 1;
      v_ids := v_ids || v_o.id;
    EXCEPTION WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS v_err = MESSAGE_TEXT, v_detail = PG_EXCEPTION_DETAIL;
      v_failed := v_failed || jsonb_build_object('id', v_o.id, 'number', v_o.number, 'error', v_err, 'details', v_detail);
    END;
  END LOOP;
  RETURN jsonb_build_object('done', v_n, 'ids', to_jsonb(v_ids), 'failed', v_failed);
END;
$$;

-- Group actions: expeditor {expeditor_id|null, write_client}, ship_date {ship_date} (new only),
-- extra_status {extra_status_id|null}, note {note_id, note}, agent {agent_id} (new only), warehouse {warehouse_id} (new only).
CREATE OR REPLACE FUNCTION public.dist_order_group(p_ids uuid[], p_action text, p_data jsonb DEFAULT '{}'::jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid := public.dist_require();
  v_admin boolean := public.dist_is_admin();
  v_n integer := 0;
  v_skipped integer := 0;
  v_o public.dist_orders%ROWTYPE;
  v_uuid uuid;
  v_date date;
BEGIN
  IF p_action NOT IN ('expeditor', 'ship_date', 'extra_status', 'note', 'agent', 'warehouse') THEN RAISE EXCEPTION 'invalid_input'; END IF;
  IF p_action IN ('agent', 'warehouse') AND NOT v_admin THEN RAISE EXCEPTION 'forbidden'; END IF;
  v_uuid := NULLIF(p_data->>(CASE p_action WHEN 'expeditor' THEN 'expeditor_id' WHEN 'extra_status' THEN 'extra_status_id'
                                           WHEN 'note' THEN 'note_id' WHEN 'agent' THEN 'agent_id' WHEN 'warehouse' THEN 'warehouse_id' ELSE 'x' END), '')::uuid;
  IF p_action = 'expeditor' AND v_uuid IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.dist_staff WHERE user_id = v_uuid AND company_id = v_company_id AND is_expeditor) THEN RAISE EXCEPTION 'invalid_input'; END IF;
  IF p_action = 'agent' AND (v_uuid IS NULL OR NOT EXISTS (SELECT 1 FROM public.dist_staff WHERE user_id = v_uuid AND company_id = v_company_id AND is_agent)) THEN RAISE EXCEPTION 'invalid_input'; END IF;
  IF p_action = 'warehouse' AND (v_uuid IS NULL OR NOT EXISTS (SELECT 1 FROM public.dist_warehouses WHERE id = v_uuid AND company_id = v_company_id AND is_active)) THEN RAISE EXCEPTION 'invalid_input'; END IF;
  IF p_action = 'extra_status' AND v_uuid IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.dist_extra_statuses WHERE id = v_uuid AND company_id = v_company_id) THEN RAISE EXCEPTION 'invalid_input'; END IF;
  IF p_action = 'note' AND v_uuid IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.dist_order_notes WHERE id = v_uuid AND company_id = v_company_id) THEN RAISE EXCEPTION 'invalid_input'; END IF;
  IF p_action = 'ship_date' THEN
    v_date := NULLIF(p_data->>'ship_date', '')::date;
    IF v_date IS NOT NULL THEN v_date := public.dist_check_date(v_date); END IF;
  END IF;

  FOR v_o IN SELECT * FROM public.dist_orders WHERE id = ANY (COALESCE(p_ids, '{}')) AND company_id = v_company_id FOR UPDATE LOOP
    IF p_action IN ('ship_date', 'agent', 'warehouse') AND v_o.status <> 'new' THEN v_skipped := v_skipped + 1; CONTINUE; END IF;
    IF p_action = 'ship_date' AND v_date IS NOT NULL AND v_date < v_o.order_date THEN v_skipped := v_skipped + 1; CONTINUE; END IF;
    IF p_action = 'warehouse' AND v_o.warehouse_id <> v_uuid AND v_o.order_type = 'sale' AND EXISTS (
         SELECT 1 FROM public.dist_order_items i WHERE i.order_id = v_o.id
           AND i.qty > COALESCE((SELECT qty FROM public.dist_stock WHERE warehouse_id = v_uuid AND product_id = i.product_id), 0) - public.dist_reserved(v_uuid, i.product_id, v_o.id)) THEN
      v_skipped := v_skipped + 1; CONTINUE;
    END IF;
    UPDATE public.dist_orders SET
      expeditor_id = CASE WHEN p_action = 'expeditor' THEN v_uuid ELSE expeditor_id END,
      ship_date = CASE WHEN p_action = 'ship_date' THEN v_date ELSE ship_date END,
      extra_status_id = CASE WHEN p_action = 'extra_status' THEN v_uuid ELSE extra_status_id END,
      note_id = CASE WHEN p_action = 'note' AND p_data ? 'note_id' THEN v_uuid ELSE note_id END,
      note = CASE WHEN p_action = 'note' AND p_data ? 'note' THEN NULLIF(btrim(p_data->>'note'), '') ELSE note END,
      agent_id = CASE WHEN p_action = 'agent' THEN v_uuid ELSE agent_id END,
      warehouse_id = CASE WHEN p_action = 'warehouse' THEN v_uuid ELSE warehouse_id END,
      updated_at = now(), updated_by = auth.uid()
    WHERE id = v_o.id;
    IF p_action = 'expeditor' AND COALESCE((p_data->>'write_client')::boolean, false) THEN
      UPDATE public.dist_clients SET expeditor_id = v_uuid, updated_at = now() WHERE id = v_o.client_id;
    END IF;
    PERFORM public.dist_log(v_o.id, v_company_id, p_action, p_data);
    v_n := v_n + 1;
  END LOOP;
  RETURN jsonb_build_object('done', v_n, 'skipped', v_skipped);
END;
$$;

CREATE OR REPLACE FUNCTION public.dist_delete_order(p_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid := public.dist_admin_require();
  v_o public.dist_orders%ROWTYPE;
BEGIN
  SELECT * INTO v_o FROM public.dist_orders WHERE id = p_id AND company_id = v_company_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'not_found'; END IF;
  IF v_o.status NOT IN ('new', 'cancelled') THEN RAISE EXCEPTION 'order_locked'; END IF;
  IF EXISTS (SELECT 1 FROM public.dist_payments WHERE order_id = p_id AND status IN ('pending', 'approved')) THEN RAISE EXCEPTION 'order_paid'; END IF;
  IF EXISTS (SELECT 1 FROM public.dist_stock_moves WHERE doc_type = 'order' AND doc_id = p_id) THEN RAISE EXCEPTION 'order_locked'; END IF;
  DELETE FROM public.dist_client_ledger WHERE order_id = p_id;
  DELETE FROM public.dist_orders WHERE id = p_id;
END;
$$;

-- Partial return (SD Частичный возврат): p_items [{item_id, return_qty}] (negative = extra load).
CREATE OR REPLACE FUNCTION public.dist_partial_return(p_id uuid, p_items jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid := public.dist_require();
  v_o public.dist_orders%ROWTYPE;
  v_it jsonb;
  v_rq numeric;
  v_left numeric;
BEGIN
  SELECT * INTO v_o FROM public.dist_orders WHERE id = p_id AND company_id = v_company_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'not_found'; END IF;
  IF v_o.order_type <> 'sale' OR v_o.status NOT IN ('shipped', 'delivered') THEN RAISE EXCEPTION 'wrong_status' USING DETAIL = v_o.status; END IF;
  IF v_o.status = 'delivered' AND NOT public.dist_is_admin() THEN RAISE EXCEPTION 'forbidden'; END IF;
  IF jsonb_typeof(p_items) <> 'array' THEN RAISE EXCEPTION 'invalid_input'; END IF;

  PERFORM public.dist_order_unpost(v_o.id);
  FOR v_it IN SELECT * FROM jsonb_array_elements(p_items) LOOP
    v_rq := round(COALESCE(NULLIF(v_it->>'return_qty', '')::numeric, 0), 3);
    UPDATE public.dist_order_items SET return_qty = v_rq
    WHERE id = NULLIF(v_it->>'item_id', '')::uuid AND order_id = v_o.id;
    IF NOT FOUND THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'item'; END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM public.dist_order_items WHERE order_id = v_o.id AND (return_qty > qty OR qty - return_qty > qty * 10 + 1000)) THEN
    RAISE EXCEPTION 'return_over_sold';
  END IF;
  -- Shelf returns already made on this delivered order cap the partial return.
  IF EXISTS (
    SELECT 1 FROM public.dist_order_items i
    WHERE i.order_id = v_o.id AND i.qty - i.return_qty < COALESCE((
      SELECT sum(ri.qty) FROM public.dist_order_items ri JOIN public.dist_orders r ON r.id = ri.order_id
      WHERE r.source_order_id = v_o.id AND r.status <> 'cancelled' AND ri.product_id = i.product_id), 0)) THEN
    RAISE EXCEPTION 'sale_has_returns';
  END IF;
  PERFORM public.dist_order_post(v_o.id);
  SELECT COALESCE(sum(qty - return_qty), 0) INTO v_left FROM public.dist_order_items WHERE order_id = v_o.id;
  IF v_left <= 0 THEN
    UPDATE public.dist_orders SET status = 'returned', cancelled_at = now(), cancel_reason = 'To''liq qaytdi', updated_at = now(), updated_by = auth.uid() WHERE id = v_o.id;
  ELSE
    UPDATE public.dist_orders SET updated_at = now(), updated_by = auth.uid() WHERE id = v_o.id;
  END IF;
  PERFORM public.dist_log(v_o.id, v_company_id, 'partial_return', jsonb_build_object('items', p_items));
  RETURN jsonb_build_object('id', v_o.id, 'total', (SELECT total FROM public.dist_orders WHERE id = v_o.id), 'left', v_left);
END;
$$;

-- Return by order (SD Возврат по заказу): p_data {date, note, items [{product_id, qty}]} -> a new shelf-return order.
CREATE OR REPLACE FUNCTION public.dist_return_by_order(p_id uuid, p_data jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid := public.dist_require();
  v_o public.dist_orders%ROWTYPE;
  v_r public.dist_orders%ROWTYPE;
  v_it jsonb;
  v_q numeric;
  v_sold numeric;
  v_back numeric;
  v_price numeric;
  v_cost numeric;
  v_total numeric := 0;
  v_date date := public.dist_check_date(NULLIF(p_data->>'date', '')::date);
BEGIN
  SELECT * INTO v_o FROM public.dist_orders WHERE id = p_id AND company_id = v_company_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'not_found'; END IF;
  IF v_o.order_type <> 'sale' OR v_o.status NOT IN ('shipped', 'delivered') THEN RAISE EXCEPTION 'wrong_status'; END IF;
  IF jsonb_typeof(p_data->'items') <> 'array' OR jsonb_array_length(p_data->'items') = 0 THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'items'; END IF;

  INSERT INTO public.dist_orders (company_id, number, order_type, status, client_id, agent_id, expeditor_id, warehouse_id, price_type_id,
    order_date, ship_date, note, source_order_id, created_by, updated_by)
  VALUES (v_company_id, public.dist_next_no(v_company_id, 'order'), 'shelf_return', 'new', v_o.client_id, v_o.agent_id, v_o.expeditor_id,
    v_o.warehouse_id, v_o.price_type_id, v_date, v_date, NULLIF(btrim(p_data->>'note'), ''), v_o.id, auth.uid(), auth.uid())
  RETURNING * INTO v_r;

  FOR v_it IN SELECT * FROM jsonb_array_elements(p_data->'items') LOOP
    v_q := round(COALESCE(NULLIF(v_it->>'qty', '')::numeric, 0), 3);
    IF v_q <= 0 THEN CONTINUE; END IF;
    SELECT sum(qty - return_qty), max(price), max(cost) INTO v_sold, v_price, v_cost FROM public.dist_order_items
    WHERE order_id = v_o.id AND product_id = NULLIF(v_it->>'product_id', '')::uuid;
    IF v_sold IS NULL THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'product'; END IF;
    SELECT COALESCE(sum(ri.qty), 0) INTO v_back FROM public.dist_order_items ri JOIN public.dist_orders r ON r.id = ri.order_id
    WHERE r.source_order_id = v_o.id AND r.status <> 'cancelled' AND r.id <> v_r.id AND ri.product_id = (v_it->>'product_id')::uuid;
    IF v_q > v_sold - v_back THEN RAISE EXCEPTION 'return_over_sold' USING DETAIL = (SELECT name FROM public.dist_products WHERE id = (v_it->>'product_id')::uuid); END IF;
    INSERT INTO public.dist_order_items (order_id, company_id, product_id, qty, ordered_qty, price, amount, cost)
    VALUES (v_r.id, v_company_id, (v_it->>'product_id')::uuid, v_q, v_q, v_price, round(v_q * v_price, 2), COALESCE(v_cost, 0));
    v_total := v_total + round(v_q * v_price, 2);
  END LOOP;
  IF v_total = 0 AND NOT EXISTS (SELECT 1 FROM public.dist_order_items WHERE order_id = v_r.id) THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'items'; END IF;
  UPDATE public.dist_orders SET total = v_total WHERE id = v_r.id;
  PERFORM public.dist_log(v_r.id, v_company_id, 'created', jsonb_build_object('source', v_o.number, 'total', v_total));
  PERFORM public.dist_log(v_o.id, v_company_id, 'return_by_order', jsonb_build_object('return', v_r.number));
  RETURN jsonb_build_object('id', v_r.id, 'number', v_r.number, 'total', v_total);
END;
$$;

-- ── 8. Payments, cash, suppliers ───────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.dist_payment_post(p_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE v_p public.dist_payments%ROWTYPE;
BEGIN
  SELECT * INTO v_p FROM public.dist_payments WHERE id = p_id FOR UPDATE;
  IF v_p.cashbox_id IS NULL THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'cashbox'; END IF;
  INSERT INTO public.dist_client_ledger (company_id, client_id, entry_date, kind, amount, order_id, payment_id, created_by)
  VALUES (v_p.company_id, v_p.client_id, v_p.pay_date, 'payment', -v_p.amount, v_p.order_id, v_p.id, auth.uid());
  INSERT INTO public.dist_cash_moves (company_id, cashbox_id, move_date, amount, kind, payment_id, note, created_by)
  VALUES (v_p.company_id, v_p.cashbox_id, v_p.pay_date, v_p.amount, 'client_payment', v_p.id, v_p.note, auth.uid());
  UPDATE public.dist_payments SET status = 'approved', decided_by = auth.uid(), decided_at = now() WHERE id = p_id;
  IF v_p.order_id IS NOT NULL THEN
    UPDATE public.dist_orders SET paid_amount = (SELECT COALESCE(sum(amount), 0) FROM public.dist_payments WHERE order_id = v_p.order_id AND status = 'approved')
    WHERE id = v_p.order_id;
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION public.dist_payment_post(uuid) FROM PUBLIC, anon, authenticated;

-- p_data: client_id, amount, method, pay_date, cashbox_id, order_id, collector_id, note.
-- Admins (cashbox given) post at once; agents / expeditors create a pending payment.
CREATE OR REPLACE FUNCTION public.dist_record_payment(p_data jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid := public.dist_require();
  v_admin boolean := public.dist_is_admin();
  v_client uuid := NULLIF(p_data->>'client_id', '')::uuid;
  v_order uuid := NULLIF(p_data->>'order_id', '')::uuid;
  v_box uuid := NULLIF(p_data->>'cashbox_id', '')::uuid;
  v_amount numeric := round(NULLIF(p_data->>'amount', '')::numeric, 2);
  v_method text := COALESCE(NULLIF(p_data->>'method', ''), 'cash');
  v_collector uuid := NULLIF(p_data->>'collector_id', '')::uuid;
  v_id uuid;
  v_no integer;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.dist_clients WHERE id = v_client AND company_id = v_company_id) THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'client'; END IF;
  IF v_amount IS NULL OR v_amount <= 0 OR v_amount > 999999999999 THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'amount'; END IF;
  IF v_method NOT IN ('cash', 'card', 'transfer') THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'method'; END IF;
  IF v_order IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.dist_orders WHERE id = v_order AND client_id = v_client AND order_type = 'sale') THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'order';
  END IF;
  IF v_box IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.dist_cashboxes WHERE id = v_box AND company_id = v_company_id AND is_active) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'cashbox';
  END IF;
  IF NOT v_admin THEN v_collector := auth.uid(); END IF;
  IF v_collector IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.users WHERE id = v_collector AND company_id = v_company_id) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'collector';
  END IF;
  v_no := public.dist_next_no(v_company_id, 'payment');
  INSERT INTO public.dist_payments (company_id, number, client_id, order_id, cashbox_id, amount, method, pay_date, collector_id, status, note, created_by)
  VALUES (v_company_id, v_no, v_client, v_order, v_box, v_amount, v_method,
          public.dist_check_date(NULLIF(p_data->>'pay_date', '')::date), v_collector, 'pending', NULLIF(btrim(p_data->>'note'), ''), auth.uid())
  RETURNING id INTO v_id;
  IF v_admin AND v_box IS NOT NULL THEN PERFORM public.dist_payment_post(v_id); END IF;
  RETURN jsonb_build_object('id', v_id, 'number', v_no, 'status', (SELECT status FROM public.dist_payments WHERE id = v_id));
END;
$$;

CREATE OR REPLACE FUNCTION public.dist_decide_payments(p_ids uuid[], p_approve boolean, p_cashbox_id uuid DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid := public.dist_admin_require();
  v_p public.dist_payments%ROWTYPE;
  v_n integer := 0;
  v_skipped integer := 0;
BEGIN
  IF p_cashbox_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.dist_cashboxes WHERE id = p_cashbox_id AND company_id = v_company_id AND is_active) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'cashbox';
  END IF;
  FOR v_p IN SELECT * FROM public.dist_payments WHERE id = ANY (COALESCE(p_ids, '{}')) AND company_id = v_company_id AND status = 'pending' FOR UPDATE LOOP
    IF p_approve THEN
      IF COALESCE(p_cashbox_id, v_p.cashbox_id) IS NULL THEN v_skipped := v_skipped + 1; CONTINUE; END IF;
      UPDATE public.dist_payments SET cashbox_id = COALESCE(p_cashbox_id, cashbox_id) WHERE id = v_p.id;
      PERFORM public.dist_payment_post(v_p.id);
    ELSE
      UPDATE public.dist_payments SET status = 'rejected', decided_by = auth.uid(), decided_at = now() WHERE id = v_p.id;
    END IF;
    v_n := v_n + 1;
  END LOOP;
  RETURN jsonb_build_object('done', v_n, 'skipped', v_skipped);
END;
$$;

CREATE OR REPLACE FUNCTION public.dist_cancel_payment(p_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid := public.dist_admin_require();
  v_p public.dist_payments%ROWTYPE;
BEGIN
  SELECT * INTO v_p FROM public.dist_payments WHERE id = p_id AND company_id = v_company_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'not_found'; END IF;
  IF v_p.status = 'pending' THEN
    UPDATE public.dist_payments SET status = 'rejected', decided_by = auth.uid(), decided_at = now() WHERE id = p_id;
    RETURN;
  END IF;
  IF v_p.status <> 'approved' THEN RAISE EXCEPTION 'wrong_status'; END IF;
  INSERT INTO public.dist_client_ledger (company_id, client_id, entry_date, kind, amount, order_id, payment_id, note, created_by)
  VALUES (v_company_id, v_p.client_id, v_p.pay_date, 'reversal', v_p.amount, v_p.order_id, v_p.id, 'to''lov #' || v_p.number || ' bekor', auth.uid());
  INSERT INTO public.dist_cash_moves (company_id, cashbox_id, move_date, amount, kind, payment_id, note, created_by)
  VALUES (v_company_id, v_p.cashbox_id, v_p.pay_date, -v_p.amount, 'payment_cancel', v_p.id, 'to''lov #' || v_p.number || ' bekor', auth.uid());
  UPDATE public.dist_payments SET status = 'cancelled', decided_by = auth.uid(), decided_at = now() WHERE id = p_id;
  IF v_p.order_id IS NOT NULL THEN
    UPDATE public.dist_orders SET paid_amount = (SELECT COALESCE(sum(amount), 0) FROM public.dist_payments WHERE order_id = v_p.order_id AND status = 'approved')
    WHERE id = v_p.order_id;
  END IF;
END;
$$;

-- p_data: kind ('expense' | 'income'), cashbox_id, amount (>0), date, category, note
CREATE OR REPLACE FUNCTION public.dist_cash_entry(p_data jsonb)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid := public.dist_admin_require();
  v_kind text := p_data->>'kind';
  v_box uuid := NULLIF(p_data->>'cashbox_id', '')::uuid;
  v_amount numeric := round(NULLIF(p_data->>'amount', '')::numeric, 2);
  v_id uuid;
BEGIN
  IF v_kind NOT IN ('expense', 'income') THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'kind'; END IF;
  IF v_amount IS NULL OR v_amount <= 0 THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'amount'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.dist_cashboxes WHERE id = v_box AND company_id = v_company_id) THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'cashbox'; END IF;
  INSERT INTO public.dist_cash_moves (company_id, cashbox_id, move_date, amount, kind, category, note, created_by)
  VALUES (v_company_id, v_box, public.dist_check_date(NULLIF(p_data->>'date', '')::date),
          CASE WHEN v_kind = 'expense' THEN -v_amount ELSE v_amount END, v_kind,
          NULLIF(btrim(p_data->>'category'), ''), NULLIF(btrim(p_data->>'note'), ''), auth.uid())
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.dist_cash_transfer(p_data jsonb)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid := public.dist_admin_require();
  v_from uuid := NULLIF(p_data->>'from_cashbox_id', '')::uuid;
  v_to uuid := NULLIF(p_data->>'to_cashbox_id', '')::uuid;
  v_amount numeric := round(NULLIF(p_data->>'amount', '')::numeric, 2);
  v_date date := public.dist_check_date(NULLIF(p_data->>'date', '')::date);
  v_pair uuid := gen_random_uuid();
BEGIN
  IF v_amount IS NULL OR v_amount <= 0 THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'amount'; END IF;
  IF v_from IS NULL OR v_to IS NULL OR v_from = v_to
     OR (SELECT count(*) FROM public.dist_cashboxes WHERE id IN (v_from, v_to) AND company_id = v_company_id) <> 2 THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'cashbox';
  END IF;
  INSERT INTO public.dist_cash_moves (company_id, cashbox_id, move_date, amount, kind, pair_id, note, created_by)
  VALUES (v_company_id, v_from, v_date, -v_amount, 'transfer', v_pair, NULLIF(btrim(p_data->>'note'), ''), auth.uid()),
         (v_company_id, v_to, v_date, v_amount, 'transfer', v_pair, NULLIF(btrim(p_data->>'note'), ''), auth.uid());
  RETURN v_pair;
END;
$$;

-- p_data: supplier_id, cashbox_id, amount (>0 = we paid; refund from the supplier: refund=true), date, note
CREATE OR REPLACE FUNCTION public.dist_supplier_payment(p_data jsonb)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid := public.dist_admin_require();
  v_sup uuid := NULLIF(p_data->>'supplier_id', '')::uuid;
  v_box uuid := NULLIF(p_data->>'cashbox_id', '')::uuid;
  v_amount numeric := round(NULLIF(p_data->>'amount', '')::numeric, 2);
  v_id uuid;
BEGIN
  IF v_amount IS NULL OR v_amount <= 0 THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'amount'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.dist_suppliers WHERE id = v_sup AND company_id = v_company_id) THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'supplier'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.dist_cashboxes WHERE id = v_box AND company_id = v_company_id) THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'cashbox'; END IF;
  INSERT INTO public.dist_cash_moves (company_id, cashbox_id, move_date, amount, kind, supplier_id, category, note, created_by)
  VALUES (v_company_id, v_box, public.dist_check_date(NULLIF(p_data->>'date', '')::date),
          CASE WHEN COALESCE((p_data->>'refund')::boolean, false) THEN v_amount ELSE -v_amount END,
          'supplier_payment', v_sup, CASE WHEN COALESCE((p_data->>'refund')::boolean, false) THEN 'refund' END,
          NULLIF(btrim(p_data->>'note'), ''), auth.uid())
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

-- Cancel an expense / income / transfer (both halves) / supplier payment.
CREATE OR REPLACE FUNCTION public.dist_cancel_cash_move(p_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid := public.dist_admin_require();
  v_m public.dist_cash_moves%ROWTYPE;
BEGIN
  SELECT * INTO v_m FROM public.dist_cash_moves WHERE id = p_id AND company_id = v_company_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'not_found'; END IF;
  IF v_m.kind NOT IN ('expense', 'income', 'transfer', 'supplier_payment') OR v_m.is_cancelled THEN RAISE EXCEPTION 'wrong_status'; END IF;
  UPDATE public.dist_cash_moves SET is_cancelled = true
  WHERE company_id = v_company_id AND (id = p_id OR (v_m.pair_id IS NOT NULL AND pair_id = v_m.pair_id));
END;
$$;

-- ── 9. Visits ──────────────────────────────────────────────────────────────────────
-- p_data: client_id, result ('order' | 'no_order' | 'closed'), reason_id, note, date, lat, lng, agent_id (admins)
CREATE OR REPLACE FUNCTION public.dist_record_visit(p_data jsonb)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid := public.dist_require();
  v_client uuid := NULLIF(p_data->>'client_id', '')::uuid;
  v_result text := COALESCE(NULLIF(p_data->>'result', ''), 'no_order');
  v_reason uuid := NULLIF(p_data->>'reason_id', '')::uuid;
  v_agent uuid := CASE WHEN public.dist_is_admin() THEN COALESCE(NULLIF(p_data->>'agent_id', '')::uuid, auth.uid()) ELSE auth.uid() END;
  v_id uuid;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.dist_clients WHERE id = v_client AND company_id = v_company_id) THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'client'; END IF;
  IF v_result NOT IN ('order', 'no_order', 'closed') THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'result'; END IF;
  IF v_reason IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.dist_reject_reasons WHERE id = v_reason AND company_id = v_company_id) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'reason';
  END IF;
  IF NULLIF(p_data->>'order_id', '') IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM public.dist_orders WHERE id = (p_data->>'order_id')::uuid AND client_id = v_client) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'order';
  END IF;
  INSERT INTO public.dist_visits (company_id, client_id, agent_id, visit_date, result, reason_id, order_id, note, lat, lng, created_by)
  VALUES (v_company_id, v_client, v_agent, public.dist_check_date(NULLIF(p_data->>'date', '')::date), v_result, v_reason,
          NULLIF(p_data->>'order_id', '')::uuid,
          NULLIF(btrim(p_data->>'note'), ''), NULLIF(p_data->>'lat', '')::numeric, NULLIF(p_data->>'lng', '')::numeric, auth.uid())
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.dist_delete_visit(p_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE v_company_id uuid := public.dist_require();
BEGIN
  -- Visits made by an order (result 'order' + order_id) are deleted only by admins.
  DELETE FROM public.dist_visits WHERE id = p_id AND company_id = v_company_id
    AND (public.dist_is_admin() OR (created_by = auth.uid() AND order_id IS NULL));
  IF NOT FOUND THEN RAISE EXCEPTION 'not_found'; END IF;
END;
$$;

-- ── 10. Reports ────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.dist_client_balances()
RETURNS TABLE (client_id uuid, balance numeric, last_shipment date, last_payment date)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE v_company_id uuid := public.dist_require();
BEGIN
  RETURN QUERY
  SELECT l.client_id, sum(l.amount)::numeric,
         max(l.entry_date) FILTER (WHERE l.kind = 'shipment'),
         max(l.entry_date) FILTER (WHERE l.kind = 'payment')
  FROM public.dist_client_ledger l WHERE l.company_id = v_company_id GROUP BY l.client_id;
END;
$$;

-- Debt aging on p_date: payments / returns close the oldest debts first (FIFO).
CREATE OR REPLACE FUNCTION public.dist_debt_aging(p_date date DEFAULT NULL)
RETURNS TABLE (client_id uuid, balance numeric, d0_7 numeric, d8_15 numeric, d16_30 numeric, d31_60 numeric, d61_90 numeric, d90 numeric, oldest date)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid := public.dist_require();
  v_d date := COALESCE(p_date, public.dist_today());
BEGIN
  RETURN QUERY
  WITH l AS (
    SELECT x.client_id, x.entry_date, x.id, x.amount FROM public.dist_client_ledger x
    WHERE x.company_id = v_company_id AND x.entry_date <= v_d
  ), credit AS (
    SELECT l.client_id, -sum(l.amount) c FROM l WHERE l.amount < 0 GROUP BY l.client_id
  ), deb AS (
    SELECT l.client_id, l.entry_date, l.amount,
           sum(l.amount) OVER (PARTITION BY l.client_id ORDER BY l.entry_date, l.id) cum
    FROM l WHERE l.amount > 0
  ), rem AS (
    SELECT d.client_id, d.entry_date, GREATEST(0, LEAST(d.amount, d.cum - COALESCE(c.c, 0))) r
    FROM deb d LEFT JOIN credit c ON c.client_id = d.client_id
  ), bal AS (
    SELECT l.client_id, sum(l.amount) b FROM l GROUP BY l.client_id
  )
  SELECT b.client_id, b.b::numeric,
    COALESCE(sum(r.r) FILTER (WHERE v_d - r.entry_date <= 7), 0)::numeric,
    COALESCE(sum(r.r) FILTER (WHERE v_d - r.entry_date BETWEEN 8 AND 15), 0)::numeric,
    COALESCE(sum(r.r) FILTER (WHERE v_d - r.entry_date BETWEEN 16 AND 30), 0)::numeric,
    COALESCE(sum(r.r) FILTER (WHERE v_d - r.entry_date BETWEEN 31 AND 60), 0)::numeric,
    COALESCE(sum(r.r) FILTER (WHERE v_d - r.entry_date BETWEEN 61 AND 90), 0)::numeric,
    COALESCE(sum(r.r) FILTER (WHERE v_d - r.entry_date > 90), 0)::numeric,
    min(r.entry_date) FILTER (WHERE r.r > 0)
  FROM bal b LEFT JOIN rem r ON r.client_id = b.client_id
  WHERE b.b <> 0
  GROUP BY b.client_id, b.b;
END;
$$;

-- Client statement (akt sverka).
CREATE OR REPLACE FUNCTION public.dist_client_statement(p_client uuid, p_from date, p_to date)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid := public.dist_require();
  v_open numeric;
  v_rows jsonb;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.dist_clients WHERE id = p_client AND company_id = v_company_id) THEN RAISE EXCEPTION 'not_found'; END IF;
  SELECT COALESCE(sum(amount), 0) INTO v_open FROM public.dist_client_ledger WHERE client_id = p_client AND entry_date < p_from;
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'date', l.entry_date, 'kind', l.kind, 'amount', l.amount, 'note', l.note,
      'order_id', l.order_id, 'order_number', o.number, 'order_type', o.order_type,
      'payment_id', l.payment_id, 'payment_number', p.number, 'method', p.method) ORDER BY l.entry_date, l.id), '[]'::jsonb)
  INTO v_rows
  FROM public.dist_client_ledger l
  LEFT JOIN public.dist_orders o ON o.id = l.order_id
  LEFT JOIN public.dist_payments p ON p.id = l.payment_id
  WHERE l.client_id = p_client AND l.entry_date BETWEEN p_from AND p_to;
  RETURN jsonb_build_object('opening', v_open, 'rows', v_rows,
    'closing', v_open + COALESCE((SELECT sum(amount) FROM public.dist_client_ledger WHERE client_id = p_client AND entry_date BETWEEN p_from AND p_to), 0));
END;
$$;

-- Posted sales (shipped / delivered orders) by ship date, aggregated per day / agent / expeditor / client / product.
CREATE OR REPLACE FUNCTION public.dist_sales_report(p_from date, p_to date)
RETURNS TABLE (day date, order_type text, agent_id uuid, expeditor_id uuid, client_id uuid, product_id uuid,
               orders bigint, qty numeric, amount numeric, cost numeric)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE v_company_id uuid := public.dist_require();
BEGIN
  RETURN QUERY
  SELECT o.ship_date, o.order_type, o.agent_id, o.expeditor_id, o.client_id, i.product_id,
         count(DISTINCT o.id), sum(i.qty - i.return_qty)::numeric, sum(i.amount)::numeric, sum(round((i.qty - i.return_qty) * i.cost, 2))::numeric
  FROM public.dist_orders o JOIN public.dist_order_items i ON i.order_id = o.id
  WHERE o.company_id = v_company_id AND o.status IN ('shipped', 'delivered') AND o.ship_date BETWEEN p_from AND p_to
  GROUP BY 1, 2, 3, 4, 5, 6;
END;
$$;

-- Stock movement per warehouse + product over a period.
CREATE OR REPLACE FUNCTION public.dist_stock_report(p_from date, p_to date, p_warehouse uuid DEFAULT NULL)
RETURNS TABLE (warehouse_id uuid, product_id uuid, opening numeric, qty_in numeric, qty_out numeric, closing numeric, value numeric)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE v_company_id uuid := public.dist_require();
BEGIN
  RETURN QUERY
  SELECT m.warehouse_id, m.product_id,
    COALESCE(sum(m.qty) FILTER (WHERE m.move_date < p_from), 0)::numeric,
    COALESCE(sum(m.qty) FILTER (WHERE m.move_date BETWEEN p_from AND p_to AND m.qty > 0), 0)::numeric,
    COALESCE(-sum(m.qty) FILTER (WHERE m.move_date BETWEEN p_from AND p_to AND m.qty < 0), 0)::numeric,
    COALESCE(sum(m.qty) FILTER (WHERE m.move_date <= p_to), 0)::numeric,
    round(COALESCE(sum(m.qty * m.cost) FILTER (WHERE m.move_date <= p_to), 0), 2)::numeric
  FROM public.dist_stock_moves m
  WHERE m.company_id = v_company_id AND (p_warehouse IS NULL OR m.warehouse_id = p_warehouse) AND m.move_date <= p_to
  GROUP BY m.warehouse_id, m.product_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.dist_cash_report(p_from date, p_to date)
RETURNS TABLE (cashbox_id uuid, opening numeric, income numeric, expense numeric, closing numeric)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE v_company_id uuid := public.dist_require();
BEGIN
  RETURN QUERY
  SELECT b.id,
    COALESCE(sum(m.amount) FILTER (WHERE m.move_date < p_from), 0)::numeric,
    COALESCE(sum(m.amount) FILTER (WHERE m.move_date BETWEEN p_from AND p_to AND m.amount > 0), 0)::numeric,
    COALESCE(-sum(m.amount) FILTER (WHERE m.move_date BETWEEN p_from AND p_to AND m.amount < 0), 0)::numeric,
    COALESCE(sum(m.amount) FILTER (WHERE m.move_date <= p_to), 0)::numeric
  FROM public.dist_cashboxes b
  LEFT JOIN public.dist_cash_moves m ON m.cashbox_id = b.id AND NOT m.is_cancelled
  WHERE b.company_id = v_company_id
  GROUP BY b.id;
END;
$$;

CREATE OR REPLACE FUNCTION public.dist_supplier_balances()
RETURNS TABLE (supplier_id uuid, received numeric, returned numeric, paid numeric, balance numeric)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE v_company_id uuid := public.dist_require();
BEGIN
  RETURN QUERY
  SELECT s.id,
    COALESCE((SELECT sum(total) FROM public.dist_stock_docs d WHERE d.supplier_id = s.id AND d.kind = 'receipt' AND d.status = 'posted'), 0)::numeric,
    COALESCE((SELECT sum(total) FROM public.dist_stock_docs d WHERE d.supplier_id = s.id AND d.kind = 'supplier_return' AND d.status = 'posted'), 0)::numeric,
    COALESCE((SELECT -sum(amount) FROM public.dist_cash_moves m WHERE m.supplier_id = s.id AND m.kind = 'supplier_payment' AND NOT m.is_cancelled), 0)::numeric,
    (COALESCE((SELECT sum(total) FROM public.dist_stock_docs d WHERE d.supplier_id = s.id AND d.kind = 'receipt' AND d.status = 'posted'), 0)
     - COALESCE((SELECT sum(total) FROM public.dist_stock_docs d WHERE d.supplier_id = s.id AND d.kind = 'supplier_return' AND d.status = 'posted'), 0)
     - COALESCE((SELECT -sum(amount) FROM public.dist_cash_moves m WHERE m.supplier_id = s.id AND m.kind = 'supplier_payment' AND NOT m.is_cancelled), 0))::numeric
  FROM public.dist_suppliers s WHERE s.company_id = v_company_id;
END;
$$;

-- Home page numbers.
CREATE OR REPLACE FUNCTION public.dist_dashboard(p_from date, p_to date)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid := public.dist_require();
  v jsonb;
BEGIN
  SELECT jsonb_build_object(
    'sales', COALESCE((SELECT sum(total) FROM public.dist_orders WHERE company_id = v_company_id AND order_type = 'sale' AND status IN ('shipped', 'delivered') AND ship_date BETWEEN p_from AND p_to), 0),
    'returns', COALESCE((SELECT sum(total) FROM public.dist_orders WHERE company_id = v_company_id AND order_type = 'shelf_return' AND status IN ('shipped', 'delivered') AND ship_date BETWEEN p_from AND p_to), 0),
    'cost', COALESCE((SELECT sum(round((i.qty - i.return_qty) * i.cost, 2)) FROM public.dist_order_items i JOIN public.dist_orders o ON o.id = i.order_id
                      WHERE o.company_id = v_company_id AND o.order_type = 'sale' AND o.status IN ('shipped', 'delivered') AND o.ship_date BETWEEN p_from AND p_to), 0),
    'orders', (SELECT count(*) FROM public.dist_orders WHERE company_id = v_company_id AND order_type = 'sale' AND order_date BETWEEN p_from AND p_to AND status <> 'cancelled'),
    'new_orders', (SELECT count(*) FROM public.dist_orders WHERE company_id = v_company_id AND status = 'new'),
    'new_orders_sum', COALESCE((SELECT sum(total) FROM public.dist_orders WHERE company_id = v_company_id AND status = 'new' AND order_type = 'sale'), 0),
    'shipped_orders', (SELECT count(*) FROM public.dist_orders WHERE company_id = v_company_id AND status = 'shipped'),
    'payments', COALESCE((SELECT sum(amount) FROM public.dist_payments WHERE company_id = v_company_id AND status = 'approved' AND pay_date BETWEEN p_from AND p_to), 0),
    'pending_payments', COALESCE((SELECT sum(amount) FROM public.dist_payments WHERE company_id = v_company_id AND status = 'pending'), 0),
    'pending_count', (SELECT count(*) FROM public.dist_payments WHERE company_id = v_company_id AND status = 'pending'),
    'debt', COALESCE((SELECT sum(amount) FROM public.dist_client_ledger WHERE company_id = v_company_id), 0),
    'akb', (SELECT count(DISTINCT client_id) FROM public.dist_orders WHERE company_id = v_company_id AND order_type = 'sale' AND status IN ('shipped', 'delivered') AND ship_date BETWEEN p_from AND p_to),
    'clients', (SELECT count(*) FROM public.dist_clients WHERE company_id = v_company_id AND is_active),
    'visits', (SELECT count(*) FROM public.dist_visits WHERE company_id = v_company_id AND visit_date BETWEEN p_from AND p_to),
    'cash', COALESCE((SELECT sum(amount) FROM public.dist_cash_moves WHERE company_id = v_company_id AND NOT is_cancelled), 0),
    'stock_value', COALESCE((SELECT sum(round(qty * avg_cost, 2)) FROM public.dist_stock WHERE company_id = v_company_id), 0),
    'by_day', COALESCE((SELECT jsonb_agg(jsonb_build_object('day', d, 'amount', a) ORDER BY d) FROM (
        SELECT ship_date d, sum(total) a FROM public.dist_orders WHERE company_id = v_company_id AND order_type = 'sale' AND status IN ('shipped', 'delivered')
          AND ship_date BETWEEN p_from AND p_to GROUP BY ship_date) x), '[]'::jsonb),
    'by_agent', COALESCE((SELECT jsonb_agg(jsonb_build_object('agent_id', a, 'amount', s, 'orders', n, 'akb', k)) FROM (
        SELECT agent_id a, sum(total) s, count(*) n, count(DISTINCT client_id) k FROM public.dist_orders WHERE company_id = v_company_id AND order_type = 'sale'
          AND status IN ('shipped', 'delivered') AND ship_date BETWEEN p_from AND p_to GROUP BY agent_id) x), '[]'::jsonb)
  ) INTO v;
  RETURN v;
END;
$$;

-- ── 11. Grants ─────────────────────────────────────────────────────────────────────
DO $$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'dist_save_reference(text,uuid,text,boolean)', 'dist_save_warehouse(uuid,jsonb)', 'dist_save_cashbox(uuid,jsonb)',
    'dist_save_supplier(uuid,jsonb)', 'dist_save_price_type(uuid,jsonb)', 'dist_save_product(uuid,jsonb)',
    'dist_set_prices(uuid,jsonb)', 'dist_import_products(jsonb)', 'dist_save_client(uuid,jsonb)',
    'dist_set_client_opening(uuid,numeric,date)', 'dist_bulk_clients(uuid[],jsonb)', 'dist_import_clients(jsonb)',
    'dist_avail(uuid)', 'dist_post_doc(jsonb)', 'dist_cancel_doc(uuid)', 'dist_price_of(uuid,uuid)',
    'dist_save_order(uuid,jsonb)', 'dist_set_status(uuid[],text,jsonb)', 'dist_order_group(uuid[],text,jsonb)',
    'dist_delete_order(uuid)', 'dist_partial_return(uuid,jsonb)', 'dist_return_by_order(uuid,jsonb)',
    'dist_record_payment(jsonb)', 'dist_decide_payments(uuid[],boolean,uuid)', 'dist_cancel_payment(uuid)',
    'dist_cash_entry(jsonb)', 'dist_cash_transfer(jsonb)', 'dist_supplier_payment(jsonb)', 'dist_cancel_cash_move(uuid)',
    'dist_record_visit(jsonb)', 'dist_delete_visit(uuid)', 'dist_client_balances()', 'dist_debt_aging(date)',
    'dist_client_statement(uuid,date,date)', 'dist_sales_report(date,date)', 'dist_stock_report(date,date,uuid)',
    'dist_cash_report(date,date)', 'dist_supplier_balances()', 'dist_dashboard(date,date)', 'dist_client_debt(uuid)',
    'dist_reserved(uuid,uuid,uuid)']
  LOOP
    EXECUTE 'REVOKE ALL ON FUNCTION public.' || f || ' FROM PUBLIC, anon';
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.' || f || ' TO authenticated';
  END LOOP;
END $$;
REVOKE ALL ON FUNCTION public.dist_today() FROM anon;
REVOKE ALL ON FUNCTION public.dist_check_date(date) FROM anon;

-- Default references for firms that already have the section on.
INSERT INTO public.dist_warehouses (company_id, name)
SELECT cf.company_id, 'Asosiy ombor' FROM public.company_features cf
WHERE cf.feature_key = 'distribution' AND NOT EXISTS (SELECT 1 FROM public.dist_warehouses w WHERE w.company_id = cf.company_id);
INSERT INTO public.dist_cashboxes (company_id, name, kind)
SELECT cf.company_id, 'Asosiy kassa', 'cash' FROM public.company_features cf
WHERE cf.feature_key = 'distribution' AND NOT EXISTS (SELECT 1 FROM public.dist_cashboxes b WHERE b.company_id = cf.company_id);
INSERT INTO public.dist_price_types (company_id, name, kind, is_default)
SELECT cf.company_id, 'Sotuv narxi', 'sale', true FROM public.company_features cf
WHERE cf.feature_key = 'distribution' AND NOT EXISTS (SELECT 1 FROM public.dist_price_types t WHERE t.company_id = cf.company_id AND t.kind = 'sale');
INSERT INTO public.dist_price_types (company_id, name, kind, is_default)
SELECT cf.company_id, 'Kirim narxi', 'purchase', true FROM public.company_features cf
WHERE cf.feature_key = 'distribution' AND NOT EXISTS (SELECT 1 FROM public.dist_price_types t WHERE t.company_id = cf.company_id AND t.kind = 'purchase');

-- Firms that switch the section on later get the same defaults.
CREATE OR REPLACE FUNCTION public.dist_feature_defaults()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.feature_key = 'distribution' AND NEW.is_active THEN
    INSERT INTO public.dist_warehouses (company_id, name) SELECT NEW.company_id, 'Asosiy ombor'
    WHERE NOT EXISTS (SELECT 1 FROM public.dist_warehouses WHERE company_id = NEW.company_id);
    INSERT INTO public.dist_cashboxes (company_id, name, kind) SELECT NEW.company_id, 'Asosiy kassa', 'cash'
    WHERE NOT EXISTS (SELECT 1 FROM public.dist_cashboxes WHERE company_id = NEW.company_id);
    INSERT INTO public.dist_price_types (company_id, name, kind, is_default) SELECT NEW.company_id, 'Sotuv narxi', 'sale', true
    WHERE NOT EXISTS (SELECT 1 FROM public.dist_price_types WHERE company_id = NEW.company_id AND kind = 'sale');
    INSERT INTO public.dist_price_types (company_id, name, kind, is_default) SELECT NEW.company_id, 'Kirim narxi', 'purchase', true
    WHERE NOT EXISTS (SELECT 1 FROM public.dist_price_types WHERE company_id = NEW.company_id AND kind = 'purchase');
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.dist_feature_defaults() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS dist_feature_defaults_trg ON public.company_features;
CREATE TRIGGER dist_feature_defaults_trg AFTER INSERT OR UPDATE OF is_active ON public.company_features
FOR EACH ROW EXECUTE FUNCTION public.dist_feature_defaults();

-- ── 12. Team: agent price types point to dist_price_types ─────────────────────────
CREATE OR REPLACE FUNCTION public.dist_save_staff_v2(p_user_ids uuid[], p_data jsonb)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid := public.dist_require();
  v_id uuid;
  v_n integer := 0;
  v_sup uuid := NULLIF(p_data->>'supervisor_id', '')::uuid;
  v_pls uuid[];
BEGIN
  IF NOT public.dist_is_admin() THEN RAISE EXCEPTION 'forbidden'; END IF;
  IF p_data ? 'supervisor_id' AND v_sup IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM public.dist_staff WHERE user_id = v_sup AND company_id = v_company_id AND is_supervisor) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'supervisor';
  END IF;
  IF p_data ? 'agent_type' AND p_data->>'agent_type' NOT IN ('agent', 'van', 'merchandiser') THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'agent_type';
  END IF;
  IF p_data ? 'price_list_ids' THEN
    -- Agent price types = the module's own SALE price types (was retail price_lists).
    SELECT COALESCE(array_agg(pt.id), '{}') INTO v_pls FROM public.dist_price_types pt
    WHERE pt.company_id = v_company_id AND pt.kind = 'sale'
      AND pt.id IN (SELECT x::uuid FROM jsonb_array_elements_text(p_data->'price_list_ids') x);
  END IF;
  FOREACH v_id IN ARRAY COALESCE(p_user_ids, '{}') LOOP
    IF NOT EXISTS (SELECT 1 FROM public.users WHERE id = v_id AND company_id = v_company_id) THEN CONTINUE; END IF;
    INSERT INTO public.dist_staff (user_id, company_id) VALUES (v_id, v_company_id) ON CONFLICT (user_id) DO NOTHING;
    UPDATE public.dist_staff SET
      is_agent = CASE WHEN p_data ? 'is_agent' THEN COALESCE((p_data->>'is_agent')::boolean, false) ELSE is_agent END,
      is_expeditor = CASE WHEN p_data ? 'is_expeditor' THEN COALESCE((p_data->>'is_expeditor')::boolean, false) ELSE is_expeditor END,
      is_supervisor = CASE WHEN p_data ? 'is_supervisor' THEN COALESCE((p_data->>'is_supervisor')::boolean, false) ELSE is_supervisor END,
      code = CASE WHEN p_data ? 'code' THEN NULLIF(btrim(COALESCE(p_data->>'code', '')), '') ELSE code END,
      vehicle = CASE WHEN p_data ? 'vehicle' THEN NULLIF(btrim(COALESCE(p_data->>'vehicle', '')), '') ELSE vehicle END,
      address = CASE WHEN p_data ? 'address' THEN NULLIF(btrim(COALESCE(p_data->>'address', '')), '') ELSE address END,
      agent_type = CASE WHEN p_data ? 'agent_type' THEN p_data->>'agent_type' ELSE agent_type END,
      supervisor_id = CASE WHEN p_data ? 'supervisor_id' THEN v_sup ELSE supervisor_id END,
      price_list_ids = CASE WHEN p_data ? 'price_list_ids' THEN v_pls ELSE price_list_ids END,
      updated_at = now()
    WHERE user_id = v_id;
    v_n := v_n + 1;
  END LOOP;
  RETURN v_n;
END;
$$;
REVOKE ALL ON FUNCTION public.dist_save_staff_v2(uuid[], jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.dist_save_staff_v2(uuid[], jsonb) TO authenticated;


NOTIFY pgrst, 'reload schema';
