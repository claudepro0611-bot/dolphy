-- Firm links: a production firm (seller, A) and a retail firm (buyer, B) that
-- both use Dolphy are connected, so A's sale arrives in B as an incoming order.
--
-- Flow
--   1) A, on a production customer card, invites B by firm code (companies.slug)
--      -> firm_links 'pending'. B accepts on its suppliers page and picks (or
--      gets) the supplier card for A -> 'active'.
--   2) A posts a prod sale to that customer -> a deferred trigger copies it to
--      firm_link_docs/_lines ('sent'). A's stock and A's customer debt are
--      posted as usual by prod_create_sale (nothing changes there).
--   3) B opens the incoming order, corrects quantities (e.g. 7000 -> 6900),
--      maps every line to its own product (remembered in firm_link_items) and
--      accepts -> one retail stock_in with the supplier = A. Status 'accepted'
--      when everything was taken, 'diff' when less.
--   4) A decides on the difference: 'writeoff' = sale return of the difference
--      (back to stock, debt down) + write-off of the same quantity; 'restock' =
--      only the sale return (goods physically came back); 'dispute' = keep it
--      open with a note. -> 'settled' / 'disputed'.
--   A cannot cancel a sale whose linked order B has already accepted.
--
-- Security: the four tables are SELECT-only for clients (both sides of a link
-- can read it); every write goes through the SECURITY DEFINER RPCs below, and
-- each side only ever changes its own firm's data (B: stock_in, A: sale return
-- + write-off), always as the calling user, so permissions and periods apply.

-- ── Tables ───────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS public.firm_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seller_company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  buyer_company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  seller_customer_id uuid NOT NULL,
  buyer_supplier_id uuid NULL REFERENCES public.suppliers(id) ON DELETE SET NULL,
  seller_name text NOT NULL,
  buyer_name text NOT NULL,
  status text NOT NULL DEFAULT 'pending',
  created_by uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  responded_at timestamptz NULL,
  revoked_at timestamptz NULL,
  CONSTRAINT firm_links_status_check CHECK (status IN ('pending', 'active', 'rejected', 'revoked')),
  CONSTRAINT firm_links_not_self CHECK (seller_company_id <> buyer_company_id),
  CONSTRAINT firm_links_customer_fk FOREIGN KEY (seller_customer_id, seller_company_id)
    REFERENCES public.prod_customers (id, company_id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS firm_links_customer_live_key
  ON public.firm_links (seller_customer_id) WHERE status IN ('pending', 'active');
CREATE UNIQUE INDEX IF NOT EXISTS firm_links_supplier_live_key
  ON public.firm_links (buyer_supplier_id) WHERE status = 'active' AND buyer_supplier_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS firm_links_seller_idx ON public.firm_links (seller_company_id);
CREATE INDEX IF NOT EXISTS firm_links_buyer_idx ON public.firm_links (buyer_company_id);

-- Seller item -> buyer product, remembered per link.
CREATE TABLE IF NOT EXISTS public.firm_link_items (
  link_id uuid NOT NULL REFERENCES public.firm_links(id) ON DELETE CASCADE,
  seller_item_id uuid NOT NULL,
  buyer_product_id uuid NOT NULL REFERENCES public.products(id) ON DELETE CASCADE,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (link_id, seller_item_id)
);

CREATE TABLE IF NOT EXISTS public.firm_link_docs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  link_id uuid NOT NULL REFERENCES public.firm_links(id) ON DELETE CASCADE,
  seller_company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  buyer_company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  sale_id uuid NOT NULL,
  sale_number integer NOT NULL,
  doc_date timestamptz NOT NULL,
  total numeric(14,2) NOT NULL,
  status text NOT NULL DEFAULT 'sent',
  buyer_warehouse_id uuid NULL,
  buyer_note text NULL,
  seller_note text NULL,
  accepted_at timestamptz NULL,
  accepted_by uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  accepted_by_name text NULL,
  settled_at timestamptz NULL,
  settled_by uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  settle_mode text NULL,
  return_id uuid NULL,
  writeoff_id uuid NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT firm_link_docs_sale_key UNIQUE (sale_id),
  CONSTRAINT firm_link_docs_status_check CHECK (status IN ('sent', 'accepted', 'diff', 'disputed', 'settled', 'cancelled')),
  CONSTRAINT firm_link_docs_mode_check CHECK (settle_mode IS NULL OR settle_mode IN ('writeoff', 'restock'))
);
CREATE INDEX IF NOT EXISTS firm_link_docs_seller_idx ON public.firm_link_docs (seller_company_id, status);
CREATE INDEX IF NOT EXISTS firm_link_docs_buyer_idx ON public.firm_link_docs (buyer_company_id, status);

