-- "Sotuvni tasdiqlash": an add-on module. While a firm has it on, every sale
-- (POS, manual, quick) is only REQUESTED; the owner / admin approves it and
-- only then it becomes a sale. Until then stock, cash, debt and reports are
-- untouched. Firms without the module behave exactly as before.

INSERT INTO public.feature_definitions (key, name, description, price_usd, is_core, business_types)
VALUES ('sale_approval', 'Sotuvni tasdiqlash',
        'Sotuv direktor yoki admin qabul qilgandan keyingina hisobga olinadi', 0, false, '{retail}')
ON CONFLICT (key) DO NOTHING;

CREATE TABLE public.sale_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  branch_id uuid,
  kind text NOT NULL CHECK (kind IN ('pos', 'manual')),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  data jsonb NOT NULL,                 -- the arguments of the sale, replayed on approval
  lines jsonb NOT NULL,                -- what the approver sees: [{i, name, size, color, unit, qty, price, is_gift}]
  total numeric(14,2) NOT NULL,
  discount numeric(14,2) NOT NULL DEFAULT 0,
  payment_method text,
  customer_name text,
  requested_by uuid NOT NULL,
  requested_name text,
  seller_id uuid,
  seller_name text,
  shift_id uuid,
  client_ref text,
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_by uuid,
  decided_name text,
  decided_at timestamptz,
  reason text,
  transaction_id uuid REFERENCES public.transactions(id) ON DELETE SET NULL
);
CREATE INDEX sale_requests_company_idx ON public.sale_requests (company_id, status, created_at DESC);
CREATE UNIQUE INDEX sale_requests_client_ref_idx ON public.sale_requests (company_id, client_ref) WHERE client_ref IS NOT NULL;

ALTER TABLE public.sale_requests ENABLE ROW LEVEL SECURITY;
CREATE POLICY sale_requests_read ON public.sale_requests FOR SELECT TO authenticated
  USING (company_id = public.get_company_id() AND (
    requested_by = auth.uid() OR seller_id = auth.uid()
    OR EXISTS (SELECT 1 FROM public.users u WHERE u.id = auth.uid() AND u.role IN ('owner', 'admin'))));
REVOKE ALL ON public.sale_requests FROM anon, authenticated;
GRANT SELECT ON public.sale_requests TO authenticated;

CREATE FUNCTION public.sale_approval_on(p_company uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM public.company_features
    WHERE company_id = p_company AND feature_key = 'sale_approval' AND is_active);
$$;
REVOKE ALL ON FUNCTION public.sale_approval_on(uuid) FROM PUBLIC, anon, authenticated;

-- Runs the sale for real, reads what it would have written, then rolls it back.
CREATE FUNCTION public.sale_request_create(p_kind text, p_data jsonb) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_company uuid := public.get_company_id();
  v_ref text := left(NULLIF(btrim(COALESCE(p_data->'payment'->>'client_ref', '')), ''), 64);
  v_seller uuid := COALESCE(NULLIF(current_setting('dolphy.seller_id', true), '')::uuid, auth.uid());
  v_tx uuid;
  v_t public.transactions%ROWTYPE;
  v_lines jsonb;
  v_id uuid;
