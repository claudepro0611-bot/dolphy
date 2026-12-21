-- HR: edit an employee, and pay a monthly salary.
--
-- update_employee: same checks as create_employee; a position / department /
-- salary change also leaves a row in position_history. The salary can only be
-- changed by the owner (check_employees_column_access trigger already does it).
--
-- salary_payments: one row per payment (month, amount, method, note). Each
-- payment is also booked as an expense in the "Maosh" category, so profit
-- reports count it. Owner only, like the salary itself.

CREATE TABLE IF NOT EXISTS public.salary_payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  employee_id uuid NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  period date NOT NULL,                       -- first day of the month it is for
  amount numeric(14,2) NOT NULL CHECK (amount > 0),
  payment_method text NOT NULL DEFAULT 'cash' CHECK (payment_method IN ('cash', 'card', 'transfer')),
  paid_on date NOT NULL DEFAULT CURRENT_DATE,
  note text,
  expense_id uuid REFERENCES public.expenses(id) ON DELETE SET NULL,
  created_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS salary_payments_employee_idx ON public.salary_payments (employee_id, period);
CREATE INDEX IF NOT EXISTS salary_payments_company_idx ON public.salary_payments (company_id);

ALTER TABLE public.salary_payments ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Owner reads salary payments" ON public.salary_payments;
CREATE POLICY "Owner reads salary payments" ON public.salary_payments
  FOR SELECT USING (
    company_id = public.get_company_id()
    AND (SELECT role FROM public.users WHERE id = auth.uid()) = 'owner'
  );

REVOKE INSERT, UPDATE, DELETE ON public.salary_payments FROM authenticated, anon;
GRANT SELECT ON public.salary_payments TO authenticated;

-- ─── update_employee ────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.update_employee(p_id uuid, p_data jsonb)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid;
  v_old public.employees%ROWTYPE;
  v_position_id uuid;
  v_department_id uuid;
  v_salary numeric;
  v_position_name text;
  v_department_name text;
  v_status text;
BEGIN
  IF NOT public.has_permission('hr') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;

  SELECT * INTO v_old FROM public.employees WHERE id = p_id AND company_id = v_company_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Employee not found';
  END IF;

  IF p_data IS NULL
     OR NULLIF(trim(p_data->>'first_name'), '') IS NULL
     OR NULLIF(trim(p_data->>'last_name'), '') IS NULL THEN
    RAISE EXCEPTION 'First and last name are required';
  END IF;

  v_salary := COALESCE(NULLIF(p_data->>'salary', '')::numeric, v_old.salary);
  IF v_salary < 0 THEN
    RAISE EXCEPTION 'Salary cannot be negative';
  END IF;

  v_status := COALESCE(NULLIF(p_data->>'status', ''), v_old.status);
  IF v_status NOT IN ('active', 'on-leave', 'terminated') THEN
    RAISE EXCEPTION 'Invalid status';
  END IF;

  v_position_id := NULLIF(p_data->>'position_id', '')::uuid;
  IF v_position_id IS NOT NULL THEN
    PERFORM 1 FROM public.positions WHERE id = v_position_id AND company_id = v_company_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'Position not found'; END IF;
  END IF;

  v_department_id := NULLIF(p_data->>'department_id', '')::uuid;
  IF v_department_id IS NOT NULL THEN
    PERFORM 1 FROM public.departments WHERE id = v_department_id AND company_id = v_company_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'Department not found'; END IF;
  END IF;

  v_position_name := NULLIF(p_data->>'position_name', '');
  v_department_name := NULLIF(p_data->>'department_name', '');

  UPDATE public.employees SET
    first_name = trim(p_data->>'first_name'),
    last_name = trim(p_data->>'last_name'),
    phone = NULLIF(p_data->>'phone', ''),
    birth_date = NULLIF(p_data->>'birth_date', '')::date,
    address = NULLIF(p_data->>'address', ''),
    position_id = v_position_id,
    position_name = v_position_name,
    department_id = v_department_id,
    department_name = v_department_name,
    salary = v_salary,
    start_date = COALESCE(NULLIF(p_data->>'start_date', '')::date, v_old.start_date),
    status = v_status
  WHERE id = p_id;

  IF v_position_name IS DISTINCT FROM v_old.position_name
     OR v_department_name IS DISTINCT FROM v_old.department_name
     OR v_salary IS DISTINCT FROM v_old.salary THEN
    INSERT INTO public.position_history (
      company_id, employee_id, date, position_name, department_name, salary, note
    ) VALUES (
      v_company_id, p_id, (now() AT TIME ZONE 'Asia/Tashkent')::date,
      v_position_name, v_department_name, v_salary, 'Ma''lumotlar o''zgartirildi'
    );
  END IF;
END;
$$;

GRANT EXECUTE ON FUNCTION public.update_employee(uuid, jsonb) TO authenticated;

-- ─── pay_salary ─────────────────────────────────────────────────────────────
-- p_data: { period: 'YYYY-MM' or date, amount, payment_method, paid_on, note }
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
    trim('Oylik: ' || v_emp.last_name || ' ' || v_emp.first_name || ' (' || to_char(v_period, 'YYYY-MM') || ')'
         || COALESCE(' · ' || NULLIF(trim(p_data->>'note'), ''), '')),
    auth.uid()
  ) RETURNING id INTO v_expense;

  INSERT INTO public.salary_payments (company_id, employee_id, period, amount, payment_method, paid_on, note, expense_id, created_by)
  VALUES (v_company_id, p_employee_id, v_period, v_amount, v_method, v_paid_on, NULLIF(trim(p_data->>'note'), ''), v_expense, auth.uid())
  RETURNING id INTO v_id;

  RETURN v_id;
END;
$$;

GRANT EXECUTE ON FUNCTION public.pay_salary(uuid, jsonb) TO authenticated;

-- ─── delete_salary_payment ──────────────────────────────────────────────────
-- Removes the payment and the expense it booked.
CREATE OR REPLACE FUNCTION public.delete_salary_payment(p_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid;
  v_expense uuid;
BEGIN
  IF NOT public.has_permission('hr') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  IF (SELECT role FROM public.users WHERE id = auth.uid()) IS DISTINCT FROM 'owner' THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  v_company_id := public.get_company_id();
  DELETE FROM public.salary_payments WHERE id = p_id AND company_id = v_company_id RETURNING expense_id INTO v_expense;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Payment not found';
  END IF;
  IF v_expense IS NOT NULL THEN
    DELETE FROM public.expenses WHERE id = v_expense AND company_id = v_company_id;
  END IF;
END;
$$;

GRANT EXECUTE ON FUNCTION public.delete_salary_payment(uuid) TO authenticated;
