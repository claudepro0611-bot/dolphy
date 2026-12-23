-- Add-on module "Sotuvda xizmat" (sale_service): a sale (check) may carry service
-- lines (Dostavka, O'rnatib berish) next to the goods. On for KAAF only.
--
-- A service is NOT a warehouse item. The seller types its amount; the executor
-- is the HR employee attached to that service kind in advance. When the sale
-- is saved (inside create_manual_sale, one transaction):
--   * the check total grows by the services and the customer pays them in CASH
--     (payment_breakdown.cash += amount): the kassa gets +amount;
--   * an expense of the same amount, in cash, is written at once for the
--     executor: the kassa gets -amount. Net effect on the kassa: 0, both rows
--     show in the cash ledger and the reports;
--   * stock is not touched, goods debt (nasiya) is not touched.
-- Deleting the sale removes the services and their expense together
-- (ON DELETE CASCADE + trigger). A sale with services cannot be edited or
-- returned: delete it and enter it again.

INSERT INTO public.feature_definitions (key, name, description, price_usd, is_core, business_types)
VALUES ('sale_service', 'Sotuvda xizmat', 'Chekda dostavka / o''rnatib berish xizmati, ijrochiga avtomatik chiqim', 0, false, '{retail}')
ON CONFLICT (key) DO NOTHING;

INSERT INTO public.company_features (company_id, feature_key, is_active, activated_at)
SELECT id, 'sale_service', true, now() FROM public.companies WHERE id = '25be4123-8f5e-45bd-bd9e-ceaf2c6db87c'
ON CONFLICT (company_id, feature_key) DO UPDATE SET is_active = true;

-- Which employee performs each kind of service.
CREATE TABLE IF NOT EXISTS public.sale_service_types (
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('delivery', 'install')),
  executor_id uuid REFERENCES public.employees(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, kind)
);
ALTER TABLE public.sale_service_types ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Company read" ON public.sale_service_types
  FOR SELECT USING (company_id = public.get_company_id());

-- Service lines of a sale.
CREATE TABLE IF NOT EXISTS public.sale_services (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  transaction_id uuid NOT NULL REFERENCES public.transactions(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('delivery', 'install')),
  amount numeric(14,2) NOT NULL CHECK (amount > 0),
  executor_id uuid REFERENCES public.employees(id) ON DELETE SET NULL,
  executor_name text,
  expense_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (transaction_id, kind)
);
CREATE INDEX IF NOT EXISTS sale_services_tx_idx ON public.sale_services (transaction_id);
ALTER TABLE public.sale_services ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Company read" ON public.sale_services
  FOR SELECT USING (company_id = public.get_company_id());

-- The executor's payout goes away with the service line (sale deleted).
CREATE OR REPLACE FUNCTION public.sale_service_drop_expense() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF OLD.expense_id IS NOT NULL THEN
    DELETE FROM public.expenses WHERE id = OLD.expense_id AND company_id = OLD.company_id;
  END IF;
  RETURN OLD;
END;
$$;
REVOKE ALL ON FUNCTION public.sale_service_drop_expense() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER sale_services_drop_expense BEFORE DELETE ON public.sale_services
  FOR EACH ROW EXECUTE FUNCTION public.sale_service_drop_expense();

-- Settings: who performs each service (owner / admin).
CREATE OR REPLACE FUNCTION public.set_sale_service_executor(p_kind text, p_employee_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_company_id uuid := public.retail_require_admin();
BEGIN
  IF p_kind NOT IN ('delivery', 'install') THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'kind';
  END IF;
  IF p_employee_id IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM public.employees e WHERE e.id = p_employee_id AND e.company_id = v_company_id) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'employee';
  END IF;
  INSERT INTO public.sale_service_types (company_id, kind, executor_id, updated_at)
  VALUES (v_company_id, p_kind, p_employee_id, now())
  ON CONFLICT (company_id, kind) DO UPDATE SET executor_id = excluded.executor_id, updated_at = now();
