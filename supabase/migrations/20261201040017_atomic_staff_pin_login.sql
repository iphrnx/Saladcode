-- Revalidate the Edge-verified credential under the same row lock used for
-- success-state changes. Preserve the existing RPC signature and ACLs.
create or replace function public.issue_staff_pin_session(
  p_tenant uuid, p_staff uuid, p_hash text, p_salt text, p_token text, p_user_agent text, p_ip text
) returns text language plpgsql security invoker set search_path = '' as $$
declare
  current_staff record;
  verified_at timestamptz;
  issued text;
begin
  select s.tenant_id, s.active, s.pin_hash, s.pin_salt, s.locked_until
    into current_staff
    from public.staff s
    where s.id = p_staff
    for no key update;
  if not found then return null; end if;

  verified_at := clock_timestamp();
  if current_staff.tenant_id is distinct from p_tenant
    or current_staff.active is not true
    or current_staff.pin_hash is distinct from p_hash
    or current_staff.pin_salt is distinct from p_salt
    or current_staff.locked_until > verified_at then
    return null;
  end if;

  insert into public.staff_sessions(tenant_id, staff_id, token, user_agent, ip)
    values (p_tenant, p_staff, p_token, p_user_agent, p_ip)
    returning token into issued;
  update public.staff
    set failed_attempts = 0, locked_until = null, last_login = verified_at
    where id = p_staff and tenant_id = p_tenant;
  return issued;
end;
$$;
