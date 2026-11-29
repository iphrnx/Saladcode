-- Synthetic seed only; invoke through the disposable launch rehearsal.
begin;
do $$
declare
  tenant_id_fixture constant uuid := 'a0000000-0000-0000-0000-000000000001';
  table_id_fixture constant uuid := 'e0000000-0000-0000-0000-000000000001';
  menu record;
  order_type_fixture text;
  order_input jsonb;
  items jsonb;
  first_order jsonb;
  sibling jsonb;
  second_round jsonb;
  replay jsonb;
  first_id uuid;
  first_key uuid;
  add_key uuid;
begin
  select id, name, price into strict menu from public.menu_items
    where tenant_id = tenant_id_fixture and available order by id limit 1;
  update public.menu_items set portions = '[{"id":"half-fixture","name":"Half","price":75}]'
    where id = menu.id;
  items := jsonb_build_array(jsonb_build_object('menu_item_id', menu.id, 'name', menu.name,
    'quantity', 1, 'price', 75, 'portion_id', 'half-fixture', 'portion', 'Half'));

  foreach order_type_fixture in array array['DINE_IN','TAKEAWAY','DELIVERY'] loop
    order_input := jsonb_build_object('tenant_id', tenant_id_fixture, 'order_type', order_type_fixture,
      'table_id', case when order_type_fixture = 'DINE_IN' then table_id_fixture end,
      'items_total', 75, 'total', 75);
    first_key := gen_random_uuid();
    first_order := public.create_order_tx(order_input, items, null, first_key::text);
    first_id := (first_order->>'order_id')::uuid;
    replay := public.create_order_tx(order_input, items, null, first_key::text);
    sibling := public.create_order_tx(order_input, items, null, gen_random_uuid()::text);
    if replay->>'order_id' is distinct from first_order->>'order_id'
       or replay->>'deduplicated' is distinct from 'true'
       or sibling->>'table_session_id' is not distinct from first_order->>'table_session_id'
       or sibling->>'check_id' is not distinct from first_order->>'check_id'
       or not exists (select 1 from public.order_items where order_id=first_id and kot_number=1 and portion_id='half-fixture' and price=75) then
      raise exception '% initial round, deduplication or session isolation failed', order_type_fixture;
    end if;

    if order_type_fixture = 'DINE_IN' then
      second_round := public.create_order_tx(order_input || jsonb_build_object('table_session_id', first_order->>'table_session_id'),
        items, null, gen_random_uuid()::text);
      if second_round->>'check_id' is distinct from first_order->>'check_id'
         or not exists (select 1 from public.order_items where order_id=(second_round->>'order_id')::uuid and kot_number=2) then
        raise exception 'Dine-in round must advance only its selected check KOT';
      end if;
    else
      add_key := gen_random_uuid();
      second_round := public.add_items_to_order_tx(first_id, tenant_id_fixture, items, add_key);
      replay := public.add_items_to_order_tx(first_id, tenant_id_fixture, items, add_key);
      if second_round->>'kot_number' is distinct from '2'
         or replay->>'kot_number' is distinct from '2'
         or replay->>'deduplicated' is distinct from 'true'
         or (select count(*) from public.order_items where order_id=first_id)=0
         or (select count(*) from public.order_items where order_id=first_id and kot_number=2 and portion_id='half-fixture' and price=75)<>1 then
        raise exception '% Add Items replay did not preserve one priced KOT', order_type_fixture;
      end if;
    end if;

    if (select count(*) from public.order_items where order_id=(sibling->>'order_id')::uuid and kot_number=1)<>1
       or (select total from public.table_checks where id=(sibling->>'check_id')::uuid)<>75 then
      raise exception '% sibling check changed', order_type_fixture;
    end if;
    raise notice 'PASS %: same-key create replay, independent checks, portion price, KOT sequencing and sibling isolation', order_type_fixture;
  end loop;
end $$;
rollback;
