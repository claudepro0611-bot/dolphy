-- Add-on module "Olish narxi bilan": the product form asks for the purchase
-- price first and kirim fills it in. On for KAAF only; other firms unchanged.

INSERT INTO public.feature_definitions (key, name, description, price_usd, is_core, business_types)
VALUES ('buy_price', 'Olish narxi bilan', 'Mahsulot yaratishda olish narxi kiritiladi, sotish narxi ixtiyoriy', 0, false, '{retail}')
ON CONFLICT (key) DO NOTHING;

INSERT INTO public.company_features (company_id, feature_key, is_active, activated_at)
SELECT id, 'buy_price', true, now() FROM public.companies WHERE id = '25be4123-8f5e-45bd-bd9e-ceaf2c6db87c'
ON CONFLICT (company_id, feature_key) DO UPDATE SET is_active = true;

ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS purchase_price numeric(14,2) NOT NULL DEFAULT 0 CHECK (purchase_price >= 0);

-- KAAF's products start from their latest known purchase price.
UPDATE public.products p SET purchase_price = x.purchase_price
  FROM (SELECT DISTINCT ON (product_id) product_id, purchase_price
          FROM public.product_sizes WHERE purchase_price > 0
         ORDER BY product_id, updated_at DESC) x
 WHERE x.product_id = p.id AND p.purchase_price = 0 AND p.company_id = '25be4123-8f5e-45bd-bd9e-ceaf2c6db87c';

-- create_product / update_product are patched in place so their bodies stay as
-- they are live. A later CREATE OR REPLACE of either must keep these lines.
DO $patch$
DECLARE
  v_def text;
  v_old text;
BEGIN
  v_def := replace(pg_get_functiondef('public.create_product(jsonb)'::regprocedure), E'\r', '');
  v_old := E'RETURNING id INTO v_id;\n';
  IF position(v_old IN v_def) = 0 THEN RAISE EXCEPTION 'create_product: anchor not found'; END IF;
  EXECUTE replace(v_def, v_old, v_old || $a$
  IF NULLIF(p_data->>'purchase_price', '') IS NOT NULL THEN
    UPDATE public.products SET purchase_price = (p_data->>'purchase_price')::numeric WHERE id = v_id;
  END IF;
$a$);

  v_def := replace(pg_get_functiondef('public.update_product(uuid, jsonb)'::regprocedure), E'\r', '');
  v_old := E'RAISE EXCEPTION ''Product not found'';\n  END IF;\n';
  IF position(v_old IN v_def) = 0 THEN RAISE EXCEPTION 'update_product: anchor not found'; END IF;
  EXECUTE replace(v_def, v_old, v_old || $a$
  IF NULLIF(p_data->>'purchase_price', '') IS NOT NULL THEN
    UPDATE public.products SET purchase_price = (p_data->>'purchase_price')::numeric
     WHERE id = p_id AND company_id = v_company_id;
  END IF;
$a$);
END
$patch$;
