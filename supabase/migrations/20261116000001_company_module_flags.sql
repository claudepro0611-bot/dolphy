-- 20261116000001_company_module_flags.sql
--
-- Turns "business type" into two independently switchable modules per
-- company: RETAIL and PRODUCTION.
--
-- companies.business_type ('retail' | 'production') stays immutable (trigger
-- companies_business_type_immutable is untouched) and is now only the DEFAULT
-- for the two module flags. A company_features row overrides the default:
--
--   retail_on = (row 'retail' exists)
--                 ? is_active AND (expires_at IS NULL OR expires_at > now())
--                 : business_type <> 'production'
--   prod_on   = (row 'production' exists)
--                 ? is_active AND (expires_at IS NULL OR expires_at > now())
--                 : business_type = 'production'
--
-- (The frontend implements the same contract.)
--
-- Changes:
--   1) feature_definitions: new 'retail' row (price 0, not core) so the
--      super-admin can upsert company_features (FK feature_key -> key).
--   2) retail_enabled()      NEW  -- retail_on for the caller's company.
--   3) production_enabled()  REPLACED -- now row-aware (prod_on). An inactive
--      / expired 'production' row turns production OFF even for
--      production-type firms. Verified 2026-11-16: the two production-type
--      firms (Dobroe, Jobir) have no 'production' row, so nothing changes.
--   4) has_permission()      REPLACED -- business-type gate replaced by
--      module gate: prod keys need production_enabled(); retail-only keys
--      (valid - prod - shared) need retail_enabled(); shared keys need
--      neither. Owner shortcut, prod fail-closed and retail legacy semantics
--      unchanged. Key lists unchanged.
--   5) assert_business_type() REPLACED -- 'retail' now means
--      retail_enabled(); 'production' unchanged; other values strict.
--      (No SQL function or app code currently calls it with 'retail'.)
--   6) Retail RPCs that hard-blocked production-type firms via
--      `v_business_type = 'production'` now use `NOT public.retail_enabled()`:
--      create_manual_sale, create_manual_return, record_customer_payment,
--      cancel_customer_payment. Bodies are copied verbatim from the live
--      catalog (pg_get_functiondef, 2026-11-16) with only that predicate
--      changed.
--
-- Grants: all functions use CREATE OR REPLACE (no DROP), so existing ACLs are
-- preserved. retail_enabled() is new: PUBLIC/anon revoked, authenticated
-- granted (it only reveals the caller's own company module state, same as
-- production_enabled()).
--
-- Not destructive: no DROP, no data change except one INSERT ... ON CONFLICT
-- DO NOTHING into feature_definitions.

-- ─── 1) feature_definitions: 'retail' ──────────────────────────────────────
INSERT INTO public.feature_definitions (key, name, description, price_usd, is_core, business_types)
VALUES (
  'retail',
  'Chakana savdo',
  'Kassa (POS), mahsulotlar, ombor, kirim/chiqim, mijozlar va nasiya moduli',
  0,
  false,
  ARRAY['retail', 'production']
)
ON CONFLICT (key) DO NOTHING;

-- ─── 2) retail_enabled() ───────────────────────────────────────────────────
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

REVOKE EXECUTE ON FUNCTION public.retail_enabled() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.retail_enabled() TO authenticated;

COMMENT ON FUNCTION public.retail_enabled() IS
  'Retail module on for the caller''s company: company_features ''retail'' row (active, unexpired) if present, else business_type <> ''production''. 20261116000001.';

-- ─── 3) production_enabled() (row-aware) ───────────────────────────────────
CREATE OR REPLACE FUNCTION public.production_enabled()
RETURNS boolean
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
  SELECT COALESCE((
    SELECT CASE
             WHEN cf.id IS NOT NULL
               THEN cf.is_active AND (cf.expires_at IS NULL OR cf.expires_at > now())
             ELSE c.business_type = 'production'
           END
    FROM public.users u
    JOIN public.companies c ON c.id = u.company_id
    LEFT JOIN public.company_features cf
           ON cf.company_id = c.id
          AND cf.feature_key = 'production'
    WHERE u.id = auth.uid()
  ), false)
$function$;

COMMENT ON FUNCTION public.production_enabled() IS
  'Production module on for the caller''s company: company_features ''production'' row (active, unexpired) if present, else business_type = ''production''. 20261116000001.';

-- ─── 4) has_permission() (module gate) ─────────────────────────────────────
CREATE OR REPLACE FUNCTION public.has_permission(p_key text)
RETURNS boolean
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path = public, pg_temp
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
  --   prod keys        -> production module
  --   shared keys      -> always available
  --   all other keys   -> retail module
  IF p_key = ANY(v_prod_keys) THEN
    IF NOT public.production_enabled() THEN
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

  -- prod_* keys: fail closed when not explicitly granted.
  IF p_key = ANY(v_prod_keys) THEN
    IF v_permissions IS NULL OR NOT (v_permissions ? p_key) THEN
      RETURN false;
    END IF;
    RETURN COALESCE((v_permissions->>p_key)::boolean, false);
  END IF;

  -- Retail / shared keys: legacy semantics (missing key = allowed).
  IF v_permissions IS NULL OR NOT (v_permissions ? p_key) THEN
    RETURN true;
  END IF;

  RETURN COALESCE((v_permissions->>p_key)::boolean, false);
END;
$function$;

-- ─── 5) assert_business_type() ─────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.assert_business_type(p text)
RETURNS void
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
BEGIN
  IF p = 'production' THEN
    IF NOT public.production_enabled() THEN
      RAISE EXCEPTION 'wrong_business_type';
    END IF;
    RETURN;
  END IF;

  IF p = 'retail' THEN
    IF NOT public.retail_enabled() THEN
      RAISE EXCEPTION 'wrong_business_type';
    END IF;
    RETURN;
  END IF;

  IF p IS NULL OR public.get_business_type() IS DISTINCT FROM p THEN
    RAISE EXCEPTION 'wrong_business_type';
  END IF;
END;
$function$;

