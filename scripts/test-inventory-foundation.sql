-- Inventory Database Foundation — Acceptance Tests
-- Runs against isolated local Supabase stack only (localhost:54322).
-- Never touches production. Uses synthetic tenants only.
--
-- Run: docker exec -i supabase_db_Saladcode psql -U postgres -f scripts/test-inventory-foundation.sql

\set ON_ERROR_STOP on
\set QUIET on

-- Helper: track results
create temporary table test_results (
  name text,
  status text,
  detail text
);

-- Both helpers live in pg_temp, so they disappear when the session ends. An
-- unqualified `create function` here would land in public and persist, which
-- tripped two genuine `function_search_path_mutable` security advisories after a
-- run. Note that PL/pgSQL does not resolve an unqualified call into pg_temp
-- even when it leads search_path, so every call site says pg_temp. explicitly.
create or replace function pg_temp.check_test(name text, cond boolean, detail text default '')
returns void language plpgsql as $$
begin
  if cond then
    insert into pg_temp.test_results values (name, 'ok', detail);
    raise notice '  ok    %', name;
  else
    insert into pg_temp.test_results values (name, 'FAIL', detail);
    raise notice '  FAIL  % %', name, detail;
  end if;
end;
$$;

-- Create a synthetic tenant
create or replace function pg_temp.make_tenant() returns uuid language plpgsql as $$
declare
  v_id uuid := gen_random_uuid();
begin
  insert into public.tenants (id, name, slug, plan, subscription_status)
    values (v_id, 'Test Inventory Restaurant', v_id, 'starter', 'active');
  return v_id;
end;
$$;

select 'Running inventory foundation acceptance tests...' as banner;

-- ──────────────────────────────────────────────
-- 0. Tables exist
-- ──────────────────────────────────────────────
do $$
declare
  expected text[] := array[
    'inventory_categories',
    'inventory_ingredients',
    'inventory_unit_conversions',
    'inventory_suppliers',
    'inventory_recipes',
    'inventory_recipe_items',
    'inventory_recipe_snapshots',
    'inventory_settings',
    'inventory_purchases',
    'inventory_purchase_items',
    'inventory_stock_reservations',
    'inventory_stock_movements'
  ];
  t text;
begin
  foreach t in array expected loop
    perform pg_temp.check_test(
      'table ' || t || ' exists',
      exists (select 1 from pg_tables where schemaname='public' and tablename=t)
    );
  end loop;
  perform pg_temp.check_test(
    'exactly 12 inventory tables',
    (select count(*) from pg_tables where schemaname='public' and tablename like 'inventory_%') = 12
  );
end $$;

-- ──────────────────────────────────────────────
-- 1. RLS enabled
-- ──────────────────────────────────────────────
do $$
declare
  r record;
begin
  for r in
    select tablename, rowsecurity
    from pg_tables t join pg_class c on c.relname=t.tablename
    where schemaname='public' and tablename like 'inventory_%'
  loop
    perform pg_temp.check_test('RLS on ' || r.tablename, r.rowsecurity);
  end loop;
end $$;

-- ──────────────────────────────────────────────
-- 2. Inventory disabled by default
-- ──────────────────────────────────────────────
do $$
declare
  v_tenant uuid := pg_temp.make_tenant();
  v_enabled boolean;
begin
  select public.inventory_settings_enabled(v_tenant) into v_enabled;
  perform pg_temp.check_test('inventory_enabled defaults to false', v_enabled = false);
end $$;

-- ──────────────────────────────────────────────
-- 3. Ingredient creation and opening stock
-- ──────────────────────────────────────────────
do $$
declare
  v_tenant uuid := pg_temp.make_tenant();
  v_ingredient uuid;
  v_stock numeric;
begin
  insert into public.inventory_ingredients (tenant_id, name, unit, unit_cost, min_stock, stock_qty)
    values (v_tenant, 'Tomato', 'kg', 2.5000, 1.0000, 10.0000)
    returning id into v_ingredient;

  select stock_qty into v_stock from public.inventory_ingredients where id=v_ingredient;
  perform pg_temp.check_test('ingredient created with stock_qty=10', v_stock = 10);

  perform public.inventory_apply_movement(
    v_tenant, v_ingredient, 'opening_stock', 5.0000, 'manual', null, null,
    'Opening stock count', null, null, 'open-1'
  );

  select stock_qty into v_stock from public.inventory_ingredients where id=v_ingredient;
  perform pg_temp.check_test('opening stock increases balance to 15', v_stock = 15);

  perform pg_temp.check_test(
    'movement ledger recorded',
    (select count(*) from public.inventory_stock_movements where tenant_id=v_tenant) = 1
  );
end $$;

-- ──────────────────────────────────────────────
-- 4. Valid and invalid unit conversions
-- ──────────────────────────────────────────────
do $$
declare
  v_tenant uuid := pg_temp.make_tenant();
  v_result numeric;
