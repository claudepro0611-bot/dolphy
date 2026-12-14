-- Distributsiya v2: a SEPARATE section (like Zavod), Sales-Doctor style.
--  * The section works without the retail section: the retail data layer
--    (customers, products, stock, sales, payments) is shared, so
--    retail_enabled() is also true when 'distribution' is on (the retail
--    MENU is still hidden by the UI / route guard when retail is off).
--  * Client categories, customer create/edit in one RPC (with location),
--    SD-like group processing for customers and orders.

-- ── Section gates ───────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.dist_enabled()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.users u
    JOIN public.company_features cf ON cf.company_id = u.company_id
    WHERE u.id = auth.uid() AND cf.feature_key = 'distribution'
      AND cf.is_active AND (cf.expires_at IS NULL OR cf.expires_at > now()))
$$;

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
  -- Distributsiya runs on the retail data layer (20261128000007).
  OR public.dist_enabled()
$function$;

-- ── Client categories ───────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.dist_client_categories (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 100),
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS dist_client_categories_name_uq ON public.dist_client_categories (company_id, lower(btrim(name)));
ALTER TABLE public.dist_client_categories ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS dist_client_categories_select ON public.dist_client_categories;
CREATE POLICY dist_client_categories_select ON public.dist_client_categories FOR SELECT TO authenticated USING (company_id = public.get_company_id());
REVOKE ALL ON public.dist_client_categories FROM anon;
REVOKE INSERT, UPDATE, DELETE ON public.dist_client_categories FROM authenticated;
GRANT SELECT ON public.dist_client_categories TO authenticated;

ALTER TABLE public.dist_customer_profiles
  ADD COLUMN IF NOT EXISTS category_id uuid REFERENCES public.dist_client_categories(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS legal_name text CHECK (legal_name IS NULL OR length(legal_name) <= 200),
  ADD COLUMN IF NOT EXISTS inn text CHECK (inn IS NULL OR length(inn) <= 20),
  ADD COLUMN IF NOT EXISTS contact_person text CHECK (contact_person IS NULL OR length(contact_person) <= 100);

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
  IF p_kind NOT IN ('territory', 'reject_reason', 'client_category') OR NULLIF(btrim(COALESCE(p_name, '')), '') IS NULL THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;
  IF p_kind = 'territory' THEN
    IF p_id IS NULL THEN
      INSERT INTO public.dist_territories (company_id, name, is_active) VALUES (v_company_id, btrim(p_name), COALESCE(p_is_active, true)) RETURNING id INTO v_id;
    ELSE
      UPDATE public.dist_territories SET name = btrim(p_name), is_active = COALESCE(p_is_active, is_active)
      WHERE id = p_id AND company_id = v_company_id RETURNING id INTO v_id;
    END IF;
  ELSIF p_kind = 'reject_reason' THEN
    IF p_id IS NULL THEN
      INSERT INTO public.dist_reject_reasons (company_id, name, is_active) VALUES (v_company_id, btrim(p_name), COALESCE(p_is_active, true)) RETURNING id INTO v_id;
    ELSE
      UPDATE public.dist_reject_reasons SET name = btrim(p_name), is_active = COALESCE(p_is_active, is_active)
      WHERE id = p_id AND company_id = v_company_id RETURNING id INTO v_id;
    END IF;
  ELSE
    IF p_id IS NULL THEN
      INSERT INTO public.dist_client_categories (company_id, name, is_active) VALUES (v_company_id, btrim(p_name), COALESCE(p_is_active, true)) RETURNING id INTO v_id;
    ELSE
      UPDATE public.dist_client_categories SET name = btrim(p_name), is_active = COALESCE(p_is_active, is_active)
      WHERE id = p_id AND company_id = v_company_id RETURNING id INTO v_id;
    END IF;
  END IF;
  IF v_id IS NULL THEN RAISE EXCEPTION 'not_found'; END IF;
  RETURN v_id;
EXCEPTION WHEN unique_violation THEN
  RAISE EXCEPTION 'duplicate_name';
END;
$$;

-- ── Customer create / edit (retail customers row + distribution profile) ─
-- p_data: full_name*, phone, address, price_list_id, is_active, branch_id (new only),
--         agent_id, territory_id, category_id, visit_days[], visit_period_weeks,
--         lat, lng, landmark, credit_limit, legal_name, inn, contact_person.
CREATE OR REPLACE FUNCTION public.dist_save_customer(p_id uuid, p_data jsonb)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid := public.dist_require();
  v_id uuid := p_id;
  v_branch uuid;
  v_name text := NULLIF(btrim(COALESCE(p_data->>'full_name', '')), '');
  v_phone text := NULLIF(btrim(COALESCE(p_data->>'phone', '')), '');
  v_pl uuid := NULLIF(p_data->>'price_list_id', '')::uuid;
  v_cat uuid := NULLIF(p_data->>'category_id', '')::uuid;
BEGIN
  IF v_name IS NULL OR length(v_name) > 200 THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'full_name'; END IF;
  IF v_phone IS NOT NULL AND length(v_phone) > 30 THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'phone'; END IF;
  IF v_pl IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.price_lists WHERE id = v_pl AND company_id = v_company_id) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'price_list';
  END IF;
  IF v_cat IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.dist_client_categories WHERE id = v_cat AND company_id = v_company_id) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'category';
  END IF;

  IF v_id IS NULL THEN
    v_branch := public.resolve_branch_id(NULLIF(p_data->>'branch_id', '')::uuid);
    INSERT INTO public.customers (company_id, branch_id, full_name, phone, address, status, price_list_id, is_active)
    VALUES (v_company_id, v_branch, v_name, v_phone, NULLIF(btrim(COALESCE(p_data->>'address', '')), ''), 'New', v_pl,
            COALESCE((p_data->>'is_active')::boolean, true))
    RETURNING id INTO v_id;
  ELSE
    SELECT branch_id INTO v_branch FROM public.customers WHERE id = v_id AND company_id = v_company_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'not_found'; END IF;
    PERFORM public.assert_branch_access(v_branch);
    UPDATE public.customers SET full_name = v_name, phone = v_phone,
      address = NULLIF(btrim(COALESCE(p_data->>'address', '')), ''), price_list_id = v_pl,
      is_active = COALESCE((p_data->>'is_active')::boolean, is_active), updated_at = now()
    WHERE id = v_id;
  END IF;

  PERFORM public.dist_save_customer_profile(v_id, p_data);
  UPDATE public.dist_customer_profiles SET
    category_id = v_cat,
    legal_name = NULLIF(btrim(COALESCE(p_data->>'legal_name', '')), ''),
    inn = NULLIF(btrim(COALESCE(p_data->>'inn', '')), ''),
    contact_person = NULLIF(btrim(COALESCE(p_data->>'contact_person', '')), '')
  WHERE customer_id = v_id;
  RETURN v_id;
