begin;
do $$
declare
  t uuid := gen_random_uuid();
  a uuid := gen_random_uuid();
  b uuid := gen_random_uuid();
  held uuid := gen_random_uuid();
  accepted uuid := gen_random_uuid();
  c uuid;
  actor uuid := gen_random_uuid();
  member uuid := gen_random_uuid();
  capture jsonb := '{"id":"pay_launch_fixture","order_id":"order_launch_fixture","amount_minor":10000,"currency":"INR","status":"captured"}';
begin
  insert into public.tenants(id,name,slug) values(t,'Original','transition-'||t);
  insert into public.table_sessions(id,tenant_id,status,activation_status) values
    (a,t,'ACTIVE','PENDING'),(b,t,'ACTIVE','ACTIVE');
  c := public.open_session_check(t,null,a,'TAKEAWAY');
  insert into public.orders(id,tenant_id,table_session_id,check_id,status) values
    (held,t,a,c,'PENDING_ACTIVATION'),(accepted,t,a,c,'PENDING');
  assert public.end_sitting_manually(t,a,null,null,false)->>'code' = 'outstanding';
  assert public.reject_held_order(t,accepted,null,null)->>'code' = 'already_accepted';
  perform public.reject_held_order(t,held,null,null);
  assert public.reject_held_order(t,held,null,null)->>'already' = 'true';
  assert (select status from public.table_sessions where id = a) = 'ACTIVE';
  assert public.end_sitting_manually(t,a,null,null,true)->>'ended' = '1';
  begin
    perform public.add_items_to_order_tx(accepted,t,'[]'::jsonb,null::uuid);
    raise exception 'closed sitting accepted Add Items';
  exception when raise_exception then
    if sqlerrm <> 'SESSION_NOT_ACTIVE' then raise; end if;
  end;
  assert public.end_sitting_manually(t,b,null,null,false)->>'ended' = '1';
  assert public.end_sitting_manually(t,b,null,null,false)->>'ended' = '0';
  begin
    perform public.open_session_check(t,null,b,'TAKEAWAY');
    raise exception 'closed sitting accepted a check';
  exception when raise_exception then
    if sqlerrm <> 'SESSION_INVALID_OR_ENDED' then raise; end if;
  end;

  insert into auth.users(id,email) values(actor,'onboarding-fixture@example.invalid');
  insert into public.profiles(id,tenant_id,name,email) values(actor,t,'Owner','onboarding-fixture@example.invalid');
  perform public.save_tenant_onboarding_draft(t,'{"step":2}');
  begin
    perform public.complete_tenant_onboarding(t,actor,'Owner',null,'{"name":"Failed"}','[]','{}','[]','[]',1);
    raise exception 'Expected profile write to fail';
  exception when not_null_violation then null;
  end;
  assert (select name = 'Original' and not onboarding_done from public.tenants where id = t);
  assert not exists(select 1 from public.tables where tenant_id = t);
  perform public.complete_tenant_onboarding(t,actor,'Owner','onboarding-fixture@example.invalid','{"name":"Finished"}','[]','{}','[]','[]',1);
  perform public.save_tenant_onboarding_draft(t,'{"step":1}');
  perform public.complete_tenant_onboarding(t,actor,'Owner','onboarding-fixture@example.invalid','{"name":"Retry"}','[]','{}','[]','[]',2);
  assert (select name = 'Finished' and onboarding_done from public.tenants where id = t);
  assert (select count(*) = 1 from public.tables where tenant_id = t);
  assert not exists(select 1 from public.settings where tenant_id = t and key = 'onboarding_draft');

  insert into public.staff(id,tenant_id,name,employee_id,pin_hash,pin_salt) values(member,t,'Fixture','fixture','x','y');
  insert into public.staff_sessions(tenant_id,staff_id,token) values(t,member,'fixture-staff-'||member);
  update public.staff set active = false where id = member;
  update public.staff set active = true where id = member;
  assert not exists(select 1 from public.staff_sessions where staff_id = member);
  raise notice 'PASS guarded closure, held rejection and replay, onboarding rollback and stale draft, staff revocation';

  insert into public.subscription_checkouts(tenant_id,plan_id,amount,currency,payment_mode,razorpay_order_id,razorpay_subscription_id)
    values(t,'starter',100,'INR','autopay','order_launch_fixture','sub_launch_fixture');
  assert public.finalize_recurring_subscription_payment(t,'sub_launch_fixture',null,'starter',capture,'2027-01-01','2027-02-01',true)->>'outcome' = 'applied';
  assert public.finalize_recurring_subscription_payment(t,'sub_launch_fixture','sub_launch_fixture','starter',capture,'2027-02-01','2027-03-01',true)->>'outcome' = 'already';
  assert (select count(*) = 1 from public.subscription_payments where tenant_id = t);
  assert (select billing_period_end = '2027-02-01' from public.subscription_payments where tenant_id = t);
  assert (select current_period_end = '2027-02-01' from public.tenants where id = t);
  assert (select status = 'paid' from public.subscription_checkouts where tenant_id = t);
  assert public.claim_subscription_delivery('evt_launch_retry','subscription.charged','sub_launch_fixture','2027-01-01')->>'status' = 'claimed';
  assert public.finalize_recurring_subscription_payment(t,'sub_launch_fixture','sub_launch_fixture','starter',capture,
    '2027-01-01','2027-02-01',true,'evt_launch_retry',1)->>'outcome' = 'already';
  perform public.finish_subscription_delivery('evt_launch_retry',1,true,'test');
  assert public.claim_subscription_delivery('evt_launch_old','subscription.charged','sub_launch_fixture','2026-12-01')->>'status' = 'claimed';
  assert public.finalize_recurring_subscription_payment(t,'sub_launch_fixture','sub_launch_fixture','starter',
    capture || '{"id":"pay_launch_older"}', '2026-12-01','2027-01-01',true,'evt_launch_old',1)->>'outcome' = 'recorded';
  assert (select current_period_end = '2027-02-01' from public.tenants where id = t);
  assert (select count(*) = 2 from public.subscription_payments where tenant_id = t);
  assert public.begin_mandate_cancellation(t) = 'sub_launch_fixture';
  update public.tenants set razorpay_subscription_id = 'sub_replacement' where id = t;
  assert public.begin_mandate_cancellation(t) = 'sub_launch_fixture';
  assert public.finish_mandate_cancellation(t,'sub_launch_fixture')->>'outcome' = 'superseded';
  assert (select razorpay_subscription_id = 'sub_replacement' and not cancel_at_period_end from public.tenants where id = t);
  raise notice 'PASS recurring verify/webhook replay, older charge without entitlement regression, funded period snapshot and exact mandate cancellation fence';
end $$;
rollback;