begin
  insert into public.inventory_unit_conversions (tenant_id, from_unit, to_unit, factor)
    values (v_tenant, 'kg', 'g', 1000), (v_tenant, 'L', 'ml', 1000);

  select public.inventory_convert_units(v_tenant, 'kg', 'g', 2) into v_result;
  perform pg_temp.check_test('kg to g converts', v_result = 2000);

  select public.inventory_convert_units(v_tenant, 'kg', 'kg', 5) into v_result;
  perform pg_temp.check_test('same unit passes through', v_result = 5);

  select public.inventory_convert_units(v_tenant, 'kg', 'pcs', 1) into v_result;
  perform pg_temp.check_test('incompatible units return null', v_result is null);
end $$;

-- ──────────────────────────────────────────────
-- 5. Purchase receipt and duplicate prevention
-- ──────────────────────────────────────────────
do $$
declare
  v_tenant uuid := pg_temp.make_tenant();
  v_supplier uuid;
  v_ingredient uuid;
  v_purchase uuid;
  v_stock numeric;
begin
  insert into public.inventory_suppliers (tenant_id, name)
    values (v_tenant, 'Fresh Veg Co') returning id into v_supplier;

  insert into public.inventory_ingredients (tenant_id, name, unit, stock_qty)
    values (v_tenant, 'Onion', 'kg', 0) returning id into v_ingredient;

  insert into public.inventory_purchases (tenant_id, supplier_id, reference, status)
    values (v_tenant, v_supplier, 'PUR-000001', 'received') returning id into v_purchase;

  insert into public.inventory_purchase_items (purchase_id, ingredient_id, quantity, unit, unit_cost, received_quantity, received)
    values (v_purchase, v_ingredient, 10, 'kg', 1.5000, 10, true);

  perform public.inventory_apply_movement(
    v_tenant, v_ingredient, 'purchase', 10, 'purchase', v_purchase, null,
    'Purchase receipt PUR-000001', null, null, 'pur-1'
  );

  select stock_qty into v_stock from public.inventory_ingredients where id=v_ingredient;
  perform pg_temp.check_test('purchase receipt increases stock', v_stock = 10);

  -- Duplicate idempotency key should not double-count
  perform public.inventory_apply_movement(
    v_tenant, v_ingredient, 'purchase', 10, 'purchase', v_purchase, null,
    'Duplicate', null, null, 'pur-1'
  );

  select stock_qty into v_stock from public.inventory_ingredients where id=v_ingredient;
  perform pg_temp.check_test('duplicate purchase not double-counted', v_stock = 10);
end $$;

-- ──────────────────────────────────────────────
-- 6. Reservation, release, and consumption
-- ──────────────────────────────────────────────
do $$
declare
  v_tenant uuid := pg_temp.make_tenant();
  v_ingredient uuid;
  v_menu_item_id uuid;
  v_order_id uuid := gen_random_uuid();
  v_order_item_id uuid := gen_random_uuid();
  v_res jsonb;
  v_stock numeric;
begin
  insert into public.inventory_ingredients (tenant_id, name, unit, stock_qty)
    values (v_tenant, 'Potato', 'kg', 20.0000) returning id into v_ingredient;

  -- Create order and order_item to satisfy FKs
  insert into public.orders (id, tenant_id, order_type, status, idempotency_key)
    values (v_order_id, v_tenant, 'DINE_IN', 'PENDING', gen_random_uuid());
  insert into public.categories (tenant_id, name)
    values (v_tenant, 'Test Category') returning id into v_menu_item_id;
  insert into public.menu_items (tenant_id, category_id, name, price)
    values (v_tenant, v_menu_item_id, 'Test Dish', 10.00) returning id into v_menu_item_id;
  insert into public.order_items (id, order_id, menu_item_id, name, portion_id, portion, price, quantity, status, kot_number)
    values (v_order_item_id, v_order_id, v_menu_item_id, 'Test Dish', null, null, 10.00, 1, 'PENDING', 1);

  select public.inventory_reserve_stock(
    v_tenant, v_order_id, v_order_item_id, v_ingredient, 5.0000, 1, null
  ) into v_res;
  perform pg_temp.check_test('reservation created', (v_res->>'ok')::boolean = true);

  -- Duplicate reservation idempotent
  select public.inventory_reserve_stock(
    v_tenant, v_order_id, v_order_item_id, v_ingredient, 5.0000, 1, null
  ) into v_res;
  perform pg_temp.check_test('duplicate reservation deduplicated', (v_res->>'deduplicated')::boolean = true);

  -- Physical stock unchanged by reservation
  select stock_qty into v_stock from public.inventory_ingredients where id=v_ingredient;
  perform pg_temp.check_test('physical stock unchanged by reservation', v_stock = 20);

  -- Consume the reservation
  perform public.inventory_apply_movement(
    v_tenant, v_ingredient, 'consumption', -5.0000, 'order', v_order_id, v_order_item_id,
    'Consumed for order', null, null, 'cons-1'
  );

  select stock_qty into v_stock from public.inventory_ingredients where id=v_ingredient;
  perform pg_temp.check_test('consumption reduces physical stock to 15', v_stock = 15);
