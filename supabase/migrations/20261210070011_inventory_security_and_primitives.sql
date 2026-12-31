-- Migration: 20261210070011_inventory_security_and_primitives.sql
--
-- Security hardening and foundational transaction primitives for inventory.
-- Additive only — no existing table, column, or row is altered.
--
-- DESIGN NOTE — how immutability is actually enforced here
--
--   Earlier drafts used BEFORE UPDATE/DELETE guards keyed on a custom GUC.
--   Two defects made that wrong, and both were caught by testing rather than
--   reading:
--
--   1. `set <namespace>.<name>` in a function header raised
--      "permission denied to set parameter" (Supabase's postgres role is not
--      superuser), and the GUC-read form returned NULL when unset — so
--      `if not v_moving` evaluated to NULL and the guard PASSED EVERYTHING.
--      The tests that appeared to prove the guard worked were vacuous: stock
--      changed only through a path that never touched the blocked column.
--
--   2. A DELETE guard fires on FOREIGN KEY CASCADE. Deleting a tenant would
--      therefore have thrown STOCK_MOVEMENT_IMMUTABLE. Tenant deletion is a
--      live path (supabase/functions/auth compensates a failed account
--      deletion by deleting the tenant row), so the guard would have broken
--      production account deletion.
--
--   These grants use privilege revocation instead. Application code reaches
--   the database only as `service_role`, and:
--     * service_role gets UPDATE on inventory_ingredients for every column
--       EXCEPT stock_qty — the server cannot write the authoritative balance
--       directly, so every stock change must go through the definer function,
--       which also appends the ledger row;
--     * service_role gets no UPDATE, DELETE or TRUNCATE on
--       inventory_stock_movements at all — the ledger is append-only to the
--       application.
--   Privilege checks do not apply to FK cascade execution (verified), so
--   tenant deletion still cleans up inventory rows normally, and an
--   UPDATE-only trigger remains safe as defence in depth.

-- ---------------------------------------------------------------------------
-- 0. Retire the earlier GUC-keyed guards.
--
--    Those are removed rather than left in place: the flag could not be set by
--    this role, so the trigger silently rejected every stock write while
--    appearing to enforce one. Column-level grants below do the real work, and
--    a stale guard that can only misfire must not survive.
-- ---------------------------------------------------------------------------
drop trigger if exists trg_guard_inventory_ingredient_stock_qty on public.inventory_ingredients;
-- Left over from the same abandoned draft: a BEFORE DELETE trigger on tenants
-- that only set the flag nothing reads any more. Dropped so a database that
-- applied that draft converges with one built from these files.
drop trigger if exists trg_allow_inventory_cascade_on_tenant_delete on public.tenants;
drop function if exists public.allow_inventory_cascade_on_tenant_delete();
drop function if exists public.guard_inventory_ingredient_stock_qty();
drop function if exists public.inventory_admin_delete_allowed();

-- ---------------------------------------------------------------------------
-- 1. Ingredients: stock_qty is not writable by the application role.
-- ---------------------------------------------------------------------------
revoke all on table public.inventory_ingredients from public, anon, authenticated, service_role;

grant select on table public.inventory_ingredients to service_role;
-- stock_qty is excluded from INSERT as well as UPDATE: a new ingredient starts
-- at zero and its opening balance is set through inventory_apply_movement.
-- Granting INSERT on the column would let a caller seed an arbitrary balance
-- with no ledger row, permanently breaking balance-to-movement reconciliation.
grant insert (tenant_id, category_id, name, unit, unit_cost, min_stock, active)
  on table public.inventory_ingredients to service_role;
grant update (category_id, name, unit, unit_cost, min_stock, active, updated_at)
  on table public.inventory_ingredients to service_role;

-- ---------------------------------------------------------------------------
-- 2. Ledger: append-only. No UPDATE, no DELETE, no TRUNCATE for the app role.
-- ---------------------------------------------------------------------------
revoke all on table public.inventory_stock_movements from public, anon, authenticated, service_role;

grant select, insert on table public.inventory_stock_movements to service_role;

-- Defence in depth against a future SECURITY DEFINER function that tries to
-- rewrite history. UPDATE never occurs during FK cascade, so this is safe on
-- the tenant-deletion path.
create or replace function public.guard_inventory_stock_movements_immutable()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if tg_op = 'UPDATE' then
    raise exception 'STOCK_MOVEMENT_IMMUTABLE: use a compensating transaction instead'
      using errcode = '42501';
  end if;
  return new;
