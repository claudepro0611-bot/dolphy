-- Login is its own column, unique per company (not across the whole system).
--
-- Before: a login was turned into the auth email `${login}@stylepro.local`,
-- so a login was unique across ALL firms and could never be renamed.
-- After: public.users.login + UNIQUE (company_id, login). The auth email is
-- only an internal identifier: existing users keep `login@stylepro.local`,
-- new users get `u<uuid>@users.dolphy.internal`. Sign-in resolves
-- (firm code = companies.slug, login) -> auth email via login_email().

ALTER TABLE public.users ADD COLUMN IF NOT EXISTS login text;

UPDATE public.users
   SET login = lower(split_part(email, '@', 1))
 WHERE login IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS users_company_login_key
  ON public.users (company_id, login);

-- Users without a firm (the super admin) are unique among themselves too.
CREATE UNIQUE INDEX IF NOT EXISTS users_no_company_login_key
  ON public.users (login) WHERE company_id IS NULL;

-- Resolve a login (and optional firm code) to the auth email used by
-- supabase.auth.signInWithPassword. Callable before sign-in (anon).
-- Returns NULL when nothing matches (caller shows the generic
-- "login or password wrong"); raises company_code_required when the same
-- login exists in several firms and no firm code was given.
CREATE OR REPLACE FUNCTION public.login_email(p_login text, p_company text DEFAULT NULL)
RETURNS text
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  v_login   text := lower(btrim(coalesce(p_login, '')));
  v_company text := nullif(lower(btrim(coalesce(p_company, ''))), '');
  v_email   text;
  v_emails  text[];
BEGIN
  IF v_login = '' THEN
    RETURN NULL;
  END IF;

  IF v_company IS NOT NULL THEN
    SELECT u.email INTO v_email
      FROM public.users u
      JOIN public.companies c ON c.id = u.company_id
     WHERE u.login = v_login AND lower(c.slug) = v_company
     LIMIT 1;
    RETURN v_email;
  END IF;

  SELECT array_agg(u.email) INTO v_emails
    FROM public.users u
   WHERE u.login = v_login;

  IF v_emails IS NULL THEN
    RETURN NULL;
  END IF;
  IF array_length(v_emails, 1) > 1 THEN
    RAISE EXCEPTION 'company_code_required' USING ERRCODE = 'P0001';
  END IF;
  RETURN v_emails[1];
END;
$$;

REVOKE ALL ON FUNCTION public.login_email(text, text) FROM public;
GRANT EXECUTE ON FUNCTION public.login_email(text, text) TO anon, authenticated, service_role;