CREATE TABLE IF NOT EXISTS public.firm_link_doc_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  doc_id uuid NOT NULL REFERENCES public.firm_link_docs(id) ON DELETE CASCADE,
  sort_order integer NOT NULL DEFAULT 0,
  sale_item_id uuid NOT NULL,
  seller_item_id uuid NOT NULL,
  item_name text NOT NULL,
  unit text NOT NULL,
  sent_qty numeric(14,3) NOT NULL,
  price numeric(14,2) NOT NULL,
  accepted_qty numeric(14,3) NULL,
  buyer_product_id uuid NULL,
  reason text NULL,
  CONSTRAINT firm_link_doc_lines_qty_check CHECK (sent_qty > 0 AND (accepted_qty IS NULL OR (accepted_qty >= 0 AND accepted_qty <= sent_qty)))
);
CREATE INDEX IF NOT EXISTS firm_link_doc_lines_doc_idx ON public.firm_link_doc_lines (doc_id);

-- ── RLS: both sides read, nobody writes directly ─────────────────────────────

ALTER TABLE public.firm_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.firm_link_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.firm_link_docs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.firm_link_doc_lines ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS firm_links_read ON public.firm_links;
CREATE POLICY firm_links_read ON public.firm_links FOR SELECT TO authenticated
  USING (public.get_company_id() IN (seller_company_id, buyer_company_id));
DROP POLICY IF EXISTS firm_link_items_read ON public.firm_link_items;
CREATE POLICY firm_link_items_read ON public.firm_link_items FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.firm_links l WHERE l.id = link_id
                 AND public.get_company_id() IN (l.seller_company_id, l.buyer_company_id)));
DROP POLICY IF EXISTS firm_link_docs_read ON public.firm_link_docs;
CREATE POLICY firm_link_docs_read ON public.firm_link_docs FOR SELECT TO authenticated
  USING (public.get_company_id() IN (seller_company_id, buyer_company_id));
DROP POLICY IF EXISTS firm_link_doc_lines_read ON public.firm_link_doc_lines;
CREATE POLICY firm_link_doc_lines_read ON public.firm_link_doc_lines FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.firm_link_docs d WHERE d.id = doc_id
                 AND public.get_company_id() IN (d.seller_company_id, d.buyer_company_id)));

REVOKE INSERT, UPDATE, DELETE ON public.firm_links, public.firm_link_items, public.firm_link_docs, public.firm_link_doc_lines FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.firm_links, public.firm_link_items, public.firm_link_docs, public.firm_link_doc_lines TO authenticated;

-- ── Helpers ──────────────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.firm_link_require_admin()
RETURNS uuid
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company uuid := public.get_company_id();
  v_role text;
BEGIN
  IF v_company IS NULL THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  SELECT role INTO v_role FROM public.users WHERE id = auth.uid();
  IF COALESCE(v_role, '') NOT IN ('owner', 'admin') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  RETURN v_company;
END;
$$;
REVOKE ALL ON FUNCTION public.firm_link_require_admin() FROM PUBLIC, anon, authenticated;

-- ── 1) Invite (seller, production) ───────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.firm_link_invite(p_customer_id uuid, p_buyer_code text)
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
  IF NOT public.has_permission('prod_sales') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.prod_customers WHERE id = p_customer_id AND company_id = v_company) THEN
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
  IF EXISTS (SELECT 1 FROM public.firm_links WHERE seller_customer_id = p_customer_id AND status IN ('pending', 'active')) THEN
    RAISE EXCEPTION 'link_exists';
  END IF;
  SELECT name INTO v_seller_name FROM public.companies WHERE id = v_company;

  INSERT INTO public.firm_links (seller_company_id, buyer_company_id, seller_customer_id, seller_name, buyer_name, created_by)
  VALUES (v_company, v_buyer.id, p_customer_id, v_seller_name, v_buyer.name, auth.uid())
  RETURNING id INTO v_id;
  RETURN jsonb_build_object('id', v_id, 'buyer_name', v_buyer.name);
END;
$$;

-- ── 2) Respond to an invite (buyer, retail) ──────────────────────────────────
-- p_supplier_id NULL = use the supplier named like the seller firm, or create it.

CREATE OR REPLACE FUNCTION public.firm_link_respond(p_link_id uuid, p_accept boolean, p_supplier_id uuid DEFAULT NULL)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company uuid := public.firm_link_require_admin();
  v_link record;
  v_supplier uuid := p_supplier_id;
