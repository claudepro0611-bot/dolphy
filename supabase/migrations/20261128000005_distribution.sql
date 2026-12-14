-- Distributsiya (Sales-Doctor-like) module for RETAIL firms, phase 1 (web).
-- Built on existing entities, nothing duplicated:
--   customers        + dist_customer_profiles (agent, visit days, territory,
--                      location, landmark, credit limit)
--   users            + dist_staff (agent / expeditor flags)
--   product_sizes    -> order lines; stock is RESERVED by 'new' / 'shipped'
--                      orders (available = stock - reserved), moved only on delivery
--   create_manual_sale -> a delivered order becomes an ordinary retail sale
--                      (stock out, nasiya debt for the whole amount, reports)
--   record_customer_payment -> money collected by an agent / expeditor is
--                      'pending' until the cashier approves it; approval posts
--                      a normal customer payment (kassa + debt).
-- Gate: feature 'distribution' (company_features) + permission 'distribution'
-- (fail-closed for staff, like prod_* keys).

-- ── Feature + permission ────────────────────────────────────────────────
INSERT INTO public.feature_definitions (key, name, description, price_usd, is_core, business_types)
VALUES ('distribution', 'Distributsiya', 'Agentlar, marshrut, buyurtmalar, ekspeditorlar, to''lov tasdiqlash (chakana mijozlar ustida)', 0, false, ARRAY['retail']::text[])
ON CONFLICT (key) DO NOTHING;

CREATE OR REPLACE FUNCTION public.dist_enabled()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT public.retail_enabled() AND EXISTS (
    SELECT 1 FROM public.company_features cf
    WHERE cf.company_id = public.get_company_id() AND cf.feature_key = 'distribution'
      AND cf.is_active AND (cf.expires_at IS NULL OR cf.expires_at > now()))
$$;
REVOKE ALL ON FUNCTION public.dist_enabled() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.dist_enabled() TO authenticated;

CREATE OR REPLACE FUNCTION public.has_permission(p_key text)
 RETURNS boolean
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_role text;
  v_permissions jsonb;
  v_prod_keys text[] := ARRAY[
    'prod_catalog', 'prod_production', 'prod_processing',
    'prod_receipts', 'prod_stock', 'prod_supply', 'prod_suppliers',
    'prod_milk', 'prod_lab',
    'prod_sales', 'prod_customer_payments',
    'prod_cash'
  ];
  v_shared_keys text[] := ARRAY[
    'dashboard', 'xarajatlar', 'hr', 'jamoa', 'sozlamalar'
  ];
  v_valid_keys text[] := ARRAY[
    'dashboard', 'pos', 'customers', 'inventory', 'kirim', 'chiqim', 'brak',
    'mahsulotlar', 'mahsulot_guruhi', 'reports', 'xarajatlar', 'marketing',
    'requests', 'hr', 'sozlamalar', 'jamoa', 'arxiv', 'nasiya',
    'reports_moliya', 'reports_foyda', 'reports_sotuvlar', 'reports_mijozlar',
    'reports_yetkazuvchilar', 'reports_kirim', 'reports_spisaniya',
    'reports_xarajatlar', 'reports_inventar',
    'peremeshenie', 'reports_peremeshenie',
    'yetkazuvchilar',
    'distribution',
    'prod_catalog', 'prod_production', 'prod_processing',
    'prod_receipts', 'prod_stock', 'prod_supply', 'prod_suppliers',
    'prod_milk', 'prod_lab',
    'prod_sales', 'prod_customer_payments',
    'prod_cash'
  ];
BEGIN
  IF NOT (p_key = ANY(v_valid_keys)) THEN
    RETURN false;
  END IF;

  SELECT u.role, u.permissions
  INTO v_role, v_permissions
  FROM public.users u
  WHERE u.id = auth.uid();

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  -- Module gate (before the owner shortcut).
  IF p_key = ANY(v_prod_keys) THEN
    IF NOT public.production_enabled() THEN
      RETURN false;
    END IF;
  ELSIF p_key = 'distribution' THEN
    IF NOT public.dist_enabled() THEN
      RETURN false;
    END IF;
  ELSIF NOT (p_key = ANY(v_shared_keys)) THEN
    IF NOT public.retail_enabled() THEN
      RETURN false;
    END IF;
  END IF;

  IF v_role = 'owner' THEN
    RETURN true;
  END IF;

  -- prod_* and distribution: fail closed when not explicitly granted.
  IF p_key = ANY(v_prod_keys) OR p_key = 'distribution' THEN
    IF v_permissions IS NULL OR NOT (v_permissions ? p_key) THEN
      RETURN false;
    END IF;
    RETURN COALESCE((v_permissions->>p_key)::boolean, false);
  END IF;

  IF v_permissions IS NOT NULL AND NOT (v_permissions ? p_key) THEN
    IF p_key = 'peremeshenie' THEN RETURN public.has_permission('inventory'); END IF;
    IF p_key = 'yetkazuvchilar' THEN RETURN public.has_permission('kirim'); END IF;
    IF p_key LIKE 'reports\_%' THEN RETURN public.has_permission('reports'); END IF;
  END IF;

  IF v_permissions IS NULL OR NOT (v_permissions ? p_key) THEN
    RETURN true;
  END IF;

  RETURN COALESCE((v_permissions->>p_key)::boolean, false);
END;
$function$;

-- Owner / admin (any branch role) of a retail firm with distribution on.
CREATE OR REPLACE FUNCTION public.dist_is_admin()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT EXISTS (SELECT 1 FROM public.users u
                 WHERE u.id = auth.uid() AND u.status = 'active' AND u.role IN ('owner', 'admin'))
