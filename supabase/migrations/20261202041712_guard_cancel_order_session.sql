-- Replace the existing entry point without changing its signature or grants.
-- Check session state under the existing cancellation/order creation lock.
create or replace function public.cancel_order_and_close_sitting(
  p_tenant uuid, p_order_id uuid, p_actor uuid, p_reason text
) returns jsonb language plpgsql set search_path = public, pg_temp as $$
declare
  v_session uuid;
  v_status text;
  v_order_status text;
  v_check public.table_checks%rowtype;
  v_result jsonb;
  v_ended_at timestamptz;
begin
  select table_session_id into v_session from public.orders
    where id = p_order_id and tenant_id = p_tenant;
  if v_session is not null then
    perform pg_advisory_xact_lock(hashtext(v_session::text));
    select status into v_status from public.table_sessions
      where id = v_session and tenant_id = p_tenant for update;
    if v_status is distinct from 'ACTIVE' then
      -- A previously successful cancellation is still replayable after it
      -- closed the sitting; a new cancellation cannot mutate that history.
      select status into v_order_status from public.orders
        where id = p_order_id and tenant_id = p_tenant for update;
      if v_order_status is distinct from 'CANCELLED' then
        raise exception 'SESSION_NOT_ACTIVE' using errcode = 'P0001';
      end if;
    end if;
  end if;

  v_result := public.cancel_order_tx(p_tenant, p_order_id, p_actor, p_reason);
  if v_status is distinct from 'ACTIVE'
    or (v_result->>'table_session_id')::uuid is distinct from v_session
    or exists (select 1 from public.orders where tenant_id = p_tenant
      and table_session_id = v_session and status <> 'CANCELLED') then
    return v_result;
  end if;

  select * into v_check from public.table_checks
    where id = (v_result->>'check_id')::uuid and tenant_id = p_tenant for update;
  if not found or v_check.session_id is distinct from v_session
    or (v_check.anchor_session_id is not null and v_check.anchor_session_id <> v_session)
    or v_check.status not in ('OPEN', 'UNSETTLED')
    or v_check.total <> 0 or coalesce(v_check.paid_total, 0) <> 0
    or exists (select 1 from public.orders where check_id = v_check.id
      and (tenant_id <> p_tenant or table_session_id is distinct from v_session))
    or exists (select 1 from public.table_checks c where c.tenant_id = p_tenant
      and c.id <> v_check.id and (c.session_id = v_session or c.anchor_session_id = v_session))
    or exists (select 1 from public.check_payments
      where tenant_id = p_tenant and check_id = v_check.id and status = 'SUCCEEDED')
    or exists (select 1 from public.restaurant_check_refunds where tenant_id = p_tenant
      and (check_id = v_check.id or session_id = v_session) and confirmed_at is null) then
    return v_result;
  end if;

  if public.close_completed_order_sitting(p_tenant, v_session) then
    select ended_at into v_ended_at from public.table_sessions
      where id = v_session and tenant_id = p_tenant;
    return v_result || jsonb_build_object('session_ended_at', v_ended_at);
  end if;
  return v_result;
end $$;

revoke all on function public.cancel_order_and_close_sitting(uuid, uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.cancel_order_and_close_sitting(uuid, uuid, uuid, text) to service_role;
