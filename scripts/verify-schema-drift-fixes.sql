do $$
declare
  v_t uuid := gen_random_uuid();
  v_tab uuid := gen_random_uuid();
  v_other uuid := gen_random_uuid();
  v_other_tab uuid := gen_random_uuid();
begin
  insert into public.tenants(id,name,slug,currency,currency_symbol,tax_rate,service_charge,active,onboarding_done)
  values (v_t,'GUARD','guard-'||substr(v_t::text,1,8),'INR','Rs',0,0,true,true),
         (v_other,'OTHER','other-'||substr(v_other::text,1,8),'INR','Rs',0,0,true,true);
  insert into public.tables(id,tenant_id,name,seats,area,qr_token,active)
  values (v_tab,v_t,'T',4,'M',encode(gen_random_bytes(16),'hex'),true),
         (v_other_tab,v_other,'T2',4,'M',encode(gen_random_bytes(16),'hex'),true);

  begin
    insert into public.orders(tenant_id,table_id,order_type,items_total,tax,total,status,payment_status)
    values (v_t, gen_random_uuid(), 'DINE_IN', 1,0,1,'OPEN','PENDING');
    raise notice 'FAIL 1: dangling table_id ACCEPTED (hole still open)';
  exception when others then
    raise notice 'PASS 1: dangling table_id refused -> %', sqlerrm;
  end;

  begin
    insert into public.orders(tenant_id,table_id,order_type,items_total,tax,total,status,payment_status)
    values (v_t, v_other_tab, 'DINE_IN', 1,0,1,'OPEN','PENDING');
    raise notice 'FAIL 2: cross-tenant table ACCEPTED';
  exception when others then
    raise notice 'PASS 2: cross-tenant table refused -> %', sqlerrm;
  end;

  declare v_staff uuid := gen_random_uuid();
  begin
    insert into public.staff(id, tenant_id, name, employee_id, pin_hash, pin_salt)
    values (v_staff, v_t, 'Guard Staff', 'G-1', 'x', 'y');
    insert into public.security_logs(tenant_id, staff_id, action) values (v_t, v_staff, 'SYNC_TEST');
  exception when others then
    raise notice 'staff insert skipped: %', sqlerrm;
    insert into public.security_logs(tenant_id, action) values (v_t, 'SYNC_TEST');
  end;
  if exists (select 1 from public.security_logs where action='SYNC_TEST' and actor_staff_id is not null) then
    raise notice 'PASS 3: staff_id mirrored into actor_staff_id';
  else
    raise notice 'FAIL 3: actor_staff_id left NULL';
  end if;

  delete from public.security_logs where tenant_id = v_t;
  delete from public.staff where tenant_id = v_t;
  delete from public.orders where tenant_id in (v_t, v_other);
  delete from public.tables where tenant_id in (v_t, v_other);
  delete from public.tenants where id in (v_t, v_other);
end $$;
