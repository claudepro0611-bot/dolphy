-- Retail warehouse audit fixes (22.11.2026)
--  1. RLS: direct table writes by authenticated users closed (all writes go through RPCs)
--  2. Inter-branch transfer re-averages the destination branch cost
--  3. Stock count keeps sales made after a line was counted (snapshot delta)
--  4. Deleting a purchase receipt reverses the weighted average
--  5. Supplier return price capped at the purchase cost
--  6. Manual return price capped at the selling price for non-admins
--  7. Write-offs keep their cost at the time of the write-off
--  8. Missing sub-permission keys inherit the parent key (fail-closed for new keys)
--  9. Concurrent receipts / transfers of one variant serialised (advisory lock)

-- ── 1. RLS ──────────────────────────────────────────────────────────────
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'stock_in_entries', 'products', 'product_groups', 'warehouses',
    'campaigns', 'coupons', 'departments', 'employees', 'expense_categories',
    'invoice_items', 'invoices', 'loyalty_config', 'position_history', 'positions',
    'promotion_products', 'promotions', 'purchases',
    'reward_penalty_entries', 'reward_penalty_types'
  ] LOOP
    IF to_regclass('public.' || t) IS NULL THEN CONTINUE; END IF;
    EXECUTE format('DROP POLICY IF EXISTS "Company isolation" ON public.%I', t);
    EXECUTE format('DROP POLICY IF EXISTS "Company isolation (select)" ON public.%I', t);
    EXECUTE format('CREATE POLICY "Company isolation (select)" ON public.%I FOR SELECT USING (company_id = (SELECT public.get_company_id()))', t);
    EXECUTE format('REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.%I FROM anon, authenticated', t);
  END LOOP;
END $$;

-- ── Columns ─────────────────────────────────────────────────────────────
ALTER TABLE public.stock_count_items ADD COLUMN IF NOT EXISTS snapshot_qty numeric;
COMMENT ON COLUMN public.stock_count_items.snapshot_qty IS
  'Variant stock at the moment the line was counted; completion applies counted - snapshot to the live stock.';
ALTER TABLE public.stock_out_entries ADD COLUMN IF NOT EXISTS purchase_price numeric(14,2);
COMMENT ON COLUMN public.stock_out_entries.purchase_price IS 'Unit cost at the time of the write-off / sale.';
UPDATE public.stock_out_entries e
SET purchase_price = COALESCE(ps.purchase_price, 0)
FROM public.product_sizes ps
WHERE e.purchase_price IS NULL AND ps.id = e.product_size_id;

-- ── Helper: one cost pool = variant x branch ────────────────────────────
CREATE OR REPLACE FUNCTION public.retail_cost_lock(p_company uuid, p_product uuid, p_size text, p_color text, p_branch uuid)
RETURNS void LANGUAGE sql VOLATILE SET search_path TO 'public', 'pg_temp' AS $$
  SELECT pg_advisory_xact_lock(hashtextextended(
    'retail_cost:' || p_company::text || ':' || p_product::text || ':' || COALESCE(p_size, '') || ':' || COALESCE(p_color, '') || ':' || COALESCE(p_branch::text, ''), 0));
$$;
REVOKE ALL ON FUNCTION public.retail_cost_lock(uuid, uuid, text, text, uuid) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.has_permission(p_key text)
 RETURNS boolean
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_role text;
  v_permissions jsonb;
  v_prod_keys text[] := ARRAY[
    'prod_catalog', 'prod_production', 'prod_processing',
    'prod_receipts', 'prod_stock', 'prod_supply', 'prod_suppliers',
    'prod_milk', 'prod_lab',
    'prod_sales', 'prod_customer_payments',
    'prod_cash'
  ];
  v_shared_keys text[] := ARRAY[
    'dashboard', 'xarajatlar', 'hr', 'jamoa', 'sozlamalar'
  ];
  v_valid_keys text[] := ARRAY[
    'dashboard', 'pos', 'customers', 'inventory', 'kirim', 'chiqim', 'brak',
    'mahsulotlar', 'mahsulot_guruhi', 'reports', 'xarajatlar', 'marketing',
    'requests', 'hr', 'sozlamalar', 'jamoa', 'arxiv', 'nasiya',
    'reports_moliya', 'reports_foyda', 'reports_sotuvlar', 'reports_mijozlar',
    'reports_yetkazuvchilar', 'reports_kirim', 'reports_spisaniya',
    'reports_xarajatlar', 'reports_inventar',
    'peremeshenie', 'reports_peremeshenie',
    'yetkazuvchilar',
    'prod_catalog', 'prod_production', 'prod_processing',
    'prod_receipts', 'prod_stock', 'prod_supply', 'prod_suppliers',
    'prod_milk', 'prod_lab',
    'prod_sales', 'prod_customer_payments',
    'prod_cash'
  ];
BEGIN
  IF NOT (p_key = ANY(v_valid_keys)) THEN
    RETURN false;
  END IF;

  SELECT u.role, u.permissions
  INTO v_role, v_permissions
  FROM public.users u
  WHERE u.id = auth.uid();

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  -- Module gate (before the owner shortcut).
  --   prod keys        -> production module
  --   shared keys      -> always available
  --   all other keys   -> retail module
  IF p_key = ANY(v_prod_keys) THEN
    IF NOT public.production_enabled() THEN
      RETURN false;
    END IF;
  ELSIF NOT (p_key = ANY(v_shared_keys)) THEN
    IF NOT public.retail_enabled() THEN
      RETURN false;
    END IF;
  END IF;

  IF v_role = 'owner' THEN
    RETURN true;
  END IF;

  -- prod_* keys: fail closed when not explicitly granted.
  IF p_key = ANY(v_prod_keys) THEN
    IF v_permissions IS NULL OR NOT (v_permissions ? p_key) THEN
      RETURN false;
    END IF;
    RETURN COALESCE((v_permissions->>p_key)::boolean, false);
  END IF;

  -- Sub-keys added later inherit their parent when not set explicitly
  -- (fail-closed: a staff member without 'inventory' gets no transfers).
  IF v_permissions IS NOT NULL AND NOT (v_permissions ? p_key) THEN
    IF p_key = 'peremeshenie' THEN RETURN public.has_permission('inventory'); END IF;
    IF p_key = 'yetkazuvchilar' THEN RETURN public.has_permission('kirim'); END IF;
    IF p_key LIKE 'reports\_%' THEN RETURN public.has_permission('reports'); END IF;
  END IF;

  -- Retail / shared keys: legacy semantics (missing key = allowed).
  IF v_permissions IS NULL OR NOT (v_permissions ? p_key) THEN
    RETURN true;
  END IF;

  RETURN COALESCE((v_permissions->>p_key)::boolean, false);
