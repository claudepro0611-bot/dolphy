-- Kirim / ombor / yetkazuvchi tuzatishlari (14.11 ro'yxati, 3-5 bandlar).
--
-- Apply AFTER 20261114000002 (adds entry_type 'opening') and 20261115000001
-- (creates retail_supplier_balances, replaced here).
--
-- 1) Backfill: existing "Boshlang'ich qoldiq ..." kirim rows that were saved
--    as supplier-less purchases become entry_type = 'opening'. They leave
--    Xaridlar / kirim reports / supplier balances; product_sizes.stock and
--    stock value are untouched (only the ledger label changes).
--
-- 2) delete_stock_out_entry(p_id) now gives the stock back
--    (spisaniya / brak / tester / manual chiqim). Under row locks (entry,
--    then variant):
--      entry_type = 'sale'          -> 'stockout_sale_locked'  (sales are
--                                      reversed through Qaytarishlar)
--      product_size_id IS NULL      -> 'stockout_legacy_locked'
--      variant row missing          -> 'stockout_legacy_locked'
--      else stock += quantity, then the entry is deleted.
--    Permission and branch checks are the 20261109000005 ones, plus branch
--    access for the variant's current branch.
--    delete_supplier_return already restores stock (20261109000005) and
--    delete_stock_in_entry is fixed in 20261114000002.
--
-- 3) supplier_adjustments: signed balance correction for a supplier
--    (+ raises our debt, - lowers it), with date and a required note.
--    Counted in the supplier balance and the akt sverka, never in stock.
--      create_supplier_adjustment(p_supplier_id, p_amount, p_date, p_note)
--      delete_supplier_adjustment(p_id)
--    retail_supplier_balances() gains an `adjusted` column
--    (balance = opening_balance + purchases - returned - paid + adjusted).
--    delete_supplier also refuses while adjustments exist.

BEGIN;

-- ─── 1) Opening-stock backfill ────────────────────────────────────────────

UPDATE public.stock_in_entries
SET entry_type = 'opening', supplier = ''
WHERE entry_type = 'purchase'
  AND supplier_id IS NULL
  AND note ILIKE 'Boshlang%ich qoldiq%';

