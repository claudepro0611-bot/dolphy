-- Rang bo'yicha qoldiq nazorati (retail clothing): low stock is judged per
-- product COLOR, summed over all sizes and all warehouses of a branch, not
-- per size variant.
--
--   product_color_min_stock   optional per-color threshold; a color without a
--                             row uses products.min_stock. 0 = no alert.
--   set_product_color_min_stock(product, items)   replaces the product's rows
--                             (items = [{color, min_stock|null}], null/'' -> row removed).
--   retail_low_stock_colors(branch, limit)        rows (product, color, branch)
--                             whose summed stock <= threshold (0 or below = "tugadi").
-- UI: header bell (components/layout/RetailStockBell.tsx), product edit modal.

CREATE TABLE IF NOT EXISTS public.product_color_min_stock (
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  product_id uuid NOT NULL REFERENCES public.products(id) ON DELETE CASCADE,
  color text NOT NULL DEFAULT '',
  min_stock numeric(14,3) NOT NULL CHECK (min_stock >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (product_id, color)
);
CREATE INDEX IF NOT EXISTS product_color_min_stock_company_idx ON public.product_color_min_stock (company_id);

ALTER TABLE public.product_color_min_stock ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS product_color_min_stock_select ON public.product_color_min_stock;
CREATE POLICY product_color_min_stock_select ON public.product_color_min_stock
  FOR SELECT TO authenticated
  USING (company_id = public.get_company_id());
REVOKE ALL ON public.product_color_min_stock FROM anon;
REVOKE INSERT, UPDATE, DELETE ON public.product_color_min_stock FROM authenticated;
GRANT SELECT ON public.product_color_min_stock TO authenticated;

CREATE OR REPLACE FUNCTION public.set_product_color_min_stock(p_product_id uuid, p_items jsonb)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid;
  v_item jsonb;
  v_color text;
  v_min text;
BEGIN
  IF NOT public.has_permission('mahsulotlar') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  PERFORM public.catalog_require_admin();

  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.products WHERE id = p_product_id AND company_id = v_company_id) THEN
    RAISE EXCEPTION 'Product not found';
  END IF;
  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' THEN
    RAISE EXCEPTION 'invalid_input' USING ERRCODE = '22023';
  END IF;

  DELETE FROM public.product_color_min_stock WHERE product_id = p_product_id AND company_id = v_company_id;

  FOR v_item IN SELECT * FROM jsonb_array_elements(p_items) LOOP
    v_color := COALESCE(trim(v_item->>'color'), '');
    v_min := NULLIF(trim(COALESCE(v_item->>'min_stock', '')), '');
    CONTINUE WHEN v_min IS NULL;
    IF v_min !~ '^[0-9]+(\.[0-9]{1,3})?$' THEN
      RAISE EXCEPTION 'invalid_input' USING ERRCODE = '22023', DETAIL = 'min_stock';
    END IF;
    INSERT INTO public.product_color_min_stock (company_id, product_id, color, min_stock)
    VALUES (v_company_id, p_product_id, v_color, v_min::numeric)
    ON CONFLICT (product_id, color) DO UPDATE SET min_stock = EXCLUDED.min_stock, updated_at = now();
  END LOOP;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.set_product_color_min_stock(uuid, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_product_color_min_stock(uuid, jsonb) TO authenticated;

CREATE OR REPLACE FUNCTION public.retail_low_stock_colors(p_branch_id uuid DEFAULT NULL, p_limit integer DEFAULT 200)
RETURNS TABLE (
  product_id uuid,
  product_name text,
  color text,
  branch_id uuid,
  branch_name text,
  stock numeric,
  min_stock numeric
)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid;
  v_branch_ids uuid[];
BEGIN
  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RETURN;
  END IF;
  IF p_branch_id IS NOT NULL THEN
    PERFORM public.assert_branch_access(p_branch_id);
  END IF;
  v_branch_ids := public.get_branch_ids();

  RETURN QUERY
  WITH g AS (
    SELECT ps.product_id, ps.color, ps.branch_id, SUM(ps.stock) AS stock
    FROM public.product_sizes ps
    WHERE ps.company_id = v_company_id
      AND ps.branch_id = ANY (v_branch_ids)
      AND (p_branch_id IS NULL OR ps.branch_id = p_branch_id)
    GROUP BY ps.product_id, ps.color, ps.branch_id
  )
  SELECT g.product_id, p.name, g.color, g.branch_id, b.name, g.stock,
         COALESCE(m.min_stock, p.min_stock::numeric) AS min_stock
  FROM g
  JOIN public.products p ON p.id = g.product_id AND p.company_id = v_company_id AND p.status = 'active'
  LEFT JOIN public.product_color_min_stock m ON m.product_id = g.product_id AND m.color = g.color
  LEFT JOIN public.branches b ON b.id = g.branch_id
  WHERE COALESCE(m.min_stock, p.min_stock::numeric) > 0
    AND g.stock <= COALESCE(m.min_stock, p.min_stock::numeric)
  ORDER BY (g.stock <= 0) DESC, p.name, g.color, b.name
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 200), 1), 1000);
END;
$$;
REVOKE EXECUTE ON FUNCTION public.retail_low_stock_colors(uuid, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.retail_low_stock_colors(uuid, integer) TO authenticated;

NOTIFY pgrst, 'reload schema';
