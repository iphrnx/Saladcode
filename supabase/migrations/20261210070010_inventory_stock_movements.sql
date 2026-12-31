-- Migration: 20261210070010_inventory_stock_movements.sql
--
-- Append-only stock movement ledger. Historical entries are never editable or
-- deletable through normal application operations. Corrections use auditable
-- compensating transactions (movement_type: purchase_reversal, stock_recovery,
-- adjustment). balance_after is the running balance after each movement.

create table if not exists public.inventory_stock_movements (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  ingredient_id uuid not null references public.inventory_ingredients(id) on delete restrict,
  movement_type text not null check (movement_type in (
    'purchase', 'opening_stock', 'consumption', 'wastage', 'adjustment',
    'purchase_reversal', 'stock_recovery'
  )),
  quantity numeric(12,4) not null,
  balance_after numeric(12,4) not null,
  reference_type text not null check (reference_type in ('order', 'purchase', 'adjustment', 'manual')),
  reference_id uuid,
  reference_line_id uuid,
  reason text,
  historical_unit_cost numeric(12,4),
  created_at timestamptz not null default now(),
  created_by uuid references public.profiles(id) on delete set null,
  idempotency_key text
);

-- A movement's sign must agree with its meaning. Without this, a caller could
-- record a 'consumption' that adds stock, or a 'purchase_reversal' that returns
-- nothing, and the ledger would still reconcile arithmetically while
-- misrepresenting history.
--
-- Added as a named constraint rather than inline: CREATE TABLE IF NOT EXISTS
-- skips a table that already exists, so a database that applied an earlier
-- version of this file would never gain an inline rule.
do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conrelid = 'public.inventory_stock_movements'::regclass
       and conname = 'inventory_movement_sign_matches_type'
  ) then
    alter table public.inventory_stock_movements
      add constraint inventory_movement_sign_matches_type
      check (case movement_type
        when 'purchase'          then quantity >= 0
        when 'opening_stock'     then quantity >= 0
        when 'stock_recovery'    then quantity >= 0
        when 'consumption'       then quantity <= 0
        when 'wastage'           then quantity <= 0
        when 'purchase_reversal' then quantity <= 0
        else true  -- adjustment: either direction is its purpose
      end);
  end if;
end $$;

alter table public.inventory_stock_movements enable row level security;

create unique index if not exists idx_inventory_stock_movements_idempotency_unique
  on public.inventory_stock_movements (tenant_id, idempotency_key)
  where idempotency_key is not null;

drop policy if exists inventory_stock_movements_service_role_all on public.inventory_stock_movements;
create policy inventory_stock_movements_service_role_all
  on public.inventory_stock_movements
  for all
  to service_role
  using (true)
  with check (true);

revoke all on table public.inventory_stock_movements from public, anon, authenticated;
grant select, insert, update, delete on table public.inventory_stock_movements to service_role;

create index if not exists idx_inventory_stock_movements_tenant_ingredient
  on public.inventory_stock_movements (tenant_id, ingredient_id, created_at);
create index if not exists idx_inventory_stock_movements_tenant_type
  on public.inventory_stock_movements (tenant_id, movement_type, created_at);
create unique index if not exists idx_inventory_stock_movements_idempotency_unique
  on public.inventory_stock_movements (tenant_id, idempotency_key)
  where idempotency_key is not null;
create index if not exists idx_inventory_stock_movements_reference
  on public.inventory_stock_movements (reference_type, reference_id);