-- ─── 2) delete_stock_out_entry ────────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.delete_stock_out_entry(p_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid;
  v_entry_type text;
  v_branch_id uuid;
  v_quantity integer;
  v_product_size_id uuid;
  v_size_branch uuid;
BEGIN
  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;

  SELECT entry_type, branch_id, quantity, product_size_id
  INTO v_entry_type, v_branch_id, v_quantity, v_product_size_id
  FROM public.stock_out_entries
  WHERE id = p_id AND company_id = v_company_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Entry not found';
  END IF;

  IF v_entry_type = 'brak' AND NOT public.has_permission('brak') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  IF v_entry_type IN ('manual', 'sale') AND NOT public.has_permission('chiqim') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  PERFORM public.assert_branch_access(v_branch_id);

  IF v_entry_type = 'sale' THEN
    RAISE EXCEPTION 'stockout_sale_locked';
  END IF;

  IF v_product_size_id IS NULL THEN
    RAISE EXCEPTION 'stockout_legacy_locked';
  END IF;

  SELECT branch_id INTO v_size_branch
  FROM public.product_sizes
  WHERE id = v_product_size_id AND company_id = v_company_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'stockout_legacy_locked';
  END IF;

  PERFORM public.assert_branch_access(v_size_branch);

  UPDATE public.product_sizes
  SET stock = stock + COALESCE(v_quantity, 0), updated_at = now()
  WHERE id = v_product_size_id AND company_id = v_company_id;

  DELETE FROM public.stock_out_entries
  WHERE id = p_id AND company_id = v_company_id;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.delete_stock_out_entry(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_stock_out_entry(uuid) TO authenticated;

-- ─── 3a) supplier_adjustments ─────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS public.supplier_adjustments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  -- RESTRICT: a supplier with corrections must not silently lose them.
  supplier_id uuid NOT NULL REFERENCES public.suppliers(id) ON DELETE RESTRICT,
  amount numeric NOT NULL CHECK (amount <> 0),
  date date NOT NULL DEFAULT current_date,
  note text NOT NULL CHECK (length(trim(note)) > 0),
  created_by uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  created_by_name text NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS supplier_adjustments_supplier_idx
  ON public.supplier_adjustments (supplier_id, date DESC);
CREATE INDEX IF NOT EXISTS supplier_adjustments_company_date_idx
  ON public.supplier_adjustments (company_id, date DESC);

ALTER TABLE public.supplier_adjustments ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Company isolation (select)" ON public.supplier_adjustments;
CREATE POLICY "Company isolation (select)" ON public.supplier_adjustments
  FOR SELECT TO authenticated
  USING (company_id = public.get_company_id());

REVOKE ALL ON public.supplier_adjustments FROM authenticated, anon;
GRANT SELECT ON public.supplier_adjustments TO authenticated;

-- ─── 3b) Adjustment RPCs ──────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.create_supplier_adjustment(
  p_supplier_id uuid,
  p_amount numeric,
  p_date date DEFAULT NULL,
  p_note text DEFAULT NULL
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid;
  v_id uuid;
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
  IF p_amount IS NULL OR p_amount = 0 THEN
    RAISE EXCEPTION 'Invalid amount';
  END IF;
  IF NULLIF(trim(p_note), '') IS NULL THEN
    RAISE EXCEPTION 'adjustment_note_required';
  END IF;

  INSERT INTO public.supplier_adjustments (
    company_id, supplier_id, amount, date, note, created_by, created_by_name
  ) VALUES (
    v_company_id, p_supplier_id, p_amount, COALESCE(p_date, current_date),
    trim(p_note), auth.uid(),
    (SELECT full_name FROM public.users WHERE id = auth.uid())
  )
  RETURNING id INTO v_id;

  RETURN v_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.delete_supplier_adjustment(p_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid;
BEGIN
  IF NOT public.has_permission('yetkazuvchilar') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;

  DELETE FROM public.supplier_adjustments WHERE id = p_id AND company_id = v_company_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Adjustment not found';
  END IF;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.create_supplier_adjustment(uuid, numeric, date, text) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.delete_supplier_adjustment(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_supplier_adjustment(uuid, numeric, date, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.delete_supplier_adjustment(uuid) TO authenticated;

-- ─── 3c) delete_supplier: adjustments count as history ────────────────────

CREATE OR REPLACE FUNCTION public.delete_supplier(p_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid;
BEGIN
  IF NOT public.has_permission('yetkazuvchilar') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;

  IF EXISTS (SELECT 1 FROM public.stock_in_entries WHERE supplier_id = p_id AND company_id = v_company_id)
     OR EXISTS (SELECT 1 FROM public.supplier_payments WHERE supplier_id = p_id AND company_id = v_company_id)
     OR EXISTS (SELECT 1 FROM public.supplier_returns WHERE supplier_id = p_id AND company_id = v_company_id)
     OR EXISTS (SELECT 1 FROM public.supplier_adjustments WHERE supplier_id = p_id AND company_id = v_company_id) THEN
    RAISE EXCEPTION 'Supplier has history';
  END IF;

  DELETE FROM public.suppliers WHERE id = p_id AND company_id = v_company_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Supplier not found';
  END IF;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.delete_supplier(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_supplier(uuid) TO authenticated;

-- ─── 3d) retail_supplier_balances + adjusted ──────────────────────────────
-- Return type changes, so DROP + CREATE. Body otherwise = 20261115000001.

DROP FUNCTION IF EXISTS public.retail_supplier_balances();

CREATE FUNCTION public.retail_supplier_balances()
RETURNS TABLE (
  supplier_id    uuid,
  purchases      numeric,
  purchase_count integer,
  last_purchase  date,
  paid           numeric,
  returned       numeric,
  adjusted       numeric
)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_company_id uuid;
BEGIN
  IF NOT public.has_permission('yetkazuvchilar') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RETURN;
  END IF;

  RETURN QUERY
  SELECT
    s.id,
    COALESCE(pu.sum_amount, 0)::numeric,
    COALESCE(pu.cnt, 0)::integer,
    pu.last_date,
    COALESCE(pa.sum_amount, 0)::numeric,
    COALESCE(re.sum_amount, 0)::numeric,
    COALESCE(ad.sum_amount, 0)::numeric
  FROM public.suppliers s
  LEFT JOIN (
    SELECT e.supplier_id AS sid,
           SUM(CASE WHEN COALESCE(e.total_amount, 0) > 0
                    THEN e.total_amount
                    ELSE e.quantity * COALESCE(e.purchase_price, 0)
               END) AS sum_amount,
           COUNT(*) AS cnt,
           MAX(e.date) AS last_date
    FROM public.stock_in_entries e
    WHERE e.company_id = v_company_id
      AND e.entry_type = 'purchase'
      AND e.supplier_id IS NOT NULL
    GROUP BY e.supplier_id
  ) pu ON pu.sid = s.id
  LEFT JOIN (
    SELECT p.supplier_id AS sid, SUM(p.amount) AS sum_amount
    FROM public.supplier_payments p
    WHERE p.company_id = v_company_id
    GROUP BY p.supplier_id
  ) pa ON pa.sid = s.id
  LEFT JOIN (
    SELECT r.supplier_id AS sid, SUM(ri.quantity * ri.price) AS sum_amount
    FROM public.supplier_returns r
    JOIN public.supplier_return_items ri
      ON ri.return_id = r.id
     AND ri.company_id = v_company_id
    WHERE r.company_id = v_company_id
    GROUP BY r.supplier_id
  ) re ON re.sid = s.id
  LEFT JOIN (
    SELECT a.supplier_id AS sid, SUM(a.amount) AS sum_amount
    FROM public.supplier_adjustments a
    WHERE a.company_id = v_company_id
    GROUP BY a.supplier_id
  ) ad ON ad.sid = s.id
  WHERE s.company_id = v_company_id;
END;
$$;

COMMENT ON FUNCTION public.retail_supplier_balances() IS
  'Per-supplier purchases / purchase_count / last_purchase / paid / returned / adjusted for the caller''s company. '
  'balance = opening_balance + purchases - returned - paid + adjusted (computed client-side, lib/suppliers.ts).';

REVOKE ALL ON FUNCTION public.retail_supplier_balances() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.retail_supplier_balances() TO authenticated;

COMMIT;

-- ─── Verification (run manually after applying) ────────────────────────────
-- SELECT entry_type, count(*) FROM stock_in_entries GROUP BY 1;   -- opening ~81
-- SELECT * FROM retail_supplier_balances() LIMIT 5;               -- has `adjusted`
