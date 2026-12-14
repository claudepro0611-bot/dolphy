-- Firm links, part 2: both directions, both modules.
--
--   seller_kind 'prod'   : production sale (prod_sales)       -> as before
--   seller_kind 'retail' : retail sale (transactions) to a retail customer
--   buyer_kind  'retail' : accepted as a retail kirim (stock_in), supplier = suppliers
--   buyer_kind  'prod'   : accepted as a raw-material receipt (prod_create_receipt),
--                          supplier = prod_suppliers
--
-- The buyer picks the side when accepting the invite (the page it accepts on).
-- Retail seller: a sale to the linked customer (POS or manual) becomes an
-- incoming order at commit; editing it while 'sent' refreshes the order, deleting
-- or cancelling withdraws it; once the buyer accepted, the sale cannot be edited
-- or deleted. Settling the difference: create_manual_return (customer credited,
-- goods back to stock) + stock_out 'brak' for the write-off.

-- ── Schema ───────────────────────────────────────────────────────────────────

ALTER TABLE public.firm_links
  ADD COLUMN IF NOT EXISTS seller_kind text NOT NULL DEFAULT 'prod',
  ADD COLUMN IF NOT EXISTS seller_retail_customer_id uuid NULL REFERENCES public.customers(id) ON DELETE CASCADE,
  ADD COLUMN IF NOT EXISTS buyer_kind text NULL,
  ADD COLUMN IF NOT EXISTS buyer_prod_supplier_id uuid NULL REFERENCES public.prod_suppliers(id) ON DELETE SET NULL;
ALTER TABLE public.firm_links ALTER COLUMN seller_customer_id DROP NOT NULL;
ALTER TABLE public.firm_links DROP CONSTRAINT IF EXISTS firm_links_kind_check;
ALTER TABLE public.firm_links ADD CONSTRAINT firm_links_kind_check CHECK (
  (seller_kind = 'prod' AND seller_customer_id IS NOT NULL AND seller_retail_customer_id IS NULL)
  OR (seller_kind = 'retail' AND seller_retail_customer_id IS NOT NULL AND seller_customer_id IS NULL));
ALTER TABLE public.firm_links DROP CONSTRAINT IF EXISTS firm_links_buyer_kind_check;
ALTER TABLE public.firm_links ADD CONSTRAINT firm_links_buyer_kind_check CHECK (buyer_kind IS NULL OR buyer_kind IN ('retail', 'prod'));
UPDATE public.firm_links SET buyer_kind = 'retail' WHERE buyer_kind IS NULL AND buyer_supplier_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS firm_links_retail_customer_live_key
  ON public.firm_links (seller_retail_customer_id) WHERE status IN ('pending', 'active') AND seller_retail_customer_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS firm_links_prod_supplier_live_key
  ON public.firm_links (buyer_prod_supplier_id) WHERE status = 'active' AND buyer_prod_supplier_id IS NOT NULL;

-- seller_item_id = prod_items.id (prod seller) or product_sizes.id (retail seller)
ALTER TABLE public.firm_link_items ALTER COLUMN buyer_product_id DROP NOT NULL;
ALTER TABLE public.firm_link_items
  ADD COLUMN IF NOT EXISTS buyer_item_id uuid NULL REFERENCES public.prod_items(id) ON DELETE CASCADE;
ALTER TABLE public.firm_link_items DROP CONSTRAINT IF EXISTS firm_link_items_target_check;
ALTER TABLE public.firm_link_items ADD CONSTRAINT firm_link_items_target_check
  CHECK ((buyer_product_id IS NULL) <> (buyer_item_id IS NULL));

-- sale_id = prod_sales.id or transactions.id; return_id = prod_sale_returns / returns
ALTER TABLE public.firm_link_docs
  ADD COLUMN IF NOT EXISTS seller_kind text NOT NULL DEFAULT 'prod',
  ADD COLUMN IF NOT EXISTS buyer_kind text NOT NULL DEFAULT 'retail',
  ADD COLUMN IF NOT EXISTS receipt_id uuid NULL;

