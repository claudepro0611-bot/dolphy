-- Country of origin of a product (clothing shops): ISO 3166-1 alpha-2 code.
-- Written like the brand, through a small SECURITY DEFINER RPC.

ALTER TABLE public.products ADD COLUMN IF NOT EXISTS country text;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'products_country_check') THEN
    ALTER TABLE public.products ADD CONSTRAINT products_country_check CHECK (country IS NULL OR country ~ '^[A-Z]{2}$');
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.set_product_country(p_id uuid, p_country text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid;
  v_country text := NULLIF(upper(btrim(COALESCE(p_country, ''))), '');
BEGIN
  IF NOT public.has_permission('mahsulotlar') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  PERFORM public.catalog_require_admin();
  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;
  IF v_country IS NOT NULL AND v_country !~ '^[A-Z]{2}$' THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'country';
  END IF;

  UPDATE public.products SET country = v_country
  WHERE id = p_id AND company_id = v_company_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Product not found';
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION public.set_product_country(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_product_country(uuid, text) TO authenticated;