END;
$$;

-- ── Group processing: customers ─────────────────────────────────────────
-- p_data keys present = fields to set: agent_id, territory_id, category_id,
-- price_list_id, visit_days, visit_period_weeks, credit_limit, is_active.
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
  IF p_data ? 'territory_id' AND NULLIF(p_data->>'territory_id', '') IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM public.dist_territories WHERE id = (p_data->>'territory_id')::uuid AND company_id = v_company_id) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'territory';
  END IF;
  IF p_data ? 'category_id' AND NULLIF(p_data->>'category_id', '') IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM public.dist_client_categories WHERE id = (p_data->>'category_id')::uuid AND company_id = v_company_id) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'category';
  END IF;
  IF p_data ? 'price_list_id' AND NULLIF(p_data->>'price_list_id', '') IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM public.price_lists WHERE id = (p_data->>'price_list_id')::uuid AND company_id = v_company_id) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'price_list';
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
      category_id = CASE WHEN p_data ? 'category_id' THEN NULLIF(p_data->>'category_id', '')::uuid ELSE category_id END,
      visit_days = CASE WHEN p_data ? 'visit_days' THEN v_days ELSE visit_days END,
      visit_period_weeks = CASE WHEN p_data ? 'visit_period_weeks' THEN GREATEST(1, LEAST(4, (p_data->>'visit_period_weeks')::smallint)) ELSE visit_period_weeks END,
      credit_limit = CASE WHEN p_data ? 'credit_limit' THEN NULLIF(p_data->>'credit_limit', '')::numeric ELSE credit_limit END,
      updated_at = now()
    WHERE customer_id = v_id;
    IF p_data ? 'price_list_id' OR p_data ? 'is_active' THEN
      UPDATE public.customers SET
        price_list_id = CASE WHEN p_data ? 'price_list_id' THEN NULLIF(p_data->>'price_list_id', '')::uuid ELSE price_list_id END,
        is_active = CASE WHEN p_data ? 'is_active' THEN COALESCE((p_data->>'is_active')::boolean, is_active) ELSE is_active END,
        updated_at = now()
      WHERE id = v_id;
    END IF;
    v_n := v_n + 1;
  END LOOP;
  RETURN v_n;
