-- Distributsiya payments, closer to SD "Оплаты клиентов":
--  * kind 'payment' (Оплата) | 'writeoff' (Списание долга: debt written off, no cash)
--  * agent_id / expeditor_id on the payment (default: the client's agent / expeditor),
--    so debts and collections can be reported per agent and expeditor.

ALTER TABLE public.dist_payments
  ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'payment' CHECK (kind IN ('payment', 'writeoff')),
  ADD COLUMN IF NOT EXISTS agent_id uuid REFERENCES public.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS expeditor_id uuid REFERENCES public.users(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS dist_payments_agent_idx ON public.dist_payments (company_id, agent_id);

CREATE OR REPLACE FUNCTION public.dist_payment_post(p_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE v_p public.dist_payments%ROWTYPE;
BEGIN
  SELECT * INTO v_p FROM public.dist_payments WHERE id = p_id FOR UPDATE;
  IF v_p.kind = 'writeoff' THEN
    INSERT INTO public.dist_client_ledger (company_id, client_id, entry_date, kind, amount, order_id, payment_id, note, created_by)
    VALUES (v_p.company_id, v_p.client_id, v_p.pay_date, 'adjust', -v_p.amount, v_p.order_id, v_p.id, COALESCE(v_p.note, 'Qarz hisobdan chiqarildi'), auth.uid());
  ELSE
    IF v_p.cashbox_id IS NULL THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'cashbox'; END IF;
    INSERT INTO public.dist_client_ledger (company_id, client_id, entry_date, kind, amount, order_id, payment_id, created_by)
    VALUES (v_p.company_id, v_p.client_id, v_p.pay_date, 'payment', -v_p.amount, v_p.order_id, v_p.id, auth.uid());
    INSERT INTO public.dist_cash_moves (company_id, cashbox_id, move_date, amount, kind, payment_id, note, created_by)
    VALUES (v_p.company_id, v_p.cashbox_id, v_p.pay_date, v_p.amount, 'client_payment', v_p.id, v_p.note, auth.uid());
  END IF;
  UPDATE public.dist_payments SET status = 'approved', decided_by = auth.uid(), decided_at = now() WHERE id = p_id;
  IF v_p.order_id IS NOT NULL THEN
    UPDATE public.dist_orders SET paid_amount = (SELECT COALESCE(sum(amount), 0) FROM public.dist_payments WHERE order_id = v_p.order_id AND status = 'approved')
    WHERE id = v_p.order_id;
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION public.dist_payment_post(uuid) FROM PUBLIC, anon, authenticated;

-- p_data: kind ('payment' | 'writeoff'), client_id, amount, method, pay_date, cashbox_id, order_id,
--         agent_id, expeditor_id, collector_id, note.
CREATE OR REPLACE FUNCTION public.dist_record_payment(p_data jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid := public.dist_require();
  v_admin boolean := public.dist_is_admin();
  v_kind text := COALESCE(NULLIF(p_data->>'kind', ''), 'payment');
  v_client public.dist_clients%ROWTYPE;
  v_order uuid := NULLIF(p_data->>'order_id', '')::uuid;
  v_box uuid := NULLIF(p_data->>'cashbox_id', '')::uuid;
  v_amount numeric := round(NULLIF(p_data->>'amount', '')::numeric, 2);
  v_method text := COALESCE(NULLIF(p_data->>'method', ''), 'cash');
  v_collector uuid := NULLIF(p_data->>'collector_id', '')::uuid;
  v_agent uuid;
  v_exp uuid;
  v_id uuid;
  v_no integer;
BEGIN
  IF v_kind NOT IN ('payment', 'writeoff') THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'kind'; END IF;
  IF v_kind = 'writeoff' AND NOT v_admin THEN RAISE EXCEPTION 'forbidden'; END IF;
  SELECT * INTO v_client FROM public.dist_clients WHERE id = NULLIF(p_data->>'client_id', '')::uuid AND company_id = v_company_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'client'; END IF;
  IF v_amount IS NULL OR v_amount <= 0 OR v_amount > 999999999999 THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'amount'; END IF;
  IF v_method NOT IN ('cash', 'card', 'transfer') THEN RAISE EXCEPTION 'invalid_input' USING DETAIL = 'method'; END IF;
  IF v_order IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.dist_orders WHERE id = v_order AND client_id = v_client.id AND order_type = 'sale') THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'order';
  END IF;
  IF v_kind = 'writeoff' THEN v_box := NULL; END IF;
  IF v_box IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.dist_cashboxes WHERE id = v_box AND company_id = v_company_id AND is_active) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'cashbox';
  END IF;
  IF NOT v_admin THEN v_collector := auth.uid(); END IF;
  IF v_collector IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.users WHERE id = v_collector AND company_id = v_company_id) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'collector';
  END IF;
  v_agent := CASE WHEN p_data ? 'agent_id' THEN NULLIF(p_data->>'agent_id', '')::uuid ELSE v_client.agent_id END;
  v_exp := CASE WHEN p_data ? 'expeditor_id' THEN NULLIF(p_data->>'expeditor_id', '')::uuid
                ELSE COALESCE((SELECT expeditor_id FROM public.dist_orders WHERE id = v_order), v_client.expeditor_id) END;
  IF v_agent IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.dist_staff WHERE user_id = v_agent AND company_id = v_company_id AND is_agent) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'agent';
  END IF;
  IF v_exp IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.dist_staff WHERE user_id = v_exp AND company_id = v_company_id AND is_expeditor) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'expeditor';
  END IF;
  v_no := public.dist_next_no(v_company_id, 'payment');
  INSERT INTO public.dist_payments (company_id, number, kind, client_id, order_id, cashbox_id, amount, method, pay_date, collector_id,
                                    agent_id, expeditor_id, status, note, created_by)
  VALUES (v_company_id, v_no, v_kind, v_client.id, v_order, v_box, v_amount, v_method,
          public.dist_check_date(NULLIF(p_data->>'pay_date', '')::date), v_collector, v_agent, v_exp, 'pending',
          NULLIF(btrim(p_data->>'note'), ''), auth.uid())
  RETURNING id INTO v_id;
  IF v_admin AND (v_kind = 'writeoff' OR v_box IS NOT NULL) THEN PERFORM public.dist_payment_post(v_id); END IF;
  RETURN jsonb_build_object('id', v_id, 'number', v_no, 'status', (SELECT status FROM public.dist_payments WHERE id = v_id));
