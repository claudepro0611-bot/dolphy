-- Production suppliers: OPENING BALANCE (boshlang'ich qoldiq).
--
-- WHAT
--   1) prod_suppliers.opening_balance numeric(14,2) NOT NULL DEFAULT 0
--      Same sign as the supplier debt: > 0 = we owe the supplier (debt),
--      < 0 = advance / the supplier owes us, 0 = none.
--      prod_suppliers.opening_balance_date date NULL: business date the
--      opening balance refers to. CHECK: required when opening_balance <> 0
--      (prod_save_supplier fills it: default = today on create, the
--      supplier's creation day on update). Existing rows: 0 / NULL.
--      Both columns are readable through the existing table-level SELECT
--      grant (RLS as before); no write grant (writes ONLY via
--      prod_save_supplier). Changes are logged by the existing prod_audit
--      trigger (changed columns only).
--   2) VIEW prod_supplier_balances (CREATE OR REPLACE, same 7 columns /
--      types / security_invoker, + opening_balance appended):
--      purchased / paid unchanged (pure documents),
--      debt = opening_balance + purchased - paid.
--      prod_create_supplier_payment's payment_over_debt check reads this
--      view, so it includes the opening balance without a change.
--   3) VIEW prod_supplier_ageing (CREATE OR REPLACE, same columns):
--      balance = opening_balance + charges - paid (= balances.debt).
--      A positive opening is the OLDEST charge (FIFO: payments cover it
--      first), due = opening_balance_date (else the creation day); a
--      negative opening is an extra credit next to the payments.
--   4) prod_notifications() 'overdue_suppliers': same treatment (positive
--      opening overdue once its date < today; negative = credit). Rest of
--      the function is the live definition, unchanged.
--   5) prod_save_supplier(p_id, p_data): optional keys opening_balance
--      (number, |x| < 1e12; absent / null = keep on update, 0 on create)
--      and opening_balance_date ('YYYY-MM-DD'; absent = keep; null = the
--      default). Permission: same rule as milk_price_per_kg - with
--      approvals ON, a non owner / admin may not set a non-zero opening on
--      create nor change opening_balance / its date on update ->
--      'forbidden' DETAIL 'supplier_opening_change'. Date guards (period
--      lock only, no backdate rule: an opening is backdated by nature):
--      an opening dated <= locked_until can not be created, changed or
--      removed -> 'period_closed' DETAIL lock date; date > today ->
--      invalid_input DETAIL 'future_date'.
--
-- NOT CHANGED (checked against the live DB): prod_cash_flow_part / cash
--   (an opening balance is not a cash movement), prod_pnl / reports (no
--   supplier payables there), prod_onboarding_status (count only),
--   receipts / milk / corrections / payments RPCs. The akt-sverka and
--   supplier detail pages compute client-side from the tables and must
--   add the opening line themselves (read prod_suppliers.opening_balance /
--   opening_balance_date).
--
-- SAFE WITHOUT A CLIENT DEPLOY: new keys are optional; old clients keep
-- working (opening stays 0, the views' old columns are unchanged).

BEGIN;

-- ─── 1) Columns ──────────────────────────────────────────────────────────
ALTER TABLE public.prod_suppliers
  ADD COLUMN opening_balance numeric(14,2) NOT NULL DEFAULT 0,
  ADD COLUMN opening_balance_date date NULL;

ALTER TABLE public.prod_suppliers
  ADD CONSTRAINT prod_suppliers_opening_date_check
    CHECK (opening_balance = 0 OR opening_balance_date IS NOT NULL);

COMMENT ON COLUMN public.prod_suppliers.opening_balance IS
  'Opening balance (boshlang''ich qoldiq): > 0 = we owe the supplier, < 0 = advance / supplier owes us. '
  'Part of prod_supplier_balances.debt. Write ONLY via prod_save_supplier.';
COMMENT ON COLUMN public.prod_suppliers.opening_balance_date IS
  'Business date of the opening balance (required when opening_balance <> 0).';

-- Defensive: the table stays read-only for clients (no default-grant leak).
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON public.prod_suppliers FROM authenticated, anon;

