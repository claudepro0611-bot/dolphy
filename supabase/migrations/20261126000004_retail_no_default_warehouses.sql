-- A new retail firm starts with no warehouses (the owner creates the ones
-- the shop really has). Production firms keep their single main warehouse.

CREATE OR REPLACE FUNCTION public.handle_new_company()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_branch_id uuid;
BEGIN
  INSERT INTO public.branches (company_id, name, is_default, is_active)
  VALUES (NEW.id, 'Asosiy filial', true, true)
  RETURNING id INTO v_branch_id;
  IF NEW.business_type = 'production' THEN
    -- One main warehouse holding every storage type: production and
    -- processing take inputs and put outputs in the SAME warehouse (there is
    -- no transfer document yet), so split raw/finished warehouses would make
    -- the first production run impossible. Firms can add more later.
    INSERT INTO public.prod_warehouses (company_id, name, storage_types)
    VALUES (NEW.id, 'Asosiy ombor',
            ARRAY['raw', 'finished', 'production', 'processing', 'return']::text[]);
    INSERT INTO public.company_settings (company_id, settings)
    VALUES (
      NEW.id,
      jsonb_build_object(
        'product', jsonb_build_object(
          'unit_types', '["kg","l","dona"]'::jsonb,
          'block_size', 1
        )
      )
    )
    ON CONFLICT (company_id) DO UPDATE
      SET settings = jsonb_set(
        public.company_settings.settings,
        '{product}',
        COALESCE(public.company_settings.settings->'product', '{}'::jsonb)
          || jsonb_build_object('unit_types', '["kg","l","dona"]'::jsonb),
        true
      );
  END IF;
  -- Retail: no default warehouses (was 'Kiyimlar ombori' + 'Oyoq kiyim ombori').
  RETURN NEW;
END;
$function$;