ALTER TABLE public.firm_link_doc_lines
  ADD COLUMN IF NOT EXISTS buyer_item_id uuid NULL;

-- ── Invite from a retail customer card ──────────────────────────────────────

CREATE OR REPLACE FUNCTION public.firm_link_invite_retail(p_customer_id uuid, p_buyer_code text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company uuid := public.firm_link_require_admin();
  v_seller_name text;
  v_buyer record;
  v_id uuid;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.customers WHERE id = p_customer_id AND company_id = v_company) THEN
    RAISE EXCEPTION 'not_found';
  END IF;
  SELECT id, name INTO v_buyer FROM public.companies
  WHERE lower(slug) = lower(btrim(COALESCE(p_buyer_code, ''))) LIMIT 1;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'firm_not_found';
  END IF;
  IF v_buyer.id = v_company THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'self';
  END IF;
  IF EXISTS (SELECT 1 FROM public.firm_links WHERE seller_retail_customer_id = p_customer_id AND status IN ('pending', 'active')) THEN
    RAISE EXCEPTION 'link_exists';
  END IF;
  SELECT name INTO v_seller_name FROM public.companies WHERE id = v_company;

  INSERT INTO public.firm_links (seller_company_id, buyer_company_id, seller_kind, seller_retail_customer_id,
                                 seller_name, buyer_name, created_by)
  VALUES (v_company, v_buyer.id, 'retail', p_customer_id, v_seller_name, v_buyer.name, auth.uid())
  RETURNING id INTO v_id;
  RETURN jsonb_build_object('id', v_id, 'buyer_name', v_buyer.name);
