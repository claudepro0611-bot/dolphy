-- Production audit fixes, round 2 (23.11.2026). Based on the LIVE bodies.
--  #1  backdated cash outflow: running balance includes the account opening
--      balance (from opening_date; NULL = from the start)
--  #2  P&L other_expenses: only cash-out orders WITH an expense category
--  #3  stock count: refused when a movement of a counted item belongs to a
--      document dated after the count (count_moves_after_date) - the posted
--      diff (vs current stock) then equals the diff as of the count date
--  #4  count surplus cost capped for staff at the reference cost; owner/admin
--      not 0/negative; staff opening only for items without warehouse history
--  #5  releasing a 'blocked' lot needs prod_lab or owner/admin; hold changes audited
--  #6  credit_limit 0 = no credit for staff (NULL = unlimited)
--  #7  credit_limit set/change: owner/admin only
--  #8  supplier milk price / opening balance: owner/admin only, always
--  #9  approval: only the approved rule is overridden; role-based hard checks
--      use the requester's role (GUCs prod.approval_by / approval_rule / acting_role)
--  #10 accepted milk: amount = kg x price/kg (receipt total = lot value)
--  #11 inactive items blocked in new sale / write-off / transfer / opening / production components
--  #12 item type frozen once the item has stock history or is the milk item
--  #13 rejected milk intake can be amended (re-priced, lot created), audited
--  #14 turnover report buckets by document date
--  #15 sale return restock lot inherits the source lot hold
--  #16 non-VAT-payer firm: VAT rate > 0 refused on sale / order / manual return
--  #17 approvals OFF: 'backdate' and 'expired_lot' stay hard for staff
--      (needs_approval -> owner request); every other rule stays soft
BEGIN;
SET LOCAL lock_timeout = '5s';

-- #9 effective role: while prod_decide_approval runs an approved request the
-- role-based hard checks use the REQUESTER's role (never an upgrade).
CREATE OR REPLACE FUNCTION public.prod_ctl_role()
 RETURNS text
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT CASE
    WHEN u.role IN ('owner', 'admin')
     AND NULLIF(current_setting('prod.approval_by', true), '') = u.id::text
     AND NULLIF(current_setting('prod.acting_role', true), '') IS NOT NULL
     AND (current_setting('prod.acting_role', true) <> 'owner' OR u.role = 'owner')
    THEN current_setting('prod.acting_role', true)
    ELSE u.role
  END
  FROM public.users u WHERE u.id = auth.uid()
$function$;

-- #3 / #14 document date of a stock movement (NULL -> caller falls back to created_at).
CREATE OR REPLACE FUNCTION public.prod_mv_doc_ts(p_company_id uuid, p_doc_type text, p_doc_id uuid)
 RETURNS timestamp with time zone
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT CASE p_doc_type
    WHEN 'receipt' THEN (SELECT d.doc_date FROM public.prod_receipts d WHERE d.id = p_doc_id AND d.company_id = p_company_id)
    WHEN 'production' THEN (SELECT d.doc_date FROM public.prod_productions d WHERE d.id = p_doc_id AND d.company_id = p_company_id)
    WHEN 'processing' THEN (SELECT d.doc_date FROM public.prod_processings d WHERE d.id = p_doc_id AND d.company_id = p_company_id)
    WHEN 'transfer' THEN (SELECT d.doc_date FROM public.prod_transfers d WHERE d.id = p_doc_id AND d.company_id = p_company_id)
    WHEN 'separation' THEN (SELECT d.doc_date FROM public.prod_separations d WHERE d.id = p_doc_id AND d.company_id = p_company_id)
    WHEN 'writeoff' THEN (SELECT d.doc_date FROM public.prod_writeoffs d WHERE d.id = p_doc_id AND d.company_id = p_company_id)
    WHEN 'stock_count' THEN (SELECT d.doc_date FROM public.prod_stock_counts d WHERE d.id = p_doc_id AND d.company_id = p_company_id)
    WHEN 'opening_balance' THEN (SELECT d.doc_date FROM public.prod_openings d WHERE d.id = p_doc_id AND d.company_id = p_company_id)
    WHEN 'price_correction' THEN (SELECT d.doc_date FROM public.prod_price_corrections d WHERE d.id = p_doc_id AND d.company_id = p_company_id)
    WHEN 'sale' THEN (SELECT d.doc_date FROM public.prod_sales d WHERE d.id = p_doc_id AND d.company_id = p_company_id)
    WHEN 'sale_return' THEN (SELECT d.doc_date FROM public.prod_sale_returns d WHERE d.id = p_doc_id AND d.company_id = p_company_id)
    WHEN 'conversion' THEN (SELECT d.created_at FROM public.prod_unit_conversions d WHERE d.id = p_doc_id AND d.company_id = p_company_id)
  END
$function$;

-- #11 new documents cannot use deactivated items.
CREATE OR REPLACE FUNCTION public.prod_assert_items_active(p_company_id uuid, p_item_ids uuid[])
 RETURNS void
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
BEGIN
  IF EXISTS (SELECT 1 FROM public.prod_items
             WHERE company_id = p_company_id AND id = ANY (p_item_ids) AND NOT is_active) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'item_inactive';
  END IF;
END;
$function$;