end;
$$;

revoke execute on function public.guard_inventory_stock_movements_immutable() from public, anon, authenticated;
grant execute on function public.guard_inventory_stock_movements_immutable() to service_role;

drop trigger if exists trg_guard_inventory_stock_movements_immutable on public.inventory_stock_movements;
create trigger trg_guard_inventory_stock_movements_immutable
  before update on public.inventory_stock_movements
  for each row execute function public.guard_inventory_stock_movements_immutable();

-- Reservations, purchase lines and snapshots are likewise not app-deletable:
-- corrections are recorded, not erased.
revoke delete, truncate on table
  public.inventory_stock_reservations,
  public.inventory_purchase_items,
  public.inventory_recipe_snapshots,
  public.inventory_recipe_items
  from service_role;

-- A received purchase has already moved stock; removing its row would leave the
-- ledger pointing at a purchase that no longer exists. Phase 3 exposes
-- draft-only deletion through a definer RPC rather than table access.
revoke delete, truncate on table public.inventory_purchases from service_role;

-- ---------------------------------------------------------------------------
-- 1b. Tenant teardown.
--
--     inventory_purchase_items, inventory_stock_reservations,
--     inventory_stock_movements and inventory_recipe_snapshots reference
--     inventory_ingredients ON DELETE RESTRICT so ingredient history can never
--     be dropped by accident. That restriction also fires on the cascade from a
--     tenant deletion, and PostgreSQL does not guarantee that the sibling
--     cascade removes the referencing rows first — it does not here, so
--     `delete from tenants` fails with a RESTRICT violation.
--
--     Tenant deletion is a live path, not a hypothetical: supabase/functions
--     /auth deletes the tenant row to compensate a failed account deletion.
--     Rather than weaken RESTRICT, the children are removed explicitly in
--     dependency order before the tenant row goes. The trigger is SECURITY
--     DEFINER so it runs with privileges the caller does not have, which keeps
--     every table above non-deletable by the application while teardown still
--     works.
-- ---------------------------------------------------------------------------
create or replace function public.cleanup_inventory_on_tenant_delete()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  delete from public.inventory_recipe_snapshots where tenant_id = old.id;
  delete from public.inventory_recipe_items
   where recipe_id in (select id from public.inventory_recipes where tenant_id = old.id);
  delete from public.inventory_recipes where tenant_id = old.id;
  delete from public.inventory_purchase_items
   where purchase_id in (select id from public.inventory_purchases where tenant_id = old.id);
  delete from public.inventory_purchases where tenant_id = old.id;
  delete from public.inventory_stock_reservations where tenant_id = old.id;
  delete from public.inventory_stock_movements where tenant_id = old.id;
  delete from public.inventory_ingredients where tenant_id = old.id;
  delete from public.inventory_unit_conversions where tenant_id = old.id;
  delete from public.inventory_suppliers where tenant_id = old.id;
  delete from public.inventory_categories where tenant_id = old.id;
  delete from public.inventory_settings where tenant_id = old.id;
  return old;
end;
$$;

revoke execute on function public.cleanup_inventory_on_tenant_delete() from public, anon, authenticated;
grant execute on function public.cleanup_inventory_on_tenant_delete() to service_role;

drop trigger if exists trg_cleanup_inventory_on_tenant_delete on public.tenants;
create trigger trg_cleanup_inventory_on_tenant_delete
  before delete on public.tenants
  for each row execute function public.cleanup_inventory_on_tenant_delete();

-- ---------------------------------------------------------------------------
-- 3. Unit conversion helper.
--    Returns NULL when no compatible path exists — never invents a conversion,
--    so a caller cannot silently consume a wrong quantity.
-- ---------------------------------------------------------------------------
create or replace function public.inventory_convert_units(
  p_tenant uuid, p_from_unit text, p_to_unit text, p_quantity numeric
) returns numeric
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select case
    when p_from_unit = p_to_unit then p_quantity
    else p_quantity * (
      select factor from public.inventory_unit_conversions
       where tenant_id = p_tenant and from_unit = p_from_unit
         and to_unit = p_to_unit and active
       limit 1
    )
  end;
$$;

revoke execute on function public.inventory_convert_units(uuid, text, text, numeric) from public, anon, authenticated;
grant execute on function public.inventory_convert_units(uuid, text, text, numeric) to service_role;

