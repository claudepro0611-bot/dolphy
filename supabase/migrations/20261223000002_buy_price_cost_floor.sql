-- "Olish narxi bilan" firms (KAAF): the sale price is typed on the line, never
-- below the purchase price of that size. Other firms are unchanged.
--
-- 1. The sale line's cost comes from the size's purchase price
--    (product_size_prices), else the product's purchase price, else what the
--    sale function wrote. A line priced below that cost (or at 0) is refused
--    for everyone, owner and admin included: 'price_below_cost'.
-- 2. create_manual_sale's staff price floor ('price_below_shelf', the stored
--    sale price) is skipped for these firms, so the seller is not bound by a
--    stored sale price they do not have.

CREATE OR REPLACE FUNCTION public.buy_price_item_cost() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_size text;
  v_cost numeric;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.company_features f
                  WHERE f.company_id = NEW.company_id AND f.feature_key = 'buy_price' AND f.is_active) THEN
    RETURN NEW;
  END IF;

  IF NEW.product_size_id IS NOT NULL THEN
    SELECT size INTO v_size FROM public.product_sizes WHERE id = NEW.product_size_id;
    SELECT purchase_price INTO v_cost FROM public.product_size_prices
     WHERE product_id = NEW.product_id AND size = v_size;
  END IF;
  IF v_cost IS NULL OR v_cost <= 0 THEN
    SELECT purchase_price INTO v_cost FROM public.products WHERE id = NEW.product_id;
  END IF;
  IF v_cost IS NULL OR v_cost <= 0 THEN
    v_cost := COALESCE(NEW.purchase_price, 0);
  ELSE
    NEW.purchase_price := v_cost;
  END IF;

  IF NEW.price IS NULL OR NEW.price <= 0 OR NEW.price < v_cost THEN
    RAISE EXCEPTION 'price_below_cost' USING DETAIL = COALESCE(NEW.product_size_id::text, '');
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.buy_price_item_cost() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS transaction_items_buy_price_cost ON public.transaction_items;
CREATE TRIGGER transaction_items_buy_price_cost BEFORE INSERT ON public.transaction_items
  FOR EACH ROW EXECUTE FUNCTION public.buy_price_item_cost();

-- Patched in place from the live definition; a later CREATE OR REPLACE of
-- create_manual_sale must keep this condition.
DO $patch$
DECLARE
  v_def text;
  v_old text := E'  IF NOT v_is_admin THEN\n    FOR v_i IN 1 .. v_n LOOP';
  v_new text := E'  IF NOT v_is_admin AND NOT EXISTS (SELECT 1 FROM public.company_features f\n    WHERE f.company_id = v_company_id AND f.feature_key = ''buy_price'' AND f.is_active) THEN\n    FOR v_i IN 1 .. v_n LOOP';
BEGIN
  v_def := replace(pg_get_functiondef('public.create_manual_sale(jsonb)'::regprocedure), E'\r', '');
  IF (length(v_def) - length(replace(v_def, v_old, ''))) / length(v_old) <> 1 THEN
    RAISE EXCEPTION 'create_manual_sale: price floor anchor not found exactly once';
  END IF;
  EXECUTE replace(v_def, v_old, v_new);
END
$patch$;