REVOKE EXECUTE ON FUNCTION public.prod_mv_doc_ts(uuid, text, uuid) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.prod_assert_items_active(uuid, uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.prod_mv_doc_ts(uuid, text, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.prod_assert_items_active(uuid, uuid[]) TO service_role;

-- #17 approvals OFF: soft rules pass, but 'backdate' and 'expired_lot' stay
--     hard for staff / manager (needs_approval -> request to the owner).
-- #9  inside an approved request only the approved rule is overridden.
CREATE OR REPLACE FUNCTION public.prod_ctl_require(p_company_id uuid, p_rule text, p_ctl jsonb, p_entity text, p_entity_id uuid, p_info jsonb)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_override boolean := false;
  v_note text;
  v_role text;
  v_real text;
  v_in_appr boolean;
  v_appr_rule text;
BEGIN
  SELECT u.role INTO v_real FROM public.users u WHERE u.id = auth.uid();
  v_role := public.prod_ctl_role();
  v_in_appr := COALESCE(v_real IN ('owner', 'admin'), false)
               AND NULLIF(current_setting('prod.approval_by', true), '') = auth.uid()::text;
  v_appr_rule := CASE WHEN v_in_appr THEN NULLIF(current_setting('prod.approval_rule', true), '') END;

  IF NOT public.prod_approvals_on(p_company_id) THEN
    IF NOT (v_in_appr AND v_appr_rule = p_rule) THEN
      IF p_rule IN ('backdate', 'expired_lot') AND COALESCE(v_role, '') NOT IN ('owner', 'admin')
         AND COALESCE(p_entity, '') <> 'prod_sales_orders' THEN -- orders move no stock / money
        RAISE EXCEPTION 'needs_approval' USING DETAIL = p_rule;
      END IF;
      RETURN;
    END IF;
  ELSIF v_in_appr AND v_appr_rule IS DISTINCT FROM p_rule THEN
    RAISE EXCEPTION 'needs_approval' USING DETAIL = p_rule;
  END IF;

  IF p_ctl IS NOT NULL AND jsonb_typeof(p_ctl) = 'object' THEN
    v_override := COALESCE(public.prod_jbool(p_ctl, 'override'), false);
  END IF;
  IF NOT v_override OR v_real IS NULL OR v_real NOT IN ('owner', 'admin') THEN
    RAISE EXCEPTION 'needs_approval' USING DETAIL = p_rule;
  END IF;
  v_note := public.prod_jtext(p_ctl, 'override_note', 500);
  IF v_note IS NULL OR char_length(v_note) < 5 THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'override_note';
  END IF;
  -- now() is the transaction start: one row per (transaction, entity, rule).
  IF NOT EXISTS (
    SELECT 1 FROM public.prod_audit_log
    WHERE company_id = p_company_id AND action = 'override' AND rule = p_rule
      AND entity = COALESCE(p_entity, 'unknown') AND entity_id IS NOT DISTINCT FROM p_entity_id
      AND at = now() AND user_id IS NOT DISTINCT FROM auth.uid()
  ) THEN
    PERFORM public.prod_audit_write(p_company_id, COALESCE(p_entity, 'unknown'), p_entity_id, 'override',
                                    NULL, p_info, p_rule, v_note);
  END IF;
END;
$function$;

CREATE OR REPLACE FUNCTION public.prod_decide_approval(p_id uuid, p_approve boolean, p_note text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_uid uuid := auth.uid();
  v_role text;
  v_req public.prod_approval_requests%ROWTYPE;
  v_perm text;
  v_note text;
  v_ctl jsonb;
  v_res jsonb;
  v_uuid uuid;
  v_err text;
  v_det text;
  v_status text;
  v_name text;
BEGIN
  PERFORM public.assert_business_type('production');
  v_company_id := public.get_company_id();
  IF v_company_id IS NULL OR v_uid IS NULL THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  v_role := public.prod_ctl_role();
  IF v_role IS NULL OR v_role NOT IN ('owner', 'admin') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  IF p_id IS NULL OR p_approve IS NULL THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  SELECT * INTO v_req
  FROM public.prod_approval_requests
  WHERE id = p_id AND company_id = v_company_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not_found';
  END IF;
  IF v_req.status <> 'pending' THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'not_pending';
  END IF;
  IF v_req.requested_by = v_uid AND v_role <> 'owner' THEN
    RAISE EXCEPTION 'forbidden' USING DETAIL = 'self_approve';
  END IF;
  v_perm := public.prod_approval_rpc_perm(v_req.rpc_name);
  IF v_perm IS NULL OR NOT public.has_permission(v_perm) THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  v_note := NULLIF(btrim(p_note), '');
  IF v_note IS NOT NULL AND length(v_note) > 500 THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'decision_note';
  END IF;
  SELECT u.full_name INTO v_name FROM public.users u WHERE u.id = v_uid;

  IF NOT p_approve THEN
    UPDATE public.prod_approval_requests
    SET status = 'rejected', decided_by = v_uid, decided_by_name = v_name, decided_at = now(),
        decision_note = v_note
    WHERE id = p_id AND company_id = v_company_id;
    RETURN jsonb_build_object('id', p_id, 'status', 'rejected', 'result', NULL, 'error', NULL, 'error_detail', NULL);
  END IF;

  IF v_note IS NULL OR char_length(v_note) < 5 THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'decision_note';
  END IF;
  v_ctl := jsonb_build_object('override', true, 'override_note', v_note);

  BEGIN
    -- 23.11 (#9): override only the approved rule; role-based hard checks
    -- run with the requester's role (prod_ctl_role / prod_ctl_require).
    PERFORM set_config('prod.approval_by', v_uid::text, true);
    PERFORM set_config('prod.approval_rule', COALESCE(v_req.rule, ''), true);
    PERFORM set_config('prod.acting_role', COALESCE((SELECT u.role FROM public.users u
      WHERE u.id = v_req.requested_by AND u.company_id = v_company_id), 'staff'), true);
    CASE v_req.rpc_name
      WHEN 'prod_record_milk_lab', 'prod_amend_milk_lab' THEN
        EXECUTE format('SELECT to_jsonb(public.%I($1, $2))', v_req.rpc_name)
          INTO v_res
          USING (v_req.payload->>'intake_id')::uuid, (v_req.payload->'lab') || v_ctl;
      WHEN 'prod_post_stock_count' THEN
        EXECUTE 'SELECT to_jsonb(public.prod_post_stock_count($1, $2))'
          INTO v_res
          USING (v_req.payload->>'id')::uuid, v_ctl;
      WHEN 'supply_add_move' THEN
        EXECUTE 'SELECT public.supply_add_move($1)'
          INTO v_uuid
          USING v_req.payload || v_ctl;
        v_res := jsonb_build_object('id', v_uuid);
      ELSE
        EXECUTE format('SELECT to_jsonb(public.%I($1))', v_req.rpc_name)
          INTO v_res
          USING v_req.payload || v_ctl;
    END CASE;
    PERFORM set_config('prod.approval_by', '', true);
    PERFORM set_config('prod.approval_rule', '', true);
    PERFORM set_config('prod.acting_role', '', true);
    v_status := 'approved';
    -- Audit 20.11 (#9): author = requester (self-cancel rule, history).
    IF v_res IS NOT NULL AND jsonb_typeof(v_res) = 'object' AND v_res ? 'id'
       AND (v_res->>'id') ~ '^[0-9a-f-]{36}$' THEN
      DECLARE
        v_t text;
      BEGIN
        FOREACH v_t IN ARRAY ARRAY['prod_sales','prod_sale_returns','prod_customer_payments','prod_supplier_payments',
          'prod_receipts','prod_productions','prod_processings','prod_separations','prod_transfers','prod_writeoffs',
          'prod_stock_counts','prod_price_corrections','prod_milk_intakes','prod_cash_orders','prod_cash_transfers',
          'prod_openings','prod_sales_orders']
        LOOP
          EXECUTE format('UPDATE public.%I SET created_by = $1, created_by_name = $2 WHERE id = $3 AND company_id = $4', v_t)
            USING v_req.requested_by, v_req.requested_by_name, (v_res->>'id')::uuid, v_company_id;
        END LOOP;
      END;
    END IF;
  EXCEPTION
    WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS v_err = MESSAGE_TEXT, v_det = PG_EXCEPTION_DETAIL;
      v_status := 'failed';
      v_res := NULL;
      v_err := left(COALESCE(NULLIF(v_err, ''), 'error'), 1000);
      v_det := left(NULLIF(v_det, ''), 1000);
  END;

  PERFORM set_config('prod.approval_by', '', true);
  PERFORM set_config('prod.approval_rule', '', true);
  PERFORM set_config('prod.acting_role', '', true);

  UPDATE public.prod_approval_requests
  SET status = v_status, decided_by = v_uid, decided_by_name = v_name, decided_at = now(),
      decision_note = v_note, result = v_res,
      error = CASE WHEN v_status = 'failed' THEN v_err END,
      error_detail = CASE WHEN v_status = 'failed' THEN v_det END
  WHERE id = p_id AND company_id = v_company_id;

  RETURN jsonb_build_object(
    'id', p_id, 'status', v_status, 'result', v_res,
    'error', CASE WHEN v_status = 'failed' THEN v_err END,
    'error_detail', CASE WHEN v_status = 'failed' THEN v_det END
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.prod_cash_post(p_company_id uuid, p_account_id uuid, p_amount numeric, p_move_date timestamp with time zone, p_source_type text, p_source_id uuid, p_counterparty_type text, p_counterparty_id uuid, p_counterparty_name text, p_category_id uuid, p_note text, p_is_reversal boolean)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_active boolean;
  v_user_name text;
  v_before numeric;
  v_min numeric;
  v_open numeric;
  v_open_date date;
  v_open_in boolean;
BEGIN
  IF p_company_id IS NULL OR p_account_id IS NULL OR p_amount IS NULL OR p_amount = 0 THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  IF p_amount < 0 THEN
    SELECT is_active INTO v_active
    FROM public.prod_cash_accounts
    WHERE id = p_account_id AND company_id = p_company_id
    FOR NO KEY UPDATE;
  ELSE
    SELECT is_active INTO v_active
    FROM public.prod_cash_accounts
    WHERE id = p_account_id AND company_id = p_company_id
    FOR KEY SHARE;
  END IF;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not_found';
  END IF;
  IF NOT v_active THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'account_inactive';
  END IF;

  -- Audit 20.11 (#8, #11): a reversal (cancel) always posts - the original
  -- document was wrong; an outflow must keep the balance >= 0 today AND at
  -- every point from its own date on (backdated cash-outs).
  IF p_amount < 0 AND NOT COALESCE(p_is_reversal, false) THEN
    IF public.prod_cash_balance(p_company_id, p_account_id) + p_amount < 0 THEN
      RAISE EXCEPTION 'insufficient_funds' USING DETAIL = p_account_id::text;
    END IF;
    IF p_move_date IS NOT NULL AND p_move_date < now() THEN
      -- 23.11 (#1): the account's opening balance counts from its opening_date
      -- (NULL = from the start).
      SELECT COALESCE(a.opening_balance, 0), a.opening_date INTO v_open, v_open_date
      FROM public.prod_cash_accounts a
      WHERE a.id = p_account_id AND a.company_id = p_company_id;
      v_open_in := v_open_date IS NULL OR v_open_date <= public.prod_biz_date(p_move_date);
      SELECT COALESCE(sum(amount), 0) + CASE WHEN v_open_in THEN v_open ELSE 0 END INTO v_before
      FROM public.prod_cash_movements
      WHERE company_id = p_company_id AND account_id = p_account_id AND move_date <= p_move_date;
      SELECT min(rb) INTO v_min
      FROM (
        SELECT v_before + sum(amount) OVER (ORDER BY move_date, created_at, id)
               + CASE WHEN NOT v_open_in AND public.prod_biz_date(move_date) >= v_open_date THEN v_open ELSE 0 END AS rb
        FROM public.prod_cash_movements
        WHERE company_id = p_company_id AND account_id = p_account_id AND move_date > p_move_date
      ) x;
      IF LEAST(v_before, COALESCE(v_min, v_before)) + p_amount < 0 THEN
        RAISE EXCEPTION 'insufficient_funds' USING DETAIL = p_account_id::text;
      END IF;
    END IF;
  END IF;

  SELECT full_name INTO v_user_name FROM public.users WHERE id = auth.uid();

  INSERT INTO public.prod_cash_movements (
    company_id, account_id, move_date, amount, source_type, source_id,
    counterparty_type, counterparty_id, counterparty_name, category_id, note,
    is_reversal, created_by, created_by_name
  ) VALUES (
    p_company_id, p_account_id, COALESCE(p_move_date, now()), p_amount, p_source_type, p_source_id,
    p_counterparty_type, p_counterparty_id, left(p_counterparty_name, 200), p_category_id, left(p_note, 500),
    COALESCE(p_is_reversal, false), auth.uid(), v_user_name
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.prod_pnl(p_from date, p_to date, p_group text DEFAULT 'month'::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_role text;
  v_group text := COALESCE(p_group, 'month');
  v_from_ts timestamptz;
  v_to_ts timestamptz;
  v_vat boolean;
  v_result jsonb;
BEGIN
  PERFORM public.assert_business_type('production');
  IF NOT public.has_permission('prod_stock') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  v_role := public.prod_ctl_role();
  IF v_role IS NULL OR v_role NOT IN ('owner', 'admin') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  IF p_from IS NULL OR p_to IS NULL OR NOT isfinite(p_from) OR NOT isfinite(p_to) OR p_to < p_from
     OR v_group NOT IN ('day', 'week', 'month', 'total')
     OR p_to - p_from > 3660 OR (v_group = 'day' AND p_to - p_from > 731) THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  v_from_ts := public.prod_day_start(p_from);
  v_to_ts := public.prod_day_start(p_to + 1);
  SELECT vat_payer INTO v_vat FROM public.prod_company_accounting WHERE company_id = v_company_id;

  WITH days AS (
    SELECT d::date AS d,
           CASE v_group
             WHEN 'day' THEN d::date
             WHEN 'week' THEN date_trunc('week', d)::date
             WHEN 'month' THEN date_trunc('month', d)::date
             ELSE p_from
           END AS b
    FROM generate_series(p_from::timestamp, p_to::timestamp, interval '1 day') AS g(d)
  ),
  buckets AS (
    SELECT b, min(d) AS bfrom, max(d) AS bto FROM days GROUP BY b
  ),
  pooled AS (
    SELECT DISTINCT cp.period, cp.expense_category_id
    FROM public.prod_cost_pools cp
    WHERE cp.company_id = v_company_id AND cp.status = 'posted' AND cp.expense_category_id IS NOT NULL
  ),
  ev AS (
    -- revenue / cogs (sales)
    SELECT (s.doc_date AT TIME ZONE 'Asia/Tashkent')::date AS d, 'revenue'::text AS metric, 'sales'::text AS kind,
           NULL::text AS ref, s.subtotal AS amount
    FROM public.prod_sales s
    WHERE s.company_id = v_company_id AND s.status = 'posted' AND s.doc_date >= v_from_ts AND s.doc_date < v_to_ts
    UNION ALL
    SELECT (s.doc_date AT TIME ZONE 'Asia/Tashkent')::date, 'cogs', 'sales', NULL, s.cost_total
    FROM public.prod_sales s
    WHERE s.company_id = v_company_id AND s.status = 'posted' AND s.doc_date >= v_from_ts AND s.doc_date < v_to_ts
    -- returns
    UNION ALL
    SELECT (r.doc_date AT TIME ZONE 'Asia/Tashkent')::date, 'revenue', 'returns', NULL, -r.subtotal
    FROM public.prod_sale_returns r
    WHERE r.company_id = v_company_id AND r.status = 'posted' AND r.doc_date >= v_from_ts AND r.doc_date < v_to_ts
    UNION ALL
    SELECT (r.doc_date AT TIME ZONE 'Asia/Tashkent')::date, 'cogs', 'returns_restocked', NULL, -(r.cost_total - r.loss_cost)
    FROM public.prod_sale_returns r
    WHERE r.company_id = v_company_id AND r.status = 'posted' AND r.doc_date >= v_from_ts AND r.doc_date < v_to_ts
    UNION ALL
    SELECT (r.doc_date AT TIME ZONE 'Asia/Tashkent')::date, 'writeoffs', 'return_loss', NULL, r.loss_cost
    FROM public.prod_sale_returns r
    WHERE r.company_id = v_company_id AND r.status = 'posted' AND r.loss_cost <> 0
      AND r.doc_date >= v_from_ts AND r.doc_date < v_to_ts
    -- write-offs (by reason)
    UNION ALL
    SELECT (w.doc_date AT TIME ZONE 'Asia/Tashkent')::date, 'writeoffs', 'writeoff', w.reason, w.total_cost
    FROM public.prod_writeoffs w
    WHERE w.company_id = v_company_id AND w.status = 'posted' AND w.doc_date >= v_from_ts AND w.doc_date < v_to_ts
    -- stock counts
    UNION ALL
    SELECT (c.doc_date AT TIME ZONE 'Asia/Tashkent')::date, 'writeoffs', 'count_shortage', NULL, c.shortage_value
    FROM public.prod_stock_counts c
    WHERE c.company_id = v_company_id AND c.status = 'posted' AND c.shortage_value <> 0
      AND c.doc_date >= v_from_ts AND c.doc_date < v_to_ts
    UNION ALL
    SELECT (c.doc_date AT TIME ZONE 'Asia/Tashkent')::date, 'writeoffs', 'count_surplus', NULL, -c.surplus_value
    FROM public.prod_stock_counts c
    WHERE c.company_id = v_company_id AND c.status = 'posted' AND c.surplus_value <> 0
      AND c.doc_date >= v_from_ts AND c.doc_date < v_to_ts
    -- processing result (source cost - recovery value)
    UNION ALL
    SELECT (p.doc_date AT TIME ZONE 'Asia/Tashkent')::date, 'production_losses', 'processing', NULL,
           p.processing_cost - p.recovery_cost
    FROM public.prod_processings p
    WHERE p.company_id = v_company_id AND p.status = 'posted' AND p.doc_date >= v_from_ts AND p.doc_date < v_to_ts
    -- separation loss (memo: absorbed into the cream / skim cost)
    UNION ALL
    SELECT (sp.doc_date AT TIME ZONE 'Asia/Tashkent')::date, 'memo_separation', 'separation', NULL,
           round(sp.milk_cost * sp.loss_qty / sp.milk_qty, 2)
    FROM public.prod_separations sp
    WHERE sp.company_id = v_company_id AND sp.status = 'posted' AND sp.loss_qty > 0
      AND sp.doc_date >= v_from_ts AND sp.doc_date < v_to_ts
    -- price variance of consumed stock
    UNION ALL
    SELECT (pc.doc_date AT TIME ZONE 'Asia/Tashkent')::date, 'price_variance', 'price_correction', NULL, pc.consumed_variance
    FROM public.prod_price_corrections pc
    WHERE pc.company_id = v_company_id AND pc.status = 'posted' AND pc.consumed_variance <> 0
      AND pc.doc_date >= v_from_ts AND pc.doc_date < v_to_ts
    -- overhead pools, spread evenly over the days of their month
    UNION ALL
    SELECT dy.d, 'overhead', cp.category, NULL,
           cp.amount / extract(day FROM (cp.period + interval '1 month' - interval '1 day'))
    FROM public.prod_cost_pools cp
    JOIN days dy ON date_trunc('month', dy.d)::date = cp.period
    WHERE cp.company_id = v_company_id AND cp.status = 'posted'
    -- other expenses: cash orders out + supply expenses, minus pooled categories
    UNION ALL
    SELECT (co.doc_date AT TIME ZONE 'Asia/Tashkent')::date, 'other_expenses', 'cash_order', co.category_id::text, co.amount
    FROM public.prod_cash_orders co
    WHERE co.company_id = v_company_id AND co.direction = 'out' AND co.status = 'posted'
      AND co.category_id IS NOT NULL -- 23.11 (#2): no category = withdrawal / loan, not an expense
      AND co.doc_date >= v_from_ts AND co.doc_date < v_to_ts
      AND NOT EXISTS (SELECT 1 FROM pooled pl
                      WHERE pl.expense_category_id = co.category_id
                        AND pl.period = date_trunc('month', co.doc_date AT TIME ZONE 'Asia/Tashkent')::date)
    UNION ALL
    SELECT sm.move_date, 'other_expenses', 'supply_expense', sm.expense_category_id::text, sm.amount
    FROM public.supply_cash_moves sm
    WHERE sm.company_id = v_company_id AND sm.kind = 'expense' AND sm.status = 'posted'
      AND sm.move_date BETWEEN p_from AND p_to
      AND NOT EXISTS (SELECT 1 FROM pooled pl
                      WHERE pl.expense_category_id = sm.expense_category_id
                        AND pl.period = date_trunc('month', sm.move_date)::date)
  ),
  evb AS (
    SELECT dy.b, ev.metric, ev.kind, ev.ref, ev.amount
    FROM ev JOIN days dy ON dy.d = ev.d
  ),
  agg AS (
    SELECT bk.b, bk.bfrom, bk.bto,
      round(COALESCE(sum(e.amount) FILTER (WHERE e.metric = 'revenue'), 0), 2) AS revenue,
      round(COALESCE(sum(e.amount) FILTER (WHERE e.metric = 'cogs'), 0), 2) AS cogs,
      round(COALESCE(sum(e.amount) FILTER (WHERE e.metric = 'writeoffs'), 0), 2) AS writeoffs,
      round(COALESCE(sum(e.amount) FILTER (WHERE e.metric = 'production_losses'), 0), 2) AS production_losses,
      round(COALESCE(sum(e.amount) FILTER (WHERE e.metric = 'price_variance'), 0), 2) AS price_variance,
      round(COALESCE(sum(e.amount) FILTER (WHERE e.metric = 'overhead'), 0), 2) AS overhead,
      round(COALESCE(sum(e.amount) FILTER (WHERE e.metric = 'other_expenses'), 0), 2) AS other_expenses,
      round(COALESCE(sum(e.amount) FILTER (WHERE e.metric = 'memo_separation'), 0), 2) AS separation_loss_value
    FROM buckets bk
    LEFT JOIN evb e ON e.b = bk.b
    GROUP BY bk.b, bk.bfrom, bk.bto
  ),
  tot AS (
    SELECT
      COALESCE(sum(revenue), 0) AS revenue, COALESCE(sum(cogs), 0) AS cogs,
      COALESCE(sum(writeoffs), 0) AS writeoffs, COALESCE(sum(production_losses), 0) AS production_losses,
      COALESCE(sum(price_variance), 0) AS price_variance, COALESCE(sum(overhead), 0) AS overhead,
      COALESCE(sum(other_expenses), 0) AS other_expenses, COALESCE(sum(separation_loss_value), 0) AS separation_loss_value
    FROM agg
  ),
  det AS (
    SELECT e.metric, e.kind, e.ref,
           CASE
             WHEN e.metric = 'other_expenses' AND e.ref IS NOT NULL THEN
               (SELECT ec.name FROM public.expense_categories ec
                WHERE ec.id = e.ref::uuid AND ec.company_id = v_company_id)
           END AS name,
           round(sum(e.amount), 2) AS amount
    FROM evb e
    WHERE e.metric <> 'memo_separation'
    GROUP BY e.metric, e.kind, e.ref
  )
  SELECT jsonb_build_object(
    'from', p_from, 'to', p_to, 'group', v_group, 'currency', 'UZS', 'vat_payer', COALESCE(v_vat, false),
    'rows', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'period', a.b, 'from', a.bfrom, 'to', a.bto,
        'revenue', a.revenue, 'cogs', a.cogs, 'gross_profit', a.revenue - a.cogs,
        'writeoffs', a.writeoffs, 'production_losses', a.production_losses,
        'price_variance', a.price_variance, 'overhead', a.overhead, 'other_expenses', a.other_expenses,
        'operating_profit', a.revenue - a.cogs - a.writeoffs - a.production_losses - a.price_variance
                            - a.overhead - a.other_expenses,
        'separation_loss_value', a.separation_loss_value
      ) ORDER BY a.b)
      FROM agg a), '[]'::jsonb),
    'total', (
      SELECT jsonb_build_object(
        'revenue', t.revenue, 'cogs', t.cogs, 'gross_profit', t.revenue - t.cogs,
        'writeoffs', t.writeoffs, 'production_losses', t.production_losses,
        'price_variance', t.price_variance, 'overhead', t.overhead, 'other_expenses', t.other_expenses,
        'operating_profit', t.revenue - t.cogs - t.writeoffs - t.production_losses - t.price_variance
                            - t.overhead - t.other_expenses,
        'separation_loss_value', t.separation_loss_value,
        'detail', (
          SELECT jsonb_object_agg(m.metric, COALESCE((
            SELECT jsonb_agg(jsonb_build_object('kind', d2.kind, 'ref', d2.ref, 'name', d2.name, 'amount', d2.amount)
                             ORDER BY d2.kind, d2.ref NULLS FIRST)
            FROM det d2 WHERE d2.metric = m.metric), '[]'::jsonb))
          FROM unnest(ARRAY['revenue', 'cogs', 'writeoffs', 'production_losses', 'price_variance',
                            'overhead', 'other_expenses']) AS m(metric)
        )
      )
      FROM tot t)
  ) INTO v_result;

  RETURN v_result;
END;
$function$;

CREATE OR REPLACE FUNCTION public.prod_post_stock_count(p_id uuid, p_ctl jsonb DEFAULT NULL::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_user_name text;
  v_doc record;
  v_item_ids uuid[];
  v_line record;
  v_stock record;
  v_q record;
  v_diff numeric;
  v_res jsonb;
  v_cost numeric;
  v_unit numeric;
  v_dv numeric;
  v_short numeric := 0;
  v_surplus numeric := 0;
  v_biz date;
  v_ctl jsonb;
  v_saved timestamptz;
  v_ref numeric;
  v_staff boolean := COALESCE(public.prod_ctl_role(), '') NOT IN ('owner', 'admin');
BEGIN
  PERFORM public.assert_business_type('production');
  IF NOT public.has_permission('prod_stock') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  IF p_id IS NULL OR (p_ctl IS NOT NULL AND jsonb_typeof(p_ctl) NOT IN ('object', 'null')) THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  SELECT id, number, status, warehouse_id, doc_date INTO v_doc
  FROM public.prod_stock_counts
  WHERE id = p_id AND company_id = v_company_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not_found';
  END IF;
  IF v_doc.status = 'cancelled' THEN
    RAISE EXCEPTION 'already_cancelled';
  END IF;
  IF v_doc.status <> 'draft' THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  v_biz := public.prod_biz_date(v_doc.doc_date);
  v_ctl := public.prod_ctl_ctx(p_ctl, v_biz, 'prod_stock_counts');
  PERFORM public.prod_assert_date(v_company_id, v_biz, 'create', v_ctl, 'prod_stock_counts', p_id);

  PERFORM public.prod_require_warehouse(v_company_id, v_doc.warehouse_id);

  SELECT array_agg(item_id ORDER BY item_id) INTO v_item_ids
  FROM public.prod_stock_count_items
  WHERE count_id = p_id AND company_id = v_company_id;
  IF v_item_ids IS NULL THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  PERFORM public.prod_lock_items_share(v_company_id, v_item_ids);
  PERFORM public.prod_lock_stock(v_company_id, v_doc.warehouse_id, v_item_ids);

  -- Audit 20.11 (#10): stock moved after the count was saved (e.g. a later
  -- write-off) - posting would silently undo it. The count must be re-checked
  -- and saved again first.
  SELECT updated_at INTO v_saved FROM public.prod_stock_counts WHERE id = p_id AND company_id = v_company_id;
  IF EXISTS (
    SELECT 1 FROM public.prod_stock_movements m
    WHERE m.company_id = v_company_id AND m.warehouse_id = v_doc.warehouse_id
      AND m.item_id = ANY (v_item_ids) AND m.created_at > v_saved
  ) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'count_stale';
  END IF;

  -- 23.11 (#3): the count is compared with the CURRENT stock; that equals
  -- the stock as of the count date only if no movement of these items in
  -- this warehouse belongs to a document dated after it. Otherwise the
  -- count must be re-dated (and re-checked).
  IF EXISTS (
    SELECT 1 FROM public.prod_stock_movements m
    WHERE m.company_id = v_company_id AND m.warehouse_id = v_doc.warehouse_id
      AND m.item_id = ANY (v_item_ids)
      AND COALESCE(public.prod_mv_doc_ts(v_company_id, m.doc_type, m.doc_id), m.created_at) > v_doc.doc_date
  ) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'count_moves_after_date';
  END IF;

  -- Pass 1: snapshot every line, post shortages.
  FOR v_line IN
    SELECT id, item_id, counted_qty, unit_cost
    FROM public.prod_stock_count_items
    WHERE count_id = p_id AND company_id = v_company_id
    ORDER BY item_id
  LOOP
    SELECT * INTO v_stock FROM public.prod_current_stock(v_company_id, v_doc.warehouse_id, v_line.item_id);
    v_diff := v_line.counted_qty - v_stock.qty;

    IF v_diff < 0 THEN
      v_res := public.prod_consume(v_company_id, v_doc.warehouse_id, v_line.item_id, -v_diff,
                                   'stock_count', p_id, NULL, 'any', v_ctl);
      v_cost := (v_res->>'cost')::numeric;
      v_unit := round(v_cost / -v_diff, 2);
      v_dv := -v_cost;
      v_short := v_short + v_cost;
    ELSE
      -- 23.11 (#4): reference cost = current average, else the item's last
      -- lot cost (this warehouse first), else its standard cost. Staff are
      -- capped at it; owner / admin may set a cost, but not 0 / negative.
      v_ref := CASE WHEN v_stock.qty > 0 THEN v_stock.avg_cost END;
      IF v_ref IS NULL THEN
        SELECT l.unit_cost INTO v_ref
        FROM public.prod_lots l
        WHERE l.company_id = v_company_id AND l.item_id = v_line.item_id
        ORDER BY (l.warehouse_id = v_doc.warehouse_id) DESC, l.received_at DESC, l.created_at DESC
        LIMIT 1;
      END IF;
      IF v_ref IS NULL THEN
        SELECT it.standard_cost INTO v_ref FROM public.prod_items it
        WHERE it.id = v_line.item_id AND it.company_id = v_company_id;
      END IF;
      IF v_staff THEN
        v_unit := LEAST(COALESCE(v_line.unit_cost, v_ref, 0), COALESCE(v_ref, 0));
      ELSE
        IF v_diff > 0 AND v_line.unit_cost IS NOT NULL AND v_line.unit_cost <= 0 THEN
          RAISE EXCEPTION 'invalid_input' USING DETAIL = 'count_unit_cost';
        END IF;
        v_unit := COALESCE(v_line.unit_cost, v_ref, 0);
      END IF;
      v_dv := round(v_diff * v_unit, 2);
      v_surplus := v_surplus + v_dv;
    END IF;

    IF v_short >= 1e12 OR v_surplus >= 1e12 OR abs(v_dv) >= 1e12 THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;

    UPDATE public.prod_stock_count_items
    SET system_qty = v_stock.qty,
        diff_qty = v_diff,
        unit_cost = v_unit,
        diff_value = v_dv
    WHERE id = v_line.id AND company_id = v_company_id;
  END LOOP;

  -- Pass 2: surplus lots (takes 'prod_lot_no', always last).
  FOR v_line IN
    SELECT id, item_id, diff_qty, unit_cost
    FROM public.prod_stock_count_items
    WHERE count_id = p_id AND company_id = v_company_id AND diff_qty > 0
    ORDER BY item_id
  LOOP
    SELECT * INTO v_q FROM public.prod_stock_quality_at(v_company_id, v_doc.warehouse_id, v_line.item_id);
    PERFORM public.prod_add_lot(
      v_company_id, v_doc.warehouse_id, v_line.item_id, v_line.diff_qty, v_line.unit_cost,
      v_q.avg_fat, v_q.avg_protein, NULL, 'stock_count', p_id, NULL,
      public.prod_lot_expiry(v_company_id, v_line.item_id, v_doc.doc_date),
      v_doc.doc_date, NULL
    );
  END LOOP;

  SELECT full_name INTO v_user_name FROM public.users WHERE id = auth.uid();

  UPDATE public.prod_stock_counts
  SET status = 'posted',
      shortage_value = v_short,
      surplus_value = v_surplus,
      posted_at = now(),
      posted_by = auth.uid(),
      posted_by_name = v_user_name,
      updated_at = now()
  WHERE id = p_id AND company_id = v_company_id;

  RETURN jsonb_build_object(
    'id', p_id, 'number', v_doc.number, 'shortage_value', v_short, 'surplus_value', v_surplus
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.prod_create_opening(p_data jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_user_name text;
  v_doc_date timestamptz;
  v_wh uuid;
  v_note text;
  v_line jsonb;
  v_item_ids uuid[] := '{}';
  v_qtys numeric[] := '{}';
  v_costs numeric[] := '{}';
  v_fats numeric[] := '{}';
  v_pros numeric[] := '{}';
  v_exps date[] := '{}';
  v_sups uuid[] := '{}';
  v_item_id uuid;
  v_qty numeric;
  v_cost numeric;
  v_fat numeric;
  v_pro numeric;
  v_line_total numeric;
  v_total numeric := 0;
  v_lot uuid;
  v_id uuid;
  v_number integer;
  i integer;
BEGIN
  PERFORM public.assert_business_type('production');
  IF NOT public.has_permission('prod_stock') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  IF p_data IS NULL OR jsonb_typeof(p_data) <> 'object' THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  v_doc_date := COALESCE(public.prod_jts(p_data, 'doc_date'), now());
  v_wh := public.prod_juuid(p_data, 'warehouse_id');
  v_note := public.prod_jtext(p_data, 'note', 500);
  v_id := gen_random_uuid();

  PERFORM public.prod_require_warehouse(v_company_id, v_wh);

  IF jsonb_typeof(p_data->'items') IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;
  IF jsonb_array_length(p_data->'items') NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  FOR v_line IN SELECT * FROM jsonb_array_elements(p_data->'items')
  LOOP
    v_item_id := public.prod_juuid(v_line, 'item_id');
    v_qty := public.prod_jnum(v_line, 'qty', 3);
    v_cost := public.prod_jnum(v_line, 'unit_cost', 2);
    v_fat := public.prod_jnum(v_line, 'fat_pct', 3);
    v_pro := public.prod_jnum(v_line, 'protein_pct', 3);
    IF v_item_id IS NULL OR v_qty IS NULL OR v_qty <= 0
       OR v_cost IS NULL OR v_cost < 0
       OR (v_fat IS NOT NULL AND v_fat NOT BETWEEN 0 AND 100)
       OR (v_pro IS NOT NULL AND v_pro NOT BETWEEN 0 AND 100) THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;
    v_line_total := round(v_qty * v_cost, 2);
    v_total := v_total + v_line_total;
    IF v_line_total >= 1e12 OR v_total >= 1e12 THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;
    v_item_ids := v_item_ids || v_item_id;
    v_qtys := v_qtys || v_qty;
    v_costs := v_costs || v_cost;
    v_fats := array_append(v_fats, v_fat);
    v_pros := array_append(v_pros, v_pro);
    v_exps := array_append(v_exps, public.prod_jdate(v_line, 'expiry_date'));
    v_sups := array_append(v_sups, public.prod_juuid(v_line, 'supplier_id'));
  END LOOP;

  IF (SELECT count(*) FROM public.prod_items
      WHERE company_id = v_company_id AND id IN (SELECT DISTINCT unnest(v_item_ids)))
     <> (SELECT count(DISTINCT x) FROM unnest(v_item_ids) AS t(x)) THEN
    RAISE EXCEPTION 'not_found';
  END IF;
  IF (SELECT count(*) FROM public.prod_suppliers
      WHERE company_id = v_company_id AND id IN (SELECT DISTINCT x FROM unnest(v_sups) AS t(x) WHERE x IS NOT NULL))
     <> (SELECT count(DISTINCT x) FROM unnest(v_sups) AS t(x) WHERE x IS NOT NULL) THEN
    RAISE EXCEPTION 'not_found';
  END IF;

  -- 23.11 (#11, #4): no deactivated items; staff only for items without any
  -- history in this warehouse (else a count / receipt is the right document).
  PERFORM public.prod_assert_items_active(v_company_id, v_item_ids);
  IF COALESCE(public.prod_ctl_role(), '') NOT IN ('owner', 'admin') AND (
       EXISTS (SELECT 1 FROM public.prod_lots l
               WHERE l.company_id = v_company_id AND l.warehouse_id = v_wh AND l.item_id = ANY (v_item_ids))
    OR EXISTS (SELECT 1 FROM public.prod_stock_movements m
               WHERE m.company_id = v_company_id AND m.warehouse_id = v_wh AND m.item_id = ANY (v_item_ids))
  ) THEN
    RAISE EXCEPTION 'forbidden' USING DETAIL = 'opening_has_history';
  END IF;

  PERFORM public.prod_assert_date(v_company_id, public.prod_biz_date(v_doc_date), 'create',
                                  p_data, 'prod_openings', v_id);

  PERFORM public.prod_lock_items_share(v_company_id, v_item_ids);

  PERFORM pg_advisory_xact_lock(hashtextextended('prod_opening_no:' || v_company_id::text, 0));
  SELECT COALESCE(max(number), 0) + 1 INTO v_number
  FROM public.prod_openings WHERE company_id = v_company_id;

  SELECT full_name INTO v_user_name FROM public.users WHERE id = auth.uid();

  INSERT INTO public.prod_openings (
    id, company_id, number, doc_date, warehouse_id, note, total, status, created_by, created_by_name
  ) VALUES (
    v_id, v_company_id, v_number, v_doc_date, v_wh, v_note, v_total, 'posted', auth.uid(), v_user_name
  );

  FOR i IN 1 .. cardinality(v_item_ids)
  LOOP
    v_lot := public.prod_add_lot(
      v_company_id, v_wh, v_item_ids[i], v_qtys[i], v_costs[i],
      v_fats[i], v_pros[i], v_sups[i], 'opening_balance', v_id, NULL,
      COALESCE(v_exps[i], public.prod_lot_expiry(v_company_id, v_item_ids[i], v_doc_date)),
      v_doc_date, NULL
    );
    INSERT INTO public.prod_opening_items (
      company_id, opening_id, item_id, lot_id, sort_order, qty, unit_cost, total,
      fat_pct, protein_pct, expiry_date, supplier_id
    ) VALUES (
      v_company_id, v_id, v_item_ids[i], v_lot, i - 1, v_qtys[i], v_costs[i], round(v_qtys[i] * v_costs[i], 2),
      v_fats[i], v_pros[i], (SELECT expiry_date FROM public.prod_lots WHERE id = v_lot), v_sups[i]
    );
  END LOOP;

  RETURN jsonb_build_object('id', v_id, 'number', v_number, 'total', v_total);
END;
$function$;

-- #5 releasing a lab-blocked lot needs prod_lab (or owner / admin); every
--    hold change is written to prod_audit_log.
CREATE OR REPLACE FUNCTION public.prod_set_lot_hold(p_lot_id uuid, p_status text, p_reason text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_lot record;
  v_reason text;
BEGIN
  PERFORM public.assert_business_type('production');
  IF NOT public.has_permission('prod_stock') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  v_reason := NULLIF(btrim(p_reason), '');
  IF p_lot_id IS NULL OR p_status IS NULL OR p_status NOT IN ('free', 'hold', 'blocked')
     OR (v_reason IS NOT NULL AND length(v_reason) > 500) THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  SELECT l.warehouse_id, l.item_id, l.hold_status, l.hold_reason INTO v_lot
  FROM public.prod_lots l
  WHERE l.id = p_lot_id AND l.company_id = v_company_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not_found';
  END IF;

  IF v_lot.hold_status = 'blocked' AND p_status <> 'blocked'
     AND NOT public.has_permission('prod_lab')
     AND COALESCE(public.prod_ctl_role(), '') NOT IN ('owner', 'admin') THEN
    RAISE EXCEPTION 'forbidden' USING DETAIL = 'lot_blocked_release';
  END IF;

  PERFORM public.prod_lock_stock(v_company_id, v_lot.warehouse_id, ARRAY[v_lot.item_id]);

  UPDATE public.prod_lots
  SET hold_status = p_status,
      hold_reason = CASE WHEN p_status = 'free' THEN NULL ELSE v_reason END,
      hold_at = now(),
      hold_by = auth.uid()
  WHERE id = p_lot_id AND company_id = v_company_id;

  PERFORM public.prod_audit_write(v_company_id, 'prod_lots', p_lot_id, 'update',
    jsonb_build_object('hold_status', v_lot.hold_status, 'hold_reason', v_lot.hold_reason),
    jsonb_build_object('hold_status', p_status, 'hold_reason', CASE WHEN p_status = 'free' THEN NULL ELSE v_reason END),
    NULL, v_reason);
END;
$function$;

CREATE OR REPLACE FUNCTION public.prod_create_sale(p_data jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_user_name text;
  v_doc_date timestamptz;
  v_biz date;
  v_customer_id uuid;
  v_cust record;
  v_wh uuid;
  v_sale_list uuid;
  v_cust_list uuid;
  v_def_list uuid;
  v_list_active boolean;
  v_vat_rate numeric;
  v_vehicle text;
  v_driver text;
  v_note text;
  v_enforce boolean;
  v_line jsonb;
  v_item_ids uuid[] := '{}';
  v_qtys numeric[] := '{}';
  v_prices numeric[] := '{}';
  v_discs numeric[] := '{}';
  v_sources text[] := '{}';
  v_amounts numeric[] := '{}';
  v_vats numeric[] := '{}';
  v_picks jsonb[] := '{}';
  v_costs numeric[] := '{}';
  v_lots jsonb[] := '{}';
  v_item_id uuid;
  v_qty numeric;
  v_price numeric;
  v_disc numeric;
  v_source text;
  v_amount numeric;
  v_vat numeric;
  v_subtotal numeric := 0;
  v_vat_total numeric := 0;
  v_total numeric;
  v_cost_total numeric := 0;
  v_res jsonb;
  v_balance numeric;
  v_warning jsonb;
  v_due date;
  v_ctl jsonb;
  v_deviation boolean := false;
  v_id uuid;
  v_number integer;
  i integer;
  -- migration 21 (orders)
  v_order_id uuid;
  v_oi uuid;
  v_oi_ids uuid[] := '{}';
  v_ord record;
  v_order_status text;
  v_over jsonb := '[]'::jsonb;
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

  v_doc_date := COALESCE(public.prod_jts(p_data, 'doc_date'), now());
  v_biz := public.prod_biz_date(v_doc_date);
  v_customer_id := public.prod_juuid(p_data, 'customer_id');
  v_wh := public.prod_juuid(p_data, 'warehouse_id');
  v_sale_list := public.prod_juuid(p_data, 'price_list_id');
  v_vat_rate := COALESCE(public.prod_jnum(p_data, 'vat_rate', 2), 0);
  v_vehicle := public.prod_jtext(p_data, 'vehicle_no', 30);
  v_driver := public.prod_jtext(p_data, 'driver', 100);
  v_note := public.prod_jtext(p_data, 'note', 500);
  v_enforce := COALESCE(public.prod_jbool(p_data, 'enforce_credit_limit'), false);
  v_order_id := public.prod_juuid(p_data, 'order_id');
  v_id := gen_random_uuid();
  v_ctl := public.prod_ctl_ctx(p_data, v_biz, 'prod_sales');

  IF v_customer_id IS NULL OR v_wh IS NULL OR v_vat_rate NOT BETWEEN 0 AND 100 THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;
  -- 23.11 (#16): only a VAT-payer firm charges VAT.
  IF v_vat_rate > 0 AND NOT COALESCE((public.prod_acct_settings(v_company_id)).vat_payer, false) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'vat_not_payer';
  END IF;

  IF jsonb_typeof(p_data->'items') IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;
  IF jsonb_array_length(p_data->'items') NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  PERFORM public.prod_assert_date(v_company_id, v_biz, 'create', p_data, 'prod_sales', v_id);

  -- Customer row lock first (see header "Credit limit" / lock order).
  SELECT c.name, c.is_active, c.price_list_id, c.credit_limit, c.payment_terms_days INTO v_cust
  FROM public.prod_customers c
  WHERE c.id = v_customer_id AND c.company_id = v_company_id
  FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not_found';
  END IF;
  IF NOT v_cust.is_active THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  PERFORM public.prod_require_warehouse(v_company_id, v_wh);

  -- Price lists of the resolution chain (inactive lists are skipped).
  IF v_sale_list IS NOT NULL THEN
    SELECT is_active INTO v_list_active
    FROM public.prod_price_lists WHERE id = v_sale_list AND company_id = v_company_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'not_found';
    END IF;
    IF NOT v_list_active THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;
  END IF;
  SELECT id INTO v_cust_list
  FROM public.prod_price_lists
  WHERE id = v_cust.price_list_id AND company_id = v_company_id AND is_active;
  SELECT id INTO v_def_list
  FROM public.prod_price_lists
  WHERE company_id = v_company_id AND is_default AND is_active;

  FOR v_line IN SELECT * FROM jsonb_array_elements(p_data->'items')
  LOOP
    v_item_id := public.prod_juuid(v_line, 'item_id');
    v_qty := public.prod_jnum(v_line, 'qty', 3);
    v_price := public.prod_jnum(v_line, 'price', 2);
    v_disc := COALESCE(public.prod_jnum(v_line, 'discount_pct', 2), 0);
    IF v_item_id IS NULL OR v_qty IS NULL OR v_qty <= 0
       OR (v_price IS NOT NULL AND v_price < 0)
       OR v_disc NOT BETWEEN 0 AND 100 THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;
    v_oi := public.prod_juuid(v_line, 'order_item_id');
    IF v_oi IS NOT NULL AND v_order_id IS NULL THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'order_id';
    END IF;
    v_oi_ids := array_append(v_oi_ids, v_oi);
    v_item_ids := v_item_ids || v_item_id;
    v_qtys := v_qtys || v_qty;
    v_prices := array_append(v_prices, v_price);
    v_discs := v_discs || v_disc;
    v_picks := array_append(v_picks, v_line->'lots');
  END LOOP;

  IF (SELECT count(*) FROM public.prod_items
      WHERE company_id = v_company_id AND id IN (SELECT DISTINCT unnest(v_item_ids)))
     <> (SELECT count(DISTINCT x) FROM unnest(v_item_ids) AS t(x)) THEN
    RAISE EXCEPTION 'not_found';
  END IF;
  PERFORM public.prod_assert_items_active(v_company_id, v_item_ids); -- 23.11 (#11)

  -- Prices + amounts (server-side; see 15 header "Pricing").
  FOR i IN 1 .. cardinality(v_item_ids)
  LOOP
    v_price := v_prices[i];
    v_source := 'manual';
    IF v_price IS NULL AND v_sale_list IS NOT NULL THEN
      SELECT price INTO v_price FROM public.prod_price_list_items
      WHERE price_list_id = v_sale_list AND company_id = v_company_id AND item_id = v_item_ids[i];
      v_source := 'sale_list';
    END IF;
    IF v_price IS NULL AND v_cust_list IS NOT NULL THEN
      SELECT price INTO v_price FROM public.prod_price_list_items
      WHERE price_list_id = v_cust_list AND company_id = v_company_id AND item_id = v_item_ids[i];
      v_source := 'customer_list';
    END IF;
    IF v_price IS NULL AND v_def_list IS NOT NULL THEN
      SELECT price INTO v_price FROM public.prod_price_list_items
      WHERE price_list_id = v_def_list AND company_id = v_company_id AND item_id = v_item_ids[i];
      v_source := 'default_list';
    END IF;
    IF v_price IS NULL THEN
      SELECT sale_price INTO v_price FROM public.prod_items
      WHERE id = v_item_ids[i] AND company_id = v_company_id;
      v_source := 'item';
    END IF;
    IF v_price IS NULL THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'no_price';
    END IF;

    v_amount := round(v_qtys[i] * v_price * (1 - v_discs[i] / 100), 2);
    v_vat := round(v_amount * v_vat_rate / 100, 2);
    v_subtotal := v_subtotal + v_amount;
    v_vat_total := v_vat_total + v_vat;
    IF v_amount + v_vat >= 1e12 OR v_subtotal + v_vat_total >= 1e12 THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;
    v_prices[i] := v_price;
    v_sources := v_sources || v_source;
    v_amounts := v_amounts || v_amount;
    v_vats := v_vats || v_vat;
  END LOOP;
  v_total := v_subtotal + v_vat_total;

  -- Credit limit (under the customer row lock).
  v_balance := public.prod_customer_balance(v_company_id, v_customer_id);
  IF v_cust.credit_limit IS NOT NULL AND v_balance + v_total > v_cust.credit_limit THEN
    -- 23.11 (#6): NULL = unlimited, 0 = no credit (staff blocked).
    IF v_enforce OR COALESCE(public.prod_ctl_role(), '') NOT IN ('owner', 'admin') THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'credit_limit';
    END IF;
    v_warning := jsonb_build_object('limit', v_cust.credit_limit, 'balance_before', v_balance,
                                    'balance_after', v_balance + v_total);
  END IF;

  IF v_cust.payment_terms_days IS NOT NULL THEN
    v_due := (v_doc_date AT TIME ZONE 'Asia/Tashkent')::date + v_cust.payment_terms_days;
  END IF;

  -- Stock: all keys first (one warehouse, ascending item id), then consume.
  PERFORM public.prod_lock_stock(v_company_id, v_wh, v_item_ids);

  FOR i IN 1 .. cardinality(v_item_ids)
  LOOP
    v_res := public.prod_consume(v_company_id, v_wh, v_item_ids[i], v_qtys[i],
                                 'sale', v_id, v_picks[i], 'strict', v_ctl);
    v_costs := v_costs || (v_res->>'cost')::numeric;
    v_lots := array_append(v_lots, v_res->'lots');
    v_cost_total := v_cost_total + (v_res->>'cost')::numeric;
    v_deviation := v_deviation OR COALESCE((v_res->>'deviation')::boolean, false);
    IF v_cost_total >= 1e12 THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;
    -- Audit 20.11 (#6): staff cannot sell a line below its lot cost.
    IF v_amounts[i] < (v_res->>'cost')::numeric AND COALESCE(public.prod_ctl_role(), '') NOT IN ('owner', 'admin') THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'price_below_cost';
    END IF;
  END LOOP;

  PERFORM pg_advisory_xact_lock(hashtextextended('prod_sale_no:' || v_company_id::text, 0));
  SELECT COALESCE(max(number), 0) + 1 INTO v_number
  FROM public.prod_sales WHERE company_id = v_company_id;

  SELECT full_name INTO v_user_name FROM public.users WHERE id = auth.uid();

  -- Order link (migration 21): the order row is the LAST lock of this RPC
  -- (after stock keys and 'prod_sale_no'); validated only under it.
  IF v_order_id IS NOT NULL THEN
    SELECT o.id, o.status, o.customer_id INTO v_ord
    FROM public.prod_sales_orders o
    WHERE o.id = v_order_id AND o.company_id = v_company_id
    FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'not_found';
    END IF;
    IF v_ord.status NOT IN ('confirmed', 'partial', 'fulfilled') THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'order_status';
    END IF;
    IF v_ord.customer_id <> v_customer_id THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'order_customer';
    END IF;
    FOR i IN 1 .. cardinality(v_item_ids)
    LOOP
      IF v_oi_ids[i] IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM public.prod_sales_order_items oi
        WHERE oi.id = v_oi_ids[i] AND oi.company_id = v_company_id
          AND oi.order_id = v_order_id AND oi.item_id = v_item_ids[i]
      ) THEN
        RAISE EXCEPTION 'invalid_input' USING DETAIL = 'order_item';
      END IF;
    END LOOP;
  END IF;

  INSERT INTO public.prod_sales (
    id, company_id, number, doc_date, customer_id, customer_name, warehouse_id, price_list_id,
    due_date, vat_rate, subtotal, vat_amount, total, cost_total, margin,
    vehicle_no, driver, note, status, created_by, created_by_name, lot_pick_deviation, order_id
  ) VALUES (
    v_id, v_company_id, v_number, v_doc_date, v_customer_id, v_cust.name, v_wh,
    COALESCE(v_sale_list, v_cust_list, v_def_list),
    v_due, v_vat_rate, v_subtotal, v_vat_total, v_total, v_cost_total, v_subtotal - v_cost_total,
    v_vehicle, v_driver, v_note, 'posted', auth.uid(), v_user_name, v_deviation, v_order_id
  );

  FOR i IN 1 .. cardinality(v_item_ids)
  LOOP
    INSERT INTO public.prod_sale_items (
      company_id, sale_id, sort_order, item_id, unit, qty, price, discount_pct, price_source,
      amount, vat_amount, total, cost, unit_cost, lots, order_item_id
    ) VALUES (
      v_company_id, v_id, i - 1, v_item_ids[i],
      (SELECT it.unit FROM public.prod_items it WHERE it.id = v_item_ids[i] AND it.company_id = v_company_id),
      v_qtys[i], v_prices[i], v_discs[i], v_sources[i],
      v_amounts[i], v_vats[i], v_amounts[i] + v_vats[i], v_costs[i], round(v_costs[i] / v_qtys[i], 2),
      COALESCE(v_lots[i], '[]'::jsonb), v_oi_ids[i]
    );
  END LOOP;

  IF v_order_id IS NOT NULL THEN
    v_order_status := public.prod_order_recompute(v_company_id, v_order_id);
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
             'order_item_id', oi.id, 'item_id', oi.item_id, 'qty', oi.qty,
             'delivered_qty', oi.delivered_qty, 'over_qty', oi.delivered_qty - oi.qty
           ) ORDER BY oi.sort_order, oi.id), '[]'::jsonb)
    INTO v_over
    FROM public.prod_sales_order_items oi
    WHERE oi.company_id = v_company_id AND oi.order_id = v_order_id
      AND oi.delivered_qty > oi.qty
      AND oi.id IN (SELECT DISTINCT x FROM unnest(v_oi_ids) AS t(x) WHERE x IS NOT NULL);
  END IF;

  RETURN jsonb_build_object(
    'id', v_id, 'number', v_number,
    'subtotal', v_subtotal, 'vat_amount', v_vat_total, 'total', v_total,
    'cost_total', v_cost_total, 'margin', v_subtotal - v_cost_total,
    'due_date', v_due,
    'credit_warning', v_warning
  ) || CASE WHEN v_order_id IS NULL THEN '{}'::jsonb ELSE jsonb_build_object(
    'order_id', v_order_id, 'order_status', v_order_status, 'order_over', v_over
  ) END;
END;
$function$;

CREATE OR REPLACE FUNCTION public.prod_save_order(p_id uuid, p_data jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_uid uuid := auth.uid();
  v_user_name text;
  v_old public.prod_sales_orders%ROWTYPE;
  v_id uuid;
  v_number integer;
  v_status text;
  v_in_status text;
  v_order_date date;
  v_delivery date;
  v_customer_id uuid;
  v_cust record;
  v_wh uuid;
  v_sale_list uuid;
  v_cust_list uuid;
  v_def_list uuid;
  v_list_active boolean;
  v_vat_rate numeric;
  v_note text;
  v_line jsonb;
  v_line_ids uuid[] := '{}';
  v_item_ids uuid[] := '{}';
  v_qtys numeric[] := '{}';
  v_prices numeric[] := '{}';
  v_discs numeric[] := '{}';
  v_sources text[] := '{}';
  v_amounts numeric[] := '{}';
  v_vats numeric[] := '{}';
  v_keep uuid[] := '{}';
  v_lid uuid;
  v_item_id uuid;
  v_qty numeric;
  v_price numeric;
  v_disc numeric;
  v_pr record;
  v_amount numeric;
  v_vat numeric;
  v_subtotal numeric := 0;
  v_vat_total numeric := 0;
  v_old_item uuid;
  i integer;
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

  v_customer_id := public.prod_juuid(p_data, 'customer_id');
  v_order_date := public.prod_jdate(p_data, 'order_date');
  v_delivery := public.prod_jdate(p_data, 'delivery_date');
  v_wh := public.prod_juuid(p_data, 'warehouse_id');
  v_sale_list := public.prod_juuid(p_data, 'price_list_id');
  v_vat_rate := COALESCE(public.prod_jnum(p_data, 'vat_rate', 2), 0);
  v_note := public.prod_jtext(p_data, 'note', 500);
  v_in_status := public.prod_jtext(p_data, 'status', 20);

  IF v_vat_rate > 0 AND NOT COALESCE((public.prod_acct_settings(v_company_id)).vat_payer, false) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'vat_not_payer'; -- 23.11 (#16)
  END IF;
  IF v_customer_id IS NULL OR v_vat_rate NOT BETWEEN 0 AND 100 THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;
  IF jsonb_typeof(p_data->'items') IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;
  IF jsonb_array_length(p_data->'items') NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  FOR v_line IN SELECT * FROM jsonb_array_elements(p_data->'items')
  LOOP
    IF jsonb_typeof(v_line) <> 'object' THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;
    v_lid := public.prod_juuid(v_line, 'id');
    v_item_id := public.prod_juuid(v_line, 'item_id');
    v_qty := public.prod_jnum(v_line, 'qty', 3);
    v_price := public.prod_jnum(v_line, 'price', 2);
    v_disc := COALESCE(public.prod_jnum(v_line, 'discount_pct', 2), 0);
    IF v_item_id IS NULL OR v_qty IS NULL OR v_qty <= 0
       OR (v_price IS NOT NULL AND v_price < 0)
       OR v_disc NOT BETWEEN 0 AND 100
       OR (v_lid IS NOT NULL AND v_lid = ANY (v_line_ids)) THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;
    v_line_ids := array_append(v_line_ids, v_lid);
    v_item_ids := v_item_ids || v_item_id;
    v_qtys := v_qtys || v_qty;
    v_prices := array_append(v_prices, v_price);
    v_discs := v_discs || v_disc;
  END LOOP;

  IF p_id IS NOT NULL THEN
    -- Row lock first (serialises with prod_set_order_status and with
    -- prod_create_sale, which takes this row before writing its lines).
    SELECT * INTO v_old FROM public.prod_sales_orders
    WHERE id = p_id AND company_id = v_company_id
    FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'not_found';
    END IF;
    IF v_old.status NOT IN ('draft', 'confirmed') OR EXISTS (
      SELECT 1 FROM public.prod_sales s
      WHERE s.company_id = v_company_id AND s.order_id = p_id AND s.status = 'posted'
    ) THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'order_locked';
    END IF;
    IF v_in_status IS NOT NULL AND v_in_status <> v_old.status THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'status';
    END IF;
    v_id := p_id;
    v_status := v_old.status;
    v_order_date := COALESCE(v_order_date, v_old.order_date);
  ELSE
    IF v_in_status IS NOT NULL AND v_in_status NOT IN ('draft', 'confirmed') THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'status';
    END IF;
    v_id := gen_random_uuid();
    v_status := COALESCE(v_in_status, 'draft');
    v_order_date := COALESCE(v_order_date, public.prod_biz_date(now()));
  END IF;

  IF v_delivery IS NULL OR v_delivery < v_order_date OR v_delivery > v_order_date + 366 THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'delivery_date';
  END IF;

  -- Dated-document guard of 17 (period lock / future / backdate), on create
  -- and when the order date changes.
  IF p_id IS NULL OR v_order_date <> v_old.order_date THEN
    PERFORM public.prod_assert_date(v_company_id, v_order_date, 'create', p_data, 'prod_sales_orders', v_id);
  END IF;

  SELECT c.name, c.is_active, c.price_list_id INTO v_cust
  FROM public.prod_customers c
  WHERE c.id = v_customer_id AND c.company_id = v_company_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not_found';
  END IF;
  IF NOT v_cust.is_active THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'customer';
  END IF;

  IF v_wh IS NOT NULL THEN
    PERFORM public.prod_require_warehouse(v_company_id, v_wh);
  END IF;

  IF v_sale_list IS NOT NULL THEN
    SELECT is_active INTO v_list_active
    FROM public.prod_price_lists WHERE id = v_sale_list AND company_id = v_company_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'not_found';
    END IF;
    IF NOT v_list_active THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;
  END IF;
  SELECT id INTO v_cust_list
  FROM public.prod_price_lists
  WHERE id = v_cust.price_list_id AND company_id = v_company_id AND is_active;
  SELECT id INTO v_def_list
  FROM public.prod_price_lists
  WHERE company_id = v_company_id AND is_default AND is_active;

  IF (SELECT count(*) FROM public.prod_items
      WHERE company_id = v_company_id AND is_active AND id IN (SELECT DISTINCT unnest(v_item_ids)))
     <> (SELECT count(DISTINCT x) FROM unnest(v_item_ids) AS t(x)) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'item';
  END IF;

  -- Existing line ids must be lines of THIS order.
  IF p_id IS NOT NULL AND (
       SELECT count(*) FROM public.prod_sales_order_items
       WHERE company_id = v_company_id AND order_id = p_id
         AND id IN (SELECT x FROM unnest(v_line_ids) AS t(x) WHERE x IS NOT NULL)
     ) <> (SELECT count(*) FROM unnest(v_line_ids) AS t(x) WHERE x IS NOT NULL) THEN
    RAISE EXCEPTION 'not_found';
  END IF;
  IF p_id IS NULL AND EXISTS (SELECT 1 FROM unnest(v_line_ids) AS t(x) WHERE x IS NOT NULL) THEN
    RAISE EXCEPTION 'not_found';
  END IF;

  -- Prices + amounts (server-side).
  FOR i IN 1 .. cardinality(v_item_ids)
  LOOP
    IF v_prices[i] IS NOT NULL THEN
      v_sources := v_sources || 'manual'::text;
    ELSE
      SELECT * INTO v_pr FROM public.prod_order_price(v_company_id, v_item_ids[i], v_sale_list, v_cust_list, v_def_list);
      IF v_pr.price IS NULL THEN
        RAISE EXCEPTION 'invalid_input' USING DETAIL = 'no_price';
      END IF;
      v_prices[i] := v_pr.price;
      v_sources := v_sources || v_pr.source;
    END IF;
    v_amount := round(v_qtys[i] * v_prices[i] * (1 - v_discs[i] / 100), 2);
    v_vat := round(v_amount * v_vat_rate / 100, 2);
    v_subtotal := v_subtotal + v_amount;
    v_vat_total := v_vat_total + v_vat;
    IF v_amount + v_vat >= 1e12 OR v_subtotal + v_vat_total >= 1e12 THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;
    v_amounts := v_amounts || v_amount;
    v_vats := v_vats || v_vat;
  END LOOP;

  SELECT full_name INTO v_user_name FROM public.users WHERE id = v_uid;

  IF p_id IS NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('prod_order_no:' || v_company_id::text, 0));
    SELECT COALESCE(max(number), 0) + 1 INTO v_number
    FROM public.prod_sales_orders WHERE company_id = v_company_id;

    INSERT INTO public.prod_sales_orders (
      id, company_id, number, order_date, delivery_date, customer_id, customer_name, warehouse_id,
      price_list_id, vat_rate, subtotal, vat_amount, total, note, status,
      created_by, created_by_name, updated_by, confirmed_at, confirmed_by
    ) VALUES (
      v_id, v_company_id, v_number, v_order_date, v_delivery, v_customer_id, v_cust.name, v_wh,
      v_sale_list, v_vat_rate, v_subtotal, v_vat_total, v_subtotal + v_vat_total, v_note, v_status,
      v_uid, v_user_name, v_uid,
      CASE WHEN v_status = 'confirmed' THEN now() END, CASE WHEN v_status = 'confirmed' THEN v_uid END
    );
  ELSE
    v_number := v_old.number;
    -- Lines that will be deleted or re-itemed must not be referenced by a
    -- sale line (FK; a cancelled sale keeps its link for history).
    FOR v_lid, v_old_item IN
      SELECT oi.id, oi.item_id FROM public.prod_sales_order_items oi
      WHERE oi.company_id = v_company_id AND oi.order_id = p_id
    LOOP
      i := array_position(v_line_ids, v_lid);
      IF (i IS NULL OR v_item_ids[i] <> v_old_item) AND EXISTS (
        SELECT 1 FROM public.prod_sale_items si
        WHERE si.company_id = v_company_id AND si.order_item_id = v_lid
      ) THEN
        RAISE EXCEPTION 'invalid_input' USING DETAIL = 'order_line_used';
      END IF;
    END LOOP;

    UPDATE public.prod_sales_orders
    SET order_date = v_order_date, delivery_date = v_delivery, customer_id = v_customer_id,
        customer_name = v_cust.name, warehouse_id = v_wh, price_list_id = v_sale_list, vat_rate = v_vat_rate,
        subtotal = v_subtotal, vat_amount = v_vat_total, total = v_subtotal + v_vat_total, note = v_note,
        updated_at = now(), updated_by = v_uid
    WHERE id = p_id AND company_id = v_company_id;

    DELETE FROM public.prod_sales_order_items
    WHERE company_id = v_company_id AND order_id = p_id
      AND NOT (id = ANY (SELECT x FROM unnest(v_line_ids) AS t(x) WHERE x IS NOT NULL));
  END IF;

  FOR i IN 1 .. cardinality(v_item_ids)
  LOOP
    IF v_line_ids[i] IS NOT NULL THEN
      UPDATE public.prod_sales_order_items
      SET sort_order = i - 1, item_id = v_item_ids[i],
          unit = (SELECT it.unit FROM public.prod_items it WHERE it.id = v_item_ids[i] AND it.company_id = v_company_id),
          qty = v_qtys[i], price = v_prices[i], price_source = v_sources[i], discount_pct = v_discs[i],
          amount = v_amounts[i], vat_amount = v_vats[i], total = v_amounts[i] + v_vats[i]
      WHERE id = v_line_ids[i] AND company_id = v_company_id AND order_id = v_id;
    ELSE
      INSERT INTO public.prod_sales_order_items (
        company_id, order_id, sort_order, item_id, unit, qty, price, price_source, discount_pct,
        amount, vat_amount, total
      ) VALUES (
        v_company_id, v_id, i - 1, v_item_ids[i],
        (SELECT it.unit FROM public.prod_items it WHERE it.id = v_item_ids[i] AND it.company_id = v_company_id),
        v_qtys[i], v_prices[i], v_sources[i], v_discs[i], v_amounts[i], v_vats[i], v_amounts[i] + v_vats[i]
      );
    END IF;
  END LOOP;

  RETURN jsonb_build_object(
    'id', v_id, 'number', v_number, 'status', v_status,
    'subtotal', v_subtotal, 'vat_amount', v_vat_total, 'total', v_subtotal + v_vat_total
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.prod_create_manual_return(p_data jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_user_name text;
  v_txt text;
  v_day date;
  v_doc_date timestamptz;
  v_biz date;
  v_customer_id uuid;
  v_vat_payer boolean;
  v_wh uuid;
  v_reason text;
  v_note text;
  v_vat_rate numeric;
  v_line jsonb;
  v_item_ids uuid[] := '{}';
  v_qtys numeric[] := '{}';
  v_prices numeric[] := '{}';
  v_discs numeric[] := '{}';
  v_restocks boolean[] := '{}';
  v_expiries date[] := '{}';
  v_amounts numeric[] := '{}';
  v_vats numeric[] := '{}';
  v_ucosts numeric[] := '{}';
  v_costs numeric[] := '{}';
  v_restock_items uuid[] := '{}';
  v_any_restock boolean := false;
  v_item_id uuid;
  v_qty numeric;
  v_price numeric;
  v_disc numeric;
  v_restock boolean;
  v_expiry date;
  v_amount numeric;
  v_vat numeric;
  v_ucost numeric;
  v_latest record;
  v_subtotal numeric := 0;
  v_vat_total numeric := 0;
  v_cost_total numeric := 0;
  v_loss numeric := 0;
  v_new_lot uuid;
  v_lots jsonb;
  v_id uuid;
  v_number integer;
  i integer;
  v_cap_price numeric;
  v_sold numeric;
  v_ret numeric;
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

  -- ── Header ───────────────────────────────────────────────────────────
  v_txt := public.prod_jtext(p_data, 'doc_date', 64);
  IF v_txt IS NULL THEN
    v_doc_date := now();
  ELSIF v_txt ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN
    BEGIN
      v_day := v_txt::date;
    EXCEPTION WHEN OTHERS THEN
      RAISE EXCEPTION 'invalid_input';
    END;
    v_doc_date := CASE WHEN v_day = public.prod_biz_date(now()) THEN now()
                       ELSE public.prod_day_start(v_day) + interval '12 hours' END;
  ELSE
    v_doc_date := public.prod_jts(p_data, 'doc_date');
  END IF;
  v_biz := public.prod_biz_date(v_doc_date);

  v_customer_id := public.prod_juuid(p_data, 'customer_id');
  v_wh := public.prod_juuid(p_data, 'warehouse_id');
  v_reason := public.prod_jtext(p_data, 'reason', 200);
  v_note := public.prod_jtext(p_data, 'note', 500);
  v_vat_rate := public.prod_jnum(p_data, 'vat_rate', 2);
  v_id := gen_random_uuid();

  IF v_customer_id IS NULL OR v_wh IS NULL
     OR (v_vat_rate IS NOT NULL AND v_vat_rate NOT BETWEEN 0 AND 100) THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;
  IF jsonb_typeof(p_data->'lines') IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;
  IF jsonb_array_length(p_data->'lines') NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  -- ── Lines: parse ─────────────────────────────────────────────────────
  FOR v_line IN SELECT * FROM jsonb_array_elements(p_data->'lines')
  LOOP
    IF jsonb_typeof(v_line) IS DISTINCT FROM 'object' THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;
    v_item_id := public.prod_juuid(v_line, 'item_id');
    v_qty := public.prod_jnum(v_line, 'qty', 3);
    v_price := public.prod_jnum(v_line, 'price', 2);
    v_disc := COALESCE(public.prod_jnum(v_line, 'discount_pct', 2), 0);
    v_restock := COALESCE(public.prod_jbool(v_line, 'restock'), true);
    IF v_item_id IS NULL OR v_qty IS NULL OR v_qty <= 0
       OR v_price IS NULL OR v_price < 0
       OR v_disc NOT BETWEEN 0 AND 100 THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;
    v_txt := public.prod_jtext(v_line, 'expiry_date', 10);
    v_expiry := NULL;
    IF v_txt IS NOT NULL THEN
      IF v_txt !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN
        RAISE EXCEPTION 'invalid_input' USING DETAIL = 'expiry_date';
      END IF;
      BEGIN
        v_expiry := v_txt::date;
      EXCEPTION WHEN OTHERS THEN
        RAISE EXCEPTION 'invalid_input' USING DETAIL = 'expiry_date';
      END;
    END IF;

    v_amount := round(v_qty * v_price * (1 - v_disc / 100), 2);
    v_item_ids := v_item_ids || v_item_id;
    v_qtys := v_qtys || v_qty;
    v_prices := v_prices || v_price;
    v_discs := v_discs || v_disc;
    v_restocks := v_restocks || v_restock;
    v_expiries := array_append(v_expiries, v_expiry);
    v_amounts := v_amounts || v_amount;
    v_any_restock := v_any_restock OR v_restock;
    IF v_restock THEN
      v_restock_items := v_restock_items || v_item_id;
    END IF;
  END LOOP;

  -- Closed period / future date / backdate approval (rule 'backdate').
  PERFORM public.prod_assert_date(v_company_id, v_biz, 'create', p_data, 'prod_sale_returns', v_id);

  -- ── Customer (row lock first, as prod_create_sale) ───────────────────
  SELECT c.vat_payer INTO v_vat_payer
  FROM public.prod_customers c
  WHERE c.id = v_customer_id AND c.company_id = v_company_id
  FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not_found';
  END IF;
  -- 23.11 (#16): a non-VAT-payer firm never returns VAT.
  IF NOT COALESCE((public.prod_acct_settings(v_company_id)).vat_payer, false) THEN
    IF COALESCE(v_vat_rate, 0) > 0 THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'vat_not_payer';
    END IF;
    v_vat_payer := false;
  END IF;
  v_vat_rate := COALESCE(v_vat_rate, CASE WHEN v_vat_payer THEN 12 ELSE 0 END);

  -- Audit 20.11 (#2): a manual return has no sale link, so for staff it is
  -- capped by what this customer actually bought: net price <= the highest
  -- net price sold to the customer, qty <= sold - already returned.
  IF COALESCE(public.prod_ctl_role(), '') NOT IN ('owner', 'admin') THEN
    FOR i IN 1 .. cardinality(v_item_ids)
    LOOP
      SELECT max(si.amount / si.qty), COALESCE(sum(si.qty), 0) INTO v_cap_price, v_sold
      FROM public.prod_sale_items si
      JOIN public.prod_sales s ON s.id = si.sale_id AND s.company_id = si.company_id
      WHERE si.company_id = v_company_id AND s.status = 'posted'
        AND s.customer_id = v_customer_id AND si.item_id = v_item_ids[i] AND si.qty > 0;
      SELECT COALESCE(sum(ri.qty), 0) INTO v_ret
      FROM public.prod_sale_return_items ri
      JOIN public.prod_sale_returns r ON r.id = ri.return_id AND r.company_id = ri.company_id
      WHERE ri.company_id = v_company_id AND r.status = 'posted'
        AND r.customer_id = v_customer_id AND ri.item_id = v_item_ids[i];
      IF v_cap_price IS NULL
         OR round(v_prices[i] * (1 - v_discs[i] / 100), 2) > round(v_cap_price, 2) + 0.01
         OR (SELECT sum(q) FROM unnest(v_item_ids, v_qtys) AS t(it, q) WHERE it = v_item_ids[i]) > v_sold - v_ret THEN
        RAISE EXCEPTION 'invalid_input' USING DETAIL = 'manual_return_cap';
      END IF;
    END LOOP;
  END IF;

  -- ── Warehouse (active only when something goes back to stock) ────────
  IF v_any_restock THEN
    PERFORM public.prod_require_warehouse(v_company_id, v_wh);
  ELSIF NOT EXISTS (SELECT 1 FROM public.prod_warehouses WHERE id = v_wh AND company_id = v_company_id) THEN
    RAISE EXCEPTION 'not_found';
  END IF;

  -- ── Items exist in this company ──────────────────────────────────────
  IF (SELECT count(*) FROM public.prod_items
      WHERE company_id = v_company_id AND id IN (SELECT DISTINCT unnest(v_item_ids)))
     <> (SELECT count(DISTINCT x) FROM unnest(v_item_ids) AS t(x)) THEN
    RAISE EXCEPTION 'not_found';
  END IF;

  -- Restocked items: share lock (no unit change while the lots are written).
  PERFORM public.prod_lock_items_share(v_company_id, v_restock_items);

  -- ── Plan: VAT, cost (server-derived) ─────────────────────────────────
  FOR i IN 1 .. cardinality(v_item_ids)
  LOOP
    v_vat := round(v_amounts[i] * v_vat_rate / 100, 2);

    -- weighted average cost of the item's lots that still hold stock
    SELECT round(sum(r.q * l.unit_cost) / sum(r.q), 2) INTO v_ucost
    FROM public.prod_lots l
    CROSS JOIN LATERAL (
      SELECT l.opening_qty + COALESCE((
        SELECT sum(m.qty) FROM public.prod_stock_movements m
        WHERE m.lot_id = l.id AND m.company_id = l.company_id
      ), 0) AS q
    ) r
    WHERE l.company_id = v_company_id AND l.item_id = v_item_ids[i] AND r.q > 0;

    SELECT l.unit_cost, l.expiry_date INTO v_latest
    FROM public.prod_lots l
    WHERE l.company_id = v_company_id AND l.item_id = v_item_ids[i]
    ORDER BY l.received_at DESC, l.created_at DESC, l.id DESC
    LIMIT 1;

    IF v_ucost IS NULL THEN
      v_ucost := v_latest.unit_cost;
    END IF;
    IF v_ucost IS NULL THEN
      SELECT it.standard_cost INTO v_ucost
      FROM public.prod_items it WHERE it.id = v_item_ids[i] AND it.company_id = v_company_id;
    END IF;
    v_ucost := GREATEST(COALESCE(v_ucost, 0), 0);
    IF v_expiries[i] IS NULL THEN
      v_expiries[i] := v_latest.expiry_date;
    END IF;

    v_vats := v_vats || v_vat;
    v_ucosts := v_ucosts || v_ucost;
    v_costs := v_costs || round(v_qtys[i] * v_ucost, 2);

    v_subtotal := v_subtotal + v_amounts[i];
    v_vat_total := v_vat_total + v_vat;
    v_cost_total := v_cost_total + v_costs[i];
    IF NOT v_restocks[i] THEN
      v_loss := v_loss + v_costs[i];
    END IF;
    IF v_amounts[i] + v_vat >= 1e12 OR v_subtotal + v_vat_total >= 1e12 OR v_cost_total >= 1e12 THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;
  END LOOP;

  -- ── Number (shared with sale returns) ────────────────────────────────
  PERFORM pg_advisory_xact_lock(hashtextextended('prod_sale_return_no:' || v_company_id::text, 0));
  SELECT COALESCE(max(number), 0) + 1 INTO v_number
  FROM public.prod_sale_returns WHERE company_id = v_company_id;

  SELECT full_name INTO v_user_name FROM public.users WHERE id = auth.uid();

  INSERT INTO public.prod_sale_returns (
    id, company_id, number, doc_date, sale_id, customer_id, warehouse_id, reason, note,
    subtotal, vat_amount, total, cost_total, loss_cost, status, created_by, created_by_name
  ) VALUES (
    v_id, v_company_id, v_number, v_doc_date, NULL, v_customer_id, v_wh, v_reason, v_note,
    v_subtotal, v_vat_total, v_subtotal + v_vat_total, v_cost_total, v_loss, 'posted', auth.uid(), v_user_name
  );

  -- ── Lines + restock lots ('prod_lot_no' is the last lock) ────────────
  FOR i IN 1 .. cardinality(v_item_ids)
  LOOP
    v_lots := '[]'::jsonb;
    IF v_restocks[i] THEN
      v_new_lot := public.prod_add_lot(
        v_company_id, v_wh, v_item_ids[i], v_qtys[i], v_ucosts[i],
        NULL, NULL, NULL, 'sale_return', v_id, NULL,
        v_expiries[i], v_doc_date, NULL
      );
      v_lots := jsonb_build_array(jsonb_build_object(
        'origin_lot_id', NULL, 'lot_id', v_new_lot, 'qty', v_qtys[i], 'unit_cost', v_ucosts[i]
      ));
    END IF;

    INSERT INTO public.prod_sale_return_items (
      company_id, return_id, sale_item_id, item_id, sort_order, qty, restock, price, discount_pct,
      amount, vat_amount, total, cost, lots
    ) VALUES (
      v_company_id, v_id, NULL, v_item_ids[i], i - 1, v_qtys[i], v_restocks[i], v_prices[i], v_discs[i],
      v_amounts[i], v_vats[i], v_amounts[i] + v_vats[i], v_costs[i], v_lots
    );
  END LOOP;

  RETURN jsonb_build_object(
    'id', v_id, 'number', v_number,
    'subtotal', v_subtotal, 'vat_amount', v_vat_total, 'total', v_subtotal + v_vat_total,
    'vat_rate', v_vat_rate, 'cost_total', v_cost_total, 'loss_cost', v_loss,
    'customer_id', v_customer_id,
    'balance_after', public.prod_customer_balance(v_company_id, v_customer_id)
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.prod_save_customer(p_id uuid, p_data jsonb)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_id uuid;
  v_old_name text;
  v_old_inn text;
  v_old_list uuid;
  v_old_limit numeric;
  v_old_ob numeric;
  v_old_obd date;
  v_created_day date;
  v_name text;
  v_legal text;
  v_inn text;
  v_phone text;
  v_address text;
  v_contact text;
  v_list uuid;
  v_list_active boolean;
  v_limit numeric;
  v_terms numeric;
  v_vat boolean;
  v_note text;
  v_active boolean;
  v_con text;
  v_ob numeric;
  v_has_obd boolean;
  v_obd date;
  v_new_ob numeric;
  v_new_obd date;
  v_ob_changed boolean;
  v_today date;
  v_role text;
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
  v_legal := public.prod_jtext(p_data, 'legal_name', 300);
  v_inn := public.prod_jtext(p_data, 'inn', 20);
  v_phone := public.prod_jtext(p_data, 'phone', 30);
  v_address := public.prod_jtext(p_data, 'address', 300);
  v_contact := public.prod_jtext(p_data, 'contact_person', 200);
  v_list := public.prod_juuid(p_data, 'price_list_id');
  v_limit := public.prod_jnum(p_data, 'credit_limit', 2);
  v_terms := public.prod_jnum(p_data, 'payment_terms_days', 3);
  v_vat := public.prod_jbool(p_data, 'vat_payer');
  v_note := public.prod_jtext(p_data, 'note', 500);
  v_active := public.prod_jbool(p_data, 'is_active');
  v_ob := public.prod_jnum(p_data, 'opening_balance', 2);
  v_has_obd := p_data ? 'opening_balance_date';
  v_obd := public.prod_jdate(p_data, 'opening_balance_date');
  v_role := public.prod_ctl_role();
  v_today := public.prod_biz_date(now());

  IF v_name IS NULL
     OR (v_limit IS NOT NULL AND v_limit < 0)
     OR (v_terms IS NOT NULL AND (v_terms <> trunc(v_terms) OR v_terms NOT BETWEEN 0 AND 365))
     OR (v_ob IS NOT NULL AND abs(v_ob) > 1000000000000) THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('prod_customer_save:' || v_company_id::text, 0));

  IF p_id IS NOT NULL THEN
    SELECT name, inn, price_list_id, opening_balance, opening_balance_date, public.prod_biz_date(created_at), credit_limit
    INTO v_old_name, v_old_inn, v_old_list, v_old_ob, v_old_obd, v_created_day, v_old_limit
    FROM public.prod_customers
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

  -- 23.11 (#7): only owner / admin set or change the credit limit.
  IF COALESCE(v_role, '') NOT IN ('owner', 'admin') AND (
       (p_id IS NULL AND v_limit IS NOT NULL)
    OR (p_id IS NOT NULL AND p_data ? 'credit_limit' AND v_limit IS DISTINCT FROM v_old_limit)
  ) THEN
    RAISE EXCEPTION 'forbidden' USING DETAIL = 'customer_credit_limit_change';
  END IF;

  IF v_ob_changed THEN
    IF COALESCE(v_role, '') NOT IN ('owner', 'admin') THEN
      RAISE EXCEPTION 'forbidden' USING DETAIL = 'customer_opening_change';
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
    PERFORM 1 FROM public.prod_customers
    WHERE id = p_id AND company_id = v_company_id
    FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'not_found';
    END IF;
  END IF;

  IF v_list IS NOT NULL THEN
    SELECT is_active INTO v_list_active
    FROM public.prod_price_lists
    WHERE id = v_list AND company_id = v_company_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'not_found';
    END IF;
    IF NOT v_list_active AND (p_id IS NULL OR v_old_list IS DISTINCT FROM v_list) THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;
  END IF;

  IF (p_id IS NULL OR lower(btrim(v_old_name)) <> lower(v_name)) AND EXISTS (
    SELECT 1 FROM public.prod_customers
    WHERE company_id = v_company_id AND lower(btrim(name)) = lower(v_name)
      AND (p_id IS NULL OR id <> p_id)
  ) THEN
    RAISE EXCEPTION 'duplicate' USING DETAIL = 'name';
  END IF;

  IF v_inn IS NOT NULL AND (p_id IS NULL OR v_old_inn IS DISTINCT FROM v_inn) AND EXISTS (
    SELECT 1 FROM public.prod_customers
    WHERE company_id = v_company_id AND inn = v_inn
      AND (p_id IS NULL OR id <> p_id)
  ) THEN
    RAISE EXCEPTION 'duplicate' USING DETAIL = 'inn';
  END IF;

  BEGIN
    IF p_id IS NULL THEN
      INSERT INTO public.prod_customers (
        company_id, name, legal_name, inn, phone, address, contact_person, price_list_id,
        credit_limit, payment_terms_days, vat_payer, note, is_active, opening_balance, opening_balance_date
      ) VALUES (
        v_company_id, v_name, v_legal, v_inn, v_phone, v_address, v_contact, v_list,
        v_limit, v_terms::integer, COALESCE(v_vat, false), v_note, COALESCE(v_active, true), v_new_ob, v_new_obd
      )
      RETURNING id INTO v_id;
    ELSE
      UPDATE public.prod_customers
      SET name = v_name,
          legal_name = CASE WHEN p_data ? 'legal_name' THEN v_legal ELSE legal_name END,
          inn = CASE WHEN p_data ? 'inn' THEN v_inn ELSE inn END,
          phone = CASE WHEN p_data ? 'phone' THEN v_phone ELSE phone END,
          address = CASE WHEN p_data ? 'address' THEN v_address ELSE address END,
          contact_person = CASE WHEN p_data ? 'contact_person' THEN v_contact ELSE contact_person END,
          price_list_id = CASE WHEN p_data ? 'price_list_id' THEN v_list ELSE price_list_id END,
          credit_limit = CASE WHEN p_data ? 'credit_limit' THEN v_limit ELSE credit_limit END,
          payment_terms_days = CASE WHEN p_data ? 'payment_terms_days' THEN v_terms::integer ELSE payment_terms_days END,
          vat_payer = COALESCE(v_vat, vat_payer),
          note = CASE WHEN p_data ? 'note' THEN v_note ELSE note END,
          is_active = COALESCE(v_active, is_active),
          opening_balance = v_new_ob,
          opening_balance_date = v_new_obd,
          updated_at = now()
      WHERE id = p_id AND company_id = v_company_id
      RETURNING id INTO v_id;
    END IF;
  EXCEPTION
    WHEN unique_violation THEN
      GET STACKED DIAGNOSTICS v_con = CONSTRAINT_NAME;
      RAISE EXCEPTION 'duplicate' USING DETAIL = CASE WHEN v_con LIKE '%inn%' THEN 'inn' ELSE 'name' END;
  END;

  RETURN v_id;
END;
$function$;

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
                                         payment_terms_days, opening_balance, opening_balance_date)
      VALUES (v_company_id, v_name, v_phone, v_address, v_note, COALESCE(v_active, true), v_milk_price,
              v_terms::integer, v_new_ob, v_new_obd)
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

CREATE OR REPLACE FUNCTION public.prod_milk_apply_lab(p_company_id uuid, p_intake_id uuid, p_lab jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_in record;
  v_fat numeric;
  v_protein numeric;
  v_snf numeric;
  v_density numeric;
  v_acidity numeric;
  v_temperature numeric;
  v_antibiotic text;
  v_decision text;
  v_override numeric;
  v_decision_note text;
  v_volume numeric;
  v_mode text;
  v_base_fat numeric;
  v_base_protein numeric;
  v_default_price numeric;
  v_min_fat numeric;
  v_min_density numeric;
  v_max_acidity numeric;
  v_max_temp numeric;
  v_sup_active boolean;
  v_sup_name text;
  v_sup_price numeric;
  v_item_active boolean;
  v_pricing_mode text := NULL;
  v_base_price numeric := NULL;
  v_credited numeric := NULL;
  v_price numeric := NULL;
  v_amount numeric := 0;
  v_receipt_id uuid := NULL;
  v_receipt_no integer;
  v_user_name text;
  v_set public.prod_control_settings%ROWTYPE;
  v_cond_base numeric;
  v_acc_credited numeric;  -- HARDENING (rule 1)
  v_acc_price numeric;     -- HARDENING (rule 1)
BEGIN
  IF p_company_id IS NULL OR p_intake_id IS NULL
     OR p_lab IS NULL OR jsonb_typeof(p_lab) <> 'object' THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  SELECT * INTO v_in
  FROM public.prod_milk_intakes
  WHERE id = p_intake_id AND company_id = p_company_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not_found';
  END IF;
  IF v_in.status = 'cancelled' THEN
    RAISE EXCEPTION 'already_cancelled';
  END IF;
  IF v_in.status <> 'weighed' THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  v_fat := public.prod_jnum(p_lab, 'fat_pct', 3);
  v_protein := public.prod_jnum(p_lab, 'protein_pct', 3);
  v_snf := public.prod_jnum(p_lab, 'snf_pct', 3);
  v_density := public.prod_jnum(p_lab, 'density', 4);
  v_acidity := public.prod_jnum(p_lab, 'acidity', 1);
  v_temperature := public.prod_jnum(p_lab, 'temperature', 1);
  v_antibiotic := public.prod_jtext(p_lab, 'antibiotic', 20);
  v_decision := public.prod_jtext(p_lab, 'decision', 20);
  v_override := public.prod_jnum(p_lab, 'price_per_kg_override', 2);
  v_decision_note := public.prod_jtext(p_lab, 'decision_note', 500);

  IF (v_fat IS NOT NULL AND v_fat NOT BETWEEN 0 AND 100)
     OR (v_protein IS NOT NULL AND v_protein NOT BETWEEN 0 AND 100)
     OR (v_snf IS NOT NULL AND v_snf NOT BETWEEN 0 AND 100)
     OR (v_density IS NOT NULL AND v_density NOT BETWEEN 0.5 AND 2)
     OR (v_acidity IS NOT NULL AND v_acidity NOT BETWEEN 0 AND 999.9)
     OR (v_temperature IS NOT NULL AND v_temperature NOT BETWEEN -100 AND 100)
     OR (v_antibiotic IS NOT NULL AND v_antibiotic NOT IN ('negative', 'positive', 'not_tested'))
     OR v_decision IS NULL OR v_decision NOT IN ('accepted', 'conditional', 'rejected') THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  v_density := COALESCE(v_density, v_in.density);
  v_volume := CASE WHEN v_density IS NOT NULL THEN round(v_in.net_kg / v_density, 3) ELSE v_in.volume_l END;

  -- Controls (before any write).
  PERFORM public.prod_assert_date(p_company_id, public.prod_biz_date(v_in.intake_date), 'create',
                                  p_lab, 'prod_milk_intakes', p_intake_id);

  v_set := public.prod_ctl_settings(p_company_id);
  IF v_set.lab_must_differ AND v_in.created_by IS NOT NULL AND v_in.created_by = auth.uid() THEN
    PERFORM public.prod_ctl_require(p_company_id, 'lab_same_user', p_lab, 'prod_milk_intakes', p_intake_id,
      jsonb_build_object('weighed_by', v_in.created_by, 'decision', v_decision));
  END IF;

  IF v_decision = 'accepted' AND v_antibiotic = 'positive' THEN
    RAISE EXCEPTION 'forbidden' USING DETAIL = 'antibiotic';
  END IF;

  SELECT pricing_mode, base_fat, base_protein, default_price_per_kg,
         min_fat, min_density, max_acidity, max_temperature
  INTO v_mode, v_base_fat, v_base_protein, v_default_price,
       v_min_fat, v_min_density, v_max_acidity, v_max_temp
  FROM public.prod_milk_settings
  WHERE company_id = p_company_id;
  IF NOT FOUND THEN
    v_mode := 'fat';
    v_base_fat := 3.4;
    v_base_protein := 3.0;
    v_default_price := 0;
    v_min_fat := 2.8;
    v_min_density := 1.027;
    v_max_acidity := 19;
    v_max_temp := 10;
  END IF;

  -- HARDENING (rule 2): lab values required to put milk into stock.
  IF v_decision IN ('accepted', 'conditional') THEN
    IF v_fat IS NULL THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'lab_fat_required';
    END IF;
    IF v_mode = 'fat_protein' AND v_protein IS NULL THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'lab_protein_required';
    END IF;
    IF v_antibiotic = 'positive' THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'antibiotic_positive';
    END IF;
    IF v_antibiotic IS DISTINCT FROM 'negative' THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'antibiotic_required';
    END IF;
    IF v_acidity IS NOT NULL AND v_max_acidity IS NOT NULL AND v_acidity > v_max_acidity THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'acidity_too_high';
    END IF;
  END IF;

  IF v_decision = 'accepted' AND (
       (v_acidity IS NOT NULL AND v_acidity > v_max_acidity)
    OR (v_fat IS NOT NULL AND v_fat < v_min_fat)
    OR (v_density IS NOT NULL AND v_density < v_min_density)
    OR (v_temperature IS NOT NULL AND v_temperature > v_max_temp)
  ) THEN
    PERFORM public.prod_ctl_require(p_company_id, 'milk_threshold', p_lab, 'prod_milk_intakes', p_intake_id,
      jsonb_build_object('fat_pct', v_fat, 'density', v_density, 'acidity', v_acidity, 'temperature', v_temperature,
                         'min_fat', v_min_fat, 'min_density', v_min_density, 'max_acidity', v_max_acidity,
                         'max_temperature', v_max_temp));
  END IF;

  IF v_decision IN ('accepted', 'conditional') THEN
    SELECT s.is_active, s.name, s.milk_price_per_kg
    INTO v_sup_active, v_sup_name, v_sup_price
    FROM public.prod_suppliers s
    WHERE s.id = v_in.supplier_id AND s.company_id = p_company_id
    FOR SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'not_found';
    END IF;
    IF NOT v_sup_active THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;

    PERFORM public.prod_require_warehouse(p_company_id, v_in.warehouse_id);

    SELECT is_active INTO v_item_active
    FROM public.prod_items
    WHERE id = v_in.item_id AND company_id = p_company_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'not_found';
    END IF;
    IF NOT v_item_active THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;

    IF v_decision = 'accepted' THEN
      v_pricing_mode := v_mode;
      v_base_price := COALESCE(v_sup_price, v_default_price);
      -- HARDENING (rule 3)
      IF v_base_price IS NULL OR v_base_price <= 0 THEN
        RAISE EXCEPTION 'invalid_input' USING DETAIL = 'milk_price_missing';
      END IF;

      IF v_mode = 'flat' THEN
        v_credited := v_in.net_kg;
      ELSIF v_mode = 'fat' THEN
        IF v_fat IS NULL THEN
          RAISE EXCEPTION 'invalid_input';
        END IF;
        v_credited := round(v_in.net_kg * v_fat / v_base_fat, 3);
      ELSE
        IF v_fat IS NULL OR v_protein IS NULL THEN
          RAISE EXCEPTION 'invalid_input';
        END IF;
        v_credited := round(v_in.net_kg * ((v_fat / v_base_fat) + (v_protein / v_base_protein)) / 2, 3);
      END IF;

      IF v_credited >= 1e11 THEN
        RAISE EXCEPTION 'invalid_input';
      END IF;
      v_amount := round(v_credited * v_base_price, 2);
      IF v_amount >= 1e12 THEN
        RAISE EXCEPTION 'invalid_input';
      END IF;
      v_price := round(v_amount / v_in.net_kg, 2);
      IF v_price >= 1e12 THEN
        RAISE EXCEPTION 'invalid_input';
      END IF;
      -- 23.11 (#10): lot unit cost is stored with 2 decimals, so the payable
      -- is kg x price/kg: receipt total = lot value = intake amount.
      v_amount := round(v_in.net_kg * v_price, 2);
    ELSE
      -- HARDENING (rule 1): was "v_override < 0 -> invalid_input".
      IF v_override IS NULL OR v_override <= 0 THEN
        RAISE EXCEPTION 'invalid_input' USING DETAIL = 'conditional_price_required';
      END IF;
      v_cond_base := COALESCE(v_sup_price, v_default_price, 0);
      -- HARDENING (rule 3)
      IF v_cond_base <= 0 THEN
        RAISE EXCEPTION 'invalid_input' USING DETAIL = 'milk_price_missing';
      END IF;
      -- HARDENING (rule 1): cap = the per-physical-kg price 'accepted' would
      -- give for the same lab values (same formulas as the accepted branch;
      -- fat / protein are guaranteed by rule 2).
      IF v_mode = 'flat' THEN
        v_acc_credited := v_in.net_kg;
      ELSIF v_mode = 'fat' THEN
        v_acc_credited := round(v_in.net_kg * v_fat / v_base_fat, 3);
      ELSE
        v_acc_credited := round(v_in.net_kg * ((v_fat / v_base_fat) + (v_protein / v_base_protein)) / 2, 3);
      END IF;
      v_acc_price := round(round(v_acc_credited * v_cond_base, 2) / v_in.net_kg, 2);
      IF v_override > v_acc_price THEN
        RAISE EXCEPTION 'invalid_input' USING DETAIL = 'conditional_price_too_high';
      END IF;
      IF v_override > v_cond_base OR v_override < round(v_cond_base * v_set.conditional_price_min_pct / 100, 2) THEN
        PERFORM public.prod_ctl_require(p_company_id, 'conditional_price', p_lab, 'prod_milk_intakes', p_intake_id,
          jsonb_build_object('price_per_kg', v_override, 'base_price', v_cond_base,
                             'min_pct', v_set.conditional_price_min_pct));
      END IF;
      v_credited := v_in.net_kg;
      v_price := v_override;
      v_amount := round(v_in.net_kg * v_override, 2);
      IF v_amount >= 1e12 THEN
        RAISE EXCEPTION 'invalid_input';
      END IF;
    END IF;

    PERFORM public.prod_lock_items_share(p_company_id, ARRAY[v_in.item_id]);

    PERFORM pg_advisory_xact_lock(hashtextextended('prod_receipt_no:' || p_company_id::text, 0));
    SELECT COALESCE(max(number), 0) + 1 INTO v_receipt_no
    FROM public.prod_receipts WHERE company_id = p_company_id;

    SELECT full_name INTO v_user_name FROM public.users WHERE id = auth.uid();

    INSERT INTO public.prod_receipts (
      company_id, number, doc_date, warehouse_id, supplier_id, supplier_name, note, total,
      status, created_by, created_by_name
    ) VALUES (
      p_company_id, v_receipt_no, v_in.intake_date, v_in.warehouse_id, v_in.supplier_id, v_sup_name,
      'Sut qabuli #' || v_in.number::text, v_amount,
      'posted', auth.uid(), v_user_name
    )
    RETURNING id INTO v_receipt_id;

    INSERT INTO public.prod_receipt_items (company_id, receipt_id, item_id, qty, price, total)
    VALUES (p_company_id, v_receipt_id, v_in.item_id, v_in.net_kg, v_price, v_amount);

    PERFORM public.prod_add_lot(
      p_company_id, v_in.warehouse_id, v_in.item_id, v_in.net_kg, v_price,
      v_fat, v_protein, v_in.supplier_id, 'receipt', v_receipt_id, NULL,
      public.prod_lot_expiry(p_company_id, v_in.item_id, v_in.intake_date),
      v_in.intake_date, NULL
    );
  ELSE
    SELECT full_name INTO v_user_name FROM public.users WHERE id = auth.uid();
  END IF;

  UPDATE public.prod_milk_intakes
  SET fat_pct = v_fat,
      protein_pct = v_protein,
      snf_pct = v_snf,
      density = v_density,
      volume_l = v_volume,
      acidity = v_acidity,
      temperature = v_temperature,
      antibiotic = v_antibiotic,
      status = v_decision,
      pricing_mode = v_pricing_mode,
      base_price_per_kg = v_base_price,
      credited_kg = v_credited,
      price_per_kg = v_price,
      amount = v_amount,
      receipt_id = v_receipt_id,
      decision_note = v_decision_note,
      lab_by = auth.uid(),
      lab_by_name = v_user_name,
      lab_at = now()
  WHERE id = p_intake_id AND company_id = p_company_id;

  RETURN jsonb_build_object(
    'status', v_decision,
    'credited_kg', v_credited,
    'price_per_kg', v_price,
    'amount', v_amount,
    'receipt_id', v_receipt_id
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.prod_amend_milk_lab(p_intake_id uuid, p_lab jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_in record;
  v_receipt_status text;
  v_lot uuid;
  v_rem numeric;
  v_res jsonb;
  v_count integer;
BEGIN
  PERFORM public.assert_business_type('production');
  IF NOT public.has_permission('prod_lab') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  IF p_intake_id IS NULL OR p_lab IS NULL OR jsonb_typeof(p_lab) <> 'object' THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  SELECT id, status, receipt_id, warehouse_id, item_id, net_kg, intake_date,
         amount, price_per_kg, fat_pct, protein_pct INTO v_in
  FROM public.prod_milk_intakes
  WHERE id = p_intake_id AND company_id = v_company_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not_found';
  END IF;
  IF v_in.status = 'cancelled' THEN
    RAISE EXCEPTION 'already_cancelled';
  END IF;
  -- 23.11 (#13): a rejected intake can be amended too (no receipt / lot yet).
  IF NOT ((v_in.status IN ('accepted', 'conditional') AND v_in.receipt_id IS NOT NULL)
          OR (v_in.status = 'rejected' AND v_in.receipt_id IS NULL)) THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  PERFORM public.prod_assert_date(v_company_id, public.prod_biz_date(v_in.intake_date), 'cancel');

  IF v_in.status <> 'rejected' THEN
  SELECT status INTO v_receipt_status
  FROM public.prod_receipts
  WHERE id = v_in.receipt_id AND company_id = v_company_id
  FOR UPDATE;
  IF v_receipt_status IS DISTINCT FROM 'posted' THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.prod_price_corrections
    WHERE company_id = v_company_id AND receipt_id = v_in.receipt_id AND status = 'posted'
  ) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'has_price_correction';
  END IF;

  PERFORM public.prod_lock_stock(v_company_id, v_in.warehouse_id, ARRAY[v_in.item_id]);

  SELECT l.id INTO v_lot
  FROM public.prod_lots l
  WHERE l.company_id = v_company_id AND l.source_doc_type = 'receipt'
    AND l.source_doc_id = v_in.receipt_id AND l.item_id = v_in.item_id;
  IF v_lot IS NULL THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'lot_used';
  END IF;
  v_rem := public.prod_lot_remaining(v_company_id, v_lot);
  IF v_rem IS DISTINCT FROM v_in.net_kg THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'lot_used';
  END IF;

  PERFORM public.prod_cancel_receipt_internal(v_company_id, v_in.receipt_id);
  END IF;

  -- Back to 'weighed' (receipt_status CHECK: weighed has no receipt).
  UPDATE public.prod_milk_intakes
  SET status = 'weighed',
      receipt_id = NULL,
      pricing_mode = NULL,
      base_price_per_kg = NULL,
      credited_kg = NULL,
      price_per_kg = NULL,
      amount = NULL
  WHERE id = p_intake_id AND company_id = v_company_id;

  v_res := public.prod_milk_apply_lab(v_company_id, p_intake_id, p_lab);

  UPDATE public.prod_milk_intakes
  SET lab_amended_at = now(),
      lab_amend_count = lab_amend_count + 1
  WHERE id = p_intake_id AND company_id = v_company_id
  RETURNING lab_amend_count INTO v_count;

  PERFORM public.prod_audit_write(v_company_id, 'prod_milk_intakes', p_intake_id, 'update',
    jsonb_build_object('status', v_in.status, 'amount', v_in.amount, 'price_per_kg', v_in.price_per_kg,
                       'fat_pct', v_in.fat_pct, 'protein_pct', v_in.protein_pct, 'receipt_id', v_in.receipt_id),
    v_res, NULL, COALESCE(public.prod_jtext(p_lab, 'decision_note', 500), 'lab_amend'));

  RETURN v_res || jsonb_build_object('lab_amend_count', v_count, 'previous_receipt_id', v_in.receipt_id);
END;
$function$;

CREATE OR REPLACE FUNCTION public.prod_save_item(p_id uuid, p_data jsonb)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_id uuid;
  v_name text;
  v_group_id uuid;
  v_sku text;
  v_barcode text;
  v_unit text;
  v_weight numeric;
  v_type text;
  v_min numeric;
  v_max numeric;
  v_active boolean;
  v_description text;
  v_old_unit text;
  v_old_type text;
  v_old_name text;
  v_old_sku text;
  v_old_barcode text;
  v_has_shelf boolean;
  v_shelf numeric;
  v_has_std boolean;
  v_std numeric;
  v_has_sale boolean;
  v_sale numeric;
  v_has_warn boolean;
  v_warn numeric;
  v_has_aliases boolean;
  v_aliases text[];
  v_con text;
BEGIN
  PERFORM public.assert_business_type('production');
  IF NOT public.has_permission('prod_catalog') THEN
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
  v_group_id := public.prod_juuid(p_data, 'group_id');
  v_sku := public.prod_jtext(p_data, 'sku', 100);
  v_barcode := public.prod_jtext(p_data, 'barcode', 100);
  v_unit := public.prod_jtext(p_data, 'unit', 10);
  v_weight := public.prod_jnum(p_data, 'weight_kg', 3);
  v_type := public.prod_jtext(p_data, 'item_type', 20);
  v_min := public.prod_jnum(p_data, 'min_stock', 3);
  v_max := public.prod_jnum(p_data, 'max_stock', 3);
  v_active := public.prod_jbool(p_data, 'is_active');
  v_description := public.prod_jtext(p_data, 'description', 500);
  v_has_shelf := p_data ? 'shelf_life_days';
  v_shelf := public.prod_jnum(p_data, 'shelf_life_days', 3);
  v_has_std := p_data ? 'standard_cost';
  v_std := public.prod_jnum(p_data, 'standard_cost', 2);
  v_has_sale := p_data ? 'sale_price';
  v_sale := public.prod_jnum(p_data, 'sale_price', 2);
  v_has_warn := p_data ? 'expiry_warn_days';
  v_warn := public.prod_jnum(p_data, 'expiry_warn_days', 3);

  IF v_name IS NULL
     OR v_unit IS NULL OR v_unit NOT IN ('kg', 'l', 'g', 'pcs', 'm')
     OR v_type IS NULL OR v_type NOT IN ('raw', 'semi', 'finished', 'packaging')
     OR (v_weight IS NOT NULL AND v_weight < 0)
     OR (v_min IS NOT NULL AND v_min < 0)
     OR (v_max IS NOT NULL AND v_max < 0)
     OR (v_min IS NOT NULL AND v_max IS NOT NULL AND v_max < v_min)
     OR (v_shelf IS NOT NULL AND (v_shelf <> trunc(v_shelf) OR v_shelf NOT BETWEEN 1 AND 3650))
     OR (v_std IS NOT NULL AND v_std < 0)
     OR (v_sale IS NOT NULL AND v_sale < 0)
     OR (v_warn IS NOT NULL AND (v_warn <> trunc(v_warn) OR v_warn NOT BETWEEN 1 AND 365)) THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  -- aliases: absent -> unchanged / '{}' on create; null or [] -> cleared
  v_has_aliases := p_data ? 'aliases';
  IF v_has_aliases THEN
    v_aliases := public.product_aliases_normalize(p_data->'aliases');
  END IF;

  IF v_group_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.prod_item_groups WHERE id = v_group_id AND company_id = v_company_id
  ) THEN
    RAISE EXCEPTION 'not_found';
  END IF;

  -- Serialise catalog saves of the company (duplicate check + write).
  PERFORM pg_advisory_xact_lock(hashtextextended('prod_item_save:' || v_company_id::text, 0));

  IF p_id IS NOT NULL THEN
    SELECT unit, name, sku, barcode, item_type INTO v_old_unit, v_old_name, v_old_sku, v_old_barcode, v_old_type
    FROM public.prod_items
    WHERE id = p_id AND company_id = v_company_id
    FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'not_found';
    END IF;
  END IF;

  IF (p_id IS NULL OR lower(btrim(v_old_name)) <> lower(v_name)) AND EXISTS (
    SELECT 1 FROM public.prod_items
    WHERE company_id = v_company_id AND lower(btrim(name)) = lower(v_name)
      AND (p_id IS NULL OR id <> p_id)
  ) THEN
    RAISE EXCEPTION 'duplicate' USING DETAIL = 'name';
  END IF;
  IF v_sku IS NOT NULL AND (p_id IS NULL OR v_old_sku IS DISTINCT FROM v_sku) AND EXISTS (
    SELECT 1 FROM public.prod_items
    WHERE company_id = v_company_id AND sku = v_sku AND (p_id IS NULL OR id <> p_id)
  ) THEN
    RAISE EXCEPTION 'duplicate' USING DETAIL = 'sku';
  END IF;
  IF v_barcode IS NOT NULL AND (p_id IS NULL OR v_old_barcode IS DISTINCT FROM v_barcode) AND EXISTS (
    SELECT 1 FROM public.prod_items
    WHERE company_id = v_company_id AND barcode = v_barcode AND (p_id IS NULL OR id <> p_id)
  ) THEN
    RAISE EXCEPTION 'duplicate' USING DETAIL = 'barcode';
  END IF;

  BEGIN
    IF p_id IS NULL THEN
      INSERT INTO public.prod_items (
        company_id, group_id, name, sku, barcode, unit, weight_kg, item_type,
        min_stock, max_stock, is_active, description, shelf_life_days,
        standard_cost, sale_price, expiry_warn_days, aliases
      ) VALUES (
        v_company_id, v_group_id, v_name, v_sku, v_barcode, v_unit, v_weight, v_type,
        v_min, v_max, COALESCE(v_active, true), v_description, v_shelf::integer,
        v_std, v_sale, v_warn::integer, COALESCE(v_aliases, '{}'::text[])
      )
      RETURNING id INTO v_id;
    ELSE
      IF v_old_unit <> v_unit AND (
        EXISTS (SELECT 1 FROM public.prod_stock_movements
                WHERE company_id = v_company_id AND item_id = p_id)
        OR EXISTS (SELECT 1 FROM public.prod_lots
                   WHERE company_id = v_company_id AND item_id = p_id)
      ) THEN
        RAISE EXCEPTION 'invalid_input';
      END IF;

      -- 23.11 (#12): the type drives intake / recipes / costing: frozen once the
      -- item has stock history or is the configured milk item.
      IF v_old_type <> v_type AND (
        EXISTS (SELECT 1 FROM public.prod_stock_movements
                WHERE company_id = v_company_id AND item_id = p_id)
        OR EXISTS (SELECT 1 FROM public.prod_lots
                   WHERE company_id = v_company_id AND item_id = p_id)
        OR EXISTS (SELECT 1 FROM public.prod_milk_settings
                   WHERE company_id = v_company_id AND milk_item_id = p_id)
      ) THEN
        RAISE EXCEPTION 'invalid_input' USING DETAIL = 'item_type_locked';
      END IF;

      UPDATE public.prod_items
      SET group_id = v_group_id,
          name = v_name,
          sku = v_sku,
          barcode = v_barcode,
          unit = v_unit,
          weight_kg = v_weight,
          item_type = v_type,
          min_stock = v_min,
          max_stock = v_max,
          is_active = COALESCE(v_active, is_active),
          description = v_description,
          shelf_life_days = CASE WHEN v_has_shelf THEN v_shelf::integer ELSE shelf_life_days END,
          standard_cost = CASE WHEN v_has_std THEN v_std ELSE standard_cost END,
          sale_price = CASE WHEN v_has_sale THEN v_sale ELSE sale_price END,
          expiry_warn_days = CASE WHEN v_has_warn THEN v_warn::integer ELSE expiry_warn_days END,
          aliases = CASE WHEN v_has_aliases THEN v_aliases ELSE aliases END,
          updated_at = now()
      WHERE id = p_id AND company_id = v_company_id
      RETURNING id INTO v_id;
    END IF;
  EXCEPTION
    WHEN unique_violation THEN
      GET STACKED DIAGNOSTICS v_con = CONSTRAINT_NAME;
      RAISE EXCEPTION 'duplicate' USING DETAIL = CASE
        WHEN v_con LIKE '%sku%' THEN 'sku'
        WHEN v_con LIKE '%barcode%' THEN 'barcode'
        ELSE 'name' END;
  END;

  RETURN v_id;
END;
$function$;

CREATE OR REPLACE FUNCTION public.prod_create_writeoff(p_data jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_user_name text;
  v_doc_date timestamptz;
  v_biz date;
  v_wh uuid;
  v_reason text;
  v_note text;
  v_line jsonb;
  v_item_ids uuid[] := '{}';
  v_qtys numeric[] := '{}';
  v_picks jsonb[] := '{}';
  v_costs numeric[] := '{}';
  v_totals numeric[] := '{}';
  v_item_id uuid;
  v_qty numeric;
  v_res jsonb;
  v_line_cost numeric;
  v_total numeric := 0;
  v_ctl jsonb;
  v_deviation boolean := false;
  v_id uuid;
  v_number integer;
  i integer;
BEGIN
  PERFORM public.assert_business_type('production');
  IF NOT public.has_permission('prod_stock') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  IF p_data IS NULL OR jsonb_typeof(p_data) <> 'object' THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  v_doc_date := COALESCE(public.prod_jts(p_data, 'doc_date'), now());
  v_biz := public.prod_biz_date(v_doc_date);
  v_wh := public.prod_juuid(p_data, 'warehouse_id');
  v_reason := public.prod_jtext(p_data, 'reason', 20);
  v_note := public.prod_jtext(p_data, 'note', 500);
  v_id := gen_random_uuid();
  v_ctl := public.prod_ctl_ctx(p_data, v_biz, 'prod_writeoffs');

  IF v_reason IS NULL OR v_reason NOT IN ('spoiled', 'expired', 'damaged', 'lab_reject', 'sample', 'other') THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  PERFORM public.prod_require_warehouse(v_company_id, v_wh);

  IF jsonb_typeof(p_data->'items') IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;
  IF jsonb_array_length(p_data->'items') NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  FOR v_line IN SELECT * FROM jsonb_array_elements(p_data->'items')
  LOOP
    v_item_id := public.prod_juuid(v_line, 'item_id');
    v_qty := public.prod_jnum(v_line, 'qty', 3);
    IF v_item_id IS NULL OR v_qty IS NULL OR v_qty <= 0
       OR v_item_id = ANY (v_item_ids) THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;
    v_item_ids := v_item_ids || v_item_id;
    v_qtys := v_qtys || v_qty;
    v_picks := array_append(v_picks, v_line->'lots');
  END LOOP;

  IF (SELECT count(*) FROM public.prod_items
      WHERE company_id = v_company_id AND id = ANY (v_item_ids)) <> cardinality(v_item_ids) THEN
    RAISE EXCEPTION 'not_found';
  END IF;
  PERFORM public.prod_assert_items_active(v_company_id, v_item_ids); -- 23.11 (#11)

  PERFORM public.prod_assert_date(v_company_id, v_biz, 'create', p_data, 'prod_writeoffs', v_id);

  PERFORM public.prod_lock_items_share(v_company_id, v_item_ids);
  PERFORM public.prod_lock_stock(v_company_id, v_wh, v_item_ids);

  FOR i IN 1 .. cardinality(v_item_ids)
  LOOP
    v_res := public.prod_consume(v_company_id, v_wh, v_item_ids[i], v_qtys[i],
                                 'writeoff', v_id, v_picks[i], 'any', v_ctl);
    v_line_cost := (v_res->>'cost')::numeric;
    v_totals := v_totals || v_line_cost;
    v_costs := v_costs || round(v_line_cost / v_qtys[i], 2);
    v_total := v_total + v_line_cost;
    v_deviation := v_deviation OR COALESCE((v_res->>'deviation')::boolean, false);
    IF v_total >= 1e12 THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;
  END LOOP;

  PERFORM pg_advisory_xact_lock(hashtextextended('prod_writeoff_no:' || v_company_id::text, 0));
  SELECT COALESCE(max(number), 0) + 1 INTO v_number
  FROM public.prod_writeoffs WHERE company_id = v_company_id;

  SELECT full_name INTO v_user_name FROM public.users WHERE id = auth.uid();

  INSERT INTO public.prod_writeoffs (
    id, company_id, number, doc_date, warehouse_id, reason, note, total_cost,
    status, created_by, created_by_name, lot_pick_deviation
  ) VALUES (
    v_id, v_company_id, v_number, v_doc_date, v_wh, v_reason, v_note, v_total,
    'posted', auth.uid(), v_user_name, v_deviation
  );

  FOR i IN 1 .. cardinality(v_item_ids)
  LOOP
    INSERT INTO public.prod_writeoff_items (company_id, writeoff_id, item_id, qty, unit_cost, total)
    VALUES (v_company_id, v_id, v_item_ids[i], v_qtys[i], v_costs[i], v_totals[i]);
  END LOOP;

  RETURN jsonb_build_object('id', v_id, 'number', v_number, 'total_cost', v_total);
END;
$function$;

CREATE OR REPLACE FUNCTION public.prod_create_transfer(p_data jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_user_name text;
  v_doc_date timestamptz;
  v_biz date;
  v_from_id uuid;
  v_to_id uuid;
  v_note text;
  v_line jsonb;
  v_item_ids uuid[] := '{}';
  v_qtys numeric[] := '{}';
  v_costs numeric[] := '{}';
  v_totals numeric[] := '{}';
  v_picks jsonb[] := '{}';
  v_results jsonb[] := '{}';
  v_item_id uuid;
  v_qty numeric;
  v_rec record;
  v_res jsonb;
  v_used jsonb;
  v_src record;
  v_new_lot uuid;
  v_line_total numeric;
  v_total numeric := 0;
  v_ctl jsonb;
  v_deviation boolean := false;
  v_id uuid;
  v_number integer;
  i integer;
BEGIN
  PERFORM public.assert_business_type('production');
  IF NOT public.has_permission('prod_stock') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  IF p_data IS NULL OR jsonb_typeof(p_data) <> 'object' THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  v_doc_date := COALESCE(public.prod_jts(p_data, 'doc_date'), now());
  v_biz := public.prod_biz_date(v_doc_date);
  v_from_id := public.prod_juuid(p_data, 'from_warehouse_id');
  v_to_id := public.prod_juuid(p_data, 'to_warehouse_id');
  v_note := public.prod_jtext(p_data, 'note', 500);
  v_id := gen_random_uuid();
  v_ctl := public.prod_ctl_ctx(p_data, v_biz, 'prod_transfers');

  IF v_from_id IS NULL OR v_to_id IS NULL OR v_from_id = v_to_id THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  PERFORM public.prod_require_warehouse(v_company_id, v_from_id);
  PERFORM public.prod_require_warehouse(v_company_id, v_to_id);

  IF jsonb_typeof(p_data->'items') IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;
  IF jsonb_array_length(p_data->'items') NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  FOR v_line IN SELECT * FROM jsonb_array_elements(p_data->'items')
  LOOP
    v_item_id := public.prod_juuid(v_line, 'item_id');
    v_qty := public.prod_jnum(v_line, 'qty', 3);
    IF v_item_id IS NULL OR v_qty IS NULL OR v_qty <= 0
       OR v_item_id = ANY (v_item_ids) THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;
    v_item_ids := v_item_ids || v_item_id;
    v_qtys := v_qtys || v_qty;
    v_picks := array_append(v_picks, v_line->'lots');
  END LOOP;

  IF (SELECT count(*) FROM public.prod_items
      WHERE company_id = v_company_id AND id = ANY (v_item_ids)) <> cardinality(v_item_ids) THEN
    RAISE EXCEPTION 'not_found';
  END IF;
  PERFORM public.prod_assert_items_active(v_company_id, v_item_ids); -- 23.11 (#11)

  PERFORM public.prod_assert_date(v_company_id, v_biz, 'create', p_data, 'prod_transfers', v_id);

  PERFORM public.prod_lock_items_share(v_company_id, v_item_ids);

  FOR v_rec IN
    SELECT it.item_id, wh.warehouse_id
    FROM unnest(v_item_ids) AS it(item_id)
    CROSS JOIN unnest(ARRAY[v_from_id, v_to_id]) AS wh(warehouse_id)
    ORDER BY it.item_id, wh.warehouse_id
  LOOP
    PERFORM public.prod_lock_stock(v_company_id, v_rec.warehouse_id, ARRAY[v_rec.item_id]);
  END LOOP;

  FOR i IN 1 .. cardinality(v_item_ids)
  LOOP
    v_res := public.prod_consume(v_company_id, v_from_id, v_item_ids[i], v_qtys[i],
                                 'transfer', v_id, v_picks[i], 'pick', v_ctl);
    v_line_total := (v_res->>'cost')::numeric;
    v_results := array_append(v_results, v_res);
    v_totals := v_totals || v_line_total;
    v_costs := v_costs || round(v_line_total / v_qtys[i], 2);
    v_total := v_total + v_line_total;
    v_deviation := v_deviation OR COALESCE((v_res->>'deviation')::boolean, false);
    IF v_total >= 1e12 THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;
  END LOOP;

  PERFORM pg_advisory_xact_lock(hashtextextended('prod_transfer_no:' || v_company_id::text, 0));
  SELECT COALESCE(max(number), 0) + 1 INTO v_number
  FROM public.prod_transfers WHERE company_id = v_company_id;

  SELECT full_name INTO v_user_name FROM public.users WHERE id = auth.uid();

  INSERT INTO public.prod_transfers (
    id, company_id, number, doc_date, from_warehouse_id, to_warehouse_id, note, total,
    status, created_by, created_by_name, lot_pick_deviation
  ) VALUES (
    v_id, v_company_id, v_number, v_doc_date, v_from_id, v_to_id, v_note, v_total,
    'posted', auth.uid(), v_user_name, v_deviation
  );

  FOR i IN 1 .. cardinality(v_item_ids)
  LOOP
    INSERT INTO public.prod_transfer_items (company_id, transfer_id, item_id, qty, unit_cost, total)
    VALUES (v_company_id, v_id, v_item_ids[i], v_qtys[i], v_costs[i], v_totals[i]);

    FOR v_used IN SELECT * FROM jsonb_array_elements(v_results[i]->'lots')
    LOOP
      SELECT l.id, l.unit_cost, l.fat_pct, l.protein_pct, l.supplier_id, l.expiry_date, l.received_at,
             l.hold_status, l.hold_reason, l.hold_at, l.hold_by
      INTO v_src
      FROM public.prod_lots l
      WHERE l.id = (v_used->>'lot_id')::uuid AND l.company_id = v_company_id;

      v_new_lot := public.prod_add_lot(
        v_company_id, v_to_id, v_item_ids[i], (v_used->>'qty')::numeric, v_src.unit_cost,
        v_src.fat_pct, v_src.protein_pct, v_src.supplier_id, 'transfer', v_id, v_src.id,
        v_src.expiry_date, v_src.received_at, NULL
      );
      IF v_src.hold_status <> 'free' THEN
        UPDATE public.prod_lots
        SET hold_status = v_src.hold_status, hold_reason = v_src.hold_reason,
            hold_at = v_src.hold_at, hold_by = v_src.hold_by
        WHERE id = v_new_lot AND company_id = v_company_id;
      END IF;
    END LOOP;
  END LOOP;

  RETURN jsonb_build_object('id', v_id, 'number', v_number, 'total', v_total);
END;
$function$;

CREATE OR REPLACE FUNCTION public.prod_create_production(p_data jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_user_name text;
  v_doc_date timestamptz;
  v_biz date;
  v_warehouse_id uuid;
  v_output_warehouse_id uuid;
  v_output_item_id uuid;
  v_output_qty numeric;
  v_hdr_item uuid;
  v_hdr_qty numeric;
  v_note text;
  v_line jsonb;
  v_item_ids uuid[] := '{}';
  v_qtys numeric[] := '{}';
  v_costs numeric[] := '{}';
  v_totals numeric[] := '{}';
  v_planned numeric[] := '{}';
  v_picks jsonb[] := '{}';
  v_item_id uuid;
  v_qty numeric;
  v_planned_qty numeric;
  v_res jsonb;
  v_line_cost numeric;
  v_total_cost numeric := 0;
  v_unit_cost numeric;
  v_out_type text;
  v_out_active boolean;
  v_out_unit text;
  v_out_weight numeric;
  v_out_sale numeric;
  v_recipe_id uuid;
  v_recipe_item_id uuid;
  v_recipe_version integer;
  v_recipe_out numeric;
  v_set public.prod_control_settings%ROWTYPE;
  v_tol numeric;
  v_rl record;
  v_actual numeric;
  v_plan numeric;
  v_dev numeric;
  v_max_dev numeric := 0;
  v_in_sum numeric := 0;
  v_rl_sum numeric := 0;
  v_expected numeric;
  v_bad boolean := false;
  v_extra uuid[];
  v_ctl jsonb;
  v_deviation boolean := false;
  v_method text;
  v_o_items uuid[] := '{}';
  v_o_qtys numeric[] := '{}';
  v_o_whs uuid[] := '{}';
  v_o_shares numeric[] := '{}';
  v_o_refs numeric[] := '{}';
  v_o_w numeric[] := '{}';
  v_o_cost numeric[] := '{}';
  v_o_unit numeric[] := '{}';
  v_o_lot uuid;
  v_o_wh uuid;
  v_share numeric;
  v_ref numeric;
  v_w numeric;
  v_w_sum numeric := 0;
  v_alloc numeric := 0;
  v_n integer;
  v_outputs jsonb := '[]'::jsonb;
  v_id uuid;
  v_number integer;
  i integer;
  v_plan_id uuid;
  v_plan_item uuid;
  v_plan_status text;
BEGIN
  PERFORM public.assert_business_type('production');
  IF NOT public.has_permission('prod_production') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  IF p_data IS NULL OR jsonb_typeof(p_data) <> 'object' THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  v_doc_date := COALESCE(public.prod_jts(p_data, 'doc_date'), now());
  v_biz := public.prod_biz_date(v_doc_date);
  v_warehouse_id := public.prod_juuid(p_data, 'warehouse_id');
  v_output_warehouse_id := public.prod_juuid(p_data, 'output_warehouse_id');
  v_hdr_item := public.prod_juuid(p_data, 'output_item_id');
  v_hdr_qty := public.prod_jnum(p_data, 'output_qty', 3);
  v_note := public.prod_jtext(p_data, 'note', 500);
  v_recipe_id := public.prod_juuid(p_data, 'recipe_id');
  v_method := COALESCE(public.prod_jtext(p_data, 'allocation_method', 20), 'mass');
  v_plan_id := public.prod_juuid(p_data, 'plan_id');
  v_id := gen_random_uuid();
  v_ctl := public.prod_ctl_ctx(p_data, v_biz, 'prod_productions');

  IF v_method NOT IN ('mass', 'value', 'fixed') THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'allocation_method';
  END IF;

  PERFORM public.prod_require_warehouse(v_company_id, v_warehouse_id);
  v_output_warehouse_id := COALESCE(v_output_warehouse_id, v_warehouse_id);

  -- Output list (main first).
  IF p_data->'outputs' IS NULL OR jsonb_typeof(p_data->'outputs') = 'null' THEN
    IF v_hdr_item IS NULL OR v_hdr_qty IS NULL OR v_hdr_qty <= 0 THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;
    v_o_items := ARRAY[v_hdr_item];
    v_o_qtys := ARRAY[v_hdr_qty];
    v_o_whs := ARRAY[v_output_warehouse_id];
    v_o_shares := ARRAY[NULL::numeric];
    v_o_refs := ARRAY[NULL::numeric];
  ELSE
    IF jsonb_typeof(p_data->'outputs') <> 'array'
       OR jsonb_array_length(p_data->'outputs') NOT BETWEEN 1 AND 20 THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'outputs';
    END IF;
    FOR v_line IN SELECT * FROM jsonb_array_elements(p_data->'outputs')
    LOOP
      IF jsonb_typeof(v_line) <> 'object' THEN
        RAISE EXCEPTION 'invalid_input' USING DETAIL = 'outputs';
      END IF;
      v_item_id := public.prod_juuid(v_line, 'item_id');
      v_qty := public.prod_jnum(v_line, 'qty', 3);
      v_o_wh := COALESCE(public.prod_juuid(v_line, 'output_warehouse_id'), v_output_warehouse_id);
      v_share := public.prod_jnum(v_line, 'share_pct', 4);
      v_ref := public.prod_jnum(v_line, 'ref_price', 2);
      IF v_item_id IS NULL OR v_qty IS NULL OR v_qty <= 0 OR v_item_id = ANY (v_o_items)
         OR (v_share IS NOT NULL AND v_share NOT BETWEEN 0 AND 100)
         OR (v_ref IS NOT NULL AND v_ref < 0) THEN
        RAISE EXCEPTION 'invalid_input' USING DETAIL = 'outputs';
      END IF;
      v_o_items := v_o_items || v_item_id;
      v_o_qtys := v_o_qtys || v_qty;
      v_o_whs := v_o_whs || v_o_wh;
      v_o_shares := array_append(v_o_shares, v_share);
      v_o_refs := array_append(v_o_refs, v_ref);
    END LOOP;
    IF (v_hdr_item IS NOT NULL AND v_hdr_item <> v_o_items[1])
       OR (v_hdr_qty IS NOT NULL AND v_hdr_qty <> v_o_qtys[1]) THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'outputs';
    END IF;
  END IF;
  v_n := cardinality(v_o_items);
  v_output_item_id := v_o_items[1];
  v_output_qty := v_o_qtys[1];

  -- Output items / warehouses + allocation weights.
  FOR i IN 1 .. v_n
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM public.prod_warehouses
      WHERE id = v_o_whs[i] AND company_id = v_company_id AND is_active
    ) THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;
    SELECT item_type, is_active, unit, weight_kg, sale_price
    INTO v_out_type, v_out_active, v_out_unit, v_out_weight, v_out_sale
    FROM public.prod_items
    WHERE id = v_o_items[i] AND company_id = v_company_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'not_found';
    END IF;
    IF NOT v_out_active OR v_out_type NOT IN ('finished', 'semi') THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;
    IF v_n = 1 THEN
      v_w := 1;
    ELSIF v_method = 'mass' THEN
      v_w := public.prod_qty_kg(v_o_qtys[i], v_out_unit, v_out_weight);
      IF v_w IS NULL THEN
        RAISE EXCEPTION 'invalid_input' USING DETAIL = 'output_weight';
      END IF;
    ELSIF v_method = 'value' THEN
      v_ref := COALESCE(v_o_refs[i], v_out_sale);
      IF v_ref IS NULL THEN
        RAISE EXCEPTION 'invalid_input' USING DETAIL = 'ref_price';
      END IF;
      v_o_refs[i] := v_ref;
      v_w := v_ref * v_o_qtys[i];
    ELSE
      IF v_o_shares[i] IS NULL THEN
        RAISE EXCEPTION 'invalid_input' USING DETAIL = 'share_pct';
      END IF;
      v_w := v_o_shares[i];
    END IF;
    v_o_w := v_o_w || v_w;
    v_w_sum := v_w_sum + v_w;
  END LOOP;
  IF v_n > 1 THEN
    IF v_method = 'fixed' AND v_w_sum <> 100 THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'share_pct';
    END IF;
    IF v_w_sum <= 0 THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = CASE v_method WHEN 'mass' THEN 'output_weight'
        WHEN 'value' THEN 'ref_price' ELSE 'share_pct' END;
    END IF;
  END IF;

  IF v_recipe_id IS NOT NULL THEN
    SELECT item_id, version, output_qty INTO v_recipe_item_id, v_recipe_version, v_recipe_out
    FROM public.prod_recipes
    WHERE id = v_recipe_id AND company_id = v_company_id
    FOR SHARE;
    IF NOT FOUND OR v_recipe_item_id <> v_output_item_id THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;
  END IF;

  IF jsonb_typeof(p_data->'components') IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;
  IF jsonb_array_length(p_data->'components') NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  FOR v_line IN SELECT * FROM jsonb_array_elements(p_data->'components')
  LOOP
    v_item_id := public.prod_juuid(v_line, 'item_id');
    v_qty := public.prod_jnum(v_line, 'qty', 3);
    v_planned_qty := public.prod_jnum(v_line, 'planned_qty', 4);
    IF v_item_id IS NULL OR v_qty IS NULL OR v_qty <= 0
       OR v_item_id = ANY (v_o_items)
       OR v_item_id = ANY (v_item_ids)
       OR (v_planned_qty IS NOT NULL AND v_planned_qty < 0) THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;
    v_item_ids := v_item_ids || v_item_id;
    v_qtys := v_qtys || v_qty;
    v_planned := array_append(v_planned, v_planned_qty);
    v_picks := array_append(v_picks, v_line->'lots');
  END LOOP;

  IF (SELECT count(*) FROM public.prod_items
      WHERE company_id = v_company_id AND id = ANY (v_item_ids)) <> cardinality(v_item_ids) THEN
    RAISE EXCEPTION 'not_found';
  END IF;
  PERFORM public.prod_assert_items_active(v_company_id, v_item_ids); -- 23.11 (#11) components

  -- 19: optional plan line (row FOR UPDATE before the period row).
  IF v_plan_id IS NOT NULL THEN
    SELECT item_id, status INTO v_plan_item, v_plan_status
    FROM public.prod_production_plans
    WHERE id = v_plan_id AND company_id = v_company_id
    FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'not_found';
    END IF;
    IF v_plan_status <> 'planned' THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'plan_not_open';
    END IF;
    IF v_plan_item <> v_output_item_id THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'plan_item';
    END IF;
  END IF;

  PERFORM public.prod_assert_date(v_company_id, v_biz, 'create', p_data, 'prod_productions', v_id);

  -- Rule 1 (17): yield against the recipe, MAIN output only.
  IF v_recipe_id IS NULL THEN
    PERFORM public.prod_ctl_require(v_company_id, 'production_no_recipe', p_data, 'prod_productions', v_id,
      jsonb_build_object('output_item_id', v_output_item_id, 'output_qty', v_output_qty));
  ELSE
    v_set := public.prod_ctl_settings(v_company_id);
    v_tol := v_set.production_tolerance_pct / 100;
    FOR v_rl IN
      SELECT l.item_id, l.qty
      FROM public.prod_recipe_lines l
      WHERE l.recipe_id = v_recipe_id AND l.company_id = v_company_id
    LOOP
      v_plan := v_rl.qty * v_output_qty / v_recipe_out;
      v_actual := COALESCE((SELECT q FROM unnest(v_item_ids, v_qtys) AS c(id, q) WHERE c.id = v_rl.item_id), 0);
      v_in_sum := v_in_sum + v_actual;
      v_rl_sum := v_rl_sum + v_rl.qty;
      IF v_plan > 0 THEN
        v_dev := abs(v_actual - v_plan) / v_plan;
        v_max_dev := GREATEST(v_max_dev, v_dev);
        IF v_dev > v_tol THEN
          v_bad := true;
        END IF;
      END IF;
      FOR i IN 1 .. cardinality(v_item_ids)
      LOOP
        IF v_item_ids[i] = v_rl.item_id THEN
          v_planned[i] := round(v_plan, 4);
        END IF;
      END LOOP;
    END LOOP;

    SELECT array_agg(c.id) INTO v_extra
    FROM unnest(v_item_ids) AS c(id)
    WHERE NOT EXISTS (SELECT 1 FROM public.prod_recipe_lines l
                      WHERE l.recipe_id = v_recipe_id AND l.company_id = v_company_id AND l.item_id = c.id);
    IF v_extra IS NOT NULL THEN
      v_bad := true;
    END IF;

    IF v_rl_sum > 0 THEN
      v_expected := v_recipe_out * v_in_sum / v_rl_sum;
      IF v_expected <= 0 OR abs(v_output_qty - v_expected) / v_expected > v_tol THEN
        v_bad := true;
      END IF;
    END IF;

    IF v_bad THEN
      PERFORM public.prod_ctl_require(v_company_id, 'production_yield', p_data, 'prod_productions', v_id,
        jsonb_build_object('recipe_id', v_recipe_id, 'output_qty', v_output_qty,
                           'expected_output', round(v_expected, 3), 'max_component_dev_pct', round(v_max_dev * 100, 2),
                           'extra_components', to_jsonb(v_extra), 'tolerance_pct', v_set.production_tolerance_pct));
    END IF;
  END IF;

  PERFORM public.prod_lock_items_share(v_company_id, v_o_items || v_item_ids);

  -- Stock locks (sorted; source warehouse only), then consume under them.
  PERFORM public.prod_lock_stock(v_company_id, v_warehouse_id, v_item_ids);

  FOR i IN 1 .. cardinality(v_item_ids)
  LOOP
    v_res := public.prod_consume(v_company_id, v_warehouse_id, v_item_ids[i], v_qtys[i],
                                 'production', v_id, v_picks[i], 'strict', v_ctl);
    v_line_cost := (v_res->>'cost')::numeric;
    v_totals := v_totals || v_line_cost;
    v_costs := v_costs || round(v_line_cost / v_qtys[i], 2);
    v_total_cost := v_total_cost + v_line_cost;
    v_deviation := v_deviation OR COALESCE((v_res->>'deviation')::boolean, false);
  END LOOP;

  IF v_total_cost >= 1e12 THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  -- Cost split (last output takes the rounding remainder).
  FOR i IN 1 .. v_n
  LOOP
    IF i < v_n THEN
      v_line_cost := round(v_total_cost * v_o_w[i] / v_w_sum, 2);
      v_alloc := v_alloc + v_line_cost;
    ELSE
      v_line_cost := v_total_cost - v_alloc;
    END IF;
    IF v_line_cost < 0 THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'allocation';
    END IF;
    v_o_cost := v_o_cost || v_line_cost;
    v_unit_cost := round(v_line_cost / v_o_qtys[i], 2);
    IF v_unit_cost >= 1e12 THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;
    v_o_unit := v_o_unit || v_unit_cost;
  END LOOP;
  v_unit_cost := v_o_unit[1];

  PERFORM pg_advisory_xact_lock(hashtextextended('prod_production_no:' || v_company_id::text, 0));
  SELECT COALESCE(max(number), 0) + 1 INTO v_number
  FROM public.prod_productions WHERE company_id = v_company_id;

  SELECT full_name INTO v_user_name FROM public.users WHERE id = auth.uid();

  INSERT INTO public.prod_productions (
    id, company_id, number, doc_date, warehouse_id, output_warehouse_id, output_item_id, output_qty,
    total_cost, unit_cost, note, status, created_by, created_by_name,
    recipe_id, recipe_version, lot_pick_deviation, allocation_method
  ) VALUES (
    v_id, v_company_id, v_number, v_doc_date, v_warehouse_id, v_o_whs[1], v_output_item_id, v_output_qty,
    v_total_cost, v_unit_cost, v_note, 'posted', auth.uid(), v_user_name,
    v_recipe_id, v_recipe_version, v_deviation, v_method
  );

  FOR i IN 1 .. cardinality(v_item_ids)
  LOOP
    INSERT INTO public.prod_production_components (
      company_id, production_id, item_id, qty, unit_cost, total, planned_qty
    ) VALUES (
      v_company_id, v_id, v_item_ids[i], v_qtys[i], v_costs[i], v_totals[i], v_planned[i]
    );
  END LOOP;

  FOR i IN 1 .. v_n
  LOOP
    v_o_lot := public.prod_add_lot(
      v_company_id, v_o_whs[i], v_o_items[i], v_o_qtys[i], v_o_unit[i],
      NULL, NULL, NULL, 'production', v_id, NULL,
      public.prod_lot_expiry(v_company_id, v_o_items[i], v_doc_date),
      v_doc_date, NULL
    );
    v_share := CASE WHEN v_n = 1 THEN 100 ELSE round(v_o_w[i] * 100 / v_w_sum, 6) END;
    INSERT INTO public.prod_production_outputs (
      company_id, production_id, sort_order, item_id, warehouse_id, qty, share_pct, ref_price,
      cost, unit_cost, lot_id
    ) VALUES (
      v_company_id, v_id, i - 1, v_o_items[i], v_o_whs[i], v_o_qtys[i], v_share, v_o_refs[i],
      v_o_cost[i], v_o_unit[i], v_o_lot
    );
    v_outputs := v_outputs || jsonb_build_array(jsonb_build_object(
      'item_id', v_o_items[i], 'qty', v_o_qtys[i], 'cost', v_o_cost[i], 'unit_cost', v_o_unit[i],
      'share_pct', v_share, 'lot_id', v_o_lot
    ));
  END LOOP;

  IF v_plan_id IS NOT NULL THEN
    UPDATE public.prod_production_plans
    SET status = 'done', production_id = v_id, updated_at = now(), updated_by = auth.uid()
    WHERE id = v_plan_id AND company_id = v_company_id;
  END IF;

  RETURN jsonb_build_object(
    'id', v_id, 'number', v_number, 'total_cost', v_total_cost, 'unit_cost', v_unit_cost,
    'allocation_method', v_method, 'outputs', v_outputs, 'plan_id', v_plan_id
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.prod_report_turnover(p_from date, p_to date, p_warehouse uuid DEFAULT NULL::uuid, p_group uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_from_ts timestamptz;
  v_to_ts timestamptz;
  v_result jsonb;
BEGIN
  PERFORM public.assert_business_type('production');
  IF NOT public.has_permission('prod_stock') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  IF p_to IS NULL OR NOT isfinite(p_to) OR (p_from IS NOT NULL AND (NOT isfinite(p_from) OR p_from > p_to)) THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;
  IF p_warehouse IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.prod_warehouses WHERE id = p_warehouse AND company_id = v_company_id
  ) THEN
    RAISE EXCEPTION 'not_found';
  END IF;
  IF p_group IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.prod_item_groups WHERE id = p_group AND company_id = v_company_id
  ) THEN
    RAISE EXCEPTION 'not_found';
  END IF;

  v_from_ts := CASE WHEN p_from IS NOT NULL THEN public.prod_day_start(p_from) END;
  v_to_ts := public.prod_day_start(p_to + 1);

  WITH ev AS (
    -- 23.11 (#14): bucketed by the DOCUMENT date (as the P&L), not insert time.
    SELECT * FROM (
    SELECT m.warehouse_id, m.item_id, m.qty, m.qty * m.unit_cost AS value, m.doc_type, m.is_reversal,
           COALESCE(public.prod_mv_doc_ts(v_company_id, m.doc_type, m.doc_id), m.created_at) AS ts, m.fat_pct
    FROM public.prod_stock_movements m
    WHERE m.company_id = v_company_id AND m.lot_id IS NOT NULL
      AND (p_warehouse IS NULL OR m.warehouse_id = p_warehouse)
      AND (p_group IS NULL OR EXISTS (SELECT 1 FROM public.prod_items i
                                      WHERE i.id = m.item_id AND i.company_id = v_company_id AND i.group_id = p_group))
    ) mv WHERE mv.ts < v_to_ts
    UNION ALL
    SELECT l.warehouse_id, l.item_id, l.opening_qty, l.opening_qty * l.unit_cost, 'opening', false,
           COALESCE(l.received_at, l.created_at), l.fat_pct
    FROM public.prod_lots l
    WHERE l.company_id = v_company_id AND l.is_opening AND l.opening_qty <> 0
      AND COALESCE(l.received_at, l.created_at) < v_to_ts
      AND (p_warehouse IS NULL OR l.warehouse_id = p_warehouse)
      AND (p_group IS NULL OR EXISTS (SELECT 1 FROM public.prod_items i
                                      WHERE i.id = l.item_id AND i.company_id = v_company_id AND i.group_id = p_group))
  ),
  cl AS (
    SELECT ev.*,
           (v_from_ts IS NOT NULL AND ev.ts < v_from_ts) AS is_open,
           CASE WHEN ev.is_reversal THEN ev.qty < 0 ELSE ev.qty > 0 END AS is_in
    FROM ev
  ),
  k AS (
    SELECT warehouse_id, item_id,
      COALESCE(sum(qty) FILTER (WHERE is_open), 0) AS o_q,
      COALESCE(sum(value) FILTER (WHERE is_open), 0) AS o_v,
      COALESCE(sum(qty) FILTER (WHERE NOT is_open AND is_in), 0) AS i_q,
      COALESCE(sum(value) FILTER (WHERE NOT is_open AND is_in), 0) AS i_v,
      COALESCE(-sum(qty) FILTER (WHERE NOT is_open AND NOT is_in), 0) AS x_q,
      COALESCE(-sum(value) FILTER (WHERE NOT is_open AND NOT is_in), 0) AS x_v,
      sum(qty) AS c_q, sum(value) AS c_v,
      sum(qty) FILTER (WHERE fat_pct IS NOT NULL) AS f_q,
      sum(qty * fat_pct) FILTER (WHERE fat_pct IS NOT NULL) AS f_s
    FROM cl
    GROUP BY warehouse_id, item_id
  ),
  dt AS (
    SELECT warehouse_id, item_id, jsonb_object_agg(doc_type, jsonb_build_object(
             'in_qty', round(iq, 3), 'in_value', round(iv, 2), 'out_qty', round(xq, 3), 'out_value', round(xv, 2))) AS j
    FROM (
      SELECT warehouse_id, item_id, doc_type,
             COALESCE(sum(qty) FILTER (WHERE is_in), 0) AS iq, COALESCE(sum(value) FILTER (WHERE is_in), 0) AS iv,
             COALESCE(-sum(qty) FILTER (WHERE NOT is_in), 0) AS xq, COALESCE(-sum(value) FILTER (WHERE NOT is_in), 0) AS xv
      FROM cl WHERE NOT is_open
      GROUP BY warehouse_id, item_id, doc_type
    ) z
    GROUP BY warehouse_id, item_id
  ),
  r AS (
    SELECT k.*, dt.j, w.name AS wname, i.name AS iname, i.unit AS iunit
    FROM k
    LEFT JOIN dt ON dt.warehouse_id = k.warehouse_id AND dt.item_id = k.item_id
    LEFT JOIN public.prod_warehouses w ON w.id = k.warehouse_id AND w.company_id = v_company_id
    LEFT JOIN public.prod_items i ON i.id = k.item_id AND i.company_id = v_company_id
    WHERE abs(k.o_q) > 0.0005 OR abs(k.i_q) > 0.0005 OR abs(k.x_q) > 0.0005 OR abs(k.c_q) > 0.0005
       OR abs(k.o_v) > 0.005 OR abs(k.i_v) > 0.005 OR abs(k.x_v) > 0.005 OR abs(k.c_v) > 0.005
  )
  SELECT jsonb_build_object(
    'from', p_from, 'to', p_to, 'warehouse_id', p_warehouse, 'group_id', p_group,
    'rows', COALESCE((SELECT jsonb_agg(jsonb_build_object(
        'warehouse_id', r.warehouse_id, 'warehouse_name', r.wname,
        'item_id', r.item_id, 'item_name', r.iname, 'item_unit', r.iunit,
        'opening_qty', round(r.o_q, 3), 'opening_value', round(r.o_v, 2),
        'in_qty', round(r.i_q, 3), 'in_value', round(r.i_v, 2),
        'out_qty', round(r.x_q, 3), 'out_value', round(r.x_v, 2),
        'closing_qty', round(r.c_q, 3), 'closing_value', round(r.c_v, 2),
        'closing_fat', CASE WHEN abs(COALESCE(r.f_q, 0)) > 0.0005 THEN round(r.f_s / r.f_q, 3) END,
        'by_doc_type', COALESCE(r.j, '{}'::jsonb)
      ) ORDER BY r.iname, r.item_id, r.wname, r.warehouse_id) FROM r), '[]'::jsonb),
    'totals', (SELECT jsonb_build_object(
        'opening_value', round(COALESCE(sum(r.o_v), 0), 2), 'in_value', round(COALESCE(sum(r.i_v), 0), 2),
        'out_value', round(COALESCE(sum(r.x_v), 0), 2), 'closing_value', round(COALESCE(sum(r.c_v), 0), 2)) FROM r)
  ) INTO v_result;

  RETURN v_result;
END;
$function$;

CREATE OR REPLACE FUNCTION public.prod_create_sale_return(p_data jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_user_name text;
  v_doc_date timestamptz;
  v_sale_id uuid;
  v_sale record;
  v_wh uuid;
  v_reason text;
  v_note text;
  v_line jsonb;
  v_si_ids uuid[] := '{}';
  v_qtys numeric[] := '{}';
  v_restocks boolean[] := '{}';
  v_any_restock boolean := false;
  v_si_id uuid;
  v_qty numeric;
  v_restock boolean;
  v_si record;
  v_done record;
  v_avail numeric;
  v_amount numeric;
  v_vat numeric;
  v_lot_ids uuid[];
  v_lot_av numeric[];
  v_lot_cost numeric[];
  v_take numeric[];
  v_sum_av numeric;
  v_left numeric;
  v_add numeric;
  v_pass integer;
  v_e record;
  v_line_cost numeric;
  v_line_lots jsonb;
  v_items_out jsonb := '[]'::jsonb;
  v_subtotal numeric := 0;
  v_vat_total numeric := 0;
  v_cost_total numeric := 0;
  v_loss numeric := 0;
  v_src record;
  v_new_lot uuid;
  v_out jsonb;
  v_lots_out jsonb;
  v_restock_items uuid[] := '{}';
  v_id uuid;
  v_number integer;
  i integer;
  k integer;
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

  v_doc_date := COALESCE(public.prod_jts(p_data, 'doc_date'), now());
  v_sale_id := public.prod_juuid(p_data, 'sale_id');
  v_wh := public.prod_juuid(p_data, 'warehouse_id');
  v_reason := public.prod_jtext(p_data, 'reason', 200);
  v_note := public.prod_jtext(p_data, 'note', 500);
  v_id := gen_random_uuid();

  IF v_sale_id IS NULL THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;
  IF jsonb_typeof(p_data->'items') IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;
  IF jsonb_array_length(p_data->'items') NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  FOR v_line IN SELECT * FROM jsonb_array_elements(p_data->'items')
  LOOP
    v_si_id := public.prod_juuid(v_line, 'sale_item_id');
    v_qty := public.prod_jnum(v_line, 'qty', 3);
    v_restock := COALESCE(public.prod_jbool(v_line, 'restock'), true);
    IF v_si_id IS NULL OR v_qty IS NULL OR v_qty <= 0 OR v_si_id = ANY (v_si_ids) THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;
    v_si_ids := v_si_ids || v_si_id;
    v_qtys := v_qtys || v_qty;
    v_restocks := v_restocks || v_restock;
    v_any_restock := v_any_restock OR v_restock;
  END LOOP;

  PERFORM public.prod_assert_date(v_company_id, public.prod_biz_date(v_doc_date), 'create',
                                  p_data, 'prod_sale_returns', v_id);

  -- Sale row lock: serialises returns of this sale and its cancellation.
  SELECT s.id, s.status, s.customer_id, s.warehouse_id, s.vat_rate, s.doc_date INTO v_sale
  FROM public.prod_sales s
  WHERE s.id = v_sale_id AND s.company_id = v_company_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not_found';
  END IF;
  IF v_sale.status <> 'posted' THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;
  -- Audit 20.11 (#7): a return cannot be dated before its sale.
  IF public.prod_biz_date(v_doc_date) < public.prod_biz_date(v_sale.doc_date) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'return_before_sale';
  END IF;

  v_wh := COALESCE(v_wh, v_sale.warehouse_id);
  IF v_any_restock THEN
    PERFORM public.prod_require_warehouse(v_company_id, v_wh);
  ELSIF NOT EXISTS (SELECT 1 FROM public.prod_warehouses WHERE id = v_wh AND company_id = v_company_id) THEN
    RAISE EXCEPTION 'not_found';
  END IF;

  IF (SELECT count(*) FROM public.prod_sale_items
      WHERE company_id = v_company_id AND sale_id = v_sale_id AND id = ANY (v_si_ids)) <> cardinality(v_si_ids) THEN
    RAISE EXCEPTION 'not_found';
  END IF;

  -- Plan every line (amounts, lot split) before writing anything.
  FOR i IN 1 .. cardinality(v_si_ids)
  LOOP
    SELECT si.id, si.item_id, si.unit, si.qty, si.price, si.discount_pct, si.amount, si.vat_amount, si.lots,
           it.unit AS cur_unit
    INTO v_si
    FROM public.prod_sale_items si
    JOIN public.prod_items it ON it.id = si.item_id AND it.company_id = si.company_id
    WHERE si.id = v_si_ids[i] AND si.company_id = v_company_id;

    SELECT COALESCE(sum(ri.qty), 0) AS qty, COALESCE(sum(ri.amount), 0) AS amount,
           COALESCE(sum(ri.vat_amount), 0) AS vat
    INTO v_done
    FROM public.prod_sale_return_items ri
    JOIN public.prod_sale_returns r ON r.id = ri.return_id AND r.company_id = ri.company_id
    WHERE ri.company_id = v_company_id AND ri.sale_item_id = v_si.id AND r.status = 'posted';

    v_avail := v_si.qty - v_done.qty;
    IF v_qtys[i] > v_avail THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'over_return';
    END IF;

    IF v_restocks[i] AND v_si.cur_unit <> v_si.unit THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'unit_changed';
    END IF;
    IF v_restocks[i] THEN
      v_restock_items := v_restock_items || v_si.item_id;
    END IF;

    -- Credit (capped by the uncredited rest; exact rest on completion).
    IF v_qtys[i] = v_avail THEN
      v_amount := v_si.amount - v_done.amount;
      v_vat := v_si.vat_amount - v_done.vat;
    ELSE
      v_amount := LEAST(round(v_qtys[i] * v_si.price * (1 - v_si.discount_pct / 100), 2), v_si.amount - v_done.amount);
      v_vat := LEAST(round(v_amount * v_sale.vat_rate / 100, 2), v_si.vat_amount - v_done.vat);
    END IF;
    v_amount := GREATEST(v_amount, 0);
    v_vat := GREATEST(v_vat, 0);

    -- Lot split: avail per original lot of this line.
    v_lot_ids := '{}';
    v_lot_av := '{}';
    v_lot_cost := '{}';
    v_sum_av := 0;
    FOR v_e IN
      SELECT (e.value->>'lot_id')::uuid AS lot_id,
             sum((e.value->>'qty')::numeric) AS qty,
             max((e.value->>'unit_cost')::numeric) AS unit_cost,
             min(e.ord) AS ord
      FROM jsonb_array_elements(v_si.lots) WITH ORDINALITY AS e(value, ord)
      GROUP BY 1
      ORDER BY min(e.ord)
    LOOP
      v_avail := v_e.qty - COALESCE((
        SELECT sum((x.value->>'qty')::numeric)
        FROM public.prod_sale_return_items ri
        JOIN public.prod_sale_returns r ON r.id = ri.return_id AND r.company_id = ri.company_id
        CROSS JOIN LATERAL jsonb_array_elements(ri.lots) AS x(value)
        WHERE ri.company_id = v_company_id AND ri.sale_item_id = v_si.id AND r.status = 'posted'
          AND (x.value->>'origin_lot_id')::uuid = v_e.lot_id
      ), 0);
      IF v_avail > 0 THEN
        v_lot_ids := v_lot_ids || v_e.lot_id;
        v_lot_av := v_lot_av || v_avail;
        v_lot_cost := v_lot_cost || v_e.unit_cost;
        v_sum_av := v_sum_av + v_avail;
      END IF;
    END LOOP;
    IF v_sum_av < v_qtys[i] THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'over_return';
    END IF;

    v_take := '{}';
    v_left := v_qtys[i];
    FOR k IN 1 .. cardinality(v_lot_ids)
    LOOP
      v_take := v_take || trunc(v_qtys[i] * v_lot_av[k] / v_sum_av, 3);
      v_left := v_left - v_take[k];
    END LOOP;
    -- remainder (< 0.001 per lot): 0.001 at a time, lots in order, round robin
    v_pass := 0;
    WHILE v_left > 0 LOOP
      v_pass := v_pass + 1;
      IF v_pass > 1000 THEN
        RAISE EXCEPTION 'invalid_input' USING DETAIL = 'over_return';
      END IF;
      FOR k IN 1 .. cardinality(v_lot_ids)
      LOOP
        EXIT WHEN v_left <= 0;
        v_add := LEAST(v_left, 0.001, v_lot_av[k] - v_take[k]);
        v_take[k] := v_take[k] + v_add;
        v_left := v_left - v_add;
      END LOOP;
    END LOOP;
    IF v_left <> 0 THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'over_return';
    END IF;

    v_line_cost := 0;
    v_line_lots := '[]'::jsonb;
    FOR k IN 1 .. cardinality(v_lot_ids)
    LOOP
      CONTINUE WHEN v_take[k] <= 0;
      v_line_cost := v_line_cost + round(v_take[k] * v_lot_cost[k], 2);
      v_line_lots := v_line_lots || jsonb_build_array(jsonb_build_object(
        'origin_lot_id', v_lot_ids[k], 'qty', v_take[k], 'unit_cost', v_lot_cost[k]
      ));
    END LOOP;

    v_subtotal := v_subtotal + v_amount;
    v_vat_total := v_vat_total + v_vat;
    v_cost_total := v_cost_total + v_line_cost;
    IF NOT v_restocks[i] THEN
      v_loss := v_loss + v_line_cost;
    END IF;

    v_items_out := v_items_out || jsonb_build_array(jsonb_build_object(
      'sale_item_id', v_si.id, 'item_id', v_si.item_id, 'qty', v_qtys[i], 'restock', v_restocks[i],
      'price', v_si.price, 'discount_pct', v_si.discount_pct,
      'amount', v_amount, 'vat_amount', v_vat, 'cost', v_line_cost, 'lots', v_line_lots
    ));
  END LOOP;

  PERFORM public.prod_lock_items_share(v_company_id, v_restock_items);

  PERFORM pg_advisory_xact_lock(hashtextextended('prod_sale_return_no:' || v_company_id::text, 0));
  SELECT COALESCE(max(number), 0) + 1 INTO v_number
  FROM public.prod_sale_returns WHERE company_id = v_company_id;

  SELECT full_name INTO v_user_name FROM public.users WHERE id = auth.uid();

  INSERT INTO public.prod_sale_returns (
    id, company_id, number, doc_date, sale_id, customer_id, warehouse_id, reason, note,
    subtotal, vat_amount, total, cost_total, loss_cost, status, created_by, created_by_name
  ) VALUES (
    v_id, v_company_id, v_number, v_doc_date, v_sale_id, v_sale.customer_id, v_wh, v_reason, v_note,
    v_subtotal, v_vat_total, v_subtotal + v_vat_total, v_cost_total, v_loss, 'posted', auth.uid(), v_user_name
  );

  -- Lines + restock lots ('prod_lot_no' is the last lock).
  i := 0;
  FOR v_out IN SELECT * FROM jsonb_array_elements(v_items_out)
  LOOP
    v_lots_out := '[]'::jsonb;
    FOR v_e IN SELECT * FROM jsonb_array_elements(v_out->'lots') AS x(value)
    LOOP
      v_new_lot := NULL;
      IF (v_out->>'restock')::boolean THEN
        SELECT l.id, l.unit_cost, l.fat_pct, l.protein_pct, l.supplier_id, l.expiry_date, l.received_at,
               l.hold_status, l.hold_reason, l.hold_at, l.hold_by
        INTO v_src
        FROM public.prod_lots l
        WHERE l.id = (v_e.value->>'origin_lot_id')::uuid AND l.company_id = v_company_id;
        v_new_lot := public.prod_add_lot(
          v_company_id, v_wh, (v_out->>'item_id')::uuid, (v_e.value->>'qty')::numeric, v_src.unit_cost,
          v_src.fat_pct, v_src.protein_pct, v_src.supplier_id, 'sale_return', v_id, v_src.id,
          v_src.expiry_date, v_src.received_at, NULL
        );
        -- 23.11 (#15): the restocked lot keeps the source lot's hold.
        IF v_src.hold_status <> 'free' THEN
          UPDATE public.prod_lots
          SET hold_status = v_src.hold_status, hold_reason = v_src.hold_reason,
              hold_at = v_src.hold_at, hold_by = v_src.hold_by
          WHERE id = v_new_lot AND company_id = v_company_id;
        END IF;
      END IF;
      v_lots_out := v_lots_out || jsonb_build_array(v_e.value || jsonb_build_object('lot_id', v_new_lot));
    END LOOP;

    INSERT INTO public.prod_sale_return_items (
      company_id, return_id, sale_item_id, item_id, sort_order, qty, restock, price, discount_pct,
      amount, vat_amount, total, cost, lots
    ) VALUES (
      v_company_id, v_id, (v_out->>'sale_item_id')::uuid, (v_out->>'item_id')::uuid, i,
      (v_out->>'qty')::numeric, (v_out->>'restock')::boolean, (v_out->>'price')::numeric,
      (v_out->>'discount_pct')::numeric, (v_out->>'amount')::numeric, (v_out->>'vat_amount')::numeric,
      (v_out->>'amount')::numeric + (v_out->>'vat_amount')::numeric, (v_out->>'cost')::numeric, v_lots_out
    );
    i := i + 1;
  END LOOP;

  RETURN jsonb_build_object(
    'id', v_id, 'number', v_number,
    'subtotal', v_subtotal, 'vat_amount', v_vat_total, 'total', v_subtotal + v_vat_total,
    'cost_total', v_cost_total, 'loss_cost', v_loss
  );
END;
$function$;

COMMIT;
