-- "Dollarda ishlash" add-on module: the super admin switches a firm's base
-- currency from the firm card. companies.currency stays the source of truth.

insert into public.feature_definitions (key, name, description, price_usd, is_core, business_types)
values (
  'usd_base',
  'Dollarda ishlash',
  'Narx, qarz va hisobotlar dollarda saqlanadi, so''mda to''lov qabul qilinadi. Faqat summalari yo''q firmada yoqiladi yoki o''chiriladi.',
  0, false, array['retail']::text[]
)
on conflict (key) do nothing;

-- Never a core module: that would turn every new firm into a dollar firm.
alter table public.feature_definitions
  add constraint feature_definitions_usd_base_optional check (not (key = 'usd_base' and is_core));

-- Stored amounts are not converted, so the currency may only change while the
-- firm has none; otherwise 100 000 so'm would be read as $100 000.
create or replace function public.apply_usd_base_module()
returns trigger
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $$
declare
  v_target text := case when new.is_active then 'USD' else 'UZS' end;
  v_current text;
begin
  select currency into v_current from public.companies where id = new.company_id for update;
  if v_current is not distinct from v_target then
    return new;
  end if;
  if exists (select 1 from public.transactions where company_id = new.company_id)
     or exists (select 1 from public.nasiya_transactions where company_id = new.company_id)
     or exists (select 1 from public.expenses where company_id = new.company_id)
     or exists (select 1 from public.supplier_payments where company_id = new.company_id)
     or exists (select 1 from public.suppliers where company_id = new.company_id and coalesce(opening_balance, 0) <> 0)
     or exists (select 1 from public.products where company_id = new.company_id and coalesce(price, 0) <> 0)
     or exists (select 1 from public.product_sizes where company_id = new.company_id
                and (coalesce(purchase_price, 0) <> 0 or coalesce(selling_price, 0) <> 0))
  then
    raise exception 'currency_has_data';
  end if;
  update public.companies set currency = v_target where id = new.company_id;
  return new;
end;
$$;

revoke execute on function public.apply_usd_base_module() from public, anon, authenticated;

create trigger usd_base_module
  after insert or update of is_active on public.company_features
  for each row when (new.feature_key = 'usd_base')
  execute function public.apply_usd_base_module();

-- Firms already kept in dollars show the module as on.
insert into public.company_features (company_id, feature_key, is_active, activated_at)
select id, 'usd_base', true, now() from public.companies where currency = 'USD'
on conflict (company_id, feature_key) do update set is_active = true;
