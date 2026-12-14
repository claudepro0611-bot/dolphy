-- Retail price lists as documents (Tamweel / Dilbah model): currency
-- (UZS | USD, USD converted to so'm at the latest exchange rate on the
-- sale day), description, and one save RPC for name / currency /
-- description. The old rule fields (base / adjust / rounding) stay as the
-- fallback for products without a price in the list.

ALTER TABLE public.price_lists ADD COLUMN IF NOT EXISTS currency text NOT NULL DEFAULT 'UZS';
ALTER TABLE public.price_lists ADD COLUMN IF NOT EXISTS description text;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'price_lists_currency_check') THEN
    ALTER TABLE public.price_lists ADD CONSTRAINT price_lists_currency_check CHECK (currency IN ('UZS', 'USD'));
  END IF;
END $$;

-- Rate of a list currency to so'm (1 for UZS; latest USD rate up to today; NULL when none).
CREATE OR REPLACE FUNCTION public.retail_list_rate(p_company uuid, p_currency text)
RETURNS numeric
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT CASE
    WHEN COALESCE(p_currency, 'UZS') = 'UZS' THEN 1::numeric
    ELSE (SELECT r.rate FROM public.exchange_rates r
          WHERE r.company_id = p_company AND r.currency = p_currency
            AND r.rate_date <= (now() AT TIME ZONE 'Asia/Tashkent')::date
          ORDER BY r.rate_date DESC LIMIT 1)
  END
$$;
REVOKE ALL ON FUNCTION public.retail_list_rate(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.retail_list_rate(uuid, text) TO authenticated;

-- List price in so'm: variant override -> product price (both in the list
-- currency, converted) -> base +- % rule.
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
  v_rate numeric;
BEGIN
  SELECT * INTO v_pl FROM public.price_lists
  WHERE id = p_price_list_id AND company_id = v_company_id AND is_active;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  v_rate := public.retail_list_rate(v_company_id, v_pl.currency);

  IF v_rate IS NOT NULL THEN
    SELECT price INTO v_override FROM public.price_list_items
    WHERE price_list_id = p_price_list_id AND product_size_id = p_product_size_id;
    IF FOUND THEN
      RETURN round(v_override * v_rate, 2);
    END IF;

    SELECT pp.price INTO v_override
    FROM public.price_list_product_prices pp
    JOIN public.product_sizes ps ON ps.product_id = pp.product_id AND ps.company_id = pp.company_id
    WHERE pp.price_list_id = p_price_list_id AND ps.id = p_product_size_id AND ps.company_id = v_company_id;
    IF FOUND THEN
      RETURN round(v_override * v_rate, 2);
    END IF;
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

-- POS / manual sale lookups: list prices already in so'm.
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
    'price_lists', (
      SELECT coalesce(jsonb_agg(jsonb_build_object(
               'id',             pl.id,
               'name',           pl.name,
               'base',           pl.base,
               'adjust_percent', pl.adjust_percent,
               'rounding',       pl.rounding,
               'is_active',      pl.is_active,
               'currency',       pl.currency
             )), '[]'::jsonb)
      FROM public.price_lists pl
      WHERE pl.company_id = v_company_id
    ),
    'price_list_items', (
      SELECT coalesce(jsonb_agg(jsonb_build_object(
               'price_list_id',   x.price_list_id,
               'product_size_id', x.product_size_id,
               'price',           round(x.price * x.rate, 2)
             )), '[]'::jsonb)
      FROM (
        SELECT pli.price_list_id, pli.product_size_id, pli.price, r.rate
        FROM public.price_list_items pli
        JOIN public.price_lists pl ON pl.id = pli.price_list_id
        CROSS JOIN LATERAL (SELECT public.retail_list_rate(v_company_id, pl.currency) AS rate) r
        WHERE pli.company_id = v_company_id AND r.rate IS NOT NULL
        UNION ALL
        SELECT pp.price_list_id, ps.id, pp.price, r.rate
        FROM public.price_list_product_prices pp
        JOIN public.price_lists pl ON pl.id = pp.price_list_id
        CROSS JOIN LATERAL (SELECT public.retail_list_rate(v_company_id, pl.currency) AS rate) r
        JOIN public.product_sizes ps ON ps.product_id = pp.product_id AND ps.company_id = pp.company_id
        WHERE pp.company_id = v_company_id AND r.rate IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM public.price_list_items y
                          WHERE y.price_list_id = pp.price_list_id AND y.product_size_id = ps.id)
      ) x
    )
  );
END;
$function$;

-- Name / currency / description of a list (new lists: sale price +0% fallback).
CREATE OR REPLACE FUNCTION public.save_price_list_doc(p_id uuid, p_name text, p_currency text, p_description text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid := public.get_company_id();
  v_id uuid;
BEGIN
  IF NOT public.has_permission('mahsulotlar') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  PERFORM public.catalog_require_admin();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;
  IF NULLIF(btrim(COALESCE(p_name, '')), '') IS NULL THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'name';
  END IF;
  IF COALESCE(p_currency, 'UZS') NOT IN ('UZS', 'USD') THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'currency';
  END IF;

  IF p_id IS NULL THEN
    INSERT INTO public.price_lists (company_id, name, base, adjust_percent, rounding, is_active, currency, description)
    VALUES (v_company_id, btrim(p_name), 'selling', 0, 0, true, COALESCE(p_currency, 'UZS'), NULLIF(btrim(COALESCE(p_description, '')), ''))
    RETURNING id INTO v_id;
  ELSE
    UPDATE public.price_lists
    SET name = btrim(p_name), currency = COALESCE(p_currency, 'UZS'),
        description = NULLIF(btrim(COALESCE(p_description, '')), '')
    WHERE id = p_id AND company_id = v_company_id
    RETURNING id INTO v_id;
    IF v_id IS NULL THEN
      RAISE EXCEPTION 'Price list not found';
    END IF;
  END IF;
  RETURN v_id;
END;
$$;
REVOKE ALL ON FUNCTION public.save_price_list_doc(uuid, text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.save_price_list_doc(uuid, text, text, text) TO authenticated;
