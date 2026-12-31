-- Migration: 20261210070006_inventory_recipes.sql
--
-- Recipe definitions mapping existing menu items to ingredients. One active
-- recipe per menu_item. Editing creates a new version; historical order lines
-- keep their consumed snapshot via inventory_recipe_snapshots.

create table if not exists public.inventory_recipes (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  menu_item_id uuid not null references public.menu_items(id) on delete cascade,
  version integer not null default 1,
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (tenant_id, menu_item_id)
);

alter table public.inventory_recipes enable row level security;

drop policy if exists inventory_recipes_service_role_all on public.inventory_recipes;
create policy inventory_recipes_service_role_all
  on public.inventory_recipes
  for all
  to service_role
  using (true)
  with check (true);

revoke all on table public.inventory_recipes from public, anon, authenticated;
grant select, insert, update, delete on table public.inventory_recipes to service_role;

create index if not exists idx_inventory_recipes_tenant_menu_item
  on public.inventory_recipes (tenant_id, menu_item_id);
create index if not exists idx_inventory_recipes_tenant_active
  on public.inventory_recipes (tenant_id, active);

-- Portion-wise ingredient quantities for a recipe.
create table if not exists public.inventory_recipe_items (
  id uuid primary key default gen_random_uuid(),
  recipe_id uuid not null references public.inventory_recipes(id) on delete cascade,
  ingredient_id uuid not null references public.inventory_ingredients(id) on delete restrict,
  portion_id text,  -- null = applies to all portions
  quantity numeric(12,4) not null check (quantity >= 0),
  ingredient_unit text not null,
  created_at timestamptz not null default now()
);

-- portion_id NULL means "applies to every portion", so two NULL rows for the
-- same recipe and ingredient are the same mapping, not two different ones. A
-- plain unique constraint treats NULLs as distinct, which let a duplicate slip
-- in and silently double-counted consumption for that ingredient.
--
-- Two partial indexes express this and hold on PostgreSQL 11+. The single
-- `UNIQUE (...) NULLS NOT DISTINCT` form would read better but needs
-- PostgreSQL 15, and the production server's major version has not been
-- checked from here.
create unique index if not exists inventory_recipe_items_unique_all_portions
  on public.inventory_recipe_items (recipe_id, ingredient_id)
  where portion_id is null;
create unique index if not exists inventory_recipe_items_unique_per_portion
  on public.inventory_recipe_items (recipe_id, ingredient_id, portion_id)
  where portion_id is not null;

-- A database that applied the earlier inline constraint still carries it,
-- weaker than the indexes above. Drop it so both paths converge.
alter table public.inventory_recipe_items
  drop constraint if exists inventory_recipe_items_recipe_id_ingredient_id_portion_id_key;

alter table public.inventory_recipe_items enable row level security;

drop policy if exists inventory_recipe_items_service_role_all on public.inventory_recipe_items;
create policy inventory_recipe_items_service_role_all
  on public.inventory_recipe_items
  for all
  to service_role
  using (true)
  with check (true);

revoke all on table public.inventory_recipe_items from public, anon, authenticated;
grant select, insert, update, delete on table public.inventory_recipe_items to service_role;

create index if not exists idx_inventory_recipe_items_recipe
  on public.inventory_recipe_items (recipe_id);