$$;
REVOKE ALL ON FUNCTION public.dist_is_admin() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.dist_is_admin() TO authenticated;

CREATE OR REPLACE FUNCTION public.dist_require()
RETURNS uuid
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid := public.get_company_id();
BEGIN
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;
  IF NOT public.has_permission('distribution') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  RETURN v_company_id;
END;
$$;
REVOKE ALL ON FUNCTION public.dist_require() FROM PUBLIC, anon, authenticated;

-- ── Reference data ──────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.dist_territories (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 100),
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS dist_territories_name_uq ON public.dist_territories (company_id, lower(btrim(name)));

CREATE TABLE IF NOT EXISTS public.dist_reject_reasons (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 100),
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS dist_reject_reasons_name_uq ON public.dist_reject_reasons (company_id, lower(btrim(name)));

-- Agents / expeditors are existing users (Jamoa) with flags.
CREATE TABLE IF NOT EXISTS public.dist_staff (
  user_id uuid PRIMARY KEY REFERENCES public.users(id) ON DELETE CASCADE,
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  is_agent boolean NOT NULL DEFAULT false,
  is_expeditor boolean NOT NULL DEFAULT false,
  code text CHECK (code IS NULL OR length(code) <= 30),
  vehicle text CHECK (vehicle IS NULL OR length(vehicle) <= 60),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS dist_staff_company_idx ON public.dist_staff (company_id);

-- Distribution fields of an existing retail customer.
CREATE TABLE IF NOT EXISTS public.dist_customer_profiles (
  customer_id uuid PRIMARY KEY REFERENCES public.customers(id) ON DELETE CASCADE,
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  agent_id uuid REFERENCES public.users(id) ON DELETE SET NULL,
  territory_id uuid REFERENCES public.dist_territories(id) ON DELETE SET NULL,
  visit_days smallint[] NOT NULL DEFAULT '{}' CHECK (visit_days <@ ARRAY[1,2,3,4,5,6,7]::smallint[]),
  visit_period_weeks smallint NOT NULL DEFAULT 1 CHECK (visit_period_weeks BETWEEN 1 AND 4),
  lat numeric(9,6) CHECK (lat IS NULL OR lat BETWEEN -90 AND 90),
  lng numeric(9,6) CHECK (lng IS NULL OR lng BETWEEN -180 AND 180),
  landmark text CHECK (landmark IS NULL OR length(landmark) <= 200),
  credit_limit numeric(14,2) CHECK (credit_limit IS NULL OR credit_limit >= 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS dist_customer_profiles_company_idx ON public.dist_customer_profiles (company_id);
CREATE INDEX IF NOT EXISTS dist_customer_profiles_agent_idx ON public.dist_customer_profiles (agent_id);

-- ── Orders ──────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.dist_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  branch_id uuid NOT NULL REFERENCES public.branches(id) DEFERRABLE INITIALLY IMMEDIATE,
  number integer NOT NULL,
  customer_id uuid NOT NULL REFERENCES public.customers(id) DEFERRABLE INITIALLY IMMEDIATE,
  agent_id uuid REFERENCES public.users(id) ON DELETE SET NULL,
  expeditor_id uuid REFERENCES public.users(id) ON DELETE SET NULL,
  warehouse_id uuid NOT NULL REFERENCES public.warehouses(id) DEFERRABLE INITIALLY IMMEDIATE,
  order_date timestamptz NOT NULL DEFAULT now(),
  ship_date date NOT NULL,
  status text NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'shipped', 'delivered', 'cancelled')),
  note text CHECK (note IS NULL OR length(note) <= 500),
  total numeric(14,2) NOT NULL DEFAULT 0,
  transaction_id uuid REFERENCES public.transactions(id) ON DELETE SET NULL,
  cancel_reason text CHECK (cancel_reason IS NULL OR length(cancel_reason) <= 300),
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  shipped_at timestamptz,
  delivered_at timestamptz,
  cancelled_at timestamptz,
  UNIQUE (company_id, number)
);
CREATE INDEX IF NOT EXISTS dist_orders_company_ship_idx ON public.dist_orders (company_id, ship_date);
CREATE INDEX IF NOT EXISTS dist_orders_customer_idx ON public.dist_orders (customer_id);
CREATE INDEX IF NOT EXISTS dist_orders_status_idx ON public.dist_orders (company_id, status);

CREATE TABLE IF NOT EXISTS public.dist_order_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES public.dist_orders(id) ON DELETE CASCADE,
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  product_size_id uuid NOT NULL REFERENCES public.product_sizes(id) DEFERRABLE INITIALLY IMMEDIATE,
  product_id uuid NOT NULL,
  qty numeric(14,3) NOT NULL CHECK (qty > 0),
  delivered_qty numeric(14,3) CHECK (delivered_qty IS NULL OR delivered_qty >= 0),
  price numeric(14,2) NOT NULL CHECK (price >= 0),
  amount numeric(14,2) NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS dist_order_items_order_idx ON public.dist_order_items (order_id);
CREATE INDEX IF NOT EXISTS dist_order_items_ps_idx ON public.dist_order_items (product_size_id);

