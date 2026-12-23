-- Kafel vizualizatsiya: AI draws the customer's room with the chosen tile.
-- Feature flag only; no tables (images are not stored).
INSERT INTO public.feature_definitions (key, name, description, price_usd, is_core, business_types)
VALUES ('tile_visualizer', 'Kafel vizualizatsiya', 'Kafel rasmini sanuzel / xona rasmiga AI yordamida qo''yib ko''rsatish', 0, false, '{retail}')
ON CONFLICT (key) DO NOTHING;

INSERT INTO public.company_features (company_id, feature_key, is_active, activated_at)
SELECT id, 'tile_visualizer', true, now() FROM public.companies WHERE id = '25be4123-8f5e-45bd-bd9e-ceaf2c6db87c'
ON CONFLICT (company_id, feature_key) DO UPDATE SET is_active = true;
