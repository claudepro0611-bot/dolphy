-- 24.11.2026: retail catch-up with the Dilbah model.
--  * Supplier groups (supplier_groups, suppliers.group_id) + VAT payer flag.
--  * Price list product-price versions: a change takes effect now or from a
--    set time; pending versions are applied by pg_cron every minute. Every
--    change (immediate or scheduled) is kept as history.

-- ---------------------------------------------------------------------------
-- Supplier groups

CREATE TABLE IF NOT EXISTS public.supplier_groups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 100),
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS supplier_groups_name_uq ON public.supplier_groups (company_id, lower(btrim(name)));
ALTER TABLE public.supplier_groups ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Company isolation (select)" ON public.supplier_groups;
CREATE POLICY "Company isolation (select)" ON public.supplier_groups
  FOR SELECT USING (company_id = (SELECT public.get_company_id()));
REVOKE INSERT, UPDATE, DELETE ON public.supplier_groups FROM anon, authenticated;
GRANT SELECT ON public.supplier_groups TO authenticated;

ALTER TABLE public.suppliers
  ADD COLUMN IF NOT EXISTS group_id uuid REFERENCES public.supplier_groups(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS vat_payer boolean NOT NULL DEFAULT false;

CREATE OR REPLACE FUNCTION public.save_supplier_group(p_id uuid, p_name text, p_is_active boolean)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  v_company_id uuid;
  v_name text := NULLIF(btrim(p_name), '');
  v_id uuid;
BEGIN
  IF NOT public.has_permission('yetkazuvchilar') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;
  IF v_name IS NULL OR length(v_name) > 100 THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;
  BEGIN
    IF p_id IS NULL THEN
      INSERT INTO public.supplier_groups (company_id, name, is_active)
      VALUES (v_company_id, v_name, COALESCE(p_is_active, true))
      RETURNING id INTO v_id;
    ELSE
      UPDATE public.supplier_groups SET name = v_name, is_active = COALESCE(p_is_active, is_active)
      WHERE id = p_id AND company_id = v_company_id
      RETURNING id INTO v_id;
      IF v_id IS NULL THEN
        RAISE EXCEPTION 'not_found';
      END IF;
    END IF;
  EXCEPTION
    WHEN unique_violation THEN
      RAISE EXCEPTION 'duplicate key: supplier group name';
  END;
  RETURN v_id;
END;
$$;
REVOKE ALL ON FUNCTION public.save_supplier_group(uuid, text, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.save_supplier_group(uuid, text, boolean) TO authenticated;

-- ---------------------------------------------------------------------------
-- Product-price versions of retail price lists

CREATE TABLE IF NOT EXISTS public.price_list_product_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  price_list_id uuid NOT NULL REFERENCES public.price_lists(id) ON DELETE CASCADE,
  effective_from timestamptz NOT NULL,
  status text NOT NULL CHECK (status IN ('pending', 'applied', 'cancelled')),
  -- [{product_id, price | null}] (null = remove the product's price)
  items jsonb NOT NULL DEFAULT '[]'::jsonb,
  changed_count integer NOT NULL DEFAULT 0,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  applied_at timestamptz,
  cancelled_at timestamptz
);
CREATE INDEX IF NOT EXISTS price_list_product_versions_list_idx ON public.price_list_product_versions (price_list_id, effective_from DESC);
CREATE INDEX IF NOT EXISTS price_list_product_versions_due_idx ON public.price_list_product_versions (effective_from) WHERE status = 'pending';
ALTER TABLE public.price_list_product_versions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Company isolation (select)" ON public.price_list_product_versions;
CREATE POLICY "Company isolation (select)" ON public.price_list_product_versions
  FOR SELECT USING (company_id = (SELECT public.get_company_id()));
REVOKE INSERT, UPDATE, DELETE ON public.price_list_product_versions FROM anon, authenticated;
GRANT SELECT ON public.price_list_product_versions TO authenticated;

-- Writes product prices (no permission check: callers check).
CREATE OR REPLACE FUNCTION public.apply_price_list_product_items(p_company_id uuid, p_price_list_id uuid, p_items jsonb)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  v_line jsonb;
  v_product uuid;
  v_n integer := 0;
BEGIN
  FOR v_line IN SELECT * FROM jsonb_array_elements(p_items)
  LOOP
    v_product := NULLIF(v_line->>'product_id', '')::uuid;
    CONTINUE WHEN v_product IS NULL
      OR NOT EXISTS (SELECT 1 FROM public.products WHERE id = v_product AND company_id = p_company_id);
    IF v_line->'price' IS NULL OR jsonb_typeof(v_line->'price') = 'null' OR v_line->>'price' = '' THEN
      DELETE FROM public.price_list_product_prices WHERE price_list_id = p_price_list_id AND product_id = v_product;
    ELSE
      INSERT INTO public.price_list_product_prices (company_id, price_list_id, product_id, price)
      VALUES (p_company_id, p_price_list_id, v_product, round((v_line->>'price')::numeric, 2))
      ON CONFLICT (price_list_id, product_id) DO UPDATE SET price = EXCLUDED.price, updated_at = now();
    END IF;
    v_n := v_n + 1;
  END LOOP;
  RETURN v_n;
END;
$$;
REVOKE ALL ON FUNCTION public.apply_price_list_product_items(uuid, uuid, jsonb) FROM PUBLIC, anon, authenticated;

-- Change product prices now (p_effective_from null / not in the future) or
-- schedule them. Validates like set_price_list_product_prices.
CREATE OR REPLACE FUNCTION public.schedule_price_list_product_prices(p_price_list_id uuid, p_items jsonb, p_effective_from timestamptz)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  v_company_id uuid;
  v_line jsonb;
  v_price numeric;
  v_future boolean;
  v_id uuid;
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
  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 OR jsonb_array_length(p_items) > 10000 THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;
  FOR v_line IN SELECT * FROM jsonb_array_elements(p_items)
  LOOP
    IF NULLIF(v_line->>'product_id', '') IS NULL OR NOT EXISTS (
      SELECT 1 FROM public.products WHERE id = (v_line->>'product_id')::uuid AND company_id = v_company_id) THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'product';
    END IF;
    IF v_line->'price' IS NOT NULL AND jsonb_typeof(v_line->'price') <> 'null' AND v_line->>'price' <> '' THEN
      v_price := (v_line->>'price')::numeric;
      IF v_price < 0 OR v_price > 1000000000000 THEN
        RAISE EXCEPTION 'invalid_input' USING DETAIL = 'price';
      END IF;
    END IF;
  END LOOP;
  v_future := p_effective_from IS NOT NULL AND p_effective_from > now() + interval '1 minute';
  IF v_future AND p_effective_from > now() + interval '366 days' THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'effective_from';
  END IF;

  INSERT INTO public.price_list_product_versions (company_id, price_list_id, effective_from, status, items, changed_count, created_by, applied_at)
  VALUES (v_company_id, p_price_list_id, CASE WHEN v_future THEN p_effective_from ELSE now() END,
          CASE WHEN v_future THEN 'pending' ELSE 'applied' END, p_items, jsonb_array_length(p_items), auth.uid(),
          CASE WHEN v_future THEN NULL ELSE now() END)
  RETURNING id INTO v_id;
  IF NOT v_future THEN
    PERFORM public.apply_price_list_product_items(v_company_id, p_price_list_id, p_items);
  END IF;
  RETURN v_id;
END;
$$;
REVOKE ALL ON FUNCTION public.schedule_price_list_product_prices(uuid, jsonb, timestamptz) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.schedule_price_list_product_prices(uuid, jsonb, timestamptz) TO authenticated;

CREATE OR REPLACE FUNCTION public.cancel_price_list_product_version(p_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
BEGIN
  IF NOT public.has_permission('mahsulotlar') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  UPDATE public.price_list_product_versions SET status = 'cancelled', cancelled_at = now()
  WHERE id = p_id AND company_id = public.get_company_id() AND status = 'pending';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not_found';
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION public.cancel_price_list_product_version(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cancel_price_list_product_version(uuid) TO authenticated;

CREATE OR REPLACE FUNCTION public.apply_due_price_list_product_versions()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  v record;
  v_n integer := 0;
BEGIN
  FOR v IN
    SELECT * FROM public.price_list_product_versions
    WHERE status = 'pending' AND effective_from <= now()
    ORDER BY effective_from, created_at
    FOR UPDATE SKIP LOCKED
  LOOP
    IF EXISTS (SELECT 1 FROM public.price_lists WHERE id = v.price_list_id) THEN
      PERFORM public.apply_price_list_product_items(v.company_id, v.price_list_id, v.items);
    END IF;
    UPDATE public.price_list_product_versions SET status = 'applied', applied_at = now() WHERE id = v.id;
    v_n := v_n + 1;
  END LOOP;
  RETURN v_n;
END;
$$;
REVOKE ALL ON FUNCTION public.apply_due_price_list_product_versions() FROM PUBLIC, anon, authenticated;

DO $$
BEGIN
  PERFORM cron.unschedule(jobid) FROM cron.job WHERE jobname = 'retail-apply-price-versions';
  PERFORM cron.schedule('retail-apply-price-versions', '* * * * *', 'SELECT public.apply_due_price_list_product_versions()');
END;
$$;

-- ---------------------------------------------------------------------------
-- create_supplier / update_supplier: + group_id, vat_payer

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

  IF NULLIF(p_data->>'group_id', '') IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.supplier_groups WHERE id = (p_data->>'group_id')::uuid AND company_id = v_company_id
  ) THEN
    RAISE EXCEPTION 'Supplier group not found';
  END IF;

  INSERT INTO public.suppliers (company_id, name, phone, company_name, inn, address, note, opening_balance, price_list_id, group_id, vat_payer)
  VALUES (
    v_company_id,
    trim(p_data->>'name'),
    NULLIF(trim(p_data->>'phone'), ''),
    NULLIF(trim(p_data->>'company_name'), ''),
    NULLIF(trim(p_data->>'inn'), ''),
    NULLIF(trim(p_data->>'address'), ''),
    NULLIF(trim(p_data->>'note'), ''),
    COALESCE(NULLIF(p_data->>'opening_balance', '')::numeric, 0),
    NULLIF(p_data->>'price_list_id', '')::uuid,
    NULLIF(p_data->>'group_id', '')::uuid,
    COALESCE((p_data->>'vat_payer')::boolean, false)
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

  IF NULLIF(p_data->>'group_id', '') IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.supplier_groups WHERE id = (p_data->>'group_id')::uuid AND company_id = v_company_id
  ) THEN
    RAISE EXCEPTION 'Supplier group not found';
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
    price_list_id = CASE WHEN p_data ? 'price_list_id' THEN NULLIF(p_data->>'price_list_id', '')::uuid ELSE price_list_id END,
    group_id = CASE WHEN p_data ? 'group_id' THEN NULLIF(p_data->>'group_id', '')::uuid ELSE group_id END,
    vat_payer = CASE WHEN p_data ? 'vat_payer' THEN COALESCE((p_data->>'vat_payer')::boolean, false) ELSE vat_payer END
  WHERE id = p_id AND company_id = v_company_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Supplier not found';
  END IF;

  -- Keep the denormalized name on kirim entries in step.
  UPDATE public.stock_in_entries SET supplier = v_name
  WHERE supplier_id = p_id AND company_id = v_company_id;
END;
$function$;