-- ─── 2) prod_supplier_balances ───────────────────────────────────────────
CREATE OR REPLACE VIEW public.prod_supplier_balances
WITH (security_invoker = true)
AS
SELECT
  s.id AS supplier_id,
  s.company_id,
  (COALESCE(r.purchased, 0) + COALESCE(c.adjusted, 0))::numeric(14,2) AS purchased,
  COALESCE(p.paid, 0)::numeric(14,2) AS paid,
  (s.opening_balance + COALESCE(r.purchased, 0) + COALESCE(c.adjusted, 0) - COALESCE(p.paid, 0))::numeric(14,2) AS debt,
  r.last_receipt_at,
  p.last_payment_at,
  s.opening_balance
FROM public.prod_suppliers s
LEFT JOIN (
  SELECT prod_receipts.supplier_id, prod_receipts.company_id,
         sum(prod_receipts.total) AS purchased,
         max(prod_receipts.doc_date) AS last_receipt_at
  FROM public.prod_receipts
  WHERE prod_receipts.status = 'posted' AND prod_receipts.supplier_id IS NOT NULL
  GROUP BY prod_receipts.supplier_id, prod_receipts.company_id
) r ON r.supplier_id = s.id AND r.company_id = s.company_id
LEFT JOIN (
  SELECT rc.supplier_id, rc.company_id, sum(pc.debt_delta) AS adjusted
  FROM public.prod_price_corrections pc
  JOIN public.prod_receipts rc ON rc.id = pc.receipt_id AND rc.company_id = pc.company_id
  WHERE pc.status = 'posted' AND rc.status = 'posted' AND rc.supplier_id IS NOT NULL
  GROUP BY rc.supplier_id, rc.company_id
) c ON c.supplier_id = s.id AND c.company_id = s.company_id
LEFT JOIN (
  SELECT prod_supplier_payments.supplier_id, prod_supplier_payments.company_id,
         sum(prod_supplier_payments.amount) AS paid,
         max(prod_supplier_payments.pay_date) AS last_payment_at
  FROM public.prod_supplier_payments
  WHERE prod_supplier_payments.status = 'posted'
  GROUP BY prod_supplier_payments.supplier_id, prod_supplier_payments.company_id
) p ON p.supplier_id = s.id AND p.company_id = s.company_id;

COMMENT ON VIEW public.prod_supplier_balances IS
  'Per production supplier: purchased (posted receipts + posted price corrections), paid (posted '
  'payments), opening_balance, debt = opening_balance + purchased - paid (negative = advance).';

-- ─── 3) prod_supplier_ageing ─────────────────────────────────────────────
CREATE OR REPLACE VIEW public.prod_supplier_ageing
WITH (security_invoker = true)
AS
WITH corr AS (
  SELECT pc.receipt_id, pc.company_id, sum(pc.debt_delta) AS delta
  FROM public.prod_price_corrections pc
  WHERE pc.status = 'posted'
  GROUP BY pc.receipt_id, pc.company_id
),
pay AS (
  SELECT sp.supplier_id, sp.company_id, sum(sp.amount) AS paid
  FROM public.prod_supplier_payments sp
  WHERE sp.status = 'posted'
  GROUP BY sp.supplier_id, sp.company_id
),
-- credits = posted payments + an advance opening (negative opening_balance)
cred AS (
  SELECT s.id AS supplier_id, s.company_id,
         COALESCE(pay.paid, 0) + GREATEST(-s.opening_balance, 0) AS credit
  FROM public.prod_suppliers s
  LEFT JOIN pay ON pay.supplier_id = s.id AND pay.company_id = s.company_id
),
-- charges: a positive opening first (ord 0 = oldest), then posted receipts
ch AS (
  SELECT s.company_id, s.id AS supplier_id, 0 AS ord, NULL::timestamptz AS doc_date, 0 AS number, s.id,
         COALESCE(s.opening_balance_date, (s.created_at AT TIME ZONE 'Asia/Tashkent')::date) AS due,
         s.opening_balance AS amount
  FROM public.prod_suppliers s
  WHERE s.opening_balance > 0
  UNION ALL
  SELECT r.company_id, r.supplier_id, 1 AS ord, r.doc_date, r.number, r.id,
         COALESCE(r.due_date, (r.doc_date AT TIME ZONE 'Asia/Tashkent')::date) AS due,
         r.total + COALESCE(corr.delta, 0) AS amount
  FROM public.prod_receipts r
  LEFT JOIN corr ON corr.receipt_id = r.id AND corr.company_id = r.company_id
  WHERE r.status = 'posted' AND r.supplier_id IS NOT NULL
),
al AS (
  SELECT ch.company_id, ch.supplier_id, ch.amount,
         (now() AT TIME ZONE 'Asia/Tashkent')::date - ch.due AS days_overdue,
         GREATEST(LEAST(
           ch.amount,
           sum(ch.amount) OVER (
             PARTITION BY ch.company_id, ch.supplier_id
             ORDER BY ch.ord, ch.doc_date, ch.number, ch.id
             ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
           ) - COALESCE(cred.credit, 0)
         ), 0) AS open_amount
  FROM ch
  LEFT JOIN cred ON cred.supplier_id = ch.supplier_id AND cred.company_id = ch.company_id
),
agg AS (
  SELECT al.company_id, al.supplier_id,
         sum(al.amount) AS charged,
         sum(al.open_amount) FILTER (WHERE al.days_overdue <= 0) AS not_due,
         sum(al.open_amount) FILTER (WHERE al.days_overdue BETWEEN 1 AND 15) AS overdue_1_15,
         sum(al.open_amount) FILTER (WHERE al.days_overdue BETWEEN 16 AND 30) AS overdue_16_30,
         sum(al.open_amount) FILTER (WHERE al.days_overdue >= 31) AS overdue_31_plus
  FROM al
  GROUP BY al.company_id, al.supplier_id
)
SELECT
  s.id AS supplier_id,
  s.company_id,
  (COALESCE(agg.charged, 0) - COALESCE(cred.credit, 0))::numeric(14,2) AS balance,
  COALESCE(agg.not_due, 0)::numeric(14,2) AS not_due,
  COALESCE(agg.overdue_1_15, 0)::numeric(14,2) AS overdue_1_15,
  COALESCE(agg.overdue_16_30, 0)::numeric(14,2) AS overdue_16_30,
  COALESCE(agg.overdue_31_plus, 0)::numeric(14,2) AS overdue_31_plus
