-- 24.11.2026: POS / sales read product-level list prices.
-- Order: variant override (price_list_items) -> product-level price
-- (price_list_product_prices) -> base (selling / purchase) +- % and rounding.
-- pos_lookups returns product-level prices expanded to variants so the web POS,
-- the new-sale form and the mobile POS mirror sell_cart without code changes.

CREATE OR REPLACE FUNCTION public.price_list_price(p_price_list_id uuid, p_product_size_id uuid)
 RETURNS numeric
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid := public.get_company_id();
  v_pl RECORD;
  v_override numeric;
  v_base numeric;
  v_price numeric;
BEGIN
  SELECT * INTO v_pl FROM public.price_lists
  WHERE id = p_price_list_id AND company_id = v_company_id AND is_active;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT price INTO v_override FROM public.price_list_items
  WHERE price_list_id = p_price_list_id AND product_size_id = p_product_size_id;
  IF FOUND THEN
    RETURN v_override;
  END IF;

  -- Product-level list price (Dilbah model, migration 20261124000003).
  SELECT pp.price INTO v_override
  FROM public.price_list_product_prices pp
  JOIN public.product_sizes ps ON ps.product_id = pp.product_id AND ps.company_id = pp.company_id
  WHERE pp.price_list_id = p_price_list_id AND ps.id = p_product_size_id AND ps.company_id = v_company_id;
  IF FOUND THEN
    RETURN v_override;
  END IF;

  SELECT CASE
           WHEN v_pl.base = 'purchase' THEN COALESCE(ps.purchase_price, 0)
           WHEN ps.selling_price > 0 THEN ps.selling_price
           ELSE p.price
         END
    INTO v_base
  FROM public.product_sizes ps
  JOIN public.products p ON p.id = ps.product_id
  WHERE ps.id = p_product_size_id AND ps.company_id = v_company_id;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  v_price := v_base * (1 + v_pl.adjust_percent / 100);
  IF v_pl.rounding > 0 THEN
    v_price := round(v_price / v_pl.rounding) * v_pl.rounding;
  END IF;
  RETURN round(GREATEST(v_price, 0), 2);
END;
$function$;

CREATE OR REPLACE FUNCTION public.pos_lookups(p_branch_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_branch uuid;
BEGIN
  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RETURN jsonb_build_object('customers', '[]'::jsonb,
                              'price_lists', '[]'::jsonb,
                              'price_list_items', '[]'::jsonb);
  END IF;

  v_branch := public.resolve_branch_id(p_branch_id);

  RETURN jsonb_build_object(
    'customers', (
      SELECT coalesce(jsonb_agg(jsonb_build_object(
               'id',            c.id,
               'full_name',     c.full_name,
               'phone',         c.phone,
               'price_list_id', c.price_list_id
             )), '[]'::jsonb)
      FROM public.customers c
      WHERE c.company_id = v_company_id
        AND c.branch_id = v_branch
    ),
    -- Price lists are company-wide (unchanged).
    'price_lists', (
      SELECT coalesce(jsonb_agg(jsonb_build_object(
               'id',             pl.id,
               'name',           pl.name,
               'base',           pl.base,
               'adjust_percent', pl.adjust_percent,
               'rounding',       pl.rounding,
               'is_active',      pl.is_active
             )), '[]'::jsonb)
      FROM public.price_lists pl
      WHERE pl.company_id = v_company_id
    ),
    'price_list_items', (
      SELECT coalesce(jsonb_agg(jsonb_build_object(
               'price_list_id',   pli.price_list_id,
               'product_size_id', pli.product_size_id,
               'price',           pli.price
             )), '[]'::jsonb)
      FROM (
        -- Variant overrides first; product-level list prices (migration
        -- 20261124000003) apply to every variant of the product without one,
        -- so POS / mobile clients keep using one override map.
        SELECT pli.price_list_id, pli.product_size_id, pli.price
        FROM public.price_list_items pli
        WHERE pli.company_id = v_company_id
        UNION ALL
        SELECT pp.price_list_id, ps.id, pp.price
        FROM public.price_list_product_prices pp
        JOIN public.product_sizes ps ON ps.product_id = pp.product_id AND ps.company_id = pp.company_id
        WHERE pp.company_id = v_company_id
          AND NOT EXISTS (SELECT 1 FROM public.price_list_items x
                          WHERE x.price_list_id = pp.price_list_id AND x.product_size_id = ps.id)
      ) pli
    )
  );
END;
$function$;
