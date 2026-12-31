-- Migration: 20261210070001_inventory_settings.sql
--
-- Inventory opt-in settings per tenant. Additive only — no existing table,
-- column, or row is altered. Inventory is disabled by default for every tenant.

create table if not exists public.inventory_settings (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  inventory_enabled boolean not null default false,
  insufficient_stock_behavior text not null default 'warn'
    check (insufficient_stock_behavior in ('warn', 'block')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (tenant_id)
);

alter table public.inventory_settings enable row level security;

drop policy if exists inventory_settings_service_role_all on public.inventory_settings;
create policy inventory_settings_service_role_all
  on public.inventory_settings
  for all
  to service_role
  using (true)
  with check (true);

revoke all on table public.inventory_settings from public, anon, authenticated;
grant select, insert, update, delete on table public.inventory_settings to service_role;

create or replace function public.inventory_settings_enabled(p_tenant uuid)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_enabled boolean;
begin
  select inventory_enabled into v_enabled
    from public.inventory_settings
   where tenant_id = p_tenant
   limit 1;
  return coalesce(v_enabled, false);
end;
$$;

revoke execute on function public.inventory_settings_enabled(uuid) from public, anon, authenticated;
grant execute on function public.inventory_settings_enabled(uuid) to service_role;