FROM public.prod_suppliers s
LEFT JOIN agg ON agg.supplier_id = s.id AND agg.company_id = s.company_id
LEFT JOIN cred ON cred.supplier_id = s.id AND cred.company_id = s.company_id;

COMMENT ON VIEW public.prod_supplier_ageing IS
  'Per production supplier: balance (= prod_supplier_balances.debt, incl. opening_balance) and the open '
  'amounts after FIFO allocation of posted payments (+ an advance opening), a positive opening being the '
  'oldest charge (due = opening_balance_date), bucketed by days past due (Asia/Tashkent business date).';

REVOKE ALL ON public.prod_supplier_balances FROM authenticated, anon;
GRANT SELECT ON public.prod_supplier_balances TO authenticated;
REVOKE ALL ON public.prod_supplier_ageing FROM authenticated, anon;
GRANT SELECT ON public.prod_supplier_ageing TO authenticated;

-- ─── 4) prod_notifications (live definition; only the supplier block changed)
CREATE OR REPLACE FUNCTION public.prod_notifications()
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_uid uuid := auth.uid();
  v_role text;
  v_today date;
  v_out jsonb := '[]'::jsonb;
  v_n bigint;
  v_bad bigint;
  v_sample jsonb;
  v_perms text[];
  v_seen timestamptz;
