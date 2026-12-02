begin;
do $$
declare
  t uuid := gen_random_uuid(); other uuid := gen_random_uuid(); tbl uuid := gen_random_uuid();
  s uuid := gen_random_uuid(); c uuid := gen_random_uuid(); o uuid := gen_random_uuid(); stamp timestamptz;
begin
  insert into public.tenants (id,name,slug) values (t,'KOT fixture','kot-fixture');
  insert into public.tables (id,tenant_id,name,qr_token) values (tbl,t,'Synthetic Table 8','kot-fixture');
  insert into public.table_sessions (id,tenant_id,table_id,status) values (s,t,tbl,'ACTIVE');
  insert into public.table_checks (id,tenant_id,table_id,session_id,anchor_session_id,total) values (c,t,tbl,s,s,20);
  insert into public.orders (id,tenant_id,table_id,table_session_id,check_id,status,items_total,total) values (o,t,tbl,s,c,'PENDING',20,20);
  insert into public.order_items (order_id,name,price,quantity,status,kot_number) values
    (o,'Prior KOT',10,1,'SERVED',1),(o,'Current KOT',10,1,'PENDING',2),(o,'Cancelled line',0,1,'CANCELLED',2);
  if has_function_privilege('authenticated','public.advance_order_kot(uuid,uuid,integer,text)','EXECUTE')
    or has_function_privilege('anon','public.advance_order_kot(uuid,uuid,integer,text)','EXECUTE')
    or not has_function_privilege('service_role','public.advance_order_kot(uuid,uuid,integer,text)','EXECUTE') then
    raise exception 'KOT RPC privileges are incorrect';
  end if;
  begin
    perform public.advance_order_kot(other,o,2,'PREPARING');
    raise exception 'Cross-tenant KOT unexpectedly updated';
  exception when raise_exception then if sqlerrm <> 'KOT_ORDER_NOT_FOUND' then raise; end if;
  end;
  begin
    perform public.advance_order_kot(t,o,2,'SERVED');
    raise exception 'KOT skipped service states';
  exception when raise_exception then if sqlerrm <> 'INVALID_KOT_TRANSITION' then raise; end if;
  end;
  perform public.advance_order_kot(t,o,2,'PREPARING');
  if (select status from public.order_items where order_id=o and kot_number=1) <> 'SERVED' then
    raise exception 'Changing the aggregate rewound another KOT';
  end if;
  perform public.advance_order_kot(t,o,2,'READY');
  alter table public.orders add constraint kot_rehearsal_parent_failure check (status <> 'SERVED') not valid;
  begin
    perform public.advance_order_kot(t,o,2,'SERVED');
    raise exception 'Parent failure was ignored';
  exception when check_violation then null;
  end;
  alter table public.orders drop constraint kot_rehearsal_parent_failure;
  if (select status from public.order_items where order_id=o and name='Current KOT') <> 'READY'
    or (select status from public.orders where id=o) <> 'READY' then
    raise exception 'A failed parent update must roll back the item update';
  end if;
  perform public.advance_order_kot(t,o,2,'SERVED');
  select updated_at into stamp from public.orders where id=o;
  perform public.advance_order_kot(t,o,2,'SERVED');
  if not exists (select 1 from public.orders where id=o and status='SERVED' and updated_at=stamp)
    or not exists (select 1 from public.order_items where order_id=o and name='Cancelled line' and status='CANCELLED') then
    raise exception 'Last-KOT service gate, cancelled line or retry invariant failed';
  end if;
  perform public.advance_order_kot(t,o,1,'COMPLETED');
  if not exists (select 1 from public.orders where id=o and status='SERVED' and completed_at is null)
    then raise exception 'Partial KOT completion closed the order'; end if;
  perform public.advance_order_kot(t,o,2,'COMPLETED');
  if not exists (select 1 from public.orders where id=o and status='COMPLETED' and completed_at is not null and payment_status='UNPAID')
    then raise exception 'Final KOT completion must not record payment'; end if;
  update public.table_sessions set status='ENDED',ended_at=now() where id=s;
  perform public.advance_order_kot(t,o,2,'COMPLETED');
  begin
    perform public.advance_order_kot(t,o,2,'READY');
    raise exception 'Ended session accepted a new KOT mutation';
  exception when raise_exception then if sqlerrm <> 'SESSION_NOT_ACTIVE' then raise; end if;
  end;
end $$;
\echo PASS atomic KOT service, rollback, retries, cancellation, permissions, and ended-session guards
rollback;
