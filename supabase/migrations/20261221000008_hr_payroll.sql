-- HR payroll: work schedule, attendance and pay by month / day / hour.
--
-- employees get a pay type (monthly | daily | hourly), a rate (daily / hourly;
-- the monthly figure stays in salary) and a schedule (start, end, work days).
-- attendance holds only the exceptions a manager typed in by hand: a day
-- they left at 14:00, came late, or did not come. Every other scheduled day
-- counts as worked on the schedule.
--
-- payroll_month() turns that into money for one month:
--   monthly  salary x (hours worked, future days on schedule) / (hours planned)
--   daily    rate x sum of min(1, hours / schedule hours) per past day
--   hourly   rate x hours worked on past days
-- Salary payments (kind: salary | advance), rewards and penalties are then
-- taken off to give what is left to pay. All money is owner only.

ALTER TABLE public.employees ADD COLUMN IF NOT EXISTS pay_type text NOT NULL DEFAULT 'monthly';
ALTER TABLE public.employees ADD COLUMN IF NOT EXISTS rate numeric(14,2) NOT NULL DEFAULT 0;
ALTER TABLE public.employees ADD COLUMN IF NOT EXISTS work_start time NOT NULL DEFAULT '09:00';
ALTER TABLE public.employees ADD COLUMN IF NOT EXISTS work_end time NOT NULL DEFAULT '18:00';
ALTER TABLE public.employees ADD COLUMN IF NOT EXISTS work_days smallint[] NOT NULL DEFAULT '{1,2,3,4,5,6}';