END;
$function$
;

CREATE OR REPLACE FUNCTION public.stock_in(p_entries jsonb)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_entry jsonb;
  v_entry_type text;
  v_quantity numeric;
  v_purchase_price numeric;
  v_old_qty numeric;
  v_old_pp numeric;
  v_new_pp numeric;
  v_selling_price numeric;
  v_color text;
  v_product_id uuid;
  v_warehouse_id uuid;
  v_warehouse_branch uuid;
  v_product_size_id uuid;
  v_current_barcode text;
  v_sibling_barcode text;
  v_generated_barcode text;
  v_supplier_id uuid;
  v_supplier_name text;
BEGIN
  IF NOT public.has_permission('kirim') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;

  IF p_entries IS NULL OR jsonb_array_length(p_entries) = 0 THEN
    RAISE EXCEPTION 'No entries to record';
  END IF;

  FOR v_entry IN SELECT * FROM jsonb_array_elements(p_entries)
  LOOP
    v_entry_type := COALESCE(NULLIF(v_entry->>'entry_type', ''), 'purchase');
    IF v_entry_type NOT IN ('purchase', 'opening') THEN
      RAISE EXCEPTION 'Invalid entry_type';
    END IF;

    v_quantity := (v_entry->>'quantity')::numeric;
    v_purchase_price := COALESCE((v_entry->>'purchase_price')::numeric, 0);
    v_selling_price := COALESCE((v_entry->>'selling_price')::numeric, 0);
    v_color := COALESCE(v_entry->>'color', '');
    v_product_id := (v_entry->>'product_id')::uuid;
    v_warehouse_id := NULLIF(v_entry->>'warehouse_id', '')::uuid;

    IF v_entry_type = 'opening' THEN
      -- Opening stock is not a purchase: never attributed to a supplier.
      v_supplier_id := NULL;
      v_supplier_name := '';
    ELSE
      v_supplier_id := NULLIF(v_entry->>'supplier_id', '')::uuid;
      v_supplier_name := v_entry->>'supplier';
    END IF;

    IF v_quantity IS NULL OR v_quantity <= 0 THEN
      RAISE EXCEPTION 'Invalid stock-in quantity: %', v_entry;
    END IF;

    v_warehouse_branch := NULL;
    IF v_warehouse_id IS NOT NULL THEN
      SELECT w.branch_id INTO v_warehouse_branch
      FROM public.warehouses w
      WHERE w.id = v_warehouse_id AND w.company_id = v_company_id
      FOR KEY SHARE;
    END IF;
    IF v_warehouse_branch IS NULL THEN
      RAISE EXCEPTION 'Invalid warehouse';
    END IF;

    PERFORM public.assert_branch_access(v_warehouse_branch);

    IF v_product_id IS NULL OR NOT EXISTS (
      SELECT 1 FROM public.products WHERE id = v_product_id AND company_id = v_company_id
    ) THEN
      RAISE EXCEPTION 'Invalid product';
    END IF;

    IF v_supplier_id IS NOT NULL THEN
      SELECT name INTO v_supplier_name
      FROM public.suppliers WHERE id = v_supplier_id AND company_id = v_company_id;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'Invalid supplier';
      END IF;
    END IF;

    PERFORM public.retail_cost_lock(v_company_id, v_product_id, v_entry->>'size', v_color, v_warehouse_branch);

    -- Weighted average cost (as MyStore): the variant's stock in this branch
    -- (one shared price per branch) is revalued with the new quantity.
    SELECT COALESCE(sum(GREATEST(ps.stock, 0)), 0), max(ps.purchase_price)
      INTO v_old_qty, v_old_pp
    FROM public.product_sizes ps
    WHERE ps.company_id = v_company_id AND ps.product_id = v_product_id
      AND ps.size = v_entry->>'size' AND ps.color = v_color
      AND ps.branch_id = v_warehouse_branch;
    v_new_pp := CASE
      WHEN v_old_qty > 0 AND v_old_pp IS NOT NULL
        THEN round((v_old_qty * v_old_pp + v_quantity * v_purchase_price) / (v_old_qty + v_quantity), 2)
      ELSE v_purchase_price END;

    INSERT INTO public.product_sizes (
      company_id, product_id, size, color, stock, warehouse_id,
      purchase_price, selling_price, updated_at
    ) VALUES (
      v_company_id, v_product_id, v_entry->>'size', v_color, v_quantity, v_warehouse_id,
      v_new_pp, v_selling_price, now()
    )
    ON CONFLICT (company_id, product_id, size, color, warehouse_id) DO UPDATE
      SET stock = public.product_sizes.stock + excluded.stock,
          purchase_price = excluded.purchase_price,
          selling_price = excluded.selling_price,
          updated_at = now()
    RETURNING id, barcode INTO v_product_size_id, v_current_barcode;

    -- One price per variant across the warehouses OF THIS BRANCH.
    UPDATE public.product_sizes
    SET purchase_price = v_new_pp, selling_price = v_selling_price, updated_at = now()
    WHERE company_id = v_company_id AND product_id = v_product_id
      AND size = v_entry->>'size' AND color = v_color AND id <> v_product_size_id
      AND branch_id = v_warehouse_branch;

    IF v_current_barcode IS NULL OR v_current_barcode = '' THEN
      SELECT barcode INTO v_sibling_barcode
      FROM public.product_sizes
      WHERE company_id = v_company_id AND product_id = v_product_id
        AND size = v_entry->>'size' AND color = v_color AND id <> v_product_size_id
        AND barcode IS NOT NULL AND barcode <> ''
      LIMIT 1;

      v_generated_barcode := COALESCE(
        v_sibling_barcode,
        lpad(extract(epoch FROM now())::bigint::text, 13, '0') || lpad(v_product_size_id::text, 4, '0')
      );
      UPDATE public.product_sizes
      SET barcode = v_generated_barcode
      WHERE id = v_product_size_id AND (barcode IS NULL OR barcode = '');
    END IF;

    INSERT INTO public.stock_in_entries (
      company_id, branch_id, product_id, product_name, category, size, color,
      quantity, unit_price, purchase_price, selling_price, total_amount,
      supplier, supplier_id, date, note, product_size_id, entry_type
    ) VALUES (
      v_company_id,
      v_warehouse_branch,
      v_product_id,
      v_entry->>'product_name',
      v_entry->>'category',
      v_entry->>'size',
      v_color,
      v_quantity,
      v_purchase_price,
      v_purchase_price,
      v_selling_price,
      v_purchase_price * v_quantity,
      v_supplier_name,
      v_supplier_id,
      COALESCE((v_entry->>'date')::date, (now() AT TIME ZONE 'Asia/Tashkent')::date),
      v_entry->>'note',
      v_product_size_id,
      v_entry_type
    );
  END LOOP;
