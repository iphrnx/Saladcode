-- Preserve existing application writers and read policies; audit records are not editable.
revoke update, delete, truncate on public.subscription_audit_logs, public.super_admin_audit_logs
  from public, anon, authenticated, service_role;
drop policy if exists "Super admins can manage all audit logs" on public.subscription_audit_logs;
create policy "Super admins can read subscription audit logs" on public.subscription_audit_logs
  for select to authenticated using ((select public.is_super_admin()));

-- RLS calls these two helpers as authenticated. Trigger-only functions are not RPCs.
revoke execute on function public.is_super_admin() from anon;
revoke execute on function public.check_last_active_owner(), public.check_staff_role_assignment(),
  public.check_system_role_invariants(), public.track_feature_usage(), public.track_order_metrics()
  from public, anon, authenticated;

create function public.revoke_staff_sessions_on_pin_change()
returns trigger language plpgsql security invoker set search_path = '' as $$
begin
  delete from public.staff_sessions where tenant_id = new.tenant_id and staff_id = new.id;
  return new;
end;
$$;
revoke all on function public.revoke_staff_sessions_on_pin_change() from public, anon, authenticated;
grant execute on function public.revoke_staff_sessions_on_pin_change() to service_role;
create trigger revoke_staff_sessions_on_pin_change after update of pin_hash, pin_salt on public.staff
  for each row when (old.pin_hash is distinct from new.pin_hash or old.pin_salt is distinct from new.pin_salt)
  execute function public.revoke_staff_sessions_on_pin_change();

-- Login verifies the PIN hash at the Edge, then this function locks the staff
-- row and verifies that the credential did not change between check and insert.
create function public.issue_staff_pin_session(
  p_tenant uuid, p_staff uuid, p_hash text, p_salt text, p_token text, p_user_agent text, p_ip text
) returns text language plpgsql security invoker set search_path = '' as $$
declare issued text;
begin
  perform 1 from public.staff where id=p_staff and tenant_id=p_tenant and active
    and pin_hash=p_hash and pin_salt=p_salt and (locked_until is null or locked_until <= now())
    for share;
  if not found then return null; end if;
  insert into public.staff_sessions(tenant_id, staff_id, token, user_agent, ip)
    values (p_tenant,p_staff,p_token,p_user_agent,p_ip) returning token into issued;
  return issued;
end;
$$;
revoke all on function public.issue_staff_pin_session(uuid,uuid,text,text,text,text,text) from public, anon, authenticated;
grant execute on function public.issue_staff_pin_session(uuid,uuid,text,text,text,text,text) to service_role;

-- Keep auth.sessions private. Only the service backend can ask whether a
-- session still exists, after verifying the access token with GoTrue.
create schema saladcode_auth_private;
revoke all on schema saladcode_auth_private from public, anon, authenticated;
grant usage on schema saladcode_auth_private to service_role;
create function saladcode_auth_private.is_live_auth_session(p_user uuid, p_session uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from auth.sessions s where s.id=p_session and s.user_id=p_user
    and (s.not_after is null or s.not_after > now()));
$$;
revoke all on function saladcode_auth_private.is_live_auth_session(uuid,uuid) from public, anon, authenticated;
grant execute on function saladcode_auth_private.is_live_auth_session(uuid,uuid) to service_role;
create function public.is_live_auth_session(p_user uuid, p_session uuid)
returns boolean language sql stable security invoker set search_path = '' as $$
  select saladcode_auth_private.is_live_auth_session(p_user,p_session);
$$;
revoke all on function public.is_live_auth_session(uuid,uuid) from public, anon, authenticated;
grant execute on function public.is_live_auth_session(uuid,uuid) to service_role;