-- ---------------------------------------------------------------------------
-- 4. The single write path for every stock change.
--    Locks the ingredient row, appends the ledger entry, and moves the balance
--    in one transaction, so the two can never disagree.
--
--    Owned by the table owner, which is what grants it the stock_qty write that
--    service_role no longer has.
-- ---------------------------------------------------------------------------
create or replace function public.inventory_apply_movement(
  p_tenant uuid,
  p_ingredient_id uuid,
  p_movement_type text,
  p_quantity numeric,
  p_reference_type text,
  p_reference_id uuid default null,
  p_reference_line_id uuid default null,
  p_reason text default null,
  p_historical_unit_cost numeric default null,
  p_created_by uuid default null,
  p_idempotency_key text default null
) returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_current_stock numeric;
  v_new_stock numeric;
  v_movement_id uuid;
  v_existing uuid;
begin
  if p_quantity is null then
    raise exception 'INVALID_QUANTITY' using errcode = '22000';
  end if;

  -- Same key in the same transaction or a later one returns the recorded
  -- result instead of moving stock twice.
  if p_idempotency_key is not null then
    select id into v_existing
      from public.inventory_stock_movements
     where tenant_id = p_tenant and idempotency_key = p_idempotency_key
     limit 1;
    if v_existing is not null then
      return jsonb_build_object('ok', true, 'deduplicated', true, 'movement_id', v_existing);
    end if;
  end if;

  -- Row lock serializes concurrent movements on one ingredient.
  select stock_qty into v_current_stock
    from public.inventory_ingredients
   where id = p_ingredient_id and tenant_id = p_tenant
   for update;

  if not found then
    raise exception 'INGREDIENT_NOT_FOUND' using errcode = 'P0001';
  end if;

  v_new_stock := v_current_stock + p_quantity;

  insert into public.inventory_stock_movements (
    tenant_id, ingredient_id, movement_type, quantity, balance_after,
    reference_type, reference_id, reference_line_id, reason,
    historical_unit_cost, created_by, idempotency_key
  ) values (
    p_tenant, p_ingredient_id, p_movement_type, p_quantity, v_new_stock,
    p_reference_type, p_reference_id, p_reference_line_id, p_reason,
    p_historical_unit_cost, p_created_by, p_idempotency_key
  ) returning id into v_movement_id;

  update public.inventory_ingredients
     set stock_qty = v_new_stock,
         updated_at = now()
   where id = p_ingredient_id and tenant_id = p_tenant;

  return jsonb_build_object(
    'ok', true, 'deduplicated', false, 'movement_id', v_movement_id,
    'previous_stock', v_current_stock, 'new_stock', v_new_stock
  );
end;
$$;

revoke execute on function public.inventory_apply_movement(
  uuid, uuid, text, numeric, text, uuid, uuid, text, numeric, uuid, text
) from public, anon, authenticated;
grant execute on function public.inventory_apply_movement(
  uuid, uuid, text, numeric, text, uuid, uuid, text, numeric, uuid, text
) to service_role;

-- ---------------------------------------------------------------------------
-- 5. Reservation primitive (idempotent per order line + KOT).
--
--    Reserving does NOT touch physical stock. Available stock is derived
--    (physical minus outstanding reservations), so a reservation cannot
--    corrupt the balance and releasing one needs no compensating movement.
--    The physical deduction happens once, at consumption, via
--    inventory_apply_movement.
-- ---------------------------------------------------------------------------
create or replace function public.inventory_reserve_stock(
  p_tenant uuid,
  p_order_id uuid,
  p_order_item_id uuid,
  p_ingredient_id uuid,
  p_quantity numeric,
  p_kot_number integer default 1,
  p_created_by uuid default null
) returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_idem_key text;
  v_existing uuid;
  v_physical numeric;
  v_reserved numeric;
  v_available numeric;
  v_shortage numeric;
