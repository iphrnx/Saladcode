-- Keep the whole-order API's item fan-out, but not for a parent status
-- derived from independently progressing kitchen tickets.
create or replace function public.trg_sync_order_items_status()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if current_setting('saladcode.kot_parent', true) = new.id::text then
    return new;
  end if;
  if new.status is distinct from old.status then
    if new.status in ('PREPARING', 'READY', 'SERVED', 'COMPLETED') then
      update public.order_items set status = new.status
        where order_id = new.id and status <> 'CANCELLED';
    elsif new.status in ('CANCELLED', 'REJECTED') then
      update public.order_items set status = 'CANCELLED' where order_id = new.id;
    elsif new.status = 'PENDING' and old.status = 'PENDING_ACTIVATION' then
      update public.order_items set status = 'PENDING'
        where order_id = new.id and status <> 'CANCELLED';
    end if;
  end if;
  return new;
end $$;

create function public.advance_order_kot(p_tenant uuid, p_order uuid, p_kot integer, p_target text)
returns void language plpgsql security invoker set search_path = '' as $$
declare
  v_session uuid;
  v_session_status text;
  v_order public.orders%rowtype;
  v_from text;
  v_next text;
  v_previous_setting text;
  v_changed boolean;
begin
  v_from := case p_target when 'PREPARING' then 'PENDING' when 'READY' then 'PREPARING'
    when 'SERVED' then 'READY' when 'COMPLETED' then 'SERVED' end;
  if v_from is null or p_kot is null or p_kot < 1 then
    raise exception 'INVALID_KOT_TRANSITION';
  end if;
  select table_session_id into v_session from public.orders where id = p_order and tenant_id = p_tenant;
  if not found then raise exception 'KOT_ORDER_NOT_FOUND'; end if;
  if v_session is not null then
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(v_session::text));
    select status into v_session_status from public.table_sessions
      where id = v_session and tenant_id = p_tenant for update;
  end if;
  -- Checkout locks orders before ending the session. Once we hold the
  -- session lock, never wait for an order row already locked by checkout.
  select * into v_order from public.orders where id = p_order and tenant_id = p_tenant for update nowait;
  if not found then raise exception 'KOT_ORDER_NOT_FOUND'; end if;
  if v_order.table_session_id is distinct from v_session then raise exception 'INVALID_KOT_TRANSITION'; end if;
  if v_session is not null and v_session_status is distinct from 'ACTIVE' then
    if v_order.status = 'COMPLETED' and p_target = 'COMPLETED'
      and exists (select 1 from public.order_items where order_id = p_order and kot_number = p_kot and status = 'COMPLETED')
      and not exists (select 1 from public.order_items where order_id = p_order and kot_number = p_kot and status not in ('COMPLETED', 'CANCELLED')) then
      return;
    end if;
    raise exception 'SESSION_NOT_ACTIVE';
  end if;
  if v_order.status not in ('PENDING','PREPARING','READY','SERVED','COMPLETED') then
    raise exception 'INVALID_KOT_TRANSITION';
  end if;
  if v_order.status = 'COMPLETED' and p_target <> 'COMPLETED' then
    raise exception 'INVALID_KOT_TRANSITION';
  end if;
  perform 1 from public.order_items where order_id = p_order and kot_number = p_kot and status <> 'CANCELLED';
  if not found then raise exception 'KOT_ORDER_NOT_FOUND'; end if;
  if exists (select 1 from public.order_items where order_id = p_order and kot_number = p_kot
      and status not in (v_from, p_target, 'CANCELLED')) then
    raise exception 'INVALID_KOT_TRANSITION';
  end if;

  update public.order_items set status = p_target
    where order_id = p_order and kot_number = p_kot and status = v_from;
  v_changed := found;
  select case
    when bool_or(status = 'PENDING') then 'PENDING'
    when bool_or(status = 'PREPARING') then 'PREPARING'
    when bool_or(status = 'READY') then 'READY'
    when bool_or(status = 'SERVED') then 'SERVED'
    when bool_and(status = 'COMPLETED') then 'COMPLETED'
    end into v_next
  from public.order_items where order_id = p_order and status <> 'CANCELLED';
  if v_next is null then raise exception 'INVALID_KOT_TRANSITION'; end if;

  if v_changed or v_next is distinct from v_order.status then
    v_previous_setting := current_setting('saladcode.kot_parent', true);
    perform set_config('saladcode.kot_parent', p_order::text, true);
    update public.orders set status = v_next,
      updated_at = greatest(clock_timestamp(), v_order.updated_at + interval '1 millisecond'),
      completed_at = case when v_next = 'COMPLETED' then coalesce(completed_at, now()) else completed_at end
    where id = p_order and tenant_id = p_tenant;
    perform set_config('saladcode.kot_parent', coalesce(v_previous_setting, ''), true);
  end if;
end $$;

revoke all on function public.advance_order_kot(uuid, uuid, integer, text) from public, anon, authenticated;
grant execute on function public.advance_order_kot(uuid, uuid, integer, text) to service_role;
