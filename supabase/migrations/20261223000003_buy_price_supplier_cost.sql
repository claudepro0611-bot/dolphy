-- "Olish narxi bilan" firms (KAAF): prices are typed by hand on the sale line.
-- The sale price and the supplier's purchase price (supplier_price) come from
-- the line itself, so:
--   * the line's cost = the supplier price typed on the line; goods without a
--     supplier (our own stock) fall back to the product's purchase price;
--   * the sale price may not be below that cost ('price_below_cost');
--   * profit = price - cost (reports read transaction_items.purchase_price).
-- Replaces the cost lookup of migration 20261223000002 (per-size prices are no
-- longer used). The trigger now fires after transaction_items_supplier, which
-- fills supplier_price on the new row (BEFORE triggers run in name order).

CREATE OR REPLACE FUNCTION public.buy_price_item_cost() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_cost numeric;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.company_features f
                  WHERE f.company_id = NEW.company_id AND f.feature_key = 'buy_price' AND f.is_active) THEN
    RETURN NEW;
  END IF;

  IF COALESCE(NEW.supplier_price, 0) > 0 THEN
    v_cost := NEW.supplier_price;
  ELSE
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
DROP TRIGGER IF EXISTS transaction_items_z_buy_price_cost ON public.transaction_items;
CREATE TRIGGER transaction_items_z_buy_price_cost BEFORE INSERT ON public.transaction_items
  FOR EACH ROW EXECUTE FUNCTION public.buy_price_item_cost();

-- Existing KAAF lines with a supplier price: cost = that price (profit reports).
UPDATE public.transaction_items i SET purchase_price = i.supplier_price
 WHERE i.company_id = '25be4123-8f5e-45bd-bd9e-ceaf2c6db87c'
   AND COALESCE(i.supplier_price, 0) > 0 AND i.purchase_price IS DISTINCT FROM i.supplier_price;