END;
$$;
REVOKE ALL ON FUNCTION public.firm_link_invite_retail(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.firm_link_invite_retail(uuid, text) TO authenticated;

-- ── Respond: the buyer chooses retail or production ─────────────────────────

DROP FUNCTION IF EXISTS public.firm_link_respond(uuid, boolean, uuid);
CREATE OR REPLACE FUNCTION public.firm_link_respond(p_link_id uuid, p_accept boolean, p_supplier_id uuid DEFAULT NULL, p_kind text DEFAULT NULL)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company uuid := public.firm_link_require_admin();
  v_link record;
  v_supplier uuid := p_supplier_id;
  v_kind text := COALESCE(p_kind, CASE WHEN public.retail_enabled() THEN 'retail' ELSE 'prod' END);
BEGIN
  IF v_kind NOT IN ('retail', 'prod') THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;
  SELECT * INTO v_link FROM public.firm_links
  WHERE id = p_link_id AND buyer_company_id = v_company FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not_found';
  END IF;
  IF v_link.status <> 'pending' THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'not_pending';
  END IF;

  IF NOT COALESCE(p_accept, false) THEN
    UPDATE public.firm_links SET status = 'rejected', responded_at = now() WHERE id = p_link_id;
    RETURN NULL;
  END IF;

  IF v_kind = 'retail' THEN
    IF NOT public.retail_enabled() OR NOT public.has_permission('yetkazuvchilar') THEN
      RAISE EXCEPTION 'forbidden';
    END IF;
    IF v_supplier IS NOT NULL THEN
      IF NOT EXISTS (SELECT 1 FROM public.suppliers WHERE id = v_supplier AND company_id = v_company) THEN
        RAISE EXCEPTION 'not_found';
      END IF;
    ELSE
      SELECT id INTO v_supplier FROM public.suppliers
      WHERE company_id = v_company AND lower(btrim(name)) = lower(btrim(v_link.seller_name))
      ORDER BY is_active DESC, created_at LIMIT 1;
      IF v_supplier IS NULL THEN
        INSERT INTO public.suppliers (company_id, name, company_name, note)
        VALUES (v_company, v_link.seller_name, v_link.seller_name, 'Dolphy hamkor firma')
        RETURNING id INTO v_supplier;
      END IF;
    END IF;
    IF EXISTS (SELECT 1 FROM public.firm_links WHERE buyer_supplier_id = v_supplier AND status = 'active') THEN
      RAISE EXCEPTION 'link_exists';
    END IF;
    UPDATE public.suppliers SET is_active = true, updated_at = now() WHERE id = v_supplier AND NOT is_active;
    UPDATE public.firm_links
    SET status = 'active', buyer_kind = 'retail', buyer_supplier_id = v_supplier, responded_at = now()
    WHERE id = p_link_id;
  ELSE
    IF NOT public.production_enabled() OR NOT public.has_permission('prod_suppliers') THEN
      RAISE EXCEPTION 'forbidden';
    END IF;
    IF v_supplier IS NOT NULL THEN
      IF NOT EXISTS (SELECT 1 FROM public.prod_suppliers WHERE id = v_supplier AND company_id = v_company) THEN
        RAISE EXCEPTION 'not_found';
      END IF;
    ELSE
      SELECT id INTO v_supplier FROM public.prod_suppliers
      WHERE company_id = v_company AND lower(btrim(name)) = lower(btrim(v_link.seller_name))
      ORDER BY is_active DESC, created_at LIMIT 1;
      IF v_supplier IS NULL THEN
        INSERT INTO public.prod_suppliers (company_id, name, note)
        VALUES (v_company, left(v_link.seller_name, 200), 'Dolphy hamkor firma')
        RETURNING id INTO v_supplier;
      END IF;
    END IF;
    IF EXISTS (SELECT 1 FROM public.firm_links WHERE buyer_prod_supplier_id = v_supplier AND status = 'active') THEN
      RAISE EXCEPTION 'link_exists';
    END IF;
    UPDATE public.prod_suppliers SET is_active = true, updated_at = now() WHERE id = v_supplier AND NOT is_active;
    UPDATE public.firm_links
    SET status = 'active', buyer_kind = 'prod', buyer_prod_supplier_id = v_supplier, responded_at = now()
    WHERE id = p_link_id;
  END IF;
  RETURN v_supplier;
END;
$$;
REVOKE ALL ON FUNCTION public.firm_link_respond(uuid, boolean, uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.firm_link_respond(uuid, boolean, uuid, text) TO authenticated;

-- ── Production seller trigger: carry the buyer kind + item mapping ──────────

CREATE OR REPLACE FUNCTION public.firm_link_on_sale()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_link record;
  v_doc uuid;
BEGIN
  IF NEW.status <> 'posted' THEN
    RETURN NULL;
  END IF;
  SELECT id, buyer_company_id, buyer_kind INTO v_link FROM public.firm_links
  WHERE seller_kind = 'prod' AND seller_company_id = NEW.company_id AND seller_customer_id = NEW.customer_id AND status = 'active';
  IF NOT FOUND OR EXISTS (SELECT 1 FROM public.firm_link_docs WHERE sale_id = NEW.id) THEN
    RETURN NULL;
  END IF;

  INSERT INTO public.firm_link_docs (link_id, seller_company_id, buyer_company_id, seller_kind, buyer_kind,
                                     sale_id, sale_number, doc_date, total)
  VALUES (v_link.id, NEW.company_id, v_link.buyer_company_id, 'prod', COALESCE(v_link.buyer_kind, 'retail'),
          NEW.id, NEW.number, NEW.doc_date, NEW.total)
  RETURNING id INTO v_doc;

  INSERT INTO public.firm_link_doc_lines (doc_id, sort_order, sale_item_id, seller_item_id, item_name, unit, sent_qty, price,
                                          buyer_product_id, buyer_item_id)
  SELECT v_doc, si.sort_order, si.id, si.item_id, i.name, si.unit, si.qty,
         round(si.total / si.qty, 2), li.buyer_product_id, li.buyer_item_id
  FROM public.prod_sale_items si
  JOIN public.prod_items i ON i.id = si.item_id AND i.company_id = si.company_id
  LEFT JOIN public.firm_link_items li ON li.link_id = v_link.id AND li.seller_item_id = si.item_id
  WHERE si.sale_id = NEW.id AND si.company_id = NEW.company_id;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.firm_link_on_sale() FROM PUBLIC, anon, authenticated;

-- ── Retail seller: sale -> incoming order (and its edits) ───────────────────
-- Runs at commit (deferred), so the items are in place and a sale edit
-- (update_sale = unwind + re-create + move items) is seen in its final state.

CREATE OR REPLACE FUNCTION public.firm_link_retail_sync(p_tid uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_t record;
  v_doc record;
  v_link record;
  v_doc_id uuid;
BEGIN
  SELECT id, company_id, customer_id, status, number, created_at, total_amount
    INTO v_t FROM public.transactions WHERE id = p_tid;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  SELECT * INTO v_doc FROM public.firm_link_docs WHERE sale_id = p_tid FOR UPDATE;
  IF v_t.customer_id IS NULL AND v_doc.id IS NULL THEN
    RETURN;
  END IF;
  SELECT id, buyer_company_id, buyer_kind INTO v_link FROM public.firm_links
  WHERE seller_kind = 'retail' AND seller_company_id = v_t.company_id
    AND seller_retail_customer_id = v_t.customer_id AND status = 'active';

  IF v_doc.id IS NOT NULL AND v_doc.status NOT IN ('sent', 'cancelled') AND v_t.status <> 'completed' THEN
    RAISE EXCEPTION 'linked_doc_accepted';
  END IF;
  IF v_link.id IS NULL OR v_t.status <> 'completed' THEN
    IF v_doc.id IS NOT NULL AND v_doc.status = 'sent' THEN
      UPDATE public.firm_link_docs SET status = 'cancelled' WHERE id = v_doc.id;
    END IF;
    RETURN;
  END IF;
  IF v_doc.id IS NOT NULL AND v_doc.status NOT IN ('sent', 'cancelled') THEN
    RETURN;  -- accepted: frozen (edits are blocked by firm_link_retail_items_guard)
  END IF;

  IF v_doc.id IS NULL THEN
    INSERT INTO public.firm_link_docs (link_id, seller_company_id, buyer_company_id, seller_kind, buyer_kind,
                                       sale_id, sale_number, doc_date, total)
    VALUES (v_link.id, v_t.company_id, v_link.buyer_company_id, 'retail', COALESCE(v_link.buyer_kind, 'retail'),
            v_t.id, v_t.number, v_t.created_at, v_t.total_amount)
    RETURNING id INTO v_doc_id;
  ELSE
    v_doc_id := v_doc.id;
    DELETE FROM public.firm_link_doc_lines WHERE doc_id = v_doc_id;
    UPDATE public.firm_link_docs
    SET link_id = v_link.id, buyer_company_id = v_link.buyer_company_id, buyer_kind = COALESCE(v_link.buyer_kind, 'retail'),
        sale_number = v_t.number, doc_date = v_t.created_at, total = v_t.total_amount, status = 'sent'
    WHERE id = v_doc_id;
  END IF;

  INSERT INTO public.firm_link_doc_lines (doc_id, sort_order, sale_item_id, seller_item_id, item_name, unit, sent_qty, price,
                                          buyer_product_id, buyer_item_id)
  SELECT v_doc_id, (row_number() OVER (ORDER BY ti.id))::int, ti.id, ti.product_size_id,
         COALESCE(p.name, ti.product_name, '?')
           || CASE WHEN COALESCE(ps.size, '') NOT IN ('', '-') THEN ' · ' || ps.size ELSE '' END
           || CASE WHEN COALESCE(ps.color, '') <> '' THEN ' · ' || ps.color ELSE '' END,
         COALESCE(p.unit, 'dona'), ti.quantity, ti.price, li.buyer_product_id, li.buyer_item_id
  FROM public.transaction_items ti
  LEFT JOIN public.product_sizes ps ON ps.id = ti.product_size_id
  LEFT JOIN public.products p ON p.id = COALESCE(ps.product_id, ti.product_id)
  LEFT JOIN public.firm_link_items li ON li.link_id = v_link.id AND li.seller_item_id = ti.product_size_id
  WHERE ti.transaction_id = p_tid AND ti.product_size_id IS NOT NULL AND ti.quantity > 0;

  IF NOT EXISTS (SELECT 1 FROM public.firm_link_doc_lines WHERE doc_id = v_doc_id) THEN
    UPDATE public.firm_link_docs SET status = 'cancelled' WHERE id = v_doc_id;
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION public.firm_link_retail_sync(uuid) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.firm_link_on_tx()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  PERFORM public.firm_link_retail_sync(NEW.id);
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.firm_link_on_tx() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS firm_link_tx_sync ON public.transactions;
CREATE CONSTRAINT TRIGGER firm_link_tx_sync
  AFTER INSERT OR UPDATE ON public.transactions
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.firm_link_on_tx();

-- A sale whose order the buyer accepted cannot be edited or deleted
-- (both go through deleting its items first: retail_sale_unwind).
CREATE OR REPLACE FUNCTION public.firm_link_retail_items_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.firm_link_docs
             WHERE sale_id = OLD.transaction_id AND status NOT IN ('sent', 'cancelled')) THEN
    RAISE EXCEPTION 'linked_doc_accepted';
  END IF;
  RETURN OLD;
END;
$$;
REVOKE ALL ON FUNCTION public.firm_link_retail_items_guard() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS firm_link_retail_items_guard ON public.transaction_items;
CREATE TRIGGER firm_link_retail_items_guard
  BEFORE DELETE ON public.transaction_items
  FOR EACH ROW EXECUTE FUNCTION public.firm_link_retail_items_guard();

CREATE OR REPLACE FUNCTION public.firm_link_on_tx_delete()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.firm_link_docs
             WHERE sale_id = OLD.id AND status NOT IN ('sent', 'cancelled')) THEN
    RAISE EXCEPTION 'linked_doc_accepted';
  END IF;
  UPDATE public.firm_link_docs SET status = 'cancelled' WHERE sale_id = OLD.id AND status = 'sent';
  RETURN OLD;
END;
$$;
REVOKE ALL ON FUNCTION public.firm_link_on_tx_delete() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS firm_link_tx_delete ON public.transactions;
CREATE TRIGGER firm_link_tx_delete
  BEFORE DELETE ON public.transactions
  FOR EACH ROW EXECUTE FUNCTION public.firm_link_on_tx_delete();

-- ── Buyer accepts: retail kirim or raw-material receipt ─────────────────────
-- p_lines: [{ line_id, qty, product_id | item_id, reason }]; a line not listed = 0.

CREATE OR REPLACE FUNCTION public.firm_link_accept_doc(p_doc_id uuid, p_warehouse_id uuid, p_lines jsonb, p_note text DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company uuid := public.get_company_id();
  v_doc record;
  v_link record;
  v_supplier_name text;
  v_line record;
  v_in jsonb;
  v_qty numeric;
  v_product uuid;
  v_item uuid;
  v_prod record;
  v_entries jsonb := '[]'::jsonb;
  v_diff boolean := false;
  v_user_name text;
  v_receipt jsonb;
  v_today date := (now() AT TIME ZONE 'Asia/Tashkent')::date;
  v_src text;
BEGIN
  IF v_company IS NULL THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  IF p_lines IS NOT NULL AND jsonb_typeof(p_lines) <> 'array' THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;
  SELECT * INTO v_doc FROM public.firm_link_docs
  WHERE id = p_doc_id AND buyer_company_id = v_company FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not_found';
  END IF;
  IF v_doc.status <> 'sent' THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'not_sent';
  END IF;
  SELECT * INTO v_link FROM public.firm_links WHERE id = v_doc.link_id;
  IF v_doc.buyer_kind = 'prod' THEN
    IF NOT public.has_permission('prod_receipts') THEN
      RAISE EXCEPTION 'forbidden';
    END IF;
    IF v_link.buyer_prod_supplier_id IS NULL THEN
      RAISE EXCEPTION 'supplier_missing';
    END IF;
  ELSE
    IF NOT public.has_permission('kirim') THEN
      RAISE EXCEPTION 'forbidden';
    END IF;
    SELECT name INTO v_supplier_name FROM public.suppliers WHERE id = v_link.buyer_supplier_id AND company_id = v_company;
    IF v_supplier_name IS NULL THEN
      RAISE EXCEPTION 'supplier_missing';
    END IF;
  END IF;
  v_src := format('%s · %s #%s', v_link.seller_name, CASE WHEN v_doc.seller_kind = 'retail' THEN 'savdo' ELSE 'sotuv' END, v_doc.sale_number);

  FOR v_line IN SELECT * FROM public.firm_link_doc_lines WHERE doc_id = p_doc_id ORDER BY sort_order, id
  LOOP
    v_in := NULL;
    SELECT value INTO v_in FROM jsonb_array_elements(COALESCE(p_lines, '[]'::jsonb))
    WHERE value->>'line_id' = v_line.id::text LIMIT 1;
    v_qty := round(COALESCE(NULLIF(v_in->>'qty', '')::numeric, 0), 3);
    IF v_qty < 0 OR v_qty > v_line.sent_qty THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'qty';
    END IF;
    IF v_qty < v_line.sent_qty THEN
      v_diff := true;
    END IF;
    v_product := NULL;
    v_item := NULL;

    IF v_doc.buyer_kind = 'prod' THEN
      v_item := COALESCE(NULLIF(v_in->>'item_id', '')::uuid, v_line.buyer_item_id);
      IF v_qty > 0 THEN
        IF v_item IS NULL THEN
          RAISE EXCEPTION 'invalid_input' USING DETAIL = 'product_required';
        END IF;
        IF NOT EXISTS (SELECT 1 FROM public.prod_items WHERE id = v_item AND company_id = v_company AND is_active) THEN
          RAISE EXCEPTION 'not_found';
        END IF;
        v_entries := v_entries || jsonb_build_array(jsonb_build_object('item_id', v_item, 'qty', v_qty, 'price', v_line.price));
      END IF;
      IF v_item IS NOT NULL THEN
        INSERT INTO public.firm_link_items (link_id, seller_item_id, buyer_item_id)
        VALUES (v_link.id, v_line.seller_item_id, v_item)
        ON CONFLICT (link_id, seller_item_id) DO UPDATE
          SET buyer_item_id = EXCLUDED.buyer_item_id, buyer_product_id = NULL, updated_at = now();
      END IF;
    ELSE
      v_product := COALESCE(NULLIF(v_in->>'product_id', '')::uuid, v_line.buyer_product_id);
      IF v_qty > 0 THEN
        IF v_product IS NULL THEN
          RAISE EXCEPTION 'invalid_input' USING DETAIL = 'product_required';
        END IF;
        SELECT id, name, category, price INTO v_prod FROM public.products WHERE id = v_product AND company_id = v_company;
        IF NOT FOUND THEN
          RAISE EXCEPTION 'not_found';
        END IF;
        IF EXISTS (SELECT 1 FROM public.product_sizes WHERE product_id = v_product AND company_id = v_company
                   AND COALESCE(size, '') NOT IN ('', '-')) THEN
          RAISE EXCEPTION 'invalid_input' USING DETAIL = 'product_has_sizes';
        END IF;
        v_entries := v_entries || jsonb_build_array(jsonb_build_object(
          'product_id', v_prod.id, 'product_name', v_prod.name, 'category', v_prod.category,
          'size', '-', 'color', '', 'quantity', v_qty, 'purchase_price', v_line.price,
          'selling_price', NULLIF(v_prod.price, 0), 'warehouse_id', p_warehouse_id,
          'supplier', v_supplier_name, 'supplier_id', v_link.buyer_supplier_id,
          'entry_type', 'purchase', 'date', v_today, 'note', v_src));
      END IF;
      IF v_product IS NOT NULL THEN
        INSERT INTO public.firm_link_items (link_id, seller_item_id, buyer_product_id)
        VALUES (v_link.id, v_line.seller_item_id, v_product)
        ON CONFLICT (link_id, seller_item_id) DO UPDATE
          SET buyer_product_id = EXCLUDED.buyer_product_id, buyer_item_id = NULL, updated_at = now();
      END IF;
    END IF;

    UPDATE public.firm_link_doc_lines
    SET accepted_qty = v_qty, buyer_product_id = v_product, buyer_item_id = v_item,
        reason = NULLIF(btrim(COALESCE(v_in->>'reason', '')), '')
    WHERE id = v_line.id;
  END LOOP;

  IF jsonb_array_length(v_entries) > 0 THEN
    IF p_warehouse_id IS NULL THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'warehouse';
    END IF;
    IF v_doc.buyer_kind = 'prod' THEN
      v_receipt := public.prod_create_receipt(jsonb_build_object(
        'warehouse_id', p_warehouse_id, 'supplier_id', v_link.buyer_prod_supplier_id,
        'note', left(concat_ws(' · ', v_src, NULLIF(btrim(COALESCE(p_note, '')), '')), 500),
        'items', v_entries));
    ELSE
      PERFORM public.stock_in(v_entries);
    END IF;
  END IF;

  SELECT full_name INTO v_user_name FROM public.users WHERE id = auth.uid();
  UPDATE public.firm_link_docs
  SET status = CASE WHEN v_diff THEN 'diff' ELSE 'accepted' END,
      buyer_warehouse_id = p_warehouse_id, buyer_note = NULLIF(btrim(COALESCE(p_note, '')), ''),
      accepted_at = now(), accepted_by = auth.uid(), accepted_by_name = v_user_name,
      receipt_id = NULLIF(v_receipt->>'id', '')::uuid
  WHERE id = p_doc_id;

  RETURN jsonb_build_object('status', CASE WHEN v_diff THEN 'diff' ELSE 'accepted' END,
                            'entries', jsonb_array_length(v_entries), 'receipt', v_receipt);
END;
$$;

-- ── Seller settles: production or retail ────────────────────────────────────

CREATE OR REPLACE FUNCTION public.firm_link_settle(p_doc_id uuid, p_mode text, p_note text DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company uuid := public.get_company_id();
  v_doc record;
  v_wh uuid;
  v_t record;
  v_ret_items jsonb := '[]'::jsonb;
  v_wo_items jsonb := '[]'::jsonb;
  v_line record;
  v_ret jsonb;
  v_wo jsonb;
  v_note text := NULLIF(btrim(COALESCE(p_note, '')), '');
  v_default_note text;
BEGIN
  IF v_company IS NULL THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  IF p_mode NOT IN ('writeoff', 'restock', 'dispute') THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;
  SELECT * INTO v_doc FROM public.firm_link_docs
  WHERE id = p_doc_id AND seller_company_id = v_company FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not_found';
  END IF;
  IF v_doc.seller_kind = 'retail' THEN
    PERFORM public.firm_link_require_admin();
  ELSIF NOT public.has_permission('prod_sales') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  IF v_doc.status NOT IN ('diff', 'disputed') THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'not_diff';
  END IF;

  IF p_mode = 'dispute' THEN
    UPDATE public.firm_link_docs SET status = 'disputed', seller_note = COALESCE(v_note, seller_note) WHERE id = p_doc_id;
    RETURN jsonb_build_object('status', 'disputed');
  END IF;
  v_default_note := format('Hamkor qabul qilmagan farq · %s #%s',
                           CASE WHEN v_doc.seller_kind = 'retail' THEN 'savdo' ELSE 'sotuv' END, v_doc.sale_number);

  IF v_doc.seller_kind = 'retail' THEN
    SELECT id, branch_id, customer_id INTO v_t FROM public.transactions WHERE id = v_doc.sale_id AND company_id = v_company;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'sale_not_found';
    END IF;
    FOR v_line IN
      SELECT l.* FROM public.firm_link_doc_lines l
      WHERE l.doc_id = p_doc_id AND l.accepted_qty IS NOT NULL AND l.accepted_qty < l.sent_qty
      ORDER BY l.sort_order, l.id
    LOOP
      v_ret_items := v_ret_items || jsonb_build_array(jsonb_build_object(
        'size_id', v_line.seller_item_id, 'quantity', (v_line.sent_qty - v_line.accepted_qty)::text,
        'price', v_line.price::text));
      v_wo_items := v_wo_items || jsonb_build_array(jsonb_build_object(
        'product_size_id', v_line.seller_item_id, 'quantity', v_line.sent_qty - v_line.accepted_qty,
        'note', COALESCE(v_note, v_default_note)));
    END LOOP;
    IF jsonb_array_length(v_ret_items) > 0 THEN
      v_ret := public.create_manual_return(jsonb_build_object(
        'branch_id', v_t.branch_id, 'customer_id', v_t.customer_id,
        'reason', 'Hamkor qabul qilmadi', 'note', COALESCE(v_note, v_default_note),
        'lines', v_ret_items));
      IF p_mode = 'writeoff' THEN
        PERFORM public.stock_out(v_wo_items, 'brak');
        v_wo := jsonb_build_object('items', jsonb_array_length(v_wo_items));
      END IF;
    END IF;
  ELSE
    SELECT warehouse_id INTO v_wh FROM public.prod_sales WHERE id = v_doc.sale_id AND company_id = v_company;
    FOR v_line IN
      SELECT l.*, si.unit AS si_unit, i.unit AS item_unit
      FROM public.firm_link_doc_lines l
      JOIN public.prod_sale_items si ON si.id = l.sale_item_id AND si.company_id = v_company
      JOIN public.prod_items i ON i.id = l.seller_item_id AND i.company_id = v_company
      WHERE l.doc_id = p_doc_id AND l.accepted_qty IS NOT NULL AND l.accepted_qty < l.sent_qty
      ORDER BY l.sort_order, l.id
    LOOP
      v_ret_items := v_ret_items || jsonb_build_array(jsonb_build_object(
        'sale_item_id', v_line.sale_item_id, 'qty', v_line.sent_qty - v_line.accepted_qty, 'restock', true));
      IF p_mode = 'writeoff' THEN
        IF v_line.si_unit IS DISTINCT FROM v_line.item_unit THEN
          RAISE EXCEPTION 'invalid_input' USING DETAIL = 'unit_mismatch';
        END IF;
        v_wo_items := v_wo_items || jsonb_build_array(jsonb_build_object(
          'item_id', v_line.seller_item_id, 'qty', v_line.sent_qty - v_line.accepted_qty));
      END IF;
    END LOOP;
    IF jsonb_array_length(v_ret_items) > 0 THEN
      v_ret := public.prod_create_sale_return(jsonb_build_object(
        'sale_id', v_doc.sale_id, 'warehouse_id', v_wh,
        'reason', 'Hamkor qabul qilmadi', 'note', COALESCE(v_note, v_default_note),
        'items', v_ret_items));
    END IF;
    IF jsonb_array_length(v_wo_items) > 0 THEN
      v_wo := public.prod_create_writeoff(jsonb_build_object(
        'warehouse_id', v_wh, 'reason', 'other', 'note', COALESCE(v_note, v_default_note),
        'items', v_wo_items));
    END IF;
  END IF;

  UPDATE public.firm_link_docs
  SET status = 'settled', settle_mode = p_mode, settled_at = now(), settled_by = auth.uid(),
      seller_note = COALESCE(v_note, seller_note),
      return_id = NULLIF(v_ret->>'id', '')::uuid, writeoff_id = NULLIF(v_wo->>'id', '')::uuid
  WHERE id = p_doc_id;
  RETURN jsonb_build_object('status', 'settled', 'return', v_ret, 'writeoff', v_wo);
END;
$$;
