-- Synthetic seed only; invoke through the disposable launch rehearsal.
begin;
do $$
declare
  tenant_fixture constant uuid := 'a0000000-0000-0000-0000-000000000001';
  table_fixture constant uuid := 'e0000000-0000-0000-0000-000000000001';
  order_fixture uuid;
  cancelled_session uuid;
  cancelled_check uuid;
  empty_session uuid;
  empty_check uuid;
  busy_session uuid;
  opened jsonb;
  item jsonb;
begin
  select jsonb_build_array(jsonb_build_object('menu_item_id',id,'name',name,'price',price,'quantity',1)) into item
    from public.menu_items where tenant_id=tenant_fixture and available order by id limit 1;
  opened := public.create_order_tx(jsonb_build_object('tenant_id',tenant_fixture,'table_id',table_fixture,
    'order_type','DINE_IN','items_total',100,'total',100),item);
  order_fixture := (opened->>'order_id')::uuid;
  cancelled_session := (opened->>'table_session_id')::uuid;
  cancelled_check := (opened->>'check_id')::uuid;
  perform public.cancel_order_tx(tenant_fixture,order_fixture,null,'Synthetic cancellation');
  if not exists(select 1 from public.orders where id=order_fixture and status='CANCELLED')
     or not exists(select 1 from public.order_items where order_id=order_fixture and status='CANCELLED')
     or (select total from public.table_checks where id=cancelled_check) is distinct from 0::numeric then
    raise exception 'cancellation did not mark items and remove their bill value';
  end if;
  if not public.close_completed_order_sitting(tenant_fixture,cancelled_session) then
    raise exception 'cancelled-only sitting did not transition on explicit close';
  end if;
  if not exists(select 1 from public.table_sessions where id=cancelled_session and status='ENDED')
     or not exists(select 1 from public.table_checks where id=cancelled_check and status='VOID' and invoice_number is null)
     or exists(select 1 from public.check_payments where check_id=cancelled_check) then
    raise exception 'explicit closure of a cancelled-only sitting was not non-financial';
  end if;

  insert into public.table_sessions(tenant_id,table_id,status,last_seen_at)
    values(tenant_fixture,table_fixture,'ACTIVE',now()-interval '31 minutes') returning id into empty_session;
  empty_check := public.open_session_check(tenant_fixture,table_fixture,empty_session,'DINE_IN');
  opened := public.create_order_tx(jsonb_build_object('tenant_id',tenant_fixture,'table_id',table_fixture,
    'order_type','DINE_IN','items_total',100,'total',100),item);
  busy_session := (opened->>'table_session_id')::uuid;
  update public.table_sessions set last_seen_at=now()-interval '31 minutes' where id=busy_session;
  perform public.expire_stale_table_sessions();
  if not exists(select 1 from public.table_sessions where id=empty_session and status='ENDED')
     or not exists(select 1 from public.table_checks where id=empty_check and status='VOID')
     or not exists(select 1 from public.table_sessions where id=busy_session and status='ACTIVE') then
    raise exception 'expiry did not isolate the stale empty sitting from its occupied sibling';
  end if;
  raise notice 'PASS cancellation, cancelled items, cancelled-only close, and stale empty-sitting expiry';
end $$;
rollback;
