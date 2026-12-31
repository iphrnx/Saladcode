-- Migration: 20261210070009_inventory_stock_reservations.sql
--
-- Stock reservations: reserved but not yet consumed. Idempotent per
-- order-line + KOT scope. Prevents duplicate reservations across retries.

create table if not exists public.inventory_stock_reservations (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  order_id uuid not null references public.orders(id) on delete cascade,
  order_item_id uuid not null references public.order_items(id) on delete cascade,
  ingredient_id uuid not null references public.inventory_ingredients(id) on delete restrict,
  quantity numeric(12,4) not null check (quantity >= 0),
  status text not null default 'reserved'
    check (status in ('reserved', 'consumed', 'released')),
  reserved_at timestamptz not null default now(),
  released_at timestamptz,
  consumed_at timestamptz,
  idempotency_key text not null,
  unique (tenant_id, idempotency_key)
);

alter table public.inventory_stock_reservations enable row level security;

drop policy if exists inventory_stock_reservations_service_role_all on public.inventory_stock_reservations;
create policy inventory_stock_reservations_service_role_all
  on public.inventory_stock_reservations
  for all
  to service_role
  using (true)
  with check (true);

revoke all on table public.inventory_stock_reservations from public, anon, authenticated;
grant select, insert, update, delete on table public.inventory_stock_reservations to service_role;

create index if not exists idx_inventory_stock_reservations_tenant_status
  on public.inventory_stock_reservations (tenant_id, status);
create index if not exists idx_inventory_stock_reservations_order_item
  on public.inventory_stock_reservations (order_item_id);
create index if not exists idx_inventory_stock_reservations_idempotency
  on public.inventory_stock_reservations (tenant_id, idempotency_key);
