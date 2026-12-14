-- Retail catalog audit fixes (01.12.2026).
--
-- 1. products.min_stock integer -> numeric(14,3): a 0.5 kg minimum could not be
--    stored. product_color_min_stock.min_stock is already numeric(14,3) (live).
--    No view depends on the column (pg_depend checked); plpgsql readers
--    (retail_low_stock_colors / retail_low_stock_count) already compare as numeric.
-- 2. create_product / update_product (started from the LIVE definitions):
--    * min_stock read as numeric (>= 0, 3 decimals); create default 0 (= off) instead of 5.
--    * optional keys size_type / country / brand (both) and color_min_stock (update)
--      are applied inside the same call through the existing setters, so the product
--      form saves in ONE transaction - a failure no longer leaves a half-configured product.
--      Keys absent = unchanged, so old clients (mobile) keep working.
-- 3. retail_import_batches + register_import_batch / release_import_batch:
--    server-side duplicate guard for the Excel product import (was localStorage only).

-- ─── 1. min_stock numeric ───────────────────────────────────────────────────
ALTER TABLE public.products
  ALTER COLUMN min_stock TYPE numeric(14,3) USING min_stock::numeric(14,3),
  ALTER COLUMN min_stock SET DEFAULT 0;

-- Shared parser: '' / null -> NULL, else a number >= 0 with at most 3 decimals.
CREATE OR REPLACE FUNCTION public.retail_parse_min_stock(p_value text)
RETURNS numeric
LANGUAGE plpgsql
IMMUTABLE
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v text := NULLIF(replace(btrim(COALESCE(p_value, '')), ',', '.'), '');
BEGIN
  IF v IS NULL THEN
    RETURN NULL;
  END IF;
  IF v !~ '^[0-9]{1,7}(\.[0-9]{1,3})?$' THEN
    RAISE EXCEPTION 'invalid_input' USING ERRCODE = '22023', DETAIL = 'min_stock';
  END IF;
  RETURN v::numeric;
END;
$function$;

-- ─── 2. create_product ──────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.create_product(p_data jsonb)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_warehouse_id uuid;
  v_id uuid;
  v_aliases text[];
  v_unit text;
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

  -- unit: absent / blank -> 'dona'
  v_unit := COALESCE(public.product_unit_normalize(p_data->>'unit'), 'dona');

  INSERT INTO public.products (
    company_id, name, sku, category, price, min_stock, colors, description, status, warehouse_id,
    barcode, image_url, aliases, unit
  ) VALUES (
    v_company_id,
    trim(p_data->>'name'),
    NULLIF(p_data->>'sku', ''),
    NULLIF(btrim(COALESCE(p_data->>'category', '')), ''),
    COALESCE((p_data->>'price')::numeric, 0),
    -- 0 = no low-stock alert (the old default 5 made most colour groups 'low').
    COALESCE(public.retail_parse_min_stock(p_data->>'min_stock'), 0),
    CASE WHEN p_data ? 'colors'
      THEN ARRAY(SELECT jsonb_array_elements_text(p_data->'colors'))
      ELSE '{}'::text[]
    END,
    p_data->>'description',
    COALESCE(p_data->>'status', 'active'),
    v_warehouse_id,
    -- Barcode given when the product is created: typed one, else the next free EAN-13.
    COALESCE(NULLIF(btrim(p_data->>'barcode'), ''), public.retail_next_barcode(v_company_id)),
    NULLIF(p_data->>'image_url', ''),
    v_aliases,
    v_unit
  )
  RETURNING id INTO v_id;

  -- Optional attributes, same transaction (any error rolls the product back).
  IF p_data ? 'size_type' AND NULLIF(btrim(COALESCE(p_data->>'size_type', '')), '') IS NOT NULL THEN
    PERFORM public.set_product_size_type(v_id, p_data->>'size_type');
  END IF;
  IF p_data ? 'country' AND NULLIF(btrim(COALESCE(p_data->>'country', '')), '') IS NOT NULL THEN
    PERFORM public.set_product_country(v_id, p_data->>'country');
  END IF;
  IF p_data ? 'brand' AND NULLIF(btrim(COALESCE(p_data->>'brand', '')), '') IS NOT NULL THEN
    PERFORM public.set_product_brand(v_id, p_data->>'brand');
  END IF;

  RETURN v_id;
END;
$function$;

