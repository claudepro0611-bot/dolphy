-- A purchase price list named after a supplier is that supplier's list.
-- Admins create a list "Azizjon" for supplier Azizjon and forget to pick it in
-- the supplier form, so kirim (web + mobile) found no list price. Now creating
-- or renaming a list links it to the same-named supplier of the firm when that
-- supplier has no list yet (a list chosen by hand is never replaced).

CREATE OR REPLACE FUNCTION public.price_list_autolink_supplier()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NEW.is_active IS DISTINCT FROM false THEN
    UPDATE public.suppliers s
       SET price_list_id = NEW.id
     WHERE s.company_id = NEW.company_id
       AND s.price_list_id IS NULL
       AND lower(btrim(s.name)) = lower(btrim(NEW.name));
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.price_list_autolink_supplier() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS price_list_autolink_supplier ON public.price_lists;
CREATE TRIGGER price_list_autolink_supplier
  AFTER INSERT OR UPDATE OF name, is_active ON public.price_lists
  FOR EACH ROW EXECUTE FUNCTION public.price_list_autolink_supplier();

-- Existing lists: link only unambiguous matches (one active list of that name).
UPDATE public.suppliers s
   SET price_list_id = m.id
  FROM (
    SELECT pl.company_id, lower(btrim(pl.name)) AS nm, min(pl.id::text)::uuid AS id
      FROM public.price_lists pl
     WHERE pl.is_active
     GROUP BY 1, 2
    HAVING count(*) = 1
  ) m
 WHERE s.company_id = m.company_id
   AND s.price_list_id IS NULL
   AND lower(btrim(s.name)) = m.nm;