-- ─── 6) Retail RPCs: follow the retail module flag ─────────────────────────
-- Only change vs. live: `v_business_type = 'production'`
--                    -> `NOT public.retail_enabled()`
-- (v_business_type is still selected but no longer used for the decision.)

-- create_manual_sale
CREATE OR REPLACE FUNCTION public.create_manual_sale(p_data jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  c_uuid_re constant text := '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
  c_money_re constant text := '^[0-9]{1,12}(\.[0-9]{1,6})?$';
  c_max_money constant numeric := 99999999999;     -- per price / payment part
  c_max_total constant numeric := 999999999999;    -- numeric(14,2) headroom
  v_company_id uuid;
  v_uid uuid := auth.uid();
  v_role text;
  v_status text;
  v_full_name text;
  v_business_type text;
  v_is_admin boolean;
  v_txt text;
  v_today date;
  v_sale_at timestamptz;
  v_sale_day date;
  v_back_days integer;
  v_branch_id uuid;
  v_customer_id uuid;
  v_customer_name text;
  v_customer_branch uuid;
  v_note text;
  v_discount numeric := 0;
  v_cash numeric := 0;
  v_card numeric := 0;
  v_transfer numeric := 0;
  v_debt numeric := 0;
  v_parts integer;
  v_payment_method text;
  v_item jsonb;
  v_n integer;
  v_i integer;
  v_ids uuid[] := '{}';
  v_qtys integer[] := '{}';
  v_prices numeric[] := '{}';
  v_pcts numeric[] := '{}';
  v_units numeric[] := '{}';
  v_qty integer;
  v_price numeric;
  v_pct numeric;
  v_r record;
  v_subtotal numeric := 0;
  v_target numeric;
  v_absorb integer := NULL;
  v_others numeric := 0;
  v_needed numeric;
  v_cents bigint;
  v_base bigint;
  v_rem integer;
  v_final numeric;
  v_final_total numeric := 0;
  v_out jsonb := '[]'::jsonb;
  v_line jsonb;
  v_distinct integer;
  v_updated integer;
  v_transaction_id uuid;
  v_created_at timestamptz;
BEGIN
  -- ── Caller, company, permission ──────────────────────────────────────
  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;

  SELECT u.role, u.status, u.full_name, COALESCE(c.business_type, 'retail')
    INTO v_role, v_status, v_full_name, v_business_type
  FROM public.users u
  JOIN public.companies c ON c.id = u.company_id
  WHERE u.id = v_uid AND u.company_id = v_company_id;

  IF NOT FOUND OR v_status IS DISTINCT FROM 'active' OR NOT public.retail_enabled() THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  v_is_admin := v_role IN ('owner', 'admin');
  IF NOT v_is_admin AND NOT public.has_permission('pos') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  IF p_data IS NULL OR jsonb_typeof(p_data) <> 'object' THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'p_data';
  END IF;

  -- ── Header fields ────────────────────────────────────────────────────
  v_txt := NULLIF(btrim(p_data->>'branch_id'), '');
  IF v_txt IS NOT NULL AND v_txt !~ c_uuid_re THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'branch_id';
  END IF;
  v_branch_id := v_txt::uuid;

  v_txt := NULLIF(btrim(p_data->>'customer_id'), '');
  IF v_txt IS NOT NULL AND v_txt !~ c_uuid_re THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'customer_id';
  END IF;
  v_customer_id := v_txt::uuid;

  v_customer_name := NULLIF(btrim(p_data->>'customer_name'), '');
  IF length(v_customer_name) > 200 THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'customer_name';
  END IF;

  v_note := NULLIF(btrim(p_data->>'note'), '');
  IF length(v_note) > 1000 THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'note';
  END IF;

  v_txt := NULLIF(btrim(p_data->>'discount_amount'), '');
  IF v_txt IS NOT NULL THEN
    IF v_txt !~ c_money_re OR v_txt::numeric > c_max_total THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'discount_amount';
    END IF;
    v_discount := round(v_txt::numeric, 2);
  END IF;

  IF jsonb_typeof(p_data->'payment') IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'payment';
  END IF;
  FOR v_r IN
    SELECT k.key, NULLIF(btrim(p_data->'payment'->>k.key), '') AS val
    FROM unnest(ARRAY['cash', 'card', 'transfer', 'debt']) AS k(key)
  LOOP
    IF v_r.val IS NOT NULL THEN
      IF v_r.val !~ c_money_re OR v_r.val::numeric > c_max_money THEN
        RAISE EXCEPTION 'invalid_input' USING DETAIL = 'payment';
      END IF;
      CASE v_r.key
        WHEN 'cash'     THEN v_cash     := round(v_r.val::numeric, 2);
        WHEN 'card'     THEN v_card     := round(v_r.val::numeric, 2);
        WHEN 'transfer' THEN v_transfer := round(v_r.val::numeric, 2);
        ELSE                 v_debt     := round(v_r.val::numeric, 2);
      END CASE;
    END IF;
  END LOOP;

  -- ── Sale date (business day = Asia/Tashkent) ─────────────────────────
  v_today := (now() AT TIME ZONE 'Asia/Tashkent')::date;
  v_txt := NULLIF(btrim(p_data->>'sale_date'), '');
  IF v_txt IS NULL THEN
    v_sale_at := now();
  ELSE
    BEGIN
      IF v_txt ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN
        v_sale_day := v_txt::date;
        v_sale_at := CASE WHEN v_sale_day = v_today THEN now()
                          ELSE (v_sale_day + time '12:00') AT TIME ZONE 'Asia/Tashkent' END;
      ELSE
        v_sale_at := v_txt::timestamptz;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'sale_date';
    END;
    IF v_sale_at IS NULL OR NOT isfinite(v_sale_at) THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'sale_date';
    END IF;
  END IF;
  v_sale_day := (v_sale_at AT TIME ZONE 'Asia/Tashkent')::date;

  v_back_days := CASE WHEN v_is_admin THEN 31 ELSE 1 END;
  IF v_sale_day < v_today - v_back_days THEN
    RAISE EXCEPTION 'sale_date_out_of_range' USING DETAIL = 'too_old';
  END IF;
  IF v_sale_day > v_today + 1 THEN
    RAISE EXCEPTION 'sale_date_out_of_range' USING DETAIL = 'future';
  END IF;

  -- ── Debt rules ───────────────────────────────────────────────────────
  IF v_debt > 0 THEN
    IF v_customer_id IS NULL THEN
      RAISE EXCEPTION 'customer_required_for_debt';
    END IF;
    IF NOT v_is_admin AND NOT public.has_permission('nasiya') THEN
      RAISE EXCEPTION 'debt_forbidden';
    END IF;
  END IF;

  -- ── Branch ('branch_forbidden' / 'no_default_branch' from the helper) ─
  v_branch_id := public.resolve_branch_id(v_branch_id);

  -- ── Customer (locked first, as in sell_cart) ─────────────────────────
  IF v_customer_id IS NOT NULL THEN
    SELECT c.full_name, c.branch_id
      INTO v_customer_name, v_customer_branch
    FROM public.customers c
    WHERE c.id = v_customer_id AND c.company_id = v_company_id
    FOR NO KEY UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'customer_not_found';
    END IF;
    IF v_customer_branch IS DISTINCT FROM v_branch_id THEN
      RAISE EXCEPTION 'customer_wrong_branch';
    END IF;
  END IF;

  -- ── Items: parse ─────────────────────────────────────────────────────
  IF jsonb_typeof(p_data->'items') IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'items';
  END IF;
  v_n := jsonb_array_length(p_data->'items');
  IF v_n = 0 OR v_n > 200 THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'items';
  END IF;

  FOR v_item IN SELECT value FROM jsonb_array_elements(p_data->'items')
  LOOP
    IF jsonb_typeof(v_item) IS DISTINCT FROM 'object' THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'items';
    END IF;

    v_txt := btrim(v_item->>'product_size_id');
    IF v_txt IS NULL OR v_txt !~ c_uuid_re THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'product_size_id';
    END IF;
    v_ids := v_ids || v_txt::uuid;

    v_txt := btrim(v_item->>'quantity');
    IF v_txt IS NULL OR v_txt !~ '^[0-9]{1,7}$' OR v_txt::integer <= 0 OR v_txt::integer > 1000000 THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'quantity';
    END IF;
    v_qty := v_txt::integer;

    v_txt := btrim(v_item->>'price');
    IF v_txt IS NULL OR v_txt !~ c_money_re OR v_txt::numeric > c_max_money THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'price';
    END IF;
    v_price := round(v_txt::numeric, 2);

    v_txt := NULLIF(btrim(v_item->>'discount_pct'), '');
    IF v_txt IS NULL THEN
      v_pct := 0;
    ELSIF v_txt !~ '^[0-9]{1,3}(\.[0-9]{1,6})?$' OR v_txt::numeric > 100 THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'discount_pct';
    ELSE
      v_pct := round(v_txt::numeric, 2);
    END IF;

    v_qtys := v_qtys || v_qty;
    v_prices := v_prices || v_price;
    v_pcts := v_pcts || v_pct;
    v_units := v_units || round(v_price * (1 - v_pct / 100), 2);
  END LOOP;

  -- ── Items: lock (stable id order), then validate every distinct row ──
  PERFORM 1
  FROM public.product_sizes ps
  WHERE ps.company_id = v_company_id
    AND ps.id = ANY (v_ids)
  ORDER BY ps.id
  FOR UPDATE;

  v_distinct := 0;
  FOR v_r IN
    SELECT q.id, q.need, ps.id AS ps_id, ps.branch_id, ps.stock
    FROM (
      SELECT t.id, sum(t.qty)::bigint AS need, min(t.ord) AS ord
      FROM unnest(v_ids, v_qtys) WITH ORDINALITY AS t(id, qty, ord)
      GROUP BY t.id
    ) q
    LEFT JOIN public.product_sizes ps
      ON ps.id = q.id
     AND ps.company_id = v_company_id
     AND EXISTS (SELECT 1 FROM public.products p
                 WHERE p.id = ps.product_id AND p.company_id = v_company_id)
    ORDER BY q.ord
  LOOP
    v_distinct := v_distinct + 1;
    IF v_r.ps_id IS NULL THEN
      RAISE EXCEPTION 'product_size_not_found' USING DETAIL = v_r.id::text;
    END IF;
    IF v_r.branch_id IS DISTINCT FROM v_branch_id THEN
      RAISE EXCEPTION 'wrong_branch' USING DETAIL = v_r.id::text;
    END IF;
    IF v_r.stock < v_r.need THEN
      RAISE EXCEPTION 'insufficient_stock' USING DETAIL = v_r.id::text;
    END IF;
  END LOOP;

  -- ── Pricing ──────────────────────────────────────────────────────────
  FOR v_i IN 1 .. v_n LOOP
    v_subtotal := v_subtotal + v_units[v_i] * v_qtys[v_i];
    -- absorbing line: priced > 0, smallest quantity, ties -> later line
    IF v_units[v_i] > 0 AND (v_absorb IS NULL OR v_qtys[v_i] <= v_qtys[v_absorb]) THEN
      v_absorb := v_i;
    END IF;
  END LOOP;

  IF v_subtotal > c_max_total THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'items';
  END IF;
  IF v_discount > v_subtotal THEN
    RAISE EXCEPTION 'discount_exceeds_total';
  END IF;
  v_target := v_subtotal - v_discount;

  IF v_discount > 0 THEN
    FOR v_i IN 1 .. v_n LOOP
      IF v_i <> v_absorb THEN
        v_others := v_others + round(v_units[v_i] * v_target / v_subtotal, 2) * v_qtys[v_i];
      END IF;
    END LOOP;
    v_needed := GREATEST(0, LEAST(v_units[v_absorb] * v_qtys[v_absorb], v_target - v_others));
  END IF;

  -- Output rows (one per line; the absorbing line may become two rows).
  FOR v_i IN 1 .. v_n LOOP
    SELECT ps.product_id, p.name AS product_name, p.category, ps.size, ps.color,
           COALESCE(ps.purchase_price, 0) AS purchase_price
      INTO v_r
    FROM public.product_sizes ps
    JOIN public.products p ON p.id = ps.product_id AND p.company_id = v_company_id
    WHERE ps.id = v_ids[v_i] AND ps.company_id = v_company_id;

    v_line := jsonb_build_object(
      'product_size_id', v_ids[v_i],
      'product_id', v_r.product_id,
      'product_name', v_r.product_name,
      'category', v_r.category,
      'size', v_r.size,
      'color', v_r.color,
      'purchase_price', v_r.purchase_price,
      'list_price', v_prices[v_i],
      'discount_pct', v_pcts[v_i]
    );

    IF v_discount = 0 THEN
      v_out := v_out || jsonb_build_array(v_line || jsonb_build_object(
        'quantity', v_qtys[v_i], 'price', v_units[v_i]));
    ELSIF v_i <> v_absorb THEN
      v_out := v_out || jsonb_build_array(v_line || jsonb_build_object(
        'quantity', v_qtys[v_i], 'price', round(v_units[v_i] * v_target / v_subtotal, 2)));
    ELSE
      v_cents := round(v_needed * 100)::bigint;
      v_base := v_cents / v_qtys[v_i];                       -- integer division (floor, >= 0)
      v_rem := (v_cents - v_base * v_qtys[v_i])::integer;    -- 0 .. qty-1 units get +0.01
      IF v_rem > 0 THEN
        v_out := v_out || jsonb_build_array(v_line || jsonb_build_object(
          'quantity', v_rem, 'price', round((v_base + 1)::numeric / 100, 2)));
      END IF;
      IF v_qtys[v_i] - v_rem > 0 THEN
        v_out := v_out || jsonb_build_array(v_line || jsonb_build_object(
          'quantity', v_qtys[v_i] - v_rem, 'price', round(v_base::numeric / 100, 2)));
      END IF;
    END IF;
  END LOOP;

  SELECT COALESCE(sum((o->>'price')::numeric * (o->>'quantity')::integer), 0)
    INTO v_final_total
  FROM jsonb_array_elements(v_out) AS o;
  v_final_total := round(v_final_total, 2);

  -- ── Payment must match the server total exactly ──────────────────────
  IF round(v_cash + v_card + v_transfer + v_debt, 2) <> v_final_total THEN
    RAISE EXCEPTION 'payment_mismatch' USING DETAIL = v_final_total::text;
  END IF;

  v_parts := (v_cash > 0)::integer + (v_card > 0)::integer
           + (v_transfer > 0)::integer + (v_debt > 0)::integer;
  v_payment_method := CASE
    WHEN v_parts > 1 THEN 'Aralash'
    WHEN v_card > 0 THEN 'Karta'
    WHEN v_transfer > 0 THEN 'O''tkazma'
    WHEN v_debt > 0 THEN 'Nasiya'
    ELSE 'Naqd'
  END;

  -- ── Writes ───────────────────────────────────────────────────────────
  INSERT INTO public.transactions (
    company_id, branch_id, customer_id, customer_name, total_amount, date,
    payment_method, status, shift_id, cashier_id, cashier_name,
    gift_amount, manual_discount, source, payment_breakdown, note,
    entered_at, created_at
  ) VALUES (
    v_company_id, v_branch_id, v_customer_id, v_customer_name, v_final_total, v_sale_day,
    v_payment_method, 'completed', NULL, v_uid, NULLIF(v_full_name, ''),
    0, v_subtotal - v_final_total, 'manual',
    jsonb_build_object('cash', v_cash, 'card', v_card, 'transfer', v_transfer, 'debt', v_debt),
    v_note, now(), v_sale_at
  )
  RETURNING id, created_at INTO v_transaction_id, v_created_at;

  INSERT INTO public.transaction_items (
    company_id, transaction_id, product_id, product_name, quantity, price,
    purchase_price, product_size_id, discount_percent, list_price, is_gift
  )
  SELECT v_company_id, v_transaction_id,
         (o->>'product_id')::uuid, o->>'product_name', (o->>'quantity')::integer,
         (o->>'price')::numeric, (o->>'purchase_price')::numeric,
         (o->>'product_size_id')::uuid, (o->>'discount_pct')::numeric,
         (o->>'list_price')::numeric, false
  FROM jsonb_array_elements(v_out) WITH ORDINALITY AS x(o, ord)
  ORDER BY x.ord;

  INSERT INTO public.stock_out_entries (
    company_id, branch_id, product_id, product_name, category, size, color,
    quantity, sell_price, total_amount, product_size_id,
    customer_id, customer_name, payment_method, date, note, entry_type, created_at
  )
  SELECT v_company_id, v_branch_id,
         (o->>'product_id')::uuid, o->>'product_name', o->>'category', o->>'size', o->>'color',
         (o->>'quantity')::integer, (o->>'price')::numeric,
         (o->>'price')::numeric * (o->>'quantity')::integer,
         (o->>'product_size_id')::uuid,
         v_customer_id, v_customer_name, v_payment_method, v_sale_day,
         'Qo''lda sotuv', 'sale', v_sale_at
  FROM jsonb_array_elements(v_out) WITH ORDINALITY AS x(o, ord)
  ORDER BY x.ord;

  -- One atomic decrement per distinct row (rows are already locked).
  UPDATE public.product_sizes ps
  SET stock = ps.stock - q.need, updated_at = now()
  FROM (
    SELECT t.id, sum(t.qty)::integer AS need
    FROM unnest(v_ids, v_qtys) AS t(id, qty)
    GROUP BY t.id
  ) q
  WHERE ps.id = q.id
    AND ps.company_id = v_company_id
    AND ps.branch_id = v_branch_id
    AND ps.stock >= q.need;
  GET DIAGNOSTICS v_updated = ROW_COUNT;
  IF v_updated <> v_distinct THEN
    RAISE EXCEPTION 'insufficient_stock';
  END IF;

  -- Debt: the same row give_nasiya writes for a sale on credit.
  IF v_debt > 0 THEN
    INSERT INTO public.nasiya_transactions (
      company_id, branch_id, customer_id, type, amount, note, related_transaction_id, created_at
    ) VALUES (
      v_company_id, v_branch_id, v_customer_id, 'given', v_debt,
      COALESCE(v_note, 'Qo''lda sotuv'), v_transaction_id, v_sale_at
    );
  END IF;

  RETURN jsonb_build_object(
    'transaction_id', v_transaction_id,
    'number', (SELECT t.number FROM public.transactions t
               WHERE t.id = v_transaction_id AND t.company_id = v_company_id),
    'total', v_final_total,
    'subtotal', v_subtotal,
    'discount_amount', v_subtotal - v_final_total,
    'debt_added', v_debt,
    'payment_method', v_payment_method,
    'sale_date', to_char(v_sale_day, 'YYYY-MM-DD'),
    'created_at', v_created_at,
    'branch_id', v_branch_id
  );
END;
$function$
;

-- create_manual_return
CREATE OR REPLACE FUNCTION public.create_manual_return(p_data jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  c_uuid_re constant text := '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
  c_money_re constant text := '^[0-9]{1,12}(\.[0-9]{1,6})?$';
  c_max_money constant numeric := 99999999999;     -- per price
  c_max_total constant numeric := 999999999999;    -- numeric(14,2) headroom
  c_default_reason constant text := 'Qo''lda qaytarish';
  v_company_id uuid;
  v_uid uuid := auth.uid();
  v_role text;
  v_status text;
  v_business_type text;
  v_is_admin boolean;
  v_txt text;
  v_today date;
  v_ret_at timestamptz;
  v_ret_day date;
  v_back_days integer;
  v_branch_id uuid;
  v_customer_id uuid;
  v_customer_branch uuid;
  v_reason text;
  v_note text;
  v_refund_method text;
  v_item jsonb;
  v_n integer;
  v_ids uuid[] := '{}';
  v_qtys integer[] := '{}';
  v_prices numeric[] := '{}';
  v_r record;
  v_distinct integer := 0;
  v_updated integer;
  v_total numeric := 0;
  v_balance numeric;
  v_return_id uuid;
  v_created_at timestamptz;
BEGIN
  -- ── Caller, company, permission ──────────────────────────────────────
  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;

  SELECT u.role, u.status, COALESCE(c.business_type, 'retail')
    INTO v_role, v_status, v_business_type
  FROM public.users u
  JOIN public.companies c ON c.id = u.company_id
  WHERE u.id = v_uid AND u.company_id = v_company_id;

  IF NOT FOUND OR v_status IS DISTINCT FROM 'active' OR NOT public.retail_enabled() THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  v_is_admin := v_role IN ('owner', 'admin');
  IF NOT v_is_admin AND NOT public.has_permission('pos') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  IF p_data IS NULL OR jsonb_typeof(p_data) <> 'object' THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'p_data';
  END IF;

  -- ── Header fields ────────────────────────────────────────────────────
  v_txt := NULLIF(btrim(p_data->>'branch_id'), '');
  IF v_txt IS NOT NULL AND v_txt !~ c_uuid_re THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'branch_id';
  END IF;
  v_branch_id := v_txt::uuid;

  v_txt := NULLIF(btrim(p_data->>'customer_id'), '');
  IF v_txt IS NOT NULL AND v_txt !~ c_uuid_re THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'customer_id';
  END IF;
  v_customer_id := v_txt::uuid;

  v_reason := NULLIF(btrim(p_data->>'reason'), '');
  IF length(v_reason) > 500 THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'reason';
  END IF;

  v_note := NULLIF(btrim(p_data->>'note'), '');
  IF length(v_note) > 1000 THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'note';
  END IF;

  IF p_data ? 'refund_method' AND jsonb_typeof(p_data->'refund_method') <> 'null' THEN
    v_refund_method := p_data->>'refund_method';
    IF jsonb_typeof(p_data->'refund_method') <> 'string'
       OR v_refund_method NOT IN ('cash', 'card', 'transfer', 'credit') THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'refund_method';
    END IF;
  END IF;
  IF v_customer_id IS NOT NULL THEN
    -- Owner decision: a customer's return is credited to the balance.
    IF v_refund_method IS NOT NULL AND v_refund_method <> 'credit' THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'refund_method';
    END IF;
    v_refund_method := 'credit';
    IF NOT v_is_admin AND NOT public.has_permission('nasiya') THEN
      RAISE EXCEPTION 'credit_forbidden';
    END IF;
  ELSE
    IF v_refund_method = 'credit' THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'refund_method';
    END IF;
    v_refund_method := COALESCE(v_refund_method, 'cash');
  END IF;

  -- ── Return date (business day = Asia/Tashkent, as create_manual_sale) ─
  v_today := (now() AT TIME ZONE 'Asia/Tashkent')::date;
  v_txt := NULLIF(btrim(p_data->>'date'), '');
  IF v_txt IS NULL THEN
    v_ret_at := now();
  ELSE
    BEGIN
      IF v_txt ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN
        v_ret_day := v_txt::date;
        v_ret_at := CASE WHEN v_ret_day = v_today THEN now()
                         ELSE (v_ret_day + time '12:00') AT TIME ZONE 'Asia/Tashkent' END;
      ELSE
        v_ret_at := v_txt::timestamptz;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'date';
    END;
    IF v_ret_at IS NULL OR NOT isfinite(v_ret_at) THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'date';
    END IF;
  END IF;
  v_ret_day := (v_ret_at AT TIME ZONE 'Asia/Tashkent')::date;

  v_back_days := CASE WHEN v_is_admin THEN 31 ELSE 1 END;
  IF v_ret_day < v_today - v_back_days THEN
    RAISE EXCEPTION 'return_date_out_of_range' USING DETAIL = 'too_old';
  END IF;
  IF v_ret_day > v_today + 1 THEN
    RAISE EXCEPTION 'return_date_out_of_range' USING DETAIL = 'future';
  END IF;

  -- ── Branch ('branch_forbidden' / 'no_default_branch' from the helper) ─
  v_branch_id := public.resolve_branch_id(v_branch_id);

  -- ── Customer (locked first, as sell_cart / create_manual_sale) ───────
  IF v_customer_id IS NOT NULL THEN
    SELECT c.branch_id INTO v_customer_branch
    FROM public.customers c
    WHERE c.id = v_customer_id AND c.company_id = v_company_id
    FOR NO KEY UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'customer_not_found';
    END IF;
    IF v_customer_branch IS DISTINCT FROM v_branch_id THEN
      RAISE EXCEPTION 'customer_wrong_branch';
    END IF;
  END IF;

  -- ── Lines: parse ─────────────────────────────────────────────────────
  IF jsonb_typeof(p_data->'lines') IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'lines';
  END IF;
  v_n := jsonb_array_length(p_data->'lines');
  IF v_n = 0 OR v_n > 200 THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'lines';
  END IF;

  FOR v_item IN SELECT value FROM jsonb_array_elements(p_data->'lines')
  LOOP
    IF jsonb_typeof(v_item) IS DISTINCT FROM 'object' THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'lines';
    END IF;

    v_txt := btrim(v_item->>'size_id');
    IF v_txt IS NULL OR v_txt !~ c_uuid_re THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'size_id';
    END IF;
    v_ids := v_ids || v_txt::uuid;

    v_txt := btrim(v_item->>'quantity');
    IF v_txt IS NULL OR v_txt !~ '^[0-9]{1,7}$' OR v_txt::integer <= 0 OR v_txt::integer > 1000000 THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'quantity';
    END IF;
    v_qtys := v_qtys || v_txt::integer;

    v_txt := btrim(v_item->>'price');
    IF v_txt IS NULL OR v_txt !~ c_money_re OR v_txt::numeric > c_max_money THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'price';
    END IF;
    v_prices := v_prices || round(v_txt::numeric, 2);
  END LOOP;

  -- ── Rows: lock (stable id order), then validate every distinct row ───
  PERFORM 1
  FROM public.product_sizes ps
  WHERE ps.company_id = v_company_id
    AND ps.id = ANY (v_ids)
  ORDER BY ps.id
  FOR UPDATE;

  FOR v_r IN
    SELECT q.id, ps.id AS ps_id, ps.branch_id
    FROM (
      SELECT t.id, min(t.ord) AS ord
      FROM unnest(v_ids) WITH ORDINALITY AS t(id, ord)
      GROUP BY t.id
    ) q
    LEFT JOIN public.product_sizes ps
      ON ps.id = q.id
     AND ps.company_id = v_company_id
     AND EXISTS (SELECT 1 FROM public.products p
                 WHERE p.id = ps.product_id AND p.company_id = v_company_id)
    ORDER BY q.ord
  LOOP
    v_distinct := v_distinct + 1;
    IF v_r.ps_id IS NULL THEN
      RAISE EXCEPTION 'product_size_not_found' USING DETAIL = v_r.id::text;
    END IF;
    IF v_r.branch_id IS DISTINCT FROM v_branch_id THEN
      RAISE EXCEPTION 'wrong_branch' USING DETAIL = v_r.id::text;
    END IF;
  END LOOP;

  SELECT COALESCE(sum(round(t.price * t.qty, 2)), 0) INTO v_total
  FROM unnest(v_prices, v_qtys) AS t(price, qty);
  IF v_total > c_max_total THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'lines';
  END IF;

  -- ── Writes ───────────────────────────────────────────────────────────
  INSERT INTO public.returns (
    company_id, branch_id, transaction_id, created_by, reason, created_at,
    source, customer_id, note, refund_method, entered_at
  ) VALUES (
    v_company_id, v_branch_id, NULL, v_uid, COALESCE(v_reason, c_default_reason), v_ret_at,
    'manual', v_customer_id, v_note, v_refund_method, now()
  )
  RETURNING id, created_at INTO v_return_id, v_created_at;

  INSERT INTO public.return_items (return_id, transaction_item_id, product_size_id, quantity, refund_amount)
  SELECT v_return_id, NULL, t.id, t.qty, round(t.price * t.qty, 2)
  FROM unnest(v_ids, v_qtys, v_prices) WITH ORDINALITY AS t(id, qty, price, ord)
  ORDER BY t.ord;

  INSERT INTO public.stock_in_entries (
    company_id, branch_id, product_id, product_name, category, size, color,
    quantity, unit_price, purchase_price, selling_price, total_amount, date, note,
    entry_type, product_size_id, created_at
  )
  SELECT v_company_id, v_branch_id, ps.product_id, p.name, p.category, ps.size, ps.color,
         t.qty, t.price, COALESCE(ps.purchase_price, 0), t.price, round(t.price * t.qty, 2), v_ret_day,
         COALESCE(v_reason, c_default_reason), 'return', t.id, v_ret_at
  FROM unnest(v_ids, v_qtys, v_prices) WITH ORDINALITY AS t(id, qty, price, ord)
  JOIN public.product_sizes ps ON ps.id = t.id AND ps.company_id = v_company_id
  JOIN public.products p ON p.id = ps.product_id AND p.company_id = v_company_id
  ORDER BY t.ord;

  -- One atomic increment per distinct row (rows are already locked).
  UPDATE public.product_sizes ps
  SET stock = ps.stock + q.need, updated_at = now()
  FROM (
    SELECT t.id, sum(t.qty)::integer AS need
    FROM unnest(v_ids, v_qtys) AS t(id, qty)
    GROUP BY t.id
  ) q
  WHERE ps.id = q.id
    AND ps.company_id = v_company_id
    AND ps.branch_id = v_branch_id;
  GET DIAGNOSTICS v_updated = ROW_COUNT;
  IF v_updated <> v_distinct THEN
    RAISE EXCEPTION 'product_size_not_found';
  END IF;

  -- ── Customer credit (balance read under the customer row lock) ───────
  IF v_customer_id IS NOT NULL THEN
    SELECT COALESCE(SUM(CASE WHEN n.type = 'given' THEN n.amount WHEN n.type = 'repaid' THEN -n.amount END), 0)
      INTO v_balance
    FROM public.nasiya_transactions n
    WHERE n.company_id = v_company_id AND n.customer_id = v_customer_id
      AND n.status = 'posted';

    IF v_total > 0 THEN
      INSERT INTO public.nasiya_transactions (
        company_id, branch_id, customer_id, type, amount, note,
        payment_method, status, entered_at, created_by, created_at, return_id
      ) VALUES (
        v_company_id, v_branch_id, v_customer_id, 'repaid', v_total,
        'Qaytarish' || COALESCE(': ' || v_reason, ''),
        NULL, 'posted', now(), v_uid, v_ret_at, v_return_id
      );
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'id', v_return_id,
    'number', (SELECT r.number FROM public.returns r
               WHERE r.id = v_return_id AND r.company_id = v_company_id),
    'total', v_total,
    'return_date', to_char(v_ret_day, 'YYYY-MM-DD'),
    'created_at', v_created_at,
    'branch_id', v_branch_id,
    'customer_id', v_customer_id,
    'refund_method', v_refund_method,
    'balance_before', v_balance,
    'balance_after', CASE WHEN v_customer_id IS NOT NULL THEN v_balance - v_total END
  );
END;
$function$
;

-- record_customer_payment
CREATE OR REPLACE FUNCTION public.record_customer_payment(p_data jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  c_uuid_re constant text := '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
  c_money_re constant text := '^[0-9]{1,12}(\.[0-9]{1,6})?$';
  c_max_money constant numeric := 999999999999;   -- numeric(14,2) headroom
  v_company_id uuid;
  v_uid uuid := auth.uid();
  v_role text;
  v_account text;
  v_status text;
  v_business_type text;
  v_is_admin boolean;
  v_txt text;
  v_customer_id uuid;
  v_req_branch uuid;
  v_branch_id uuid;
  v_amount numeric;
  v_method text;
  v_note text;
  v_advance boolean := false;
  v_today date;
  v_pay_at timestamptz;
  v_pay_day date;
  v_back_days integer;
  v_balance numeric;
  v_id uuid;
  v_created_at timestamptz;
BEGIN
  -- ── Caller, company, permission ──────────────────────────────────────
  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;

  SELECT u.role, u.status, COALESCE(c.business_type, 'retail')
    INTO v_role, v_status, v_business_type
  FROM public.users u
  JOIN public.companies c ON c.id = u.company_id
  WHERE u.id = v_uid AND u.company_id = v_company_id;

  IF NOT FOUND OR v_status IS DISTINCT FROM 'active' OR NOT public.retail_enabled() THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  v_is_admin := v_role IN ('owner', 'admin');
  IF NOT v_is_admin AND NOT public.has_permission('nasiya') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  IF p_data IS NULL OR jsonb_typeof(p_data) <> 'object' THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'p_data';
  END IF;

  -- ── Fields ───────────────────────────────────────────────────────────
  v_txt := NULLIF(btrim(p_data->>'customer_id'), '');
  IF v_txt IS NULL OR v_txt !~ c_uuid_re THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'customer_id';
  END IF;
  v_customer_id := v_txt::uuid;

  v_txt := NULLIF(btrim(p_data->>'branch_id'), '');
  IF v_txt IS NOT NULL AND v_txt !~ c_uuid_re THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'branch_id';
  END IF;
  v_req_branch := v_txt::uuid;

  v_txt := NULLIF(btrim(p_data->>'amount'), '');
  IF v_txt IS NULL OR v_txt !~ c_money_re OR v_txt::numeric > c_max_money
     OR round(v_txt::numeric, 2) <= 0 THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'amount';
  END IF;
  v_amount := round(v_txt::numeric, 2);

  IF NOT (p_data ? 'method') THEN
    v_method := 'cash';
  ELSIF jsonb_typeof(p_data->'method') = 'null' THEN
    v_method := NULL;                       -- unspecified (repay_nasiya)
  ELSE
    v_method := p_data->>'method';
    IF jsonb_typeof(p_data->'method') <> 'string' OR v_method NOT IN ('cash', 'card', 'transfer') THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'method';
    END IF;
  END IF;

  v_note := NULLIF(btrim(p_data->>'note'), '');
  IF length(v_note) > 1000 THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'note';
  END IF;

  IF p_data ? 'allow_advance' AND jsonb_typeof(p_data->'allow_advance') <> 'null' THEN
    IF jsonb_typeof(p_data->'allow_advance') <> 'boolean' THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'allow_advance';
    END IF;
    v_advance := (p_data->>'allow_advance')::boolean;
  END IF;
  IF v_advance AND NOT v_is_admin THEN
    RAISE EXCEPTION 'advance_forbidden';
  END IF;

  -- ── Pay date (business day = Asia/Tashkent, as create_manual_sale) ───
  v_today := (now() AT TIME ZONE 'Asia/Tashkent')::date;
  v_txt := NULLIF(btrim(p_data->>'pay_date'), '');
  IF v_txt IS NULL THEN
    v_pay_at := now();
  ELSE
    BEGIN
      IF v_txt ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN
        v_pay_day := v_txt::date;
        v_pay_at := CASE WHEN v_pay_day = v_today THEN now()
                         ELSE (v_pay_day + time '12:00') AT TIME ZONE 'Asia/Tashkent' END;
      ELSE
        v_pay_at := v_txt::timestamptz;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'pay_date';
    END;
    IF v_pay_at IS NULL OR NOT isfinite(v_pay_at) THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'pay_date';
    END IF;
  END IF;
  v_pay_day := (v_pay_at AT TIME ZONE 'Asia/Tashkent')::date;

  v_back_days := CASE WHEN v_is_admin THEN 31 ELSE 1 END;
  IF v_pay_day < v_today - v_back_days THEN
    RAISE EXCEPTION 'pay_date_out_of_range' USING DETAIL = 'too_old';
  END IF;
  IF v_pay_day > v_today + 1 THEN
    RAISE EXCEPTION 'pay_date_out_of_range' USING DETAIL = 'future';
  END IF;

  -- ── Customer: lock (same lock as sell_cart / create_manual_sale) ─────
  SELECT c.branch_id INTO v_branch_id
  FROM public.customers c
  WHERE c.id = v_customer_id AND c.company_id = v_company_id
  FOR NO KEY UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'customer_not_found';
  END IF;

  -- Branch: like repay_nasiya (caller must see the customer's branch).
  IF v_req_branch IS NOT NULL THEN
    PERFORM public.assert_branch_access(v_req_branch);
  END IF;
  PERFORM public.assert_branch_access(v_branch_id);
  IF v_req_branch IS NOT NULL AND v_req_branch <> v_branch_id THEN
    RAISE EXCEPTION 'customer_wrong_branch';
  END IF;

  -- ── Balance under the row lock (posted rows only) ────────────────────
  SELECT COALESCE(SUM(CASE WHEN n.type = 'given' THEN n.amount WHEN n.type = 'repaid' THEN -n.amount END), 0)
    INTO v_balance
  FROM public.nasiya_transactions n
  WHERE n.company_id = v_company_id AND n.customer_id = v_customer_id
    AND n.status = 'posted';

  IF v_amount > v_balance AND NOT v_advance THEN
    RAISE EXCEPTION 'Repayment amount % exceeds outstanding nasiya balance %', v_amount, v_balance;
  END IF;

  -- Payment account label (cash desk / bank name), migration 20261113000004.
  IF p_data ? 'account' AND jsonb_typeof(p_data->'account') NOT IN ('null', 'string') THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'account';
  END IF;
  v_account := NULLIF(btrim(COALESCE(p_data->>'account', '')), '');
  IF v_account IS NOT NULL AND char_length(v_account) > 80 THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'account';
  END IF;

  -- ── Write ────────────────────────────────────────────────────────────
  INSERT INTO public.nasiya_transactions (
    company_id, branch_id, customer_id, type, amount, note,
    payment_method, payment_account, status, entered_at, created_by, created_at
  ) VALUES (
    v_company_id, v_branch_id, v_customer_id, 'repaid', v_amount, v_note,
    v_method, v_account, 'posted', now(), v_uid, v_pay_at
  )
  RETURNING id, created_at INTO v_id, v_created_at;

  RETURN jsonb_build_object(
    'id', v_id,
    'number', (SELECT n.number FROM public.nasiya_transactions n
               WHERE n.id = v_id AND n.company_id = v_company_id),
    'amount', v_amount,
    'balance_before', v_balance,
    'balance_after', v_balance - v_amount,
    'method', v_method,
    'account', v_account,
    'pay_date', to_char(v_pay_day, 'YYYY-MM-DD'),
    'created_at', v_created_at,
    'customer_id', v_customer_id,
    'branch_id', v_branch_id
  );
END;
$function$
;

-- cancel_customer_payment
CREATE OR REPLACE FUNCTION public.cancel_customer_payment(p_id uuid, p_note text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_uid uuid := auth.uid();
  v_role text;
  v_status text;
  v_business_type text;
  v_note text;
  v_customer_id uuid;
  v_row public.nasiya_transactions%ROWTYPE;
  v_before numeric;
  v_after numeric;
BEGIN
  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;

  SELECT u.role, u.status, COALESCE(c.business_type, 'retail')
    INTO v_role, v_status, v_business_type
  FROM public.users u
  JOIN public.companies c ON c.id = u.company_id
  WHERE u.id = v_uid AND u.company_id = v_company_id;

  IF NOT FOUND OR v_status IS DISTINCT FROM 'active' OR NOT public.retail_enabled()
     OR v_role NOT IN ('owner', 'admin') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  IF p_id IS NULL THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'p_id';
  END IF;

  v_note := NULLIF(btrim(p_note), '');
  IF length(v_note) > 1000 THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'note';
  END IF;

  SELECT n.customer_id INTO v_customer_id
  FROM public.nasiya_transactions n
  WHERE n.id = p_id AND n.company_id = v_company_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'payment_not_found';
  END IF;

  -- Customer first (same order as record_customer_payment), then the row.
  PERFORM 1 FROM public.customers c
  WHERE c.id = v_customer_id AND c.company_id = v_company_id
  FOR NO KEY UPDATE;

  SELECT * INTO v_row
  FROM public.nasiya_transactions n
  WHERE n.id = p_id AND n.company_id = v_company_id
  FOR UPDATE;

  IF NOT FOUND OR v_row.customer_id IS DISTINCT FROM v_customer_id THEN
    RAISE EXCEPTION 'payment_not_found';
  END IF;

  PERFORM public.assert_branch_access(v_row.branch_id);

  IF v_row.type <> 'repaid' THEN
    RAISE EXCEPTION 'not_a_payment';
  END IF;
  IF v_row.return_id IS NOT NULL THEN
    RAISE EXCEPTION 'not_a_payment' USING DETAIL = 'return_credit';
  END IF;
  IF v_row.status = 'cancelled' THEN
    RAISE EXCEPTION 'already_cancelled';
  END IF;

  SELECT COALESCE(SUM(CASE WHEN n.type = 'given' THEN n.amount WHEN n.type = 'repaid' THEN -n.amount END), 0)
    INTO v_before
  FROM public.nasiya_transactions n
  WHERE n.company_id = v_company_id AND n.customer_id = v_customer_id AND n.status = 'posted';

  UPDATE public.nasiya_transactions
  SET status = 'cancelled',
      cancelled_at = now(),
      cancelled_by = v_uid,
      cancel_note = v_note
  WHERE id = p_id AND company_id = v_company_id AND status = 'posted' AND type = 'repaid'
    AND return_id IS NULL;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'already_cancelled';
  END IF;

  SELECT COALESCE(SUM(CASE WHEN n.type = 'given' THEN n.amount WHEN n.type = 'repaid' THEN -n.amount END), 0)
    INTO v_after
  FROM public.nasiya_transactions n
  WHERE n.company_id = v_company_id AND n.customer_id = v_customer_id AND n.status = 'posted';

  IF v_after <> v_before + v_row.amount THEN
    RAISE EXCEPTION 'invariant_violation' USING DETAIL = 'balance';
  END IF;
END;
$function$
;

