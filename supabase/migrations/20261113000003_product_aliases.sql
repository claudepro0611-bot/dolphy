-- Per-product voice synonyms ("aliases") for production items and retail products.
--
-- WHAT
--   1) public.product_aliases_ok(text[]) -> boolean   (IMMUTABLE, CHECK helper)
--      true when: 1-dimensional (or empty), at most 30 entries, no NULL
--      entry, every entry 1..60 chars after btrim.
--   2) public.product_aliases_normalize(jsonb) -> text[] (IMMUTABLE, internal)
--      JSON null / [] -> '{}'; array of strings (numbers accepted as text,
--      JSON null elements dropped) -> trimmed (incl. NBSP / zero-width),
--      inner whitespace collapsed to one space, blanks dropped, deduped
--      case-insensitively (first occurrence + its spelling kept, input order
--      kept). Non-array / object / array / boolean element / > 100 input
--      elements / > 30 results / any result > 60 chars ->
--      'invalid_input' DETAIL 'aliases'.
--   3) prod_save_item(uuid, jsonb) RETURNS uuid - same signature / return.
--      Body = latest definition (20261110000014; 17..21 do not redefine it)
--      + optional p_data.aliases: key ABSENT -> '{}' on create / unchanged on
--      update; null or [] -> cleared. Everything else verbatim (permission,
--      business type, duplicates name/sku/barcode under 'prod_item_save:<co>',
--      unit-change guard, unique_violation mapping). The prod_audit trigger
--      (17) logs alias changes automatically (changed-columns diff).
--   4) create_product(jsonb) RETURNS uuid / update_product(uuid, jsonb)
--      RETURNS void - same signatures / returns. Bodies = latest definitions
--      (20261109000005: has_permission('mahsulotlar') + catalog_require_admin)
--      + the same optional aliases key with the same semantics and error.
--   5) prod_items.aliases / products.aliases text[] NOT NULL DEFAULT '{}'
--      + CHECK (product_aliases_ok(aliases)).
--
-- WHY
--   Voice entry (app/api/voice-command, components/kirim/Voice*) matches
--   spoken words to product names only. Shops call products by local /
--   slang names ("krem" for "Qaymoq 20%"), so each product needs its own
--   synonym list, editable in the catalog.
--
-- ACCESS (no new table; no policy or grant is weakened)
--   prod_items: authenticated keeps SELECT only (RLS company-scoped); writes
--     only through prod_save_item. products: INSERT / UPDATE / DELETE stay
--     revoked from authenticated (20260718000001); RLS "Company isolation"
--     SELECT unchanged; writes only through create_product / update_product.
--     The new columns are covered by the existing table-level SELECT grants.
--   product_aliases_normalize: EXECUTE revoked from PUBLIC, anon,
--     authenticated (internal, like prod_j*; runs inside the DEFINER RPCs).
--   product_aliases_ok: EXECUTE left to PUBLIC on purpose - it is a pure
--     boolean function evaluated by the CHECK constraints, and CHECK
--     evaluation needs EXECUTE for whichever role writes the row.
--   create_product / update_product: REVOKE EXECUTE FROM PUBLIC, anon added
--     (tightening only: anon was always refused with 'forbidden').
--   SECURITY: the two helpers are SECURITY INVOKER (no table access, nothing
--     to elevate) with a fixed search_path; the three RPCs stay SECURITY
--     DEFINER + search_path = public, pg_temp, company-scoped via
--     get_company_id() with the NULL guard.
--
-- LOCKS
--   SET LOCAL lock_timeout = '5s': the migration fails (nothing applied)
--   instead of queueing behind long transactions and blocking POS reads.
--   Functions are replaced first; the two ALTER TABLEs run LAST so their
--   ACCESS EXCLUSIVE locks (prod_items, products) are held only for the
--   remaining milliseconds until COMMIT. ADD COLUMN with a constant default
--   is metadata-only (no rewrite); the CHECK is validated by one scan of
--   each table (all rows hold '{}', which passes).
--
-- DESTRUCTIVE: none. No DROP, no data change, no column type change.
--
-- CLIENT DEPLOY: NOT required for safety. New key optional, signatures and
--   return shapes unchanged, new columns defaulted. Ship UI that reads
--   `aliases` explicitly only after this is applied (42703 before).
--   Contract: scratchpad aliases-contract.md / agent report.
--
-- Runs as one transaction (BEGIN/COMMIT): a failure leaves nothing applied.

