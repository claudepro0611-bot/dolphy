-- Perfume-shop modules (Sozlamalar -> Do'kon turi): brand and tester.
--
-- WHAT
--   1) products.brand text NULL (1..100 chars after trim, CHECK).
--   2) set_product_brand(p_id uuid, p_brand text) RETURNS void.
--      Same access as update_product (has_permission('mahsulotlar') +
--      catalog_require_admin(), company-scoped). NULL / blank clears it.
--      A separate RPC instead of a new create_product / update_product key so
--      those large bodies are not copied again for one optional column.
--   3) stock_out_entries.writeoff_kind text NULL CHECK IN ('brak','tester').
--      Only meaningful for entry_type = 'brak'. NULL on legacy rows = 'brak'.
--      A tester stays entry_type 'brak' on purpose: every report that counts
--      write-off losses (moliya, spisaniya, inventar) keeps counting it.
--   4) stock_out(jsonb, text): body from 20261109000005 verbatim, plus
--      writeoff_kind per entry: 'tester' when p_entry_type = 'brak' and
--      entry->>'writeoff_kind' = 'tester'; 'brak' for other brak entries;
--      NULL for 'sale' / 'manual'.
--
-- ACCESS: no policy or grant weakened. products / stock_out_entries writes
-- stay revoked from authenticated; new columns are covered by the existing
-- table-level SELECT grants and RLS.
--
-- Runs as one transaction.

BEGIN;

-- ─── 1) products.brand ────────────────────────────────────────────────────
ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS brand text;

ALTER TABLE public.products
  DROP CONSTRAINT IF EXISTS products_brand_check;
ALTER TABLE public.products
  ADD CONSTRAINT products_brand_check
  CHECK (brand IS NULL OR char_length(btrim(brand)) BETWEEN 1 AND 100);

CREATE INDEX IF NOT EXISTS products_company_brand_idx
  ON public.products (company_id, brand)
  WHERE brand IS NOT NULL;

-- ─── 2) set_product_brand ─────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.set_product_brand(p_id uuid, p_brand text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid;
  v_brand text;
BEGIN
  IF NOT public.has_permission('mahsulotlar') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  PERFORM public.catalog_require_admin();

  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;

  -- Collapse inner whitespace; blank -> NULL.
  v_brand := NULLIF(regexp_replace(btrim(COALESCE(p_brand, '')), '\s+', ' ', 'g'), '');
  IF v_brand IS NOT NULL AND char_length(v_brand) > 100 THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'brand';
  END IF;

  UPDATE public.products
  SET brand = v_brand
  WHERE id = p_id AND company_id = v_company_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Product not found';
  END IF;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.set_product_brand(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_product_brand(uuid, text) TO authenticated;

-- ─── 3) stock_out_entries.writeoff_kind ───────────────────────────────────
ALTER TABLE public.stock_out_entries
  ADD COLUMN IF NOT EXISTS writeoff_kind text;

ALTER TABLE public.stock_out_entries
  DROP CONSTRAINT IF EXISTS stock_out_entries_writeoff_kind_check;
ALTER TABLE public.stock_out_entries
  ADD CONSTRAINT stock_out_entries_writeoff_kind_check
  CHECK (writeoff_kind IS NULL OR writeoff_kind IN ('brak', 'tester'));

-- ─── 4) stock_out ─────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.stock_out(
  p_entries jsonb,
  p_entry_type text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid;
  v_entry jsonb;
  v_product_size_id uuid;
  v_quantity integer;
  v_sell_price numeric;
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
    v_quantity := (v_entry->>'quantity')::integer;
    v_sell_price := COALESCE((v_entry->>'sell_price')::numeric, 0);

    IF v_product_size_id IS NULL OR v_quantity IS NULL OR v_quantity <= 0 THEN
      RAISE EXCEPTION 'Invalid stock-out entry: %', v_entry;
    END IF;

    v_kind := CASE
      WHEN p_entry_type <> 'brak' THEN NULL
      WHEN v_entry->>'writeoff_kind' = 'tester' THEN 'tester'
      ELSE 'brak'
    END;

    v_color := NULL;
    v_size_branch := NULL;
    SELECT color, branch_id INTO v_color, v_size_branch
    FROM public.product_sizes
    WHERE id = v_product_size_id AND company_id = v_company_id
    FOR UPDATE;

    IF FOUND THEN
      PERFORM public.assert_branch_access(v_size_branch);
    END IF;

    INSERT INTO public.stock_out_entries (
      company_id, product_id, product_name, category, size, color,
      quantity, sell_price, total_amount, customer_id, customer_name,
      payment_method, date, note, entry_type, product_size_id, writeoff_kind
    ) VALUES (
      v_company_id,
      NULLIF(v_entry->>'product_id', '')::uuid,
      v_entry->>'product_name',
      v_entry->>'category',
      v_entry->>'size',
      COALESCE(v_color, ''),
      v_quantity,
      v_sell_price,
      v_sell_price * v_quantity,
      NULLIF(v_entry->>'customer_id', '')::uuid,
      v_entry->>'customer_name',
      v_entry->>'payment_method',
      COALESCE((v_entry->>'date')::date, current_date),
      v_entry->>'note',
      p_entry_type,
      v_product_size_id,
      v_kind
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
$$;

GRANT EXECUTE ON FUNCTION public.stock_out(jsonb, text) TO authenticated;

COMMIT;

-- ─── Verification (run manually after applying) ────────────────────────────
-- SELECT column_name FROM information_schema.columns
--  WHERE table_name IN ('products','stock_out_entries')
--    AND column_name IN ('brand','writeoff_kind');
-- SELECT writeoff_kind, count(*) FROM public.stock_out_entries WHERE entry_type = 'brak' GROUP BY 1;
