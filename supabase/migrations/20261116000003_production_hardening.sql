-- 20261116000003_production_hardening.sql
--
-- Production: HARD server-side checks that apply REGARDLESS of
-- prod_control_settings.approvals_enabled (migration 20 made every
-- prod_ctl_require rule a no-op while the switch is off, which is the
-- default). Nothing here goes through prod_ctl_require: every rule below
-- raises 'invalid_input' USING DETAIL = '<code>' (the house style of
-- migrations 14 / 17) and cannot be overridden. The existing overridable
-- rules (conditional_price, milk_threshold, separation_loss / _fat,
-- processing_recovery, expired_lot for 'pick', receipt_no_supplier, ...)
-- stay untouched and still apply on top when approvals are on.
--
-- Rules (DETAIL codes):
--   1. Milk lab, decision 'conditional': price_per_kg_override NULL or <= 0
--      -> 'conditional_price_required'; override > the per-physical-kg price
--      that 'accepted' would give for the same lab values (same pricing_mode
--      formula as the accepted branch: round(round(credited * base, 2) /
--      net_kg, 2)) -> 'conditional_price_too_high'. The existing lower bound
--      (conditional_price_min_pct, overridable rule 'conditional_price') is
--      kept as is.
--   2. Milk lab, decisions 'accepted' / 'conditional':
--      fat_pct NULL -> 'lab_fat_required'; protein_pct NULL with
--      pricing_mode 'fat_protein' -> 'lab_protein_required';
--      antibiotic NULL / 'not_tested' -> 'antibiotic_required';
--      antibiotic 'positive' with 'conditional' -> 'antibiotic_positive'
--      ('accepted' + 'positive' keeps the older 'forbidden' DETAIL
--      'antibiotic', checked first); acidity given and > max_acidity (when
--      the setting is not NULL) -> 'acidity_too_high'.
--   3. Milk lab, 'accepted' / 'conditional': base price (supplier
--      milk_price_per_kg, else settings default_price_per_kg) NULL or 0 ->
--      'milk_price_missing'.
--   4. Separation: fat in = milk_qty * F / 100, F = weighted fat of the
--      consumed lots (prod_consume result) when EVERY consumed lot has a
--      fat_pct, else the milk_fat used by the document (client value, or
--      the lot value when the client sent none). fat out = cream_qty *
--      cream_fat / 100 + skim_qty * skim_fat / 100. fat out > fat in *
--      (1 + max(separation_fat_tolerance_pct, 5) / 100) ->
--      'separation_fat_balance'. Actual loss (milk - cream - skim) / milk
--      > 10 % -> 'separation_loss_too_high'.
--   5. prod_consume, hold mode 'strict': a MANUAL pick of an expired lot
--      (expiry_date < business date) -> 'lot_expired' (was the overridable
--      rule 'expired_lot', a no-op with approvals off). Mode 'pick' keeps
--      the overridable rule; mode 'any' (write-off, stock-count shortage)
--      still takes expired lots. The FEFO plan already skipped expired lots.
--   6. prod_cancel_document: the sale-only 'unit_changed' guard is extended
--      to every other doc type (receipt, production, processing,
--      separation, writeoff, transfer, opening_balance, stock_count,
--      price_correction, sale_return): any item with a stock movement of
--      this document (consumed or produced lots, is_reversal = false) and a
--      prod_unit_conversions row created after the document's first stock
--      movement -> 'unit_changed' (reversal would put old-unit quantities
--      back into new-unit lots). The movement time is used instead of the
--      header created_at: it is the same transaction for every doc type
--      except stock_count, where it is the posting time (the moment that
--      matters). The sale branch keeps its own unit snapshot check.
--   7. Processing: recovery (sum output qty * price) > consumed lot cost +
--      0.01 -> 'processing_recovery_exceeds_cost' (output lots are valued
--      at the output price, so this would create stock value from nothing).
--   8. prod_create_receipt (raw-material kirim): supplier_id NULL ->
--      'supplier_required'. Milk intake does NOT go through
--      prod_create_receipt (prod_milk_apply_lab inserts its receipt
--      directly with the intake supplier), so it is unaffected; no other
--      SQL function calls prod_create_receipt.
--
-- Functions replaced (CREATE OR REPLACE, same signatures, SECURITY
-- DEFINER, search_path, bodies copied from the latest definition and
-- changed minimally; every change is marked "-- HARDENING (rule N)"):
--   prod_milk_apply_lab(uuid, uuid, jsonb)   <- 20261110000017 (covers
--     prod_create_milk_intake inline lab, prod_record_milk_lab and
--     prod_amend_milk_lab, which all call it; they are not replaced)
--   prod_consume(9-arg)                      <- 20261110000017
--   prod_create_separation(jsonb)            <- 20261110000017
--   prod_create_processing(jsonb)            <- 20261110000017
--   prod_create_receipt(jsonb)               <- 20261110000018
--   prod_cancel_document(text, uuid)         <- 20261110000017
-- Grants: CREATE OR REPLACE keeps ACLs; the REVOKE / GRANT lines of the
-- source migrations (and 20261115000003 for the internal helpers) are
-- re-applied at the end.
--
-- Locks: unchanged. The new checks only read (prod_lots by id of lots this
-- transaction just consumed, prod_unit_conversions, prod_stock_movements of
-- the locked document) after the existing locks are taken; no new lock
-- and no new lock-order edge.
--
-- Destructive statements: none (no DDL on tables, no data change).
--
-- Client deploy: not required for safety (new errors map through
-- prodErrorKey -> productionErrors.<code>; older clients show the generic
-- invalid_input text). NOTE: the milk lab UI defaults antibiotic to
-- 'not_tested'; with rule 2 an accept / conditional decision now requires
-- the lab to select 'negative'.
--
-- Runs as one transaction (BEGIN/COMMIT) so a failure leaves nothing applied.

BEGIN;

