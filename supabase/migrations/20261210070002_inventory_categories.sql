-- Migration: 20261210070002_inventory_categories.sql
--
-- Ingredient categories per tenant. Additive only.

create table if not exists public.inventory_categories (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  name text not null,
  sort_order integer not null default 0,
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (tenant_id, name)
);

alter table public.inventory_categories enable row level security;

drop policy if exists inventory_categories_service_role_all on public.inventory_categories;
create policy inventory_categories_service_role_all
  on public.inventory_categories
  for all
  to service_role
  using (true)
  with check (true);

revoke all on table public.inventory_categories from public, anon, authenticated;
grant select, insert, update, delete on table public.inventory_categories to service_role;
