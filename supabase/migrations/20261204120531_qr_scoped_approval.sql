-- One sitting lock shared with order creation, rejection and manual closure.
create function public.approve_qr_orders(p_tenant uuid, p_session uuid, p_actor uuid, p_order uuid)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  v_session public.table_sessions%rowtype;
  v_status text;
  v_stale text;
  v_ids uuid[];
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(p_session::text));
  select * into v_session from public.table_sessions where id=p_session and tenant_id=p_tenant for update;
  if not found then raise exception 'SESSION_NOT_FOUND'; end if;
  if v_session.status <> 'ACTIVE' or v_session.activation_status in ('REJECTED','EXPIRED') then
    raise exception 'SESSION_ENDED';
  end if;
  perform 1 from public.orders where tenant_id=p_tenant and table_session_id=p_session
    and (p_order is null or id=p_order) for update nowait;
  if p_order is not null then
    select status into v_status from public.orders where id=p_order and tenant_id=p_tenant and table_session_id=p_session;
    if not found then raise exception 'ORDER_NOT_FOUND'; end if;
    if v_status in ('CANCELLED','REJECTED') then raise exception 'ORDER_NOT_ACCEPTABLE'; end if;
  end if;
  select string_agg(distinct oi.name, ', ') into v_stale
    from public.orders o join public.order_items oi on oi.order_id=o.id
    left join public.menu_items mi on mi.id=oi.menu_item_id and mi.tenant_id=p_tenant
    where o.tenant_id=p_tenant and o.table_session_id=p_session and (p_order is null or o.id=p_order)
      and o.status='PENDING_ACTIVATION' and oi.status <> 'CANCELLED'
      and (mi.id is null or mi.available is false);
  if v_stale is not null then raise exception 'ITEMS_UNAVAILABLE:%', v_stale; end if;
  with released as (
    update public.orders set status='PENDING', updated_at=clock_timestamp()
      where tenant_id=p_tenant and table_session_id=p_session and (p_order is null or id=p_order)
        and status='PENDING_ACTIVATION' returning id
  ) select coalesce(array_agg(id),'{}'::uuid[]) into v_ids from released;
  if cardinality(v_ids)>0 or p_order is null then
    update public.table_sessions set activation_status='ACTIVE', activated_at=clock_timestamp(),
      activated_by=p_actor, updated_at=clock_timestamp()
      where id=p_session and tenant_id=p_tenant and activation_status='PENDING';
  end if;
  return jsonb_build_object('ok',true,'already',cardinality(v_ids)=0,'released',cardinality(v_ids),'orderIds',v_ids);
end $$;

create or replace function public.approve_table_activation(p_tenant uuid, p_session uuid, p_actor uuid default null)
returns jsonb language sql security invoker set search_path = '' as $$
  select public.approve_qr_orders(p_tenant,p_session,p_actor,null);
$$;

revoke all on function public.approve_qr_orders(uuid,uuid,uuid,uuid), public.approve_table_activation(uuid,uuid,uuid) from public, anon, authenticated;
grant execute on function public.approve_qr_orders(uuid,uuid,uuid,uuid), public.approve_table_activation(uuid,uuid,uuid) to service_role;

create function public.expire_qr_sitting(p_session uuid, p_after interval, p_held boolean)
returns boolean language plpgsql security invoker set search_path = '' as $$
declare
  s public.table_sessions%rowtype;
  r jsonb;
begin
  if not pg_catalog.pg_try_advisory_xact_lock(pg_catalog.hashtext(p_session::text)) then return false; end if;
  select * into s from public.table_sessions where id=p_session and status='ACTIVE' for update nowait;
  if not found then return false; end if;
  perform 1 from public.orders where tenant_id=s.tenant_id and table_session_id=s.id for update nowait;
  perform 1 from public.table_checks where tenant_id=s.tenant_id and (session_id=s.id or anchor_session_id=s.id) for update nowait;
  if p_held then
    update public.orders set status='CANCELLED', cancellation_reason='Activation expired without staff approval', updated_at=clock_timestamp()
      where tenant_id=s.tenant_id and table_session_id=s.id and status='PENDING_ACTIVATION' and created_at < now()-p_after;
    if s.activation_status <> 'PENDING' or s.activation_requested_at is null or s.activation_requested_at >= now()-p_after
      or exists(select 1 from public.orders where tenant_id=s.tenant_id and table_session_id=s.id and status <> 'CANCELLED') then return false; end if;
  else
    if not (coalesce(s.last_seen_at,s.updated_at,s.created_at) < now()-p_after or
      (s.close_pending_at is not null and s.close_pending_at < now()-interval '2 minutes' and (s.last_seen_at is null or s.last_seen_at < s.close_pending_at)))
      or exists(select 1 from public.orders where tenant_id=s.tenant_id and table_session_id=s.id) then return false; end if;
  end if;
  if exists(select 1 from public.table_checks c join public.check_payments p on p.check_id=c.id
    where c.tenant_id=s.tenant_id and (c.session_id=s.id or c.anchor_session_id=s.id) and p.status='SUCCEEDED') then return false; end if;
  r := public.end_sitting_manually(s.tenant_id,s.id,s.table_id,null,false);
  if r->>'ended' is distinct from '1' then return false; end if;
  if p_held then update public.table_sessions set activation_status='EXPIRED' where id=s.id; end if;
  return true;
exception when lock_not_available then return false;
end $$;

create or replace function public.expire_stale_table_sessions(p_after interval default interval '30 minutes')
returns integer language plpgsql security invoker set search_path = '' as $$
declare v_id uuid; v_count integer := 0;
begin
  for v_id in select id from public.table_sessions where status='ACTIVE' and
    (coalesce(last_seen_at,updated_at,created_at)<now()-p_after or close_pending_at<now()-interval '2 minutes') order by id
  loop
    if public.expire_qr_sitting(v_id,p_after,false) then v_count := v_count+1; end if;
  end loop;
  return v_count;
end $$;

create or replace function public.expire_pending_activations(p_after interval default interval '15 minutes')
returns integer language plpgsql security invoker set search_path = '' as $$
declare v_id uuid; v_count integer := 0;
begin
  for v_id in select s.id from public.table_sessions s where s.status='ACTIVE' and
    ((s.activation_status='PENDING' and s.activation_requested_at<now()-p_after) or exists(
      select 1 from public.orders o where o.tenant_id=s.tenant_id and o.table_session_id=s.id and o.status='PENDING_ACTIVATION' and o.created_at<now()-p_after)) order by s.id
  loop
    if public.expire_qr_sitting(v_id,p_after,true) then v_count := v_count+1; end if;
  end loop;
  return v_count;
end $$;

revoke all on function public.expire_qr_sitting(uuid,interval,boolean), public.expire_stale_table_sessions(interval), public.expire_pending_activations(interval) from public, anon, authenticated;
grant execute on function public.expire_qr_sitting(uuid,interval,boolean), public.expire_stale_table_sessions(interval), public.expire_pending_activations(interval) to service_role;