begin
  if p_quantity is null or p_quantity < 0 then
    raise exception 'INVALID_QUANTITY' using errcode = '22000';
  end if;

  v_idem_key := p_order_id::text || ':' || p_order_item_id::text || ':' || coalesce(p_kot_number, 1)::text;

  select id into v_existing
    from public.inventory_stock_reservations
   where tenant_id = p_tenant and idempotency_key = v_idem_key
   limit 1;
  if v_existing is not null then
    return jsonb_build_object('ok', true, 'deduplicated', true, 'reservation_id', v_existing);
  end if;

  -- Ingredient must belong to this tenant; never trust a caller-supplied id.
  select stock_qty into v_physical
    from public.inventory_ingredients
   where id = p_ingredient_id and tenant_id = p_tenant;
  if not found then
    raise exception 'INGREDIENT_NOT_FOUND' using errcode = 'P0001';
  end if;

  select coalesce(sum(quantity), 0) into v_reserved
    from public.inventory_stock_reservations
   where tenant_id = p_tenant and ingredient_id = p_ingredient_id
     and status = 'reserved';

  v_available := v_physical - v_reserved;
  v_shortage := greatest(0, p_quantity - v_available);

  if v_shortage > 0 then
    if (select insufficient_stock_behavior from public.inventory_settings
         where tenant_id = p_tenant) = 'block' then
      raise exception 'INSUFFICIENT_STOCK: need %, available %', p_quantity, v_available
        using errcode = 'P0001';
    end if;
    -- 'warn' (default): the reservation is recorded in full and the shortage
    -- is returned to the caller. It is never clamped to zero and never
    -- silently absorbed — clamping would understate consumption and leave the
    -- ledger unreconcilable against the kitchen's actual output.
  end if;

  insert into public.inventory_stock_reservations (
    tenant_id, order_id, order_item_id, ingredient_id, quantity, status, idempotency_key
  ) values (
    p_tenant, p_order_id, p_order_item_id, p_ingredient_id, p_quantity, 'reserved', v_idem_key
  ) returning id into v_existing;

  return jsonb_build_object(
    'ok', true, 'deduplicated', false, 'reservation_id', v_existing,
    'physical_stock', v_physical, 'reserved_before', v_reserved,
    'available_before', v_available, 'shortage', v_shortage
  );
end;
$$;

revoke execute on function public.inventory_reserve_stock(
  uuid, uuid, uuid, uuid, numeric, integer, uuid
) from public, anon, authenticated;
grant execute on function public.inventory_reserve_stock(
  uuid, uuid, uuid, uuid, numeric, integer, uuid
) to service_role;

-- ---------------------------------------------------------------------------
-- 6. Release a reservation (cancelled before preparation).
--    No stock movement: physical stock was never deducted.
-- ---------------------------------------------------------------------------
create or replace function public.inventory_release_reservation(
  p_tenant uuid, p_reservation_id uuid
) returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_status text;
begin
  update public.inventory_stock_reservations
     set status = 'released', released_at = now()
   where id = p_reservation_id and tenant_id = p_tenant and status = 'reserved'
     and released_at is null and consumed_at is null
   returning status into v_status;

  if not found then
    select status into v_status
      from public.inventory_stock_reservations
     where id = p_reservation_id and tenant_id = p_tenant;
    if v_status is null then
      return jsonb_build_object('ok', false, 'code', 'not_found');
    end if;
    return jsonb_build_object('ok', true, 'already', true, 'status', v_status);
  end if;

  return jsonb_build_object('ok', true, 'status', 'released');
end;
$$;

revoke execute on function public.inventory_release_reservation(uuid, uuid) from public, anon, authenticated;
grant execute on function public.inventory_release_reservation(uuid, uuid) to service_role;

-- ---------------------------------------------------------------------------
-- 7. Consume a reservation (order moves to preparing) exactly once.
--    Transitions the reservation and deducts physical stock in one transaction.
--    A repeat call sees 'consumed' and performs no second deduction.
-- ---------------------------------------------------------------------------
create or replace function public.inventory_consume_reservation(
  p_tenant uuid,
  p_reservation_id uuid,
  p_reason text default null,
  p_created_by uuid default null
) returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_res public.inventory_stock_reservations%rowtype;
  v_cost numeric;
  v_movement jsonb;