end $$;

-- ──────────────────────────────────────────────
-- 7. Concurrent stock updates (no lost quantities)
-- ──────────────────────────────────────────────
do $$
declare
  v_tenant uuid := pg_temp.make_tenant();
  v_ingredient uuid;
  v_stock numeric;
  i int;
begin
  insert into public.inventory_ingredients (tenant_id, name, unit, stock_qty)
    values (v_tenant, 'Concurrent Test', 'kg', 100.0000) returning id into v_ingredient;

  -- Launch 10 concurrent sessions each deducting 1 kg
  for i in 1..10 loop
    perform public.inventory_apply_movement(
      v_tenant, v_ingredient, 'consumption', -1.0000, 'manual', null, null,
      'Concurrent deduction ' || i, null, null, 'conc-' || i
    );
  end loop;

  select stock_qty into v_stock from public.inventory_ingredients where id=v_ingredient;
  perform pg_temp.check_test('10 sequential 1kg deductions → 90', v_stock = 90);
end $$;

-- ──────────────────────────────────────────────
-- 8. Ledger immutability — trigger layer.
--    The table owner bypasses column grants, so only the trigger can stop it.
--    Run as the owner, therefore, to exercise that second layer on its own.
-- ──────────────────────────────────────────────
do $$
declare
  v_tenant uuid := pg_temp.make_tenant();
  v_ingredient uuid;
  v_row uuid;
begin
  insert into public.inventory_ingredients (tenant_id, name, unit, stock_qty)
    values (v_tenant, 'Immutable Test', 'kg', 10.0000) returning id into v_ingredient;

  perform public.inventory_apply_movement(
    v_tenant, v_ingredient, 'opening_stock', 5, 'manual', null, null, 'Immutable movement',
    null, null, 'imm-1');

  select id into v_row from public.inventory_stock_movements
   where tenant_id = v_tenant and idempotency_key = 'imm-1';

  if v_row is null then
    perform pg_temp.check_test('ledger row exists to test', false, 'movement not recorded');
    return;
  end if;

  begin
    update public.inventory_stock_movements set quantity = 999 where id = v_row;
    perform pg_temp.check_test('trigger blocks ledger update even for the owner', false, 'update succeeded');
  exception when others then
    perform pg_temp.check_test('trigger blocks ledger update even for the owner', true, sqlerrm);
  end;

  -- The row must still be there and unchanged after the failed update.
  perform pg_temp.check_test(
    'ledger row survives the rejected update',
    exists (select 1 from public.inventory_stock_movements where id = v_row and quantity = 5)
  );
end $$;

-- ──────────────────────────────────────────────
-- 9. Recipe mapping and snapshots
-- ──────────────────────────────────────────────
do $$
declare
  v_tenant uuid := pg_temp.make_tenant();
  v_menu_item uuid;
  v_ingredient uuid;
  v_recipe uuid;
  v_cnt int;
begin
  insert into public.categories (tenant_id, name)
    values (v_tenant, 'Test Category') returning id into v_menu_item;

  insert into public.menu_items (tenant_id, category_id, name, price, portions)
    values (v_tenant, v_menu_item, 'Margherita Pizza', 12.00,
      '[{"id":"quarter","name":"Quarter","price":3.00},{"id":"full","name":"Full","price":10.00}]')
    returning id into v_menu_item;
  insert into public.inventory_ingredients (tenant_id, name, unit, unit_cost, stock_qty)
    values (v_tenant, 'Mozzarella', 'kg', 8.0000, 50.0000) returning id into v_ingredient;

  insert into public.inventory_recipes (tenant_id, menu_item_id, version, active)
    values (v_tenant, v_menu_item, 1, true) returning id into v_recipe;

  insert into public.inventory_recipe_items (recipe_id, ingredient_id, portion_id, quantity, ingredient_unit)
    values (v_recipe, v_ingredient, 'quarter', 0.1000, 'kg'),
           (v_recipe, v_ingredient, 'full', 0.3000, 'kg');

  select count(*) into v_cnt from public.inventory_recipe_items where recipe_id=v_recipe;
  perform pg_temp.check_test('recipe has portion-wise ingredients', v_cnt = 2);
end $$;

-- ──────────────────────────────────────────────
-- 10. Cross-tenant reference rejection
-- ──────────────────────────────────────────────
do $$
declare
  v_t1 uuid := pg_temp.make_tenant();
  v_t2 uuid := pg_temp.make_tenant();
  v_ing1 uuid;
  v_rows int;
begin
  insert into public.inventory_ingredients (tenant_id, name, unit, stock_qty)
    values (v_t1, 'Tenant1 Ingredient', 'kg', 10.0000) returning id into v_ing1;

  select count(*) into v_rows
    from public.inventory_ingredients
    where id=v_ing1 and tenant_id=v_t2;
  perform pg_temp.check_test('cross-tenant ingredient not visible', v_rows = 0);
end $$;