BEGIN
  IF v_ref IS NOT NULL THEN
    SELECT id INTO v_id FROM public.sale_requests WHERE company_id = v_company AND client_ref = v_ref;
    IF FOUND THEN RETURN v_id; END IF;
  END IF;

  BEGIN
    PERFORM set_config('dolphy.approving', 'on', true);
    IF p_kind = 'pos' THEN
      v_tx := public.sell_cart(p_data->'items', NULLIF(p_data->>'customer_id', '')::uuid, p_data->'payment');
    ELSE
      v_tx := (public.create_manual_sale(p_data)->>'transaction_id')::uuid;
    END IF;
    SELECT * INTO v_t FROM public.transactions WHERE id = v_tx;
    SELECT jsonb_agg(jsonb_build_object(
             'i', x.ord - 1,
             'name', p.name, 'size', ps.size, 'color', ps.color, 'unit', p.unit,
             'qty', (x.item->>'quantity')::numeric,
             'is_gift', COALESCE((x.item->>'is_gift')::boolean, false),
             'price', COALESCE(
               NULLIF(x.item->>CASE WHEN p_kind = 'pos' THEN 'unit_price' ELSE 'price' END, '')::numeric,
               (SELECT ti.price FROM public.transaction_items ti
                 WHERE ti.transaction_id = v_tx AND ti.product_size_id = ps.id
                   AND ti.is_gift = COALESCE((x.item->>'is_gift')::boolean, false) LIMIT 1),
               0)) ORDER BY x.ord)
      INTO v_lines
    FROM jsonb_array_elements(CASE WHEN p_kind = 'pos' THEN p_data->'items' ELSE p_data->'items' END)
           WITH ORDINALITY AS x(item, ord)
    JOIN public.product_sizes ps ON ps.id = (x.item->>'product_size_id')::uuid
    JOIN public.products p ON p.id = ps.product_id;
    RAISE EXCEPTION USING ERRCODE = 'DR001';   -- dry run: undo the sale
  EXCEPTION WHEN SQLSTATE 'DR001' THEN
    NULL;
  END;

  INSERT INTO public.sale_requests (
    company_id, branch_id, kind, data, lines, total, discount, payment_method, customer_name,
    requested_by, requested_name, seller_id, seller_name, shift_id, client_ref
  ) VALUES (
    v_company, v_t.branch_id, p_kind, p_data, v_lines, v_t.total_amount, COALESCE(v_t.manual_discount, 0),
    v_t.payment_method, v_t.customer_name,
    auth.uid(), (SELECT full_name FROM public.users WHERE id = auth.uid()),
    v_seller, (SELECT full_name FROM public.users WHERE id = v_seller),
    v_t.shift_id, v_ref
  ) RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;
REVOKE ALL ON FUNCTION public.sale_request_create(text, jsonb) FROM PUBLIC, anon, authenticated;

-- p_prices: [{"i": line number, "price": new unit price}] for the lines the approver changed.
CREATE FUNCTION public.approve_sale_request(p_id uuid, p_prices jsonb DEFAULT '[]'::jsonb) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_me record;
  r public.sale_requests%ROWTYPE;
  v_data jsonb;
  v_pay jsonb;
  v_change jsonb;
  v_key text;
  v_diff numeric := 0;
  v_new_total numeric;
  v_i integer;
  v_price numeric;
  v_tx uuid;
