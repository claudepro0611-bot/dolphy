-- Semi-automatic subscription billing: a firm reports a card transfer
-- ("To'lov qildim": amount, receipt, note), the super admin approves or
-- rejects it. Approval extends payment_due_date by N months, clears the
-- penalty and books the difference on the balance — in one transaction.
-- Writes go through server actions (service role); firms only read their own.

CREATE TABLE IF NOT EXISTS public.billing_payment_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  amount numeric(14,2) NOT NULL CHECK (amount > 0),
  receipt_path text,
  note text,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  months integer,
  reject_reason text,
  created_by uuid,
  created_by_name text,
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz,
  decided_by text,
  due_before date,
  due_after date
);
CREATE INDEX IF NOT EXISTS billing_payment_requests_company_idx ON public.billing_payment_requests (company_id, created_at DESC);
CREATE INDEX IF NOT EXISTS billing_payment_requests_status_idx ON public.billing_payment_requests (status, created_at DESC);

ALTER TABLE public.billing_payment_requests ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Firm reads own payment requests" ON public.billing_payment_requests;
CREATE POLICY "Firm reads own payment requests" ON public.billing_payment_requests
  FOR SELECT USING (company_id = (SELECT public.get_company_id()));
REVOKE INSERT, UPDATE, DELETE ON public.billing_payment_requests FROM anon, authenticated;
GRANT SELECT ON public.billing_payment_requests TO authenticated;

-- Private bucket for receipts (uploaded / read through the service role).
INSERT INTO storage.buckets (id, name, public)
VALUES ('billing-receipts', 'billing-receipts', false)
ON CONFLICT (id) DO NOTHING;

-- Approve / reject (service role only: called from the super admin action).
CREATE OR REPLACE FUNCTION public.billing_decide_request(p_id uuid, p_approve boolean, p_months integer, p_reason text, p_admin text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_req public.billing_payment_requests%ROWTYPE;
  v_co public.companies%ROWTYPE;
  v_today date := (now() AT TIME ZONE 'Asia/Tashkent')::date;
  v_from date;
  v_due date;
BEGIN
  SELECT * INTO v_req FROM public.billing_payment_requests WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'request_not_found';
  END IF;
  IF v_req.status <> 'pending' THEN
    RAISE EXCEPTION 'request_already_decided';
  END IF;

  IF NOT p_approve THEN
    UPDATE public.billing_payment_requests
    SET status = 'rejected', reject_reason = NULLIF(btrim(COALESCE(p_reason, '')), ''),
        decided_at = now(), decided_by = p_admin
    WHERE id = p_id;
    RETURN jsonb_build_object('status', 'rejected');
  END IF;

  IF p_months IS NULL OR p_months < 0 OR p_months > 36 THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'months';
  END IF;

  SELECT * INTO v_co FROM public.companies WHERE id = v_req.company_id FOR UPDATE;
  -- Months are added from the later of the current due date and today.
  v_from := GREATEST(COALESCE(v_co.payment_due_date, v_today), v_today);
  v_due := CASE WHEN p_months > 0 THEN (v_from + make_interval(months => p_months))::date ELSE v_co.payment_due_date END;

  UPDATE public.companies
  SET payment_due_date = v_due,
      balance = COALESCE(balance, 0) + v_req.amount
                - p_months * COALESCE(monthly_fee, 0)
                - COALESCE(total_penalty, 0),
      penalty_days = 0,
      total_penalty = 0,
      grace_period_start = NULL,
      last_payment_date = v_today
  WHERE id = v_req.company_id;

  UPDATE public.billing_payment_requests
  SET status = 'approved', months = p_months, decided_at = now(), decided_by = p_admin,
      due_before = v_co.payment_due_date, due_after = v_due
  WHERE id = p_id;

  RETURN jsonb_build_object('status', 'approved', 'due_after', v_due);
END;
$$;
REVOKE ALL ON FUNCTION public.billing_decide_request(uuid, boolean, integer, text, text) FROM PUBLIC, anon, authenticated;
