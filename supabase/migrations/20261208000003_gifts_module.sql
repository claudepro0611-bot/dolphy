-- "Sovg'a" (POS gift lines) as a separate module, switched on per firm by the
-- super admin. Off = no gift button in POS, no gift settings card, and no gift
-- column / filter / KPI in the sales report.
--
-- Firms that already gave gifts keep them: the module is switched on for every
-- company with at least one gift line or a non-zero gift amount.
-- (sell_cart still enforces max_gift_percent / gift rights server-side; the
-- module only controls what the app shows.)

INSERT INTO public.feature_definitions (key, name, description, price_usd, is_core, business_types)
VALUES (
  'gifts',
  'Sovg''a',
  'POS''da sovg''a (bepul) qatorlari, sovg''a sozlamalari va hisobotlarda sovg''a ustunlari',
  0, false, ARRAY['retail']::text[]
)
ON CONFLICT (key) DO NOTHING;

INSERT INTO public.company_features (company_id, feature_key, is_active, activated_at)
SELECT DISTINCT g.company_id, 'gifts', true, now()
FROM (
  SELECT company_id FROM public.transaction_items WHERE is_gift
  UNION
  SELECT company_id FROM public.transactions WHERE gift_amount > 0
) g
ON CONFLICT (company_id, feature_key) DO NOTHING;
