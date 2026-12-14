-- Distributsiya "Savdo jamoasi" (SD Торговая команда): agents, supervisors,
-- expeditors are Jamoa users with dist_staff flags. Adds supervisor role and
-- link, agent type / code, allowed price types, expeditor vehicle / address.

ALTER TABLE public.dist_staff
  ADD COLUMN IF NOT EXISTS is_supervisor boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS supervisor_id uuid REFERENCES public.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS agent_type text NOT NULL DEFAULT 'agent' CHECK (agent_type IN ('agent', 'van', 'merchandiser')),
  ADD COLUMN IF NOT EXISTS price_list_ids uuid[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS address text CHECK (address IS NULL OR length(address) <= 200);

-- p_data keys present = fields to set: is_agent, is_expeditor, is_supervisor,
-- code, vehicle, address, agent_type, supervisor_id, price_list_ids.
CREATE OR REPLACE FUNCTION public.dist_save_staff_v2(p_user_ids uuid[], p_data jsonb)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid := public.dist_require();
  v_id uuid;
  v_n integer := 0;
  v_sup uuid := NULLIF(p_data->>'supervisor_id', '')::uuid;
  v_pls uuid[];
BEGIN
  IF NOT public.dist_is_admin() THEN RAISE EXCEPTION 'forbidden'; END IF;
  IF p_data ? 'supervisor_id' AND v_sup IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM public.dist_staff WHERE user_id = v_sup AND company_id = v_company_id AND is_supervisor) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'supervisor';
  END IF;
  IF p_data ? 'agent_type' AND p_data->>'agent_type' NOT IN ('agent', 'van', 'merchandiser') THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'agent_type';
  END IF;
  IF p_data ? 'price_list_ids' THEN
    SELECT COALESCE(array_agg(pl.id), '{}') INTO v_pls FROM public.price_lists pl
    WHERE pl.company_id = v_company_id AND pl.id IN (SELECT x::uuid FROM jsonb_array_elements_text(p_data->'price_list_ids') x);
  END IF;
  FOREACH v_id IN ARRAY COALESCE(p_user_ids, '{}') LOOP
    IF NOT EXISTS (SELECT 1 FROM public.users WHERE id = v_id AND company_id = v_company_id) THEN CONTINUE; END IF;
    INSERT INTO public.dist_staff (user_id, company_id) VALUES (v_id, v_company_id) ON CONFLICT (user_id) DO NOTHING;
    UPDATE public.dist_staff SET
      is_agent = CASE WHEN p_data ? 'is_agent' THEN COALESCE((p_data->>'is_agent')::boolean, false) ELSE is_agent END,
      is_expeditor = CASE WHEN p_data ? 'is_expeditor' THEN COALESCE((p_data->>'is_expeditor')::boolean, false) ELSE is_expeditor END,
      is_supervisor = CASE WHEN p_data ? 'is_supervisor' THEN COALESCE((p_data->>'is_supervisor')::boolean, false) ELSE is_supervisor END,
      code = CASE WHEN p_data ? 'code' THEN NULLIF(btrim(COALESCE(p_data->>'code', '')), '') ELSE code END,
      vehicle = CASE WHEN p_data ? 'vehicle' THEN NULLIF(btrim(COALESCE(p_data->>'vehicle', '')), '') ELSE vehicle END,
      address = CASE WHEN p_data ? 'address' THEN NULLIF(btrim(COALESCE(p_data->>'address', '')), '') ELSE address END,
      agent_type = CASE WHEN p_data ? 'agent_type' THEN p_data->>'agent_type' ELSE agent_type END,
      supervisor_id = CASE WHEN p_data ? 'supervisor_id' THEN v_sup ELSE supervisor_id END,
      price_list_ids = CASE WHEN p_data ? 'price_list_ids' THEN v_pls ELSE price_list_ids END,
      updated_at = now()
    WHERE user_id = v_id;
    v_n := v_n + 1;
  END LOOP;
  RETURN v_n;
END;
$$;
REVOKE ALL ON FUNCTION public.dist_save_staff_v2(uuid[], jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.dist_save_staff_v2(uuid[], jsonb) TO authenticated;

NOTIFY pgrst, 'reload schema';
