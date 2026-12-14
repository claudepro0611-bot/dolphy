-- 20261115000003_revoke_internal_helper_exec.sql
--
-- SECURITY FIX: internal helpers that take a caller-supplied company id
-- (p_company_id) or a cross-tenant row id were EXECUTE-able by PUBLIC/anon/
-- authenticated (Supabase default grants), and therefore reachable through
-- PostgREST (/rest/v1/rpc/<name>). Most are SECURITY DEFINER and perform no
-- check that the caller belongs to the given company, e.g. prod_add_lot /
-- prod_cash_post / prod_consume / prod_cash_reverse / prod_reverse_document
-- could write lots, stock movements and cash entries into ANY company.
--
-- Fix: REVOKE EXECUTE FROM PUBLIC, anon, authenticated. service_role keeps
-- its explicit grant; owner (postgres) is unaffected.
--
-- Why this does not break the app (verified on the live catalog 2026-11-15):
--   * No app code (app/, components/, lib/, hooks/, scripts/) calls any of
--     these via .rpc(); they are only called from other SQL functions.
--   * Every SQL caller is SECURITY DEFINER and owned by postgres (the same
--     owner as the helpers), so the nested call runs as postgres and needs no
--     grant. Exceptions, both safe:
--       - prod_cancel_receipt_internal (SECURITY INVOKER) calls
--         prod_reverse_document; it is itself only called from SECURITY
--         DEFINER prod_amend_milk_lab / prod_cancel_milk_intake, so it runs
--         as postgres. It is revoked here too.
--       - prod_stock_movements_quality (SECURITY INVOKER trigger on
--         prod_stock_movements) calls prod_stock_quality_at. All inserts into
--         prod_stock_movements come from SECURITY DEFINER RPCs (current_user =
--         postgres); RLS has SELECT-only policies, so authenticated cannot
--         insert directly anyway.
--   * None are referenced by RLS policies, views, defaults or CHECKs.
--
-- Functions touched (all: REVOKE, no body or signature change):
--   Writes into an arbitrary company (SECURITY DEFINER, no caller check):
--     prod_add_lot, prod_cash_post, prod_cash_reverse, prod_consume (x3
--     overloads), prod_reverse_document, prod_audit_write (audit forgery),
--     prod_order_recompute, prod_milk_apply_lab, prod_recipe_snapshot,
--     prod_next_lot_no (consumes the lot counter), prod_acct_settings /
--     prod_ctl_settings / prod_assert_date (insert settings/lock rows),
--     prod_ctl_require, prod_ctl_cancel, prod_overhead_guard (approval /
--     period-lock gate helpers), refresh_customer_purchase_stats (rewrites
--     customers.total_purchases for any customer id; trigger-only caller).
--   Cross-tenant reads (SECURITY DEFINER):
--     prod_cash_balance, prod_cash_flow_part, prod_customer_balance,
--     prod_lot_remaining, prod_lot_expiry, prod_approvals_on,
--     prod_order_price, prod_cash_account_for, prod_lock_items_share,
--     branch_default_for_write (default branch id of any company;
--     trigger-only caller).
--   SECURITY INVOKER internals (RLS-limited, revoked for defense in depth):
--     prod_cancel_receipt_internal, prod_current_stock, prod_lock_stock
--     (advisory locks keyed by arbitrary company), prod_require_warehouse,
--     prod_stock_quality_at.
--
-- Intentionally NOT touched (derive identity from auth.uid(), no company arg,
-- or pure): get_company_id, has_permission, get_branch_id(s),
-- get_business_type, assert_branch_access, assert_business_type,
-- branch_require_admin, catalog_require_admin, resolve_branch_id,
-- production_enabled, is_super_admin, prod_ctl_role, prod_is_owner_admin,
-- prod_biz_date, prod_cash_date_ts, the branch CRUD RPCs, trigger functions.
--
-- NOTE for future migrations: CREATE OR REPLACE keeps these revokes, but a
-- DROP + CREATE of any helper re-applies Supabase default grants -- repeat the
-- REVOKE in that migration.
-- Client deploy required: NO.