BEGIN
  IF NOT public.has_permission('yetkazuvchilar') THEN
    RAISE EXCEPTION 'forbidden';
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
  SET status = 'active', buyer_supplier_id = v_supplier, responded_at = now()
  WHERE id = p_link_id;
  RETURN v_supplier;
END;
$$;

-- ── 3) Revoke (either side) ──────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.firm_link_revoke(p_link_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company uuid := public.firm_link_require_admin();
BEGIN
  UPDATE public.firm_links SET status = 'revoked', revoked_at = now()
  WHERE id = p_link_id AND v_company IN (seller_company_id, buyer_company_id) AND status IN ('pending', 'active');
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not_found';
  END IF;
END;
$$;

-- ── 4) Sale -> incoming order (deferred: items exist at commit) ──────────────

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
  SELECT id, buyer_company_id INTO v_link FROM public.firm_links
  WHERE seller_company_id = NEW.company_id AND seller_customer_id = NEW.customer_id AND status = 'active';
  IF NOT FOUND OR EXISTS (SELECT 1 FROM public.firm_link_docs WHERE sale_id = NEW.id) THEN
    RETURN NULL;
  END IF;

  INSERT INTO public.firm_link_docs (link_id, seller_company_id, buyer_company_id, sale_id, sale_number, doc_date, total)
  VALUES (v_link.id, NEW.company_id, v_link.buyer_company_id, NEW.id, NEW.number, NEW.doc_date, NEW.total)
  RETURNING id INTO v_doc;

  INSERT INTO public.firm_link_doc_lines (doc_id, sort_order, sale_item_id, seller_item_id, item_name, unit, sent_qty, price, buyer_product_id)
  SELECT v_doc, si.sort_order, si.id, si.item_id, i.name, si.unit, si.qty,
         round(si.total / si.qty, 2), li.buyer_product_id
  FROM public.prod_sale_items si
  JOIN public.prod_items i ON i.id = si.item_id AND i.company_id = si.company_id
  LEFT JOIN public.firm_link_items li ON li.link_id = v_link.id AND li.seller_item_id = si.item_id
  WHERE si.sale_id = NEW.id AND si.company_id = NEW.company_id;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.firm_link_on_sale() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS firm_link_sale_ins ON public.prod_sales;
CREATE CONSTRAINT TRIGGER firm_link_sale_ins
  AFTER INSERT ON public.prod_sales
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.firm_link_on_sale();

-- Cancelling a sale: a not-yet-accepted order is withdrawn; an accepted one blocks it.
CREATE OR REPLACE FUNCTION public.firm_link_on_sale_cancel()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status AND NEW.status <> 'posted' THEN
    IF EXISTS (SELECT 1 FROM public.firm_link_docs WHERE sale_id = NEW.id AND status NOT IN ('sent', 'cancelled')) THEN
      RAISE EXCEPTION 'linked_doc_accepted';
    END IF;
    UPDATE public.firm_link_docs SET status = 'cancelled' WHERE sale_id = NEW.id AND status = 'sent';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.firm_link_on_sale_cancel() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS firm_link_sale_cancel ON public.prod_sales;
CREATE TRIGGER firm_link_sale_cancel
  AFTER UPDATE OF status ON public.prod_sales
  FOR EACH ROW EXECUTE FUNCTION public.firm_link_on_sale_cancel();

-- ── 5) Buyer accepts (with corrections) ──────────────────────────────────────
-- p_lines: [{ line_id, qty, product_id, reason }]; a line not listed = 0.
-- All quantities 0 = the whole order is refused.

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
  v_prod record;
  v_entries jsonb := '[]'::jsonb;
  v_diff boolean := false;
  v_user_name text;
  v_today date := (now() AT TIME ZONE 'Asia/Tashkent')::date;
