-- "Dolphy hamkor firma" (firm links) as a separate module, switched on per firm
-- by the super admin (Tarif / Bo'limlar va modullar). Off = the partner-firm
-- cards, invites and incoming/partner document pages are hidden in the app.
--
-- Firms that already use links keep working: the module is switched on for
-- every company that takes part in any firm_links row (as seller or buyer).

INSERT INTO public.feature_definitions (key, name, description, price_usd, is_core, business_types)
VALUES (
  'firm_links',
  'Dolphy hamkor firma',
  'Mijoz yoki yetkazuvchi ham Dolphy''da ishlasa: sotuv uning firmasiga kelayotgan buyurtma bo''lib tushadi',
  0, false, ARRAY['retail', 'production']::text[]
)
ON CONFLICT (key) DO NOTHING;

INSERT INTO public.company_features (company_id, feature_key, is_active, activated_at)
SELECT DISTINCT c.company_id, 'firm_links', true, now()
FROM (
  SELECT seller_company_id AS company_id FROM public.firm_links
  UNION
  SELECT buyer_company_id FROM public.firm_links
) c
ON CONFLICT (company_id, feature_key) DO NOTHING;