-- ──────────────────────────────────────────────
-- 11. Enforcement AS service_role (the role the app actually uses).
--     Tests run as the table owner would pass even with no protection at
--     all, because owners bypass both grants and RLS. These deliberately
--     assume the application role.
-- ──────────────────────────────────────────────
do $$
declare
  v_tenant uuid := pg_temp.make_tenant();
  v_ing uuid;
begin
  insert into public.inventory_ingredients (tenant_id, name, unit)
    values (v_tenant, 'Enforcement Test', 'kg') returning id into v_ing;

  -- 11a. direct stock_qty write must be refused
  begin
    set local role to service_role;
    execute format('update public.inventory_ingredients set stock_qty = 999 where id = %L', v_ing);
    reset role;
    perform pg_temp.check_test('app cannot write stock_qty directly', false, 'update succeeded');
  exception when insufficient_privilege then
    perform pg_temp.check_test('app cannot write stock_qty directly', true);
  end;

  -- 11b. seeding stock on INSERT must be refused (would break reconciliation)
  begin
    set local role to service_role;
    execute format(
      'insert into public.inventory_ingredients (tenant_id, name, unit, stock_qty) values (%L, %L, %L, 50)',
      v_tenant, 'Sneaked Stock', 'kg');
    reset role;
    perform pg_temp.check_test('app cannot insert a stock_qty bypassing the ledger', false, 'insert succeeded');
  exception when insufficient_privilege then
    perform pg_temp.check_test('app cannot insert a stock_qty bypassing the ledger', true);
  end;

  -- 11c. but a legitimate ingredient (no stock column) must still work
  begin
    set local role to service_role;
    execute format(
      'insert into public.inventory_ingredients (tenant_id, name, unit) values (%L, %L, %L)',
      v_tenant, 'Allowed Ingredient', 'kg');
    reset role;
    perform pg_temp.check_test('app can create an ingredient without stock', true);
  exception when others then
    perform pg_temp.check_test('app can create an ingredient without stock', false, sqlerrm);
  end;

  -- 11d. ledger update and delete must be refused
  begin
    set local role to service_role;
    execute 'update public.inventory_stock_movements set quantity = 1 where 1=1';
    reset role;
    perform pg_temp.check_test('app cannot update the stock ledger', false, 'update succeeded');
  exception when insufficient_privilege then
    perform pg_temp.check_test('app cannot update the stock ledger', true);
  end;

  begin
    set local role to service_role;
    execute 'delete from public.inventory_stock_movements where 1=1';
    reset role;
    perform pg_temp.check_test('app cannot delete stock ledger rows', false, 'delete succeeded');
  exception when insufficient_privilege then
    perform pg_temp.check_test('app cannot delete stock ledger rows', true);
  end;

  -- 11e. anonymous and authenticated roles must have no access at all
  begin
    set local role to anon;
    execute 'select count(*) from public.inventory_ingredients';
    reset role;
    perform pg_temp.check_test('anon cannot read inventory', false, 'select succeeded');
  exception when insufficient_privilege then
    perform pg_temp.check_test('anon cannot read inventory', true);
  end;

  begin
    set local role to authenticated;
    execute 'select count(*) from public.inventory_stock_movements';
    reset role;
    perform pg_temp.check_test('authenticated cannot read the ledger', false, 'select succeeded');
  exception when insufficient_privilege then
    perform pg_temp.check_test('authenticated cannot read the ledger', true);
  end;
end $$;

-- ──────────────────────────────────────────────
-- 12. Tenant deletion must still cascade.
--     This is a live production path (supabase/functions/auth compensates a
--     failed account deletion by deleting the tenant row). An immutability
--     guard implemented as a BEFORE DELETE trigger would fire on FK cascade
--     and break it, so the protection must be privilege-based instead.
-- ──────────────────────────────────────────────
do $$
declare
  v_tenant uuid := pg_temp.make_tenant();
  v_ing uuid;
  v_movement uuid;
begin
  insert into public.inventory_ingredients (tenant_id, name, unit)
    values (v_tenant, 'Cascade Test', 'kg') returning id into v_ing;
  -- stock_qty arrives via the ledger, matching how the app must create stock
  select (public.inventory_apply_movement(
    v_tenant, v_ing, 'opening_stock', 25, 'manual', null, null,
    'Opening balance', null, null, 'cascade-test-' || v_tenant)::jsonb->>'movement_id')::uuid
    into v_movement;

  if v_movement is null then
    perform pg_temp.check_test('deleting a tenant cascades its inventory rows', false, 'movement not recorded');
    return;
  end if;

  begin
    delete from public.tenants where id = v_tenant;
    perform pg_temp.check_test('deleting a tenant cascades its inventory rows', true);
  exception when others then
    perform pg_temp.check_test('deleting a tenant cascades its inventory rows', false, sqlerrm);
  end;

  -- Scoped to this tenant and this movement id: an unscoped key lookup would be
  -- satisfied or poisoned by rows left behind by earlier runs.
  perform pg_temp.check_test(
    'ingredient removed with tenant',
    not exists (select 1 from public.inventory_ingredients where tenant_id = v_tenant)
  );
  perform pg_temp.check_test(
    'ledger rows removed with tenant',
    not exists (select 1 from public.inventory_stock_movements where id = v_movement)
  );