-- Visits that ended without an order (Отказы).
CREATE TABLE IF NOT EXISTS public.dist_visits (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  customer_id uuid NOT NULL REFERENCES public.customers(id) ON DELETE CASCADE,
  agent_id uuid REFERENCES public.users(id) ON DELETE SET NULL,
  visit_date date NOT NULL,
  reason_id uuid REFERENCES public.dist_reject_reasons(id) ON DELETE SET NULL,
  note text CHECK (note IS NULL OR length(note) <= 500),
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS dist_visits_company_date_idx ON public.dist_visits (company_id, visit_date);

-- Money collected in the field, waiting for the cashier.
CREATE TABLE IF NOT EXISTS public.dist_collections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  customer_id uuid NOT NULL REFERENCES public.customers(id) DEFERRABLE INITIALLY IMMEDIATE,
  order_id uuid REFERENCES public.dist_orders(id) ON DELETE SET NULL,
  collector_id uuid REFERENCES public.users(id) ON DELETE SET NULL,
  collector_role text NOT NULL DEFAULT 'expeditor' CHECK (collector_role IN ('agent', 'expeditor', 'office')),
  amount numeric(14,2) NOT NULL CHECK (amount > 0),
  method text NOT NULL DEFAULT 'cash' CHECK (method IN ('cash', 'card', 'transfer')),
  collected_on date NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  note text CHECK (note IS NULL OR length(note) <= 300),
  payment_id uuid,
  decided_by uuid,
  decided_at timestamptz,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS dist_collections_company_status_idx ON public.dist_collections (company_id, status);

-- Monthly plan per agent.
CREATE TABLE IF NOT EXISTS public.dist_plans (
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  agent_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  month date NOT NULL CHECK (extract(day FROM month) = 1),
  amount_target numeric(14,2) NOT NULL DEFAULT 0 CHECK (amount_target >= 0),
  akb_target integer NOT NULL DEFAULT 0 CHECK (akb_target >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, agent_id, month)
);

-- RLS: read own company (orders / visits / collections also by branch); writes via RPC only.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['dist_territories', 'dist_reject_reasons', 'dist_staff', 'dist_customer_profiles',
                           'dist_order_items', 'dist_plans'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', t || '_select', t);
    EXECUTE format('CREATE POLICY %I ON public.%I FOR SELECT TO authenticated USING (company_id = public.get_company_id())', t || '_select', t);
    EXECUTE format('REVOKE ALL ON public.%I FROM anon', t);
    EXECUTE format('REVOKE INSERT, UPDATE, DELETE ON public.%I FROM authenticated', t);
    EXECUTE format('GRANT SELECT ON public.%I TO authenticated', t);
  END LOOP;
END $$;

ALTER TABLE public.dist_orders ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS dist_orders_select ON public.dist_orders;
CREATE POLICY dist_orders_select ON public.dist_orders FOR SELECT TO authenticated
  USING (company_id = public.get_company_id() AND branch_id = ANY (public.get_branch_ids()));
REVOKE ALL ON public.dist_orders FROM anon;
REVOKE INSERT, UPDATE, DELETE ON public.dist_orders FROM authenticated;
GRANT SELECT ON public.dist_orders TO authenticated;

ALTER TABLE public.dist_visits ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS dist_visits_select ON public.dist_visits;
CREATE POLICY dist_visits_select ON public.dist_visits FOR SELECT TO authenticated
  USING (company_id = public.get_company_id());
REVOKE ALL ON public.dist_visits FROM anon;
REVOKE INSERT, UPDATE, DELETE ON public.dist_visits FROM authenticated;
GRANT SELECT ON public.dist_visits TO authenticated;

ALTER TABLE public.dist_collections ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS dist_collections_select ON public.dist_collections;
CREATE POLICY dist_collections_select ON public.dist_collections FOR SELECT TO authenticated
  USING (company_id = public.get_company_id());
REVOKE ALL ON public.dist_collections FROM anon;
REVOKE INSERT, UPDATE, DELETE ON public.dist_collections FROM authenticated;
GRANT SELECT ON public.dist_collections TO authenticated;

-- ── Settings RPCs ───────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.dist_save_reference(p_kind text, p_id uuid, p_name text, p_is_active boolean)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid := public.dist_require();
  v_id uuid;
BEGIN
  IF NOT public.dist_is_admin() THEN RAISE EXCEPTION 'forbidden'; END IF;
  IF p_kind NOT IN ('territory', 'reject_reason') OR NULLIF(btrim(COALESCE(p_name, '')), '') IS NULL THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;
  IF p_kind = 'territory' THEN
    IF p_id IS NULL THEN
      INSERT INTO public.dist_territories (company_id, name, is_active) VALUES (v_company_id, btrim(p_name), COALESCE(p_is_active, true)) RETURNING id INTO v_id;
    ELSE
      UPDATE public.dist_territories SET name = btrim(p_name), is_active = COALESCE(p_is_active, is_active)
      WHERE id = p_id AND company_id = v_company_id RETURNING id INTO v_id;
    END IF;
  ELSE
    IF p_id IS NULL THEN
      INSERT INTO public.dist_reject_reasons (company_id, name, is_active) VALUES (v_company_id, btrim(p_name), COALESCE(p_is_active, true)) RETURNING id INTO v_id;
    ELSE
      UPDATE public.dist_reject_reasons SET name = btrim(p_name), is_active = COALESCE(p_is_active, is_active)
      WHERE id = p_id AND company_id = v_company_id RETURNING id INTO v_id;
    END IF;
  END IF;
  IF v_id IS NULL THEN RAISE EXCEPTION 'not_found'; END IF;
  RETURN v_id;
EXCEPTION WHEN unique_violation THEN
  RAISE EXCEPTION 'duplicate_name';
END;
$$;

CREATE OR REPLACE FUNCTION public.dist_save_staff(p_user_id uuid, p_is_agent boolean, p_is_expeditor boolean, p_code text, p_vehicle text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid := public.dist_require();
BEGIN
  IF NOT public.dist_is_admin() THEN RAISE EXCEPTION 'forbidden'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.users WHERE id = p_user_id AND company_id = v_company_id) THEN
    RAISE EXCEPTION 'not_found';
  END IF;
  INSERT INTO public.dist_staff (user_id, company_id, is_agent, is_expeditor, code, vehicle, updated_at)
  VALUES (p_user_id, v_company_id, COALESCE(p_is_agent, false), COALESCE(p_is_expeditor, false),
          NULLIF(btrim(COALESCE(p_code, '')), ''), NULLIF(btrim(COALESCE(p_vehicle, '')), ''), now())
  ON CONFLICT (user_id) DO UPDATE SET
    is_agent = EXCLUDED.is_agent, is_expeditor = EXCLUDED.is_expeditor,
    code = EXCLUDED.code, vehicle = EXCLUDED.vehicle, updated_at = now();
END;
$$;

CREATE OR REPLACE FUNCTION public.dist_save_customer_profile(p_customer_id uuid, p_data jsonb)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid := public.dist_require();
  v_branch uuid;
  v_agent uuid := NULLIF(p_data->>'agent_id', '')::uuid;
  v_territory uuid := NULLIF(p_data->>'territory_id', '')::uuid;
  v_days smallint[];
  v_credit numeric := NULLIF(p_data->>'credit_limit', '')::numeric;
BEGIN
  SELECT branch_id INTO v_branch FROM public.customers WHERE id = p_customer_id AND company_id = v_company_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'not_found'; END IF;
  PERFORM public.assert_branch_access(v_branch);
  IF v_agent IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.dist_staff WHERE user_id = v_agent AND company_id = v_company_id AND is_agent) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'agent';
  END IF;
  IF v_territory IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.dist_territories WHERE id = v_territory AND company_id = v_company_id) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'territory';
  END IF;
  SELECT COALESCE(array_agg(DISTINCT d::smallint ORDER BY d::smallint), '{}')
    INTO v_days
  FROM jsonb_array_elements_text(COALESCE(p_data->'visit_days', '[]'::jsonb)) AS d;
  INSERT INTO public.dist_customer_profiles (customer_id, company_id, agent_id, territory_id, visit_days, visit_period_weeks,
                                             lat, lng, landmark, credit_limit, updated_at)
  VALUES (p_customer_id, v_company_id, v_agent, v_territory, v_days,
          COALESCE(NULLIF(p_data->>'visit_period_weeks', '')::smallint, 1),
          NULLIF(p_data->>'lat', '')::numeric, NULLIF(p_data->>'lng', '')::numeric,
          NULLIF(btrim(COALESCE(p_data->>'landmark', '')), ''), v_credit, now())
  ON CONFLICT (customer_id) DO UPDATE SET
    agent_id = EXCLUDED.agent_id, territory_id = EXCLUDED.territory_id, visit_days = EXCLUDED.visit_days,
    visit_period_weeks = EXCLUDED.visit_period_weeks, lat = EXCLUDED.lat, lng = EXCLUDED.lng,
    landmark = EXCLUDED.landmark, credit_limit = EXCLUDED.credit_limit, updated_at = now();