-- ─── 2. update_product ──────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.update_product(p_id uuid, p_data jsonb)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_warehouse_id uuid;
  v_has_aliases boolean;
  v_aliases text[];
  v_unit text;
  v_min numeric;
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

  -- unit: absent / blank -> unchanged
  v_unit := public.product_unit_normalize(p_data->>'unit');

  -- min_stock: absent / blank -> unchanged
  v_min := public.retail_parse_min_stock(p_data->>'min_stock');

  UPDATE public.products SET
    name = CASE WHEN p_data ? 'name' THEN trim(p_data->>'name') ELSE name END,
    sku = CASE WHEN p_data ? 'sku' THEN NULLIF(p_data->>'sku', '') ELSE sku END,
    category = CASE WHEN p_data ? 'category' THEN NULLIF(btrim(COALESCE(p_data->>'category', '')), '') ELSE category END,
    price = CASE WHEN p_data ? 'price' THEN COALESCE((p_data->>'price')::numeric, price) ELSE price END,
    min_stock = COALESCE(v_min, min_stock),
    colors = CASE WHEN p_data ? 'colors'
      THEN ARRAY(SELECT jsonb_array_elements_text(p_data->'colors'))
      ELSE colors
    END,
    description = CASE WHEN p_data ? 'description' THEN p_data->>'description' ELSE description END,
    status = CASE WHEN p_data ? 'status' THEN p_data->>'status' ELSE status END,
    warehouse_id = CASE WHEN p_data ? 'warehouse_id' THEN v_warehouse_id ELSE warehouse_id END,
    barcode = CASE WHEN p_data ? 'barcode' THEN NULLIF(p_data->>'barcode', '') ELSE barcode END,
    image_url = CASE WHEN p_data ? 'image_url' THEN NULLIF(p_data->>'image_url', '') ELSE image_url END,
    aliases = CASE WHEN v_has_aliases THEN v_aliases ELSE aliases END,
    unit = COALESCE(v_unit, unit)
  WHERE id = p_id AND company_id = v_company_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Product not found';
  END IF;

  -- Optional attributes, same transaction. Present key = set (null / '' clears).
  IF p_data ? 'size_type' THEN
    PERFORM public.set_product_size_type(p_id, p_data->>'size_type');
  END IF;
  IF p_data ? 'country' THEN
    PERFORM public.set_product_country(p_id, p_data->>'country');
  END IF;
  IF p_data ? 'brand' THEN
    PERFORM public.set_product_brand(p_id, p_data->>'brand');
  END IF;
  IF p_data ? 'color_min_stock' AND jsonb_typeof(p_data->'color_min_stock') = 'array' THEN
    PERFORM public.set_product_color_min_stock(p_id, p_data->'color_min_stock');
  END IF;
END;
$function$;

-- ─── 3. Excel import duplicate guard ────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.retail_import_batches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  file_hash text NOT NULL CHECK (file_hash ~ '^[0-9a-f]{32,128}$'),
  file_name text,
  rows integer NOT NULL DEFAULT 0 CHECK (rows >= 0),
  user_id uuid DEFAULT auth.uid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  -- Forced re-imports of the same file (owner/admin confirmed).
  forced_count integer NOT NULL DEFAULT 0,
  last_forced_at timestamptz,
  CONSTRAINT retail_import_batches_company_hash_key UNIQUE (company_id, file_hash)
);

ALTER TABLE public.retail_import_batches ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS retail_import_batches_select ON public.retail_import_batches;
CREATE POLICY retail_import_batches_select ON public.retail_import_batches
  FOR SELECT TO authenticated USING (company_id = public.get_company_id());
-- Writes only through the RPCs below.
REVOKE ALL ON public.retail_import_batches FROM anon;
REVOKE INSERT, UPDATE, DELETE ON public.retail_import_batches FROM authenticated;
GRANT SELECT ON public.retail_import_batches TO authenticated;

-- Registers a file before its rows are imported. Same file again ->
-- 'duplicate_import' with DETAIL = first import time (ISO, UTC). p_force (owner /
-- admin only) records a confirmed re-import instead of raising.
CREATE OR REPLACE FUNCTION public.register_import_batch(
  p_hash text, p_rows integer, p_file_name text DEFAULT NULL, p_force boolean DEFAULT false)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_hash text := lower(btrim(COALESCE(p_hash, '')));
  v_id uuid;
  v_at timestamptz;
BEGIN
  IF NOT public.has_permission('mahsulotlar') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;
  IF v_hash !~ '^[0-9a-f]{32,128}$' THEN
    RAISE EXCEPTION 'invalid_input' USING ERRCODE = '22023', DETAIL = 'file_hash';
  END IF;

  INSERT INTO public.retail_import_batches (company_id, file_hash, file_name, rows, user_id)
  VALUES (v_company_id, v_hash, NULLIF(left(btrim(COALESCE(p_file_name, '')), 255), ''), GREATEST(COALESCE(p_rows, 0), 0), auth.uid())
  ON CONFLICT (company_id, file_hash) DO NOTHING
  RETURNING id INTO v_id;
  IF v_id IS NOT NULL THEN
    RETURN v_id;
  END IF;

  SELECT id, created_at INTO v_id, v_at
  FROM public.retail_import_batches
  WHERE company_id = v_company_id AND file_hash = v_hash
  FOR UPDATE;

  IF NOT COALESCE(p_force, false) THEN
    RAISE EXCEPTION 'duplicate_import'
      USING ERRCODE = 'P0001', DETAIL = to_char(v_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"');
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.users u
    WHERE u.id = auth.uid() AND u.company_id = v_company_id
      AND u.role IN ('owner', 'admin') AND u.status = 'active'
  ) THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  UPDATE public.retail_import_batches
  SET forced_count = forced_count + 1, last_forced_at = now(),
      rows = GREATEST(COALESCE(p_rows, 0), 0), user_id = auth.uid()
  WHERE id = v_id;
  RETURN v_id;
END;
$function$;

-- Undo a registration whose import stored nothing (every row failed), so the
-- corrected file can be imported without a forced re-import. Only a fresh,
-- never-forced batch of the same user is removed.
CREATE OR REPLACE FUNCTION public.release_import_batch(p_hash text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
BEGIN
  IF NOT public.has_permission('mahsulotlar') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  DELETE FROM public.retail_import_batches
  WHERE company_id = public.get_company_id()
    AND file_hash = lower(btrim(COALESCE(p_hash, '')))
    AND user_id = auth.uid()
    AND forced_count = 0
    AND created_at > now() - interval '1 day';
END;
$function$;

REVOKE ALL ON FUNCTION public.retail_parse_min_stock(text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.register_import_batch(text, integer, text, boolean) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.release_import_batch(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.retail_parse_min_stock(text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.register_import_batch(text, integer, text, boolean) TO authenticated;
GRANT EXECUTE ON FUNCTION public.release_import_batch(text) TO authenticated;

NOTIFY pgrst, 'reload schema';
