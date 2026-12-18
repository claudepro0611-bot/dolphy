-- Do'konning o'z razmer to'plamlari (custom size sets).
--
-- To'plamlarning o'zi company_settings.settings.retail.customSizeSets da turadi
-- (jadval kerak emas). Mahsulot / mahsulot guruhi unga 'custom:<id>' ko'rinishidagi
-- size_type bilan bog'lanadi. Shu migratsiya faqat shu formatni DB'da ruxsat etadi:
--   * products.size_type va product_groups.size_type CHECK cheklovlari kengayadi
--   * set_product_size_type() (create_product / update_product shuni chaqiradi)
--     'custom:<4-24 ta a-z0-9>' ni qabul qiladi
-- Mavjud ma'lumot va standart turlar o'zgarmaydi (additive). create_product_group /
-- update_product_group'da alohida tekshiruv yo'q, ularni faqat CHECK himoya qiladi.
-- Funksiya matni LIVE DB'dan olingan, faqat bitta shart o'zgargan.

BEGIN;

ALTER TABLE public.products DROP CONSTRAINT IF EXISTS products_size_type_check;
ALTER TABLE public.products ADD CONSTRAINT products_size_type_check
  CHECK (
    size_type IS NULL
    OR size_type = ANY (ARRAY['clothing', 'pants', 'shoe', 'universal', 'volume', 'tile'])
    OR size_type ~ '^custom:[a-z0-9]{4,24}$'
  );

ALTER TABLE public.product_groups DROP CONSTRAINT IF EXISTS product_groups_size_type_check;
ALTER TABLE public.product_groups ADD CONSTRAINT product_groups_size_type_check
  CHECK (
    size_type = ANY (ARRAY['clothing', 'pants', 'shoe', 'universal', 'volume', 'tile'])
    OR size_type ~ '^custom:[a-z0-9]{4,24}$'
  );

CREATE OR REPLACE FUNCTION public.set_product_size_type(p_id uuid, p_size_type text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_company_id uuid;
  v_type text := NULLIF(btrim(COALESCE(p_size_type, '')), '');
BEGIN
  IF NOT public.has_permission('mahsulotlar') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  PERFORM public.catalog_require_admin();
  v_company_id := public.get_company_id();
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'No company for current user';
  END IF;
  IF v_type IS NOT NULL
     AND v_type NOT IN ('clothing', 'pants', 'shoe', 'universal', 'volume', 'tile')
     AND v_type !~ '^custom:[a-z0-9]{4,24}$' THEN
    RAISE EXCEPTION 'invalid_input' USING DETAIL = 'size_type';
  END IF;
  UPDATE public.products SET size_type = v_type WHERE id = p_id AND company_id = v_company_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Product not found';
  END IF;
END;
$function$;

NOTIFY pgrst, 'reload schema';

COMMIT;

-- Tekshiruv (qo'lda):
-- SELECT conrelid::regclass, pg_get_constraintdef(oid) FROM pg_constraint WHERE conname IN ('products_size_type_check','product_groups_size_type_check');