END;
$$;

-- Bulk: one agent / territory / visit days for many customers (route builder).
CREATE OR REPLACE FUNCTION public.dist_bulk_assign(p_customer_ids uuid[], p_data jsonb)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid := public.dist_require();
  v_id uuid;
  v_n integer := 0;
  v_days smallint[];
BEGIN
  IF p_data ? 'agent_id' AND NULLIF(p_data->>'agent_id', '') IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM public.dist_staff WHERE user_id = (p_data->>'agent_id')::uuid AND company_id = v_company_id AND is_agent) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'agent';
  END IF;
  IF p_data ? 'visit_days' THEN
    SELECT COALESCE(array_agg(DISTINCT d::smallint ORDER BY d::smallint), '{}') INTO v_days
    FROM jsonb_array_elements_text(p_data->'visit_days') AS d;
  END IF;
  FOREACH v_id IN ARRAY COALESCE(p_customer_ids, '{}') LOOP
    IF NOT EXISTS (SELECT 1 FROM public.customers c WHERE c.id = v_id AND c.company_id = v_company_id
                   AND c.branch_id = ANY (public.get_branch_ids())) THEN
      CONTINUE;
    END IF;
    INSERT INTO public.dist_customer_profiles (customer_id, company_id) VALUES (v_id, v_company_id)
    ON CONFLICT (customer_id) DO NOTHING;
    UPDATE public.dist_customer_profiles SET
      agent_id = CASE WHEN p_data ? 'agent_id' THEN NULLIF(p_data->>'agent_id', '')::uuid ELSE agent_id END,
      territory_id = CASE WHEN p_data ? 'territory_id' THEN NULLIF(p_data->>'territory_id', '')::uuid ELSE territory_id END,
      visit_days = CASE WHEN p_data ? 'visit_days' THEN v_days ELSE visit_days END,
      updated_at = now()
    WHERE customer_id = v_id;
    v_n := v_n + 1;
  END LOOP;
  RETURN v_n;
END;
$$;

