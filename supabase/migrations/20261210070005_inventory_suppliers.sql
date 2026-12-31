-- Migration: 20261210070005_inventory_suppliers.sql
--
-- Suppliers per tenant. Inline Add Supplier from the Purchases screen;
-- no separate supplier page.

create table if not exists public.inventory_suppliers (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  name text not null,
  contact_phone text,
  contact_email text,
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (tenant_id, name)
);

alter table public.inventory_suppliers enable row level security;

drop policy if exists inventory_suppliers_service_role_all on public.inventory_suppliers;
create policy inventory_suppliers_service_role_all
  on public.inventory_suppliers
  for all
  to service_role
  using (true)
  with check (true);

revoke all on table public.inventory_suppliers from public, anon, authenticated;
grant select, insert, update, delete on table public.inventory_suppliers to service_role;

create index if not exists idx_inventory_suppliers_tenant_active
  on public.inventory_suppliers (tenant_id, active);
