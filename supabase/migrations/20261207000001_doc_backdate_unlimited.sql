-- Per-firm "Eski sana bilan hujjat (cheklovsiz)": when
-- company_settings.settings.retail.docBackdateUnlimited = true, the firm's
-- owner / admin may date retail documents (kirim, chiqim, supplier payments
-- and adjustments, their edits) any day in the past. Staff keep 1 day; the
-- future limit (tomorrow) and the opening rule stay as they were.
-- Body otherwise identical to 20261123000001 (live prosrc checked 07.12.2026).

CREATE OR REPLACE FUNCTION public.retail_check_doc_date(p_day date, p_kind text)
RETURNS void LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO 'public', 'pg_temp' AS $$
DECLARE
  v_today date := (now() AT TIME ZONE 'Asia/Tashkent')::date;
  v_role text;
  v_company uuid;
  v_unlimited boolean := false;
BEGIN
  IF p_day IS NULL OR NOT isfinite(p_day) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'date';
  END IF;
  IF p_kind = 'opening' THEN
    IF p_day > v_today THEN
      RAISE EXCEPTION 'date_out_of_range' USING DETAIL = 'future';
    END IF;
    RETURN;
  END IF;
  SELECT u.role, u.company_id INTO v_role, v_company FROM public.users u WHERE u.id = auth.uid();
  IF v_role IN ('owner', 'admin') THEN
    SELECT COALESCE((cs.settings -> 'retail' ->> 'docBackdateUnlimited')::boolean, false)
      INTO v_unlimited
      FROM public.company_settings cs WHERE cs.company_id = v_company;
  END IF;
  IF NOT COALESCE(v_unlimited, false)
     AND p_day < v_today - (CASE WHEN v_role IN ('owner', 'admin') THEN 31 ELSE 1 END) THEN
    RAISE EXCEPTION 'date_out_of_range' USING DETAIL = 'too_old';
  END IF;
  IF p_day > v_today + 1 THEN
    RAISE EXCEPTION 'date_out_of_range' USING DETAIL = 'future';
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION public.retail_check_doc_date(date, text) FROM PUBLIC, anon, authenticated;