CREATE OR REPLACE FUNCTION public.dist_save_plan(p_agent_id uuid, p_month date, p_amount numeric, p_akb integer)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid := public.dist_require();
BEGIN
  IF NOT public.dist_is_admin() THEN RAISE EXCEPTION 'forbidden'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.dist_staff WHERE user_id = p_agent_id AND company_id = v_company_id AND is_agent) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'agent';
  END IF;
  INSERT INTO public.dist_plans (company_id, agent_id, month, amount_target, akb_target, updated_at)
  VALUES (v_company_id, p_agent_id, date_trunc('month', p_month)::date, GREATEST(COALESCE(p_amount, 0), 0), GREATEST(COALESCE(p_akb, 0), 0), now())
  ON CONFLICT (company_id, agent_id, month) DO UPDATE SET
    amount_target = EXCLUDED.amount_target, akb_target = EXCLUDED.akb_target, updated_at = now();
END;
$$;

-- ── Stock reservation ───────────────────────────────────────────────────
-- Reserved = lines of 'new' / 'shipped' orders (goods promised, not yet sold).
CREATE OR REPLACE FUNCTION public.dist_reserved(p_product_size_id uuid, p_exclude_order uuid DEFAULT NULL)
RETURNS numeric
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT COALESCE(sum(i.qty), 0)
  FROM public.dist_order_items i
  JOIN public.dist_orders o ON o.id = i.order_id
  WHERE i.product_size_id = p_product_size_id AND o.status IN ('new', 'shipped')
    AND (p_exclude_order IS NULL OR o.id <> p_exclude_order)
$$;
REVOKE ALL ON FUNCTION public.dist_reserved(uuid, uuid) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.dist_stock(p_warehouse_id uuid)
RETURNS TABLE (product_size_id uuid, stock numeric, reserved numeric, available numeric)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid := public.dist_require();
BEGIN
  RETURN QUERY
  SELECT ps.id, ps.stock, COALESCE(r.q, 0), ps.stock - COALESCE(r.q, 0)
  FROM public.product_sizes ps
  LEFT JOIN (
    SELECT i.product_size_id, sum(i.qty) q
    FROM public.dist_order_items i JOIN public.dist_orders o ON o.id = i.order_id
    WHERE o.company_id = v_company_id AND o.status IN ('new', 'shipped') AND o.warehouse_id = p_warehouse_id
    GROUP BY i.product_size_id
  ) r ON r.product_size_id = ps.id
  WHERE ps.company_id = v_company_id AND ps.warehouse_id = p_warehouse_id
    AND ps.branch_id = ANY (public.get_branch_ids());
END;
$$;

