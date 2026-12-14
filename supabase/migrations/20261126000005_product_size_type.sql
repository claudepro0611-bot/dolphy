-- Size set chosen on the product itself (clothing shops): ustki kiyim
-- (clothing, XS..3XL), shim (pants, waist 28..40), oyoq kiyim (shoe, 36..45).
-- Kirim builds its size grid from the product's size_type, falling back to
-- the product group's size_type when the product has none.

ALTER TABLE public.products ADD COLUMN IF NOT EXISTS size_type text;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'products_size_type_check') THEN
    ALTER TABLE public.products ADD CONSTRAINT products_size_type_check
      CHECK (size_type IS NULL OR size_type IN ('clothing', 'pants', 'shoe', 'universal', 'volume'));
  END IF;
END $$;

-- Product groups may use the pants set too.
ALTER TABLE public.product_groups DROP CONSTRAINT IF EXISTS product_groups_size_type_check;
ALTER TABLE public.product_groups ADD CONSTRAINT product_groups_size_type_check
  CHECK (size_type IN ('clothing', 'pants', 'shoe', 'universal', 'volume'));

CREATE OR REPLACE FUNCTION public.set_product_size_type(p_id uuid, p_size_type text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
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
  IF v_type IS NOT NULL AND v_type NOT IN ('clothing', 'pants', 'shoe', 'universal', 'volume') THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'size_type';
  END IF;
  UPDATE public.products SET size_type = v_type WHERE id = p_id AND company_id = v_company_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Product not found';
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION public.set_product_size_type(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_product_size_type(uuid, text) TO authenticated;
