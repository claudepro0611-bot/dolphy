-- 21.11.2026: prod_consume raises 'stock_expired' (DETAIL item id) instead of
-- 'insufficient_stock' when the automatic FEFO pick is short only because
-- some lots of the item in that warehouse are past their expiry date.
BEGIN;
CREATE OR REPLACE FUNCTION public.prod_consume(p_company_id uuid, p_warehouse_id uuid, p_item_id uuid, p_qty numeric, p_doc_type text, p_doc_id uuid, p_picks jsonb, p_hold_mode text, p_ctl jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_picks jsonb := p_picks;
  v_pick jsonb;
  v_lot_id uuid;
  v_q numeric;
  v_rem numeric;
  v_hold text;
  v_expiry date;
  v_rec record;
  v_ids uuid[] := '{}';
  v_qtys numeric[] := '{}';
  v_fefo_ids uuid[] := '{}';
  v_fefo_qtys numeric[] := '{}';
  v_sum numeric := 0;
  v_left numeric;
  v_take numeric;
  v_line_cost numeric;
  v_cost numeric := 0;
  v_fat_q numeric := 0;
  v_fat_s numeric := 0;
  v_pro_q numeric := 0;
  v_pro_s numeric := 0;
  v_lots jsonb := '[]'::jsonb;
  v_biz date;
  v_entity text;
  v_skip_expired boolean;
  v_set public.prod_control_settings%ROWTYPE;
  v_role text;
  v_deviation boolean := false;
  i integer;
BEGIN
  IF p_company_id IS NULL OR p_warehouse_id IS NULL OR p_item_id IS NULL
     OR p_doc_type IS NULL OR p_doc_id IS NULL
     OR p_qty IS NULL OR p_qty <= 0
     OR p_hold_mode IS NULL OR p_hold_mode NOT IN ('strict', 'pick', 'any') THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  IF p_ctl IS NOT NULL AND jsonb_typeof(p_ctl) = 'object' THEN
    v_biz := public.prod_jdate(p_ctl, 'biz_date');
    v_entity := public.prod_jtext(p_ctl, 'entity', 63);
  END IF;
  v_biz := COALESCE(v_biz, public.prod_biz_date(now()));
  v_entity := COALESCE(v_entity, 'unknown');
  v_skip_expired := p_hold_mode <> 'any';

  PERFORM public.prod_lock_stock(p_company_id, p_warehouse_id, ARRAY[p_item_id]);

  IF v_picks IS NOT NULL AND jsonb_typeof(v_picks) = 'null' THEN
    v_picks := NULL;
  END IF;
  IF v_picks IS NOT NULL THEN
    IF jsonb_typeof(v_picks) <> 'array' THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;
    IF jsonb_array_length(v_picks) = 0 THEN
      v_picks := NULL;
    ELSIF jsonb_array_length(v_picks) > 500 THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;
  END IF;

  -- FEFO plan (always computed: it is the plan for an automatic call and
  -- the reference for a manual one). 'any': free lots first, then held /
  -- blocked ones. Expired lots skipped unless 'any'.
  v_left := p_qty;
  FOR v_rec IN
    SELECT x.id, x.remaining
    FROM (
      SELECT l.id, l.expiry_date, l.received_at, l.lot_no, l.hold_status,
             l.opening_qty + COALESCE((
               SELECT sum(m.qty) FROM public.prod_stock_movements m
               WHERE m.lot_id = l.id AND m.company_id = l.company_id
             ), 0) AS remaining
      FROM public.prod_lots l
      WHERE l.company_id = p_company_id
        AND l.warehouse_id = p_warehouse_id
        AND l.item_id = p_item_id
    ) x
    WHERE x.remaining > 0
      AND (p_hold_mode = 'any' OR x.hold_status = 'free')
      AND (NOT v_skip_expired OR x.expiry_date IS NULL OR x.expiry_date >= v_biz)
      AND public.prod_biz_date(x.received_at) <= v_biz
    ORDER BY (x.hold_status <> 'free'), x.expiry_date NULLS LAST, x.received_at, length(x.lot_no), x.lot_no
  LOOP
    EXIT WHEN v_left <= 0;
    v_take := LEAST(v_left, v_rec.remaining);
    v_fefo_ids := v_fefo_ids || v_rec.id;
    v_fefo_qtys := v_fefo_qtys || v_take;
    v_left := v_left - v_take;
  END LOOP;

  IF v_picks IS NULL THEN
    IF v_left > 0 THEN
      -- 21.11: the shortage is only because lots expired -> say so (the
      -- stock page shows the qty, a bare insufficient_stock confused users).
      IF v_skip_expired AND EXISTS (
        SELECT 1 FROM public.prod_lots l
        WHERE l.company_id = p_company_id AND l.warehouse_id = p_warehouse_id AND l.item_id = p_item_id
          AND l.expiry_date IS NOT NULL AND l.expiry_date < v_biz
          AND public.prod_lot_remaining(p_company_id, l.id) > 0
      ) THEN
        RAISE EXCEPTION 'stock_expired' USING DETAIL = p_item_id::text;
      END IF;
      RAISE EXCEPTION 'insufficient_stock' USING DETAIL = p_item_id::text;
    END IF;
    v_ids := v_fefo_ids;
    v_qtys := v_fefo_qtys;
  ELSE
    -- Manual plan.
    v_set := public.prod_ctl_settings(p_company_id);
    v_role := public.prod_ctl_role();
    IF v_role IS NULL OR NOT (v_role = ANY (v_set.manual_lot_pick_roles)) THEN
      PERFORM public.prod_ctl_require(p_company_id, 'manual_pick', p_ctl, v_entity, p_doc_id,
        jsonb_build_object('item_id', p_item_id, 'role', v_role));
    END IF;

    FOR v_pick IN SELECT * FROM jsonb_array_elements(v_picks)
    LOOP
      v_lot_id := public.prod_juuid(v_pick, 'lot_id');
      v_q := public.prod_jnum(v_pick, 'qty', 3);
      IF v_lot_id IS NULL OR v_q IS NULL OR v_q <= 0 OR v_lot_id = ANY (v_ids) THEN
        RAISE EXCEPTION 'invalid_input';
      END IF;
      SELECT l.hold_status, l.expiry_date INTO v_hold, v_expiry
      FROM public.prod_lots l
      WHERE l.id = v_lot_id AND l.company_id = p_company_id
        AND l.warehouse_id = p_warehouse_id AND l.item_id = p_item_id;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'invalid_input';
      END IF;
      IF p_hold_mode = 'strict' AND v_hold <> 'free' THEN
        RAISE EXCEPTION 'invalid_input' USING DETAIL = 'lot_on_hold';
      END IF;
      -- Audit 20.11 (#11): no lot received after the document date.
      IF EXISTS (SELECT 1 FROM public.prod_lots l WHERE l.id = v_lot_id
                 AND public.prod_biz_date(l.received_at) > v_biz) THEN
        RAISE EXCEPTION 'invalid_input' USING DETAIL = 'lot_after_date';
      END IF;
      v_rem := public.prod_lot_remaining(p_company_id, v_lot_id);
      IF v_q > v_rem THEN
        RAISE EXCEPTION 'insufficient_stock' USING DETAIL = p_item_id::text;
      END IF;
      -- HARDENING (rule 5): strict mode never takes an expired lot by hand.
      IF p_hold_mode = 'strict' AND v_expiry IS NOT NULL AND v_expiry < v_biz THEN
        RAISE EXCEPTION 'invalid_input' USING DETAIL = 'lot_expired';
      END IF;
      IF v_skip_expired AND v_expiry IS NOT NULL AND v_expiry < v_biz THEN
        PERFORM public.prod_ctl_require(p_company_id, 'expired_lot', p_ctl, v_entity, p_doc_id,
          jsonb_build_object('item_id', p_item_id, 'lot_id', v_lot_id, 'expiry_date', v_expiry, 'qty', v_q));
      END IF;
      v_ids := v_ids || v_lot_id;
      v_qtys := v_qtys || v_q;
      v_sum := v_sum + v_q;
    END LOOP;
    IF v_sum <> p_qty THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;

    -- Deviation from FEFO: compared as sets of (lot, qty).
    v_deviation := v_left > 0 OR EXISTS (
      (SELECT a.id, a.q FROM unnest(v_ids, v_qtys) AS a(id, q)
       EXCEPT
       SELECT b.id, b.q FROM unnest(v_fefo_ids, v_fefo_qtys) AS b(id, q))
      UNION ALL
      (SELECT b.id, b.q FROM unnest(v_fefo_ids, v_fefo_qtys) AS b(id, q)
       EXCEPT
       SELECT a.id, a.q FROM unnest(v_ids, v_qtys) AS a(id, q))
    );
  END IF;

  -- Write the plan.
  FOR i IN 1 .. cardinality(v_ids)
  LOOP
    SELECT l.id, l.lot_no, l.unit_cost, l.fat_pct, l.protein_pct INTO v_rec
    FROM public.prod_lots l
    WHERE l.id = v_ids[i] AND l.company_id = p_company_id;

    INSERT INTO public.prod_stock_movements (
      company_id, warehouse_id, item_id, qty, unit_cost, doc_type, doc_id, is_reversal, created_by,
      fat_pct, protein_pct, lot_id
    ) VALUES (
      p_company_id, p_warehouse_id, p_item_id, -v_qtys[i], v_rec.unit_cost, p_doc_type, p_doc_id, false, auth.uid(),
      v_rec.fat_pct, v_rec.protein_pct, v_rec.id
    );

    v_line_cost := round(v_qtys[i] * v_rec.unit_cost, 2);
    v_cost := v_cost + v_line_cost;
    IF v_rec.fat_pct IS NOT NULL THEN
      v_fat_q := v_fat_q + v_qtys[i];
      v_fat_s := v_fat_s + v_qtys[i] * v_rec.fat_pct;
    END IF;
    IF v_rec.protein_pct IS NOT NULL THEN
      v_pro_q := v_pro_q + v_qtys[i];
      v_pro_s := v_pro_s + v_qtys[i] * v_rec.protein_pct;
    END IF;
    v_lots := v_lots || jsonb_build_array(jsonb_build_object(
      'lot_id', v_rec.id, 'lot_no', v_rec.lot_no, 'qty', v_qtys[i], 'unit_cost', v_rec.unit_cost
    ));
  END LOOP;

  IF v_cost >= 1e12 THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  RETURN jsonb_build_object(
    'qty', p_qty,
    'cost', v_cost,
    'fat_pct', CASE WHEN v_fat_q > 0 THEN round(v_fat_s / v_fat_q, 3) END,
    'protein_pct', CASE WHEN v_pro_q > 0 THEN round(v_pro_s / v_pro_q, 3) END,
    'lots', v_lots,
    'deviation', v_deviation
  );
END;
$function$;

COMMIT;