-- ── Orders ──────────────────────────────────────────────────────────────
-- p_data: customer_id, warehouse_id, ship_date, agent_id, note, force_credit (admin),
--         items[{product_size_id, qty, price?}] (price only honoured for admins;
--         otherwise customer price list -> shelf price).
CREATE OR REPLACE FUNCTION public.dist_save_order(p_id uuid, p_data jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid := public.dist_require();
  v_admin boolean := public.dist_is_admin();
  v_order public.dist_orders%ROWTYPE;
  v_customer public.customers%ROWTYPE;
  v_wh public.warehouses%ROWTYPE;
  v_agent uuid := NULLIF(p_data->>'agent_id', '')::uuid;
  v_ship date := NULLIF(p_data->>'ship_date', '')::date;
  v_item jsonb;
  v_ps public.product_sizes%ROWTYPE;
  v_qty numeric;
  v_price numeric;
  v_total numeric := 0;
  v_avail numeric;
  v_limit numeric;
  v_debt numeric;
  v_open numeric;
  v_number integer;
  v_seen uuid[] := '{}';
BEGIN
  IF jsonb_typeof(p_data->'items') <> 'array' OR jsonb_array_length(p_data->'items') = 0 OR jsonb_array_length(p_data->'items') > 300 THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'items';
  END IF;

  IF p_id IS NOT NULL THEN
    SELECT * INTO v_order FROM public.dist_orders WHERE id = p_id AND company_id = v_company_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'not_found'; END IF;
    IF v_order.status <> 'new' THEN RAISE EXCEPTION 'order_locked'; END IF;
  END IF;

  SELECT * INTO v_customer FROM public.customers
  WHERE id = COALESCE(NULLIF(p_data->>'customer_id', '')::uuid, v_order.customer_id) AND company_id = v_company_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'customer'; END IF;
  PERFORM public.assert_branch_access(v_customer.branch_id);

  SELECT * INTO v_wh FROM public.warehouses
  WHERE id = COALESCE(NULLIF(p_data->>'warehouse_id', '')::uuid, v_order.warehouse_id) AND company_id = v_company_id;
  IF NOT FOUND OR v_wh.branch_id IS DISTINCT FROM v_customer.branch_id THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'warehouse';
  END IF;

  IF v_ship IS NULL THEN v_ship := COALESCE(v_order.ship_date, ((now() AT TIME ZONE 'Asia/Tashkent')::date + 1)); END IF;
  IF v_ship < (now() AT TIME ZONE 'Asia/Tashkent')::date - 31 OR v_ship > (now() AT TIME ZONE 'Asia/Tashkent')::date + 60 THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'ship_date';
  END IF;

  IF v_agent IS NULL THEN
    v_agent := COALESCE(v_order.agent_id,
      (SELECT agent_id FROM public.dist_customer_profiles WHERE customer_id = v_customer.id),
      (SELECT user_id FROM public.dist_staff WHERE user_id = auth.uid() AND is_agent));
  ELSIF NOT EXISTS (SELECT 1 FROM public.dist_staff WHERE user_id = v_agent AND company_id = v_company_id AND is_agent) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'agent';
  END IF;

  IF p_id IS NULL THEN
    PERFORM pg_advisory_xact_lock(hashtext('dist_order_number:' || v_company_id::text));
    SELECT COALESCE(max(number), 0) + 1 INTO v_number FROM public.dist_orders WHERE company_id = v_company_id;
    INSERT INTO public.dist_orders (company_id, branch_id, number, customer_id, agent_id, warehouse_id, ship_date, note, created_by)
    VALUES (v_company_id, v_customer.branch_id, v_number, v_customer.id, v_agent, v_wh.id, v_ship,
            NULLIF(btrim(COALESCE(p_data->>'note', '')), ''), auth.uid())
    RETURNING * INTO v_order;
  ELSE
    UPDATE public.dist_orders SET customer_id = v_customer.id, branch_id = v_customer.branch_id, agent_id = v_agent,
      warehouse_id = v_wh.id, ship_date = v_ship, note = NULLIF(btrim(COALESCE(p_data->>'note', '')), ''), updated_at = now()
    WHERE id = v_order.id RETURNING * INTO v_order;
    DELETE FROM public.dist_order_items WHERE order_id = v_order.id;
  END IF;

  FOR v_item IN SELECT * FROM jsonb_array_elements(p_data->'items') LOOP
    v_qty := round(NULLIF(v_item->>'qty', '')::numeric, 3);
    IF v_qty IS NULL OR v_qty <= 0 OR v_qty > 999999 THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'qty';
    END IF;
    SELECT * INTO v_ps FROM public.product_sizes
    WHERE id = NULLIF(v_item->>'product_size_id', '')::uuid AND company_id = v_company_id AND warehouse_id = v_wh.id
    FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'product_size'; END IF;
    IF v_ps.id = ANY (v_seen) THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'duplicate_line'; END IF;
    v_seen := v_seen || v_ps.id;

    v_avail := v_ps.stock - public.dist_reserved(v_ps.id, v_order.id);
    IF v_qty > v_avail THEN
      RAISE EXCEPTION 'insufficient_stock' USING DETAIL = v_ps.id::text || ':' || GREATEST(v_avail, 0)::text;
    END IF;

    IF v_admin AND NULLIF(v_item->>'price', '') IS NOT NULL THEN
      v_price := round((v_item->>'price')::numeric, 2);
      IF v_price < 0 THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'price'; END IF;
    ELSE
      v_price := COALESCE(
        CASE WHEN v_customer.price_list_id IS NOT NULL THEN public.price_list_price(v_customer.price_list_id, v_ps.id) END,
        NULLIF(v_ps.selling_price, 0),
        (SELECT price FROM public.products WHERE id = v_ps.product_id), 0);
    END IF;

    INSERT INTO public.dist_order_items (order_id, company_id, product_size_id, product_id, qty, price, amount)
    VALUES (v_order.id, v_company_id, v_ps.id, v_ps.product_id, v_qty, v_price, round(v_qty * v_price, 2));
    v_total := v_total + round(v_qty * v_price, 2);
  END LOOP;

  -- Credit limit: current debt + open (undelivered) orders + this order.
  SELECT credit_limit INTO v_limit FROM public.dist_customer_profiles WHERE customer_id = v_customer.id;
  IF v_limit IS NOT NULL AND NOT (v_admin AND COALESCE((p_data->>'force_credit')::boolean, false)) THEN
    v_debt := GREATEST(public.get_customer_nasiya_balance(v_customer.id), 0);
    SELECT COALESCE(sum(total), 0) INTO v_open FROM public.dist_orders
    WHERE customer_id = v_customer.id AND status IN ('new', 'shipped') AND id <> v_order.id;
    IF v_debt + v_open + v_total > v_limit THEN
      RAISE EXCEPTION 'credit_limit' USING DETAIL = (v_limit - v_debt - v_open)::text;
    END IF;
  END IF;

  UPDATE public.dist_orders SET total = v_total, updated_at = now() WHERE id = v_order.id;
  RETURN jsonb_build_object('id', v_order.id, 'number', v_order.number, 'total', v_total);
END;
$$;

-- Group actions: assign expeditor, ship, back to new, cancel.
CREATE OR REPLACE FUNCTION public.dist_order_action(p_ids uuid[], p_action text, p_expeditor_id uuid DEFAULT NULL, p_reason text DEFAULT NULL)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid := public.dist_require();
  v_o public.dist_orders%ROWTYPE;
  v_n integer := 0;
BEGIN
  IF p_action NOT IN ('assign', 'ship', 'unship', 'cancel') THEN RAISE EXCEPTION 'invalid_input'; END IF;
  IF p_action = 'assign' AND p_expeditor_id IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM public.dist_staff WHERE user_id = p_expeditor_id AND company_id = v_company_id AND is_expeditor) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'expeditor';
  END IF;
  FOR v_o IN SELECT * FROM public.dist_orders WHERE id = ANY (COALESCE(p_ids, '{}')) AND company_id = v_company_id FOR UPDATE LOOP
    PERFORM public.assert_branch_access(v_o.branch_id);
    IF p_action = 'assign' THEN
      IF v_o.status NOT IN ('new', 'shipped') THEN CONTINUE; END IF;
      UPDATE public.dist_orders SET expeditor_id = p_expeditor_id, updated_at = now() WHERE id = v_o.id;
    ELSIF p_action = 'ship' THEN
      IF v_o.status <> 'new' THEN CONTINUE; END IF;
      IF v_o.expeditor_id IS NULL AND p_expeditor_id IS NULL THEN RAISE EXCEPTION 'expeditor_required' USING DETAIL = v_o.number::text; END IF;
      UPDATE public.dist_orders SET status = 'shipped', shipped_at = now(),
        expeditor_id = COALESCE(p_expeditor_id, expeditor_id), updated_at = now() WHERE id = v_o.id;
    ELSIF p_action = 'unship' THEN
      IF v_o.status <> 'shipped' THEN CONTINUE; END IF;
      UPDATE public.dist_orders SET status = 'new', shipped_at = NULL, updated_at = now() WHERE id = v_o.id;
    ELSE
      IF v_o.status NOT IN ('new', 'shipped') THEN CONTINUE; END IF;
      UPDATE public.dist_orders SET status = 'cancelled', cancelled_at = now(),
        cancel_reason = NULLIF(btrim(COALESCE(p_reason, '')), ''), updated_at = now() WHERE id = v_o.id;
    END IF;
    v_n := v_n + 1;
  END LOOP;
  RETURN v_n;
