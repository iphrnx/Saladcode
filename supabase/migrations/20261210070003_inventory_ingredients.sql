-- Migration: 20261210070003_inventory_ingredients.sql
--
-- Ingredients with authoritative physical stock balance. Additive only.
-- stock_qty is updated only through stock_movements (append-only ledger),
-- never directly by application writes.

create table if not exists public.inventory_ingredients (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  category_id uuid references public.inventory_categories(id) on delete set null,
  name text not null,
  unit text not null,
  unit_cost numeric(12,4) not null default 0,
  min_stock numeric(12,4) not null default 0,
  stock_qty numeric(12,4) not null default 0,
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (tenant_id, name)
);

alter table public.inventory_ingredients enable row level security;

drop policy if exists inventory_ingredients_service_role_all on public.inventory_ingredients;
create policy inventory_ingredients_service_role_all
  on public.inventory_ingredients
  for all
  to service_role
  using (true)
  with check (true);

revoke all on table public.inventory_ingredients from public, anon, authenticated;
grant select, insert, update, delete on table public.inventory_ingredients to service_role;

create index if not exists idx_inventory_ingredients_tenant_active
  on public.inventory_ingredients (tenant_id, active);

create index if not exists idx_inventory_ingredients_tenant_category
  on public.inventory_ingredients (tenant_id, category_id);