END;
$$;

-- ── Group processing: orders ────────────────────────────────────────────
-- actions: assign (expeditor), ship, unship, cancel, ship_date (p_date),
--          warehouse (p_warehouse_id, only 'new', same branch), deliver (full).
CREATE OR REPLACE FUNCTION public.dist_order_group(p_ids uuid[], p_action text, p_data jsonb DEFAULT '{}'::jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid := public.dist_require();
  v_o public.dist_orders%ROWTYPE;
  v_n integer := 0;
  v_failed jsonb := '[]'::jsonb;
  v_date date := NULLIF(p_data->>'date', '')::date;
  v_wh uuid := NULLIF(p_data->>'warehouse_id', '')::uuid;
BEGIN
  IF p_action IN ('assign', 'ship', 'unship', 'cancel') THEN
    v_n := public.dist_order_action(p_ids, p_action, NULLIF(p_data->>'expeditor_id', '')::uuid, p_data->>'reason');
    RETURN jsonb_build_object('done', v_n, 'failed', v_failed);
  END IF;
  IF p_action NOT IN ('ship_date', 'warehouse', 'deliver') THEN RAISE EXCEPTION 'invalid_input'; END IF;
  IF p_action = 'ship_date' AND (v_date IS NULL OR v_date > (now() AT TIME ZONE 'Asia/Tashkent')::date + 60) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'ship_date';
  END IF;

  FOR v_o IN SELECT * FROM public.dist_orders WHERE id = ANY (COALESCE(p_ids, '{}')) AND company_id = v_company_id ORDER BY number LOOP
    PERFORM public.assert_branch_access(v_o.branch_id);
    IF p_action = 'ship_date' THEN
      IF v_o.status NOT IN ('new', 'shipped') THEN CONTINUE; END IF;
      UPDATE public.dist_orders SET ship_date = v_date, updated_at = now() WHERE id = v_o.id;
      v_n := v_n + 1;
    ELSIF p_action = 'warehouse' THEN
      IF v_o.status <> 'new' THEN CONTINUE; END IF;
      IF NOT EXISTS (SELECT 1 FROM public.warehouses WHERE id = v_wh AND company_id = v_company_id AND branch_id = v_o.branch_id) THEN
        v_failed := v_failed || jsonb_build_object('number', v_o.number, 'error', 'warehouse');
        CONTINUE;
      END IF;
      -- Lines point to product_sizes of the old warehouse: re-save via the order RPC.
      BEGIN
        PERFORM public.dist_save_order(v_o.id, jsonb_build_object(
          'warehouse_id', v_wh,
          'items', (SELECT jsonb_agg(jsonb_build_object(
                      'product_size_id', (SELECT ps2.id FROM public.product_sizes ps2
                                          JOIN public.product_sizes ps1 ON ps1.id = i.product_size_id
                                          WHERE ps2.warehouse_id = v_wh AND ps2.product_id = ps1.product_id
                                            AND ps2.size = ps1.size AND ps2.color = ps1.color LIMIT 1),
                      'qty', i.qty, 'price', i.price))
                    FROM public.dist_order_items i WHERE i.order_id = v_o.id)));
        v_n := v_n + 1;
      EXCEPTION WHEN OTHERS THEN
        v_failed := v_failed || jsonb_build_object('number', v_o.number, 'error', SQLERRM);
      END;
    ELSE
      IF v_o.status NOT IN ('new', 'shipped') THEN CONTINUE; END IF;
      BEGIN
        PERFORM public.dist_deliver_order(v_o.id, jsonb_build_object('date', COALESCE(v_date, (now() AT TIME ZONE 'Asia/Tashkent')::date)));
        v_n := v_n + 1;
      EXCEPTION WHEN OTHERS THEN
        v_failed := v_failed || jsonb_build_object('number', v_o.number, 'error', SQLERRM);
      END;
    END IF;
  END LOOP;
  RETURN jsonb_build_object('done', v_n, 'failed', v_failed);
END;
$$;

DO $$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'dist_save_reference(text, uuid, text, boolean)',
    'dist_save_customer(uuid, jsonb)',
    'dist_bulk_assign(uuid[], jsonb)',
    'dist_order_group(uuid[], text, jsonb)'
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM PUBLIC, anon', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.%s TO authenticated', f);
  END LOOP;
END $$;

NOTIFY pgrst, 'reload schema';