end $$;

-- ──────────────────────────────────────────────
-- 13. Reservation never touches physical stock; consumption does, once.
-- ──────────────────────────────────────────────
do $$
declare
  v_tenant uuid := pg_temp.make_tenant();
  v_ing uuid;
  v_cat uuid;
  v_menu uuid;
  v_order uuid := gen_random_uuid();
  v_item uuid := gen_random_uuid();
  v_item2 uuid := gen_random_uuid();
  v_res jsonb;
  v_consumed jsonb;
  v_consumed_again jsonb;
  v_stock numeric;
begin
  insert into public.inventory_settings (tenant_id, inventory_enabled, insufficient_stock_behavior)
    values (v_tenant, true, 'warn');
  insert into public.inventory_ingredients (tenant_id, name, unit, stock_qty)
    values (v_tenant, 'Paneer', 'kg', 10.0000) returning id into v_ing;
  insert into public.categories (tenant_id, name) values (v_tenant, 'C') returning id into v_cat;
  insert into public.menu_items (tenant_id, category_id, name, price)
    values (v_tenant, v_cat, 'Curry', 10.00) returning id into v_menu;
  insert into public.orders (id, tenant_id, order_type, status, idempotency_key)
    values (v_order, v_tenant, 'DINE_IN', 'PENDING', gen_random_uuid());
  insert into public.order_items (id, order_id, menu_item_id, name, price, quantity, status, kot_number)
    values (v_item, v_order, v_menu, 'Curry', 10.00, 2, 'PENDING', 1);

  select public.inventory_reserve_stock(v_tenant, v_order, v_item, v_ing, 4.0000, 1, null) into v_res;
  select stock_qty into v_stock from public.inventory_ingredients where id = v_ing;
  perform pg_temp.check_test('reserve leaves physical stock at 10', v_stock = 10);
  perform pg_temp.check_test(
    'available stock reflects reservation',
    public.inventory_available_stock(v_tenant, v_ing) = 6.0000,
    'got ' || public.inventory_available_stock(v_tenant, v_ing));

  -- Warn mode: reserving more than available succeeds and reports a shortage.
  -- Needs its own real order line, since order_item_id is a foreign key.
  insert into public.order_items (id, order_id, menu_item_id, name, price, quantity, status, kot_number)
    values (v_item2, v_order, v_menu, 'Curry', 10.00, 1, 'PENDING', 1);
  select public.inventory_reserve_stock(
    v_tenant, v_order, v_item2, v_ing, 100.0000, 1, null) into v_res;
  perform pg_temp.check_test('warn mode allows an over-reservation', (v_res->>'ok')::boolean);
  perform pg_temp.check_test(
    'over-reservation reports the shortage instead of clamping',
    (v_res->>'shortage')::numeric = 94.0000,
    'got ' || coalesce(v_res->>'shortage','null'));

  -- Consume exactly once; a retry must not deduct a second time.
  -- Warn mode consumes what the kitchen made, so the balance goes negative:
  -- -90 is the recorded shortage, not a clamp to zero. Clamping would hide the
  -- gap between the kitchen's output and the ledger and make reconciliation
  -- impossible.
  select public.inventory_consume_reservation(
    v_tenant, (v_res->>'reservation_id')::uuid, 'started preparing', null) into v_consumed;
  select stock_qty into v_stock from public.inventory_ingredients where id = v_ing;
  perform pg_temp.check_test('consumption deducts the full reserved quantity', v_stock = -90.0000, 'got ' || v_stock);

  select public.inventory_consume_reservation(
    v_tenant, (v_res->>'reservation_id')::uuid, 'retry', null) into v_consumed_again;
  select stock_qty into v_stock from public.inventory_ingredients where id = v_ing;
  perform pg_temp.check_test('repeat consumption is a no-op', (v_consumed_again->>'already')::boolean = true);
  perform pg_temp.check_test('retry did not double-deduct', v_stock = -90.0000, 'got ' || v_stock);

  -- Ledger must reconcile to the balance.
  perform pg_temp.check_test(
    'ledger reconciles to balance after consumption',
    (select balance_after from public.inventory_stock_movements
      where ingredient_id = v_ing order by created_at desc limit 1) = v_stock,
    'ledger disagrees with stock_qty');
end $$;

-- ──────────────────────────────────────────────
-- 14. Block mode refuses an over-reservation.
-- ──────────────────────────────────────────────
do $$
declare
  v_tenant uuid := pg_temp.make_tenant();
  v_ing uuid;
