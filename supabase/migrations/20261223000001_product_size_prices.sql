-- Per-size purchase price for the "Olish narxi bilan" module (buy_price).
-- The product form lists the product's sizes and a purchase price for each;
-- a blank size keeps the product-level price. Additive only.
--
-- product_size_prices remembers the price typed for a (product, size), even
-- before the size has stock. set_product_size_prices() also writes it into the
-- existing product_sizes rows of that size, because the sale functions take a
-- line's cost (transaction_items.purchase_price) from product_sizes.

CREATE TABLE IF NOT EXISTS public.product_size_prices (
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  product_id uuid NOT NULL REFERENCES public.products(id) ON DELETE CASCADE,
  size text NOT NULL,
  purchase_price numeric(14,2) NOT NULL CHECK (purchase_price > 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (product_id, size)
);
CREATE INDEX IF NOT EXISTS product_size_prices_company_idx ON public.product_size_prices (company_id);

ALTER TABLE public.product_size_prices ENABLE ROW LEVEL SECURITY;
-- Read-only for the app: every write goes through set_product_size_prices().
CREATE POLICY "Company read" ON public.product_size_prices
  FOR SELECT USING (company_id = public.get_company_id());

CREATE OR REPLACE FUNCTION public.set_product_size_prices(p_product_id uuid, p_prices jsonb)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_row jsonb;
  v_size text;
  v_txt text;
  v_price numeric;
BEGIN
  IF NOT public.has_permission('mahsulotlar') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  PERFORM public.catalog_require_admin();

  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.products WHERE id = p_product_id AND company_id = v_company_id) THEN
    RAISE EXCEPTION 'Product not found';
  END IF;
  IF p_prices IS NULL OR jsonb_typeof(p_prices) <> 'array' OR jsonb_array_length(p_prices) > 200 THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'prices';
  END IF;

  FOR v_row IN SELECT x FROM jsonb_array_elements(p_prices) x LOOP
    v_size := NULLIF(btrim(v_row->>'size'), '');
    IF v_size IS NULL OR length(v_size) > 50 THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'size';
    END IF;

    v_txt := NULLIF(btrim(COALESCE(v_row->>'purchase_price', '')), '');
    IF v_txt IS NOT NULL AND v_txt !~ '^[0-9]{1,11}(\.[0-9]{1,6})?$' THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'purchase_price';
    END IF;
    v_price := round(COALESCE(v_txt::numeric, 0), 2);

    IF v_price <= 0 THEN
      -- Blank / zero: the size goes back to the product-level price.
      DELETE FROM public.product_size_prices WHERE product_id = p_product_id AND size = v_size;
      CONTINUE;
    END IF;

    INSERT INTO public.product_size_prices (company_id, product_id, size, purchase_price, updated_at)
    VALUES (v_company_id, p_product_id, v_size, v_price, now())
    ON CONFLICT (product_id, size) DO UPDATE SET purchase_price = excluded.purchase_price, updated_at = now();

    UPDATE public.product_sizes
       SET purchase_price = v_price, updated_at = now()
     WHERE company_id = v_company_id AND product_id = p_product_id AND size = v_size
       AND purchase_price IS DISTINCT FROM v_price;
  END LOOP;
END;
$function$;

REVOKE ALL ON FUNCTION public.set_product_size_prices(uuid, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_product_size_prices(uuid, jsonb) TO authenticated;