BEGIN;

SET LOCAL lock_timeout = '5s';

-- ─── 1) Helpers ───────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.product_aliases_ok(p_aliases text[])
RETURNS boolean
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT p_aliases IS NOT NULL
     AND COALESCE(array_ndims(p_aliases), 1) = 1
     AND cardinality(p_aliases) <= 30
     AND NOT EXISTS (
       SELECT 1 FROM unnest(p_aliases) AS a(v)
       WHERE a.v IS NULL OR length(btrim(a.v)) NOT BETWEEN 1 AND 60
     )
$$;

COMMENT ON FUNCTION public.product_aliases_ok(text[]) IS
  'CHECK helper for prod_items.aliases / products.aliases: <= 30 entries, each 1..60 chars after trim, no NULLs.';

CREATE OR REPLACE FUNCTION public.product_aliases_normalize(p_val jsonb)
RETURNS text[]
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public, pg_temp
AS $$
DECLARE
  v_out text[];
BEGIN
  IF p_val IS NULL OR jsonb_typeof(p_val) = 'null' THEN
    RETURN '{}'::text[];
  END IF;
  IF jsonb_typeof(p_val) <> 'array' OR jsonb_array_length(p_val) > 100 THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'aliases';
  END IF;
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_val) AS e(v)
    WHERE jsonb_typeof(e.v) NOT IN ('string', 'number', 'null')
  ) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'aliases';
  END IF;

  SELECT COALESCE(array_agg(d.a ORDER BY d.ord), '{}'::text[])
  INTO v_out
  FROM (
    SELECT DISTINCT ON (lower(n.a)) n.a, n.ord
    FROM (
      SELECT regexp_replace(
               regexp_replace(e.v #>> '{}',
                 '^[\s ​  ﻿]+|[\s ​  ﻿]+$', '', 'g'),
               '[\s ​  ﻿]+', ' ', 'g') AS a,
             e.ord
      FROM jsonb_array_elements(p_val) WITH ORDINALITY AS e(v, ord)
      WHERE jsonb_typeof(e.v) <> 'null'
    ) n
    WHERE n.a <> ''
    ORDER BY lower(n.a), n.ord
  ) d;

  IF cardinality(v_out) > 30
     OR EXISTS (SELECT 1 FROM unnest(v_out) AS x(v) WHERE length(x.v) > 60) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'aliases';
  END IF;
  RETURN v_out;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.product_aliases_normalize(jsonb) FROM PUBLIC, anon, authenticated;

-- ─── 2) prod_save_item (replaced, same signature) ─────────────────────────
-- Body copied from 20261110000014. Additions marked "aliases".
CREATE OR REPLACE FUNCTION public.prod_save_item(p_id uuid, p_data jsonb)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid;
  v_id uuid;
  v_name text;
  v_group_id uuid;
  v_sku text;
  v_barcode text;
  v_unit text;
  v_weight numeric;
  v_type text;
  v_min numeric;
  v_max numeric;
  v_active boolean;
  v_description text;
  v_old_unit text;
  v_old_name text;
  v_old_sku text;
  v_old_barcode text;
  v_has_shelf boolean;
  v_shelf numeric;
  v_has_std boolean;
  v_std numeric;
  v_has_sale boolean;
  v_sale numeric;
  v_has_warn boolean;
  v_warn numeric;
  v_has_aliases boolean;
  v_aliases text[];
  v_con text;