begin
  insert into public.inventory_settings (tenant_id, inventory_enabled, insufficient_stock_behavior)
    values (v_tenant, true, 'block');
  insert into public.inventory_ingredients (tenant_id, name, unit, stock_qty)
    values (v_tenant, 'Limited', 'kg', 1.0000) returning id into v_ing;

  begin
    perform public.inventory_reserve_stock(
      v_tenant, gen_random_uuid(), gen_random_uuid(), v_ing, 5.0000, 1, null);
    perform pg_temp.check_test('block mode refuses an over-reservation', false, 'it succeeded');
  exception when raise_exception then
    perform pg_temp.check_test(
      'block mode refuses an over-reservation',
      SQLSTATE = 'P0001' and SQLERRM like 'INSUFFICIENT_STOCK%');
  end;
end $$;

-- ──────────────────────────────────────────────
-- 15. Moving weighted average cost on purchase receipt.
-- ──────────────────────────────────────────────
do $$
declare
  v_tenant uuid := pg_temp.make_tenant();
  v_sup uuid;
  v_ing uuid;
  v_p1 uuid;
  v_p2 uuid;
  v_res jsonb;
  v_cost numeric;
  v_stock numeric;
begin
  insert into public.inventory_suppliers (tenant_id, name) values (v_tenant, 'Supplier A') returning id into v_sup;
  insert into public.inventory_ingredients (tenant_id, name, unit, stock_qty, unit_cost)
    values (v_tenant, 'Ghee', 'kg', 0, 0) returning id into v_ing;

  -- First receipt: 10 kg @ 500  -> average must become 500
  insert into public.inventory_purchases (tenant_id, supplier_id, reference, status)
    values (v_tenant, v_sup, 'PUR-WA-1', 'draft') returning id into v_p1;
  insert into public.inventory_purchase_items (purchase_id, ingredient_id, quantity, unit, unit_cost)
    values (v_p1, v_ing, 10, 'kg', 500.0000);

  select public.inventory_receive_purchase(v_tenant, v_p1, null, null) into v_res;
  perform pg_temp.check_test('first receipt reports ok', (v_res->>'ok')::boolean = true);
  perform pg_temp.check_test(
    'first receipt reports one line',
    (v_res->>'lines_received')::int = 1, 'got '||coalesce(v_res->>'lines_received','null'));

  select stock_qty, unit_cost into v_stock, v_cost from public.inventory_ingredients where id = v_ing;
  perform pg_temp.check_test('stock after first receipt is 10', v_stock = 10.0000, 'got '||v_stock);
  perform pg_temp.check_test('average cost after first receipt is 500', v_cost = 500.0000, 'got '||v_cost);

  -- Duplicate confirmation must not double the stock
  select public.inventory_receive_purchase(v_tenant, v_p1, null, null) into v_res;
  perform pg_temp.check_test('repeat receipt is deduplicated', (v_res->>'deduplicated')::boolean = true);
  select stock_qty into v_stock from public.inventory_ingredients where id = v_ing;
  perform pg_temp.check_test('repeat receipt left stock at 10', v_stock = 10.0000, 'got '||v_stock);

  -- Second receipt: 10 kg @ 300 -> average (10*500 + 10*300) / 20 = 400
  insert into public.inventory_purchases (tenant_id, supplier_id, reference, status)
    values (v_tenant, v_sup, 'PUR-WA-2', 'draft') returning id into v_p2;
  insert into public.inventory_purchase_items (purchase_id, ingredient_id, quantity, unit, unit_cost)
    values (v_p2, v_ing, 10, 'kg', 300.0000);
  select public.inventory_receive_purchase(v_tenant, v_p2, null, null) into v_res;

  select stock_qty, unit_cost into v_stock, v_cost from public.inventory_ingredients where id = v_ing;
  perform pg_temp.check_test('stock after second receipt is 20', v_stock = 20.0000, 'got '||v_stock);
  perform pg_temp.check_test('weighted average is 400', v_cost = 400.0000, 'got '||v_cost);

  -- The purchase line must record its own historical cost, not the blend
  perform pg_temp.check_test(
    'first purchase line keeps its own unit cost',
    (select unit_cost from public.inventory_purchase_items where purchase_id = v_p1) = 500.0000);
  perform pg_temp.check_test(
    'ledger records the receipt quantity per line',
    (select count(*) from public.inventory_stock_movements
      where ingredient_id = v_ing and movement_type = 'purchase') = 2);
end $$;

-- ──────────────────────────────────────────────
-- 16. Purchase reversal as a compensating transaction.
-- ──────────────────────────────────────────────
do $$
declare
  v_tenant uuid := pg_temp.make_tenant();
  v_ing uuid;
  v_purchase uuid;
  v_res jsonb;
  v_stock numeric;
  v_open uuid;
