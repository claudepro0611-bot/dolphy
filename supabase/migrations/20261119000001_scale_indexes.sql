-- Scale readiness (target: ~250 firms on one database).
--
-- 1. Every RLS policy filters by company_id = (select get_company_id()).
--    These production line-item tables had no index starting with
--    company_id, so each RLS-checked read scanned all firms' rows.
-- 2. Foreign keys that pages filter by (customer history, warehouse moves)
--    had no index.
-- 3. The one policy that called get_company_id() per row (not wrapped in a
--    sub-select, so not evaluated once per statement) is rewritten.
-- All additive; no data changes.

CREATE INDEX IF NOT EXISTS prod_opening_items_company_idx          ON public.prod_opening_items (company_id);
CREATE INDEX IF NOT EXISTS prod_price_list_items_company_idx       ON public.prod_price_list_items (company_id);
CREATE INDEX IF NOT EXISTS prod_processing_outputs_company_idx     ON public.prod_processing_outputs (company_id);
CREATE INDEX IF NOT EXISTS prod_production_components_company_idx  ON public.prod_production_components (company_id);
CREATE INDEX IF NOT EXISTS prod_production_outputs_company_idx     ON public.prod_production_outputs (company_id);
CREATE INDEX IF NOT EXISTS prod_receipt_items_company_idx          ON public.prod_receipt_items (company_id);
CREATE INDEX IF NOT EXISTS prod_recipe_lines_company_idx           ON public.prod_recipe_lines (company_id);
CREATE INDEX IF NOT EXISTS prod_recipe_outputs_company_idx         ON public.prod_recipe_outputs (company_id);
CREATE INDEX IF NOT EXISTS prod_recipe_versions_company_idx        ON public.prod_recipe_versions (company_id);
CREATE INDEX IF NOT EXISTS prod_sale_items_company_idx             ON public.prod_sale_items (company_id);
CREATE INDEX IF NOT EXISTS prod_sale_return_items_company_idx      ON public.prod_sale_return_items (company_id);
CREATE INDEX IF NOT EXISTS prod_sales_order_items_company_idx      ON public.prod_sales_order_items (company_id);
CREATE INDEX IF NOT EXISTS prod_stock_count_items_company_idx      ON public.prod_stock_count_items (company_id);
CREATE INDEX IF NOT EXISTS prod_transfer_items_company_idx         ON public.prod_transfer_items (company_id);
CREATE INDEX IF NOT EXISTS prod_unit_conversions_company_idx       ON public.prod_unit_conversions (company_id);
CREATE INDEX IF NOT EXISTS prod_writeoff_items_company_idx         ON public.prod_writeoff_items (company_id);

CREATE INDEX IF NOT EXISTS nasiya_transactions_customer_idx        ON public.nasiya_transactions (customer_id);
CREATE INDEX IF NOT EXISTS loyalty_transactions_customer_idx       ON public.loyalty_transactions (customer_id);
CREATE INDEX IF NOT EXISTS stock_transfers_from_wh_idx             ON public.stock_transfers (from_warehouse_id);
CREATE INDEX IF NOT EXISTS stock_transfers_to_wh_idx               ON public.stock_transfers (to_warehouse_id);
CREATE INDEX IF NOT EXISTS supplier_returns_warehouse_idx          ON public.supplier_returns (warehouse_id);
CREATE INDEX IF NOT EXISTS prod_cost_pools_expense_category_idx    ON public.prod_cost_pools (expense_category_id);

ALTER POLICY "Company isolation (select)" ON public.supplier_adjustments
  USING (company_id = (SELECT public.get_company_id()));
