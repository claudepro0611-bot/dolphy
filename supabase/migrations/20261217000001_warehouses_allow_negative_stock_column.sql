-- Fix: every POS sale failed with 42703 "column w.allow_negative_stock does not
-- exist". sell_cart (20261215000001) was copied from 20261208000001, which was
-- never applied to the live database, so the column it reads is missing.
--
-- Additive only: every warehouse gets false, so stock stays strict (the
-- stock_non_negative constraint is untouched). The rest of 20261208000001 is
-- deliberately not applied here.

ALTER TABLE public.warehouses
  ADD COLUMN IF NOT EXISTS allow_negative_stock boolean NOT NULL DEFAULT false;

NOTIFY pgrst, 'reload schema';
