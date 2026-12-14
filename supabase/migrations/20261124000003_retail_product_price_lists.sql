-- 24.11.2026: retail price lists at product level + supplier purchase lists
-- (Dilbah model: a price list holds a price per product; a supplier has a
-- price list and receipts take the purchase price from it).
--  * price_list_product_prices: one price per (list, product). A food shop has
--    no variants before its first receipt, so per-variant overrides
--    (price_list_items) cannot hold these.
--  * suppliers.price_list_id: the supplier's purchase list (kirim prefill).
-- price_list_price() (POS / sell_cart) is unchanged: product-level prices are
-- used for purchase prefill and shown in the list editor only.

CREATE TABLE IF NOT EXISTS public.price_list_product_prices (
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  price_list_id uuid NOT NULL REFERENCES public.price_lists(id) ON DELETE CASCADE,
  product_id uuid NOT NULL REFERENCES public.products(id) ON DELETE CASCADE,
  price numeric(14,2) NOT NULL CHECK (price >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (price_list_id, product_id)
);
CREATE INDEX IF NOT EXISTS price_list_product_prices_product_idx ON public.price_list_product_prices (product_id);
ALTER TABLE public.price_list_product_prices ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Company isolation (select)" ON public.price_list_product_prices;
CREATE POLICY "Company isolation (select)" ON public.price_list_product_prices
  FOR SELECT USING (company_id = (SELECT public.get_company_id()));
REVOKE INSERT, UPDATE, DELETE ON public.price_list_product_prices FROM anon, authenticated;
GRANT SELECT ON public.price_list_product_prices TO authenticated;

ALTER TABLE public.suppliers
  ADD COLUMN IF NOT EXISTS price_list_id uuid REFERENCES public.price_lists(id) ON DELETE SET NULL;

-- Upsert product prices of a list; price null = remove. p_items: [{product_id, price}].
CREATE OR REPLACE FUNCTION public.set_price_list_product_prices(p_price_list_id uuid, p_items jsonb)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  v_company_id uuid;
  v_line jsonb;
  v_product uuid;
  v_price numeric;
  v_n integer := 0;
BEGIN
  IF NOT public.has_permission('mahsulotlar') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.price_lists WHERE id = p_price_list_id AND company_id = v_company_id) THEN
    RAISE EXCEPTION 'Price list not found';
  END IF;
  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) > 10000 THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;
  FOR v_line IN SELECT * FROM jsonb_array_elements(p_items)
  LOOP
    v_product := NULLIF(v_line->>'product_id', '')::uuid;
    IF v_product IS NULL OR NOT EXISTS (SELECT 1 FROM public.products WHERE id = v_product AND company_id = v_company_id) THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'product';
    END IF;
    IF v_line->'price' IS NULL OR jsonb_typeof(v_line->'price') = 'null' OR v_line->>'price' = '' THEN
      DELETE FROM public.price_list_product_prices WHERE price_list_id = p_price_list_id AND product_id = v_product;
    ELSE
      v_price := round((v_line->>'price')::numeric, 2);
      IF v_price < 0 OR v_price > 1000000000000 THEN
        RAISE EXCEPTION 'invalid_input' USING DETAIL = 'price';
      END IF;
      INSERT INTO public.price_list_product_prices (company_id, price_list_id, product_id, price)
      VALUES (v_company_id, p_price_list_id, v_product, v_price)
      ON CONFLICT (price_list_id, product_id) DO UPDATE SET price = EXCLUDED.price, updated_at = now();
    END IF;
    v_n := v_n + 1;
  END LOOP;
  RETURN v_n;
END;
$$;
REVOKE ALL ON FUNCTION public.set_price_list_product_prices(uuid, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_price_list_product_prices(uuid, jsonb) TO authenticated;

-- create_supplier / update_supplier: + price_list_id

CREATE OR REPLACE FUNCTION public.create_supplier(p_data jsonb)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_id uuid;
BEGIN
  -- Kirim users can add a supplier on the fly from the kirim form.
  IF NOT (public.has_permission('yetkazuvchilar') OR public.has_permission('kirim')) THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;

  IF p_data IS NULL OR NULLIF(trim(p_data->>'name'), '') IS NULL THEN
    RAISE EXCEPTION 'Supplier name is required';
  END IF;

  IF NULLIF(p_data->>'price_list_id', '') IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.price_lists WHERE id = (p_data->>'price_list_id')::uuid AND company_id = v_company_id
  ) THEN
    RAISE EXCEPTION 'Price list not found';
  END IF;

  INSERT INTO public.suppliers (company_id, name, phone, company_name, inn, address, note, opening_balance, price_list_id)
  VALUES (
    v_company_id,
    trim(p_data->>'name'),
    NULLIF(trim(p_data->>'phone'), ''),
    NULLIF(trim(p_data->>'company_name'), ''),
    NULLIF(trim(p_data->>'inn'), ''),
    NULLIF(trim(p_data->>'address'), ''),
    NULLIF(trim(p_data->>'note'), ''),
    COALESCE(NULLIF(p_data->>'opening_balance', '')::numeric, 0),
    NULLIF(p_data->>'price_list_id', '')::uuid
  )
  RETURNING id INTO v_id;

  RETURN v_id;
END;
$function$;

CREATE OR REPLACE FUNCTION public.update_supplier(p_id uuid, p_data jsonb)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_name text;
BEGIN
  IF NOT public.has_permission('yetkazuvchilar') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;

  v_name := NULLIF(trim(p_data->>'name'), '');
  IF v_name IS NULL THEN
    RAISE EXCEPTION 'Supplier name is required';
  END IF;

  IF NULLIF(p_data->>'price_list_id', '') IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.price_lists WHERE id = (p_data->>'price_list_id')::uuid AND company_id = v_company_id
  ) THEN
    RAISE EXCEPTION 'Price list not found';
  END IF;

  UPDATE public.suppliers SET
    name = v_name,
    phone = NULLIF(trim(p_data->>'phone'), ''),
    company_name = NULLIF(trim(p_data->>'company_name'), ''),
    inn = NULLIF(trim(p_data->>'inn'), ''),
    address = NULLIF(trim(p_data->>'address'), ''),
    note = NULLIF(trim(p_data->>'note'), ''),
    opening_balance = COALESCE(NULLIF(p_data->>'opening_balance', '')::numeric, 0),
    is_active = COALESCE((p_data->>'is_active')::boolean, is_active),
    price_list_id = CASE WHEN p_data ? 'price_list_id' THEN NULLIF(p_data->>'price_list_id', '')::uuid ELSE price_list_id END
  WHERE id = p_id AND company_id = v_company_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Supplier not found';
  END IF;

  -- Keep the denormalized name on kirim entries in step.
  UPDATE public.stock_in_entries SET supplier = v_name
  WHERE supplier_id = p_id AND company_id = v_company_id;
END;
$function$;