END;
$function$
;

CREATE OR REPLACE FUNCTION public.create_stock_transfer(p_from_warehouse_id uuid, p_to_warehouse_id uuid, p_items jsonb, p_note text DEFAULT NULL::text, p_date date DEFAULT NULL::date)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_from_branch uuid;
  v_transfer_id uuid;
  v_number integer;
  v_item jsonb;
  v_quantity numeric;
  v_src public.product_sizes%ROWTYPE;
  v_dest_id uuid;
  v_product_name text;
  v_category text;
  v_user_name text;
  v_to_branch uuid;
  v_inter boolean;
  v_old_qty numeric;
  v_old_pp numeric;
  v_old_sp numeric;
  v_new_pp numeric;
  v_new_sp numeric;
BEGIN
  IF NOT public.has_permission('peremeshenie') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;

  IF p_from_warehouse_id IS NULL OR p_to_warehouse_id IS NULL OR p_from_warehouse_id = p_to_warehouse_id THEN
    RAISE EXCEPTION 'Invalid warehouses';
  END IF;

  PERFORM 1 FROM public.warehouses
  WHERE company_id = v_company_id AND id IN (p_from_warehouse_id, p_to_warehouse_id)
  ORDER BY id
  FOR KEY SHARE;

  IF (SELECT count(*) FROM public.warehouses
      WHERE company_id = v_company_id AND id IN (p_from_warehouse_id, p_to_warehouse_id)) <> 2 THEN
    RAISE EXCEPTION 'Invalid warehouses';
  END IF;

  SELECT branch_id INTO v_from_branch
  FROM public.warehouses
  WHERE id = p_from_warehouse_id AND company_id = v_company_id;

  PERFORM public.assert_branch_access(v_from_branch);

  SELECT branch_id INTO v_to_branch
  FROM public.warehouses
  WHERE id = p_to_warehouse_id AND company_id = v_company_id;

  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'No items to transfer';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('stock_transfer:' || v_company_id::text));
  SELECT COALESCE(max(number), 0) + 1 INTO v_number
  FROM public.stock_transfers WHERE company_id = v_company_id;

  SELECT full_name INTO v_user_name FROM public.users WHERE id = auth.uid();

  INSERT INTO public.stock_transfers (
    company_id, number, from_warehouse_id, to_warehouse_id, date, note, created_by, created_by_name
  ) VALUES (
    v_company_id, v_number, p_from_warehouse_id, p_to_warehouse_id,
    COALESCE(p_date, (now() AT TIME ZONE 'Asia/Tashkent')::date), NULLIF(trim(p_note), ''), auth.uid(), v_user_name
  )
  RETURNING id INTO v_transfer_id;

  FOR v_item IN SELECT * FROM jsonb_array_elements(p_items)
  LOOP
    v_quantity := (v_item->>'quantity')::numeric;
    IF v_quantity IS NULL OR v_quantity <= 0 THEN
      RAISE EXCEPTION 'Invalid quantity: %', v_item;
    END IF;

    SELECT * INTO v_src
    FROM public.product_sizes
    WHERE id = (v_item->>'product_size_id')::uuid
      AND company_id = v_company_id
      AND warehouse_id = p_from_warehouse_id
    FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Invalid product_size_id: %', v_item->>'product_size_id';
    END IF;
    IF v_src.stock < v_quantity THEN
      RAISE EXCEPTION 'Insufficient stock for product_size %', v_src.id;
    END IF;

    UPDATE public.product_sizes
    SET stock = stock - v_quantity, updated_at = now()
    WHERE id = v_src.id;

    -- Another branch = another cost pool: the arriving goods are averaged
    -- into it (same rule as a receipt). Within one branch the price is shared.
    v_inter := v_to_branch IS DISTINCT FROM v_src.branch_id;
    v_new_pp := v_src.purchase_price;
    v_new_sp := v_src.selling_price;
    IF v_inter THEN
      PERFORM public.retail_cost_lock(v_company_id, v_src.product_id, v_src.size, v_src.color, v_to_branch);
      SELECT COALESCE(sum(GREATEST(ps.stock, 0)), 0), max(ps.purchase_price), max(ps.selling_price)
        INTO v_old_qty, v_old_pp, v_old_sp
      FROM public.product_sizes ps
      WHERE ps.company_id = v_company_id AND ps.product_id = v_src.product_id
        AND ps.size = v_src.size AND ps.color = v_src.color
        AND ps.branch_id = v_to_branch;
      v_new_pp := CASE
        WHEN v_old_qty > 0 AND v_old_pp IS NOT NULL
          THEN round((v_old_qty * v_old_pp + v_quantity * COALESCE(v_src.purchase_price, v_old_pp)) / (v_old_qty + v_quantity), 2)
        ELSE COALESCE(v_src.purchase_price, v_old_pp) END;
      v_new_sp := COALESCE(v_old_sp, v_src.selling_price);
    END IF;

    INSERT INTO public.product_sizes (
      company_id, product_id, size, color, stock, warehouse_id,
      purchase_price, selling_price, sku, barcode, updated_at
    ) VALUES (
      v_company_id, v_src.product_id, v_src.size, v_src.color, v_quantity, p_to_warehouse_id,
      v_new_pp, v_new_sp, v_src.sku, NULLIF(v_src.barcode, ''), now()
    )
    ON CONFLICT (company_id, product_id, size, color, warehouse_id) DO UPDATE
      SET stock = public.product_sizes.stock + excluded.stock,
          purchase_price = CASE WHEN v_inter THEN excluded.purchase_price ELSE public.product_sizes.purchase_price END,
          updated_at = now()
    RETURNING id INTO v_dest_id;

    IF v_inter THEN
      UPDATE public.product_sizes
      SET purchase_price = v_new_pp, updated_at = now()
      WHERE company_id = v_company_id AND product_id = v_src.product_id
        AND size = v_src.size AND color = v_src.color
        AND branch_id = v_to_branch AND id <> v_dest_id
        AND purchase_price IS DISTINCT FROM v_new_pp;
    END IF;

    -- Price-list prices follow the variant into the new warehouse row.
    INSERT INTO public.price_list_items (price_list_id, product_size_id, company_id, price)
    SELECT price_list_id, v_dest_id, company_id, price
    FROM public.price_list_items
    WHERE product_size_id = v_src.id
    ON CONFLICT (price_list_id, product_size_id) DO NOTHING;

    SELECT name, category INTO v_product_name, v_category
    FROM public.products WHERE id = v_src.product_id;

    INSERT INTO public.stock_transfer_items (
      company_id, transfer_id, product_id, product_name, category, size, color,
      quantity, purchase_price, from_product_size_id, to_product_size_id
    ) VALUES (
      v_company_id, v_transfer_id, v_src.product_id, COALESCE(v_product_name, '—'), v_category,
      v_src.size, v_src.color, v_quantity, COALESCE(v_src.purchase_price, 0), v_src.id, v_dest_id
    );
  END LOOP;

  RETURN v_transfer_id;
