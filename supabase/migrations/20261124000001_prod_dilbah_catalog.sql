-- 24.11.2026: production catalog brought to the Dilbah (app.dilbah.uz) model.
--  * Supplier groups (prod_supplier_groups) + supplier group / alias / INN /
--    contact / purchase price list / VAT payer.
--  * Price list versions: every price change is a version with an
--    effective_from ("Hozir" or "Ko'rsatilgan vaqtdan"); future versions stay
--    'pending' and pg_cron applies them when due. prod_price_list_items stays
--    the current snapshot, so sales / orders keep reading it unchanged.

-- ---------------------------------------------------------------------------
-- Helpers

CREATE OR REPLACE FUNCTION public.prod_slug(p_text text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path TO 'public', 'pg_temp'
AS $$
  SELECT NULLIF(left(btrim(regexp_replace(lower(COALESCE(p_text, '')), '[^[:alnum:]]+', '-', 'g'), '-'), 200), '')
$$;

-- ---------------------------------------------------------------------------
-- Supplier groups

CREATE TABLE IF NOT EXISTS public.prod_supplier_groups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 100),
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS prod_supplier_groups_name_uq
  ON public.prod_supplier_groups (company_id, lower(btrim(name)));
ALTER TABLE public.prod_supplier_groups ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Company isolation (select)" ON public.prod_supplier_groups;
CREATE POLICY "Company isolation (select)" ON public.prod_supplier_groups
  FOR SELECT USING (company_id = (SELECT public.get_company_id()));
REVOKE INSERT, UPDATE, DELETE ON public.prod_supplier_groups FROM anon, authenticated;
GRANT SELECT ON public.prod_supplier_groups TO authenticated;