END;
$$;

-- Delivery: the order becomes a retail sale (create_manual_sale, whole amount
-- as nasiya debt) with the delivered quantities; cash taken by the expeditor
-- is recorded as a pending collection for the cashier.
-- p_data: items[{id, qty}] (delivered qty per line, default = ordered),
--         date (YYYY-MM-DD, default today), collected_amount, collected_method.
CREATE OR REPLACE FUNCTION public.dist_deliver_order(p_id uuid, p_data jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid := public.dist_require();
  v_o public.dist_orders%ROWTYPE;
  v_i public.dist_order_items%ROWTYPE;
  v_qty numeric;
  v_items jsonb := '[]'::jsonb;
  v_total numeric := 0;
  v_date date := COALESCE(NULLIF(p_data->>'date', '')::date, (now() AT TIME ZONE 'Asia/Tashkent')::date);
  v_sale jsonb;
  v_collected numeric := COALESCE(NULLIF(p_data->>'collected_amount', '')::numeric, 0);
  v_method text := COALESCE(NULLIF(p_data->>'collected_method', ''), 'cash');
  v_collection uuid;
BEGIN
  SELECT * INTO v_o FROM public.dist_orders WHERE id = p_id AND company_id = v_company_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'not_found'; END IF;
  PERFORM public.assert_branch_access(v_o.branch_id);
  IF v_o.status NOT IN ('new', 'shipped') THEN RAISE EXCEPTION 'order_locked'; END IF;
  IF v_collected < 0 OR v_method NOT IN ('cash', 'card', 'transfer') THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'collected'; END IF;

  FOR v_i IN SELECT * FROM public.dist_order_items WHERE order_id = v_o.id LOOP
    v_qty := v_i.qty;
    IF jsonb_typeof(p_data->'items') = 'array' THEN
      SELECT round(NULLIF(x->>'qty', '')::numeric, 3) INTO v_qty
      FROM jsonb_array_elements(p_data->'items') x WHERE x->>'id' = v_i.id::text;
      v_qty := COALESCE(v_qty, v_i.qty);
    END IF;
    IF v_qty < 0 OR v_qty > v_i.qty THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'delivered_qty'; END IF;
    UPDATE public.dist_order_items SET delivered_qty = v_qty WHERE id = v_i.id;
    IF v_qty > 0 THEN
      v_items := v_items || jsonb_build_object('product_size_id', v_i.product_size_id, 'quantity', v_qty, 'price', v_i.price, 'discount_pct', 0);
      v_total := v_total + round(v_qty * v_i.price, 2);
    END IF;
  END LOOP;

  IF jsonb_array_length(v_items) = 0 THEN
    -- Nothing delivered: the whole order came back.
    UPDATE public.dist_orders SET status = 'cancelled', cancelled_at = now(), cancel_reason = 'Yetkazilmadi (hammasi qaytdi)', updated_at = now()
    WHERE id = v_o.id;
    RETURN jsonb_build_object('status', 'cancelled');
  END IF;

  -- Stock / debt / reports through the normal retail sale. Reservation of
  -- this order ends when its status leaves new/shipped (below), so release it first.
  UPDATE public.dist_orders SET status = 'delivered', delivered_at = now(), total = v_total, updated_at = now() WHERE id = v_o.id;
  v_sale := public.create_manual_sale(jsonb_build_object(
    'branch_id', v_o.branch_id,
    'customer_id', v_o.customer_id,
    'note', 'Distributsiya #' || v_o.number,
    'sale_date', v_date,
    'discount_amount', 0,
    'payment', jsonb_build_object('cash', 0, 'card', 0, 'transfer', 0, 'debt', v_total),
    'items', v_items));
  UPDATE public.dist_orders SET transaction_id = (v_sale->>'transaction_id')::uuid WHERE id = v_o.id;

  IF v_collected > 0 THEN
    INSERT INTO public.dist_collections (company_id, customer_id, order_id, collector_id, collector_role, amount, method, collected_on, created_by)
    VALUES (v_company_id, v_o.customer_id, v_o.id, COALESCE(v_o.expeditor_id, auth.uid()),
            CASE WHEN v_o.expeditor_id IS NULL THEN 'office' ELSE 'expeditor' END, round(v_collected, 2), v_method, v_date, auth.uid())
    RETURNING id INTO v_collection;
  END IF;

  RETURN jsonb_build_object('status', 'delivered', 'total', v_total, 'transaction_id', v_sale->>'transaction_id',
                            'number', v_sale->>'number', 'collection_id', v_collection);
END;
$$;

-- Visit without an order.
CREATE OR REPLACE FUNCTION public.dist_record_visit(p_customer_id uuid, p_reason_id uuid, p_note text, p_date date, p_agent_id uuid DEFAULT NULL)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid := public.dist_require();
  v_branch uuid;
  v_id uuid;
  v_agent uuid := p_agent_id;
BEGIN
  SELECT branch_id INTO v_branch FROM public.customers WHERE id = p_customer_id AND company_id = v_company_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'not_found'; END IF;
  PERFORM public.assert_branch_access(v_branch);
  IF p_reason_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.dist_reject_reasons WHERE id = p_reason_id AND company_id = v_company_id) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'reason';
  END IF;
  IF v_agent IS NULL THEN
    v_agent := COALESCE((SELECT user_id FROM public.dist_staff WHERE user_id = auth.uid() AND is_agent),
                        (SELECT agent_id FROM public.dist_customer_profiles WHERE customer_id = p_customer_id));
  END IF;
  INSERT INTO public.dist_visits (company_id, customer_id, agent_id, visit_date, reason_id, note, created_by)
  VALUES (v_company_id, p_customer_id, v_agent, COALESCE(p_date, (now() AT TIME ZONE 'Asia/Tashkent')::date),
          p_reason_id, NULLIF(btrim(COALESCE(p_note, '')), ''), auth.uid())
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
DECLARE
  v_company_id uuid := public.dist_require();
