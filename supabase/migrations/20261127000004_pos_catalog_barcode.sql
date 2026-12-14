-- POS scan mode shows each cart line's barcode: pos_catalog() returns
-- product_sizes.barcode too. Otherwise unchanged (copied from the live definition).

CREATE OR REPLACE FUNCTION public.pos_catalog(p_branch_id uuid DEFAULT NULL::uuid)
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
    RETURN jsonb_build_object('products', '[]'::jsonb, 'sizes', '[]'::jsonb);
  END IF;

  v_branch := public.resolve_branch_id(p_branch_id);

  RETURN jsonb_build_object(
    -- Products are company-wide (shared catalog): all active ones.
    'products', (
      SELECT coalesce(jsonb_agg(jsonb_build_object(
               'id',        p.id,
               'name',      p.name,
               'sku',       p.sku,
               'category',  p.category,
               'price',     p.price,
               'status',    p.status,
               'image_url', p.image_url,
               'unit',      coalesce(p.unit, 'dona')
             )), '[]'::jsonb)
      FROM public.products p
      WHERE p.company_id = v_company_id
        AND p.status = 'active'
    ),
    -- Every variant row of the branch, including stock = 0.
    'sizes', (
      SELECT coalesce(jsonb_agg(jsonb_build_object(
               'id',                        ps.id,
               'product_id',                ps.product_id,
               'size',                      ps.size,
               'color',                     ps.color,
               'stock',                     ps.stock,
               'purchase_price',            ps.purchase_price,
               'selling_price',             ps.selling_price,
               'sku',                       ps.sku,
               'companion_product_size_id', ps.companion_product_size_id,
               'barcode',                   ps.barcode
             )), '[]'::jsonb)
      FROM public.product_sizes ps
      WHERE ps.company_id = v_company_id
        AND ps.branch_id = v_branch
    )
  );
END;
$function$;