BEGIN
  v_company_id := public.get_company_id();
  IF v_company_id IS NULL OR v_uid IS NULL OR NOT public.production_enabled() THEN
    RETURN '[]'::jsonb;
  END IF;
  v_role := public.prod_ctl_role();
  v_today := public.prod_biz_date(now());

  IF public.has_permission('prod_lab') THEN
    SELECT count(*) INTO v_n FROM public.prod_milk_intakes
    WHERE company_id = v_company_id AND status = 'weighed';
    IF v_n > 0 THEN
      SELECT jsonb_agg(x.lbl ORDER BY x.intake_date, x.number) INTO v_sample
      FROM (
        SELECT '#' || mi.number || ' ' || COALESCE(s.name, '') || ' ' || trim_scale(mi.net_kg)::text || ' kg' AS lbl,
               mi.intake_date, mi.number
        FROM public.prod_milk_intakes mi
        LEFT JOIN public.prod_suppliers s ON s.id = mi.supplier_id AND s.company_id = mi.company_id
        WHERE mi.company_id = v_company_id AND mi.status = 'weighed'
        ORDER BY mi.intake_date, mi.number
        LIMIT 3
      ) x;
      v_out := v_out || jsonb_build_array(public.prod_notif_entry('pending_lab', 'warn', v_n, '/sut-qabuli?status=weighed', v_sample));
    END IF;
  END IF;

  IF public.has_permission('prod_stock') THEN
    -- Lots with an expiry date up to a year ahead; remaining via the
    -- (lot_id, company_id) INCLUDE (qty) index.
    WITH c AS (
      SELECT l.id, l.lot_no, l.expiry_date, i.name AS item_name,
             l.expiry_date < v_today AS expired,
             l.expiry_date <= v_today + COALESCE(i.expiry_warn_days, 3) AS soon
      FROM public.prod_lots l
      JOIN public.prod_items i ON i.id = l.item_id AND i.company_id = l.company_id
      WHERE l.company_id = v_company_id AND l.expiry_date IS NOT NULL AND l.expiry_date <= v_today + 365
    ), r AS (
      SELECT c.*
      FROM c
      WHERE c.soon
        AND (SELECT l2.opening_qty FROM public.prod_lots l2 WHERE l2.id = c.id)
            + COALESCE((SELECT sum(m.qty) FROM public.prod_stock_movements m
                        WHERE m.lot_id = c.id AND m.company_id = v_company_id), 0) > 0
    )
    SELECT jsonb_build_object(
      'expired_n', count(*) FILTER (WHERE r.expired),
      'soon_n', count(*) FILTER (WHERE NOT r.expired),
      'expired_s', (SELECT jsonb_agg(z.lbl) FROM (
          SELECT r2.lot_no || ' ' || r2.item_name || ' (' || r2.expiry_date || ')' AS lbl FROM r r2
          WHERE r2.expired ORDER BY r2.expiry_date, r2.lot_no LIMIT 3) z),
      'soon_s', (SELECT jsonb_agg(z.lbl) FROM (
          SELECT r2.lot_no || ' ' || r2.item_name || ' (' || r2.expiry_date || ')' AS lbl FROM r r2
          WHERE NOT r2.expired ORDER BY r2.expiry_date, r2.lot_no LIMIT 3) z))
    INTO v_sample
    FROM r;
    IF (v_sample->>'expired_n')::bigint > 0 THEN
      v_out := v_out || jsonb_build_array(public.prod_notif_entry('expired_lots', 'danger',
        (v_sample->>'expired_n')::bigint, '/zavod-qoldiq?expiry=expired', v_sample->'expired_s'));
    END IF;
    IF (v_sample->>'soon_n')::bigint > 0 THEN
      v_out := v_out || jsonb_build_array(public.prod_notif_entry('expiring_lots', 'warn',
        (v_sample->>'soon_n')::bigint, '/zavod-qoldiq?expiry=soon', v_sample->'soon_s'));
    END IF;

    WITH s AS (
      SELECT i.id, i.name, i.unit, i.min_stock,
             COALESCE((SELECT sum(l.opening_qty) FROM public.prod_lots l
                       WHERE l.item_id = i.id AND l.company_id = v_company_id), 0)
             + COALESCE((SELECT sum(m.qty) FROM public.prod_stock_movements m
                         WHERE m.item_id = i.id AND m.company_id = v_company_id AND m.lot_id IS NOT NULL), 0) AS qty
      FROM public.prod_items i
      WHERE i.company_id = v_company_id AND i.min_stock IS NOT NULL AND i.is_active
    ), low AS (
      SELECT * FROM s WHERE s.qty < s.min_stock
    )
    SELECT count(*),
           (SELECT jsonb_agg(z.lbl) FROM (
              SELECT l2.name || ' ' || trim_scale(round(l2.qty, 3))::text || ' / ' || trim_scale(l2.min_stock)::text
                     || ' ' || l2.unit AS lbl
              FROM low l2 ORDER BY (l2.qty / NULLIF(l2.min_stock, 0)) NULLS FIRST, l2.name LIMIT 3) z)
    INTO v_n, v_sample
    FROM low;
    IF v_n > 0 THEN
      v_out := v_out || jsonb_build_array(public.prod_notif_entry('low_stock', 'warn', v_n, '/zavod-qoldiq?low=1', v_sample));
    END IF;

    SELECT count(*) INTO v_n FROM public.prod_stock_counts
    WHERE company_id = v_company_id AND status = 'draft';
    IF v_n > 0 THEN
      SELECT jsonb_agg(z.lbl) INTO v_sample FROM (
        SELECT '#' || sc.number || ' ' || public.prod_biz_date(sc.doc_date)::text AS lbl
        FROM public.prod_stock_counts sc
        WHERE sc.company_id = v_company_id AND sc.status = 'draft'
        ORDER BY sc.doc_date, sc.number LIMIT 3) z;
      v_out := v_out || jsonb_build_array(public.prod_notif_entry('stock_count_drafts', 'info', v_n,
        '/zavod-inventarizatsiya?status=draft', v_sample));
    END IF;
  END IF;

  IF public.has_permission('prod_sales') THEN
    WITH ch AS (
      SELECT s.customer_id, sum(s.total) AS overdue_charged
      FROM public.prod_sales s
      WHERE s.company_id = v_company_id AND s.status = 'posted'
        AND COALESCE(s.due_date, public.prod_biz_date(s.doc_date)) < v_today
      GROUP BY s.customer_id
    ), cr AS (
      SELECT x.customer_id, sum(x.amount) AS credited
      FROM (
        SELECT p.customer_id, p.amount FROM public.prod_customer_payments p
        WHERE p.company_id = v_company_id AND p.status = 'posted'
        UNION ALL
        SELECT r.customer_id, r.total FROM public.prod_sale_returns r
        WHERE r.company_id = v_company_id AND r.status = 'posted'
      ) x
      GROUP BY x.customer_id
    ), od AS (
      SELECT ch.customer_id, c.name, ch.overdue_charged - COALESCE(cr.credited, 0) AS amount
      FROM ch
      JOIN public.prod_customers c ON c.id = ch.customer_id AND c.company_id = v_company_id
      LEFT JOIN cr ON cr.customer_id = ch.customer_id
      WHERE ch.overdue_charged - COALESCE(cr.credited, 0) > 0
    )
    SELECT count(*),
           (SELECT jsonb_agg(z.lbl) FROM (
              SELECT o2.name || ' ' || round(o2.amount)::text AS lbl FROM od o2
              ORDER BY o2.amount DESC, o2.name LIMIT 3) z)
    INTO v_n, v_sample
    FROM od;
    IF v_n > 0 THEN
      v_out := v_out || jsonb_build_array(public.prod_notif_entry('overdue_customers', 'warn', v_n,
        '/zavod-mijozlar?overdue=1', v_sample));
    END IF;
  END IF;

  IF public.has_permission('prod_suppliers') THEN
    -- 20261113000007: the supplier opening balance counts too. A positive
    -- opening (our debt) is an overdue charge once its date has passed; a
    -- negative one (advance) is a credit, like a payment.
    WITH corr AS (
      SELECT pc.receipt_id, sum(pc.debt_delta) AS delta
      FROM public.prod_price_corrections pc
      WHERE pc.company_id = v_company_id AND pc.status = 'posted'
      GROUP BY pc.receipt_id
    ), ch AS (
      SELECT x.supplier_id, sum(x.amount) AS overdue_charged
      FROM (
        SELECT r.supplier_id, r.total + COALESCE(corr.delta, 0) AS amount
        FROM public.prod_receipts r
        LEFT JOIN corr ON corr.receipt_id = r.id
        WHERE r.company_id = v_company_id AND r.status = 'posted' AND r.supplier_id IS NOT NULL
          AND COALESCE(r.due_date, public.prod_biz_date(r.doc_date)) < v_today
        UNION ALL
        SELECT s0.id, s0.opening_balance
        FROM public.prod_suppliers s0
        WHERE s0.company_id = v_company_id AND s0.opening_balance > 0
          AND COALESCE(s0.opening_balance_date, public.prod_biz_date(s0.created_at)) < v_today
      ) x
      GROUP BY x.supplier_id
    ), pay AS (
      SELECT y.supplier_id, sum(y.amount) AS paid
      FROM (
        SELECT sp.supplier_id, sp.amount
        FROM public.prod_supplier_payments sp
        WHERE sp.company_id = v_company_id AND sp.status = 'posted'
        UNION ALL
        SELECT s1.id, -s1.opening_balance
        FROM public.prod_suppliers s1
        WHERE s1.company_id = v_company_id AND s1.opening_balance < 0
      ) y
      GROUP BY y.supplier_id
    ), od AS (
      SELECT ch.supplier_id, s.name, ch.overdue_charged - COALESCE(pay.paid, 0) AS amount
      FROM ch
      JOIN public.prod_suppliers s ON s.id = ch.supplier_id AND s.company_id = v_company_id
      LEFT JOIN pay ON pay.supplier_id = ch.supplier_id
      WHERE ch.overdue_charged - COALESCE(pay.paid, 0) > 0
    )
    SELECT count(*),
           (SELECT jsonb_agg(z.lbl) FROM (
              SELECT o2.name || ' ' || round(o2.amount)::text AS lbl FROM od o2
              ORDER BY o2.amount DESC, o2.name LIMIT 3) z)
    INTO v_n, v_sample
    FROM od;
    IF v_n > 0 THEN
      v_out := v_out || jsonb_build_array(public.prod_notif_entry('overdue_suppliers', 'warn', v_n,
        '/zavod-yetkazuvchilar?overdue=1', v_sample));
    END IF;
  END IF;

  IF v_role IN ('owner', 'admin') THEN
    SELECT COALESCE(array_agg(k), '{}') INTO v_perms
    FROM unnest(ARRAY['prod_receipts', 'prod_milk', 'prod_lab', 'prod_production', 'prod_processing',
                      'prod_stock', 'prod_sales', 'prod_customer_payments', 'prod_suppliers', 'prod_cash',
                      'prod_supply']) AS t(k)
    WHERE public.has_permission(k);
    WITH p AS (
      SELECT ar.doc_label, ar.created_at
      FROM public.prod_approval_requests ar
      WHERE ar.company_id = v_company_id AND ar.status = 'pending'
        AND (v_role = 'owner' OR ar.requested_by <> v_uid)
        AND public.prod_approval_rpc_perm(ar.rpc_name) = ANY (v_perms)
    )
    SELECT count(*),
           (SELECT jsonb_agg(z.doc_label) FROM (SELECT p2.doc_label FROM p p2 ORDER BY p2.created_at LIMIT 3) z)
    INTO v_n, v_sample
    FROM p;
    IF v_n > 0 THEN
      v_out := v_out || jsonb_build_array(public.prod_notif_entry('pending_approvals', 'warn', v_n,
        '/zavod-tasdiqlar', v_sample));
    END IF;
  END IF;

  SELECT up.requests_seen_at INTO v_seen FROM public.prod_user_prefs up WHERE up.user_id = v_uid;
  WITH m AS (
    SELECT ar.doc_label, ar.status, ar.decided_at
    FROM public.prod_approval_requests ar
    WHERE ar.requested_by = v_uid AND ar.company_id = v_company_id
      AND ar.status IN ('approved', 'rejected', 'failed')
      AND ar.decided_at > GREATEST(now() - interval '7 days', COALESCE(v_seen, '-infinity'::timestamptz))
  )
  SELECT count(*), count(*) FILTER (WHERE m.status <> 'approved'),
         (SELECT jsonb_agg(z.lbl) FROM (
            SELECT m2.doc_label || ': ' || m2.status AS lbl FROM m m2 ORDER BY m2.decided_at DESC LIMIT 3) z)
  INTO v_n, v_bad, v_sample
  FROM m;
  IF v_n > 0 THEN
    v_out := v_out || jsonb_build_array(public.prod_notif_entry('my_requests',
      CASE WHEN v_bad > 0 THEN 'danger' ELSE 'info' END, v_n, '/zavod-tasdiqlar?tab=mine', v_sample));
  END IF;

  RETURN v_out;
