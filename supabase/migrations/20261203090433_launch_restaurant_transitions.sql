-- Serialize with create_order_tx via its existing open_session_check lock.
create or replace function public.open_session_check(
  p_tenant uuid, p_table uuid, p_session uuid, p_order_type text default 'DINE_IN'
) returns uuid language plpgsql security definer set search_path = '' as $$
declare v_id uuid;
begin
  if p_session is null then raise exception 'SESSION_REQUIRED'; end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(p_session::text));
  -- create_order_tx's early read can predate a concurrent closure.
  perform 1 from public.table_sessions where id = p_session and tenant_id = p_tenant
    and table_id is not distinct from p_table and status = 'ACTIVE' for update;
  if not found then raise exception 'SESSION_INVALID_OR_ENDED'; end if;
  select id into v_id from public.table_checks where tenant_id = p_tenant
    and session_id = p_session and status in ('OPEN','UNSETTLED')
    order by opened_at desc limit 1 for update nowait;
  if found then return v_id; end if;
  insert into public.table_checks (tenant_id, table_id, session_id, anchor_session_id, order_type, status)
    values (p_tenant, p_table, p_session, p_session, coalesce(p_order_type,'DINE_IN'), 'OPEN')
    returning id into v_id;
  return v_id;
end $$;

create function public.end_sitting_manually(p_tenant uuid, p_session uuid, p_table uuid, p_actor uuid, p_force boolean)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  v_session public.table_sessions%rowtype;
  v_outstanding jsonb;
  v_settlement jsonb;
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(p_session::text));
  select * into v_session from public.table_sessions where id = p_session and tenant_id = p_tenant for update;
  if not found then return jsonb_build_object('code','not_found'); end if;
  if p_table is not null and v_session.table_id is distinct from p_table then
    return jsonb_build_object('code','wrong_table');
  end if;
  if v_session.status <> 'ACTIVE' then return jsonb_build_object('ended',0); end if;
  -- Checkout can already hold check or order locks while waiting on this sitting.
  perform 1 from public.orders where tenant_id = p_tenant and table_session_id = p_session for update nowait;
  perform 1 from public.table_checks c where c.tenant_id = p_tenant and (
    c.session_id = p_session or c.anchor_session_id = p_session or exists (
      select 1 from public.orders o where o.tenant_id = p_tenant and o.table_session_id = p_session and o.check_id = c.id
    )) for update nowait;
  if not p_force then
    select jsonb_agg(jsonb_build_object('id',id,'orderNumber',order_number,'status',status,'paymentStatus',payment_status))
      into v_outstanding from public.orders where tenant_id = p_tenant and table_session_id = p_session
      and status not in ('COMPLETED','CANCELLED');
    if v_outstanding is not null then return jsonb_build_object('code','outstanding','outstanding',v_outstanding); end if;
  end if;
  update public.table_sessions set status = 'ENDED', ended_at = clock_timestamp(), updated_at = clock_timestamp()
    where id = p_session and tenant_id = p_tenant;
  v_settlement := public.settle_check_on_session_end(p_tenant, v_session.table_id, p_actor, p_session);
  if (v_settlement->>'ok')::boolean is distinct from true then raise exception 'SITTING_SETTLEMENT_FAILED'; end if;
  return jsonb_build_object('ended',1,'tableId',v_session.table_id,'token',v_session.token,'settlement',v_settlement);
end $$;

create function public.reject_held_order(p_tenant uuid, p_order uuid, p_actor uuid, p_reason text)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  v_session uuid;
  v_order public.orders%rowtype;
  v_result jsonb;
begin
  select table_session_id into v_session from public.orders where id = p_order and tenant_id = p_tenant;
  if not found then return jsonb_build_object('code','not_found'); end if;
  if v_session is not null then
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(v_session::text));
    perform 1 from public.table_sessions where id = v_session and tenant_id = p_tenant for update;
  end if;
  select * into v_order from public.orders where id = p_order and tenant_id = p_tenant for update nowait;
  if not found then return jsonb_build_object('code','not_found'); end if;
  if v_order.table_session_id is distinct from v_session then raise lock_not_available; end if;
  if v_order.status = 'CANCELLED' then return jsonb_build_object('already',true); end if;
  if v_order.status <> 'PENDING_ACTIVATION' then return jsonb_build_object('code','already_accepted'); end if;
  perform 1 from public.table_checks where id = v_order.check_id and tenant_id = p_tenant for update nowait;
  v_result := public.cancel_order_and_close_sitting(p_tenant,p_order,p_actor,coalesce(p_reason,'Order not accepted by the restaurant'));
  if v_result ? 'session_ended_at' then
    update public.table_sessions set activation_status = 'REJECTED'
      where id = v_session and tenant_id = p_tenant and activation_status = 'PENDING';
  end if;
  return v_result;
end $$;

revoke all on function public.end_sitting_manually(uuid,uuid,uuid,uuid,boolean), public.reject_held_order(uuid,uuid,uuid,text) from public, anon, authenticated;
grant execute on function public.end_sitting_manually(uuid,uuid,uuid,uuid,boolean), public.reject_held_order(uuid,uuid,uuid,text) to service_role;

-- The legacy Takeaway/Delivery endpoint appends to an existing order rather
-- than calling create_order_tx. Apply the same sitting lock before that RPC.
alter function public.add_items_to_order_tx(uuid,uuid,jsonb,uuid) rename to add_items_to_order_tx_locked_order;
create function public.add_items_to_order_tx(p_order_id uuid,p_tenant uuid,p_items jsonb,p_idempotency_key uuid default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_session uuid;
begin
  select table_session_id into v_session from public.orders where id = p_order_id and tenant_id = p_tenant;
  if v_session is not null then
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(v_session::text));
    perform 1 from public.table_sessions where id = v_session and tenant_id = p_tenant and status = 'ACTIVE' for update;
    if not found then raise exception 'SESSION_NOT_ACTIVE'; end if;
  end if;
  perform 1 from public.orders where id = p_order_id and tenant_id = p_tenant
    and table_session_id is not distinct from v_session for update nowait;
  if not found then raise exception 'ORDER_NOT_FOUND'; end if;
  return public.add_items_to_order_tx_locked_order(p_order_id,p_tenant,p_items,p_idempotency_key);
end $$;
revoke all on function public.add_items_to_order_tx_locked_order(uuid,uuid,jsonb,uuid) from public, anon, authenticated, service_role;
revoke all on function public.add_items_to_order_tx(uuid,uuid,jsonb,uuid) from public, anon, authenticated;
grant execute on function public.add_items_to_order_tx(uuid,uuid,jsonb,uuid) to service_role;
