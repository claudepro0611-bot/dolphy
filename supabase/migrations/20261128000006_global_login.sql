-- Firm code removed from sign-in: logins are unique across the whole system.
-- The only clash ("bilol" in Brand Lux and in test) is resolved by renaming
-- the test firm's user to "bilol2" (owner decision, 28.11.2026).
-- companies.slug stays as an internal column; login_email() keeps its
-- p_company parameter for old app versions but ignores it.

UPDATE public.users SET login = 'bilol2'
WHERE id = 'ffc2a549-303e-4dac-8989-0f8379585f11' AND login = 'bilol';

CREATE UNIQUE INDEX IF NOT EXISTS users_login_global_uq ON public.users (lower(login)) WHERE login IS NOT NULL;

CREATE OR REPLACE FUNCTION public.login_email(p_login text, p_company text DEFAULT NULL)
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
  SELECT u.email FROM public.users u
  WHERE lower(u.login) = lower(btrim(coalesce(p_login, '')))
    AND btrim(coalesce(p_login, '')) <> ''
  LIMIT 1
$$;
REVOKE ALL ON FUNCTION public.login_email(text, text) FROM public;
GRANT EXECUTE ON FUNCTION public.login_email(text, text) TO anon, authenticated, service_role;

NOTIFY pgrst, 'reload schema';