BEGIN
  SELECT role, full_name INTO v_me FROM public.users WHERE id = auth.uid();
  IF v_me.role IS NULL OR v_me.role NOT IN ('owner', 'admin') THEN RAISE EXCEPTION 'forbidden'; END IF;

  SELECT * INTO r FROM public.sale_requests
   WHERE id = p_id AND company_id = public.get_company_id() FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'not_found'; END IF;
  IF r.status <> 'pending' THEN RAISE EXCEPTION 'already_decided'; END IF;

  v_data := r.data;
  FOR v_change IN SELECT * FROM jsonb_array_elements(COALESCE(p_prices, '[]'::jsonb))
  LOOP
    v_i := (v_change->>'i')::integer;
    v_price := round((v_change->>'price')::numeric, 2);
    IF v_i IS NULL OR v_data->'items'->v_i IS NULL OR v_price IS NULL OR v_price <= 0 THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'unit_price';
    END IF;
    v_data := jsonb_set(v_data, ARRAY['items', v_i::text, CASE WHEN r.kind = 'pos' THEN 'unit_price' ELSE 'price' END],
                        to_jsonb(v_price));
    v_diff := v_diff + (v_data->'items'->v_i->>'quantity')::numeric
                       * (v_price - (r.lines->v_i->>'price')::numeric)
                       * (1 - COALESCE((v_data->'items'->v_i->>'discount_pct')::numeric, 0) / 100);
  END LOOP;

  v_pay := v_data->'payment';
  IF r.kind = 'pos' THEN
    -- The seller's shift may be closed by now; the sale is linked back to it below.
    v_pay := v_pay - 'shift_id' - 'client_ref';
    -- A split / credit payment must still add up after a price change: ask the
    -- server for the new total (rolled back), then move the difference.
    IF jsonb_typeof(v_pay->'parts') = 'object' AND jsonb_array_length(COALESCE(p_prices, '[]'::jsonb)) > 0 THEN
      BEGIN
        PERFORM set_config('dolphy.approving', 'on', true);
        v_tx := public.sell_cart(v_data->'items', NULLIF(v_data->>'customer_id', '')::uuid,
                                 (v_pay - 'parts') || '{"payment_method": "Naqd"}'::jsonb);
        SELECT total_amount INTO v_new_total FROM public.transactions WHERE id = v_tx;
        RAISE EXCEPTION USING ERRCODE = 'DR001';
      EXCEPTION WHEN SQLSTATE 'DR001' THEN
        NULL;
      END;
      SELECT CASE WHEN COALESCE((v_pay->'parts'->>'debt')::numeric, 0) > 0 THEN 'debt'
                  ELSE (SELECT e.key FROM jsonb_each_text(v_pay->'parts') e ORDER BY e.value::numeric DESC LIMIT 1) END
        INTO v_key;
      v_diff := v_new_total - (SELECT sum(e.value::numeric) FROM jsonb_each_text(v_pay->'parts') e);
      v_pay := jsonb_set(v_pay, ARRAY['parts', v_key],
                         to_jsonb(greatest(0, round((v_pay->'parts'->>v_key)::numeric + v_diff, 2))));
    END IF;
  ELSIF v_diff <> 0 THEN
    SELECT CASE WHEN COALESCE((v_pay->>'debt')::numeric, 0) > 0 THEN 'debt'
                ELSE (SELECT e.key FROM jsonb_each_text(v_pay) e WHERE e.value ~ '^[0-9.]+$'
                      ORDER BY e.value::numeric DESC LIMIT 1) END
      INTO v_key;
    v_pay := jsonb_set(v_pay, ARRAY[v_key], to_jsonb(greatest(0, round((v_pay->>v_key)::numeric + v_diff, 2))));
  END IF;
  v_data := jsonb_set(v_data, '{payment}', v_pay);

  PERFORM set_config('dolphy.approving', 'on', true);
  PERFORM set_config('dolphy.seller_id', COALESCE(r.seller_id::text, ''), true);
  IF r.kind = 'pos' THEN
    v_tx := public.sell_cart(v_data->'items', NULLIF(v_data->>'customer_id', '')::uuid, v_pay);
  ELSE
    v_tx := (public.create_manual_sale(v_data)->>'transaction_id')::uuid;
  END IF;
  PERFORM set_config('dolphy.approving', '', true);

  -- The sale belongs to whoever made it, not to the approver.
  UPDATE public.transactions
     SET cashier_id = r.requested_by, cashier_name = r.requested_name, shift_id = COALESCE(r.shift_id, shift_id)
   WHERE id = v_tx;

  UPDATE public.sale_requests
     SET status = 'approved', decided_by = auth.uid(), decided_name = v_me.full_name, decided_at = now(),
         transaction_id = v_tx, total = (SELECT total_amount FROM public.transactions WHERE id = v_tx)
   WHERE id = r.id;
  RETURN v_tx;
