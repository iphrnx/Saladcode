-- Run only against the disposable migration rehearsal. All fixtures roll back.
begin;
do $$
declare
  target regclass;
  db_role text;
  privilege text;
  tenant uuid := gen_random_uuid();
  employee uuid := gen_random_uuid();
  other_employee uuid := gen_random_uuid();
  account uuid := gen_random_uuid();
  active_session uuid := gen_random_uuid();
  other_tenant uuid := gen_random_uuid();
begin
  foreach target in array array['public.subscription_audit_logs'::regclass,'public.super_admin_audit_logs'::regclass] loop
    foreach db_role in array array['anon','authenticated','service_role'] loop
      foreach privilege in array array['UPDATE','DELETE','TRUNCATE'] loop
        if has_table_privilege(db_role, target, privilege) then
          raise exception 'Audit privilege unexpectedly enabled: % % %',db_role,target,privilege;
        end if;
      end loop;
      if has_any_column_privilege(db_role, target, 'UPDATE') then
        raise exception 'Audit column update unexpectedly enabled: % %',db_role,target;
      end if;
    end loop;
    if not has_table_privilege('service_role',target,'INSERT') then
      raise exception 'Audit insertion unavailable for %',target;
    end if;
  end loop;
  if has_function_privilege('anon','public.purge_tenant(uuid)','EXECUTE')
    or has_function_privilege('authenticated','public.purge_tenant(uuid)','EXECUTE') then
    raise exception 'Tenant purge must remain service-only';
  end if;
  foreach db_role in array array['anon','authenticated'] loop
    if has_function_privilege(db_role,'public.issue_staff_pin_session(uuid,uuid,text,text,text,text,text)','EXECUTE')
      or has_function_privilege(db_role,'public.is_live_auth_session(uuid,uuid)','EXECUTE')
      or has_function_privilege(db_role,'public.track_feature_usage()','EXECUTE') then
      raise exception 'Internal RPC unexpectedly executable by %',db_role;
    end if;
  end loop;

  insert into public.tenants(id,name,slug) values (tenant,'Security fixture','isolated-mvp-security');
  insert into public.tenants(id,name,slug) values (other_tenant,'Security fixture two','isolated-mvp-security-two');
  insert into public.staff(id,tenant_id,name,employee_id,pin_hash,pin_salt) values
    (employee,tenant,'Fixture Employee','fixture-employee','old-hash','old-salt'),
    (other_employee,other_tenant,'Fixture Other','fixture-other','other-hash','other-salt');
  insert into public.staff_sessions(tenant_id,staff_id,token) values (other_tenant,other_employee,'mvp-unrelated-session');
  if public.issue_staff_pin_session(tenant,employee,'old-hash','old-salt','mvp-original-session',null,null) is distinct from 'mvp-original-session' then
    raise exception 'Valid credential session was not issued';
  end if;
  update public.staff set pin_hash='new-hash',pin_salt='new-salt' where id=employee;
  if exists (select 1 from public.staff_sessions where staff_id=employee)
    or not exists (select 1 from public.staff_sessions where staff_id=other_employee) then
    raise exception 'PIN rotation must revoke only the intended staff sessions';
  end if;
  if public.issue_staff_pin_session(tenant,employee,'old-hash','old-salt','mvp-stale-session',null,null) is not null
    or public.issue_staff_pin_session(other_tenant,employee,'new-hash','new-salt','mvp-other-tenant-session',null,null) is not null
    or public.issue_staff_pin_session(tenant,employee,'new-hash','new-salt','mvp-new-session',null,null) is distinct from 'mvp-new-session' then
    raise exception 'Session issuance did not revalidate the verified credential version';
  end if;

  insert into auth.users (id,email) values (account,'mvp-security-fixture@example.invalid');
  insert into auth.sessions (id,user_id) values (active_session,account);
  execute 'set local role service_role';
  if not public.is_live_auth_session(account,active_session)
    or public.is_live_auth_session(gen_random_uuid(),active_session) then
    raise exception 'Auth session lookup must only accept entries for the verified account';
  end if;
  execute 'reset role';
  delete from auth.sessions where id=active_session;
  if public.is_live_auth_session(account,active_session) then
    raise exception 'Revoked auth session should not be accepted';
  end if;
  execute 'set local role service_role';
  insert into public.subscription_audit_logs (tenant_id, change_type) values (tenant,'TEST_MVP_INSERT');
  insert into public.super_admin_audit_logs (action) values ('TEST_MVP_INSERT');
  execute 'reset role';
  if (select count(*) from pg_constraint c join pg_namespace n on n.oid=c.connamespace
    where n.nspname='public' and c.contype='f' and c.conname in (
      'ai_provider_settings_updated_by_fkey','check_payments_location_id_fkey','feature_usage_user_id_fkey',
      'orders_location_id_fkey','subscription_refund_reconciliations_payment_id_fkey','super_admin_audit_logs_admin_id_fkey',
      'support_issues_opened_by_fkey','support_issues_tenant_id_fkey','table_checks_location_id_fkey','tenant_notes_admin_id_fkey')
      and exists (select 1 from pg_index i join pg_class ic on ic.oid=i.indexrelid join pg_am am on am.oid=ic.relam
        where i.indrelid=c.conrelid and i.indisvalid and i.indisready and i.indpred is null
          and i.indkey[0]=c.conkey[1] and am.amname='btree')) <> 10 then
    raise exception 'Expected all ten advisor FK keys to have a valid leading index';
  end if;
  raise notice 'PASS audit grants and insertion, PIN revocation with unrelated-session preservation, owner-session liveness';
  raise notice 'PASS ten reported foreign keys have a covering leading index';
end;
$$;
rollback;