END;
$$;
REVOKE ALL ON FUNCTION public.dist_record_payment(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.dist_record_payment(jsonb) TO authenticated;

CREATE OR REPLACE FUNCTION public.dist_cancel_payment(p_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid := public.dist_admin_require();
  v_p public.dist_payments%ROWTYPE;
BEGIN
  SELECT * INTO v_p FROM public.dist_payments WHERE id = p_id AND company_id = v_company_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'not_found'; END IF;
  IF v_p.status = 'pending' THEN
    UPDATE public.dist_payments SET status = 'rejected', decided_by = auth.uid(), decided_at = now() WHERE id = p_id;
    RETURN;
  END IF;
  IF v_p.status <> 'approved' THEN RAISE EXCEPTION 'wrong_status'; END IF;
  INSERT INTO public.dist_client_ledger (company_id, client_id, entry_date, kind, amount, order_id, payment_id, note, created_by)
  VALUES (v_company_id, v_p.client_id, v_p.pay_date, 'reversal', v_p.amount, v_p.order_id, v_p.id, 'to''lov #' || v_p.number || ' bekor', auth.uid());
  IF v_p.kind = 'payment' AND v_p.cashbox_id IS NOT NULL THEN
    INSERT INTO public.dist_cash_moves (company_id, cashbox_id, move_date, amount, kind, payment_id, note, created_by)
    VALUES (v_company_id, v_p.cashbox_id, v_p.pay_date, -v_p.amount, 'payment_cancel', v_p.id, 'to''lov #' || v_p.number || ' bekor', auth.uid());
  END IF;
  UPDATE public.dist_payments SET status = 'cancelled', decided_by = auth.uid(), decided_at = now() WHERE id = p_id;
  IF v_p.order_id IS NOT NULL THEN
    UPDATE public.dist_orders SET paid_amount = (SELECT COALESCE(sum(amount), 0) FROM public.dist_payments WHERE order_id = v_p.order_id AND status = 'approved')
    WHERE id = v_p.order_id;
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION public.dist_cancel_payment(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.dist_cancel_payment(uuid) TO authenticated;

NOTIFY pgrst, 'reload schema';
