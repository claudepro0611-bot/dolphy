-- Add-on module "Sotuvda yetkazuvchi": a sale line may name the supplier the
-- goods are owed to and the price owed per unit. Stock leaves our warehouse as
-- usual; the supplier's debt grows by quantity x that price and follows returns
-- and deletion of the sale. On for KAAF only.

INSERT INTO public.feature_definitions (key, name, description, price_usd, is_core, business_types)
VALUES ('sale_supplier', 'Sotuvda yetkazuvchi', 'Sotuvda yetkazuvchi tanlanadi va unga qarz yoziladi', 0, false, '{retail}')
ON CONFLICT (key) DO NOTHING;

INSERT INTO public.company_features (company_id, feature_key, is_active, activated_at)
SELECT id, 'sale_supplier', true, now() FROM public.companies WHERE id = '25be4123-8f5e-45bd-bd9e-ceaf2c6db87c'
ON CONFLICT (company_id, feature_key) DO UPDATE SET is_active = true;

ALTER TABLE public.transaction_items
  ADD COLUMN IF NOT EXISTS supplier_id uuid REFERENCES public.suppliers(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS supplier_price numeric(14,2);

-- The debt lives with the other supplier corrections, so balances, the
-- supplier card and the reconciliation act count it without any change.
ALTER TABLE public.supplier_adjustments
  ADD COLUMN IF NOT EXISTS transaction_item_id uuid REFERENCES public.transaction_items(id) ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS supplier_adjustments_item_idx ON public.supplier_adjustments (transaction_item_id) WHERE transaction_item_id IS NOT NULL;

-- Suppliers for the sale screens: names only, for people who may sell.
CREATE FUNCTION public.sale_suppliers() RETURNS TABLE (id uuid, name text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT s.id, s.name FROM public.suppliers s
   WHERE s.company_id = public.get_company_id() AND s.is_active AND public.has_permission('pos')
     AND EXISTS (SELECT 1 FROM public.company_features f WHERE f.company_id = s.company_id AND f.feature_key = 'sale_supplier' AND f.is_active)
   ORDER BY s.name;
$$;
REVOKE ALL ON FUNCTION public.sale_suppliers() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sale_suppliers() TO authenticated;

-- The sale functions leave their cart in dolphy.sale_items; each new line
-- picks its supplier up from there.
CREATE FUNCTION public.sale_item_supplier() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_items jsonb := NULLIF(current_setting('dolphy.sale_items', true), '')::jsonb;
  v_item jsonb;
BEGIN
  IF v_items IS NULL OR COALESCE(NEW.is_gift, false) THEN RETURN NEW; END IF;
  SELECT x INTO v_item FROM jsonb_array_elements(v_items) x
   WHERE x->>'product_size_id' = NEW.product_size_id::text AND NULLIF(x->>'supplier_id', '') IS NOT NULL
     AND NOT COALESCE((x->>'is_gift')::boolean, false) LIMIT 1;
  IF NOT FOUND THEN RETURN NEW; END IF;
  NEW.supplier_id := (v_item->>'supplier_id')::uuid;
  NEW.supplier_price := round(NULLIF(v_item->>'supplier_price', '')::numeric, 2);
  IF NOT EXISTS (SELECT 1 FROM public.suppliers WHERE id = NEW.supplier_id AND company_id = NEW.company_id) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'supplier';
  END IF;
  IF NEW.supplier_price IS NULL OR NEW.supplier_price <= 0 THEN RAISE EXCEPTION 'supplier_price_required'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER transaction_items_supplier BEFORE INSERT ON public.transaction_items
  FOR EACH ROW EXECUTE FUNCTION public.sale_item_supplier();

-- One debt row per line: (sold - returned) x supplier price.
CREATE FUNCTION public.sale_item_supplier_debt() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_amount numeric := round((NEW.quantity - COALESCE(NEW.returned_quantity, 0)) * COALESCE(NEW.supplier_price, 0), 2);
  v_t public.transactions%ROWTYPE;
  v_size text;
BEGIN
  DELETE FROM public.supplier_adjustments WHERE transaction_item_id = NEW.id;
  IF NEW.supplier_id IS NULL OR v_amount <= 0 THEN RETURN NULL; END IF;
  SELECT * INTO v_t FROM public.transactions WHERE id = NEW.transaction_id;
  IF v_t.status = 'cancelled' THEN RETURN NULL; END IF;
  SELECT NULLIF(size, '-') INTO v_size FROM public.product_sizes WHERE id = NEW.product_size_id;
  INSERT INTO public.supplier_adjustments (company_id, supplier_id, amount, date, note, created_by, created_by_name, transaction_item_id)
  VALUES (NEW.company_id, NEW.supplier_id, v_amount, (v_t.created_at AT TIME ZONE 'Asia/Tashkent')::date,
    'Sotuv' || COALESCE(' #' || v_t.number::text, '') || ': ' || COALESCE(NEW.product_name, '') || COALESCE(' (' || v_size || ')', '')
      || ', ' || trim_scale(NEW.quantity - COALESCE(NEW.returned_quantity, 0))::text || ' x ' || trim_scale(NEW.supplier_price)::text,
    auth.uid(), (SELECT full_name FROM public.users WHERE id = auth.uid()), NEW.id);
  RETURN NULL;
END;
$$;
CREATE TRIGGER transaction_items_supplier_debt AFTER INSERT OR UPDATE OF quantity, returned_quantity, supplier_id, supplier_price
  ON public.transaction_items FOR EACH ROW EXECUTE FUNCTION public.sale_item_supplier_debt();

CREATE FUNCTION public.sale_cancel_supplier_debt() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  DELETE FROM public.supplier_adjustments a USING public.transaction_items i
   WHERE i.transaction_id = NEW.id AND a.transaction_item_id = i.id;
  RETURN NULL;
END;
$$;
CREATE TRIGGER transactions_cancel_supplier_debt AFTER UPDATE OF status ON public.transactions
  FOR EACH ROW WHEN (NEW.status = 'cancelled') EXECUTE FUNCTION public.sale_cancel_supplier_debt();

-- Patched in place; a later CREATE OR REPLACE of these must keep the lines.
DO $patch$
DECLARE
  v_def text;
  v_old text := '  -- Sale approval module: keep a request instead of a sale.';
BEGIN
  v_def := replace(pg_get_functiondef('public.sell_cart(jsonb, uuid, jsonb)'::regprocedure), E'\r', '');
  IF position(v_old IN v_def) = 0 THEN RAISE EXCEPTION 'sell_cart: anchor not found'; END IF;
  EXECUTE replace(v_def, v_old, $a$  PERFORM set_config('dolphy.sale_items', CASE WHEN EXISTS (SELECT 1 FROM public.company_features
    WHERE company_id = v_company_id AND feature_key = 'sale_supplier' AND is_active) THEN p_items::text ELSE '' END, true);
$a$ || v_old);

  v_def := replace(pg_get_functiondef('public.create_manual_sale(jsonb)'::regprocedure), E'\r', '');
  IF position(v_old IN v_def) = 0 THEN RAISE EXCEPTION 'create_manual_sale: anchor not found'; END IF;
  EXECUTE replace(v_def, v_old, $a$  PERFORM set_config('dolphy.sale_items', CASE WHEN EXISTS (SELECT 1 FROM public.company_features
    WHERE company_id = public.get_company_id() AND feature_key = 'sale_supplier' AND is_active) THEN (p_data->'items')::text ELSE '' END, true);
$a$ || v_old);

  -- The edit form does not carry suppliers: editing would drop the debt.
  v_def := replace(pg_get_functiondef('public.update_sale(uuid, jsonb)'::regprocedure), E'\r', '');
  v_old := 'PERFORM public.retail_sale_unwind(v_company_id, p_id, false);';
  IF position(v_old IN v_def) = 0 THEN RAISE EXCEPTION 'update_sale: anchor not found'; END IF;
  EXECUTE replace(v_def, v_old, $a$IF EXISTS (SELECT 1 FROM public.transaction_items WHERE transaction_id = p_id AND company_id = v_company_id AND supplier_id IS NOT NULL) THEN
    RAISE EXCEPTION 'supplier_sale_edit';
  END IF;
  $a$ || v_old);
END
$patch$;