REVOKE EXECUTE ON FUNCTION public.branch_default_for_write(uuid) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.prod_acct_settings(uuid) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.prod_add_lot(uuid,uuid,uuid,numeric,numeric,numeric,numeric,uuid,text,uuid,uuid,date,timestamp with time zone,text) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.prod_approvals_on(uuid) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.prod_assert_date(uuid,date,text,jsonb,text,uuid) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.prod_audit_write(uuid,text,uuid,text,jsonb,jsonb,text,text) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.prod_cancel_receipt_internal(uuid,uuid) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.prod_cash_account_for(uuid,uuid,text) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.prod_cash_balance(uuid,uuid) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.prod_cash_flow_part(uuid,timestamp with time zone,timestamp with time zone) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.prod_cash_post(uuid,uuid,numeric,timestamp with time zone,text,uuid,text,uuid,text,uuid,text,boolean) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.prod_cash_reverse(uuid,text,uuid) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.prod_consume(uuid,uuid,uuid,numeric,text,uuid,jsonb,text,jsonb) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.prod_consume(uuid,uuid,uuid,numeric,text,uuid,jsonb,text) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.prod_consume(uuid,uuid,uuid,numeric,text,uuid,jsonb) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.prod_ctl_cancel(uuid,text,uuid,date,uuid[],text) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.prod_ctl_require(uuid,text,jsonb,text,uuid,jsonb) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.prod_ctl_settings(uuid) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.prod_current_stock(uuid,uuid,uuid) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.prod_customer_balance(uuid,uuid) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.prod_lock_items_share(uuid,uuid[]) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.prod_lock_stock(uuid,uuid,uuid[]) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.prod_lot_expiry(uuid,uuid,timestamp with time zone) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.prod_lot_remaining(uuid,uuid) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.prod_milk_apply_lab(uuid,uuid,jsonb) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.prod_next_lot_no(uuid) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.prod_order_price(uuid,uuid,uuid,uuid,uuid) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.prod_order_recompute(uuid,uuid) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.prod_overhead_guard(uuid,date,jsonb,text,uuid,boolean) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.prod_recipe_snapshot(uuid,uuid) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.prod_require_warehouse(uuid,uuid) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.prod_reverse_document(uuid,text,uuid) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.prod_stock_quality_at(uuid,uuid,uuid) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.refresh_customer_purchase_stats(uuid) FROM PUBLIC, anon, authenticated;

-- Self-check: abort if any revoked helper is still callable by anon/authenticated.
DO $$
DECLARE
  v_bad text;
BEGIN
  SELECT string_agg(p.oid::regprocedure::text, ', ') INTO v_bad
  FROM pg_proc p
  WHERE p.pronamespace = 'public'::regnamespace
    AND p.proname IN (
      'prod_acct_settings','prod_add_lot','prod_approvals_on','prod_assert_date',
      'prod_audit_write','prod_cancel_receipt_internal','prod_cash_account_for',
      'prod_cash_balance','prod_cash_flow_part','prod_cash_post','prod_cash_reverse',
      'prod_consume','prod_ctl_cancel','prod_ctl_require','prod_ctl_settings',
      'prod_current_stock','prod_customer_balance','prod_lock_items_share',
      'prod_lock_stock','prod_lot_expiry','prod_lot_remaining','prod_milk_apply_lab',
      'prod_next_lot_no','prod_order_price','prod_order_recompute','prod_overhead_guard',
      'prod_recipe_snapshot','prod_require_warehouse','prod_reverse_document',
      'prod_stock_quality_at','branch_default_for_write','refresh_customer_purchase_stats')
    AND (has_function_privilege('authenticated', p.oid, 'EXECUTE')
         OR has_function_privilege('anon', p.oid, 'EXECUTE'));
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'internal helpers still executable by anon/authenticated: %', v_bad;
  END IF;
END
$$;