-- ═══ prod_milk_apply_lab (internal, replaced, same signature) ════════════
-- Body copied from 20261110000017 (latest definition). Rules 1, 2, 3.
CREATE OR REPLACE FUNCTION public.prod_milk_apply_lab(p_company_id uuid, p_intake_id uuid, p_lab jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_in record;
  v_fat numeric;
  v_protein numeric;
  v_snf numeric;
  v_density numeric;
  v_acidity numeric;
  v_temperature numeric;
  v_antibiotic text;
  v_decision text;
  v_override numeric;
  v_decision_note text;
  v_volume numeric;
  v_mode text;
  v_base_fat numeric;
  v_base_protein numeric;
  v_default_price numeric;
  v_min_fat numeric;
  v_min_density numeric;
  v_max_acidity numeric;
  v_max_temp numeric;
  v_sup_active boolean;
  v_sup_name text;
  v_sup_price numeric;
  v_item_active boolean;
  v_pricing_mode text := NULL;
  v_base_price numeric := NULL;
  v_credited numeric := NULL;
  v_price numeric := NULL;
  v_amount numeric := 0;
  v_receipt_id uuid := NULL;
  v_receipt_no integer;
  v_user_name text;
  v_set public.prod_control_settings%ROWTYPE;
  v_cond_base numeric;
  v_acc_credited numeric;  -- HARDENING (rule 1)
  v_acc_price numeric;     -- HARDENING (rule 1)
BEGIN
  IF p_company_id IS NULL OR p_intake_id IS NULL
     OR p_lab IS NULL OR jsonb_typeof(p_lab) <> 'object' THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  SELECT * INTO v_in
  FROM public.prod_milk_intakes
  WHERE id = p_intake_id AND company_id = p_company_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not_found';
  END IF;
  IF v_in.status = 'cancelled' THEN
    RAISE EXCEPTION 'already_cancelled';
  END IF;
  IF v_in.status <> 'weighed' THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  v_fat := public.prod_jnum(p_lab, 'fat_pct', 3);
  v_protein := public.prod_jnum(p_lab, 'protein_pct', 3);
  v_snf := public.prod_jnum(p_lab, 'snf_pct', 3);
  v_density := public.prod_jnum(p_lab, 'density', 4);
  v_acidity := public.prod_jnum(p_lab, 'acidity', 1);
  v_temperature := public.prod_jnum(p_lab, 'temperature', 1);
  v_antibiotic := public.prod_jtext(p_lab, 'antibiotic', 20);
  v_decision := public.prod_jtext(p_lab, 'decision', 20);
  v_override := public.prod_jnum(p_lab, 'price_per_kg_override', 2);
  v_decision_note := public.prod_jtext(p_lab, 'decision_note', 500);

  IF (v_fat IS NOT NULL AND v_fat NOT BETWEEN 0 AND 100)
     OR (v_protein IS NOT NULL AND v_protein NOT BETWEEN 0 AND 100)
     OR (v_snf IS NOT NULL AND v_snf NOT BETWEEN 0 AND 100)
     OR (v_density IS NOT NULL AND v_density NOT BETWEEN 0.5 AND 2)
     OR (v_acidity IS NOT NULL AND v_acidity NOT BETWEEN 0 AND 999.9)
     OR (v_temperature IS NOT NULL AND v_temperature NOT BETWEEN -100 AND 100)
     OR (v_antibiotic IS NOT NULL AND v_antibiotic NOT IN ('negative', 'positive', 'not_tested'))
     OR v_decision IS NULL OR v_decision NOT IN ('accepted', 'conditional', 'rejected') THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  v_density := COALESCE(v_density, v_in.density);
  v_volume := CASE WHEN v_density IS NOT NULL THEN round(v_in.net_kg / v_density, 3) ELSE v_in.volume_l END;

  -- Controls (before any write).
  PERFORM public.prod_assert_date(p_company_id, public.prod_biz_date(v_in.intake_date), 'create',
                                  p_lab, 'prod_milk_intakes', p_intake_id);

  v_set := public.prod_ctl_settings(p_company_id);
  IF v_set.lab_must_differ AND v_in.created_by IS NOT NULL AND v_in.created_by = auth.uid() THEN
    PERFORM public.prod_ctl_require(p_company_id, 'lab_same_user', p_lab, 'prod_milk_intakes', p_intake_id,
      jsonb_build_object('weighed_by', v_in.created_by, 'decision', v_decision));
  END IF;

  IF v_decision = 'accepted' AND v_antibiotic = 'positive' THEN
    RAISE EXCEPTION 'forbidden' USING DETAIL = 'antibiotic';
  END IF;

  SELECT pricing_mode, base_fat, base_protein, default_price_per_kg,
         min_fat, min_density, max_acidity, max_temperature
  INTO v_mode, v_base_fat, v_base_protein, v_default_price,
       v_min_fat, v_min_density, v_max_acidity, v_max_temp
  FROM public.prod_milk_settings
  WHERE company_id = p_company_id;
  IF NOT FOUND THEN
    v_mode := 'fat';
    v_base_fat := 3.4;
    v_base_protein := 3.0;
    v_default_price := 0;
    v_min_fat := 2.8;
    v_min_density := 1.027;
    v_max_acidity := 19;
    v_max_temp := 10;
  END IF;

  -- HARDENING (rule 2): lab values required to put milk into stock.
  IF v_decision IN ('accepted', 'conditional') THEN
    IF v_fat IS NULL THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'lab_fat_required';
    END IF;
    IF v_mode = 'fat_protein' AND v_protein IS NULL THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'lab_protein_required';
    END IF;
    IF v_antibiotic = 'positive' THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'antibiotic_positive';
    END IF;
    IF v_antibiotic IS DISTINCT FROM 'negative' THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'antibiotic_required';
    END IF;
    IF v_acidity IS NOT NULL AND v_max_acidity IS NOT NULL AND v_acidity > v_max_acidity THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'acidity_too_high';
    END IF;
  END IF;

  IF v_decision = 'accepted' AND (
       (v_acidity IS NOT NULL AND v_acidity > v_max_acidity)
    OR (v_fat IS NOT NULL AND v_fat < v_min_fat)
    OR (v_density IS NOT NULL AND v_density < v_min_density)
    OR (v_temperature IS NOT NULL AND v_temperature > v_max_temp)
  ) THEN
    PERFORM public.prod_ctl_require(p_company_id, 'milk_threshold', p_lab, 'prod_milk_intakes', p_intake_id,
      jsonb_build_object('fat_pct', v_fat, 'density', v_density, 'acidity', v_acidity, 'temperature', v_temperature,
                         'min_fat', v_min_fat, 'min_density', v_min_density, 'max_acidity', v_max_acidity,
                         'max_temperature', v_max_temp));
  END IF;

  IF v_decision IN ('accepted', 'conditional') THEN
    SELECT s.is_active, s.name, s.milk_price_per_kg
    INTO v_sup_active, v_sup_name, v_sup_price
    FROM public.prod_suppliers s
    WHERE s.id = v_in.supplier_id AND s.company_id = p_company_id
    FOR SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'not_found';
    END IF;
    IF NOT v_sup_active THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;

    PERFORM public.prod_require_warehouse(p_company_id, v_in.warehouse_id);

    SELECT is_active INTO v_item_active
    FROM public.prod_items
    WHERE id = v_in.item_id AND company_id = p_company_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'not_found';
    END IF;
    IF NOT v_item_active THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;

    IF v_decision = 'accepted' THEN
      v_pricing_mode := v_mode;
      v_base_price := COALESCE(v_sup_price, v_default_price);
      -- HARDENING (rule 3)
      IF v_base_price IS NULL OR v_base_price <= 0 THEN
        RAISE EXCEPTION 'invalid_input' USING DETAIL = 'milk_price_missing';
      END IF;

      IF v_mode = 'flat' THEN
        v_credited := v_in.net_kg;
      ELSIF v_mode = 'fat' THEN
        IF v_fat IS NULL THEN
          RAISE EXCEPTION 'invalid_input';
        END IF;
        v_credited := round(v_in.net_kg * v_fat / v_base_fat, 3);
      ELSE
        IF v_fat IS NULL OR v_protein IS NULL THEN
          RAISE EXCEPTION 'invalid_input';
        END IF;
        v_credited := round(v_in.net_kg * ((v_fat / v_base_fat) + (v_protein / v_base_protein)) / 2, 3);
      END IF;

      IF v_credited >= 1e11 THEN
        RAISE EXCEPTION 'invalid_input';
      END IF;
      v_amount := round(v_credited * v_base_price, 2);
      IF v_amount >= 1e12 THEN
        RAISE EXCEPTION 'invalid_input';
      END IF;
      v_price := round(v_amount / v_in.net_kg, 2);
      IF v_price >= 1e12 THEN
        RAISE EXCEPTION 'invalid_input';
      END IF;
    ELSE
      -- HARDENING (rule 1): was "v_override < 0 -> invalid_input".
      IF v_override IS NULL OR v_override <= 0 THEN
        RAISE EXCEPTION 'invalid_input' USING DETAIL = 'conditional_price_required';
      END IF;
      v_cond_base := COALESCE(v_sup_price, v_default_price, 0);
      -- HARDENING (rule 3)
      IF v_cond_base <= 0 THEN
        RAISE EXCEPTION 'invalid_input' USING DETAIL = 'milk_price_missing';
      END IF;
      -- HARDENING (rule 1): cap = the per-physical-kg price 'accepted' would
      -- give for the same lab values (same formulas as the accepted branch;
      -- fat / protein are guaranteed by rule 2).
      IF v_mode = 'flat' THEN
        v_acc_credited := v_in.net_kg;
      ELSIF v_mode = 'fat' THEN
        v_acc_credited := round(v_in.net_kg * v_fat / v_base_fat, 3);
      ELSE
        v_acc_credited := round(v_in.net_kg * ((v_fat / v_base_fat) + (v_protein / v_base_protein)) / 2, 3);
      END IF;
      v_acc_price := round(round(v_acc_credited * v_cond_base, 2) / v_in.net_kg, 2);
      IF v_override > v_acc_price THEN
        RAISE EXCEPTION 'invalid_input' USING DETAIL = 'conditional_price_too_high';
      END IF;
      IF v_override > v_cond_base OR v_override < round(v_cond_base * v_set.conditional_price_min_pct / 100, 2) THEN
        PERFORM public.prod_ctl_require(p_company_id, 'conditional_price', p_lab, 'prod_milk_intakes', p_intake_id,
          jsonb_build_object('price_per_kg', v_override, 'base_price', v_cond_base,
                             'min_pct', v_set.conditional_price_min_pct));
      END IF;
      v_credited := v_in.net_kg;
      v_price := v_override;
      v_amount := round(v_in.net_kg * v_override, 2);
      IF v_amount >= 1e12 THEN
        RAISE EXCEPTION 'invalid_input';
      END IF;
    END IF;

    PERFORM public.prod_lock_items_share(p_company_id, ARRAY[v_in.item_id]);

    PERFORM pg_advisory_xact_lock(hashtextextended('prod_receipt_no:' || p_company_id::text, 0));
    SELECT COALESCE(max(number), 0) + 1 INTO v_receipt_no
    FROM public.prod_receipts WHERE company_id = p_company_id;

    SELECT full_name INTO v_user_name FROM public.users WHERE id = auth.uid();

    INSERT INTO public.prod_receipts (
      company_id, number, doc_date, warehouse_id, supplier_id, supplier_name, note, total,
      status, created_by, created_by_name
    ) VALUES (
      p_company_id, v_receipt_no, v_in.intake_date, v_in.warehouse_id, v_in.supplier_id, v_sup_name,
      'Sut qabuli #' || v_in.number::text, v_amount,
      'posted', auth.uid(), v_user_name
    )
    RETURNING id INTO v_receipt_id;

    INSERT INTO public.prod_receipt_items (company_id, receipt_id, item_id, qty, price, total)
    VALUES (p_company_id, v_receipt_id, v_in.item_id, v_in.net_kg, v_price, v_amount);

    PERFORM public.prod_add_lot(
      p_company_id, v_in.warehouse_id, v_in.item_id, v_in.net_kg, v_price,
      v_fat, v_protein, v_in.supplier_id, 'receipt', v_receipt_id, NULL,
      public.prod_lot_expiry(p_company_id, v_in.item_id, v_in.intake_date),
      v_in.intake_date, NULL
    );
  ELSE
    SELECT full_name INTO v_user_name FROM public.users WHERE id = auth.uid();
  END IF;

  UPDATE public.prod_milk_intakes
  SET fat_pct = v_fat,
      protein_pct = v_protein,
      snf_pct = v_snf,
      density = v_density,
      volume_l = v_volume,
      acidity = v_acidity,
      temperature = v_temperature,
      antibiotic = v_antibiotic,
      status = v_decision,
      pricing_mode = v_pricing_mode,
      base_price_per_kg = v_base_price,
      credited_kg = v_credited,
      price_per_kg = v_price,
      amount = v_amount,
      receipt_id = v_receipt_id,
      decision_note = v_decision_note,
      lab_by = auth.uid(),
      lab_by_name = v_user_name,
      lab_at = now()
  WHERE id = p_intake_id AND company_id = p_company_id;

  RETURN jsonb_build_object(
    'status', v_decision,
    'credited_kg', v_credited,
    'price_per_kg', v_price,
    'amount', v_amount,
    'receipt_id', v_receipt_id
  );
END;
$$;

-- ═══ prod_consume 9-arg (internal, replaced, same signature) ═════════════
-- Body copied from 20261110000017 (latest definition). Rule 5. The 8-arg
-- and 7-arg wrappers delegate to this one and are not replaced.
CREATE OR REPLACE FUNCTION public.prod_consume(
  p_company_id uuid, p_warehouse_id uuid, p_item_id uuid, p_qty numeric,
  p_doc_type text, p_doc_id uuid, p_picks jsonb, p_hold_mode text, p_ctl jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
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
$$;

-- ═══ prod_create_separation (replaced, same signature) ═══════════════════
-- Body copied from 20261110000017 (latest definition). Rule 4, checked on
-- the FINAL quantities before the overridable rule-2 block of migration 17.
CREATE OR REPLACE FUNCTION public.prod_create_separation(p_data jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid;
  v_user_name text;
  v_wh uuid;
  v_out_wh uuid;
  v_milk uuid;
  v_cream uuid;
  v_skim uuid;
  v_milk_qty numeric;
  v_milk_fat numeric;
  v_cream_fat numeric;
  v_skim_fat numeric;
  v_loss_pct numeric;
  v_loss numeric;
  v_net numeric;
  v_cream_calc numeric;
  v_skim_calc numeric;
  v_cream_qty numeric;
  v_skim_qty numeric;
  v_method text;
  v_skim_price numeric;
  v_cream_ref numeric;
  v_skim_ref numeric;
  v_res jsonb;
  v_milk_cost numeric;
  v_cream_total numeric;
  v_skim_total numeric;
  v_w_cream numeric;
  v_w_skim numeric;
  v_cream_cost numeric;
  v_skim_cost numeric;
  v_note text;
  v_date timestamptz;
  v_biz date;
  v_number integer;
  v_id uuid;
  v_ok boolean;
  v_set public.prod_control_settings%ROWTYPE;
  v_actual_loss_pct numeric;
  v_check_fat numeric;
  v_fat_in numeric;
  v_fat_out numeric;
  v_ctl jsonb;
  v_hard_any_null boolean;  -- HARDENING (rule 4)
  v_hard_fat numeric;       -- HARDENING (rule 4)
  v_hard_fat_in numeric;    -- HARDENING (rule 4)
  v_hard_fat_out numeric;   -- HARDENING (rule 4)
BEGIN
  PERFORM public.assert_business_type('production');
  IF NOT public.has_permission('prod_production') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  IF p_data IS NULL OR jsonb_typeof(p_data) <> 'object' THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  v_wh := public.prod_juuid(p_data, 'warehouse_id');
  v_out_wh := COALESCE(public.prod_juuid(p_data, 'output_warehouse_id'), v_wh);
  v_milk := public.prod_juuid(p_data, 'milk_item_id');
  v_cream := public.prod_juuid(p_data, 'cream_item_id');
  v_skim := public.prod_juuid(p_data, 'skim_item_id');
  v_milk_qty := public.prod_jnum(p_data, 'milk_qty', 3);
  v_milk_fat := public.prod_jnum(p_data, 'milk_fat', 3);
  v_cream_fat := public.prod_jnum(p_data, 'cream_fat', 3);
  v_skim_fat := COALESCE(public.prod_jnum(p_data, 'skim_fat', 3), 0.05);
  v_loss_pct := COALESCE(public.prod_jnum(p_data, 'loss_pct', 3), 0);
  v_method := COALESCE(NULLIF(public.prod_jtext(p_data, 'allocation_method', 20), ''), 'skim_price');
  v_skim_price := public.prod_jnum(p_data, 'skim_price', 2);
  v_cream_ref := public.prod_jnum(p_data, 'cream_ref_price', 2);
  v_skim_ref := public.prod_jnum(p_data, 'skim_ref_price', 2);
  v_note := NULLIF(btrim(COALESCE(public.prod_jtext(p_data, 'note', 500), '')), '');
  v_date := COALESCE(public.prod_jts(p_data, 'doc_date'), now());
  v_biz := public.prod_biz_date(v_date);
  v_id := gen_random_uuid();
  v_ctl := public.prod_ctl_ctx(p_data, v_biz, 'prod_separations');

  IF v_milk IS NULL OR v_cream IS NULL OR v_skim IS NULL
     OR v_milk = v_cream OR v_milk = v_skim OR v_cream = v_skim
     OR v_milk_qty IS NULL OR v_milk_qty <= 0
     OR v_cream_fat IS NULL OR v_loss_pct < 0 OR v_loss_pct > 10
     OR v_method NOT IN ('skim_price', 'value', 'fat')
     OR (v_note IS NOT NULL AND char_length(v_note) > 500) THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  PERFORM public.prod_require_warehouse(v_company_id, v_wh);
  PERFORM public.prod_require_warehouse(v_company_id, v_out_wh);

  IF NOT EXISTS (SELECT 1 FROM public.prod_items WHERE id = v_milk AND company_id = v_company_id) THEN
    RAISE EXCEPTION 'not_found';
  END IF;
  SELECT bool_and(is_active) INTO v_ok FROM public.prod_items
  WHERE company_id = v_company_id AND id IN (v_cream, v_skim);
  IF (SELECT count(*) FROM public.prod_items WHERE company_id = v_company_id AND id IN (v_cream, v_skim)) <> 2 THEN
    RAISE EXCEPTION 'not_found';
  END IF;
  IF NOT v_ok THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  PERFORM public.prod_assert_date(v_company_id, v_biz, 'create', p_data, 'prod_separations', v_id);

  PERFORM public.prod_lock_items_share(v_company_id, ARRAY[v_cream, v_skim]);

  -- Stock lock, then consume the milk lots (FEFO or picked).
  PERFORM public.prod_lock_stock(v_company_id, v_wh, ARRAY[v_milk]);
  v_res := public.prod_consume(v_company_id, v_wh, v_milk, v_milk_qty, 'separation', v_id,
                               p_data->'milk_lots', 'strict', v_ctl);

  IF v_milk_fat IS NULL THEN
    v_milk_fat := (v_res->>'fat_pct')::numeric;
  END IF;
  IF v_milk_fat IS NULL OR NOT (v_skim_fat >= 0 AND v_skim_fat < v_milk_fat AND v_milk_fat < v_cream_fat AND v_cream_fat <= 90) THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;
  v_milk_fat := round(v_milk_fat, 3);

  -- Fat balance
  v_loss := round(v_milk_qty * v_loss_pct / 100, 3);
  v_net := v_milk_qty - v_loss;
  v_cream_calc := round(v_net * (v_milk_fat - v_skim_fat) / (v_cream_fat - v_skim_fat), 3);
  v_skim_calc := v_net - v_cream_calc;

  v_cream_qty := COALESCE(public.prod_jnum(p_data, 'cream_qty', 3), v_cream_calc);
  v_skim_qty := COALESCE(public.prod_jnum(p_data, 'skim_qty', 3), v_skim_calc);
  IF v_cream_qty <= 0 OR v_skim_qty <= 0 OR v_cream_qty + v_skim_qty > v_milk_qty THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;
  v_loss := v_milk_qty - v_cream_qty - v_skim_qty;

  -- Rule 2: loss and fat balance on the FINAL quantities.
  v_set := public.prod_ctl_settings(v_company_id);

  -- HARDENING (rule 4): non-overridable fat balance and loss cap.
  SELECT bool_or(l.fat_pct IS NULL) INTO v_hard_any_null
  FROM jsonb_array_elements(COALESCE(v_res->'lots', '[]'::jsonb)) AS e(lot)
  JOIN public.prod_lots l
    ON l.id = (e.lot->>'lot_id')::uuid AND l.company_id = v_company_id;
  v_hard_fat := CASE
    WHEN COALESCE(v_hard_any_null, true) OR (v_res->>'fat_pct') IS NULL THEN v_milk_fat
    ELSE (v_res->>'fat_pct')::numeric
  END;
  v_hard_fat_in := v_milk_qty * v_hard_fat / 100;
  v_hard_fat_out := v_cream_qty * v_cream_fat / 100 + v_skim_qty * v_skim_fat / 100;
  IF v_hard_fat_out > v_hard_fat_in * (1 + GREATEST(v_set.separation_fat_tolerance_pct, 5) / 100) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'separation_fat_balance';
  END IF;
  IF v_loss / v_milk_qty > 0.10 THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'separation_loss_too_high';
  END IF;

  v_actual_loss_pct := round(v_loss / v_milk_qty * 100, 3);
  IF v_actual_loss_pct > v_set.separation_loss_max_pct THEN
    PERFORM public.prod_ctl_require(v_company_id, 'separation_loss', p_data, 'prod_separations', v_id,
      jsonb_build_object('loss_qty', v_loss, 'loss_pct', v_actual_loss_pct,
                         'max_pct', v_set.separation_loss_max_pct));
  END IF;
  v_check_fat := COALESCE((v_res->>'fat_pct')::numeric, v_milk_fat);
  v_fat_in := v_milk_qty * v_check_fat / 100;
  v_fat_out := v_cream_qty * v_cream_fat / 100 + v_skim_qty * v_skim_fat / 100;
  IF v_fat_out > v_fat_in * (1 + v_set.separation_fat_tolerance_pct / 100)
     OR v_fat_out < v_fat_in * (1 - v_set.separation_fat_tolerance_pct / 100 - v_loss / v_milk_qty) THEN
    PERFORM public.prod_ctl_require(v_company_id, 'separation_fat', p_data, 'prod_separations', v_id,
      jsonb_build_object('fat_in_kg', round(v_fat_in, 3), 'fat_out_kg', round(v_fat_out, 3),
                         'milk_fat', v_check_fat, 'tolerance_pct', v_set.separation_fat_tolerance_pct));
  END IF;

  -- Cost allocation of the exact milk lot cost
  v_milk_cost := (v_res->>'cost')::numeric;
  IF v_method = 'skim_price' THEN
    IF v_skim_price IS NULL OR v_skim_price < 0 THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;
    v_skim_total := round(v_skim_qty * v_skim_price, 2);
    IF v_skim_total > v_milk_cost THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;
    v_cream_total := v_milk_cost - v_skim_total;
  ELSE
    IF v_method = 'value' THEN
      IF v_cream_ref IS NULL OR v_skim_ref IS NULL OR v_cream_ref <= 0 OR v_skim_ref <= 0 THEN
        RAISE EXCEPTION 'invalid_input';
      END IF;
      v_w_cream := v_cream_qty * v_cream_ref;
      v_w_skim := v_skim_qty * v_skim_ref;
    ELSE
      v_w_cream := v_cream_qty * v_cream_fat;
      v_w_skim := v_skim_qty * v_skim_fat;
    END IF;
    IF v_w_cream + v_w_skim <= 0 THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;
    v_cream_total := round(v_milk_cost * v_w_cream / (v_w_cream + v_w_skim), 2);
    v_skim_total := v_milk_cost - v_cream_total;
  END IF;
  v_cream_cost := round(v_cream_total / v_cream_qty, 2);
  v_skim_cost := round(v_skim_total / v_skim_qty, 2);

  PERFORM pg_advisory_xact_lock(hashtextextended('prod_separation_no:' || v_company_id::text, 0));
  SELECT COALESCE(max(number), 0) + 1 INTO v_number
  FROM public.prod_separations WHERE company_id = v_company_id;
  SELECT full_name INTO v_user_name FROM public.users WHERE id = auth.uid();

  INSERT INTO public.prod_separations (
    id, company_id, number, doc_date, warehouse_id, output_warehouse_id, milk_item_id, cream_item_id, skim_item_id,
    milk_qty, milk_fat, cream_fat, skim_fat, loss_pct, cream_qty_calc, skim_qty_calc, cream_qty, skim_qty, loss_qty,
    allocation_method, skim_price, cream_ref_price, skim_ref_price, milk_cost, cream_unit_cost, skim_unit_cost,
    note, status, created_by, created_by_name, lot_pick_deviation
  ) VALUES (
    v_id, v_company_id, v_number, v_date, v_wh, v_out_wh, v_milk, v_cream, v_skim,
    v_milk_qty, v_milk_fat, v_cream_fat, v_skim_fat, v_loss_pct, v_cream_calc, v_skim_calc, v_cream_qty, v_skim_qty, v_loss,
    v_method,
    CASE WHEN v_method = 'skim_price' THEN v_skim_price END,
    CASE WHEN v_method = 'value' THEN v_cream_ref END,
    CASE WHEN v_method = 'value' THEN v_skim_ref END,
    v_milk_cost, v_cream_cost, v_skim_cost,
    v_note, 'posted', auth.uid(), v_user_name, COALESCE((v_res->>'deviation')::boolean, false)
  );

  PERFORM public.prod_add_lot(
    v_company_id, v_out_wh, v_cream, v_cream_qty, v_cream_cost,
    v_cream_fat, NULL, NULL, 'separation', v_id, NULL,
    public.prod_lot_expiry(v_company_id, v_cream, v_date), v_date, NULL
  );
  PERFORM public.prod_add_lot(
    v_company_id, v_out_wh, v_skim, v_skim_qty, v_skim_cost,
    v_skim_fat, NULL, NULL, 'separation', v_id, NULL,
    public.prod_lot_expiry(v_company_id, v_skim, v_date), v_date, NULL
  );

  RETURN jsonb_build_object(
    'id', v_id, 'number', v_number, 'cream_qty', v_cream_qty, 'skim_qty', v_skim_qty, 'loss_qty', v_loss,
    'cream_unit_cost', v_cream_cost, 'skim_unit_cost', v_skim_cost
  );
END;
$$;

-- ═══ prod_create_processing (replaced, same signature) ═══════════════════
-- Body copied from 20261110000017 (latest definition). Rule 7, checked
-- once the exact consumed lot cost is known, before the overridable rule 3.
CREATE OR REPLACE FUNCTION public.prod_create_processing(p_data jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid;
  v_user_name text;
  v_doc_date timestamptz;
  v_biz date;
  v_warehouse_id uuid;
  v_output_warehouse_id uuid;
  v_source_item_id uuid;
  v_source_qty numeric;
  v_note text;
  v_line jsonb;
  v_item_ids uuid[] := '{}';
  v_qtys numeric[] := '{}';
  v_prices numeric[] := '{}';
  v_item_id uuid;
  v_qty numeric;
  v_price numeric;
  v_line_total numeric;
  v_res jsonb;
  v_source_unit_cost numeric;
  v_processing_cost numeric;
  v_recovery numeric := 0;
  v_profit numeric;
  v_set public.prod_control_settings%ROWTYPE;
  v_ctl jsonb;
  v_id uuid;
  v_number integer;
  i integer;
BEGIN
  PERFORM public.assert_business_type('production');
  IF NOT public.has_permission('prod_processing') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  IF p_data IS NULL OR jsonb_typeof(p_data) <> 'object' THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  v_doc_date := COALESCE(public.prod_jts(p_data, 'doc_date'), now());
  v_biz := public.prod_biz_date(v_doc_date);
  v_warehouse_id := public.prod_juuid(p_data, 'warehouse_id');
  v_output_warehouse_id := public.prod_juuid(p_data, 'output_warehouse_id');
  v_source_item_id := public.prod_juuid(p_data, 'source_item_id');
  v_source_qty := public.prod_jnum(p_data, 'source_qty', 3);
  v_note := public.prod_jtext(p_data, 'note', 500);
  v_id := gen_random_uuid();
  v_ctl := public.prod_ctl_ctx(p_data, v_biz, 'prod_processings');

  IF v_source_item_id IS NULL OR v_source_qty IS NULL OR v_source_qty <= 0 THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  PERFORM public.prod_require_warehouse(v_company_id, v_warehouse_id);

  v_output_warehouse_id := COALESCE(v_output_warehouse_id, v_warehouse_id);
  IF NOT EXISTS (
    SELECT 1 FROM public.prod_warehouses
    WHERE id = v_output_warehouse_id AND company_id = v_company_id AND is_active
  ) THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.prod_items
                 WHERE id = v_source_item_id AND company_id = v_company_id) THEN
    RAISE EXCEPTION 'not_found';
  END IF;

  IF jsonb_typeof(p_data->'outputs') IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;
  IF jsonb_array_length(p_data->'outputs') NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  FOR v_line IN SELECT * FROM jsonb_array_elements(p_data->'outputs')
  LOOP
    v_item_id := public.prod_juuid(v_line, 'item_id');
    v_qty := public.prod_jnum(v_line, 'qty', 3);
    v_price := public.prod_jnum(v_line, 'price', 2);
    IF v_item_id IS NULL OR v_qty IS NULL OR v_qty <= 0
       OR v_price IS NULL OR v_price < 0
       OR v_item_id = v_source_item_id
       OR v_item_id = ANY (v_item_ids) THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;
    v_line_total := round(v_qty * v_price, 2);
    v_recovery := v_recovery + v_line_total;
    IF v_line_total >= 1e12 OR v_recovery >= 1e12 THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;
    v_item_ids := v_item_ids || v_item_id;
    v_qtys := v_qtys || v_qty;
    v_prices := v_prices || v_price;
  END LOOP;

  IF (SELECT count(*) FROM public.prod_items
      WHERE company_id = v_company_id AND id = ANY (v_item_ids)) <> cardinality(v_item_ids) THEN
    RAISE EXCEPTION 'not_found';
  END IF;
  IF EXISTS (SELECT 1 FROM public.prod_items
             WHERE company_id = v_company_id AND id = ANY (v_item_ids) AND NOT is_active) THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  PERFORM public.prod_assert_date(v_company_id, v_biz, 'create', p_data, 'prod_processings', v_id);

  PERFORM public.prod_lock_items_share(v_company_id, v_item_ids);

  PERFORM public.prod_lock_stock(v_company_id, v_warehouse_id, ARRAY[v_source_item_id]);

  v_res := public.prod_consume(v_company_id, v_warehouse_id, v_source_item_id, v_source_qty,
                               'processing', v_id, p_data->'source_lots', 'strict', v_ctl);
  v_processing_cost := (v_res->>'cost')::numeric;
  v_source_unit_cost := round(v_processing_cost / v_source_qty, 2);
  v_profit := v_recovery - v_processing_cost;

  -- HARDENING (rule 7): outputs may not be valued above the consumed cost.
  IF v_recovery > v_processing_cost + 0.01 THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'processing_recovery_exceeds_cost';
  END IF;

  -- Rule 3: recovery value.
  v_set := public.prod_ctl_settings(v_company_id);
  IF 0 = ANY (v_prices)
     OR v_recovery < round(v_processing_cost * v_set.processing_min_recovery_pct / 100, 2) THEN
    PERFORM public.prod_ctl_require(v_company_id, 'processing_recovery', p_data, 'prod_processings', v_id,
      jsonb_build_object('processing_cost', v_processing_cost, 'recovery_cost', v_recovery,
                         'min_recovery_pct', v_set.processing_min_recovery_pct,
                         'zero_price', 0 = ANY (v_prices)));
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('prod_processing_no:' || v_company_id::text, 0));
  SELECT COALESCE(max(number), 0) + 1 INTO v_number
  FROM public.prod_processings WHERE company_id = v_company_id;

  SELECT full_name INTO v_user_name FROM public.users WHERE id = auth.uid();

  INSERT INTO public.prod_processings (
    id, company_id, number, doc_date, warehouse_id, output_warehouse_id, source_item_id, source_qty,
    source_unit_cost, processing_cost, recovery_cost, profit, note, status,
    created_by, created_by_name, lot_pick_deviation
  ) VALUES (
    v_id, v_company_id, v_number, v_doc_date, v_warehouse_id, v_output_warehouse_id, v_source_item_id, v_source_qty,
    v_source_unit_cost, v_processing_cost, v_recovery, v_profit, v_note, 'posted',
    auth.uid(), v_user_name, COALESCE((v_res->>'deviation')::boolean, false)
  );

  FOR i IN 1 .. cardinality(v_item_ids)
  LOOP
    INSERT INTO public.prod_processing_outputs (company_id, processing_id, item_id, qty, price, total)
    VALUES (v_company_id, v_id, v_item_ids[i], v_qtys[i], v_prices[i], round(v_qtys[i] * v_prices[i], 2));

    PERFORM public.prod_add_lot(
      v_company_id, v_output_warehouse_id, v_item_ids[i], v_qtys[i], v_prices[i],
      NULL, NULL, NULL, 'processing', v_id, NULL,
      public.prod_lot_expiry(v_company_id, v_item_ids[i], v_doc_date),
      v_doc_date, NULL
    );
  END LOOP;

  RETURN jsonb_build_object(
    'id', v_id, 'number', v_number,
    'processing_cost', v_processing_cost, 'recovery_cost', v_recovery, 'profit', v_profit
  );
END;
$$;

-- ═══ prod_create_receipt (replaced, same signature) ══════════════════════
-- Body copied from 20261110000018 (latest definition). Rule 8. The
-- overridable 'receipt_no_supplier' rule below becomes unreachable (kept
-- to stay a minimal diff).
CREATE OR REPLACE FUNCTION public.prod_create_receipt(p_data jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid;
  v_user_name text;
  v_doc_date timestamptz;
  v_biz date;
  v_warehouse_id uuid;
  v_supplier_id uuid;
  v_supplier_active boolean;
  v_supplier_db_name text;
  v_supplier text;
  v_note text;
  v_line jsonb;
  v_item_ids uuid[] := '{}';
  v_qtys numeric[] := '{}';
  v_prices numeric[] := '{}';
  v_expiries date[] := '{}';
  v_rates numeric[] := '{}';
  v_vats numeric[] := '{}';
  v_grosses numeric[] := '{}';
  v_rate numeric;
  v_hdr_rate numeric;
  v_incl boolean;
  v_deductible boolean;
  v_split record;
  v_vat_total numeric := 0;
  v_item_id uuid;
  v_qty numeric;
  v_price numeric;
  v_expiry date;
  v_line_total numeric;
  v_total numeric := 0;
  v_has_raw boolean;
  v_zero_raw uuid[];
  v_id uuid;
  v_number integer;
  i integer;
BEGIN
  PERFORM public.assert_business_type('production');
  IF NOT public.has_permission('prod_receipts') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  IF p_data IS NULL OR jsonb_typeof(p_data) <> 'object' THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  v_doc_date := COALESCE(public.prod_jts(p_data, 'doc_date'), now());
  v_biz := public.prod_biz_date(v_doc_date);
  v_warehouse_id := public.prod_juuid(p_data, 'warehouse_id');
  v_supplier_id := public.prod_juuid(p_data, 'supplier_id');
  v_supplier := public.prod_jtext(p_data, 'supplier_name', 200);
  v_note := public.prod_jtext(p_data, 'note', 500);
  v_id := gen_random_uuid();
  v_incl := COALESCE(public.prod_jbool(p_data, 'prices_include_vat'), false);
  v_hdr_rate := COALESCE(public.prod_jnum(p_data, 'vat_rate', 2), 0);
  IF v_hdr_rate NOT BETWEEN 0 AND 100 THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'vat_rate';
  END IF;
  v_deductible := (public.prod_acct_settings(v_company_id)).vat_payer;

  PERFORM public.prod_require_warehouse(v_company_id, v_warehouse_id);

  -- HARDENING (rule 8): every raw-material kirim needs a supplier.
  IF v_supplier_id IS NULL THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'supplier_required';
  END IF;

  IF v_supplier_id IS NOT NULL THEN
    SELECT s.is_active, s.name INTO v_supplier_active, v_supplier_db_name
    FROM public.prod_suppliers s
    WHERE s.id = v_supplier_id AND s.company_id = v_company_id
    FOR SHARE;
    IF NOT FOUND OR NOT v_supplier_active THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;
    v_supplier := v_supplier_db_name;
  END IF;

  IF jsonb_typeof(p_data->'items') IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;
  IF jsonb_array_length(p_data->'items') NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  FOR v_line IN SELECT * FROM jsonb_array_elements(p_data->'items')
  LOOP
    v_item_id := public.prod_juuid(v_line, 'item_id');
    v_qty := public.prod_jnum(v_line, 'qty', 3);
    v_price := public.prod_jnum(v_line, 'price', 2);
    v_expiry := public.prod_jdate(v_line, 'expiry_date');
    v_rate := COALESCE(public.prod_jnum(v_line, 'vat_rate', 2), v_hdr_rate);
    IF v_rate NOT BETWEEN 0 AND 100 THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'vat_rate';
    END IF;
    IF v_item_id IS NULL OR v_qty IS NULL OR v_qty <= 0
       OR v_price IS NULL OR v_price < 0
       OR v_item_id = ANY (v_item_ids) THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;
    IF v_expiry IS NOT NULL AND v_expiry < v_biz THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'expiry_in_past';
    END IF;
    v_split := public.prod_vat_split(v_qty, v_price, v_rate, v_incl);
    v_line_total := v_split.gross;
    v_total := v_total + v_line_total;
    v_vat_total := v_vat_total + v_split.vat;
    IF v_line_total >= 1e12 OR v_total >= 1e12 THEN
      RAISE EXCEPTION 'invalid_input';
    END IF;
    v_item_ids := v_item_ids || v_item_id;
    v_qtys := v_qtys || v_qty;
    v_prices := v_prices || v_price;
    -- array_append keeps a NULL element (index alignment).
    v_expiries := array_append(v_expiries, v_expiry);
    v_rates := v_rates || v_rate;
    v_vats := v_vats || v_split.vat;
    v_grosses := v_grosses || v_split.gross;
  END LOOP;

  IF (SELECT count(*) FROM public.prod_items
      WHERE company_id = v_company_id AND id = ANY (v_item_ids)) <> cardinality(v_item_ids) THEN
    RAISE EXCEPTION 'not_found';
  END IF;
  IF EXISTS (SELECT 1 FROM public.prod_items
             WHERE company_id = v_company_id AND id = ANY (v_item_ids) AND NOT is_active) THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  PERFORM public.prod_assert_date(v_company_id, v_biz, 'create', p_data, 'prod_receipts', v_id);

  -- Rule 10 (raw items only).
  SELECT bool_or(it.item_type = 'raw'),
         array_agg(it.id ORDER BY it.id) FILTER (
           WHERE it.item_type = 'raw'
             AND EXISTS (SELECT 1 FROM unnest(v_item_ids, v_prices) AS l(item_id, price)
                         WHERE l.item_id = it.id AND l.price = 0))
  INTO v_has_raw, v_zero_raw
  FROM public.prod_items it
  WHERE it.company_id = v_company_id AND it.id = ANY (v_item_ids);
  IF v_zero_raw IS NOT NULL THEN
    PERFORM public.prod_ctl_require(v_company_id, 'receipt_zero_price', p_data, 'prod_receipts', v_id,
      jsonb_build_object('item_ids', to_jsonb(v_zero_raw)));
  END IF;
  IF COALESCE(v_has_raw, false) AND v_supplier_id IS NULL THEN
    PERFORM public.prod_ctl_require(v_company_id, 'receipt_no_supplier', p_data, 'prod_receipts', v_id,
      jsonb_build_object('supplier_name', v_supplier, 'total', v_total));
  END IF;

  PERFORM public.prod_lock_items_share(v_company_id, v_item_ids);

  PERFORM pg_advisory_xact_lock(hashtextextended('prod_receipt_no:' || v_company_id::text, 0));
  SELECT COALESCE(max(number), 0) + 1 INTO v_number
  FROM public.prod_receipts WHERE company_id = v_company_id;

  SELECT full_name INTO v_user_name FROM public.users WHERE id = auth.uid();

  INSERT INTO public.prod_receipts (
    id, company_id, number, doc_date, warehouse_id, supplier_id, supplier_name, note, total,
    status, created_by, created_by_name, prices_include_vat, vat_deductible, vat_total
  ) VALUES (
    v_id, v_company_id, v_number, v_doc_date, v_warehouse_id, v_supplier_id, v_supplier, v_note, v_total,
    'posted', auth.uid(), v_user_name, v_incl, v_deductible, v_vat_total
  );

  FOR i IN 1 .. cardinality(v_item_ids)
  LOOP
    INSERT INTO public.prod_receipt_items (company_id, receipt_id, item_id, qty, price, total, vat_rate, vat_amount)
    VALUES (v_company_id, v_id, v_item_ids[i], v_qtys[i], v_prices[i], v_grosses[i], v_rates[i], v_vats[i]);

    PERFORM public.prod_add_lot(
      v_company_id, v_warehouse_id, v_item_ids[i], v_qtys[i],
      public.prod_vat_unit_cost(v_prices[i], v_rates[i], v_incl, v_deductible),
      NULL, NULL, v_supplier_id, 'receipt', v_id, NULL,
      COALESCE(v_expiries[i], public.prod_lot_expiry(v_company_id, v_item_ids[i], v_doc_date)),
      v_doc_date, NULL
    );
  END LOOP;

  RETURN jsonb_build_object('id', v_id, 'number', v_number, 'total', v_total, 'vat_total', v_vat_total);
END;
$$;

-- ═══ prod_cancel_document (replaced, same signature) ═════════════════════
-- Body copied from 20261110000017 (latest definition). Rule 6, after the
-- row lock / prod_ctl_cancel and the type-specific guards, before the
-- reversal.
CREATE OR REPLACE FUNCTION public.prod_cancel_document(p_doc_type text, p_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_company_id uuid;
  v_key text;
  v_role text;
  v_status text;
  v_receipt_id uuid;
  v_corr_line uuid;
  v_corr_number integer;
  v_sale_id uuid;
  v_date timestamptz;
  v_created_by uuid;
  v_posted_by uuid;
  v_entity text;
BEGIN
  PERFORM public.assert_business_type('production');

  v_key := CASE p_doc_type
    WHEN 'receipt' THEN 'prod_receipts'
    WHEN 'production' THEN 'prod_production'
    WHEN 'processing' THEN 'prod_processing'
    WHEN 'transfer' THEN 'prod_stock'
    WHEN 'separation' THEN 'prod_production'
    WHEN 'writeoff' THEN 'prod_stock'
    WHEN 'stock_count' THEN 'prod_stock'
    WHEN 'opening_balance' THEN 'prod_stock'
    WHEN 'price_correction' THEN 'prod_receipts'
    WHEN 'sale' THEN 'prod_sales'
    WHEN 'sale_return' THEN 'prod_sales'
  END;
  IF v_key IS NULL OR p_id IS NULL THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  IF NOT public.has_permission(v_key) THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  SELECT role INTO v_role FROM public.users WHERE id = auth.uid();
  IF v_role IS NULL OR v_role NOT IN ('owner', 'admin') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  IF p_doc_type = 'receipt' THEN
    v_entity := 'prod_receipts';
    SELECT status, doc_date, created_by INTO v_status, v_date, v_created_by FROM public.prod_receipts
    WHERE id = p_id AND company_id = v_company_id FOR UPDATE;
  ELSIF p_doc_type = 'production' THEN
    v_entity := 'prod_productions';
    SELECT status, doc_date, created_by INTO v_status, v_date, v_created_by FROM public.prod_productions
    WHERE id = p_id AND company_id = v_company_id FOR UPDATE;
  ELSIF p_doc_type = 'processing' THEN
    v_entity := 'prod_processings';
    SELECT status, doc_date, created_by INTO v_status, v_date, v_created_by FROM public.prod_processings
    WHERE id = p_id AND company_id = v_company_id FOR UPDATE;
  ELSIF p_doc_type = 'separation' THEN
    v_entity := 'prod_separations';
    SELECT status, doc_date, created_by INTO v_status, v_date, v_created_by FROM public.prod_separations
    WHERE id = p_id AND company_id = v_company_id FOR UPDATE;
  ELSIF p_doc_type = 'writeoff' THEN
    v_entity := 'prod_writeoffs';
    SELECT status, doc_date, created_by INTO v_status, v_date, v_created_by FROM public.prod_writeoffs
    WHERE id = p_id AND company_id = v_company_id FOR UPDATE;
  ELSIF p_doc_type = 'stock_count' THEN
    v_entity := 'prod_stock_counts';
    SELECT status, doc_date, created_by, posted_by INTO v_status, v_date, v_created_by, v_posted_by
    FROM public.prod_stock_counts
    WHERE id = p_id AND company_id = v_company_id FOR UPDATE;
  ELSIF p_doc_type = 'opening_balance' THEN
    v_entity := 'prod_openings';
    SELECT status, doc_date, created_by INTO v_status, v_date, v_created_by FROM public.prod_openings
    WHERE id = p_id AND company_id = v_company_id FOR UPDATE;
  ELSIF p_doc_type = 'price_correction' THEN
    v_entity := 'prod_price_corrections';
    -- receipt_id is immutable: read it unlocked, lock the receipt, then the
    -- correction.
    SELECT receipt_id INTO v_receipt_id FROM public.prod_price_corrections
    WHERE id = p_id AND company_id = v_company_id;
    IF v_receipt_id IS NOT NULL THEN
      PERFORM 1 FROM public.prod_receipts
      WHERE id = v_receipt_id AND company_id = v_company_id FOR UPDATE;
    END IF;
    SELECT status, receipt_item_id, number, doc_date, created_by
    INTO v_status, v_corr_line, v_corr_number, v_date, v_created_by
    FROM public.prod_price_corrections
    WHERE id = p_id AND company_id = v_company_id FOR UPDATE;
  ELSIF p_doc_type = 'sale' THEN
    v_entity := 'prod_sales';
    SELECT status, doc_date, created_by INTO v_status, v_date, v_created_by FROM public.prod_sales
    WHERE id = p_id AND company_id = v_company_id FOR UPDATE;
  ELSIF p_doc_type = 'sale_return' THEN
    v_entity := 'prod_sale_returns';
    -- sale_id is immutable: read it unlocked, lock the sale, then the return.
    SELECT sale_id INTO v_sale_id FROM public.prod_sale_returns
    WHERE id = p_id AND company_id = v_company_id;
    IF v_sale_id IS NOT NULL THEN
      PERFORM 1 FROM public.prod_sales
      WHERE id = v_sale_id AND company_id = v_company_id FOR UPDATE;
    END IF;
    SELECT status, doc_date, created_by INTO v_status, v_date, v_created_by FROM public.prod_sale_returns
    WHERE id = p_id AND company_id = v_company_id FOR UPDATE;
  ELSE
    v_entity := 'prod_transfers';
    SELECT status, doc_date, created_by INTO v_status, v_date, v_created_by FROM public.prod_transfers
    WHERE id = p_id AND company_id = v_company_id FOR UPDATE;
  END IF;

  IF v_status IS NULL THEN
    RAISE EXCEPTION 'not_found';
  END IF;
  IF v_status = 'cancelled' THEN
    RAISE EXCEPTION 'already_cancelled';
  END IF;
  IF p_doc_type = 'stock_count' AND v_status <> 'posted' THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  PERFORM public.prod_ctl_cancel(v_company_id, v_entity, p_id, public.prod_biz_date(v_date),
                                 ARRAY[v_created_by, v_posted_by], p_doc_type);

  IF p_doc_type = 'receipt' AND EXISTS (
    SELECT 1 FROM public.prod_milk_intakes
    WHERE company_id = v_company_id AND receipt_id = p_id AND status <> 'cancelled'
  ) THEN
    RAISE EXCEPTION 'invalid_input';
  END IF;

  IF p_doc_type = 'receipt' AND EXISTS (
    SELECT 1 FROM public.prod_price_corrections
    WHERE company_id = v_company_id AND receipt_id = p_id AND status = 'posted'
  ) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'has_price_correction';
  END IF;

  IF p_doc_type = 'price_correction' THEN
    IF EXISTS (
      SELECT 1 FROM public.prod_price_corrections c
      WHERE c.company_id = v_company_id AND c.receipt_item_id = v_corr_line
        AND c.status = 'posted' AND c.number > v_corr_number
    ) THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'not_latest';
    END IF;
  END IF;

  IF p_doc_type = 'sale' THEN
    IF EXISTS (
      SELECT 1 FROM public.prod_sale_returns
      WHERE company_id = v_company_id AND sale_id = p_id AND status = 'posted'
    ) THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'has_returns';
    END IF;
    IF EXISTS (
      SELECT 1 FROM public.prod_sale_items si
      JOIN public.prod_items it ON it.id = si.item_id AND it.company_id = si.company_id
      WHERE si.company_id = v_company_id AND si.sale_id = p_id AND it.unit <> si.unit
    ) THEN
      RAISE EXCEPTION 'invalid_input' USING DETAIL = 'unit_changed';
    END IF;
  END IF;

  -- HARDENING (rule 6): every other stock document. An item of this
  -- document whose unit was converted after the document hit the ledger
  -- would be reversed in the old unit into new-unit lots.
  IF p_doc_type <> 'sale' AND EXISTS (
    SELECT 1
    FROM (
      SELECT m.item_id, min(m.created_at) AS posted_at
      FROM public.prod_stock_movements m
      WHERE m.company_id = v_company_id AND m.doc_type = p_doc_type AND m.doc_id = p_id
        AND NOT m.is_reversal
      GROUP BY m.item_id
    ) d
    JOIN public.prod_unit_conversions uc
      ON uc.company_id = v_company_id AND uc.item_id = d.item_id AND uc.created_at > d.posted_at
  ) THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'unit_changed';
  END IF;

  PERFORM public.prod_reverse_document(v_company_id, p_doc_type, p_id);

  IF p_doc_type = 'receipt' THEN
    UPDATE public.prod_receipts
    SET status = 'cancelled', cancelled_at = now(), cancelled_by = auth.uid()
    WHERE id = p_id AND company_id = v_company_id;
  ELSIF p_doc_type = 'production' THEN
    UPDATE public.prod_productions
    SET status = 'cancelled', cancelled_at = now(), cancelled_by = auth.uid()
    WHERE id = p_id AND company_id = v_company_id;
  ELSIF p_doc_type = 'processing' THEN
    UPDATE public.prod_processings
    SET status = 'cancelled', cancelled_at = now(), cancelled_by = auth.uid()
    WHERE id = p_id AND company_id = v_company_id;
  ELSIF p_doc_type = 'separation' THEN
    UPDATE public.prod_separations
    SET status = 'cancelled', cancelled_at = now(), cancelled_by = auth.uid()
    WHERE id = p_id AND company_id = v_company_id;
  ELSIF p_doc_type = 'writeoff' THEN
    UPDATE public.prod_writeoffs
    SET status = 'cancelled', cancelled_at = now(), cancelled_by = auth.uid()
    WHERE id = p_id AND company_id = v_company_id;
  ELSIF p_doc_type = 'stock_count' THEN
    UPDATE public.prod_stock_counts
    SET status = 'cancelled', cancelled_at = now(), cancelled_by = auth.uid(), updated_at = now()
    WHERE id = p_id AND company_id = v_company_id;
  ELSIF p_doc_type = 'opening_balance' THEN
    UPDATE public.prod_openings
    SET status = 'cancelled', cancelled_at = now(), cancelled_by = auth.uid()
    WHERE id = p_id AND company_id = v_company_id;
  ELSIF p_doc_type = 'price_correction' THEN
    UPDATE public.prod_price_corrections
    SET status = 'cancelled', cancelled_at = now(), cancelled_by = auth.uid()
    WHERE id = p_id AND company_id = v_company_id;
  ELSIF p_doc_type = 'sale' THEN
    UPDATE public.prod_sales
    SET status = 'cancelled', cancelled_at = now(), cancelled_by = auth.uid()
    WHERE id = p_id AND company_id = v_company_id;
  ELSIF p_doc_type = 'sale_return' THEN
    UPDATE public.prod_sale_returns
    SET status = 'cancelled', cancelled_at = now(), cancelled_by = auth.uid()
    WHERE id = p_id AND company_id = v_company_id;
  ELSE
    UPDATE public.prod_transfers
    SET status = 'cancelled', cancelled_at = now(), cancelled_by = auth.uid()
    WHERE id = p_id AND company_id = v_company_id;
  END IF;
END;
$$;

-- ═══ Grants (restated; CREATE OR REPLACE keeps the ACLs) ═════════════════
-- Internal helpers: same REVOKE as 20261110000017 / 20261115000003.
REVOKE EXECUTE ON FUNCTION public.prod_milk_apply_lab(uuid, uuid, jsonb) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.prod_consume(uuid, uuid, uuid, numeric, text, uuid, jsonb, text, jsonb) FROM PUBLIC, anon, authenticated;

-- Client RPCs: same REVOKE / GRANT as 20261110000017 / 20261110000018.
REVOKE EXECUTE ON FUNCTION public.prod_create_receipt(jsonb) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.prod_create_processing(jsonb) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.prod_create_separation(jsonb) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.prod_cancel_document(text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.prod_create_receipt(jsonb) TO authenticated;
GRANT EXECUTE ON FUNCTION public.prod_create_processing(jsonb) TO authenticated;
GRANT EXECUTE ON FUNCTION public.prod_create_separation(jsonb) TO authenticated;
GRANT EXECUTE ON FUNCTION public.prod_cancel_document(text, uuid) TO authenticated;

COMMIT;
