-- Dollar firms (companies.currency = 'USD'): money is stored in dollars with
-- cents. Every other firm ('UZS') behaves exactly as before.

-- One line's money: whole so'm, or cents for a dollar firm.
create or replace function public.retail_line_total(p_price numeric, p_qty numeric)
returns numeric
language sql
stable
as $$
  select round(
    coalesce(p_price, 0) * coalesce(p_qty, 0),
    case when exists (
      select 1 from public.companies c
      where c.id = public.get_company_id() and c.currency = 'USD'
    ) then 2 else 0 end
  );
$$;

-- Multiplier from a price list's currency into the firm's own currency.
-- For a so'm firm this is unchanged: 1 for so'm lists, the USD rate for dollar lists.
create or replace function public.retail_list_rate(p_company uuid, p_currency text)
returns numeric
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $$
  with own as (
    select coalesce((select c.currency from public.companies c where c.id = p_company), 'UZS') as currency
  ), usd as (
    select r.rate from public.exchange_rates r
    where r.company_id = p_company and r.currency = 'USD'
      and r.rate_date <= (now() at time zone 'Asia/Tashkent')::date
    order by r.rate_date desc limit 1
  )
  select case
    when coalesce(p_currency, 'UZS') = own.currency then 1::numeric
    when own.currency = 'USD' then 1::numeric / (select rate from usd)
    else (select rate from usd)
  end
  from own
$$;