BEGIN
  IF v_company IS NULL OR NOT public.has_permission('kirim') THEN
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
  SELECT name INTO v_supplier_name FROM public.suppliers WHERE id = v_link.buyer_supplier_id AND company_id = v_company;
  IF v_supplier_name IS NULL THEN
    RAISE EXCEPTION 'supplier_missing';
  END IF;

  FOR v_line IN SELECT * FROM public.firm_link_doc_lines WHERE doc_id = p_doc_id ORDER BY sort_order, id
  LOOP
    SELECT value INTO v_in FROM jsonb_array_elements(COALESCE(p_lines, '[]'::jsonb))
    WHERE value->>'line_id' = v_line.id::text LIMIT 1;
    v_qty := round(COALESCE(NULLIF(v_in->>'qty', '')::numeric, 0), 3);
    IF v_qty < 0 OR v_qty > v_line.sent_qty THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'qty';
    END IF;
    v_product := COALESCE(NULLIF(v_in->>'product_id', '')::uuid, v_line.buyer_product_id);
    IF v_qty < v_line.sent_qty THEN
      v_diff := true;
    END IF;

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
        'entry_type', 'purchase', 'date', v_today,
        'note', format('%s · sotuv #%s', v_link.seller_name, v_doc.sale_number)
      ));
    END IF;

    IF v_product IS NOT NULL THEN
      INSERT INTO public.firm_link_items (link_id, seller_item_id, buyer_product_id)
      VALUES (v_link.id, v_line.seller_item_id, v_product)
      ON CONFLICT (link_id, seller_item_id) DO UPDATE SET buyer_product_id = EXCLUDED.buyer_product_id, updated_at = now();
    END IF;

    UPDATE public.firm_link_doc_lines
    SET accepted_qty = v_qty, buyer_product_id = v_product, reason = NULLIF(btrim(COALESCE(v_in->>'reason', '')), '')
    WHERE id = v_line.id;
  END LOOP;

  IF jsonb_array_length(v_entries) > 0 THEN
    IF p_warehouse_id IS NULL THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'warehouse';
    END IF;
    PERFORM public.stock_in(v_entries);
  END IF;

  SELECT full_name INTO v_user_name FROM public.users WHERE id = auth.uid();
  UPDATE public.firm_link_docs
  SET status = CASE WHEN v_diff THEN 'diff' ELSE 'accepted' END,
      buyer_warehouse_id = p_warehouse_id, buyer_note = NULLIF(btrim(COALESCE(p_note, '')), ''),
      accepted_at = now(), accepted_by = auth.uid(), accepted_by_name = v_user_name
  WHERE id = p_doc_id;

  RETURN jsonb_build_object('status', CASE WHEN v_diff THEN 'diff' ELSE 'accepted' END, 'entries', jsonb_array_length(v_entries));
END;
$$;

-- ── 6) Seller settles the difference ─────────────────────────────────────────
-- p_mode: 'writeoff' (return + write-off), 'restock' (return only), 'dispute'.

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
  v_ret_items jsonb := '[]'::jsonb;
  v_wo_items jsonb := '[]'::jsonb;
  v_line record;
  v_ret jsonb;
  v_wo jsonb;
  v_note text := NULLIF(btrim(COALESCE(p_note, '')), '');
BEGIN
  IF v_company IS NULL OR NOT public.has_permission('prod_sales') THEN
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
  IF v_doc.status NOT IN ('diff', 'disputed') THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'not_diff';
  END IF;

  IF p_mode = 'dispute' THEN
    UPDATE public.firm_link_docs SET status = 'disputed', seller_note = COALESCE(v_note, seller_note) WHERE id = p_doc_id;
    RETURN jsonb_build_object('status', 'disputed');
  END IF;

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
      'reason', 'Hamkor qabul qilmadi',
      'note', COALESCE(v_note, format('Hamkor qabul qilmagan farq · sotuv #%s', v_doc.sale_number)),
      'items', v_ret_items));
  END IF;
  IF jsonb_array_length(v_wo_items) > 0 THEN
    v_wo := public.prod_create_writeoff(jsonb_build_object(
      'warehouse_id', v_wh, 'reason', 'other',
      'note', COALESCE(v_note, format('Hamkor qabul qilmagan farq · sotuv #%s', v_doc.sale_number)),
      'items', v_wo_items));
  END IF;

  UPDATE public.firm_link_docs
  SET status = 'settled', settle_mode = p_mode, settled_at = now(), settled_by = auth.uid(),
      seller_note = COALESCE(v_note, seller_note),
      return_id = NULLIF(v_ret->>'id', '')::uuid, writeoff_id = NULLIF(v_wo->>'id', '')::uuid
  WHERE id = p_doc_id;
  RETURN jsonb_build_object('status', 'settled', 'return', v_ret, 'writeoff', v_wo);
END;
$$;

REVOKE ALL ON FUNCTION public.firm_link_invite(uuid, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.firm_link_respond(uuid, boolean, uuid) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.firm_link_revoke(uuid) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.firm_link_accept_doc(uuid, uuid, jsonb, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.firm_link_settle(uuid, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.firm_link_invite(uuid, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.firm_link_respond(uuid, boolean, uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.firm_link_revoke(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.firm_link_accept_doc(uuid, uuid, jsonb, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.firm_link_settle(uuid, text, text) TO authenticated;
