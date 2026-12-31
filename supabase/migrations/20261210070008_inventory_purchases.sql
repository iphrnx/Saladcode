-- Migration: 20261210070008_inventory_purchases.sql
--
-- Purchases and purchase items. Draft purchases do not affect stock.
-- Only received purchases increase stock, exactly once.

create table if not exists public.inventory_purchases (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  supplier_id uuid references public.inventory_suppliers(id) on delete set null,
  reference text not null,
  status text not null default 'draft' check (status in ('draft', 'received', 'reversed')),
  purchase_date timestamptz not null default now(),
  received_at timestamptz,
  received_by uuid references public.profiles(id) on delete set null,
  notes text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (tenant_id, reference)
);

alter table public.inventory_purchases enable row level security;

drop policy if exists inventory_purchases_service_role_all on public.inventory_purchases;
create policy inventory_purchases_service_role_all
  on public.inventory_purchases
  for all
  to service_role
  using (true)
  with check (true);

revoke all on table public.inventory_purchases from public, anon, authenticated;
grant select, insert, update, delete on table public.inventory_purchases to service_role;

create index if not exists idx_inventory_purchases_tenant_status
  on public.inventory_purchases (tenant_id, status);
create index if not exists idx_inventory_purchases_tenant_reference
  on public.inventory_purchases (tenant_id, reference);

-- Line items for a purchase.
create table if not exists public.inventory_purchase_items (
  id uuid primary key default gen_random_uuid(),
  purchase_id uuid not null references public.inventory_purchases(id) on delete cascade,
  ingredient_id uuid not null references public.inventory_ingredients(id) on delete restrict,
  quantity numeric(12,4) not null check (quantity >= 0),
  unit text not null,
  unit_cost numeric(12,4) not null default 0,
  received_quantity numeric(12,4) not null default 0 check (received_quantity >= 0),
  received boolean not null default false,
  created_at timestamptz not null default now()
);

alter table public.inventory_purchase_items enable row level security;

drop policy if exists inventory_purchase_items_service_role_all on public.inventory_purchase_items;
create policy inventory_purchase_items_service_role_all
  on public.inventory_purchase_items
  for all
  to service_role
  using (true)
  with check (true);

revoke all on table public.inventory_purchase_items from public, anon, authenticated;
grant select, insert, update, delete on table public.inventory_purchase_items to service_role;

create index if not exists idx_inventory_purchase_items_purchase
  on public.inventory_purchase_items (purchase_id);
create index if not exists idx_inventory_purchase_items_ingredient
  on public.inventory_purchase_items (ingredient_id);
