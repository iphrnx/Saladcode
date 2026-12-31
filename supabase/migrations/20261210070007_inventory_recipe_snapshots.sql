-- Migration: 20261210070007_inventory_recipe_snapshots.sql
--
-- Immutable consumption snapshots tied to order_items. Preserves recipe
-- version, ingredient, quantity consumed, and unit cost at consumption time.
-- Historical order lines keep their snapshot even if the recipe changes.

create table if not exists public.inventory_recipe_snapshots (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  order_item_id uuid not null references public.order_items(id) on delete cascade,
  recipe_version integer not null,
  ingredient_id uuid not null references public.inventory_ingredients(id) on delete restrict,
  quantity_consumed numeric(12,4) not null check (quantity_consumed >= 0),
  unit_cost_at_consumption numeric(12,4) not null default 0,
  created_at timestamptz not null default now(),
  created_by uuid references public.profiles(id) on delete set null
);

-- Every other inventory table carries tenant_id so RLS and teardown can scope
-- it directly; a snapshot reached only through order_items would have needed a
-- join for both. Idempotent so a database built before this column landed
-- converges on the same shape.
alter table public.inventory_recipe_snapshots
  add column if not exists tenant_id uuid references public.tenants(id) on delete cascade;

update public.inventory_recipe_snapshots s
   set tenant_id = o.tenant_id
  from public.order_items oi
  join public.orders o on o.id = oi.order_id
 where s.order_item_id = oi.id and s.tenant_id is null;

alter table public.inventory_recipe_snapshots
  alter column tenant_id set not null;

alter table public.inventory_recipe_snapshots enable row level security;

drop policy if exists inventory_recipe_snapshots_service_role_all on public.inventory_recipe_snapshots;
create policy inventory_recipe_snapshots_service_role_all
  on public.inventory_recipe_snapshots
  for all
  to service_role
  using (true)
  with check (true);

revoke all on table public.inventory_recipe_snapshots from public, anon, authenticated;
grant select, insert, update, delete on table public.inventory_recipe_snapshots to service_role;

create index if not exists idx_inventory_recipe_snapshots_order_item
  on public.inventory_recipe_snapshots (order_item_id);
create index if not exists idx_inventory_recipe_snapshots_ingredient
  on public.inventory_recipe_snapshots (ingredient_id);
create index if not exists idx_inventory_recipe_snapshots_tenant
  on public.inventory_recipe_snapshots (tenant_id);
