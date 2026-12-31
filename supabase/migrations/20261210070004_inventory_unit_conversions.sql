-- Migration: 20261210070004_inventory_unit_conversions.sql
--
-- Compatible unit conversion factors per tenant. Enables automatic conversion
-- between compatible units (kg↔g, L↔ml) at reservation/consumption time.
-- Never converts incompatible measurement dimensions.

create table if not exists public.inventory_unit_conversions (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  from_unit text not null,
  to_unit text not null,
  factor numeric(12,6) not null check (factor > 0),
  active boolean not null default true,
  created_at timestamptz not null default now(),
  unique (tenant_id, from_unit, to_unit)
);

alter table public.inventory_unit_conversions enable row level security;

drop policy if exists inventory_unit_conversions_service_role_all on public.inventory_unit_conversions;
create policy inventory_unit_conversions_service_role_all
  on public.inventory_unit_conversions
  for all
  to service_role
  using (true)
  with check (true);

revoke all on table public.inventory_unit_conversions from public, anon, authenticated;
grant select, insert, update, delete on table public.inventory_unit_conversions to service_role;

create index if not exists idx_inventory_unit_conversions_tenant_lookup
  on public.inventory_unit_conversions (tenant_id, from_unit, to_unit, active);