BEGIN
  PERFORM public.assert_business_type('production');
  IF NOT public.has_permission('prod_catalog') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  IF p_data IS NULL OR jsonb_typeof(p_data) <> 'object' THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  v_name := public.prod_jtext(p_data, 'name', 200);
  v_group_id := public.prod_juuid(p_data, 'group_id');
  v_sku := public.prod_jtext(p_data, 'sku', 100);
  v_barcode := public.prod_jtext(p_data, 'barcode', 100);
  v_unit := public.prod_jtext(p_data, 'unit', 10);
  v_weight := public.prod_jnum(p_data, 'weight_kg', 3);
  v_type := public.prod_jtext(p_data, 'item_type', 20);
  v_min := public.prod_jnum(p_data, 'min_stock', 3);
  v_max := public.prod_jnum(p_data, 'max_stock', 3);
  v_active := public.prod_jbool(p_data, 'is_active');
  v_description := public.prod_jtext(p_data, 'description', 500);
  v_has_shelf := p_data ? 'shelf_life_days';
  v_shelf := public.prod_jnum(p_data, 'shelf_life_days', 3);
  v_has_std := p_data ? 'standard_cost';
  v_std := public.prod_jnum(p_data, 'standard_cost', 2);
  v_has_sale := p_data ? 'sale_price';
  v_sale := public.prod_jnum(p_data, 'sale_price', 2);
  v_has_warn := p_data ? 'expiry_warn_days';
  v_warn := public.prod_jnum(p_data, 'expiry_warn_days', 3);

  IF v_name IS NULL
     OR v_unit IS NULL OR v_unit NOT IN ('kg', 'l', 'g', 'pcs', 'm')
     OR v_type IS NULL OR v_type NOT IN ('raw', 'semi', 'finished', 'packaging')
     OR (v_weight IS NOT NULL AND v_weight < 0)
     OR (v_min IS NOT NULL AND v_min < 0)
     OR (v_max IS NOT NULL AND v_max < 0)
     OR (v_min IS NOT NULL AND v_max IS NOT NULL AND v_max < v_min)
     OR (v_shelf IS NOT NULL AND (v_shelf <> trunc(v_shelf) OR v_shelf NOT BETWEEN 1 AND 3650))
     OR (v_std IS NOT NULL AND v_std < 0)
     OR (v_sale IS NOT NULL AND v_sale < 0)
     OR (v_warn IS NOT NULL AND (v_warn <> trunc(v_warn) OR v_warn NOT BETWEEN 1 AND 365)) THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  -- aliases: absent -> unchanged / '{}' on create; null or [] -> cleared
  v_has_aliases := p_data ? 'aliases';
  IF v_has_aliases THEN
    v_aliases := public.product_aliases_normalize(p_data->'aliases');
  END IF;

  IF v_group_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.prod_item_groups WHERE id = v_group_id AND company_id = v_company_id
  ) THEN
    RAISE EXCEPTION 'not_found';
  END IF;

  -- Serialise catalog saves of the company (duplicate check + write).
  PERFORM pg_advisory_xact_lock(hashtextextended('prod_item_save:' || v_company_id::text, 0));

  IF p_id IS NOT NULL THEN
    SELECT unit, name, sku, barcode INTO v_old_unit, v_old_name, v_old_sku, v_old_barcode
    FROM public.prod_items
    WHERE id = p_id AND company_id = v_company_id
    FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'not_found';
    END IF;
  END IF;

  IF (p_id IS NULL OR lower(btrim(v_old_name)) <> lower(v_name)) AND EXISTS (
    SELECT 1 FROM public.prod_items
    WHERE company_id = v_company_id AND lower(btrim(name)) = lower(v_name)
      AND (p_id IS NULL OR id <> p_id)
  ) THEN
    RAISE EXCEPTION 'duplicate' USING DETAIL = 'name';
  END IF;
  IF v_sku IS NOT NULL AND (p_id IS NULL OR v_old_sku IS DISTINCT FROM v_sku) AND EXISTS (
    SELECT 1 FROM public.prod_items
    WHERE company_id = v_company_id AND sku = v_sku AND (p_id IS NULL OR id <> p_id)
  ) THEN
    RAISE EXCEPTION 'duplicate' USING DETAIL = 'sku';
  END IF;
  IF v_barcode IS NOT NULL AND (p_id IS NULL OR v_old_barcode IS DISTINCT FROM v_barcode) AND EXISTS (
    SELECT 1 FROM public.prod_items
    WHERE company_id = v_company_id AND barcode = v_barcode AND (p_id IS NULL OR id <> p_id)
  ) THEN
    RAISE EXCEPTION 'duplicate' USING DETAIL = 'barcode';
  END IF;

  BEGIN
    IF p_id IS NULL THEN
      INSERT INTO public.prod_items (
        company_id, group_id, name, sku, barcode, unit, weight_kg, item_type,
        min_stock, max_stock, is_active, description, shelf_life_days,
        standard_cost, sale_price, expiry_warn_days, aliases
      ) VALUES (
        v_company_id, v_group_id, v_name, v_sku, v_barcode, v_unit, v_weight, v_type,
        v_min, v_max, COALESCE(v_active, true), v_description, v_shelf::integer,
        v_std, v_sale, v_warn::integer, COALESCE(v_aliases, '{}'::text[])
      )
      RETURNING id INTO v_id;
    ELSE
      IF v_old_unit <> v_unit AND (
        EXISTS (SELECT 1 FROM public.prod_stock_movements
                WHERE company_id = v_company_id AND item_id = p_id)
        OR EXISTS (SELECT 1 FROM public.prod_lots
                   WHERE company_id = v_company_id AND item_id = p_id)
      ) THEN
        RAISE EXCEPTION 'invalid_input';
      END IF;

      UPDATE public.prod_items
      SET group_id = v_group_id,
          name = v_name,
          sku = v_sku,
          barcode = v_barcode,
          unit = v_unit,
          weight_kg = v_weight,
          item_type = v_type,
          min_stock = v_min,
          max_stock = v_max,
          is_active = COALESCE(v_active, is_active),
          description = v_description,
          shelf_life_days = CASE WHEN v_has_shelf THEN v_shelf::integer ELSE shelf_life_days END,
          standard_cost = CASE WHEN v_has_std THEN v_std ELSE standard_cost END,
          sale_price = CASE WHEN v_has_sale THEN v_sale ELSE sale_price END,
          expiry_warn_days = CASE WHEN v_has_warn THEN v_warn::integer ELSE expiry_warn_days END,
          aliases = CASE WHEN v_has_aliases THEN v_aliases ELSE aliases END,
          updated_at = now()
      WHERE id = p_id AND company_id = v_company_id
      RETURNING id INTO v_id;
    END IF;
  EXCEPTION
    WHEN unique_violation THEN
      GET STACKED DIAGNOSTICS v_con = CONSTRAINT_NAME;
      RAISE EXCEPTION 'duplicate' USING DETAIL = CASE
        WHEN v_con LIKE '%sku%' THEN 'sku'
        WHEN v_con LIKE '%barcode%' THEN 'barcode'
        ELSE 'name' END;
  END;

  RETURN v_id;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.prod_save_item(uuid, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.prod_save_item(uuid, jsonb) TO authenticated;

-- ─── 3) create_product (replaced, same signature) ─────────────────────────
-- Body copied from 20261109000005 (6a). Addition: aliases.
CREATE OR REPLACE FUNCTION public.create_product(p_data jsonb)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid;
  v_warehouse_id uuid;
  v_id uuid;
  v_aliases text[];