begin
  select * into v_res
    from public.inventory_stock_reservations
   where id = p_reservation_id and tenant_id = p_tenant
   for update;

  if not found then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;
  if v_res.status = 'consumed' then
    return jsonb_build_object('ok', true, 'already', true);
  end if;
  if v_res.status <> 'reserved' then
    return jsonb_build_object('ok', false, 'code', 'not_reserved', 'status', v_res.status);
  end if;

  select unit_cost into v_cost
    from public.inventory_ingredients
   where id = v_res.ingredient_id and tenant_id = p_tenant;

  update public.inventory_stock_reservations
     set status = 'consumed', consumed_at = now()
   where id = p_reservation_id and tenant_id = p_tenant and status = 'reserved';

  -- Reservation keys are unique per tenant, so this key can only be issued
  -- once; a retried call returns early on the 'consumed' status above.
  v_movement := public.inventory_apply_movement(
    p_tenant, v_res.ingredient_id, 'consumption', -v_res.quantity,
    'order', v_res.order_id, v_res.order_item_id,
    coalesce(nullif(trim(p_reason), ''), 'Consumed for order line'),
    v_cost, p_created_by, 'consume:' || p_reservation_id::text
  );

  return jsonb_build_object('ok', true, 'movement', v_movement);
end;
$$;

revoke execute on function public.inventory_consume_reservation(uuid, uuid, text, uuid) from public, anon, authenticated;
grant execute on function public.inventory_consume_reservation(uuid, uuid, text, uuid) to service_role;

-- ---------------------------------------------------------------------------
-- 8. Available stock helper (derived, never stored).
-- ---------------------------------------------------------------------------
create or replace function public.inventory_available_stock(p_tenant uuid, p_ingredient_id uuid)
returns numeric
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select i.stock_qty - coalesce((
           select sum(r.quantity) from public.inventory_stock_reservations r
            where r.tenant_id = i.tenant_id and r.ingredient_id = i.id
              and r.status = 'reserved'
         ), 0)
    from public.inventory_ingredients i
   where i.tenant_id = p_tenant and i.id = p_ingredient_id;
$$;

revoke execute on function public.inventory_available_stock(uuid, uuid) from public, anon, authenticated;
grant execute on function public.inventory_available_stock(uuid, uuid) to service_role;

-- ---------------------------------------------------------------------------
-- 9. Purchase receipt: increases stock once and revalues at moving weighted
--    average cost.
--
--    Moving weighted average:
--      new_cost = (old_stock * old_cost + received * purchase_cost)
--                 / (old_stock + received)
--    computed entirely in numeric, so the average never drifts through binary
--    rounding. A receipt into zero-cost, zero-stock stock takes the purchase
--    cost directly.
--
--    The purchase row is locked and re-checked, so two clerks confirming the
--    same purchase — or one clerk retrying after a timeout — cannot double the
--    stock. The second call sees status='received' and reports deduplicated.
-- ---------------------------------------------------------------------------
create or replace function public.inventory_receive_purchase(
  p_tenant uuid,
  p_purchase uuid,
  p_received_by uuid default null,
  p_idempotency_key text default null
) returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_purchase public.inventory_purchases%rowtype;
  v_item public.inventory_purchase_items%rowtype;
  v_stock numeric;
  v_cost numeric;
  v_new_cost numeric;
  v_qty numeric;
  v_movement jsonb;
  v_received_lines int := 0;
begin
  select * into v_purchase
    from public.inventory_purchases
   where id = p_purchase and tenant_id = p_tenant
   for update;

  if not found then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;

  if v_purchase.status = 'received' then
    return jsonb_build_object('ok', true, 'deduplicated', true, 'status', 'received');
  end if;
  if v_purchase.status <> 'draft' then
    return jsonb_build_object('ok', false, 'code', 'not_draft', 'status', v_purchase.status);
  end if;

  for v_item in
    select * from public.inventory_purchase_items
     where purchase_id = p_purchase
     order by id
  loop
    -- A line records what actually arrived; fall back to ordered quantity.
    v_qty := case
      when v_item.received_quantity > 0 then v_item.received_quantity
      when v_item.received then v_item.quantity
      else v_item.quantity
    end;

    if v_qty <= 0 then
      continue;
    end if;

    select stock_qty, unit_cost into v_stock, v_cost
      from public.inventory_ingredients
     where id = v_item.ingredient_id and tenant_id = p_tenant
     for update;

    if not found then
      raise exception 'INGREDIENT_NOT_FOUND: %', v_item.ingredient_id
        using errcode = 'P0001';
    end if;

    -- A balance at or below zero has no meaningful average to weight against.
    -- Warn-mode shortages can legitimately drive stock negative, and blending
    -- a negative quantity would produce a negative unit cost, so the incoming
    -- purchase cost becomes the average instead.
    if v_stock <= 0 or (v_stock + v_qty) <= 0 then
      v_new_cost := v_item.unit_cost;
    else
      v_new_cost := (v_stock * v_cost + v_qty * v_item.unit_cost) / (v_stock + v_qty);
    end if;

    v_movement := public.inventory_apply_movement(
      p_tenant, v_item.ingredient_id, 'purchase', v_qty,
      'purchase', p_purchase, v_item.id,
      'Purchase receipt ' || v_purchase.reference,
      v_item.unit_cost, p_received_by,
      coalesce(p_idempotency_key, 'receive:' || p_purchase::text) || ':' || v_item.id::text
    );

    -- Revalue at the new average. The movement already recorded the line's own
    -- historical cost, so earlier consumption keeps the price it used.
    update public.inventory_ingredients
       set unit_cost = round(v_new_cost, 4)
     where id = v_item.ingredient_id and tenant_id = p_tenant;

    update public.inventory_purchase_items
       set received = true,
           received_quantity = v_qty
     where id = v_item.id;

    v_received_lines := v_received_lines + 1;
  end loop;

  update public.inventory_purchases
     set status = 'received',
         received_at = now(),
         received_by = p_received_by,
         updated_at = now()
   where id = p_purchase and tenant_id = p_tenant;

  return jsonb_build_object(
    'ok', true, 'deduplicated', false,
    'reference', v_purchase.reference,
    'lines_received', v_received_lines,
    'status', 'received'
  );