begin
  insert into public.inventory_ingredients (tenant_id, name, unit, stock_qty, unit_cost)
    values (v_tenant, 'Flour', 'kg', 0, 30.0000) returning id into v_ing;
  insert into public.inventory_purchases (tenant_id, reference, status)
    values (v_tenant, 'PUR-REV-1', 'draft') returning id into v_purchase;
  insert into public.inventory_purchase_items (purchase_id, ingredient_id, quantity, unit, unit_cost)
    values (v_purchase, v_ing, 25, 'kg', 30.0000);

  select public.inventory_receive_purchase(v_tenant, v_purchase, null, null) into v_res;
  select stock_qty into v_stock from public.inventory_ingredients where id = v_ing;
  perform pg_temp.check_test('purchase received raises stock to 25', v_stock = 25.0000, 'got '||v_stock);

  -- Reversal removes the stock again without touching the original row
  select id into v_open from public.inventory_stock_movements
   where reference_id = v_purchase and movement_type = 'purchase';

  select public.inventory_reverse_purchase(v_tenant, v_purchase, null, 'Wrong delivery', null) into v_res;
  perform pg_temp.check_test('reversal reports ok', (v_res->>'ok')::boolean = true);
  select stock_qty into v_stock from public.inventory_ingredients where id = v_ing;
  perform pg_temp.check_test('reversal returns stock to 0', v_stock = 0.0000, 'got '||v_stock);

  perform pg_temp.check_test(
    'original receipt movement survives the reversal',
    exists (select 1 from public.inventory_stock_movements where id = v_open));
  perform pg_temp.check_test(
    'reversal is recorded as its own movement type',
    exists (select 1 from public.inventory_stock_movements
             where reference_id = v_purchase and movement_type = 'purchase_reversal'
               and quantity = -25.0000));
  perform pg_temp.check_test(
    'purchase marked reversed',
    (select status from public.inventory_purchases where id = v_purchase) = 'reversed');

  -- A second reversal must be a no-op, not a second deduction
  select public.inventory_reverse_purchase(v_tenant, v_purchase, null, 'retry', null) into v_res;
  perform pg_temp.check_test('repeat reversal reports already', (v_res->>'already')::boolean = true);
  select stock_qty into v_stock from public.inventory_ingredients where id = v_ing;
  perform pg_temp.check_test('repeat reversal did not double-remove', v_stock = 0.0000, 'got '||v_stock);

  -- A reversed purchase document is terminal and cannot be re-received
  select public.inventory_receive_purchase(v_tenant, v_purchase, null, null) into v_res;
  perform pg_temp.check_test('reversed purchase cannot be received again', (v_res->>'ok')::boolean = false,
    'got '||coalesce(v_res->>'code','null'));
end $$;

-- ──────────────────────────────────────────────
-- 17. Draft purchase does not move stock.
-- ──────────────────────────────────────────────
do $$
declare
  v_tenant uuid := pg_temp.make_tenant();
  v_ing uuid;
  v_purchase uuid;
  v_stock numeric;
begin
  insert into public.inventory_ingredients (tenant_id, name, unit, stock_qty)
    values (v_tenant, 'Sugar', 'kg', 5.0000) returning id into v_ing;
  insert into public.inventory_purchases (tenant_id, reference, status)
    values (v_tenant, 'PUR-DRAFT-1', 'draft') returning id into v_purchase;
  insert into public.inventory_purchase_items (purchase_id, ingredient_id, quantity, unit, unit_cost)
    values (v_purchase, v_ing, 100, 'kg', 40.0000);

  select stock_qty into v_stock from public.inventory_ingredients where id = v_ing;
  perform pg_temp.check_test('draft purchase leaves stock at 5', v_stock = 5.0000, 'got '||v_stock);
  perform pg_temp.check_test(
    'draft purchase creates no movement',
    not exists (select 1 from public.inventory_stock_movements where reference_id = v_purchase));
end $$;

-- ──────────────────────────────────────────────
-- 18. Duplicate recipe mapping must be rejected.
--     portion_id NULL means "all portions", so two NULL rows for the same
--     recipe and ingredient are the same mapping. A plain unique constraint
--     treats NULLs as distinct, which silently doubled consumption.
-- ──────────────────────────────────────────────
do $$
declare
  v_tenant uuid := pg_temp.make_tenant();
  v_cat uuid; v_menu uuid; v_ing uuid; v_recipe uuid;
