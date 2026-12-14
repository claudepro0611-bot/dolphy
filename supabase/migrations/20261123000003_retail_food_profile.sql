-- Retail food / grocery profile (lib/retail-profile.ts 'food').
--
-- 1. products.unit: unit of measure of a retail product (lib/units.ts
--    RetailUnit). Existing rows get 'dona' (piece) - exactly how every
--    product behaved before. Quantities are already numeric(14,3)
--    (migration 20261117000001), so kg / l goods need no other change.
-- 2. create_product / update_product accept and persist p_data->>'unit'
--    (products is SELECT-only for authenticated; writes go through these
--    RPCs). Bodies are the live ones with only the unit lines added.
--    Absent / blank key: create -> 'dona', update -> unchanged.
--    Unknown value -> 'invalid_unit' (22023).
--
-- The shop profile itself lives in company_settings.settings.retail (jsonb)
-- and needs no schema change. Nothing here deletes or rewrites data.

ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS unit text NOT NULL DEFAULT 'dona';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.products'::regclass AND conname = 'products_unit_check'
  ) THEN
    ALTER TABLE public.products
      ADD CONSTRAINT products_unit_check
      CHECK (unit IN ('dona', 'kg', 'g', 'l', 'ml', 'm', 'qadoq'));
  END IF;
END $$;

COMMENT ON COLUMN public.products.unit IS
  'Retail unit of measure (lib/units.ts RetailUnit): dona | kg | g | l | ml | m | qadoq. kg / l / m are sold in fractional quantities.';

-- p_data->>'unit' -> validated unit (NULL when absent / blank).
CREATE OR REPLACE FUNCTION public.product_unit_normalize(p_unit text)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v text := lower(NULLIF(trim(p_unit), ''));
BEGIN
  IF v IS NULL THEN
    RETURN NULL;
  END IF;
  IF v NOT IN ('dona', 'kg', 'g', 'l', 'ml', 'm', 'qadoq') THEN
    RAISE EXCEPTION 'invalid_unit: %', p_unit USING ERRCODE = '22023';
  END IF;
  RETURN v;
END;
$function$;

REVOKE ALL ON FUNCTION public.product_unit_normalize(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.product_unit_normalize(text) TO authenticated, service_role;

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
    v_aliases,
    v_unit
  )
  RETURNING id INTO v_id;

  RETURN v_id;
END;
$function$;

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
    aliases = CASE WHEN v_has_aliases THEN v_aliases ELSE aliases END,
    unit = COALESCE(v_unit, unit)
  WHERE id = p_id AND company_id = v_company_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Product not found';
  END IF;
END;
$function$;

REVOKE ALL ON FUNCTION public.create_product(jsonb) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.update_product(uuid, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_product(jsonb) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.update_product(uuid, jsonb) TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';