end;
$$;

revoke execute on function public.inventory_receive_purchase(uuid, uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.inventory_receive_purchase(uuid, uuid, uuid, text) to service_role;

-- ---------------------------------------------------------------------------
-- 10. Purchase reversal as a compensating transaction.
--
--     The original movement is never edited or deleted. A reversal appends a
--     negative movement of type 'purchase_reversal' and returns the goods, so
--     the audit trail shows both the receipt and the correction.
--
--     Weighted average cost is deliberately left unchanged: under moving
--     average, inventory is removed at the current average, which is what the
--     reversal does. Re-deriving the average from the reversed line would
--     rewrite the cost already absorbed by intervening consumption.
--
--     If some of the stock has since been used, the reversal still applies in
--     full and the balance goes negative rather than being clamped — the
--     shortage is a real discrepancy and must stay visible for reconciliation.
-- ---------------------------------------------------------------------------
create or replace function public.inventory_reverse_purchase(
  p_tenant uuid,
  p_purchase uuid,
  p_actor uuid default null,
  p_reason text default null,
  p_idempotency_key text default null
) returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_purchase public.inventory_purchases%rowtype;
  v_item public.inventory_purchase_items%rowtype;
  v_movement jsonb;
  v_lines int := 0;
begin
  select * into v_purchase
    from public.inventory_purchases
   where id = p_purchase and tenant_id = p_tenant
   for update;

  if not found then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;
  if v_purchase.status = 'reversed' then
    return jsonb_build_object('ok', true, 'already', true, 'status', 'reversed');
  end if;
  if v_purchase.status <> 'received' then
    return jsonb_build_object('ok', false, 'code', 'not_received', 'status', v_purchase.status);
  end if;

  for v_item in
    select * from public.inventory_purchase_items
     where purchase_id = p_purchase and received
     order by id
  loop
    v_movement := public.inventory_apply_movement(
      p_tenant, v_item.ingredient_id, 'purchase_reversal', -v_item.received_quantity,
      'purchase', p_purchase, v_item.id,
      coalesce(nullif(trim(p_reason), ''), 'Reversal of purchase ' || v_purchase.reference),
      v_item.unit_cost, p_actor,
      coalesce(p_idempotency_key, 'reverse:' || p_purchase::text) || ':' || v_item.id::text
    );

    update public.inventory_purchase_items
       set received = false
     where id = v_item.id;

    v_lines := v_lines + 1;
  end loop;

  update public.inventory_purchases
     set status = 'reversed',
         updated_at = now()
   where id = p_purchase and tenant_id = p_tenant;

  return jsonb_build_object(
    'ok', true, 'already', false,
    'reference', v_purchase.reference,
    'lines_reversed', v_lines,
    'status', 'reversed'
  );
end;
$$;

revoke execute on function public.inventory_reverse_purchase(uuid, uuid, uuid, text, text) from public, anon, authenticated;
grant execute on function public.inventory_reverse_purchase(uuid, uuid, uuid, text, text) to service_role;