DO $$ BEGIN
  ALTER TABLE public.employees ADD CONSTRAINT employees_pay_type_check CHECK (pay_type IN ('monthly', 'daily', 'hourly'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Same view as before plus the new columns at the end; the rate is owner only like the salary.
CREATE OR REPLACE VIEW public.employees_safe WITH (security_invoker = true) AS
 SELECT id, company_id, first_name, last_name, phone, birth_date, address,
        position_id, position_name, department_id, department_name,
        start_date, photo_url, status, created_at, updated_at,
        CASE WHEN (SELECT users.role FROM public.users WHERE users.id = auth.uid()) = 'owner' THEN salary ELSE NULL::numeric END AS salary,
        pay_type,
        CASE WHEN (SELECT users.role FROM public.users WHERE users.id = auth.uid()) = 'owner' THEN rate ELSE NULL::numeric END AS rate,
        work_start, work_end, work_days
   FROM public.employees;

ALTER TABLE public.salary_payments ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'salary';
DO $$ BEGIN
  ALTER TABLE public.salary_payments ADD CONSTRAINT salary_payments_kind_check CHECK (kind IN ('salary', 'advance'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- ─── attendance (manual corrections) ────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.attendance (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  employee_id uuid NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  day date NOT NULL,
  status text NOT NULL DEFAULT 'present' CHECK (status IN ('present', 'absent')),
  check_in time,
  check_out time,
  note text,
  created_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (employee_id, day)
);
CREATE INDEX IF NOT EXISTS attendance_company_day_idx ON public.attendance (company_id, day);

ALTER TABLE public.attendance ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "HR reads attendance" ON public.attendance;
CREATE POLICY "HR reads attendance" ON public.attendance
  FOR SELECT USING (company_id = public.get_company_id() AND public.has_permission('hr'));
REVOKE INSERT, UPDATE, DELETE ON public.attendance FROM authenticated, anon;
GRANT SELECT ON public.attendance TO authenticated;

-- ─── one employee, one month, day by day (internal) ─────────────────────────
CREATE OR REPLACE FUNCTION public._att_days(p_employee uuid, p_month date)
RETURNS TABLE (
  day date, scheduled boolean, planned_hours numeric, std_hours numeric, status text,
  check_in time, check_out time, hours numeric, is_override boolean, future boolean, note text
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  WITH e AS (
    SELECT * FROM public.employees WHERE id = p_employee AND company_id = public.get_company_id()
  ), d AS (
    SELECT g::date AS day
      FROM generate_series(date_trunc('month', p_month)::date,
                           (date_trunc('month', p_month) + interval '1 month - 1 day')::date,
                           interval '1 day') g
  ), x AS (
    SELECT d.day,
           (extract(isodow FROM d.day)::int = ANY (e.work_days::int[])) AS scheduled,
           GREATEST(0, extract(epoch FROM (e.work_end - e.work_start)) / 3600.0) AS std,
           e.work_start, e.work_end, a.id AS aid, a.status AS astatus,
           a.check_in AS ain, a.check_out AS aout, a.note AS anote
      FROM d CROSS JOIN e
      LEFT JOIN public.attendance a ON a.employee_id = e.id AND a.day = d.day
     WHERE d.day >= e.start_date
  )
  SELECT x.day,
         x.scheduled,
         CASE WHEN x.scheduled THEN round(x.std, 2) ELSE 0 END,
         round(x.std, 2),
         CASE WHEN x.aid IS NOT NULL THEN x.astatus WHEN x.scheduled THEN 'present' ELSE 'off' END,
         COALESCE(x.ain, CASE WHEN x.aid IS NULL AND x.scheduled THEN x.work_start END),
         COALESCE(x.aout, CASE WHEN x.aid IS NULL AND x.scheduled THEN x.work_end END),
         CASE
           WHEN x.aid IS NOT NULL THEN
             CASE WHEN x.astatus = 'absent' THEN 0
                  ELSE round(GREATEST(0, extract(epoch FROM (COALESCE(x.aout, x.work_end) - COALESCE(x.ain, x.work_start))) / 3600.0), 2) END
           WHEN x.scheduled THEN round(x.std, 2)
           ELSE 0
         END,
         x.aid IS NOT NULL,
         x.day > (now() AT TIME ZONE 'Asia/Tashkent')::date,
         x.anote
    FROM x
   ORDER BY x.day;
$$;
REVOKE ALL ON FUNCTION public._att_days(uuid, date) FROM PUBLIC, anon, authenticated;

-- ─── attendance_month: the day list for the screen ──────────────────────────
CREATE OR REPLACE FUNCTION public.attendance_month(p_employee_id uuid, p_month date)
RETURNS TABLE (
  day date, scheduled boolean, planned_hours numeric, std_hours numeric, status text,
  check_in time, check_out time, hours numeric, is_override boolean, future boolean, note text
)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NOT public.has_permission('hr') THEN RAISE EXCEPTION 'forbidden'; END IF;
  RETURN QUERY SELECT * FROM public._att_days(p_employee_id, p_month);
END;
$$;
GRANT EXECUTE ON FUNCTION public.attendance_month(uuid, date) TO authenticated;

-- ─── set_attendance / clear_attendance ──────────────────────────────────────
-- p_data: { status: present|absent, check_in: 'HH:MM', check_out: 'HH:MM', note }
CREATE OR REPLACE FUNCTION public.set_attendance(p_employee_id uuid, p_day date, p_data jsonb)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company uuid;
  v_status text;
  v_in time;
  v_out time;
BEGIN
  IF NOT public.has_permission('hr') THEN RAISE EXCEPTION 'forbidden'; END IF;
  v_company := public.get_company_id();
  PERFORM 1 FROM public.employees WHERE id = p_employee_id AND company_id = v_company;
  IF NOT FOUND THEN RAISE EXCEPTION 'Employee not found'; END IF;

  v_status := COALESCE(NULLIF(p_data->>'status', ''), 'present');
  IF v_status NOT IN ('present', 'absent') THEN RAISE EXCEPTION 'Invalid status'; END IF;
  v_in := NULLIF(p_data->>'check_in', '')::time;
  v_out := NULLIF(p_data->>'check_out', '')::time;
  IF v_status = 'absent' THEN v_in := NULL; v_out := NULL; END IF;
  IF v_in IS NOT NULL AND v_out IS NOT NULL AND v_out <= v_in THEN
    RAISE EXCEPTION 'check_out must be after check_in';
  END IF;

  INSERT INTO public.attendance (company_id, employee_id, day, status, check_in, check_out, note, created_by)
  VALUES (v_company, p_employee_id, p_day, v_status, v_in, v_out, NULLIF(trim(p_data->>'note'), ''), auth.uid())
  ON CONFLICT (employee_id, day) DO UPDATE
    SET status = EXCLUDED.status, check_in = EXCLUDED.check_in, check_out = EXCLUDED.check_out,
        note = EXCLUDED.note, updated_at = now();
END;
$$;
GRANT EXECUTE ON FUNCTION public.set_attendance(uuid, date, jsonb) TO authenticated;

CREATE OR REPLACE FUNCTION public.clear_attendance(p_employee_id uuid, p_day date)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NOT public.has_permission('hr') THEN RAISE EXCEPTION 'forbidden'; END IF;
  DELETE FROM public.attendance WHERE employee_id = p_employee_id AND day = p_day AND company_id = public.get_company_id();
END;
$$;
GRANT EXECUTE ON FUNCTION public.clear_attendance(uuid, date) TO authenticated;

-- ─── set_employee_pay: schedule for HR, pay type and rate for the owner ─────
-- p_data: { pay_type, rate, work_start, work_end, work_days: [1..7] }
CREATE OR REPLACE FUNCTION public.set_employee_pay(p_id uuid, p_data jsonb)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company uuid;
  v_owner boolean;
  v_days smallint[];
  v_start time;
  v_end time;
BEGIN
  IF NOT public.has_permission('hr') THEN RAISE EXCEPTION 'forbidden'; END IF;
  v_company := public.get_company_id();
  PERFORM 1 FROM public.employees WHERE id = p_id AND company_id = v_company;
  IF NOT FOUND THEN RAISE EXCEPTION 'Employee not found'; END IF;
  v_owner := (SELECT role FROM public.users WHERE id = auth.uid()) = 'owner';

  IF p_data ? 'work_start' OR p_data ? 'work_end' THEN
    v_start := COALESCE(NULLIF(p_data->>'work_start', '')::time, '09:00');
    v_end := COALESCE(NULLIF(p_data->>'work_end', '')::time, '18:00');
    IF v_end <= v_start THEN RAISE EXCEPTION 'work_end must be after work_start'; END IF;
    UPDATE public.employees SET work_start = v_start, work_end = v_end WHERE id = p_id;
  END IF;

  IF p_data ? 'work_days' THEN
    SELECT COALESCE(array_agg(DISTINCT v::smallint ORDER BY v::smallint), '{}')
      INTO v_days FROM jsonb_array_elements_text(p_data->'work_days') v WHERE v::int BETWEEN 1 AND 7;
    UPDATE public.employees SET work_days = v_days WHERE id = p_id;
  END IF;

  IF v_owner THEN
    IF p_data ? 'pay_type' THEN
      IF p_data->>'pay_type' NOT IN ('monthly', 'daily', 'hourly') THEN RAISE EXCEPTION 'Invalid pay type'; END IF;
      UPDATE public.employees SET pay_type = p_data->>'pay_type' WHERE id = p_id;
    END IF;
    IF p_data ? 'rate' THEN
      IF COALESCE(NULLIF(p_data->>'rate', '')::numeric, 0) < 0 THEN RAISE EXCEPTION 'Rate cannot be negative'; END IF;
      UPDATE public.employees SET rate = COALESCE(NULLIF(p_data->>'rate', '')::numeric, 0) WHERE id = p_id;
    END IF;
  END IF;
END;
$$;
GRANT EXECUTE ON FUNCTION public.set_employee_pay(uuid, jsonb) TO authenticated;

-- ─── payroll_month ──────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.payroll_month(p_month date)
RETURNS TABLE (
  employee_id uuid, name text, position_name text, department_name text, pay_type text,
  rate numeric, days_worked numeric, hours numeric, earned numeric,
  bonus numeric, penalty numeric, advance numeric, paid numeric, balance numeric
)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company uuid;
  v_month date;
BEGIN
  IF NOT public.has_permission('hr') THEN RAISE EXCEPTION 'forbidden'; END IF;
  IF (SELECT role FROM public.users WHERE id = auth.uid()) IS DISTINCT FROM 'owner' THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  v_company := public.get_company_id();
  v_month := date_trunc('month', p_month)::date;

  RETURN QUERY
  WITH base AS (
    SELECT e.id, trim(e.last_name || ' ' || e.first_name) AS nm, e.position_name AS pos, e.department_name AS dep,
           e.pay_type AS pt, e.salary, e.rate AS rt,
           s.days_worked AS dw, s.hours_worked AS hw, s.planned_total AS pt_h, s.worked_total AS wt_h
      FROM public.employees e
      CROSS JOIN LATERAL (
        SELECT COALESCE(sum(CASE WHEN NOT d.future THEN
                 CASE WHEN d.std_hours > 0 THEN LEAST(1, d.hours / d.std_hours) WHEN d.hours > 0 THEN 1 ELSE 0 END END), 0) AS days_worked,
               COALESCE(sum(CASE WHEN NOT d.future THEN d.hours END), 0) AS hours_worked,
               COALESCE(sum(d.planned_hours), 0) AS planned_total,
               COALESCE(sum(CASE WHEN d.future THEN d.planned_hours ELSE d.hours END), 0) AS worked_total
          FROM public._att_days(e.id, v_month) d
      ) s
     WHERE e.company_id = v_company
       AND (e.status <> 'terminated'
            OR EXISTS (SELECT 1 FROM public.salary_payments sp WHERE sp.employee_id = e.id AND sp.period = v_month))
  ), money AS (
    SELECT b.*,
           CASE b.pt
             WHEN 'monthly' THEN CASE WHEN b.pt_h > 0 THEN b.salary * b.wt_h / b.pt_h ELSE b.salary END
             WHEN 'daily' THEN b.rt * b.dw
             ELSE b.rt * b.hw
           END AS earn,
           COALESCE((SELECT sum(r.amount) FROM public.reward_penalty_entries r
                      WHERE r.employee_id = b.id AND r.type = 'reward' AND r.date >= v_month AND r.date < v_month + interval '1 month'), 0) AS bon,
           COALESCE((SELECT sum(r.amount) FROM public.reward_penalty_entries r
                      WHERE r.employee_id = b.id AND r.type = 'penalty' AND r.date >= v_month AND r.date < v_month + interval '1 month'), 0) AS pen,
           COALESCE((SELECT sum(p.amount) FROM public.salary_payments p WHERE p.employee_id = b.id AND p.period = v_month AND p.kind = 'advance'), 0) AS adv,
           COALESCE((SELECT sum(p.amount) FROM public.salary_payments p WHERE p.employee_id = b.id AND p.period = v_month AND p.kind = 'salary'), 0) AS sal
      FROM base b
  )
  SELECT m.id, m.nm, m.pos, m.dep, m.pt,
         CASE WHEN m.pt = 'monthly' THEN m.salary ELSE m.rt END,
         round(m.dw, 2), round(m.hw, 2), round(m.earn, 2),
         m.bon, m.pen, m.adv, m.sal,
         round(m.earn + m.bon - m.pen - m.adv - m.sal, 2)
    FROM money m
   ORDER BY m.nm;
END;
$$;
GRANT EXECUTE ON FUNCTION public.payroll_month(date) TO authenticated;

-- ─── pay_salary: now with a kind (salary | advance) ─────────────────────────
-- p_data: { kind, period: 'YYYY-MM' or date, amount, payment_method, paid_on, note }
CREATE OR REPLACE FUNCTION public.pay_salary(p_employee_id uuid, p_data jsonb)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid;
  v_emp public.employees%ROWTYPE;
  v_amount numeric;
  v_period date;
  v_paid_on date;
  v_method text;
  v_kind text;
  v_category uuid;
  v_expense uuid;
  v_id uuid;
BEGIN
  IF NOT public.has_permission('hr') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  IF (SELECT role FROM public.users WHERE id = auth.uid()) IS DISTINCT FROM 'owner' THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;

  SELECT * INTO v_emp FROM public.employees WHERE id = p_employee_id AND company_id = v_company_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Employee not found';
  END IF;

  v_amount := NULLIF(p_data->>'amount', '')::numeric;
  IF v_amount IS NULL OR v_amount <= 0 THEN
    RAISE EXCEPTION 'Amount must be greater than zero';
  END IF;

  v_kind := COALESCE(NULLIF(p_data->>'kind', ''), 'salary');
  IF v_kind NOT IN ('salary', 'advance') THEN
    RAISE EXCEPTION 'Invalid payment kind';
  END IF;

  v_period := date_trunc('month', COALESCE(NULLIF(p_data->>'period', '') || CASE WHEN length(p_data->>'period') = 7 THEN '-01' ELSE '' END, to_char(now() AT TIME ZONE 'Asia/Tashkent', 'YYYY-MM-01'))::date)::date;
  v_paid_on := COALESCE(NULLIF(p_data->>'paid_on', '')::date, (now() AT TIME ZONE 'Asia/Tashkent')::date);
  v_method := COALESCE(NULLIF(p_data->>'payment_method', ''), 'cash');
  IF v_method NOT IN ('cash', 'card', 'transfer') THEN
    RAISE EXCEPTION 'Invalid payment method';
  END IF;

  SELECT id INTO v_category FROM public.expense_categories WHERE company_id = v_company_id AND name = 'Maosh';
  IF v_category IS NULL THEN
    INSERT INTO public.expense_categories (company_id, name, color) VALUES (v_company_id, 'Maosh', '#22c55e')
    ON CONFLICT (company_id, name) DO NOTHING;
    SELECT id INTO v_category FROM public.expense_categories WHERE company_id = v_company_id AND name = 'Maosh';
  END IF;

  INSERT INTO public.expenses (company_id, branch_id, category_id, amount, payment_method, date, note, created_by)
  VALUES (
    v_company_id, public.resolve_branch_id(NULL), v_category, v_amount, v_method, v_paid_on,
    trim(CASE WHEN v_kind = 'advance' THEN 'Avans: ' ELSE 'Oylik: ' END || v_emp.last_name || ' ' || v_emp.first_name
         || ' (' || to_char(v_period, 'YYYY-MM') || ')'
         || COALESCE(' · ' || NULLIF(trim(p_data->>'note'), ''), '')),
    auth.uid()
  ) RETURNING id INTO v_expense;

  INSERT INTO public.salary_payments (company_id, employee_id, period, amount, payment_method, paid_on, note, expense_id, created_by, kind)
  VALUES (v_company_id, p_employee_id, v_period, v_amount, v_method, v_paid_on, NULLIF(trim(p_data->>'note'), ''), v_expense, auth.uid(), v_kind)
  RETURNING id INTO v_id;

  RETURN v_id;
END;
$$;
GRANT EXECUTE ON FUNCTION public.pay_salary(uuid, jsonb) TO authenticated;
