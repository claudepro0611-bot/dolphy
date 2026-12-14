-- POS layouts as separate modules, switched on per firm by the super admin:
--   pos_scanner — "Skaner POS": no catalog; scanned lines fill the big panel
--                 as a table (clothing stores).
--   pos_catalog — "Katalog POS": product grid (the classic layout).
-- Both on: the cashier gets a Skaner / Katalog switch. Neither: catalog, so
-- firms without these rows keep the layout they had.

INSERT INTO public.feature_definitions (key, name, description, price_usd, is_core, business_types)
VALUES
  ('pos_scanner', 'Skaner POS', 'POS katalogsiz: skanerlangan mahsulotlar katta oynada jadval bo''lib chiqadi (kiyim do''konlari uchun)', 0, false, ARRAY['retail']::text[]),
  ('pos_catalog', 'Katalog POS', 'POS mahsulotlar katalogi (kartochkalar) bilan', 0, false, ARRAY['retail']::text[])
ON CONFLICT (key) DO NOTHING;