END;
$function$
;

CREATE OR REPLACE FUNCTION public.delete_stock_in_entry(p_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_branch_id uuid;
  v_entry_type text;
  v_quantity numeric;
  v_product_size_id uuid;
  v_size_branch uuid;
  v_stock numeric;
  v_e public.stock_in_entries%ROWTYPE;
  v_pool_qty numeric;
  v_pool_pp numeric;
  v_new_pp numeric;
BEGIN
  IF NOT public.has_permission('kirim') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;

  SELECT branch_id, entry_type, quantity, product_size_id
    INTO v_branch_id, v_entry_type, v_quantity, v_product_size_id
  FROM public.stock_in_entries
  WHERE id = p_id AND company_id = v_company_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  PERFORM public.assert_branch_access(v_branch_id);

  IF v_entry_type = 'return' THEN
    RAISE EXCEPTION 'kirim_return_locked';
  END IF;

  IF v_product_size_id IS NULL THEN
    RAISE EXCEPTION 'kirim_legacy_locked';
  END IF;

  SELECT branch_id, stock INTO v_size_branch, v_stock
  FROM public.product_sizes
  WHERE id = v_product_size_id AND company_id = v_company_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'kirim_legacy_locked';
  END IF;

  PERFORM public.assert_branch_access(v_size_branch);

  IF v_stock < v_quantity THEN
    RAISE EXCEPTION 'kirim_stock_used';
  END IF;

  -- Reverse the weighted average of this branch's cost pool:
  -- (pool value - this receipt's value) / (pool qty - receipt qty).
  SELECT * INTO v_e FROM public.stock_in_entries WHERE id = p_id AND company_id = v_company_id;
  PERFORM public.retail_cost_lock(v_company_id, v_e.product_id, v_e.size, v_e.color, v_size_branch);
  SELECT COALESCE(sum(GREATEST(ps.stock, 0)), 0), max(ps.purchase_price)
    INTO v_pool_qty, v_pool_pp
  FROM public.product_sizes ps
  WHERE ps.company_id = v_company_id AND ps.product_id = v_e.product_id
    AND ps.size = v_e.size AND ps.color = v_e.color AND ps.branch_id = v_size_branch;
  v_new_pp := v_pool_pp;
  IF v_pool_pp IS NOT NULL AND v_pool_qty - v_quantity > 0 THEN
    v_new_pp := GREATEST(0, round(
      (v_pool_qty * v_pool_pp - v_quantity * COALESCE(v_e.unit_price, v_e.purchase_price, 0)) / (v_pool_qty - v_quantity), 2));
  END IF;

  UPDATE public.product_sizes
  SET stock = stock - v_quantity, updated_at = now()
  WHERE id = v_product_size_id AND company_id = v_company_id;

  IF v_new_pp IS DISTINCT FROM v_pool_pp THEN
    UPDATE public.product_sizes
    SET purchase_price = v_new_pp, updated_at = now()
    WHERE company_id = v_company_id AND product_id = v_e.product_id
      AND size = v_e.size AND color = v_e.color AND branch_id = v_size_branch;
  END IF;

  DELETE FROM public.stock_in_entries
  WHERE id = p_id AND company_id = v_company_id;
END;
$function$
;

CREATE OR REPLACE FUNCTION public.set_stock_count_item(p_count_id uuid, p_product_size_id uuid, p_counted_qty numeric)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_count record;
BEGIN
  IF NOT public.has_permission('inventory') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;

  SELECT id, warehouse_id, status, branch_id INTO v_count
  FROM public.stock_counts
  WHERE id = p_count_id AND company_id = v_company_id
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Count not found';
  END IF;

  PERFORM public.assert_branch_access(v_count.branch_id);

  IF v_count.status <> 'draft' THEN
    RAISE EXCEPTION 'Count is not open';
  END IF;

  -- NULL = return the variant to "not counted". Only company ownership is
  -- checked here (not the warehouse), so a line whose variant was moved to
  -- another warehouse after being counted can still be removed.
  IF p_counted_qty IS NULL THEN
    DELETE FROM public.stock_count_items
    WHERE count_id = v_count.id
      AND product_size_id = p_product_size_id
      AND company_id = v_company_id;
    RETURN;
  END IF;

  IF p_counted_qty < 0 THEN
    RAISE EXCEPTION 'Invalid quantity';
  END IF;

  IF p_product_size_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.product_sizes
    WHERE id = p_product_size_id
      AND company_id = v_company_id
      AND warehouse_id = v_count.warehouse_id
  ) THEN
    RAISE EXCEPTION 'Item not in this warehouse';
  END IF;

  -- snapshot = the stock this count refers to (sales after it are kept).
  INSERT INTO public.stock_count_items (company_id, count_id, product_size_id, counted_qty, snapshot_qty)
  VALUES (v_company_id, v_count.id, p_product_size_id, p_counted_qty,
          (SELECT stock FROM public.product_sizes WHERE id = p_product_size_id))
  ON CONFLICT (count_id, product_size_id) DO UPDATE
    SET counted_qty = EXCLUDED.counted_qty,
        snapshot_qty = EXCLUDED.snapshot_qty;
END;
$function$
;

CREATE OR REPLACE FUNCTION public.increment_stock_count_item(p_count_id uuid, p_product_size_id uuid, p_delta numeric DEFAULT 1)
 RETURNS numeric
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_count record;
  v_qty numeric;
BEGIN
  IF NOT public.has_permission('inventory') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;

  SELECT id, warehouse_id, status, branch_id INTO v_count
  FROM public.stock_counts
  WHERE id = p_count_id AND company_id = v_company_id
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Count not found';
  END IF;

  PERFORM public.assert_branch_access(v_count.branch_id);

  IF v_count.status <> 'draft' THEN
    RAISE EXCEPTION 'Count is not open';
  END IF;

  IF p_delta IS NULL THEN
    RAISE EXCEPTION 'Invalid quantity';
  END IF;

  IF p_product_size_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.product_sizes
    WHERE id = p_product_size_id
      AND company_id = v_company_id
      AND warehouse_id = v_count.warehouse_id
  ) THEN
    RAISE EXCEPTION 'Item not in this warehouse';
  END IF;

  -- snapshot taken at the first scan of the variant.
  INSERT INTO public.stock_count_items (company_id, count_id, product_size_id, counted_qty, snapshot_qty)
  VALUES (v_company_id, v_count.id, p_product_size_id, GREATEST(0, p_delta),
          (SELECT stock FROM public.product_sizes WHERE id = p_product_size_id))
  ON CONFLICT (count_id, product_size_id) DO UPDATE
    SET counted_qty = GREATEST(0, public.stock_count_items.counted_qty + p_delta),
        snapshot_qty = COALESCE(public.stock_count_items.snapshot_qty, EXCLUDED.snapshot_qty)
  RETURNING counted_qty INTO v_qty;

  RETURN v_qty;
