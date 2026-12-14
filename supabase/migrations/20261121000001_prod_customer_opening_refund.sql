-- Production customers: OPENING BALANCE (boshlang'ich qoldiq) and cash
-- REFUND to the customer (mijozga pul qaytarish).
--
-- WHY (audit 21.11): a customer who paid and then returned goods could only
-- be refunded through a free-text cash-out order, so the customer kept a
-- phantom advance (negative balance) while the cash had left; existing
-- customer debts could only be loaded as fake sales. Mirrors the supplier
-- opening balance (20261113000007). Every definition below is the LIVE one
-- (after 20261120000001_production_audit_fixes) + the changes listed.
--
-- WHAT
--   1) prod_customers.opening_balance numeric(14,2) NOT NULL DEFAULT 0
--      Same sign as the customer balance: > 0 = the customer owes us,
--      < 0 = advance (we owe the customer), 0 = none.
--      prod_customers.opening_balance_date date NULL: business date of the
--      opening. CHECK: required when opening_balance <> 0 (prod_save_customer
--      fills it: default = today on create, the customer's creation day on
--      update). Existing rows: 0 / NULL -> every existing balance unchanged.
--      Readable through the existing SELECT policy; no write path except
--      prod_save_customer (RLS has no write policy). Logged by prod_audit.
--   2) prod_customer_payments.kind text NOT NULL DEFAULT 'payment'
--      CHECK (kind IN ('payment', 'refund')). amount stays > 0.
--      'payment' = money from the customer (as before: balance down, cash in);
--      'refund'  = money returned TO the customer: balance UP (the advance
--      shrinks), cash OUT (prod_cash_post with -amount, source_type
--      'customer_payment' as before, so prod_cash_movements_v, the cash
--      ledger and prod_cash_reverse keep working; prod_cash_flow shows it
--      under outflows.other). Existing rows: 'payment'.
--   3) prod_customer_balance(): opening_balance + sales - returns
--      - payments + refunds (credit-limit check in prod_create_sale and the
--      manual-return balance_after use it).
--   4) VIEW prod_customer_balances (same 10 columns / types / order,
--      + opening_balance, refunds_total appended):
--      payments_total = NET payments (payments - refunds), so the old
--      formula sales - returns - payments_total stays right apart from the
--      opening; balance = opening_balance + sales - returns - payments_total;
--      last_payment_at = last payment (kind 'payment') only.
--   5) VIEW prod_customer_ageing (same columns): a positive opening is the
--      OLDEST charge (FIFO: credits cover it first), due = opening_balance_date
--      (else the creation day); credits = payments + returns + an advance
--      opening - refunds. Refunds beyond every credit (owner / admin only)
--      are an extra charge due on the last refund day.
--      balance = prod_customer_balances.balance.
--   6) prod_notifications() 'overdue_customers': same treatment. Rest of the
--      function is the live definition, unchanged.
--   7) prod_save_customer(p_id, p_data): optional keys opening_balance
--      (number, |x| <= 1e12; absent / null = keep on update, 0 on create) and
--      opening_balance_date ('YYYY-MM-DD'; absent = keep; null = default).
--      Only owner / admin may set a non-zero opening on create or change the
--      opening / its date on update -> 'forbidden' DETAIL
--      'customer_opening_change' (stricter than the supplier rule, which only
--      applies with approvals ON: a receivable is money owed to us).
--      Period lock: an opening dated <= locked_until can not be created,
--      changed or removed -> 'period_closed'; date > today -> invalid_input
--      DETAIL 'future_date'. No backdate rule (an opening is backdated by
--      nature).
--   8) prod_create_customer_payment(p_data): optional key kind
--      ('payment' default | 'refund'). A refund locks the customer row
--      (FOR NO KEY UPDATE, serialises refunds against each other and against
--      sales), and a non owner / admin may not refund more than the current
--      advance (-balance) -> invalid_input DETAIL 'refund_over_advance'.
--      Insufficient funds: prod_cash_post checks the outflow (today and at
--      every point from the pay date on). Returns kind too.
--
-- NOT CHANGED (checked against the live DB): prod_cancel_customer_payment
--   (generic: prod_cash_reverse posts -amount of every movement, i.e. +amount
--   for a refund, as a reversal without the funds check; status -> cancelled),
--   prod_cash_reverse / prod_cash_post, prod_cash_flow_part (works on cash
--   movements by sign), prod_cash_movements_v, prod_decide_approval (replays
--   p_data incl. kind), prod_pnl / reports (no receivables there).
--   Retail functions (cancel_customer_payment, repay_nasiya) are other tables.
--
-- SAFE WITHOUT A CLIENT DEPLOY: new keys are optional; old clients keep
-- working (opening 0, kind 'payment', the views' old columns unchanged).

BEGIN;

-- ─── 1) Columns ──────────────────────────────────────────────────────────
ALTER TABLE public.prod_customers
  ADD COLUMN opening_balance numeric(14,2) NOT NULL DEFAULT 0,
  ADD COLUMN opening_balance_date date NULL;