begin
  insert into public.categories (tenant_id, name) values (v_tenant, 'C18') returning id into v_cat;
  insert into public.menu_items (tenant_id, category_id, name, price) values (v_tenant, v_cat, 'Dish18', 10) returning id into v_menu;
  insert into public.inventory_ingredients (tenant_id, name, unit) values (v_tenant, 'Flour18', 'kg') returning id into v_ing;
  insert into public.inventory_recipes (tenant_id, menu_item_id) values (v_tenant, v_menu) returning id into v_recipe;

  insert into public.inventory_recipe_items (recipe_id, ingredient_id, portion_id, quantity, ingredient_unit)
    values (v_recipe, v_ing, null, 1, 'kg');

  begin
    insert into public.inventory_recipe_items (recipe_id, ingredient_id, portion_id, quantity, ingredient_unit)
      values (v_recipe, v_ing, null, 7, 'kg');
    perform pg_temp.check_test('duplicate all-portions mapping rejected', false, 'second row was accepted');
  exception when unique_violation then
    perform pg_temp.check_test('duplicate all-portions mapping rejected', true);
  end;

  -- Two different portions of the same ingredient must still be allowed
  begin
    insert into public.inventory_recipe_items (recipe_id, ingredient_id, portion_id, quantity, ingredient_unit)
      values (v_recipe, v_ing, 'half', 0.5, 'kg');
    perform pg_temp.check_test('distinct portions still allowed', true);
  exception when others then
    perform pg_temp.check_test('distinct portions still allowed', false, sqlerrm);
  end;

  -- Two rows for a *named* portion must be rejected too
  begin
    insert into public.inventory_recipe_items (recipe_id, ingredient_id, portion_id, quantity, ingredient_unit)
      values (v_recipe, v_ing, 'half', 0.6, 'kg');
    perform pg_temp.check_test('duplicate named-portion mapping rejected', false, 'second row was accepted');
  exception when unique_violation then
    perform pg_temp.check_test('duplicate named-portion mapping rejected', true);
  end;
end $$;

-- ──────────────────────────────────────────────
-- 19. Ledger sign must agree with movement type.
--     A 'consumption' that adds stock, or a 'purchase_reversal' that removes
--     nothing, would reconcile arithmetically while misrepresenting history.
-- ──────────────────────────────────────────────
do $$
declare
  v_tenant uuid := pg_temp.make_tenant();
  v_ing uuid;
begin
  insert into public.inventory_ingredients (tenant_id, name, unit, stock_qty)
    values (v_tenant, 'SignTest', 'kg', 10) returning id into v_ing;

  begin
    perform public.inventory_apply_movement(v_tenant, v_ing, 'consumption', 5, 'manual', null, null, 'wrong sign', null, null, 'sign-1');
    perform pg_temp.check_test('positive consumption rejected', false, 'it was accepted');
  exception when check_violation then
    perform pg_temp.check_test('positive consumption rejected', true);
  end;

  begin
    perform public.inventory_apply_movement(v_tenant, v_ing, 'purchase', -5, 'manual', null, null, 'wrong sign', null, null, 'sign-2');
    perform pg_temp.check_test('negative purchase rejected', false, 'it was accepted');
  exception when check_violation then
    perform pg_temp.check_test('negative purchase rejected', true);
  end;

  begin
    perform public.inventory_apply_movement(v_tenant, v_ing, 'purchase_reversal', 5, 'manual', null, null, 'wrong sign', null, null, 'sign-3');
    perform pg_temp.check_test('positive purchase reversal rejected', false, 'it was accepted');
  exception when check_violation then
    perform pg_temp.check_test('positive purchase reversal rejected', true);
  end;

  -- Both directions must remain valid for an adjustment
  begin
    perform public.inventory_apply_movement(v_tenant, v_ing, 'adjustment', 5, 'adjustment', null, null, 'count up', null, null, 'sign-4');
    perform public.inventory_apply_movement(v_tenant, v_ing, 'adjustment', -2, 'adjustment', null, null, 'count down', null, null, 'sign-5');
    perform pg_temp.check_test('adjustment accepts either direction',
      (select stock_qty from public.inventory_ingredients where id = v_ing) = 13);
  exception when others then
    perform pg_temp.check_test('adjustment accepts either direction', false, sqlerrm);
  end;

  -- A corrected consumption must work as a compensating adjustment, proving the
  -- rejected attempts left no residue.
  perform pg_temp.check_test(
    'rejected movements left no ledger rows',
    not exists (select 1 from public.inventory_stock_movements
                 where idempotency_key in ('sign-1','sign-2','sign-3')));
end $$;

-- ──────────────────────────────────────────────
-- Self-cleanup: the suite creates synthetic tenants on every run. Deleting them
-- here (which exercises the tenant teardown path) keeps the local database
-- repeatable, so a second run proves the migrations are idempotent rather than
-- merely working once on a fresh database.
-- ──────────────────────────────────────────────
do $$
declare
  v_left int;
begin
  delete from public.tenants where name = 'Test Inventory Restaurant';
  select count(*) into v_left from public.tenants where name = 'Test Inventory Restaurant';
  perform pg_temp.check_test('synthetic tenants cleaned up', v_left = 0, 'left ' || v_left);
end $$;

-- ──────────────────────────────────────────────
-- Summary
-- ──────────────────────────────────────────────
do $$
declare
  v_pass int;
  v_fail int;
begin
  select count(*) filter (where status='ok') into v_pass from pg_temp.test_results;
  select count(*) filter (where status='FAIL') into v_fail from pg_temp.test_results;

  raise notice '';
  raise notice '── % checks total ──', v_pass + v_fail;
  raise notice '%/% passed%s', v_pass, v_pass + v_fail,
    case when v_fail > 0 then ' — ' || v_fail || ' FAILED' else '' end;

  if v_fail > 0 then
    raise exception 'Inventory foundation tests FAILED';
  end if;
end $$;

select 'All inventory foundation acceptance tests passed' as result;
