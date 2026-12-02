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
  sibling_session uuid;
  other_order uuid;
  result jsonb;
  ended_pending_order uuid;
  ended_pending_session uuid;
  qr text;
  sibling_check uuid;
  payment uuid;
  legacy_session uuid;
  legacy_check uuid;
  legacy_order uuid;
  order_snapshot jsonb;
  check_snapshot jsonb;
  session_snapshot jsonb;
  opened jsonb;
  item jsonb;
begin
  select jsonb_build_array(jsonb_build_object('menu_item_id',id,'name',name,'price',price,'quantity',1)) into item
    from public.menu_items where tenant_id=tenant_fixture and available order by id limit 1;
  select qr_token into qr from public.tables where id=table_fixture;
  cancelled_session := (public.start_table_session(qr,'cancellation-fixture-device')->>'session_id')::uuid;
  opened := public.create_order_tx(jsonb_build_object('tenant_id',tenant_fixture,'table_id',table_fixture,
    'table_session_id',cancelled_session,'order_type','DINE_IN','items_total',100,'total',100),item);
  order_fixture := (opened->>'order_id')::uuid;
  cancelled_check := (opened->>'check_id')::uuid;
  opened := public.create_order_tx(jsonb_build_object('tenant_id',tenant_fixture,'table_id',table_fixture,
    'table_session_id',cancelled_session,'order_type','DINE_IN','items_total',100,'total',100),item);
  other_order := (opened->>'order_id')::uuid;
  opened := public.create_order_tx(jsonb_build_object('tenant_id',tenant_fixture,'table_id',table_fixture,
    'order_type','DINE_IN','items_total',100,'total',100),item);
  sibling_session := (opened->>'table_session_id')::uuid;
  sibling_check := (opened->>'check_id')::uuid;

  result := public.cancel_order_and_close_sitting(tenant_fixture,other_order,null,'First cancellation');
  if result ? 'session_ended_at' or (select status from public.table_sessions where id=cancelled_session) <> 'ACTIVE' then
    raise exception 'partial session cancellation ended a sitting with a valid order';
  end if;
  result := public.cancel_order_and_close_sitting(tenant_fixture,order_fixture,null,'Final cancellation');
  if not exists(select 1 from public.orders where id=order_fixture and status='CANCELLED')
     or not exists(select 1 from public.order_items where order_id=order_fixture and status='CANCELLED')
     or (select total from public.table_checks where id=cancelled_check) is distinct from 0::numeric then
    raise exception 'cancellation did not mark items and remove their bill value';
  end if;
  if not exists(select 1 from public.table_sessions where id=cancelled_session and status='ENDED'
       and ended_at=(result->>'session_ended_at')::timestamptz)
     or not exists(select 1 from public.table_checks where id=cancelled_check and status='VOID' and invoice_number is null)
     or exists(select 1 from public.check_payments where check_id=cancelled_check) then
    raise exception 'last cancellation did not persist a non-financial session closure';
  end if;
  result := public.cancel_order_and_close_sitting(tenant_fixture,order_fixture,null,'Final cancellation replay');
  if (result->>'already_cancelled') is distinct from 'true' or result ? 'session_ended_at'
     or not exists(select 1 from public.table_sessions where id=sibling_session and status='ACTIVE')
     or (public.start_table_session(qr,'cancellation-fixture-device')->>'session_id')::uuid is not distinct from cancelled_session then
    raise exception 'cancellation replay, same-device restart, or sibling isolation failed';
  end if;

  -- Reproduce the production shape using the old cancellation entry point,
  -- then rehearse the narrowly approved replay of the existing wrapper.
  opened := public.create_order_tx(jsonb_build_object('tenant_id',tenant_fixture,'table_id',table_fixture,
    'order_type','DINE_IN','items_total',100,'total',100),item);
  legacy_session := (opened->>'table_session_id')::uuid;
  legacy_check := (opened->>'check_id')::uuid;
  legacy_order := (opened->>'order_id')::uuid;
  perform public.cancel_order_tx(tenant_fixture,legacy_order,null,'Original cancellation');
  select to_jsonb(o) into strict order_snapshot from public.orders o where id=legacy_order and status='CANCELLED';
  select to_jsonb(c) into strict check_snapshot from public.table_checks c where id=legacy_check and status='OPEN' and total=0;
  select to_jsonb(s) into strict session_snapshot from public.table_sessions s where id=legacy_session and status='ACTIVE';
  begin
    result := public.cancel_order_and_close_sitting(tenant_fixture,legacy_order,null,'Reconciliation fixture');
    if (result->>'already_cancelled') is distinct from 'true' or not (result ? 'session_ended_at') then
      raise exception 'historical closure failed';
    end if;
    raise exception using errcode='ZX001',message='Simulated operator rollback';
  exception when sqlstate 'ZX001' then null;
  end;
  if (select to_jsonb(c) from public.table_checks c where id=legacy_check) is distinct from check_snapshot
     or (select to_jsonb(s) from public.table_sessions s where id=legacy_session) is distinct from session_snapshot then
    raise exception 'rolling back historical closure changed persisted state';
  end if;
  result := public.cancel_order_and_close_sitting(tenant_fixture,legacy_order,null,'Reconciliation fixture');
  if not exists(select 1 from public.table_sessions where id=legacy_session and status='ENDED'
       and ended_at=(result->>'session_ended_at')::timestamptz)
     or not exists(select 1 from public.table_checks where id=legacy_check and status='VOID' and invoice_number is null)
     or exists(select 1 from public.check_payments where check_id=legacy_check)
     or (select to_jsonb(o) from public.orders o where id=legacy_order) is distinct from order_snapshot then
    raise exception 'historical reconciliation altered evidence or failed to close the exact check/session';
  end if;
  select to_jsonb(c) into strict check_snapshot from public.table_checks c where id=legacy_check;
  select to_jsonb(s) into strict session_snapshot from public.table_sessions s where id=legacy_session;
  result := public.cancel_order_and_close_sitting(tenant_fixture,legacy_order,null,'Reconciliation retry');
  if (result->>'already_cancelled') is distinct from 'true' or result ? 'session_ended_at'
     or (select to_jsonb(c) from public.table_checks c where id=legacy_check) is distinct from check_snapshot
     or (select to_jsonb(s) from public.table_sessions s where id=legacy_session) is distinct from session_snapshot then
    raise exception 'historical reconciliation retry changed closed state';
  end if;
  raise notice 'PASS historical cancelled-only reconciliation, evidence preservation, transaction rollback and idempotent retry';

  select id into other_order from public.orders where table_session_id=sibling_session;
  insert into public.check_payments(tenant_id,check_id,amount,method,idempotency_key)
    values(tenant_fixture,sibling_check,10,'CASH','cancellation-payment-fixture') returning id into payment;
  begin
    perform public.cancel_order_and_close_sitting(tenant_fixture,other_order,null,'Covered by payment');
    raise exception 'cancellation ignored existing money';
  exception when sqlstate 'P0001' then
    if sqlerrm not like 'PAYMENT_EXCEEDS_REMAINING_TOTAL:%' then raise; end if;
  end;
  update public.check_payments set status='VOID' where id=payment;

  opened := public.create_order_tx(jsonb_build_object('tenant_id',tenant_fixture,'table_id',table_fixture,
    'order_type','DINE_IN','items_total',100,'total',100),item);
  ended_pending_order := (opened->>'order_id')::uuid;
  ended_pending_session := (opened->>'table_session_id')::uuid;
  update public.table_sessions set status='ENDED',ended_at=now() where id=ended_pending_session;
  begin
    perform public.cancel_order_and_close_sitting(tenant_fixture,ended_pending_order,null,'Must not change history');
    raise exception 'cancel accepted an unserved order in an ended session';
  exception when sqlstate 'P0001' then
    if sqlerrm <> 'SESSION_NOT_ACTIVE' then raise; end if;
  end;
  if not exists(select 1 from public.orders where id=ended_pending_order and status='PENDING' and cancelled_at is null) then
    raise exception 'cancel changed ended session history';
  end if;
  -- An inconsistent legacy reservation must still fail closed, even when no
  -- succeeded payment remains. No external refund is initiated by cancellation.
  insert into public.restaurant_check_refunds(check_id,payment_id,tenant_id,session_id,attempt_key,actor_id,
    actor_kind,method,invoice_number,invoice_date,receipt_number,amount,tax,reason)
  values(sibling_check,payment,tenant_fixture,sibling_session,gen_random_uuid(),gen_random_uuid(),
    'owner','CASH','FIXTURE','2026-11-29','RF-CANCEL-FIXTURE',10,0,'Synthetic pending refund');
  result := public.cancel_order_and_close_sitting(tenant_fixture,other_order,null,'Pending refund fixture');
  if result ? 'session_ended_at' or not exists(select 1 from public.table_sessions where id=sibling_session and status='ACTIVE')
     or not exists(select 1 from public.restaurant_check_refunds where check_id=sibling_check and confirmed_at is null) then
    raise exception 'pending refund did not block automatic closure';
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
  raise notice 'PASS cancellation, automatic last-order closure, same-device restart, same-table isolation, payment/refund guards, and stale empty-sitting expiry';
end $$;
rollback;