ALTER TABLE public.prod_customers
  ADD CONSTRAINT prod_customers_opening_date_check
    CHECK (opening_balance = 0 OR opening_balance_date IS NOT NULL);

COMMENT ON COLUMN public.prod_customers.opening_balance IS
  'Opening balance (boshlang''ich qoldiq): > 0 = the customer owes us, < 0 = advance. '
  'Part of prod_customer_balances.balance. Write ONLY via prod_save_customer.';
COMMENT ON COLUMN public.prod_customers.opening_balance_date IS
  'Business date of the opening balance (required when opening_balance <> 0).';

ALTER TABLE public.prod_customer_payments
  ADD COLUMN kind text NOT NULL DEFAULT 'payment';

ALTER TABLE public.prod_customer_payments
  ADD CONSTRAINT prod_customer_payments_kind_check
    CHECK (kind IN ('payment', 'refund'));

COMMENT ON COLUMN public.prod_customer_payments.kind IS
  '''payment'' = money from the customer (balance down, cash in); ''refund'' = money returned to the '
  'customer (balance up, cash out). amount is always > 0.';

-- ─── 2) prod_customer_balance ────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.prod_customer_balance(p_company_id uuid, p_customer_id uuid)
 RETURNS numeric
 LANGUAGE sql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT
    COALESCE((SELECT c.opening_balance FROM public.prod_customers c
              WHERE c.company_id = p_company_id AND c.id = p_customer_id), 0)
  + COALESCE((SELECT sum(s.total) FROM public.prod_sales s
              WHERE s.company_id = p_company_id AND s.customer_id = p_customer_id AND s.status = 'posted'), 0)
  - COALESCE((SELECT sum(r.total) FROM public.prod_sale_returns r
              WHERE r.company_id = p_company_id AND r.customer_id = p_customer_id AND r.status = 'posted'), 0)
  - COALESCE((SELECT sum(CASE WHEN p.kind = 'refund' THEN -p.amount ELSE p.amount END)
              FROM public.prod_customer_payments p
              WHERE p.company_id = p_company_id AND p.customer_id = p_customer_id AND p.status = 'posted'), 0)
$function$;

-- ─── 3) prod_customer_balances ───────────────────────────────────────────
CREATE OR REPLACE VIEW public.prod_customer_balances
WITH (security_invoker = true)
AS
SELECT
  c.id AS customer_id,
  c.company_id,
  c.name,
  COALESCE(s.sales_total, 0)::numeric(14,2) AS sales_total,
  COALESCE(r.returns_total, 0)::numeric(14,2) AS returns_total,
  (COALESCE(p.paid, 0) - COALESCE(p.refunded, 0))::numeric(14,2) AS payments_total,
  (c.opening_balance + COALESCE(s.sales_total, 0) - COALESCE(r.returns_total, 0)
     - COALESCE(p.paid, 0) + COALESCE(p.refunded, 0))::numeric(14,2) AS balance,
  s.last_sale_at,
  p.last_payment_at,
  c.credit_limit,
  c.opening_balance,
  COALESCE(p.refunded, 0)::numeric(14,2) AS refunds_total
FROM public.prod_customers c
LEFT JOIN (
  SELECT prod_sales.customer_id, prod_sales.company_id,
         sum(prod_sales.total) AS sales_total,
         max(prod_sales.doc_date) AS last_sale_at
  FROM public.prod_sales
  WHERE prod_sales.status = 'posted'
  GROUP BY prod_sales.customer_id, prod_sales.company_id
) s ON s.customer_id = c.id AND s.company_id = c.company_id
LEFT JOIN (
  SELECT prod_sale_returns.customer_id, prod_sale_returns.company_id,
         sum(prod_sale_returns.total) AS returns_total
  FROM public.prod_sale_returns
  WHERE prod_sale_returns.status = 'posted'
  GROUP BY prod_sale_returns.customer_id, prod_sale_returns.company_id
) r ON r.customer_id = c.id AND r.company_id = c.company_id
LEFT JOIN (
  SELECT cp.customer_id, cp.company_id,
         COALESCE(sum(cp.amount) FILTER (WHERE cp.kind = 'payment'), 0) AS paid,
         COALESCE(sum(cp.amount) FILTER (WHERE cp.kind = 'refund'), 0) AS refunded,
         max(cp.pay_date) FILTER (WHERE cp.kind = 'payment') AS last_payment_at
  FROM public.prod_customer_payments cp
  WHERE cp.status = 'posted'
  GROUP BY cp.customer_id, cp.company_id
) p ON p.customer_id = c.id AND p.company_id = c.company_id;

COMMENT ON VIEW public.prod_customer_balances IS
  'Per production customer: sales_total / returns_total (posted), payments_total = NET posted payments '
  '(payments - refunds), refunds_total, opening_balance, balance = opening_balance + sales - returns - '
  'payments_total (positive = the customer owes us, negative = advance).';

-- ─── 4) prod_customer_ageing ─────────────────────────────────────────────
CREATE OR REPLACE VIEW public.prod_customer_ageing
WITH (security_invoker = true)
AS
WITH pay AS (
  SELECT p.customer_id, p.company_id,
         sum(CASE WHEN p.kind = 'refund' THEN -p.amount ELSE p.amount END) AS net_paid,
         max(p.pay_date) FILTER (WHERE p.kind = 'refund') AS last_refund
  FROM public.prod_customer_payments p
  WHERE p.status = 'posted'
  GROUP BY p.customer_id, p.company_id
),
ret AS (
  SELECT sr.customer_id, sr.company_id, sum(sr.total) AS returned
  FROM public.prod_sale_returns sr
  WHERE sr.status = 'posted'
  GROUP BY sr.customer_id, sr.company_id
),
-- credits = net payments (payments - refunds) + returns + an advance opening
cr AS (
  SELECT c.id AS customer_id, c.company_id,
         COALESCE(pay.net_paid, 0) + COALESCE(ret.returned, 0) + GREATEST(-c.opening_balance, 0) AS credited,
         pay.last_refund
  FROM public.prod_customers c
  LEFT JOIN pay ON pay.customer_id = c.id AND pay.company_id = c.company_id
  LEFT JOIN ret ON ret.customer_id = c.id AND ret.company_id = c.company_id
),
-- charges: a positive opening first (ord 0 = oldest), then posted sales by
-- due date, then refunds beyond every credit (ord 2, due = last refund day)
ch AS (
  SELECT c.company_id, c.id AS customer_id, 0 AS ord, c.id, 0 AS number, NULL::timestamptz AS doc_date,
         c.opening_balance AS amount,
         COALESCE(c.opening_balance_date, (c.created_at AT TIME ZONE 'Asia/Tashkent')::date) AS due
  FROM public.prod_customers c
  WHERE c.opening_balance > 0
  UNION ALL
  SELECT s.company_id, s.customer_id, 1 AS ord, s.id, s.number, s.doc_date,
         s.total AS amount,
         COALESCE(s.due_date, (s.doc_date AT TIME ZONE 'Asia/Tashkent')::date) AS due
  FROM public.prod_sales s
  WHERE s.status = 'posted'
  UNION ALL
  SELECT cr.company_id, cr.customer_id, 2 AS ord, cr.customer_id, 0 AS number, NULL::timestamptz AS doc_date,
         -cr.credited AS amount,
         cr.last_refund AS due
  FROM cr
  WHERE cr.credited < 0
),
al AS (
  SELECT ch.company_id, ch.customer_id, ch.amount,
         (now() AT TIME ZONE 'Asia/Tashkent')::date - ch.due AS days_overdue,
         GREATEST(LEAST(
           ch.amount,
           sum(ch.amount) OVER (
             PARTITION BY ch.company_id, ch.customer_id
             ORDER BY ch.ord, ch.due, ch.doc_date, ch.number, ch.id
             ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
           ) - GREATEST(COALESCE(cr.credited, 0), 0)
         ), 0) AS open_amount
  FROM ch
  LEFT JOIN cr ON cr.customer_id = ch.customer_id AND cr.company_id = ch.company_id
),
agg AS (
  SELECT al.company_id, al.customer_id,
         sum(al.amount) AS charged,
         sum(al.open_amount) FILTER (WHERE al.days_overdue <= 0) AS not_due,
         sum(al.open_amount) FILTER (WHERE al.days_overdue BETWEEN 1 AND 15) AS overdue_1_15,
         sum(al.open_amount) FILTER (WHERE al.days_overdue BETWEEN 16 AND 30) AS overdue_16_30,
         sum(al.open_amount) FILTER (WHERE al.days_overdue >= 31) AS overdue_31_plus
  FROM al
  GROUP BY al.company_id, al.customer_id
)
SELECT
  c.id AS customer_id,
  c.company_id,
  c.name,
  (COALESCE(agg.charged, 0) - GREATEST(COALESCE(cr.credited, 0), 0))::numeric(14,2) AS balance,
  COALESCE(agg.not_due, 0)::numeric(14,2) AS not_due,
  COALESCE(agg.overdue_1_15, 0)::numeric(14,2) AS overdue_1_15,
  COALESCE(agg.overdue_16_30, 0)::numeric(14,2) AS overdue_16_30,
  COALESCE(agg.overdue_31_plus, 0)::numeric(14,2) AS overdue_31_plus
FROM public.prod_customers c
LEFT JOIN agg ON agg.customer_id = c.id AND agg.company_id = c.company_id
LEFT JOIN cr ON cr.customer_id = c.id AND cr.company_id = c.company_id;

COMMENT ON VIEW public.prod_customer_ageing IS
  'Per production customer: balance (= prod_customer_balances.balance, incl. opening_balance and refunds) '
  'and the open amounts after FIFO allocation of the credits (payments - refunds + returns + an advance '
  'opening), a positive opening being the oldest charge (due = opening_balance_date), bucketed by days '
  'past due (Asia/Tashkent business date).';

-- ─── 5) prod_notifications (live definition; only the customer block changed)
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
    -- 20261121000001: the customer opening balance and refunds count too. A
    -- positive opening (the customer's debt) is an overdue charge once its
    -- date has passed; a negative one (advance) is a credit, like a payment;
    -- a refund (kind 'refund') reduces the credits. Refunds beyond every
    -- credit (owner / admin only) are a charge due on the last refund day.
    WITH cr AS (
      SELECT x.customer_id, sum(x.amount) AS credited, max(x.refund_day) AS last_refund
      FROM (
        SELECT p.customer_id,
               CASE WHEN p.kind = 'refund' THEN -p.amount ELSE p.amount END AS amount,
               CASE WHEN p.kind = 'refund' THEN p.pay_date END AS refund_day
        FROM public.prod_customer_payments p
        WHERE p.company_id = v_company_id AND p.status = 'posted'
        UNION ALL
        SELECT r.customer_id, r.total, NULL::date FROM public.prod_sale_returns r
        WHERE r.company_id = v_company_id AND r.status = 'posted'
        UNION ALL
        SELECT c1.id, -c1.opening_balance, NULL::date FROM public.prod_customers c1
        WHERE c1.company_id = v_company_id AND c1.opening_balance < 0
      ) x
      GROUP BY x.customer_id
    ), ch AS (
      SELECT y.customer_id, sum(y.amount) AS overdue_charged
      FROM (
        SELECT s.customer_id, s.total AS amount
        FROM public.prod_sales s
        WHERE s.company_id = v_company_id AND s.status = 'posted'
          AND COALESCE(s.due_date, public.prod_biz_date(s.doc_date)) < v_today
        UNION ALL
        SELECT c0.id, c0.opening_balance
        FROM public.prod_customers c0
        WHERE c0.company_id = v_company_id AND c0.opening_balance > 0
          AND COALESCE(c0.opening_balance_date, public.prod_biz_date(c0.created_at)) < v_today
        UNION ALL
        SELECT cr.customer_id, -cr.credited
        FROM cr
        WHERE cr.credited < 0 AND cr.last_refund < v_today
      ) y
      GROUP BY y.customer_id
    ), od AS (
      SELECT ch.customer_id, c.name, ch.overdue_charged - GREATEST(COALESCE(cr.credited, 0), 0) AS amount
      FROM ch
      JOIN public.prod_customers c ON c.id = ch.customer_id AND c.company_id = v_company_id
      LEFT JOIN cr ON cr.customer_id = ch.customer_id
      WHERE ch.overdue_charged - GREATEST(COALESCE(cr.credited, 0), 0) > 0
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

-- ─── 6) prod_save_customer (live definition + opening balance) ───────────
-- Lock order (as prod_save_supplier): company advisory lock
-- 'prod_customer_save' (serialises every customer save, the ONLY writer of
-- opening_balance / _date) -> plain read of the old row (stable under that
-- lock) -> period row FOR SHARE (prod_assert_date 'cancel' = lock check
-- only) -> customer row FOR UPDATE.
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
    SELECT name, inn, price_list_id, opening_balance, opening_balance_date, public.prod_biz_date(created_at)
    INTO v_old_name, v_old_inn, v_old_list, v_old_ob, v_old_obd, v_created_day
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

-- ─── 7) prod_create_customer_payment (live definition + kind 'refund') ───
CREATE OR REPLACE FUNCTION public.prod_create_customer_payment(p_data jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_user_name text;
  v_customer_id uuid;
  v_customer_name text;
  v_amount numeric;
  v_method text;
  v_pay_date date;
  v_note text;
  v_account_id uuid;
  v_id uuid;
  v_number integer;
  v_kind text;
  v_balance numeric;
BEGIN
  PERFORM public.assert_business_type('production');
  IF NOT public.has_permission('prod_customer_payments') THEN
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
  v_amount := public.prod_jnum(p_data, 'amount', 2);
  v_method := COALESCE(public.prod_jtext(p_data, 'method', 20), 'cash');
  v_pay_date := COALESCE(public.prod_jdate(p_data, 'pay_date'), (now() AT TIME ZONE 'Asia/Tashkent')::date);
  v_note := public.prod_jtext(p_data, 'note', 500);
  v_account_id := public.prod_juuid(p_data, 'account_id');
  v_kind := COALESCE(public.prod_jtext(p_data, 'kind', 20), 'payment');
  v_id := gen_random_uuid();

  IF v_customer_id IS NULL
     OR v_amount IS NULL OR v_amount <= 0
     OR v_method NOT IN ('cash', 'card', 'transfer')
     OR v_kind NOT IN ('payment', 'refund') THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  PERFORM public.prod_assert_date(v_company_id, v_pay_date, 'create', p_data, 'prod_customer_payments', v_id);

  IF v_kind = 'refund' THEN
    -- Refund: the row lock serialises refunds (and sales) of this customer,
    -- so two refunds can not both pass the advance check.
    SELECT name INTO v_customer_name FROM public.prod_customers
    WHERE id = v_customer_id AND company_id = v_company_id
    FOR NO KEY UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'not_found';
    END IF;
    v_balance := public.prod_customer_balance(v_company_id, v_customer_id);
    IF v_amount > GREATEST(-v_balance, 0) AND COALESCE(public.prod_ctl_role(), '') NOT IN ('owner', 'admin') THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'refund_over_advance';
    END IF;
  ELSE
    SELECT name INTO v_customer_name FROM public.prod_customers
    WHERE id = v_customer_id AND company_id = v_company_id
    FOR KEY SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'not_found';
    END IF;
  END IF;

  v_account_id := public.prod_cash_account_for(v_company_id, v_account_id, v_method);

  PERFORM pg_advisory_xact_lock(hashtextextended('prod_customer_payment_no:' || v_company_id::text, 0));
  SELECT COALESCE(max(number), 0) + 1 INTO v_number
  FROM public.prod_customer_payments WHERE company_id = v_company_id;

  SELECT full_name INTO v_user_name FROM public.users WHERE id = auth.uid();

  INSERT INTO public.prod_customer_payments (
    id, company_id, number, customer_id, amount, method, pay_date, note,
    status, created_by, created_by_name, account_id, kind
  ) VALUES (
    v_id, v_company_id, v_number, v_customer_id, v_amount, v_method, v_pay_date, v_note,
    'posted', auth.uid(), v_user_name, v_account_id, v_kind
  );

  -- payment = cash in; refund = cash out (prod_cash_post checks the funds)
  PERFORM public.prod_cash_post(
    v_company_id, v_account_id, CASE WHEN v_kind = 'refund' THEN -v_amount ELSE v_amount END,
    public.prod_cash_date_ts(v_pay_date),
    'customer_payment', v_id, 'customer', v_customer_id, v_customer_name, NULL, v_note, false
  );

  RETURN jsonb_build_object('id', v_id, 'number', v_number, 'kind', v_kind);
END;
$function$;

COMMIT;