END;
$function$
;

CREATE OR REPLACE FUNCTION public.complete_stock_count(p_count_id uuid, p_zero_uncounted boolean DEFAULT false)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_count record;
  v_zero boolean := COALESCE(p_zero_uncounted, false);
BEGIN
  IF NOT public.has_permission('inventory') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;

  -- a)
  SELECT id, warehouse_id, status, branch_id INTO v_count
  FROM public.stock_counts
  WHERE id = p_count_id AND company_id = v_company_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Count not found';
  END IF;

  PERFORM public.assert_branch_access(v_count.branch_id);

  IF v_count.status <> 'draft' THEN
    RAISE EXCEPTION 'Count is not open';
  END IF;

  -- b)
  PERFORM 1
  FROM public.product_sizes ps
  WHERE ps.company_id = v_company_id
    AND (
      ps.id IN (
        SELECT i.product_size_id FROM public.stock_count_items i
        WHERE i.count_id = v_count.id AND i.company_id = v_company_id
      )
      OR (v_zero AND ps.warehouse_id = v_count.warehouse_id)
    )
  ORDER BY ps.id
  FOR UPDATE;

  -- c)
  IF EXISTS (
    SELECT 1
    FROM public.stock_count_items i
    JOIN public.product_sizes ps ON ps.id = i.product_size_id
    WHERE i.count_id = v_count.id
      AND i.company_id = v_company_id
      AND (ps.company_id <> v_company_id OR ps.warehouse_id <> v_count.warehouse_id)
  ) THEN
    RAISE EXCEPTION 'Item not in this warehouse';
  END IF;

  -- d)
  IF v_zero THEN
    INSERT INTO public.stock_count_items (company_id, count_id, product_size_id, counted_qty)
    SELECT v_company_id, v_count.id, ps.id, 0
    FROM public.product_sizes ps
    WHERE ps.company_id = v_company_id
      AND ps.warehouse_id = v_count.warehouse_id
      AND ps.stock <> 0
      AND NOT EXISTS (
        SELECT 1 FROM public.stock_count_items i
        WHERE i.count_id = v_count.id AND i.product_size_id = ps.id
      );
  END IF;

  -- e)
  -- expected = stock when the line was counted (legacy lines: now).
  UPDATE public.stock_count_items i
  SET expected_qty = COALESCE(i.snapshot_qty, ps.stock),
      purchase_price = ps.purchase_price
  FROM public.product_sizes ps
  WHERE i.count_id = v_count.id
    AND i.company_id = v_company_id
    AND ps.id = i.product_size_id
    AND ps.company_id = v_company_id;

  -- f)
  -- Apply the counted difference to the live stock, so goods sold or
  -- received after the line was counted are not erased.
  UPDATE public.product_sizes ps
  SET stock = GREATEST(0, ps.stock + i.counted_qty - i.expected_qty),
      updated_at = now()
  FROM public.stock_count_items i
  WHERE i.count_id = v_count.id
    AND i.company_id = v_company_id
    AND ps.id = i.product_size_id
    AND ps.company_id = v_company_id
    AND ps.warehouse_id = v_count.warehouse_id
    AND i.counted_qty <> i.expected_qty;

  -- g)
  UPDATE public.stock_counts
  SET status = 'completed',
      completed_by = auth.uid(),
      completed_at = now(),
      zero_uncounted = v_zero
  WHERE id = v_count.id AND company_id = v_company_id;
END;
$function$
;

CREATE OR REPLACE FUNCTION public.create_supplier_return(p_supplier_id uuid, p_warehouse_id uuid, p_items jsonb, p_note text DEFAULT NULL::text, p_date date DEFAULT NULL::date)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_warehouse_branch uuid;
  v_return_id uuid;
  v_number integer;
  v_item jsonb;
  v_quantity numeric;
  v_price numeric;
  v_src public.product_sizes%ROWTYPE;
  v_product_name text;
  v_category text;
  v_cap numeric;