ALTER TABLE public.prod_suppliers
  ADD COLUMN IF NOT EXISTS group_id uuid REFERENCES public.prod_supplier_groups(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS price_list_id uuid REFERENCES public.prod_price_lists(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS alias text,
  ADD COLUMN IF NOT EXISTS inn text,
  ADD COLUMN IF NOT EXISTS contact text,
  ADD COLUMN IF NOT EXISTS vat_payer boolean NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS prod_suppliers_group_idx ON public.prod_suppliers (group_id);
CREATE INDEX IF NOT EXISTS prod_suppliers_price_list_idx ON public.prod_suppliers (price_list_id);
UPDATE public.prod_suppliers SET alias = public.prod_slug(name) WHERE alias IS NULL;

CREATE OR REPLACE FUNCTION public.prod_save_supplier_group(p_id uuid, p_name text, p_is_active boolean)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  v_company_id uuid;
  v_name text;
  v_id uuid;
BEGIN
  PERFORM public.assert_business_type('production');
  IF NOT public.has_permission('prod_suppliers') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  v_name := NULLIF(btrim(p_name), '');
  IF v_name IS NULL OR length(v_name) > 100 THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;
  BEGIN
    IF p_id IS NULL THEN
      INSERT INTO public.prod_supplier_groups (company_id, name, is_active)
      VALUES (v_company_id, v_name, COALESCE(p_is_active, true))
      RETURNING id INTO v_id;
    ELSE
      UPDATE public.prod_supplier_groups
      SET name = v_name, is_active = COALESCE(p_is_active, is_active)
      WHERE id = p_id AND company_id = v_company_id
      RETURNING id INTO v_id;
      IF v_id IS NULL THEN
        RAISE EXCEPTION 'not_found';
      END IF;
    END IF;
  EXCEPTION
    WHEN unique_violation THEN
      RAISE EXCEPTION 'duplicate' USING DETAIL = 'name';
  END;
  RETURN v_id;
END;
$$;
REVOKE ALL ON FUNCTION public.prod_save_supplier_group(uuid, text, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.prod_save_supplier_group(uuid, text, boolean) TO authenticated;

-- ---------------------------------------------------------------------------
-- Price list versions

CREATE TABLE IF NOT EXISTS public.prod_price_list_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  price_list_id uuid NOT NULL REFERENCES public.prod_price_lists(id) ON DELETE CASCADE,
  effective_from timestamptz NOT NULL,
  status text NOT NULL CHECK (status IN ('pending', 'current', 'archived', 'cancelled')),
  -- [{item_id, price}]: the full list as of this version.
  items jsonb NOT NULL DEFAULT '[]'::jsonb,
  added_count integer NOT NULL DEFAULT 0,
  changed_count integer NOT NULL DEFAULT 0,
  removed_count integer NOT NULL DEFAULT 0,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  applied_at timestamptz,
  cancelled_by uuid,
  cancelled_at timestamptz
);
CREATE INDEX IF NOT EXISTS prod_price_list_versions_list_idx
  ON public.prod_price_list_versions (price_list_id, effective_from DESC);
CREATE INDEX IF NOT EXISTS prod_price_list_versions_due_idx
  ON public.prod_price_list_versions (effective_from) WHERE status = 'pending';
CREATE UNIQUE INDEX IF NOT EXISTS prod_price_list_versions_one_current
  ON public.prod_price_list_versions (price_list_id) WHERE status = 'current';
ALTER TABLE public.prod_price_list_versions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Company isolation (select)" ON public.prod_price_list_versions;
CREATE POLICY "Company isolation (select)" ON public.prod_price_list_versions
  FOR SELECT USING (company_id = (SELECT public.get_company_id()));
REVOKE INSERT, UPDATE, DELETE ON public.prod_price_list_versions FROM anon, authenticated;
GRANT SELECT ON public.prod_price_list_versions TO authenticated;

-- Backfill: the current prices of every existing list become its 'current' version.
INSERT INTO public.prod_price_list_versions (company_id, price_list_id, effective_from, status, items, added_count, applied_at)
SELECT l.company_id, l.id, l.updated_at, 'current',
       COALESCE((SELECT jsonb_agg(jsonb_build_object('item_id', i.item_id, 'price', i.price))
                 FROM public.prod_price_list_items i WHERE i.price_list_id = l.id), '[]'::jsonb),
       (SELECT count(*) FROM public.prod_price_list_items i WHERE i.price_list_id = l.id),
       l.updated_at
FROM public.prod_price_lists l
WHERE NOT EXISTS (SELECT 1 FROM public.prod_price_list_versions v WHERE v.price_list_id = l.id);

-- Applies every due pending version (oldest first). Items no longer in the
-- company catalog are skipped. Runs from pg_cron; not callable by clients.
CREATE OR REPLACE FUNCTION public.prod_apply_due_price_versions()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  v record;
  v_n integer := 0;
  v_added integer;
  v_changed integer;
  v_removed integer;
BEGIN
  FOR v IN
    SELECT * FROM public.prod_price_list_versions
    WHERE status = 'pending' AND effective_from <= now()
    ORDER BY effective_from, created_at
    FOR UPDATE SKIP LOCKED
  LOOP
    PERFORM pg_advisory_xact_lock(hashtextextended('prod_price_list_save:' || v.company_id::text, 0));

    WITH u AS (
      SELECT DISTINCT ON ((e->>'item_id')::uuid) (e->>'item_id')::uuid AS item_id, (e->>'price')::numeric AS price
      FROM jsonb_array_elements(v.items) e
      JOIN public.prod_items pi ON pi.id = (e->>'item_id')::uuid AND pi.company_id = v.company_id
    )
    SELECT count(*) FILTER (WHERE c.item_id IS NULL),
           count(*) FILTER (WHERE c.item_id IS NOT NULL AND c.price <> u.price)
    INTO v_added, v_changed
    FROM u
    LEFT JOIN public.prod_price_list_items c ON c.price_list_id = v.price_list_id AND c.item_id = u.item_id;

    SELECT count(*) INTO v_removed
    FROM public.prod_price_list_items c
    WHERE c.price_list_id = v.price_list_id
      AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(v.items) e WHERE (e->>'item_id')::uuid = c.item_id);

    DELETE FROM public.prod_price_list_items WHERE price_list_id = v.price_list_id;
    INSERT INTO public.prod_price_list_items (company_id, price_list_id, item_id, price)
    SELECT DISTINCT ON ((e->>'item_id')::uuid) v.company_id, v.price_list_id, (e->>'item_id')::uuid, (e->>'price')::numeric
    FROM jsonb_array_elements(v.items) e
    JOIN public.prod_items pi ON pi.id = (e->>'item_id')::uuid AND pi.company_id = v.company_id;

    UPDATE public.prod_price_list_versions SET status = 'archived'
    WHERE price_list_id = v.price_list_id AND status = 'current';
    UPDATE public.prod_price_list_versions
    SET status = 'current', applied_at = now(),
        added_count = v_added, changed_count = v_changed, removed_count = v_removed
    WHERE id = v.id;
    UPDATE public.prod_price_lists SET updated_at = now() WHERE id = v.price_list_id;
    v_n := v_n + 1;
  END LOOP;
  RETURN v_n;
END;
$$;
REVOKE ALL ON FUNCTION public.prod_apply_due_price_versions() FROM PUBLIC, anon, authenticated;

-- Cancel a pending version (prod_sales).
CREATE OR REPLACE FUNCTION public.prod_cancel_price_version(p_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  v_company_id uuid;
BEGIN
  PERFORM public.assert_business_type('production');
  IF NOT public.has_permission('prod_sales') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  UPDATE public.prod_price_list_versions
  SET status = 'cancelled', cancelled_by = auth.uid(), cancelled_at = now()
  WHERE id = p_id AND company_id = v_company_id AND status = 'pending';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not_found';
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION public.prod_cancel_price_version(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.prod_cancel_price_version(uuid) TO authenticated;

DO $$
BEGIN
  PERFORM cron.unschedule(jobid) FROM cron.job WHERE jobname = 'prod-apply-price-versions';
  PERFORM cron.schedule('prod-apply-price-versions', '* * * * *', 'SELECT public.prod_apply_due_price_versions()');
END;
$$;

-- ---------------------------------------------------------------------------
-- prod_save_supplier: + group / price list / alias / INN / contact / VAT payer

CREATE OR REPLACE FUNCTION public.prod_save_supplier(p_id uuid, p_data jsonb)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_id uuid;
  v_name text;
  v_old_name text;
  v_old_price numeric;
  v_old_ob numeric;
  v_old_obd date;
  v_created_day date;
  v_phone text;
  v_address text;
  v_note text;
  v_active boolean;
  v_has_milk_price boolean;
  v_milk_price numeric;
  v_has_terms boolean;
  v_terms numeric;
  v_ob numeric;
  v_has_obd boolean;
  v_obd date;
  v_new_ob numeric;
  v_new_obd date;
  v_ob_changed boolean;
  v_today date;
  v_role text;
  v_has_group boolean;
  v_group_id uuid;
  v_has_pl boolean;
  v_pl_id uuid;
  v_has_alias boolean;
  v_alias text;
  v_has_inn boolean;
  v_inn text;
  v_has_contact boolean;
  v_contact text;
  v_has_vat boolean;
  v_vat boolean;
BEGIN
  PERFORM public.assert_business_type('production');
  IF NOT public.has_permission('prod_suppliers') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  IF p_data IS NULL OR jsonb_typeof(p_data) <> 'object' THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  v_name := public.prod_jtext(p_data, 'name', 200);
  v_phone := public.prod_jtext(p_data, 'phone', 30);
  v_address := public.prod_jtext(p_data, 'address', 300);
  v_note := public.prod_jtext(p_data, 'note', 500);
  v_active := public.prod_jbool(p_data, 'is_active');
  v_has_milk_price := p_data ? 'milk_price_per_kg';
  v_milk_price := public.prod_jnum(p_data, 'milk_price_per_kg', 2);
  v_has_terms := p_data ? 'payment_terms_days';
  v_terms := public.prod_jnum(p_data, 'payment_terms_days', 3);
  v_ob := public.prod_jnum(p_data, 'opening_balance', 2);
  v_has_obd := p_data ? 'opening_balance_date';
  v_obd := public.prod_jdate(p_data, 'opening_balance_date');
  v_role := public.prod_ctl_role();
  -- 24.11 (Dilbah model): group, alias, INN, contact, purchase price list, VAT payer.
  -- Key presence = change; a missing key keeps the saved value.
  v_has_group := p_data ? 'group_id';
  v_group_id := public.prod_juuid(p_data, 'group_id');
  v_has_pl := p_data ? 'price_list_id';
  v_pl_id := public.prod_juuid(p_data, 'price_list_id');
  v_has_alias := p_data ? 'alias';
  v_alias := public.prod_jtext(p_data, 'alias', 200);
  v_has_inn := p_data ? 'inn';
  v_inn := public.prod_jtext(p_data, 'inn', 20);
  v_has_contact := p_data ? 'contact';
  v_contact := public.prod_jtext(p_data, 'contact', 200);
  v_has_vat := p_data ? 'vat_payer';
  v_vat := public.prod_jbool(p_data, 'vat_payer');
  IF v_inn IS NOT NULL AND v_inn !~ '^[0-9]{9,14}$' THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'inn';
  END IF;
  IF v_group_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.prod_supplier_groups WHERE id = v_group_id AND company_id = v_company_id
  ) THEN
    RAISE EXCEPTION 'not_found' USING DETAIL = 'group';
  END IF;
  IF v_pl_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.prod_price_lists WHERE id = v_pl_id AND company_id = v_company_id
  ) THEN
    RAISE EXCEPTION 'not_found' USING DETAIL = 'price_list';
  END IF;
  -- Alias: generated from the name when empty (as in Dilbah).
  IF v_has_alias AND v_alias IS NULL THEN
    v_alias := public.prod_slug(v_name);
  END IF;
  v_today := public.prod_biz_date(now());

  IF v_name IS NULL OR (v_milk_price IS NOT NULL AND v_milk_price < 0)
     OR (v_terms IS NOT NULL AND (v_terms <> trunc(v_terms) OR v_terms NOT BETWEEN 0 AND 365))
     OR (v_ob IS NOT NULL AND abs(v_ob) > 1000000000000) THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('prod_supplier_save:' || v_company_id::text, 0));

  IF p_id IS NOT NULL THEN
    SELECT name, milk_price_per_kg, opening_balance, opening_balance_date, public.prod_biz_date(created_at)
    INTO v_old_name, v_old_price, v_old_ob, v_old_obd, v_created_day
    FROM public.prod_suppliers
    WHERE id = p_id AND company_id = v_company_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'not_found';
    END IF;
    v_new_ob := COALESCE(v_ob, v_old_ob);
    v_new_obd := CASE
      WHEN v_new_ob = 0 THEN NULL
      WHEN v_has_obd THEN COALESCE(v_obd, v_created_day)
      ELSE COALESCE(v_old_obd, v_created_day)
    END;
    v_ob_changed := v_new_ob IS DISTINCT FROM v_old_ob OR v_new_obd IS DISTINCT FROM v_old_obd;
  ELSE
    v_new_ob := COALESCE(v_ob, 0);
    v_new_obd := CASE WHEN v_new_ob = 0 THEN NULL ELSE COALESCE(v_obd, v_today) END;
    v_ob_changed := v_new_ob <> 0;
  END IF;

  -- 23.11 (#8): milk price and opening balance are owner / admin only, whatever the approvals switch.
  IF COALESCE(v_role, '') NOT IN ('owner', 'admin') AND (
       (p_id IS NULL AND v_milk_price IS NOT NULL)
    OR (p_id IS NOT NULL AND v_has_milk_price AND v_milk_price IS DISTINCT FROM v_old_price)
  ) THEN
    RAISE EXCEPTION 'forbidden' USING DETAIL = 'supplier_price_change';
  END IF;

  IF v_ob_changed THEN
    IF COALESCE(v_role, '') NOT IN ('owner', 'admin') THEN
      RAISE EXCEPTION 'forbidden' USING DETAIL = 'supplier_opening_change';
    END IF;
    IF v_new_obd IS NOT NULL AND v_new_obd > v_today THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'future_date';
    END IF;
    -- period lock only (an opening is backdated by nature: no backdate rule)
    IF p_id IS NOT NULL AND v_old_ob <> 0 THEN
      PERFORM public.prod_assert_date(v_company_id, v_old_obd, 'cancel');
    END IF;
    IF v_new_ob <> 0 THEN
      PERFORM public.prod_assert_date(v_company_id, v_new_obd, 'cancel');
    END IF;
  END IF;

  IF p_id IS NOT NULL THEN
    PERFORM 1 FROM public.prod_suppliers
    WHERE id = p_id AND company_id = v_company_id
    FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'not_found';
    END IF;
  END IF;

  IF (p_id IS NULL OR lower(btrim(v_old_name)) <> lower(v_name)) AND EXISTS (
    SELECT 1 FROM public.prod_suppliers
    WHERE company_id = v_company_id AND lower(btrim(name)) = lower(v_name)
      AND (p_id IS NULL OR id <> p_id)
  ) THEN
    RAISE EXCEPTION 'duplicate' USING DETAIL = 'name';
  END IF;

  BEGIN
    IF p_id IS NULL THEN
      INSERT INTO public.prod_suppliers (company_id, name, phone, address, note, is_active, milk_price_per_kg,
                                         payment_terms_days, opening_balance, opening_balance_date,
                                         group_id, price_list_id, alias, inn, contact, vat_payer)
      VALUES (v_company_id, v_name, v_phone, v_address, v_note, COALESCE(v_active, true), v_milk_price,
              v_terms::integer, v_new_ob, v_new_obd,
              v_group_id, v_pl_id, COALESCE(v_alias, public.prod_slug(v_name)), v_inn, v_contact, COALESCE(v_vat, false))
      RETURNING id INTO v_id;
    ELSE
      UPDATE public.prod_suppliers
      SET name = v_name,
          phone = v_phone,
          address = v_address,
          note = v_note,
          is_active = COALESCE(v_active, is_active),
          milk_price_per_kg = CASE WHEN v_has_milk_price THEN v_milk_price ELSE milk_price_per_kg END,
          payment_terms_days = CASE WHEN v_has_terms THEN v_terms::integer ELSE payment_terms_days END,
          opening_balance = v_new_ob,
          opening_balance_date = v_new_obd,
          group_id = CASE WHEN v_has_group THEN v_group_id ELSE group_id END,
          price_list_id = CASE WHEN v_has_pl THEN v_pl_id ELSE price_list_id END,
          alias = CASE WHEN v_has_alias THEN v_alias ELSE alias END,
          inn = CASE WHEN v_has_inn THEN v_inn ELSE inn END,
          contact = CASE WHEN v_has_contact THEN v_contact ELSE contact END,
          vat_payer = CASE WHEN v_has_vat THEN COALESCE(v_vat, false) ELSE vat_payer END,
          updated_at = now()
      WHERE id = p_id AND company_id = v_company_id
      RETURNING id INTO v_id;
    END IF;
  EXCEPTION
    WHEN unique_violation THEN
      RAISE EXCEPTION 'duplicate' USING DETAIL = 'name';
  END;

  RETURN v_id;
END;
$function$;

-- ---------------------------------------------------------------------------
-- prod_save_price_list: + versions / effective_from

CREATE OR REPLACE FUNCTION public.prod_save_price_list(p_id uuid, p_data jsonb)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_id uuid;
  v_name text;
  v_old_name text;
  v_old_default boolean;
  v_old_active boolean;
  v_default boolean;
  v_active boolean;
  v_note text;
  v_has_items boolean;
  v_line jsonb;
  v_item_ids uuid[] := '{}';
  v_prices numeric[] := '{}';
  v_item_id uuid;
  v_price numeric;
  i integer;
  v_eff timestamptz;
  v_future boolean := false;
  v_added integer;
  v_changed integer;
  v_removed integer;
BEGIN
  PERFORM public.assert_business_type('production');
  IF NOT public.has_permission('prod_sales') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  IF p_data IS NULL OR jsonb_typeof(p_data) <> 'object' THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  v_name := public.prod_jtext(p_data, 'name', 200);
  v_default := public.prod_jbool(p_data, 'is_default');
  v_active := public.prod_jbool(p_data, 'is_active');
  v_note := public.prod_jtext(p_data, 'note', 500);
  v_has_items := p_data ? 'items' AND jsonb_typeof(p_data->'items') <> 'null';
  -- 24.11 (Dilbah model): effective_from = when the new prices take effect.
  -- Missing / past = now; future = a pending version applied by
  -- prod_apply_due_price_versions (pg_cron, every minute).
  v_eff := public.prod_jts(p_data, 'effective_from');
  IF v_eff IS NOT NULL AND v_eff > now() + interval '1 minute' THEN
    IF p_id IS NULL OR NOT v_has_items OR v_eff > now() + interval '366 days' THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'effective_from';
    END IF;
    v_future := true;
  END IF;

  IF v_name IS NULL THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  IF v_has_items THEN
    IF jsonb_typeof(p_data->'items') <> 'array' OR jsonb_array_length(p_data->'items') > 5000 THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;
    FOR v_line IN SELECT * FROM jsonb_array_elements(p_data->'items')
    LOOP
      v_item_id := public.prod_juuid(v_line, 'item_id');
      v_price := public.prod_jnum(v_line, 'price', 2);
      IF v_item_id IS NULL OR v_price IS NULL OR v_price < 0 OR v_item_id = ANY (v_item_ids) THEN
        RAISE EXCEPTION 'invalid_input';
      END IF;
      v_item_ids := v_item_ids || v_item_id;
      v_prices := v_prices || v_price;
    END LOOP;
    IF (SELECT count(*) FROM public.prod_items
        WHERE company_id = v_company_id AND id = ANY (v_item_ids)) <> cardinality(v_item_ids) THEN
      RAISE EXCEPTION 'not_found';
    END IF;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('prod_price_list_save:' || v_company_id::text, 0));

  IF p_id IS NOT NULL THEN
    SELECT name, is_default, is_active INTO v_old_name, v_old_default, v_old_active
    FROM public.prod_price_lists
    WHERE id = p_id AND company_id = v_company_id
    FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'not_found';
    END IF;
  END IF;

  v_default := COALESCE(v_default, v_old_default, false);
  v_active := COALESCE(v_active, v_old_active, true);
  IF v_default AND NOT v_active THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  IF (p_id IS NULL OR lower(btrim(v_old_name)) <> lower(v_name)) AND EXISTS (
    SELECT 1 FROM public.prod_price_lists
    WHERE company_id = v_company_id AND lower(btrim(name)) = lower(v_name)
      AND (p_id IS NULL OR id <> p_id)
  ) THEN
    RAISE EXCEPTION 'duplicate' USING DETAIL = 'name';
  END IF;

  IF v_default THEN
    UPDATE public.prod_price_lists
    SET is_default = false, updated_at = now()
    WHERE company_id = v_company_id AND is_default AND (p_id IS NULL OR id <> p_id);
  END IF;

  BEGIN
    IF p_id IS NULL THEN
      INSERT INTO public.prod_price_lists (company_id, name, is_default, is_active, note)
      VALUES (v_company_id, v_name, v_default, v_active, v_note)
      RETURNING id INTO v_id;
    ELSE
      UPDATE public.prod_price_lists
      SET name = v_name,
          is_default = v_default,
          is_active = v_active,
          note = CASE WHEN p_data ? 'note' THEN v_note ELSE note END,
          updated_at = now()
      WHERE id = p_id AND company_id = v_company_id
      RETURNING id INTO v_id;
    END IF;
  EXCEPTION
    WHEN unique_violation THEN
      RAISE EXCEPTION 'duplicate' USING DETAIL = 'name';
  END;

  IF v_has_items AND v_future THEN
    IF EXISTS (SELECT 1 FROM public.prod_price_list_versions
               WHERE price_list_id = v_id AND status = 'pending' AND effective_from = v_eff) THEN
      RAISE EXCEPTION 'duplicate' USING DETAIL = 'effective_from';
    END IF;
    INSERT INTO public.prod_price_list_versions (company_id, price_list_id, effective_from, status, items, created_by)
    SELECT v_company_id, v_id, v_eff, 'pending',
           COALESCE(jsonb_agg(jsonb_build_object('item_id', u.item_id, 'price', u.price)), '[]'::jsonb), auth.uid()
    FROM unnest(v_item_ids, v_prices) AS u(item_id, price);
  ELSIF v_has_items THEN
    SELECT count(*) FILTER (WHERE c.item_id IS NULL),
           count(*) FILTER (WHERE c.item_id IS NOT NULL AND c.price <> u.price)
    INTO v_added, v_changed
    FROM unnest(v_item_ids, v_prices) AS u(item_id, price)
    LEFT JOIN public.prod_price_list_items c ON c.price_list_id = v_id AND c.item_id = u.item_id;
    SELECT count(*) INTO v_removed
    FROM public.prod_price_list_items c
    WHERE c.price_list_id = v_id AND NOT (c.item_id = ANY (v_item_ids));

    DELETE FROM public.prod_price_list_items
    WHERE price_list_id = v_id AND company_id = v_company_id;
    FOR i IN 1 .. cardinality(v_item_ids)
    LOOP
      INSERT INTO public.prod_price_list_items (company_id, price_list_id, item_id, price)
      VALUES (v_company_id, v_id, v_item_ids[i], v_prices[i]);
    END LOOP;

    IF p_id IS NULL OR v_added + v_changed + v_removed > 0 THEN
      UPDATE public.prod_price_list_versions SET status = 'archived'
      WHERE price_list_id = v_id AND status = 'current';
      INSERT INTO public.prod_price_list_versions (company_id, price_list_id, effective_from, status, items,
                                                   added_count, changed_count, removed_count, created_by, applied_at)
      SELECT v_company_id, v_id, now(), 'current',
             COALESCE(jsonb_agg(jsonb_build_object('item_id', u.item_id, 'price', u.price)), '[]'::jsonb),
             v_added, v_changed, v_removed, auth.uid(), now()
      FROM unnest(v_item_ids, v_prices) AS u(item_id, price);
    END IF;
  END IF;

  RETURN v_id;
END;
$function$;