BEGIN
  IF NOT public.has_permission('mahsulotlar') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  PERFORM public.catalog_require_admin();

  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;

  IF p_data IS NULL OR NULLIF(trim(p_data->>'name'), '') IS NULL THEN
    RAISE EXCEPTION 'Product name is required';
  END IF;

  v_warehouse_id := NULLIF(p_data->>'warehouse_id', '')::uuid;
  IF v_warehouse_id IS NULL THEN
    RAISE EXCEPTION 'Warehouse is required';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.warehouses WHERE id = v_warehouse_id AND company_id = v_company_id
  ) THEN
    RAISE EXCEPTION 'Invalid warehouse';
  END IF;

  -- aliases: absent / null / [] -> '{}'
  v_aliases := CASE WHEN p_data ? 'aliases'
    THEN public.product_aliases_normalize(p_data->'aliases')
    ELSE '{}'::text[]
  END;

  INSERT INTO public.products (
    company_id, name, sku, category, price, min_stock, colors, description, status, warehouse_id,
    barcode, image_url, aliases
  ) VALUES (
    v_company_id,
    trim(p_data->>'name'),
    NULLIF(p_data->>'sku', ''),
    p_data->>'category',
    COALESCE((p_data->>'price')::numeric, 0),
    COALESCE((p_data->>'min_stock')::integer, 5),
    CASE WHEN p_data ? 'colors'
      THEN ARRAY(SELECT jsonb_array_elements_text(p_data->'colors'))
      ELSE '{}'::text[]
    END,
    p_data->>'description',
    COALESCE(p_data->>'status', 'active'),
    v_warehouse_id,
    NULLIF(p_data->>'barcode', ''),
    NULLIF(p_data->>'image_url', ''),
    v_aliases
  )
  RETURNING id INTO v_id;

  RETURN v_id;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.create_product(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_product(jsonb) TO authenticated;

-- ─── 4) update_product (replaced, same signature) ─────────────────────────
-- Body copied from 20261109000005 (6b). Addition: aliases.
CREATE OR REPLACE FUNCTION public.update_product(p_id uuid, p_data jsonb)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid;
  v_warehouse_id uuid;
  v_has_aliases boolean;
  v_aliases text[];