BEGIN
  IF NOT public.has_permission('yetkazuvchilar') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.suppliers WHERE id = p_supplier_id AND company_id = v_company_id) THEN
    RAISE EXCEPTION 'Supplier not found';
  END IF;

  SELECT w.branch_id INTO v_warehouse_branch
  FROM public.warehouses w
  WHERE w.id = p_warehouse_id AND w.company_id = v_company_id
  FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Invalid warehouse';
  END IF;

  PERFORM public.assert_branch_access(v_warehouse_branch);

  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'No items to return';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('supplier_return:' || v_company_id::text));
  SELECT COALESCE(max(number), 0) + 1 INTO v_number
  FROM public.supplier_returns WHERE company_id = v_company_id;

  INSERT INTO public.supplier_returns (
    company_id, number, supplier_id, warehouse_id, date, note, created_by, created_by_name
  ) VALUES (
    v_company_id, v_number, p_supplier_id, p_warehouse_id, COALESCE(p_date, (now() AT TIME ZONE 'Asia/Tashkent')::date),
    NULLIF(trim(p_note), ''), auth.uid(), (SELECT full_name FROM public.users WHERE id = auth.uid())
  )
  RETURNING id INTO v_return_id;

  FOR v_item IN SELECT * FROM jsonb_array_elements(p_items)
  LOOP
    v_quantity := (v_item->>'quantity')::numeric;
    v_price := COALESCE((v_item->>'price')::numeric, 0);
    IF v_quantity IS NULL OR v_quantity <= 0 THEN
      RAISE EXCEPTION 'Invalid quantity: %', v_item;
    END IF;
    IF v_price < 0 THEN
      RAISE EXCEPTION 'Invalid price: %', v_item;
    END IF;

    SELECT * INTO v_src
    FROM public.product_sizes
    WHERE id = (v_item->>'product_size_id')::uuid
      AND company_id = v_company_id
      AND warehouse_id = p_warehouse_id
    FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Invalid product_size_id: %', v_item->>'product_size_id';
    END IF;
    IF v_src.stock < v_quantity THEN
      RAISE EXCEPTION 'Insufficient stock for product_size %', v_src.id;
    END IF;

    -- A return reduces the supplier debt: never above what the goods cost
    -- (current average or the highest price paid to this supplier).
    SELECT GREATEST(COALESCE(v_src.purchase_price, 0), COALESCE(max(e.unit_price), 0)) INTO v_cap
    FROM public.stock_in_entries e
    WHERE e.company_id = v_company_id AND e.supplier_id = p_supplier_id
      AND e.product_id = v_src.product_id AND e.size = v_src.size AND e.color = v_src.color
      AND e.entry_type = 'purchase';
    IF v_price > v_cap + 0.01 THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'return_price_above_cost';
    END IF;

    UPDATE public.product_sizes SET stock = stock - v_quantity, updated_at = now() WHERE id = v_src.id;

    SELECT name, category INTO v_product_name, v_category FROM public.products WHERE id = v_src.product_id;

    INSERT INTO public.supplier_return_items (
      company_id, return_id, product_size_id, product_id, product_name, category, size, color, quantity, price
    ) VALUES (
      v_company_id, v_return_id, v_src.id, v_src.product_id, COALESCE(v_product_name, '—'), v_category,
      v_src.size, v_src.color, v_quantity, v_price
    );
  END LOOP;

  RETURN v_return_id;
END;
$function$
;