END;
$function$;

-- ─── 5) prod_save_supplier (live definition + opening balance) ───────────
-- Lock order: company advisory lock 'prod_supplier_save' (serialises every
-- supplier save, the ONLY writer of opening_balance / _date) -> plain read
-- of the old row (stable under that lock) -> period row FOR SHARE
-- (prod_assert_date 'cancel' = lock check only) -> supplier row FOR UPDATE.
-- The period row is taken before the supplier row, as in every document RPC.
CREATE OR REPLACE FUNCTION public.prod_save_supplier(p_id uuid, p_data jsonb)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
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

  IF public.prod_approvals_on(v_company_id) AND COALESCE(v_role, '') NOT IN ('owner', 'admin') AND (
       (p_id IS NULL AND v_milk_price IS NOT NULL)
    OR (p_id IS NOT NULL AND v_has_milk_price AND v_milk_price IS DISTINCT FROM v_old_price)
  ) THEN
    RAISE EXCEPTION 'forbidden' USING DETAIL = 'supplier_price_change';
  END IF;

  IF v_ob_changed THEN
    IF public.prod_approvals_on(v_company_id) AND COALESCE(v_role, '') NOT IN ('owner', 'admin') THEN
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
$$;

REVOKE ALL ON FUNCTION public.prod_save_supplier(uuid, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.prod_save_supplier(uuid, jsonb) TO authenticated;
REVOKE ALL ON FUNCTION public.prod_notifications() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.prod_notifications() TO authenticated;

COMMIT;
