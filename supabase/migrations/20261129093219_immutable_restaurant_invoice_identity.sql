-- NULL means this invoice predates snapshots. Never backfill it from live settings.
alter table public.table_checks add column invoice_identity jsonb;

create function public.capture_restaurant_invoice_identity()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  v_restaurant jsonb;
  v_table jsonb;
  v_tax_rate numeric;
begin
  if tg_op = 'UPDATE' then
    if new.invoice_identity is distinct from old.invoice_identity then
      raise exception 'INVOICE_IMMUTABLE: invoice identity cannot be changed';
    end if;
    if old.invoice_number is not null then return new; end if;
  elsif new.invoice_identity is not null then
    raise exception 'Invoice identity is captured by the issuer';
  end if;

  if new.status <> 'PAID' or new.invoice_number is null then return new; end if;

  select jsonb_build_object(
    'name', t.name, 'tagline', t.tagline, 'logo', t.logo, 'address', t.address,
    'phone', t.phone, 'email', t.email, 'currency', coalesce(t.currency, 'INR'),
    'currencySymbol', coalesce(t.currency_symbol, '₹'),
    'gstin', nullif(btrim(s.gstin), ''), 'fssai', nullif(btrim(s.fssai), '')
  ), coalesce(t.tax_rate, 0)
  into strict v_restaurant, v_tax_rate
  from public.tenants t
  cross join lateral (
    select max(value) filter (where key = 'gstin') as gstin,
           max(value) filter (where key = 'fssai') as fssai
    from public.settings where tenant_id = t.id and key in ('gstin', 'fssai')
  ) s
  where t.id = new.tenant_id;

  select jsonb_build_object('name', btrim(t.name), 'seats', coalesce(t.seats, 0), 'area', coalesce(btrim(t.area), ''))
    into v_table from public.tables t
    where t.id = new.table_id and t.tenant_id = new.tenant_id and nullif(btrim(t.name), '') is not null;

  -- Invoice number, issue date and amounts already live in protected columns.
  new.invoice_identity := jsonb_build_object('restaurant', v_restaurant, 'table', v_table, 'taxRate', v_tax_rate);
  return new;
end;
$$;
revoke all on function public.capture_restaurant_invoice_identity() from public, anon, authenticated;
grant execute on function public.capture_restaurant_invoice_identity() to service_role;

create trigger capture_restaurant_invoice_identity
before insert or update of status, invoice_number, invoice_identity on public.table_checks
for each row execute function public.capture_restaurant_invoice_identity();
