-- Kafel do'koni (tile shop) retail profile (03.12.2026).
--
-- Independent of the 20261201* batch: it only widens CHECKs, adds two
-- nullable columns and one setter, and re-creates the two small validators
-- from their LIVE definitions with the new value added.
--
-- 1. products.unit: + 'm2' (kvadrat metr). Tiles are stocked and priced per m²
--    with fractional quantities (numeric(14,3), migration 20261117000001).
-- 2. size_type: + 'tile' (format grid 30x60, 60x60 ...) on products and
--    product_groups; set_product_size_type accepts it.
-- 3. products.box_m2 / box_pcs: packing of one korobka (m² and pieces in a box).
--    Optional; used by POS / kirim to show "N korobka + M dona" and to step
--    the quantity by whole boxes. Stock itself stays in products.unit.
-- 4. set_product_pack(p_id, p_box_m2, p_box_pcs): admin setter (same guards
--    as set_product_country). NULL clears a value.

BEGIN;

-- ─── 1. unit 'm2' ───────────────────────────────────────────────────────────
ALTER TABLE public.products DROP CONSTRAINT IF EXISTS products_unit_check;
ALTER TABLE public.products ADD CONSTRAINT products_unit_check
  CHECK (unit IN ('dona', 'kg', 'g', 'l', 'ml', 'm', 'm2', 'qadoq'));

COMMENT ON COLUMN public.products.unit IS
  'Retail unit of measure (lib/units.ts RetailUnit): dona | kg | g | l | ml | m | m2 | qadoq. kg / l / m / m2 are sold in fractional quantities.';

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
  -- Spellings of square metre typed in imports / old clients.
  IF v IN ('m²', 'м²', 'm^2', 'kv.m', 'kvm', 'kv m', 'кв.м', 'м2') THEN
    v := 'm2';
  END IF;
  IF v NOT IN ('dona', 'kg', 'g', 'l', 'ml', 'm', 'm2', 'qadoq') THEN
    RAISE EXCEPTION 'invalid_unit: %', p_unit USING ERRCODE = '22023';
  END IF;
  RETURN v;
END;
$function$;

-- ─── 2. size_type 'tile' ────────────────────────────────────────────────────
ALTER TABLE public.products DROP CONSTRAINT IF EXISTS products_size_type_check;
ALTER TABLE public.products ADD CONSTRAINT products_size_type_check
  CHECK (size_type IS NULL OR size_type IN ('clothing', 'pants', 'shoe', 'universal', 'volume', 'tile'));

ALTER TABLE public.product_groups DROP CONSTRAINT IF EXISTS product_groups_size_type_check;
ALTER TABLE public.product_groups ADD CONSTRAINT product_groups_size_type_check
  CHECK (size_type IN ('clothing', 'pants', 'shoe', 'universal', 'volume', 'tile'));

CREATE OR REPLACE FUNCTION public.set_product_size_type(p_id uuid, p_size_type text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_type text := NULLIF(btrim(COALESCE(p_size_type, '')), '');
BEGIN
  IF NOT public.has_permission('mahsulotlar') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  PERFORM public.catalog_require_admin();
  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;
  IF v_type IS NOT NULL AND v_type NOT IN ('clothing', 'pants', 'shoe', 'universal', 'volume', 'tile') THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'size_type';
  END IF;
  UPDATE public.products SET size_type = v_type WHERE id = p_id AND company_id = v_company_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Product not found';
  END IF;
END;
$function$;

-- ─── 3. korobka packing ─────────────────────────────────────────────────────
ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS box_m2 numeric(10,4),
  ADD COLUMN IF NOT EXISTS box_pcs integer;

ALTER TABLE public.products DROP CONSTRAINT IF EXISTS products_box_m2_check;
ALTER TABLE public.products ADD CONSTRAINT products_box_m2_check
  CHECK (box_m2 IS NULL OR (box_m2 > 0 AND box_m2 <= 1000));
ALTER TABLE public.products DROP CONSTRAINT IF EXISTS products_box_pcs_check;
ALTER TABLE public.products ADD CONSTRAINT products_box_pcs_check
  CHECK (box_pcs IS NULL OR (box_pcs > 0 AND box_pcs <= 10000));

COMMENT ON COLUMN public.products.box_m2 IS 'Kafel: m² in one korobka (box). NULL = not packed in boxes.';
COMMENT ON COLUMN public.products.box_pcs IS 'Kafel: pieces (dona) in one korobka. NULL = unknown.';

-- ─── 4. set_product_pack ────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.set_product_pack(p_id uuid, p_box_m2 numeric, p_box_pcs integer)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
BEGIN
  IF NOT public.has_permission('mahsulotlar') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  PERFORM public.catalog_require_admin();
  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;
  IF p_box_m2 IS NOT NULL AND (p_box_m2 <= 0 OR p_box_m2 > 1000 OR round(p_box_m2, 4) <> p_box_m2) THEN
    RAISE EXCEPTION 'invalid_input' USING ERRCODE = '22023', DETAIL = 'box_m2';
  END IF;
  IF p_box_pcs IS NOT NULL AND (p_box_pcs <= 0 OR p_box_pcs > 10000) THEN
    RAISE EXCEPTION 'invalid_input' USING ERRCODE = '22023', DETAIL = 'box_pcs';
  END IF;

  UPDATE public.products SET box_m2 = p_box_m2, box_pcs = p_box_pcs
  WHERE id = p_id AND company_id = v_company_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Product not found';
  END IF;
END;
$function$;

REVOKE ALL ON FUNCTION public.set_product_pack(uuid, numeric, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_product_pack(uuid, numeric, integer) TO authenticated, service_role;

COMMIT;

-- Verification:
-- SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conname IN ('products_unit_check','products_size_type_check','product_groups_size_type_check');
-- SELECT public.product_unit_normalize('m²');  -- m2