CREATE OR REPLACE FUNCTION public.create_manual_return(p_data jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  c_uuid_re constant text := '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
  c_money_re constant text := '^[0-9]{1,12}(\.[0-9]{1,6})?$';
  c_max_money constant numeric := 99999999999;     -- per price
  c_max_total constant numeric := 999999999999;    -- numeric(14,2) headroom
  c_default_reason constant text := 'Qo''lda qaytarish';
  v_company_id uuid;
  v_uid uuid := auth.uid();
  v_role text;
  v_status text;
  v_business_type text;
  v_is_admin boolean;
  v_txt text;
  v_today date;
  v_ret_at timestamptz;
  v_ret_day date;
  v_back_days integer;
  v_branch_id uuid;
  v_customer_id uuid;
  v_customer_branch uuid;
  v_reason text;
  v_note text;
  v_refund_method text;
  v_item jsonb;
  v_n integer;
  v_ids uuid[] := '{}';
  v_qtys numeric[] := '{}';
  v_prices numeric[] := '{}';
  v_r record;
  v_distinct integer := 0;
  v_updated integer;
  v_total numeric := 0;
  v_balance numeric;
  v_return_id uuid;
  v_created_at timestamptz;
BEGIN
  -- ── Caller, company, permission ──────────────────────────────────────
  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;

  SELECT u.role, u.status, COALESCE(c.business_type, 'retail')
    INTO v_role, v_status, v_business_type
  FROM public.users u
  JOIN public.companies c ON c.id = u.company_id
  WHERE u.id = v_uid AND u.company_id = v_company_id;

  IF NOT FOUND OR v_status IS DISTINCT FROM 'active' OR NOT public.retail_enabled() THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  v_is_admin := v_role IN ('owner', 'admin');
  IF NOT v_is_admin AND NOT public.has_permission('pos') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  IF p_data IS NULL OR jsonb_typeof(p_data) <> 'object' THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'p_data';
  END IF;

  -- ── Header fields ────────────────────────────────────────────────────
  v_txt := NULLIF(btrim(p_data->>'branch_id'), '');
  IF v_txt IS NOT NULL AND v_txt !~ c_uuid_re THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'branch_id';
  END IF;
  v_branch_id := v_txt::uuid;

  v_txt := NULLIF(btrim(p_data->>'customer_id'), '');
  IF v_txt IS NOT NULL AND v_txt !~ c_uuid_re THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'customer_id';
  END IF;
  v_customer_id := v_txt::uuid;

  v_reason := NULLIF(btrim(p_data->>'reason'), '');
  IF length(v_reason) > 500 THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'reason';
  END IF;

  v_note := NULLIF(btrim(p_data->>'note'), '');
  IF length(v_note) > 1000 THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'note';
  END IF;

  IF p_data ? 'refund_method' AND jsonb_typeof(p_data->'refund_method') <> 'null' THEN
    v_refund_method := p_data->>'refund_method';
    IF jsonb_typeof(p_data->'refund_method') <> 'string'
       OR v_refund_method NOT IN ('cash', 'card', 'transfer', 'credit') THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'refund_method';
    END IF;
  END IF;
  IF v_customer_id IS NOT NULL THEN
    -- Owner decision: a customer's return is credited to the balance.
    IF v_refund_method IS NOT NULL AND v_refund_method <> 'credit' THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'refund_method';
    END IF;
    v_refund_method := 'credit';
    IF NOT v_is_admin AND NOT public.has_permission('nasiya') THEN
      RAISE EXCEPTION 'credit_forbidden';
    END IF;
  ELSE
    IF v_refund_method = 'credit' THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'refund_method';
    END IF;
    v_refund_method := COALESCE(v_refund_method, 'cash');
  END IF;

  -- ── Return date (business day = Asia/Tashkent, as create_manual_sale) ─
  v_today := (now() AT TIME ZONE 'Asia/Tashkent')::date;
  v_txt := NULLIF(btrim(p_data->>'date'), '');
  IF v_txt IS NULL THEN
    v_ret_at := now();
  ELSE
    BEGIN
      IF v_txt ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN
        v_ret_day := v_txt::date;
        v_ret_at := CASE WHEN v_ret_day = v_today THEN now()
                         ELSE (v_ret_day + time '12:00') AT TIME ZONE 'Asia/Tashkent' END;
      ELSE
        v_ret_at := v_txt::timestamptz;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'date';
    END;
    IF v_ret_at IS NULL OR NOT isfinite(v_ret_at) THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'date';
    END IF;
  END IF;
  v_ret_day := (v_ret_at AT TIME ZONE 'Asia/Tashkent')::date;

  v_back_days := CASE WHEN v_is_admin THEN 31 ELSE 1 END;
  IF v_ret_day < v_today - v_back_days THEN
    RAISE EXCEPTION 'return_date_out_of_range' USING DETAIL = 'too_old';
  END IF;
  IF v_ret_day > v_today + 1 THEN
    RAISE EXCEPTION 'return_date_out_of_range' USING DETAIL = 'future';
  END IF;

  -- ── Branch ('branch_forbidden' / 'no_default_branch' from the helper) ─
  v_branch_id := public.resolve_branch_id(v_branch_id);

  -- ── Customer (locked first, as sell_cart / create_manual_sale) ───────
  IF v_customer_id IS NOT NULL THEN
    SELECT c.branch_id INTO v_customer_branch
    FROM public.customers c
    WHERE c.id = v_customer_id AND c.company_id = v_company_id
    FOR NO KEY UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'customer_not_found';
    END IF;
    IF v_customer_branch IS DISTINCT FROM v_branch_id THEN
      RAISE EXCEPTION 'customer_wrong_branch';
    END IF;
  END IF;

  -- ── Lines: parse ─────────────────────────────────────────────────────
  IF jsonb_typeof(p_data->'lines') IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'lines';
  END IF;
  v_n := jsonb_array_length(p_data->'lines');
  IF v_n = 0 OR v_n > 200 THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'lines';
  END IF;

  FOR v_item IN SELECT value FROM jsonb_array_elements(p_data->'lines')
  LOOP
    IF jsonb_typeof(v_item) IS DISTINCT FROM 'object' THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'lines';
    END IF;

    v_txt := btrim(v_item->>'size_id');
    IF v_txt IS NULL OR v_txt !~ c_uuid_re THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'size_id';
    END IF;
    v_ids := v_ids || v_txt::uuid;

    v_txt := btrim(v_item->>'quantity');
    IF v_txt IS NULL OR v_txt !~ '^[0-9]{1,7}(.[0-9]{1,3})?$' OR v_txt::numeric <= 0 OR v_txt::numeric > 1000000 THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'quantity';
    END IF;
    v_qtys := v_qtys || v_txt::numeric;

    v_txt := btrim(v_item->>'price');
    IF v_txt IS NULL OR v_txt !~ c_money_re OR v_txt::numeric > c_max_money THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'price';
    END IF;
    v_prices := v_prices || round(v_txt::numeric, 2);
  END LOOP;

  -- ── Rows: lock (stable id order), then validate every distinct row ───
  PERFORM 1
  FROM public.product_sizes ps
  WHERE ps.company_id = v_company_id
    AND ps.id = ANY (v_ids)
  ORDER BY ps.id
  FOR UPDATE;

  FOR v_r IN
    SELECT q.id, ps.id AS ps_id, ps.branch_id
    FROM (
      SELECT t.id, min(t.ord) AS ord
      FROM unnest(v_ids) WITH ORDINALITY AS t(id, ord)
      GROUP BY t.id
    ) q
    LEFT JOIN public.product_sizes ps
      ON ps.id = q.id
     AND ps.company_id = v_company_id
     AND EXISTS (SELECT 1 FROM public.products p
                 WHERE p.id = ps.product_id AND p.company_id = v_company_id)
    ORDER BY q.ord
  LOOP
    v_distinct := v_distinct + 1;
    IF v_r.ps_id IS NULL THEN
      RAISE EXCEPTION 'product_size_not_found' USING DETAIL = v_r.id::text;
    END IF;
    IF v_r.branch_id IS DISTINCT FROM v_branch_id THEN
      RAISE EXCEPTION 'wrong_branch' USING DETAIL = v_r.id::text;
    END IF;
  END LOOP;

  -- Cashiers refund at most the shelf price (admins may correct freely).
  IF NOT v_is_admin AND EXISTS (
    SELECT 1 FROM unnest(v_ids, v_prices) AS t(id, price)
    JOIN public.product_sizes ps ON ps.id = t.id AND ps.company_id = v_company_id
    WHERE t.price > COALESCE(ps.selling_price, 0) + 0.01
  ) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'return_price_above_sale';
  END IF;

  SELECT COALESCE(sum(round(t.price * t.qty, 2)), 0) INTO v_total
  FROM unnest(v_prices, v_qtys) AS t(price, qty);
  IF v_total > c_max_total THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'lines';
  END IF;

  -- ── Writes ───────────────────────────────────────────────────────────
  INSERT INTO public.returns (
    company_id, branch_id, transaction_id, created_by, reason, created_at,
    source, customer_id, note, refund_method, entered_at
  ) VALUES (
    v_company_id, v_branch_id, NULL, v_uid, COALESCE(v_reason, c_default_reason), v_ret_at,
    'manual', v_customer_id, v_note, v_refund_method, now()
  )
  RETURNING id, created_at INTO v_return_id, v_created_at;

  INSERT INTO public.return_items (return_id, transaction_item_id, product_size_id, quantity, refund_amount)
  SELECT v_return_id, NULL, t.id, t.qty, round(t.price * t.qty, 2)
  FROM unnest(v_ids, v_qtys, v_prices) WITH ORDINALITY AS t(id, qty, price, ord)
  ORDER BY t.ord;

  INSERT INTO public.stock_in_entries (
    company_id, branch_id, product_id, product_name, category, size, color,
    quantity, unit_price, purchase_price, selling_price, total_amount, date, note,
    entry_type, product_size_id, created_at
  )
  SELECT v_company_id, v_branch_id, ps.product_id, p.name, p.category, ps.size, ps.color,
         t.qty, t.price, COALESCE(ps.purchase_price, 0), t.price, round(t.price * t.qty, 2), v_ret_day,
         COALESCE(v_reason, c_default_reason), 'return', t.id, v_ret_at
  FROM unnest(v_ids, v_qtys, v_prices) WITH ORDINALITY AS t(id, qty, price, ord)
  JOIN public.product_sizes ps ON ps.id = t.id AND ps.company_id = v_company_id
  JOIN public.products p ON p.id = ps.product_id AND p.company_id = v_company_id
  ORDER BY t.ord;

  -- One atomic increment per distinct row (rows are already locked).
  UPDATE public.product_sizes ps
  SET stock = ps.stock + q.need, updated_at = now()
  FROM (
    SELECT t.id, sum(t.qty)::numeric AS need
    FROM unnest(v_ids, v_qtys) AS t(id, qty)
    GROUP BY t.id
  ) q
  WHERE ps.id = q.id
    AND ps.company_id = v_company_id
    AND ps.branch_id = v_branch_id;
  GET DIAGNOSTICS v_updated = ROW_COUNT;
  IF v_updated <> v_distinct THEN
    RAISE EXCEPTION 'product_size_not_found';
  END IF;

  -- ── Customer credit (balance read under the customer row lock) ───────
  IF v_customer_id IS NOT NULL THEN
    SELECT COALESCE(SUM(CASE WHEN n.type = 'given' THEN n.amount WHEN n.type = 'repaid' THEN -n.amount END), 0)
      INTO v_balance
    FROM public.nasiya_transactions n
    WHERE n.company_id = v_company_id AND n.customer_id = v_customer_id
      AND n.status = 'posted';

    IF v_total > 0 THEN
      INSERT INTO public.nasiya_transactions (
        company_id, branch_id, customer_id, type, amount, note,
        payment_method, status, entered_at, created_by, created_at, return_id
      ) VALUES (
        v_company_id, v_branch_id, v_customer_id, 'repaid', v_total,
        'Qaytarish' || COALESCE(': ' || v_reason, ''),
        NULL, 'posted', now(), v_uid, v_ret_at, v_return_id
      );
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'id', v_return_id,
    'number', (SELECT r.number FROM public.returns r
               WHERE r.id = v_return_id AND r.company_id = v_company_id),
    'total', v_total,
    'return_date', to_char(v_ret_day, 'YYYY-MM-DD'),
    'created_at', v_created_at,
    'branch_id', v_branch_id,
    'customer_id', v_customer_id,
    'refund_method', v_refund_method,
    'balance_before', v_balance,
    'balance_after', CASE WHEN v_customer_id IS NOT NULL THEN v_balance - v_total END
  );