BEGIN
  IF NOT public.has_permission('mahsulotlar') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  PERFORM public.catalog_require_admin();

  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;

  IF p_data ? 'warehouse_id' THEN
    v_warehouse_id := NULLIF(p_data->>'warehouse_id', '')::uuid;
    IF v_warehouse_id IS NULL THEN
      RAISE EXCEPTION 'Warehouse is required';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM public.warehouses WHERE id = v_warehouse_id AND company_id = v_company_id
    ) THEN
      RAISE EXCEPTION 'Invalid warehouse';
    END IF;
  END IF;

  -- aliases: absent -> unchanged; null or [] -> cleared
  v_has_aliases := COALESCE(p_data ? 'aliases', false);
  IF v_has_aliases THEN
    v_aliases := public.product_aliases_normalize(p_data->'aliases');
  END IF;

  UPDATE public.products SET
    name = CASE WHEN p_data ? 'name' THEN trim(p_data->>'name') ELSE name END,
    sku = CASE WHEN p_data ? 'sku' THEN NULLIF(p_data->>'sku', '') ELSE sku END,
    category = CASE WHEN p_data ? 'category' THEN p_data->>'category' ELSE category END,
    price = CASE WHEN p_data ? 'price' THEN COALESCE((p_data->>'price')::numeric, price) ELSE price END,
    min_stock = CASE WHEN p_data ? 'min_stock' THEN COALESCE((p_data->>'min_stock')::integer, min_stock) ELSE min_stock END,
    colors = CASE WHEN p_data ? 'colors'
      THEN ARRAY(SELECT jsonb_array_elements_text(p_data->'colors'))
      ELSE colors
    END,
    description = CASE WHEN p_data ? 'description' THEN p_data->>'description' ELSE description END,
    status = CASE WHEN p_data ? 'status' THEN p_data->>'status' ELSE status END,
    warehouse_id = CASE WHEN p_data ? 'warehouse_id' THEN v_warehouse_id ELSE warehouse_id END,
    barcode = CASE WHEN p_data ? 'barcode' THEN NULLIF(p_data->>'barcode', '') ELSE barcode END,
    image_url = CASE WHEN p_data ? 'image_url' THEN NULLIF(p_data->>'image_url', '') ELSE image_url END,
    aliases = CASE WHEN v_has_aliases THEN v_aliases ELSE aliases END
  WHERE id = p_id AND company_id = v_company_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Product not found';
  END IF;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.update_product(uuid, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_product(uuid, jsonb) TO authenticated;

-- ─── 5) Columns (LAST: shortest ACCESS EXCLUSIVE hold) ────────────────────

ALTER TABLE public.prod_items
  ADD COLUMN aliases text[] NOT NULL DEFAULT '{}'::text[]
    CONSTRAINT prod_items_aliases_check CHECK (public.product_aliases_ok(aliases));

COMMENT ON COLUMN public.prod_items.aliases IS
  'Voice / search synonyms (normalized, <= 30, each <= 60 chars). Write via prod_save_item p_data.aliases.';

ALTER TABLE public.products
  ADD COLUMN aliases text[] NOT NULL DEFAULT '{}'::text[]
    CONSTRAINT products_aliases_check CHECK (public.product_aliases_ok(aliases));

COMMENT ON COLUMN public.products.aliases IS
  'Voice / search synonyms (normalized, <= 30, each <= 60 chars). Write via create_product / update_product p_data.aliases.';

COMMIT;

-- ─── Verification (run manually after applying) ────────────────────────────
-- SELECT table_name, column_default, is_nullable FROM information_schema.columns
--   WHERE table_schema = 'public' AND column_name = 'aliases';           -- 2 rows, '{}', NO
-- SELECT conname FROM pg_constraint WHERE conname IN ('prod_items_aliases_check', 'products_aliases_check');
-- SELECT has_function_privilege('anon', 'public.create_product(jsonb)', 'EXECUTE');            -- false
-- SELECT has_function_privilege('authenticated', 'public.product_aliases_normalize(jsonb)', 'EXECUTE'); -- false
