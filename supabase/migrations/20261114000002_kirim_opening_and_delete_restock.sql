-- Kirim (stock-in): opening-stock entry type + stock-restoring delete.
--
-- 1) stock_in_entries.entry_type gains 'opening' (boshlang'ich qoldiq).
--    stock_in(p_entries) accepts an optional per-entry `entry_type`:
--      absent / null / ''  -> 'purchase' (old behaviour, unchanged)
--      'purchase'          -> purchase
--      'opening'           -> opening stock: supplier_id forced NULL and
--                             supplier forced '' so it never reaches supplier
--                             balances (those read entry_type = 'purchase').
--      anything else       -> 'Invalid entry_type' (incl. 'return': return
--                             rows belong to the returns flow only).
--    Everything else in stock_in is the 20261109000005 body verbatim.
--
-- 2) delete_stock_in_entry(p_id) now reverses the stock it added.
--    Previously it only deleted the ledger row, leaving product_sizes.stock
--    inflated. Now, under row locks (entry, then variant):
--      entry_type = 'return'        -> 'kirim_return_locked'
--      product_size_id IS NULL      -> 'kirim_legacy_locked'
--      variant row missing          -> 'kirim_legacy_locked'
--      variant.stock < quantity     -> 'kirim_stock_used'
--      else stock -= quantity, then the entry is deleted.
--    Unknown id keeps the old silent no-op. Branch access is asserted for
--    the entry's branch AND the variant's current branch (a warehouse may
--    have been moved to another branch since the kirim).
--
--    Ledger audit: stock_in writes only product_sizes.stock (ON CONFLICT
--    upsert) and one stock_in_entries row; no other movement/log table.
--    Triggers on stock_in_entries: only stock_in_entries_fill_branch_id
--    (BEFORE INSERT); nothing fires on DELETE, so there is no double
--    decrement. Triggers on product_sizes (branch fill, barcode variant
--    check, perfume companion check) do not fire on UPDATE OF stock.
--    CHECK stock_non_negative (stock >= 0) remains the final backstop.
--
-- Lock order: stock_in locks product_sizes and INSERTs a new entry row;
-- delete locks an existing entry then product_sizes. The insert never
-- waits on an existing entry row lock, so the two cannot deadlock.

-- ─── 1a) CHECK constraint ─────────────────────────────────────────────────
-- Broadening only: every existing row ('purchase'/'return') stays valid.
-- NOT VALID + VALIDATE keeps the ACCESS EXCLUSIVE window short.

ALTER TABLE public.stock_in_entries
  DROP CONSTRAINT IF EXISTS stock_in_entries_entry_type_check;
ALTER TABLE public.stock_in_entries
  ADD CONSTRAINT stock_in_entries_entry_type_check
  CHECK (entry_type IN ('purchase', 'return', 'opening')) NOT VALID;
ALTER TABLE public.stock_in_entries
  VALIDATE CONSTRAINT stock_in_entries_entry_type_check;

-- ─── 1b) stock_in ─────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.stock_in(p_entries jsonb)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid;
  v_entry jsonb;
  v_entry_type text;
  v_quantity integer;
  v_purchase_price numeric;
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

    v_quantity := (v_entry->>'quantity')::integer;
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

    INSERT INTO public.product_sizes (
      company_id, product_id, size, color, stock, warehouse_id,
      purchase_price, selling_price, updated_at
    ) VALUES (
      v_company_id, v_product_id, v_entry->>'size', v_color, v_quantity, v_warehouse_id,
      v_purchase_price, v_selling_price, now()
    )
    ON CONFLICT (company_id, product_id, size, color, warehouse_id) DO UPDATE
      SET stock = public.product_sizes.stock + excluded.stock,
          purchase_price = excluded.purchase_price,
          selling_price = excluded.selling_price,
          updated_at = now()
    RETURNING id, barcode INTO v_product_size_id, v_current_barcode;

    -- One price per variant across the warehouses OF THIS BRANCH.
    UPDATE public.product_sizes
    SET purchase_price = v_purchase_price, selling_price = v_selling_price, updated_at = now()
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
      COALESCE((v_entry->>'date')::date, current_date),
      v_entry->>'note',
      v_product_size_id,
      v_entry_type
    );
  END LOOP;
END;
$$;

GRANT EXECUTE ON FUNCTION public.stock_in(jsonb) TO authenticated;

-- ─── 2) delete_stock_in_entry ─────────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.delete_stock_in_entry(p_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid;
  v_branch_id uuid;
  v_entry_type text;
  v_quantity integer;
  v_product_size_id uuid;
  v_size_branch uuid;
  v_stock integer;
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

  UPDATE public.product_sizes
  SET stock = stock - v_quantity, updated_at = now()
  WHERE id = v_product_size_id AND company_id = v_company_id;

  DELETE FROM public.stock_in_entries
  WHERE id = p_id AND company_id = v_company_id;
END;
$$;

GRANT EXECUTE ON FUNCTION public.delete_stock_in_entry(uuid) TO authenticated;