END;
$$;
REVOKE ALL ON FUNCTION public.approve_sale_request(uuid, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.approve_sale_request(uuid, jsonb) TO authenticated;

CREATE FUNCTION public.reject_sale_request(p_id uuid, p_reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_me record;
BEGIN
  SELECT role, full_name INTO v_me FROM public.users WHERE id = auth.uid();
  IF v_me.role IS NULL OR v_me.role NOT IN ('owner', 'admin') THEN RAISE EXCEPTION 'forbidden'; END IF;
  UPDATE public.sale_requests
     SET status = 'rejected', decided_by = auth.uid(), decided_name = v_me.full_name, decided_at = now(),
         reason = left(NULLIF(btrim(p_reason), ''), 300)
   WHERE id = p_id AND company_id = public.get_company_id() AND status = 'pending';
  IF NOT FOUND THEN RAISE EXCEPTION 'already_decided'; END IF;
END;
$$;
REVOKE ALL ON FUNCTION public.reject_sale_request(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.reject_sale_request(uuid, text) TO authenticated;

-- Divert the two sale functions while the module is on. Patched in place so
-- their bodies stay exactly as they are live. A later CREATE OR REPLACE of
-- either function must keep these lines.
DO $patch$
DECLARE
  v_def text;
  v_old text;
  v_new text;
BEGIN
  -- POS
  v_def := replace(pg_get_functiondef('public.sell_cart(jsonb, uuid, jsonb)'::regprocedure), E'\r', '');
  v_old := $a$    RAISE EXCEPTION 'Cart is empty';
  END IF;
$a$;
  v_new := v_old || $a$
  -- Sale approval module: keep a request instead of a sale.
  IF public.sale_approval_on(v_company_id) AND COALESCE(current_setting('dolphy.approving', true), '') <> 'on' THEN
    RETURN public.sale_request_create('pos', jsonb_build_object('items', p_items, 'customer_id', p_customer_id, 'payment', p_payment));
  END IF;
$a$;
  IF position(v_old IN v_def) = 0 THEN RAISE EXCEPTION 'sell_cart: anchor not found'; END IF;
  v_def := replace(v_def, v_old, v_new);
  v_old := 'IF v_require_shift AND v_shift_id IS NULL THEN';
  IF position(v_old IN v_def) = 0 THEN RAISE EXCEPTION 'sell_cart: shift anchor not found'; END IF;
  v_def := replace(v_def, v_old,
    'IF v_require_shift AND v_shift_id IS NULL AND COALESCE(current_setting(''dolphy.approving'', true), '''') <> ''on'' THEN');
  EXECUTE v_def;

  -- Manual and quick sale
  v_def := replace(pg_get_functiondef('public.create_manual_sale(jsonb)'::regprocedure), E'\r', '');
  v_old := $a$    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'p_data';
  END IF;
$a$;
  v_new := v_old || $a$
  -- Sale approval module: keep a request instead of a sale.
  IF public.sale_approval_on(public.get_company_id()) AND COALESCE(current_setting('dolphy.approving', true), '') <> 'on' THEN
    DECLARE v_request uuid := public.sale_request_create('manual', p_data);
    BEGIN
      RETURN (SELECT jsonb_build_object('transaction_id', r.id, 'pending', true, 'total', r.total,
                       'payment_method', r.payment_method) FROM public.sale_requests r WHERE r.id = v_request);
    END;
  END IF;
$a$;
  IF position(v_old IN v_def) = 0 THEN RAISE EXCEPTION 'create_manual_sale: anchor not found'; END IF;
  EXECUTE replace(v_def, v_old, v_new);

  -- An exchange is part of a return and happens at once.
  v_def := replace(pg_get_functiondef('public.exchange_sale(uuid, jsonb, jsonb, jsonb)'::regprocedure), E'\r', '');
  v_old := E'\nBEGIN\n';
  IF position(v_old IN v_def) = 0 THEN RAISE EXCEPTION 'exchange_sale: anchor not found'; END IF;
  EXECUTE overlay(v_def PLACING E'\nBEGIN\n  PERFORM set_config(''dolphy.approving'', ''on'', true);\n'
                  FROM position(v_old IN v_def) FOR length(v_old));
END
$patch$;