BEGIN
  DELETE FROM public.dist_visits WHERE id = p_id AND company_id = v_company_id
    AND (created_by = auth.uid() OR public.dist_is_admin());
  IF NOT FOUND THEN RAISE EXCEPTION 'not_found'; END IF;
END;
$$;

-- Money taken in the field (without a delivery, e.g. an agent collecting old debt).
CREATE OR REPLACE FUNCTION public.dist_record_collection(p_customer_id uuid, p_amount numeric, p_method text, p_date date, p_note text, p_collector_id uuid DEFAULT NULL)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid := public.dist_require();
  v_branch uuid;
  v_collector uuid := COALESCE(p_collector_id, auth.uid());
  v_role text;
  v_id uuid;
BEGIN
  SELECT branch_id INTO v_branch FROM public.customers WHERE id = p_customer_id AND company_id = v_company_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'not_found'; END IF;
  PERFORM public.assert_branch_access(v_branch);
  IF p_amount IS NULL OR p_amount <= 0 OR p_amount > 99999999999 OR COALESCE(p_method, 'cash') NOT IN ('cash', 'card', 'transfer') THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;
  SELECT CASE WHEN is_agent THEN 'agent' WHEN is_expeditor THEN 'expeditor' END INTO v_role
  FROM public.dist_staff WHERE user_id = v_collector AND company_id = v_company_id;
  INSERT INTO public.dist_collections (company_id, customer_id, collector_id, collector_role, amount, method, collected_on, note, created_by)
  VALUES (v_company_id, p_customer_id, v_collector, COALESCE(v_role, 'office'), round(p_amount, 2), COALESCE(p_method, 'cash'),
          COALESCE(p_date, (now() AT TIME ZONE 'Asia/Tashkent')::date), NULLIF(btrim(COALESCE(p_note, '')), ''), auth.uid())
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

-- Cashier decision: approve -> normal customer payment (kassa + debt); reject.
CREATE OR REPLACE FUNCTION public.dist_decide_collections(p_ids uuid[], p_approve boolean)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid := public.dist_require();
  v_c public.dist_collections%ROWTYPE;
  v_pay jsonb;
  v_n integer := 0;
  v_who text;
BEGIN
  IF NOT (public.dist_is_admin() OR public.has_permission('nasiya')) THEN RAISE EXCEPTION 'forbidden'; END IF;
  FOR v_c IN SELECT * FROM public.dist_collections
             WHERE id = ANY (COALESCE(p_ids, '{}')) AND company_id = v_company_id AND status = 'pending' FOR UPDATE LOOP
    IF p_approve THEN
      SELECT full_name INTO v_who FROM public.users WHERE id = v_c.collector_id;
      v_pay := public.record_customer_payment(jsonb_build_object(
        'customer_id', v_c.customer_id,
        'amount', v_c.amount,
        'method', v_c.method,
        'pay_date', v_c.collected_on,
        'allow_advance', public.dist_is_admin(),
        'note', concat_ws(' · ', 'Distributsiya', NULLIF(v_who, ''), v_c.note)));
      UPDATE public.dist_collections SET status = 'approved', payment_id = (v_pay->>'id')::uuid,
        decided_by = auth.uid(), decided_at = now() WHERE id = v_c.id;
    ELSE
      UPDATE public.dist_collections SET status = 'rejected', decided_by = auth.uid(), decided_at = now() WHERE id = v_c.id;
    END IF;
    v_n := v_n + 1;
  END LOOP;
  RETURN v_n;
END;
$$;

DO $$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'dist_save_reference(text, uuid, text, boolean)',
    'dist_save_staff(uuid, boolean, boolean, text, text)',
    'dist_save_customer_profile(uuid, jsonb)',
    'dist_bulk_assign(uuid[], jsonb)',
    'dist_save_plan(uuid, date, numeric, integer)',
    'dist_stock(uuid)',
    'dist_save_order(uuid, jsonb)',
    'dist_order_action(uuid[], text, uuid, text)',
    'dist_deliver_order(uuid, jsonb)',
    'dist_record_visit(uuid, uuid, text, date, uuid)',
    'dist_delete_visit(uuid)',
    'dist_record_collection(uuid, numeric, text, date, text, uuid)',
    'dist_decide_collections(uuid[], boolean)'
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM PUBLIC, anon', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.%s TO authenticated', f);
  END LOOP;
END $$;

NOTIFY pgrst, 'reload schema';
