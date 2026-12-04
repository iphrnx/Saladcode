alter table public.table_sessions add column diner_group uuid, add column diner_ordinal integer;
create unique index table_sessions_diner_ordinal_idx
  on public.table_sessions (tenant_id, table_id, diner_group, diner_ordinal) where diner_group is not null;

-- Reconstruct existing groups once, using only sessions that placed orders.
with visits as (
  select s.id,s.tenant_id,s.table_id,first_order.started,
    case when s.status = 'ACTIVE' then 'infinity'::timestamptz else coalesce(s.ended_at,s.updated_at) end as ended
  from public.table_sessions s
  join lateral (select min(o.created_at) started from public.orders o
    where o.tenant_id=s.tenant_id and o.table_session_id=s.id) first_order on first_order.started is not null
  where s.table_id is not null
), boundaries as (
  select *, started >= coalesce(max(ended) over (
    partition by tenant_id,table_id order by started,id rows between unbounded preceding and 1 preceding
  ),'-infinity'::timestamptz) as starts_group from visits
), cohorts as (
  select *, sum(starts_group::int) over (partition by tenant_id,table_id order by started,id) as cohort from boundaries
), ranked as (
  select id,first_value(id) over w as group_id,row_number() over w as ordinal
  from cohorts window w as (partition by tenant_id,table_id,cohort order by started,id)
)
update public.table_sessions s set diner_group=r.group_id,diner_ordinal=r.ordinal from ranked r where r.id=s.id;

-- First committed order, not QR scan time, enrolls the session. Serialize only
-- first-order enrollment for a physical table, without locking sibling rows.
create function public.assign_table_diner_label() returns trigger
language plpgsql security invoker set search_path = '' as $$
declare v_group uuid; v_ordinal integer;
begin
  if new.table_session_id is null or new.table_id is null or new.order_type <> 'DINE_IN' then return new; end if;
  perform 1 from public.table_sessions where id=new.table_session_id and tenant_id=new.tenant_id
    and table_id=new.table_id and status='ACTIVE' and diner_group is null;
  if not found then return new; end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('diner-label:' || new.table_id::text,0));
  select diner_group into v_group from public.table_sessions where tenant_id=new.tenant_id and table_id=new.table_id
    and status='ACTIVE' and diner_group is not null order by diner_ordinal desc limit 1;
  if v_group is null then
    v_group := pg_catalog.gen_random_uuid(); v_ordinal := 1;
  else
    select coalesce(max(diner_ordinal),0)+1 into v_ordinal from public.table_sessions
      where tenant_id=new.tenant_id and table_id=new.table_id and diner_group=v_group;
  end if;
  update public.table_sessions set diner_group=v_group,diner_ordinal=v_ordinal
    where id=new.table_session_id and tenant_id=new.tenant_id and table_id=new.table_id
      and status='ACTIVE' and diner_group is null;
  return new;
end $$;
revoke all on function public.assign_table_diner_label() from public, anon, authenticated;
create trigger assign_table_diner_label before insert on public.orders
  for each row execute function public.assign_table_diner_label();