END;
$$;
REVOKE ALL ON FUNCTION public.set_sale_service_executor(text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_sale_service_executor(text, uuid) TO authenticated;

-- For the sale screen: the services on offer (empty while the module is off).
CREATE OR REPLACE FUNCTION public.sale_service_options()
RETURNS TABLE (kind text, executor_id uuid, executor_name text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT k.kind, t.executor_id,
         NULLIF(btrim(COALESCE(e.first_name, '') || ' ' || COALESCE(e.last_name, '')), '')
    FROM (VALUES ('delivery'), ('install')) AS k(kind)
    LEFT JOIN public.sale_service_types t ON t.company_id = public.get_company_id() AND t.kind = k.kind
    LEFT JOIN public.employees e ON e.id = t.executor_id AND e.company_id = public.get_company_id()
   WHERE public.get_company_id() IS NOT NULL AND public.has_permission('pos')
     AND EXISTS (SELECT 1 FROM public.company_features f
                  WHERE f.company_id = public.get_company_id() AND f.feature_key = 'sale_service' AND f.is_active);
$$;
REVOKE ALL ON FUNCTION public.sale_service_options() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sale_service_options() TO authenticated;

-- Internal: attach the services to a freshly created sale (called from
-- create_manual_sale, same transaction). Not callable from the app.
CREATE OR REPLACE FUNCTION public.sale_services_apply(p_transaction_id uuid, p_services jsonb)
RETURNS numeric LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_t public.transactions%ROWTYPE;
  v_row jsonb;
  v_kind text;
  v_txt text;
  v_amount numeric;
  v_exec uuid;
  v_exec_name text;
  v_cat uuid;
  v_exp uuid;
  v_sum numeric := 0;
  v_cash numeric;
BEGIN
  IF p_services IS NULL OR jsonb_typeof(p_services) <> 'array' OR jsonb_array_length(p_services) = 0 THEN
    RETURN 0;
  END IF;
  IF jsonb_array_length(p_services) > 2 THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'services';
  END IF;

  SELECT * INTO v_t FROM public.transactions WHERE id = p_transaction_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'sale_not_found'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.company_features f
                  WHERE f.company_id = v_t.company_id AND f.feature_key = 'sale_service' AND f.is_active) THEN
    RAISE EXCEPTION 'service_not_enabled';
  END IF;
  IF v_t.payment_breakdown IS NULL THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'payment';
  END IF;

  SELECT id INTO v_cat FROM public.expense_categories WHERE company_id = v_t.company_id AND name = 'Xizmat ijrochisi';
  IF v_cat IS NULL THEN
    INSERT INTO public.expense_categories (company_id, name) VALUES (v_t.company_id, 'Xizmat ijrochisi') RETURNING id INTO v_cat;
  END IF;

  FOR v_row IN SELECT x FROM jsonb_array_elements(p_services) x LOOP
    v_kind := v_row->>'kind';
    IF v_kind NOT IN ('delivery', 'install') THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'service_kind';
    END IF;
    v_txt := NULLIF(btrim(COALESCE(v_row->>'amount', '')), '');
    IF v_txt IS NULL OR v_txt !~ '^[0-9]{1,11}(\.[0-9]{1,6})?$' THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'service_amount';
    END IF;
    v_amount := round(v_txt::numeric, 2);
    IF v_amount <= 0 THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'service_amount';
    END IF;

    SELECT t.executor_id, NULLIF(btrim(COALESCE(e.first_name, '') || ' ' || COALESCE(e.last_name, '')), '')
      INTO v_exec, v_exec_name
      FROM public.sale_service_types t
      JOIN public.employees e ON e.id = t.executor_id AND e.company_id = t.company_id
     WHERE t.company_id = v_t.company_id AND t.kind = v_kind;
    IF v_exec IS NULL THEN
      RAISE EXCEPTION 'service_executor_missing' USING DETAIL = v_kind;
    END IF;

    -- The executor's payout: cash, the same amount, at once.
    INSERT INTO public.expenses (company_id, category_id, amount, payment_method, date, note, created_by, branch_id)
    VALUES (v_t.company_id, v_cat, v_amount, 'cash', v_t.date,
      CASE v_kind WHEN 'delivery' THEN 'Dostavka' ELSE 'O''rnatib berish' END
        || ' — sotuv' || COALESCE(' #' || v_t.number::text, '') || ' — ' || COALESCE(v_exec_name, ''),
      auth.uid(), v_t.branch_id)
    RETURNING id INTO v_exp;

    INSERT INTO public.sale_services (company_id, transaction_id, kind, amount, executor_id, executor_name, expense_id)
    VALUES (v_t.company_id, p_transaction_id, v_kind, v_amount, v_exec, v_exec_name, v_exp);

    v_sum := v_sum + v_amount;
  END LOOP;

  -- The customer pays the services in cash, on top of the goods.
  v_cash := COALESCE(NULLIF(v_t.payment_breakdown->>'cash', ''), '0')::numeric + v_sum;
  UPDATE public.transactions
     SET total_amount = total_amount + v_sum,
         payment_breakdown = jsonb_set(v_t.payment_breakdown, '{cash}', to_jsonb(v_cash))
   WHERE id = p_transaction_id;
  RETURN v_sum;
END;
$$;
REVOKE ALL ON FUNCTION public.sale_services_apply(uuid, jsonb) FROM PUBLIC, anon, authenticated;

-- A sale with services is neither returned nor edited (delete and re-enter).
CREATE OR REPLACE FUNCTION public.sale_service_block_return() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.sale_services s WHERE s.transaction_id = NEW.transaction_id) THEN
    RAISE EXCEPTION 'sale_has_services';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.sale_service_block_return() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER returns_block_sale_services BEFORE INSERT ON public.returns
  FOR EACH ROW EXECUTE FUNCTION public.sale_service_block_return();

-- Patched in place from the live definitions; a later CREATE OR REPLACE of
-- create_manual_sale / update_sale must keep these lines.
DO $patch$
DECLARE
  v_def text;
  v_old text;
BEGIN
  v_def := replace(pg_get_functiondef('public.create_manual_sale(jsonb)'::regprocedure), E'\r', '');
  v_old := E'  RETURN jsonb_build_object(\n    ''transaction_id'', v_transaction_id,';
  IF (length(v_def) - length(replace(v_def, v_old, ''))) / length(v_old) <> 1 THEN
    RAISE EXCEPTION 'create_manual_sale: return anchor not found exactly once';
  END IF;
  EXECUTE replace(v_def, v_old, E'  IF p_data ? ''services'' THEN\n    PERFORM public.sale_services_apply(v_transaction_id, p_data->''services'');\n  END IF;\n' || v_old);

  v_def := replace(pg_get_functiondef('public.update_sale(uuid, jsonb)'::regprocedure), E'\r', '');
  v_old := 'PERFORM public.retail_sale_unwind(v_company_id, p_id, false);';
  IF (length(v_def) - length(replace(v_def, v_old, ''))) / length(v_old) <> 1 THEN
    RAISE EXCEPTION 'update_sale: anchor not found exactly once';
  END IF;
  EXECUTE replace(v_def, v_old, E'IF EXISTS (SELECT 1 FROM public.sale_services WHERE transaction_id = p_id) THEN\n    RAISE EXCEPTION ''sale_has_services'';\n  END IF;\n  ' || v_old);
END
$patch$;