END;
$function$
;

CREATE OR REPLACE FUNCTION public.stock_out(p_entries jsonb, p_entry_type text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_entry jsonb;
  v_product_size_id uuid;
  v_quantity numeric;
  v_sell_price numeric;
  v_ps record;
  v_color text;
  v_size_branch uuid;
  v_kind text;
BEGIN
  IF p_entry_type NOT IN ('sale', 'brak', 'manual') THEN
    RAISE EXCEPTION 'Invalid entry_type: %', p_entry_type;
  END IF;

  IF p_entry_type = 'manual' AND NOT public.has_permission('chiqim') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  IF p_entry_type = 'brak' AND NOT public.has_permission('brak') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  IF p_entry_type = 'sale' AND NOT public.has_permission('pos') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;

  IF p_entries IS NULL OR jsonb_array_length(p_entries) = 0 THEN
    RAISE EXCEPTION 'No entries to record';
  END IF;

  FOR v_entry IN SELECT * FROM jsonb_array_elements(p_entries)
  LOOP
    v_product_size_id := NULLIF(v_entry->>'product_size_id', '')::uuid;
    v_quantity := (v_entry->>'quantity')::numeric;
    v_sell_price := COALESCE((v_entry->>'sell_price')::numeric, 0);

    IF v_product_size_id IS NULL OR v_quantity IS NULL OR v_quantity <= 0 THEN
      RAISE EXCEPTION 'Invalid stock-out entry: %', v_entry;
    END IF;

    v_kind := CASE
      WHEN p_entry_type <> 'brak' THEN NULL
      WHEN v_entry->>'writeoff_kind' = 'tester' THEN 'tester'
      ELSE 'brak'
    END;

    IF v_quantity <> round(v_quantity, 3) THEN
      RAISE EXCEPTION 'Invalid stock-out entry: %', v_entry;
    END IF;

    v_color := NULL;
    v_size_branch := NULL;
    SELECT color, branch_id INTO v_color, v_size_branch
    FROM public.product_sizes
    WHERE id = v_product_size_id AND company_id = v_company_id
    FOR UPDATE;

    -- Names and the valuation price come from the variant itself.
    SELECT ps.product_id, p.name, p.category, ps.size,
           COALESCE(ps.selling_price, p.price, 0) AS price,
           COALESCE(ps.purchase_price, 0) AS cost
      INTO v_ps
    FROM public.product_sizes ps
    JOIN public.products p ON p.id = ps.product_id
    WHERE ps.id = v_product_size_id AND ps.company_id = v_company_id;
    IF FOUND THEN
      v_sell_price := v_ps.price;
    END IF;

    IF FOUND THEN
      PERFORM public.assert_branch_access(v_size_branch);
    END IF;

    INSERT INTO public.stock_out_entries (
      company_id, product_id, product_name, category, size, color,
      quantity, sell_price, total_amount, customer_id, customer_name,
      payment_method, date, note, entry_type, product_size_id, writeoff_kind, purchase_price
    ) VALUES (
      v_company_id,
      COALESCE(v_ps.product_id, NULLIF(v_entry->>'product_id', '')::uuid),
      COALESCE(v_ps.name, v_entry->>'product_name'),
      COALESCE(v_ps.category, v_entry->>'category'),
      COALESCE(v_ps.size, v_entry->>'size'),
      COALESCE(v_color, ''),
      v_quantity,
      v_sell_price,
      v_sell_price * v_quantity,
      NULLIF(v_entry->>'customer_id', '')::uuid,
      v_entry->>'customer_name',
      v_entry->>'payment_method',
      COALESCE((v_entry->>'date')::date, (now() AT TIME ZONE 'Asia/Tashkent')::date),
      v_entry->>'note',
      p_entry_type,
      v_product_size_id,
      v_kind,
      v_ps.cost
    );

    UPDATE public.product_sizes
    SET stock = stock - v_quantity, updated_at = now()
    WHERE id = v_product_size_id
      AND company_id = v_company_id
      AND stock >= v_quantity;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Insufficient stock for product_size %', v_product_size_id
        USING ERRCODE = 'P0001';
    END IF;
  END LOOP;
END;
$function$
;
